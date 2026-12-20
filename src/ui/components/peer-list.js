import { el } from '../render.js';
import { getInitial } from '../../utils/identity.js';

export function createPeerList(peers, self, hostId) {
  return el('ul', { className: 'peer-list' },
    createPeerItem(self, self.id === hostId, true),
    ...Array.from(peers.values(), (peer) => createPeerItem(peer, peer.id === hostId, false)),
  );
}

function createPeerItem(peer, host, self) {
  const state = self ? 'connected' : peer.state;
  const label = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected', failed: 'Connection failed' }[state] || 'Connecting…';
  return el('li', { className: 'peer-item' },
    el('span', { className: 'avatar', 'aria-hidden': 'true', style: {
      backgroundColor: `color-mix(in srgb, ${peer.color} 27%, var(--surface))`,
    } }, getInitial(peer.name)),
    el('div', { className: 'peer-info' },
      el('div', { className: 'peer-name', title: peer.name }, peer.name, self ? el('span', {}, ' (you)') : null),
      el('div', { className: 'peer-status' },
        el('span', { className: 'status-dot', dataset: { state }, 'aria-hidden': 'true' }),
        host ? `Host · ${label}` : label,
      ),
    ),
  );
}
