import EventBus from '../utils/events.js';
import { MSG } from './protocol.js';

export const MEMORY_FILE_SIZE = 512 * 1024 * 1024;
export const MAX_FILE_SIZE = 16 * 1024 * 1024 * 1024;

const FILE_FORMAT = 3;
const ID_LENGTH = 32;
const HEADER_SIZE = ID_LENGTH + 8;
const CHUNK_SIZE = 16 * 1024 - HEADER_SIZE;
const BACKPRESSURE_THRESHOLD = 1024 * 1024;
const DISK_WINDOW = 2 * 1024 * 1024;
const DISK_BATCH = 256 * 1024;
const MAX_PENDING_OFFERS = 32;
const OFFER_TIMEOUT = 120_000;
const IDLE_TIMEOUT = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const rejectionReasons = new Map([
  ['unsupported', 'This device is using a different version of Knot. Reload Knot on both devices.'],
  ['invalid', 'The file offer was invalid.'],
  ['busy', 'Too many files are waiting for approval on the receiving device.'],
  ['capacity', 'The receiving device has reached its download limit. Dismiss finished downloads and try again.'],
  ['disk-required', 'This file needs a receiver that can save directly to disk.'],
  ['disk-busy', 'Finish another disk download before accepting this file.'],
]);

export class TransferEngine extends EventBus {
  constructor() {
    super();
    this._transfers = new Map();
    this._downloads = new Map();
    // Last file traffic per connection: transfers waiting their turn stay alive while another one moves.
    this._activity = new WeakMap();
    this._sending = new WeakMap();
    this._closing = null;
  }

