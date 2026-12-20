import { createHmac } from 'node:crypto';
import { once, on } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createKnotServer } from '../server.js';
import { SignalingClient } from '../src/core/signaling.js';

async function start(t, signalingOptions, dist) {
  const { server, signaling } = createKnotServer({ signalingOptions, dist });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    signaling.close();
    server.close(resolve);
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, address: origin.replace('http:', 'ws:') + '/ws', signaling };
}

function join(address, room, mode, session, name) {
  const socket = new WebSocket(address);
  const messages = on(socket, 'message');
  socket.on('open', () => socket.send(JSON.stringify({
    type: 'join', room, mode, session, name,
  })));
  return {
    socket,
    next: async () => JSON.parse((await messages.next()).value[0]),
    signal: (to, data) => socket.send(JSON.stringify({ type: 'signal', to, data })),
  };
}

test('joins only an existing room and relays signaling between its members', { timeout: 5000 }, async t => {
  const { address, origin } = await start(t);
  const missing = join(address, 'ABCDE', 'join', '1'.repeat(48), 'Guest');
  assert.equal((await missing.next()).code, 'ROOM_NOT_FOUND');

  const host = join(address, 'ABCDE', 'create', '2'.repeat(48), 'Host');
  const hostInfo = await host.next();
  assert.equal(hostInfo.type, 'room_info');
  assert.equal(hostInfo.hostId, hostInfo.yourId);
  assert.deepEqual(hostInfo.peers, []);

  const duplicate = join(address, 'ABCDE', 'create', '3'.repeat(48), 'Other host');
  assert.equal((await duplicate.next()).code, 'ROOM_EXISTS');

  const guest = join(address, 'ABCDE', 'join', '1'.repeat(48), 'Guest');
  const guestInfo = await guest.next();
  assert.equal(guestInfo.hostId, hostInfo.hostId);
  assert.equal(guestInfo.peers[0].name, 'Host');
  assert.equal((await host.next()).peerId, guestInfo.yourId);

  const data = { type: 'sdp', sdp: { type: 'offer', sdp: 'sample-description' } };
  guest.signal(hostInfo.hostId, data);
  assert.deepEqual(await host.next(), { type: 'signal', from: guestInfo.yourId, data });

  assert.deepEqual(await (await fetch(origin + '/api/status')).json(), {
    service: 'knot', rooms: 1, peers: 2,
  });

  host.socket.close(4000);
  assert.equal((await guest.next()).code, 'ROOM_CLOSED');
});

test('limits repeated failed joins from one client', { timeout: 5000 }, async t => {
  const { address } = await start(t, { maxFailedJoins: 3 });
  const host = join(address, 'HJKLM', 'create', 'a'.repeat(48), 'Host');
  assert.equal((await host.next()).type, 'room_info');
  for (const code of ['ABCDE', 'ABCDF', 'ABCDG']) {
    assert.equal((await join(address, code, 'join', 'b'.repeat(48), 'Guest').next()).code, 'ROOM_NOT_FOUND');
  }
  assert.equal((await join(address, 'HJKLM', 'join', 'b'.repeat(48), 'Guest').next()).code, 'RATE_LIMITED');
});

test('host can restore membership after a signaling drop', { timeout: 5000 }, async t => {
  const { address, signaling } = await start(t, { hostReconnectMs: 2000 });
  const session = '2'.repeat(48);
  const host = join(address, 'ABCDE', 'create', session, 'Host');
  const hostInfo = await host.next();
  const guest = join(address, 'ABCDE', 'join', '1'.repeat(48), 'Guest');
  const guestInfo = await guest.next();
  assert.equal((await host.next()).type, 'peer_joined');

  host.socket.terminate();
  assert.deepEqual(await guest.next(), { type: 'peer_left', peerId: hostInfo.hostId });
  assert.deepEqual(signaling.status(), { rooms: 1, peers: 1 });

  const returning = join(address, 'ABCDE', 'create', session, 'Host');
  assert.equal((await returning.next()).yourId, hostInfo.hostId);
  assert.equal((await guest.next()).type, 'peer_joined');

  const replacement = join(address, 'ABCDE', 'create', session, 'Host');
  assert.equal((await replacement.next()).yourId, hostInfo.hostId);
  assert.equal((await guest.next()).type, 'peer_left');
  assert.equal((await guest.next()).type, 'peer_joined');
  const data = { type: 'ice-candidate', candidate: { candidate: 'sample-candidate' } };
  guest.signal(hostInfo.hostId, data);
  assert.deepEqual(await replacement.next(), { type: 'signal', from: guestInfo.yourId, data });
  assert.deepEqual(signaling.status(), { rooms: 1, peers: 2 });
});

