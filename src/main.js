import { Room } from './core/room.js';
import { isRoomCode } from './core/room-code.js';
import { renderLanding } from './ui/screens/landing.js';
import { renderRoom } from './ui/screens/room.js';

const app = document.getElementById('app');
let currentRoom;
let disposeRoomView;

function landing(options = {}) {
  document.title = 'Knot';
  renderLanding(app, {
    onCreateRoom: () => enterRoom(),
    onJoinRoom: enterRoom,
    onCancel: () => exitRoom(),
    ...options,
  });
}

function exitRoom(options = {}, clearRoute = true) {
  const room = currentRoom;
  currentRoom = undefined;
  disposeRoomView?.();
  disposeRoomView = undefined;
  room?.leave();
  if (clearRoute && location.hash) history.replaceState(null, '', location.pathname + location.search);
  landing(options);
}

function enterRoom(code) {
  if (currentRoom) return;
  if (!window.RTCPeerConnection || !window.WebSocket) {
    exitRoom({ code, error: 'This browser cannot open a WebRTC room. Try a current browser.' });
    return;
  }
  const room = new Room();
  currentRoom = room;
  landing({ code, pending: code ? `Joining ${code}…` : 'Creating room…' });
  const deadline = setTimeout(() => {
    if (room === currentRoom && !disposeRoomView) {
      exitRoom({ code, error: 'Could not reach the room server. Try again.' });
    }
  }, 15_000);

  room.on('signaling:connected', () => {
    if (room !== currentRoom || disposeRoomView) return;
    clearTimeout(deadline);
    const hash = `#/room/${room.code}`;
    if (location.hash !== hash) history.pushState(null, '', hash);
    document.title = `${room.code} · Knot`;
    disposeRoomView = renderRoom(app, room, () => exitRoom());
  });
  room.on('error', ({ message, fatal }) => {
    if (room !== currentRoom || !fatal) return;
    exitRoom({ code: code || undefined, error: message });
  });
  room.on('room:left', () => {
    clearTimeout(deadline);
    if (room === currentRoom) {
      currentRoom = undefined;
      exitRoom();
    }
  });
  if (code) room.join(code);
  else room.create();
}

function handleRoute() {
  const match = /^#\/room\/([A-Z0-9]+)$/i.exec(location.hash);
  if (match && isRoomCode(match[1].toUpperCase())) {
    const code = match[1].toUpperCase();
    if (currentRoom?.code === code) return;
    if (currentRoom) exitRoom({}, false);
    enterRoom(code);
  } else {
    const error = location.hash ? 'This invite link is invalid. Ask the host for their room code.' : undefined;
    exitRoom({ error });
  }
}

window.addEventListener('hashchange', handleRoute);
window.addEventListener('popstate', handleRoute);
window.addEventListener('pagehide', () => {
  const room = currentRoom;
  currentRoom = undefined;
  disposeRoomView?.();
  disposeRoomView = undefined;
  room?.leave();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) handleRoute();
});
handleRoute();
