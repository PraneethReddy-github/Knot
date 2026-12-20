import { el } from '../render.js';
import { formatBytes, formatSpeed } from '../../utils/format.js';
import { icon } from '../icons.js';
import { MEMORY_FILE_SIZE } from '../../core/transfer.js';
import { showToast } from './toast.js';
import { createZip } from '../../utils/zip.js';

const FINISHED = new Set(['complete', 'rejected', 'cancelled', 'failed']);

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

  const bulkButton = (name, action, kind = 'secondary') => el('button', { type: 'button', className: `btn btn-${kind}`, onClick: action }, name);
  const offerLabel = el('span', { className: 'bulk-label' });
  const offerBar = el('div', { className: 'transfer-bulk', hidden: '' },
    offerLabel,
    bulkButton('Decline all', declineAll, 'ghost'),
    bulkButton('Accept all', acceptAll, 'primary'),
  );
  const selectAll = el('input', { type: 'checkbox', onChange: () => {
    for (const row of downloadable()) row.check.checked = selectAll.checked;
    refreshBulk();
  } });
  const selectLabel = el('span');
  const zipButton = bulkButton('Download as ZIP', downloadZip, 'primary');
  const eachButton = bulkButton('Download each', downloadEach);
  const clearButton = bulkButton('Clear finished', () => {
    for (const [id, row] of rows) if (FINISHED.has(row.status)) dismiss(id);
  }, 'ghost');
  const downloadBar = el('div', { className: 'transfer-bulk', hidden: '' },
    el('label', { className: 'bulk-select' }, selectAll, selectLabel), eachButton, zipButton, clearButton);
  const toolbar = el('div', { className: 'transfer-toolbar' }, offerBar, downloadBar);

  const downloadable = () => [...rows.values()].filter(row => row.status === 'complete' && row.blob);
  const pendingOffers = () => [...rows.entries()].filter(([, row]) => row.status === 'offer');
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
    offerBar.lastChild.disabled = acceptable === 0;

    const ready = downloadable();
    const selected = ready.filter(row => row.check.checked).length;
    const finished = [...rows.values()].filter(row => FINISHED.has(row.status)).length;
    downloadBar.hidden = ready.length < 2 && finished < 2;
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
  }

  function acceptAll() {
    let skipped = 0;
    for (const [id, row] of pendingOffers()) {
      if (row.diskOnly) continue;
      if (row.size > room.transfers.memoryAvailable()) skipped++;
      else room.acceptTransfer(id);
    }
    if (skipped) showToast(`${skipped} ${skipped === 1 ? 'file does' : 'files do'} not fit in the browser download budget. Dismiss finished downloads, then accept again.`, 'warning');
    else if (pendingOffers().length) showToast('Large files still need Save to disk.', 'warning');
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
      row = { node, meter, meta, actions, iconSlot, peerName, name: data.name, size: data.size, diskOnly: data.size > MEMORY_FILE_SIZE };
      rows.set(data.id, row);
      container.prepend(node);
      empty.hidden = true;
    }

    const inbound = data.direction === 'in';
    row.release ??= data.release;
    row.meter.value = Math.round((data.progress || 0) * 100);
    row.meter.hidden = status !== 'started';
    const { diskOnly } = row;
    const detail = status === 'started'
      ? `${row.meter.value}%${data.speed ? ` · ${formatSpeed(data.speed)}` : ''}`
      : data.savedToDisk ? 'Saved to disk' : statusLabels[status];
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
          const handle = await window.showSaveFilePicker({ suggestedName: data.name.replace(/[<>:"/\\|?*]/g, '_') });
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
      if (status === 'failed' && data.file) {
        controls.push(button('Retry', () => {
          if (!room.connections.get(data.peerId)?.fileReady) {
            showToast('Wait for the other device to reconnect, then retry.', 'warning');
            return;
          }
          if (room.sendFile(data.peerId, data.file)) dismiss(data.id);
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
  }

  return { container, empty, toolbar, update, dispose: () => { for (const id of rows.keys()) dismiss(id); } };
}
