import { createHash, createHmac } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { isRoomCode } from '../src/core/room-code.js';

const MAX_ROOM_PEERS = 8;
const HOST_RECONNECT_MS = 30_000;
const LEFT_ROOM = 4000;
const FAILED_JOIN_WINDOW_MS = 60_000;

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function reject(ws, message, code) {
  send(ws, { type: 'error', message, code, fatal: true });
  ws.close(1008);
}

function isSignal(data) {
  return (data?.type === 'sdp'
    && ['offer', 'answer'].includes(data.sdp?.type)
    && typeof data.sdp.sdp === 'string')
    || (data?.type === 'ice-candidate' && typeof data.candidate?.candidate === 'string');
}

export function attachSignaling(httpServer, {
  turnUrls = process.env.KNOT_TURN_URLS,
  turnSecret = process.env.KNOT_TURN_SECRET,
  hostReconnectMs = HOST_RECONNECT_MS,
  maxFailedJoins = 20,
} = {}) {
  const turn = turnUrls?.split(',').map(url => url.trim()).filter(Boolean) || [];
  if (Boolean(turn.length) !== Boolean(turnSecret) || turn.some(url => !/^turns?:/.test(url))) {
    throw new Error('Set KNOT_TURN_URLS and KNOT_TURN_SECRET together using TURN URLs.');
  }

  const rooms = new Map();
  // Failed joins per client, so room codes cannot be guessed by brute force.
  const failedJoins = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

  const upgrade = (request, socket, head) => {
    if (new URL(request.url, 'http://localhost').pathname !== '/ws') return;
    sockets.handleUpgrade(request, socket, head, ws => sockets.emit('connection', ws, request));
  };
  httpServer.on('upgrade', upgrade);

  // The host can recover a dropped connection while guests keep the room open.
  function closeRoom(code, room) {
    clearTimeout(room.expiry);
    rooms.delete(code);
    for (const { ws } of room.peers.values()) {
      reject(ws, 'The host ended the room.', 'ROOM_CLOSED');
    }
    room.peers.clear();
  }

  function broadcast(room, message, excludeId) {
    for (const [id, peer] of room.peers) {
      if (id !== excludeId) send(peer.ws, message);
    }
  }

  function displayName(room, peerId, requested) {
    const now = Date.now();
    for (const [id, entry] of room.reservedNames) {
      if (entry.expires <= now) room.reservedNames.delete(id);
    }
    const prior = room.peers.get(peerId)?.info.name ?? room.reservedNames.get(peerId)?.name;
    room.reservedNames.delete(peerId);
    if (prior) return prior;

    const base = (typeof requested === 'string' && requested.trim().slice(0, 40)) || 'Anonymous';
    const named = new Set();
    for (const { info } of room.peers.values()) named.add(info.name.toLowerCase());
    for (const entry of room.reservedNames.values()) named.add(entry.name.toLowerCase());
    let name = base;
    for (let suffix = 2; named.has(name.toLowerCase()); suffix++) name = `${base} (${suffix})`;
    return name;
  }

  function failJoin(client) {
    const now = Date.now();
    let entry = failedJoins.get(client);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + FAILED_JOIN_WINDOW_MS };
      failedJoins.set(client, entry);
    }
    entry.count++;
  }

  function join(ws, message, client) {
    const { room: code, mode, session, name, color } = message || {};
    if (message?.type !== 'join' || !isRoomCode(code) || !['create', 'join'].includes(mode)
      || typeof session !== 'string' || !/^[a-f0-9]{48}$/.test(session)) {
      reject(ws, 'Enter a valid room code.', 'INVALID_ROOM');
      return null;
    }
    const failures = failedJoins.get(client);
    if (failures && failures.reset > Date.now() && failures.count >= maxFailedJoins) {
      reject(ws, 'Too many attempts to join a room. Wait a minute and try again.', 'RATE_LIMITED');
      return null;
    }

    // Hash the private session token so notified peers cannot reuse it.
    const peerId = createHash('sha256').update(session).digest('hex');
    let room = rooms.get(code);
    if (mode === 'create' && !room) {
      room = { hostId: peerId, peers: new Map(), reservedNames: new Map(), expiry: null };
      rooms.set(code, room);
    }
    if (!room) {
      failJoin(client);
      reject(ws, 'Room not found. Check the code or ask the host for a new invite.', 'ROOM_NOT_FOUND');
      return null;
    }
    if (mode === 'create' && room.hostId !== peerId) {
      failJoin(client);
      reject(ws, 'That room code is already in use.', 'ROOM_EXISTS');
      return null;
    }

    const previous = room.peers.get(peerId);
    const guests = room.peers.size - Number(room.peers.has(room.hostId));
    if (!previous && peerId !== room.hostId && guests >= MAX_ROOM_PEERS - 1) {
      reject(ws, 'This room is full.', 'ROOM_FULL');
      return null;
    }
    if (peerId === room.hostId) {
      clearTimeout(room.expiry);
      room.expiry = null;
    }

    const info = {
      peerId,
      name: displayName(room, peerId, name),
      color: typeof color === 'string' && /^#[\da-f]{6}$/i.test(color) ? color : '#777777',
    };
    room.peers.set(peerId, { ws, info });
    if (previous) {
      broadcast(room, { type: 'peer_left', peerId }, peerId);
      previous.ws.terminate();
    }

    const iceServers = [];
    if (turn.length) {
      const expiresAt = Math.floor(Date.now() / 1000) + 86_400;
      const username = `${expiresAt}:${peerId}`;
      const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
      iceServers.push({ urls: turn, username, credential });
    }
    const peers = [...room.peers.values()].map(peer => peer.info).filter(peer => peer.peerId !== peerId);
    send(ws, { type: 'room_info', room: code, peers, yourId: peerId, yourName: info.name, hostId: room.hostId, iceServers });
    broadcast(room, { type: 'peer_joined', ...info }, peerId);
    return { code, room, peerId };
  }

  sockets.on('connection', (ws, request) => {
    // shortcut: trusts the last X-Forwarded-For hop, as set by Tailscale Funnel or a hosting proxy.
    // A server exposed with no proxy lets clients spoof it; key on remoteAddress alone there.
    const client = request?.headers['x-forwarded-for']?.split(',').pop().trim() || request?.socket.remoteAddress || '';
    let membership;
    let alive = true;
    const handshake = setTimeout(() => reject(ws, 'Room connection timed out.', 'HANDSHAKE_TIMEOUT'), 10_000);
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => { alive = true; });
    ws.checkHeartbeat = () => {
      if (!alive) {
        ws.terminate();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        alive = false;
        ws.ping();
      }
    };
    ws.on('message', (raw, binary) => {
      if (binary) return;
      let message;
      try { message = JSON.parse(raw); } catch { return; }
      if (!membership) {
        clearTimeout(handshake);
        if (ws.readyState === WebSocket.OPEN) membership = join(ws, message, client);
        return;
      }

      const { peerId, room } = membership;
      if (room.peers.get(peerId)?.ws !== ws || message?.type !== 'signal' || !isSignal(message.data)) return;
      const target = room.peers.get(message.to);
      if (target && message.to !== peerId && target.ws.bufferedAmount < 512 * 1024) {
        send(target.ws, { type: 'signal', from: peerId, data: message.data });
      }
    });

    ws.on('close', closeCode => {
      clearTimeout(handshake);
      if (!membership) return;
      const { code, room, peerId } = membership;
      const peer = room.peers.get(peerId);
      if (peer?.ws !== ws) return;
      room.peers.delete(peerId);
      if (peerId === room.hostId && closeCode === LEFT_ROOM) {
        closeRoom(code, room);
        return;
      }
      if (closeCode !== LEFT_ROOM) {
        const names = room.reservedNames;
        if (names.size >= MAX_ROOM_PEERS) names.delete(names.keys().next().value);
        names.set(peerId, { name: peer.info.name, expires: Date.now() + hostReconnectMs });
      }
      broadcast(room, { type: 'peer_left', peerId });
      if (peerId === room.hostId) {
        room.expiry = setTimeout(() => closeRoom(code, room), hostReconnectMs);
        room.expiry.unref();
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) ws.checkHeartbeat();
    const now = Date.now();
    for (const [client, entry] of failedJoins) if (entry.reset <= now) failedJoins.delete(client);
  }, 15_000);
  heartbeat.unref();

  function close() {
    clearInterval(heartbeat);
    httpServer.off('upgrade', upgrade);
    httpServer.off('close', close);
    for (const room of rooms.values()) {
      clearTimeout(room.expiry);
      room.peers.clear();
    }
    rooms.clear();
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  }
  httpServer.once('close', close);

  return {
    close,
    status: () => ({
      rooms: rooms.size,
      peers: [...rooms.values()].reduce((count, room) => count + room.peers.size, 0),
    }),
  };
}
