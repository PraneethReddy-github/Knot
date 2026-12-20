import { el, mount } from '../render.js';
import { icon } from '../icons.js';
import { createPeerList } from '../components/peer-list.js';
import { createFileDrop } from '../components/file-drop.js';
import { createPlayer } from '../components/player.js';
import { createTransferList } from '../components/progress.js';
import { createMediaLibrary } from '../components/media-library.js';
import { showToast } from '../components/toast.js';
import { MAX_FILE_SIZE, MEMORY_FILE_SIZE } from '../../core/transfer.js';
import { formatBytes } from '../../utils/format.js';

export function renderRoom(app, room, onLeave) {
  const player = createPlayer(room);
  const transferList = createTransferList(room);
  const peers = el('div', { className: 'room-peers' });
  const peopleCount = el('span', { className: 'people-count' });
  const statusLabel = el('span', {}, 'Room connected');
  const status = el('div', { className: 'room-status', role: 'status', dataset: { state: 'connected' } },
    el('span', { className: 'status-dot', 'aria-hidden': 'true' }), statusLabel,
  );
  const recipient = el('select', { id: 'file-recipient', className: 'input-field' });
  const recipientField = el('div', { className: 'share-recipient' }, el('label', { for: 'file-recipient' }, 'Send to'), recipient);
  const sendFiles = (files) => {
    for (const file of files) {
      if (recipient.value) room.sendFile(recipient.value, file);
      else room.sendFileToAll(file);
    }
  };
  const fileDrop = createFileDrop(sendFiles);
  const jellyfin = room.isHost ? createMediaLibrary('jellyfin', file => room.streamVideo(file), () => room.sync?.canCapture) : null;
  const immich = createMediaLibrary('immich', file => sendFiles([file]),
    () => [...room.connections.values()].some(connection => connection.fileReady));

  function refreshPeers() {
    peopleCount.textContent = String(room.peers.size + 1);
    peers.replaceChildren(createPeerList(room.peers, room.identity, room.hostId));
    const ready = Array.from(room.peers.values()).filter((peer) => room.connections.get(peer.id)?.fileReady);
    const selected = recipient.value;
    recipient.replaceChildren(
      el('option', { value: '' }, 'Everyone'),
      ...ready.map((peer) => el('option', { value: peer.id }, peer.name)),
    );
    recipient.value = ready.some((peer) => peer.id === selected) ? selected : '';
    recipientField.hidden = ready.length < 2;
    fileDrop.setReady(ready.length > 0);
  }

  const inviteUrl = new URL(location.href);
  inviteUrl.hash = `/room/${room.code}`;
  const linkField = el('input', { className: 'input-field invite-link', readonly: '', value: inviteUrl.href, 'aria-label': 'Invite link' });
  const inviteFallback = el('div', { className: 'invite-fallback', hidden: '' }, linkField);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl.href);
      showToast('Invite link copied.', 'success');
    } catch {
      inviteFallback.hidden = false;
      linkField.focus();
      linkField.select();
    }
  };
  const copyButton = () => el('button', { type: 'button', className: 'btn btn-secondary', onClick: copyLink }, icon('link'), 'Copy invite');
  const sectionButton = (label, glyph, id) => el('button', {
    className: 'btn btn-ghost', type: 'button', 'aria-label': `Go to ${label.toLowerCase()}`,
    onClick: () => {
      const heading = document.getElementById(id);
      heading?.scrollIntoView({ block: 'start' });
      heading?.focus({ preventScroll: true });
    },
  }, icon(glyph), label);

  mount(app, el('div', { className: 'room-shell' },
    el('header', { className: 'topbar room-topbar' },
      el('div', { className: 'brand' }, el('img', { src: '/knot.svg', alt: '', width: 24, height: 24 }), 'Knot'),
      el('div', { className: 'room-identifier' },
        el('span', { className: 'room-label' }, 'Room '), el('span', { id: 'room-code-display' }, room.code),
      ),
      el('nav', { className: 'room-nav', 'aria-label': 'Room sections' },
        sectionButton('Video', 'video', 'watch-title'),
        sectionButton('Files', 'file', 'files-title'),
        sectionButton('People', 'people', 'people-title'),
      ),
      el('div', { className: 'topbar-actions' }, copyButton(), el('button', { type: 'button', className: 'btn btn-ghost', onClick: onLeave }, icon('leave'), 'Leave')),
    ),
    el('div', { className: 'room-layout' },
      el('main', { className: 'room-workspace' },
        el('section', { className: 'watch-section', 'aria-labelledby': 'watch-title' },
          el('h1', { id: 'watch-title', tabindex: '-1' }, 'Watch together'),
          player.container,
          jellyfin?.container,
        ),
        el('section', { className: 'sharing-section', 'aria-labelledby': 'files-title' },
          el('div', { className: 'section-heading' },
            el('div', {}, el('h2', { id: 'files-title', tabindex: '-1' }, 'Share files'),
              el('p', {}, `Up to ${formatBytes(MEMORY_FILE_SIZE)} in browser or ${formatBytes(MAX_FILE_SIZE)} when the recipient saves directly to disk.`)),
            recipientField,
          ),
          fileDrop.container,
          immich.container,
          el('h3', { className: 'transfers-title' }, 'Transfers'),
          transferList.toolbar,
          transferList.empty,
          transferList.container,
        ),
      ),
      el('aside', { className: 'room-sidebar', 'aria-labelledby': 'people-title' },
        status,
        el('h2', { id: 'people-title', tabindex: '-1' }, 'People', peopleCount),
        peers,
        el('div', { className: 'room-invite' },
          el('h3', {}, 'Invite someone'),
          el('p', {}, 'Share the link or give them this room code.'),
          el('div', { className: 'invite-code' }, room.code),
          inviteFallback,
        ),
      ),
    ),
  ));

  const listeners = [];
  for (const event of ['peer:joined', 'peer:left', 'peer:connected', 'peer:disconnected', 'peer:updated']) {
    listeners.push(room.on(event, refreshPeers));
  }
  for (const [event, state, label] of [
    ['signaling:connected', 'connected', 'Room connected'],
    ['signaling:disconnected', 'connecting', 'Reconnecting…'],
  ]) {
    listeners.push(room.on(event, () => {
      status.dataset.state = state;
      statusLabel.textContent = label;
      refreshPeers();
    }));
  }
  for (const event of ['offer', 'queued', 'started', 'progress', 'complete', 'cancelled', 'rejected', 'failed']) {
    listeners.push(room.on(`transfer:${event}`, (data) => {
      transferList.update(data, event === 'progress' ? 'started' : event, room.peers.get(data.peerId)?.name);
      if (event === 'offer') showToast(`File offer from ${room.peers.get(data.peerId)?.name || 'a peer'}.`);
    }));
  }
  listeners.push(room.on('error', ({ message, fatal }) => { if (!fatal) showToast(message, 'error'); }));
  refreshPeers();

  return () => {
    for (const unsubscribe of listeners) unsubscribe();
    jellyfin?.dispose();
    immich.dispose();
    transferList.dispose();
  };
}