test('duplicate display names keep distinct room labels across a reconnect', { timeout: 5000 }, async t => {
  const { address } = await start(t);
  const host = join(address, 'ABCDE', 'create', '2'.repeat(48), 'Lee');
  assert.equal((await host.next()).yourName, 'Lee');

  const guest = join(address, 'ABCDE', 'join', '1'.repeat(48), 'Lee');
  assert.equal((await guest.next()).yourName, 'Lee (2)');
  assert.equal((await host.next()).name, 'Lee (2)');
  guest.socket.terminate();
  assert.equal((await host.next()).type, 'peer_left');

  const next = join(address, 'ABCDE', 'join', '3'.repeat(48), 'Lee');
  assert.equal((await next.next()).yourName, 'Lee (3)');
  assert.equal((await host.next()).name, 'Lee (3)');
  const returning = join(address, 'ABCDE', 'join', '1'.repeat(48), 'Lee');
  assert.equal((await returning.next()).yourName, 'Lee (2)');
});

test('issued TURN credentials use the temporary coturn format', { timeout: 5000 }, async t => {
  const turnSecret = 'relay-test-secret';
  const turnUrls = 'turn:relay.example.test:3478,turns:relay.example.test:5349';
  const { address } = await start(t, { turnUrls, turnSecret });
  const host = join(address, 'ABCDE', 'create', '2'.repeat(48), 'Host');
  const { yourId, iceServers: [server] } = await host.next();

  assert.deepEqual(server.urls, turnUrls.split(','));
  const [expires, id] = server.username.split(':');
  assert.equal(id, yourId);
  assert.ok(Number(expires) > Date.now() / 1000);
  assert.equal(server.credential, createHmac('sha1', turnSecret).update(server.username).digest('base64'));
});

test('room handshake rejection reaches the client without reconnecting', { timeout: 5000 }, async t => {
  const { address } = await start(t);
  if (!globalThis.WebSocket) {
    globalThis.WebSocket = WebSocket;
    t.after(() => { delete globalThis.WebSocket; });
  }
  const client = new SignalingClient(address);
  let connected = 0;
  client.on('connected', () => { connected++; });
  const rejected = new Promise(resolve => client.once('error', resolve));
  client.connect('ABCDE', { name: 'Guest' }, 'join');
  assert.equal((await rejected).code, 'ROOM_NOT_FOUND');
  assert.equal(connected, 0);
  assert.equal(client.connected, false);
});

test('production HTTP serves the entry and hashed assets with their own cache rules', { timeout: 5000 }, async t => {
  const dist = await mkdtemp(joinPath(tmpdir(), 'knot-dist-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await mkdir(joinPath(dist, 'assets'));
  await Promise.all([
    writeFile(joinPath(dist, 'index.html'), '<title>Knot</title>'),
    writeFile(joinPath(dist, 'assets', 'app-hash.js'), 'export {};'),
  ]);
  const { origin } = await start(t, undefined, dist);

  const entry = await fetch(origin);
  assert.equal(await entry.text(), '<title>Knot</title>');
  assert.equal(entry.headers.get('cache-control'), 'no-cache');
  const script = await fetch(origin + '/assets/app-hash.js', { method: 'HEAD' });
  assert.equal(script.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.match(script.headers.get('cache-control'), /immutable/);
  assert.equal(await script.text(), '');
  assert.equal((await fetch(origin + '/assets/missing.js')).status, 404);
});
