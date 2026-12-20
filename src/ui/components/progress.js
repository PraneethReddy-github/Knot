import { el } from '../render.js';
import { formatBytes, formatSpeed, numberedName, safeFileName } from '../../utils/format.js';
import { icon } from '../icons.js';
import { MEMORY_FILE_SIZE } from '../../core/transfer.js';
import { showToast } from './toast.js';
import { createZip } from '../../utils/zip.js';

const FINISHED = new Set(['complete', 'rejected', 'cancelled', 'failed']);

const exists = (folder, name) => folder.getFileHandle(name).then(() => true, () => false);

// Creates a new file in the chosen folder without overwriting anything already there.
async function openInFolder({ handle, reserved }, rawName) {
  const clean = safeFileName(rawName);
  let name = clean;
  for (let n = 2; reserved.has(name.toLowerCase()) || await exists(handle, name); n++) name = numberedName(clean, n);
  reserved.add(name.toLowerCase());
  const discard = async () => {
    await handle.removeEntry(name).catch(() => {});
    reserved.delete(name.toLowerCase());
  };
  try {
    const writable = await (await handle.getFileHandle(name, { create: true })).createWritable();
    return {
      write: data => writable.write(data),
      close: () => writable.close(),
      async abort() {
        await writable.abort().catch(() => {});
        await discard();
      },
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

function save(href, name) {
  const link = el('a', { href, download: name, hidden: '' });
  document.body.append(link);
  link.click();
  link.remove();
}

const statusLabels = {
  offer: 'Incoming offer',
  queued: 'Waiting for acceptance',
  started: 'In progress',
  complete: 'Complete',
  rejected: 'Declined',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

export function createTransferList(room) {
  const container = el('ul', { className: 'transfer-list', 'aria-label': 'File transfers' });
  const empty = el('p', { className: 'empty-transfers' }, 'File offers and downloads appear here.');
  const rows = new Map();
  const canSaveToDisk = typeof window.showSaveFilePicker === 'function';
  const canPickFolder = typeof window.showDirectoryPicker === 'function';
  let folder = null;
  let wakeLock = null;

  const bulkButton = (name, action, kind = 'secondary') => el('button', { type: 'button', className: `btn btn-${kind}`, onClick: action }, name);
  const offerLabel = el('span', { className: 'bulk-label' });
  const acceptAllButton = bulkButton('Accept all', acceptAll, canPickFolder ? 'secondary' : 'primary');
  const offerBar = el('div', { className: 'transfer-bulk', hidden: '' },
    offerLabel,
    bulkButton('Decline all', declineAll, 'ghost'),
    acceptAllButton,
    canPickFolder && bulkButton('Save all to folder', saveAllToFolder, 'primary'),
  );
  const autoSave = el('input', { type: 'checkbox', onChange: refreshBulk });
  const autoSaveLabel = el('span');
  const folderBar = el('div', { className: 'transfer-bulk', hidden: '' },
    el('label', { className: 'bulk-select' }, autoSave, autoSaveLabel),
    bulkButton('Change folder', chooseFolder, 'ghost'));
  const selectAll = el('input', { type: 'checkbox', onChange: () => {
    for (const row of downloadable()) row.check.checked = selectAll.checked;
    refreshBulk();
  } });
  const selectLabel = el('span');
  const zipButton = bulkButton('Download as ZIP', downloadZip, 'primary');
  const eachButton = bulkButton('Download each', downloadEach);
  const retryButton = bulkButton('Retry failed', retryFailed, 'primary');
  const clearButton = bulkButton('Clear finished', () => {
    for (const [id, row] of rows) if (FINISHED.has(row.status)) dismiss(id);
  }, 'ghost');
  const downloadBar = el('div', { className: 'transfer-bulk', hidden: '' },
    el('label', { className: 'bulk-select' }, selectAll, selectLabel), eachButton, zipButton, retryButton, clearButton);
  const toolbar = el('div', { className: 'transfer-toolbar' }, folderBar, offerBar, downloadBar);

  const downloadable = () => [...rows.values()].filter(row => row.status === 'complete' && row.blob);
  const pendingOffers = () => [...rows.entries()].filter(([, row]) => row.status === 'offer');
  // Failures and automatic declines (busy, out of room) can be sent again; a person's Decline cannot.
  const retryable = () => [...rows.entries()].filter(([, row]) => row.file &&
    (row.status === 'failed' || (row.status === 'rejected' && row.reason)));
  const targets = () => {
    const ready = downloadable();
    const selected = ready.filter(row => row.check.checked);
    return selected.length ? selected : ready;
  };

  function refreshBulk() {
    const offers = pendingOffers();
    const acceptable = offers.filter(([, row]) => !row.diskOnly).length;
    offerBar.hidden = offers.length < 2;
    offerLabel.textContent = `${offers.length} file offers`;
    acceptAllButton.disabled = acceptable === 0;
    folderBar.hidden = !folder;
    if (folder) autoSaveLabel.textContent = `Save new files to “${folder.handle.name}” automatically`;

    const ready = downloadable();
    const selected = ready.filter(row => row.check.checked).length;
    const finished = [...rows.values()].filter(row => FINISHED.has(row.status)).length;
    const failed = retryable().length;
    downloadBar.hidden = ready.length < 2 && finished < 2 && failed === 0;
    retryButton.hidden = failed === 0;
    retryButton.textContent = `Retry failed (${failed})`;
    for (const node of [selectAll.parentNode, zipButton]) node.hidden = ready.length < 2;
    eachButton.hidden = ready.length < 2 || selected === 1;
    clearButton.hidden = finished < 2;
    selectAll.checked = selected > 0 && selected === ready.length;
    selectAll.indeterminate = selected > 0 && selected < ready.length;
    selectLabel.textContent = selected ? `${selected} of ${ready.length} selected` : `Select all (${ready.length})`;
    if (!zipButton.dataset.busy) {
      zipButton.textContent = selected === 1 ? 'Download selected' : selected ? `Download ${selected} as ZIP` : 'Download all as ZIP';
    }
    eachButton.textContent = selected ? `Download ${selected} separately` : 'Download each';
    holdAwake();
  }

  // Phones drop the connection when the screen sleeps, so keep it on while files move.
  function holdAwake() {
    const busy = [...rows.values()].some(row => row.status === 'queued' || row.status === 'started');
    if (busy && !wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      const held = navigator.wakeLock.request('screen').then((lock) => {
        lock.addEventListener('release', () => { if (wakeLock === held) wakeLock = null; });
        return lock;
      }, () => {
        if (wakeLock === held) wakeLock = null;
        return null;
      });
      wakeLock = held;
    } else if (!busy && wakeLock) {
      const held = wakeLock;
      wakeLock = null;
      void held.then(lock => lock?.release());
    }
  }
  const onVisible = () => { if (document.visibilityState === 'visible') holdAwake(); };
  document.addEventListener('visibilitychange', onVisible);

  async function chooseFolder() {
    try {
      const handle = await window.showDirectoryPicker({ id: 'knot-downloads', mode: 'readwrite', startIn: 'downloads' });
      folder = { handle, reserved: new Set() };
      autoSave.checked = true;
      refreshBulk();
      return true;
    } catch (error) {
      if (error.name !== 'AbortError') showToast('Could not open that folder. Choose another folder.', 'error');
      return false;
    }
  }

  function acceptToFolder(id, row) {
    const target = folder;
    room.acceptTransfer(id, () => openInFolder(target, row.name));
  }

  async function saveAllToFolder() {
    if (!folder && !(await chooseFolder())) return;
    for (const [id, row] of pendingOffers()) acceptToFolder(id, row);
  }

  function retry(id) {
    const row = rows.get(id);
    if (!room.connections.get(row.peerId)?.fileReady) return false;
    if (room.sendFile(row.peerId, row.file)) dismiss(id);
    return true;
  }

  function retryFailed() {
    const waiting = retryable().filter(([id]) => !retry(id)).length;
    if (waiting) showToast(`${waiting} ${waiting === 1 ? 'file is' : 'files are'} waiting for the other device to reconnect. Retry once it is back.`, 'warning');
  }

  function acceptAll() {
    let skipped = 0;
    for (const [id, row] of pendingOffers()) {
      if (row.diskOnly) continue;
      if (row.size > room.transfers.memoryAvailable()) skipped++;
      else room.acceptTransfer(id);
    }
    if (skipped) showToast(`${skipped} ${skipped === 1 ? 'file does' : 'files do'} not fit in the browser download budget. Dismiss finished downloads, then accept again.`, 'warning');
    else if (pendingOffers().length) showToast(canPickFolder ? 'Files over 512 MiB need Save to disk or Save all to folder.' : 'Files over 512 MiB need Save to disk.', 'warning');
  }

  function declineAll() {
    for (const [id, row] of pendingOffers()) room.rejectTransfer(id, row.diskOnly && !canSaveToDisk ? 'disk-required' : undefined);
  }

  async function downloadEach() {
    // Browsers drop rapid back-to-back downloads, so space them out. Chrome may ask once to allow multiple downloads.
    for (const [index, row] of targets().entries()) {
      if (index) await new Promise(resolve => setTimeout(resolve, 400));
      if (row.url) save(row.url, row.name);
    }
  }

  async function downloadZip() {
    const items = targets();
    if (items.length === 1) {
      save(items[0].url, items[0].name);
      return;
    }
    zipButton.disabled = true;
    zipButton.dataset.busy = 'true';
    zipButton.textContent = 'Preparing ZIP…';
    try {
      const zip = await createZip(items.map(row => ({ name: row.name, blob: row.blob })));
      const url = URL.createObjectURL(zip);
      save(url, `knot-${room.code || 'files'}.zip`);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      showToast(error instanceof RangeError ? error.message : 'Could not create the ZIP file.', 'error');
    } finally {
      zipButton.disabled = false;
      delete zipButton.dataset.busy;
      refreshBulk();
    }
  }

  function dismiss(id) {
    const row = rows.get(id);
    if (!row) return;
    if (row.url) URL.revokeObjectURL(row.url);
    row.release?.();
    row.node.remove();
    rows.delete(id);
    empty.hidden = rows.size > 0;
    refreshBulk();
  }

  function update(data, status, peerName) {
    let row = rows.get(data.id);
    if (!row) {
      const meter = el('progress', { max: 100, value: 0, 'aria-label': `Transfer progress for ${data.name}` });
      const meta = el('p', { className: 'transfer-meta' });
      const actions = el('div', { className: 'transfer-actions' });
      const iconSlot = el('span', { className: 'transfer-icon' }, icon(data.direction === 'out' ? 'upload' : 'download'));
      const node = el('li', { className: 'transfer-item' },
        iconSlot,
        el('div', { className: 'transfer-info' },
          el('p', { className: 'transfer-name', title: data.name }, data.name),
          meta,
          meter,
        ),
        actions,
      );
      row = { node, meter, meta, actions, iconSlot, peerName, peerId: data.peerId, name: data.name, size: data.size, diskOnly: data.size > MEMORY_FILE_SIZE };
      rows.set(data.id, row);
      container.prepend(node);
      empty.hidden = true;
    }

    const inbound = data.direction === 'in';
    row.release ??= data.release;
    row.meter.value = Math.round((data.progress || 0) * 100);
    row.meter.hidden = status !== 'started';
    const { diskOnly } = row;
    let detail = data.savedToDisk ? 'Saved to disk' : statusLabels[status];
    if (status === 'started') detail = data.progress ? `${row.meter.value}%${data.speed ? ` · ${formatSpeed(data.speed)}` : ''}` : 'Up next';
    if (status === 'queued' && data.waiting) detail = 'Queued';
    const storageHint = status === 'offer' && diskOnly && !canSaveToDisk
      ? 'Open Knot in desktop Chrome or Edge to accept files this large.'
      : '';
    row.meta.textContent = [row.peerName && `${inbound ? 'From' : 'To'} ${row.peerName}`, formatBytes(data.size), detail, data.reason, storageHint].filter(Boolean).join(' · ');
    if (row.status === status) return;
    row.status = status;
    row.node.dataset.state = status;

    const label = (name) => `${name} ${data.name}`;
    const button = (name, action, kind = 'secondary') => el('button', {
      type: 'button', className: `btn btn-${kind}`, 'aria-label': label(name), onClick: action,
    }, name);
    if (status === 'offer') {
      const decline = button('Decline', () => room.rejectTransfer(data.id, storageHint ? 'disk-required' : undefined), 'ghost');
      const accept = diskOnly ? button('Save to disk', async () => {
        accept.disabled = true;
        try {
          const handle = await window.showSaveFilePicker({ suggestedName: safeFileName(data.name) });
          if (row.status !== 'offer') return;
          room.acceptTransfer(data.id, await handle.createWritable());
        } catch (error) {
          if (error.name !== 'AbortError') showToast('Could not open that save location. Try another location.', 'error');
        } finally {
          accept.disabled = false;
        }
      }, 'primary') : button('Accept', () => room.acceptTransfer(data.id), 'primary');
      if (diskOnly && !canSaveToDisk) accept.disabled = true;
      row.actions.replaceChildren(decline, accept);
    } else if (status === 'queued' || status === 'started') {
      row.actions.replaceChildren(button('Cancel', () => room.cancelTransfer(data.id), 'ghost'));
    } else {
      const controls = [];
      row.file = data.file;
      row.reason = data.reason;
      if (data.file && (status === 'failed' || (status === 'rejected' && data.reason))) {
        controls.push(button('Retry', () => {
          if (!retry(data.id)) showToast('Wait for the other device to reconnect, then retry.', 'warning');
        }, 'primary'));
      }
      if (data.blob) {
        row.blob = data.blob;
        row.url = URL.createObjectURL(data.blob);
        row.check = el('input', { type: 'checkbox', className: 'transfer-check', 'aria-label': `Select ${data.name}`, onChange: refreshBulk });
        row.iconSlot.replaceChildren(row.check);
        controls.push(el('a', {
          className: 'btn btn-secondary', href: row.url, download: data.name, 'aria-label': label('Download'),
        }, icon('download'), 'Download'));
      }
      controls.push(button('Dismiss', () => dismiss(data.id), 'ghost'));
      row.actions.replaceChildren(...controls);
    }
    refreshBulk();
    if (status === 'offer') {
      if (folder && autoSave.checked) queueMicrotask(() => { if (row.status === 'offer') acceptToFolder(data.id, row); });
      else if (pendingOffers().length === 1) showToast(`File offer from ${row.peerName || 'a peer'}.`);
    }
  }

  return {
    container, empty, toolbar, update,
    dispose: () => {
      document.removeEventListener('visibilitychange', onVisible);
      for (const id of rows.keys()) dismiss(id);
      holdAwake();
    },
  };
}