  sendFile(peerId, file, connection) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(ID_LENGTH / 2)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    const { name, size, type } = file;
    const transfer = { id, peerId, connection, name, size, type, direction: 'out', file, queued: true, bytes: 0 };
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE) {
      this.emit('transfer:failed', { ...this._details(transfer), reason: 'Files must be 16 GiB or smaller.' });
      return null;
    }

    // Offers beyond the receiver's pending limit wait here, untimed, until earlier offers resolve.
    transfer.waiting = true;
    this._transfers.set(id, transfer);
    this.emit('transfer:queued', this._details(transfer));
    this._offerNext(connection);
    return this._transfers.has(id) ? id : null;
  }

  _offerNext(connection) {
    if (this._closing === true || this._closing === connection) return;
    const outgoing = [...this._transfers.values()].filter(item => item.connection === connection && item.direction === 'out');
    let outstanding = outgoing.filter(item => item.queued && !item.waiting).length;
    for (const transfer of outgoing) {
      if (outstanding >= MAX_PENDING_OFFERS) return;
      if (!transfer.waiting || this._transfers.get(transfer.id) !== transfer) continue;
      transfer.waiting = false;
      const { name, size, type } = transfer;
      if (!this._send(transfer, MSG.FILE_OFFER, { name, size, type, format: FILE_FORMAT })) {
        this._fail(transfer, 'Could not reach the receiving device.');
        return;
      }
      outstanding++;
      this._watch(transfer, OFFER_TIMEOUT, 'The file offer expired.');
      this.emit('transfer:queued', this._details(transfer));
    }
  }

  // One file at a time per connection: the channel is shared, so interleaving only delays every file.
  _pumpSend(connection) {
    if (this._sending.has(connection)) return;
    const transfer = [...this._transfers.values()].find(item => item.connection === connection &&
      item.direction === 'out' && !item.queued && !item.sent);
    if (!transfer) return;
    this._sending.set(connection, transfer);
    void this._sendData(transfer).finally(() => {
      transfer.sent = true;
      this._sending.delete(connection);
      this._pumpSend(connection);
    });
  }

  handleFileOffer(peerId, payload, connection) {
    const { transferId: id, name, size, type, format } = payload ?? {};
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,72}$/.test(id)) return;
    if (this._transfers.has(id) || this._downloads.has(id)) return;

    const transfer = { id, peerId, connection, name, size, type, direction: 'in', queued: true, bytes: 0, chunks: [] };
    if (format !== FILE_FORMAT) {
      this._send(transfer, MSG.FILE_REJECT, { reason: 'unsupported' });
      return;
    }
    if (!/^[a-f0-9]{32}$/.test(id) || typeof name !== 'string' || !name || name.length > 512 ||
        typeof type !== 'string' || type.length > 255 || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE) {
      this._send(transfer, MSG.FILE_REJECT, { reason: 'invalid' });
      return;
    }
    const pending = Array.from(this._transfers.values()).filter(item => item.connection === connection &&
      item.direction === 'in' && item.queued).length;
    if (pending >= MAX_PENDING_OFFERS) {
      this._send(transfer, MSG.FILE_REJECT, { reason: 'busy' });
      return;
    }

    this._transfers.set(id, transfer);
    this._watch(transfer, OFFER_TIMEOUT, 'The file offer expired.');
    this.emit('transfer:offer', this._details(transfer));
  }

  // writable: an open file stream, or an async function that opens one when the file's data starts arriving.
  acceptFile(id, writable) {
    const transfer = this._transfers.get(id);
    const lazy = typeof writable === 'function';
    if (transfer?.direction !== 'in' || !transfer.queued) {
      if (writable && !lazy) void writable.abort().catch(() => {});
      return;
    }

    if (writable) {
      if (lazy) {
        transfer.openWritable = writable;
      } else {
        if ([...this._transfers.values()].filter(item => item.writable && !item.openWritable).length >= 4) {
          void writable.abort().catch(() => {});
          this.rejectFile(id, 'disk-busy');
          return;
        }
        transfer.writable = writable;
      }
      transfer.toDisk = true;
      transfer.received = 0;
    } else {
      if (transfer.size > MEMORY_FILE_SIZE) {
        this.rejectFile(id, 'disk-required');
        return;
      }
      if (transfer.size > this.memoryAvailable()) {
        this.rejectFile(id, 'capacity');
        return;
      }
    }
    if (!this._send(transfer, MSG.FILE_ACCEPT, { format: FILE_FORMAT, disk: Boolean(writable) })) {
      this._fail(transfer, 'Could not reach the sending device.');
      return;
    }
    this._start(transfer);
    if (transfer.size === 0 && this._transfers.has(id)) {
      if (transfer.toDisk) void this._flushDisk(transfer);
      else this._finishDownload(transfer);
    }
  }

  // Bytes still free in the browser receive budget (active in-memory transfers plus kept downloads).
  memoryAvailable() {
    let reserved = 0;
    for (const item of this._transfers.values()) {
      if (item.direction === 'in' && !item.queued && !item.toDisk) reserved += item.size;
    }
    for (const download of this._downloads.values()) reserved += download.size;
    return MEMORY_FILE_SIZE - reserved;
  }

  rejectFile(id, reason) {
    const transfer = this._transfers.get(id);
    if (transfer?.direction !== 'in' || !transfer.queued) return;
    this._send(transfer, MSG.FILE_REJECT, { reason });
    this._finish(transfer, 'rejected', { reason: rejectionReasons.get(reason) });
  }

  handleFileAccept(id, connection, format, disk) {
    const transfer = this._transfers.get(id);
    if (!transfer || transfer.connection !== connection || transfer.direction !== 'out' || !transfer.queued) return;
    if (format !== FILE_FORMAT) {
      this._fail(transfer, rejectionReasons.get('unsupported'), true);
      return;
    }
    if (transfer.size > MEMORY_FILE_SIZE && disk !== true) {
      this._fail(transfer, rejectionReasons.get('disk-required'), true);
      return;
    }
    transfer.disk = disk === true;
    transfer.acknowledged = 0;
    this._start(transfer);
    this._pumpSend(connection);
  }

  handleFileAck(id, connection, offset) {
    const transfer = this._transfers.get(id);
    if (!transfer || transfer.connection !== connection || !transfer.disk ||
        !Number.isSafeInteger(offset) || offset <= transfer.acknowledged || offset > transfer.bytes) return;
    transfer.acknowledged = offset;
    transfer.lastActivity = Date.now();
    this._activity.set(connection, transfer.lastActivity);
  }

  handleFileReject(id, connection, reason) {
    const transfer = this._transfers.get(id);
    if (transfer && transfer.connection === connection && transfer.direction === 'out' && transfer.queued) {
      this._finish(transfer, 'rejected', { reason: rejectionReasons.get(reason), file: transfer.file });
    }
  }

  handleFileComplete(id, connection) {
    const transfer = this._transfers.get(id);
    if (transfer && transfer.connection === connection && transfer.direction === 'out' &&
        !transfer.queued && transfer.bytes === transfer.size) {
      this._finish(transfer, 'complete');
    }
  }

  handleFileCancel(id, connection, failed) {
    const transfer = this._transfers.get(id);
    if (!transfer || transfer.connection !== connection) return;
    if (failed === true) this._fail(transfer, 'The other device could not finish this transfer.');
    else this._finish(transfer, 'cancelled');
  }

  cancelTransfer(id) {
    const transfer = this._transfers.get(id);
    if (!transfer || transfer.committing) return;
    this._send(transfer, MSG.FILE_CANCEL);
    this._finish(transfer, 'cancelled');
  }

  closePeer(connection) {
    this._closing = connection;
    try {
      for (const transfer of this._transfers.values()) {
        if (transfer.connection === connection && !transfer.committing) this._fail(transfer, 'The device disconnected.');
      }
    } finally {
      this._closing = null;
    }
  }

  close() {
    this._closing = true;
    try {
      for (const transfer of this._transfers.values()) this._fail(transfer, 'The room closed.');
    } finally {
      this._closing = null;
    }
    this._downloads.clear();
  }

  handleFileData(connection, data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength <= HEADER_SIZE) return;
    const id = decoder.decode(new Uint8Array(data, 0, ID_LENGTH));
    const transfer = this._transfers.get(id);
    if (!transfer || transfer.connection !== connection || transfer.direction !== 'in' || transfer.queued) return;

    const chunk = new Uint8Array(data, HEADER_SIZE);
    const offset = Number(new DataView(data).getBigUint64(ID_LENGTH));
    const received = transfer.toDisk ? transfer.received : transfer.bytes;
    if (offset !== received || chunk.byteLength !== Math.min(CHUNK_SIZE, transfer.size - received) ||
        (transfer.toDisk && received + chunk.byteLength - transfer.bytes > DISK_WINDOW + CHUNK_SIZE)) {
      this._fail(transfer, 'The received data did not match the file offer.', true);
      return;
    }

    transfer.chunks.push(chunk);
    if (transfer.toDisk) {
      transfer.received += chunk.byteLength;
      transfer.lastActivity = Date.now();
      this._activity.set(connection, transfer.lastActivity);
      void this._flushDisk(transfer);
      return;
    }
    this._progress(transfer, chunk.byteLength);
    if (transfer.bytes === transfer.size && this._transfers.get(id) === transfer) this._finishDownload(transfer);
  }

  async _sendData(transfer) {
    const { id, file, connection } = transfer;
    const header = encoder.encode(id);
    let block = new Uint8Array();
    let blockStart = 0;
    try {
      while (transfer.bytes < transfer.size && this._transfers.get(id) === transfer) {
        while ((connection.fileChannelBufferedAmount > BACKPRESSURE_THRESHOLD ||
            (transfer.disk && transfer.bytes - transfer.acknowledged >= DISK_WINDOW)) &&
            this._transfers.get(id) === transfer) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (this._transfers.get(id) !== transfer) return;
        const offset = transfer.bytes;
        if (offset >= blockStart + block.byteLength) {
          blockStart = offset;
          block = new Uint8Array(await file.slice(offset, offset + CHUNK_SIZE * 64).arrayBuffer());
          if (this._transfers.get(id) !== transfer) return;
        }
        const chunk = block.subarray(offset - blockStart, offset - blockStart + CHUNK_SIZE);

        const frame = new Uint8Array(HEADER_SIZE + chunk.byteLength);
        frame.set(header);
        new DataView(frame.buffer).setBigUint64(ID_LENGTH, BigInt(offset));
        frame.set(chunk, HEADER_SIZE);
        if (!connection.sendFileData(frame.buffer)) throw new Error('File channel closed');
        this._progress(transfer, chunk.byteLength);
      }
    } catch {
      if (this._transfers.get(id) === transfer) this._fail(transfer, 'Could not send the file.', true);
    }
  }

  async _flushDisk(transfer) {
    if (transfer.writing || transfer.committing) return;
    const { id } = transfer;
    transfer.writing = true;
    try {
      if (!transfer.writable) {
        const opened = await transfer.openWritable();
        if (this._transfers.get(id) !== transfer) {
          void opened.abort().catch(() => {});
          return;
        }
        transfer.writable = opened;
      }
      const { writable } = transfer;
      while (this._transfers.get(id) === transfer &&
          (transfer.received - transfer.bytes >= DISK_BATCH || transfer.received === transfer.size)) {
        const batch = new Uint8Array(transfer.received - transfer.bytes);
        let offset = 0;
        for (const chunk of transfer.chunks.splice(0)) {
          batch.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (batch.byteLength) await writable.write(batch);
        if (this._transfers.get(id) !== transfer) return;
        if (batch.byteLength) this._progress(transfer, batch.byteLength);
        if (transfer.bytes === transfer.size) {
          transfer.committing = true;
          await writable.close();
          if (this._transfers.get(id) !== transfer) return;
          this._send(transfer, MSG.FILE_COMPLETE);
          this._finish(transfer, 'complete', { savedToDisk: true });
          return;
        }
        this._send(transfer, MSG.FILE_ACK, { offset: transfer.bytes });
      }
    } catch {
      if (this._transfers.get(id) === transfer) this._fail(transfer, 'Could not save this file. Check free disk space and try again.', true);
    } finally {
      transfer.writing = false;
    }
  }

  _finishDownload(transfer) {
    const { id, size, type, chunks } = transfer;
    let blob;
    try {
      blob = new Blob(chunks, { type });
    } catch {
      this._fail(transfer, 'Could not prepare the download.', true);
      return;
    }
    const download = { size };
    this._downloads.set(id, download);
    const release = () => {
      if (this._downloads.get(id) === download) this._downloads.delete(id);
    };
    this._send(transfer, MSG.FILE_COMPLETE);
    this._finish(transfer, 'complete', { blob, release });
  }

  _send(transfer, type, payload) {
    try {
      return transfer.connection.sendFileMessage(type, { transferId: transfer.id, ...payload });
    } catch {
      return false;
    }
  }

  _details({ id, peerId, name, size, type, direction, waiting }) {
    return { id, peerId, name, size, type, direction, waiting: Boolean(waiting) };
  }

  _start(transfer) {
    transfer.queued = false;
    transfer.startTime = Date.now();
    transfer.lastProgress = transfer.startTime;
    this._watch(transfer, IDLE_TIMEOUT, 'The file transfer stopped responding.');
    this.emit('transfer:started', this._details(transfer));
    if (transfer.direction === 'out') this._offerNext(transfer.connection);
  }

  _watch(transfer, timeout, reason) {
    clearTimeout(transfer.timer);
    transfer.lastActivity = Date.now();
    const check = () => {
      const last = transfer.queued ? transfer.lastActivity
        : Math.max(transfer.lastActivity, this._activity.get(transfer.connection) ?? 0);
      const remaining = timeout - (Date.now() - last);
      if (remaining > 0) transfer.timer = setTimeout(check, remaining);
      else this._fail(transfer, reason, true);
    };
    transfer.timer = setTimeout(check, timeout);
  }

  _progress(transfer, bytes) {
    transfer.bytes += bytes;
    const now = Date.now();
    transfer.lastActivity = now;
    this._activity.set(transfer.connection, now);
    if (transfer.bytes < transfer.size && now - transfer.lastProgress < 100) return;
    transfer.lastProgress = now;
    const elapsed = (now - transfer.startTime) / 1000;
    this.emit('transfer:progress', {
      ...this._details(transfer),
      progress: transfer.bytes / transfer.size,
      speed: elapsed > 0 ? transfer.bytes / elapsed : 0,
    });
  }

  _fail(transfer, reason, notify = false) {
    if (notify) this._send(transfer, MSG.FILE_CANCEL, { failed: true });
    this._finish(transfer, 'failed', { reason, file: transfer.file });
  }

  _finish(transfer, status, extra) {
    clearTimeout(transfer.timer);
    this._transfers.delete(transfer.id);
    if (transfer.writable && status !== 'complete') void transfer.writable.abort().catch(() => {});
    this.emit(`transfer:${status}`, { ...this._details(transfer), ...extra });
    if (transfer.direction === 'out') this._offerNext(transfer.connection);
  }
}
