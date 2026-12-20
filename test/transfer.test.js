import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import test from 'node:test';
import { MSG } from '../src/core/protocol.js';
import { MEMORY_FILE_SIZE, TransferEngine } from '../src/core/transfer.js';

function connect(t) {
  const sender = new TransferEngine();
  const receiver = new TransferEngine();
  const frames = [];
  const messages = [];
  let bufferedAmount = 0;
  let frameFilter = frame => frame;
  const send = (target, peerId, connection, type, payload) => {
    messages.push({ peerId, type, payload });
    const { transferId, format, reason, failed, disk, offset } = payload;
    queueMicrotask(() => {
      switch (type) {
        case MSG.FILE_OFFER: target.handleFileOffer(peerId, payload, connection); break;
        case MSG.FILE_ACCEPT: target.handleFileAccept(transferId, connection, format, disk); break;
        case MSG.FILE_ACK: target.handleFileAck(transferId, connection, offset); break;
        case MSG.FILE_REJECT: target.handleFileReject(transferId, connection, reason); break;
        case MSG.FILE_CANCEL: target.handleFileCancel(transferId, connection, failed); break;
        case MSG.FILE_COMPLETE: target.handleFileComplete(transferId, connection); break;
      }
    });
    return true;
  };
  const outgoing = {
    get fileChannelBufferedAmount() { return bufferedAmount; },
    sendFileMessage: (...args) => send(receiver, 'sender', incoming, ...args),
    sendFileData: (data) => {
      if (bufferedAmount > 1024 * 1024) assert.fail('sent data while blocked');
      frames.push(data);
      queueMicrotask(() => receiver.handleFileData(incoming, frameFilter(data)));
      return true;
    },
  };
  const incoming = { sendFileMessage: (...args) => send(sender, 'receiver', outgoing, ...args) };
  t.after(() => {
    sender.close();
    receiver.close();
  });
  return {
    sender, receiver, outgoing, incoming, frames, messages,
    block: () => { bufferedAmount = 2 * 1024 * 1024; },
    filter: fn => { frameFilter = fn; },
  };
}

const next = (engine, event) => new Promise(resolve => engine.once(`transfer:${event}`, resolve));

function all(engine, count) {
  return new Promise(resolve => {
    const transfers = [];
    const unsubscribe = engine.on('transfer:complete', transfer => {
      transfers.push(transfer);
      if (transfers.length === count) {
        unsubscribe();
        resolve(transfers);
      }
    });
  });
}

test('shares concurrent multi-block and empty files with matching bytes', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, frames, messages } = connect(t);
  receiver.on('transfer:offer', ({ id }) => receiver.acceptFile(id));
  const received = all(receiver, 3);
  const confirmed = all(sender, 3);
  const large = Buffer.alloc(2 * 1024 * 1024 + 17, 0x31);
  const smaller = Buffer.alloc(128 * 1024, 0x72);
  const data = [large, smaller, Buffer.alloc(0)];
  const ids = data.map((bytes, index) => sender.sendFile('receiver', new File([bytes], `${index}.bin`), outgoing));
  const downloads = await received;
  for (const { id, blob } of downloads) {
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), data[ids.indexOf(id)]);
  }
  assert.deepEqual(new Set((await confirmed).map(item => item.id)), new Set(ids));
  assert.equal(messages.filter(({ type }) => type === MSG.FILE_COMPLETE).length, ids.length);
  assert.ok(frames.every(frame => frame.byteLength <= 16 * 1024));
  assert.deepEqual(new Set(frames.map(frame => Buffer.from(frame, 0, 32).toString())), new Set(ids.slice(0, 2)));
});

test('declines incoming offers and ignores another connection’s response', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, frames } = connect(t);
  const offered = next(receiver, 'offer');
  const id = sender.sendFile('receiver', new File(['secret'], 'note.txt'), outgoing);
  await offered;
  sender.handleFileAccept(id, {}, 3);
  sender.handleFileCancel(id, {}, false);
  const rejected = next(sender, 'rejected');
  receiver.rejectFile(id);
  assert.equal((await rejected).id, id);
  assert.equal(frames.length, 0);
});

test('cancels while waiting for backpressure without echoing cancellation', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, frames, messages, block } = connect(t);
  const offered = next(receiver, 'offer');
  const id = sender.sendFile('receiver', new File(['data'], 'note.txt'), outgoing);
  await offered;
  block();
  const started = next(sender, 'started');
  receiver.acceptFile(id);
  await started;
  const cancelled = next(sender, 'cancelled');
  receiver.cancelTransfer(id);
  assert.equal((await cancelled).id, id);
  assert.equal(frames.length, 0);
  assert.equal(messages.filter(({ type }) => type === MSG.FILE_CANCEL).length, 1);
});

test('fails an incomplete frame and clears a pending offer on disconnect', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, filter } = connect(t);
  filter(frame => frame.slice(0, -1));
  receiver.once('transfer:offer', ({ id }) => receiver.acceptFile(id));
  const failedReceive = next(receiver, 'failed');
  const failedSend = next(sender, 'failed');
  const id = sender.sendFile('receiver', new File(['data'], 'note.txt'), outgoing);
  assert.equal((await failedReceive).id, id);
  assert.equal((await failedSend).id, id);

  const offered = next(receiver, 'offer');
  const disconnectedId = sender.sendFile('receiver', new File(['data'], 'again.txt'), outgoing);
  await offered;
  const disconnected = next(sender, 'failed');
  sender.closePeer(outgoing);
  assert.equal((await disconnected).id, disconnectedId);
});

test('reserves receive capacity until the user dismisses a download', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, incoming } = connect(t);
  receiver.once('transfer:offer', ({ id }) => receiver.acceptFile(id));
  const received = next(receiver, 'complete');
  sender.sendFile('receiver', new File(['x'], 'small.txt'), outgoing);
  const { release } = await received;

  const id = 'a'.repeat(32);
  const payload = { transferId: id, name: 'large.bin', type: '', size: MEMORY_FILE_SIZE, format: 3 };
  receiver.handleFileOffer('sender', payload, incoming);
  const rejected = next(receiver, 'rejected');
  receiver.acceptFile(id);
  assert.match((await rejected).reason, /download limit/);

  release();
  release();
  receiver.handleFileOffer('sender', payload, incoming);
  const started = next(receiver, 'started');
  receiver.acceptFile(id);
  assert.equal((await started).id, id);
});

test('streams to a slow destination with bounded buffering and confirms only after close', { timeout: 5000 }, async t => {
  const { sender, receiver, outgoing, frames, messages } = connect(t);
  const content = Buffer.alloc(3 * 1024 * 1024 + 19);
  for (let index = 0; index < content.length; index += 4093) content[index] = index % 251;
  const written = [];
  let releaseWrite;
  let releaseClose;
  const closed = new Promise(resolve => { releaseClose = resolve; });
  const firstWrite = new Promise(resolve => { releaseWrite = resolve; });
  receiver.once('transfer:offer', ({ id }) => receiver.acceptFile(id, {
    async write(batch) {
      if (!written.length) await firstWrite;
      written.push(batch);
    },
    close: () => closed,
    async abort() { assert.fail('aborted a healthy transfer'); },
  }));
  const saved = next(receiver, 'complete');
  const delivered = next(sender, 'complete');
  sender.sendFile('receiver', new File([content], 'disk.bin'), outgoing);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.ok(frames.reduce((sum, frame) => sum + frame.byteLength, 0) < 3 * 1024 * 1024);
  releaseWrite();
  while (written.reduce((sum, batch) => sum + batch.byteLength, 0) < content.length) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(messages.some(message => message.type === MSG.FILE_COMPLETE), false);
  releaseClose();
  assert.equal((await saved).savedToDisk, true);
  assert.ok((await delivered).id);
  assert.deepEqual(Buffer.concat(written), content);
});

test('aborts an unfinished disk write on disconnect and retains the sender file for retry', { timeout: 5000 }, async t => {
  const { sender, receiver, incoming, outgoing } = connect(t);
  const file = new File([Buffer.alloc(3 * 1024 * 1024)], 'interrupted.bin');
  let writeStarted;
  let releaseWrite;
  const writing = new Promise(resolve => { writeStarted = resolve; });
  const unblock = new Promise(resolve => { releaseWrite = resolve; });
  let aborted = 0;
  receiver.once('transfer:offer', ({ id }) => receiver.acceptFile(id, {
    write() { writeStarted(); return unblock; },
    async close() { assert.fail('committed an incomplete file'); },
    async abort() { aborted++; releaseWrite(); },
  }));
  const failedReceive = next(receiver, 'failed');
  const failedSend = next(sender, 'failed');
  sender.sendFile('receiver', file, outgoing);
  await writing;
  receiver.closePeer(incoming);
  sender.closePeer(outgoing);
  assert.equal((await failedSend).file, file);
  assert.match((await failedReceive).reason, /disconnected/);
  assert.equal(aborted, 1);
});
