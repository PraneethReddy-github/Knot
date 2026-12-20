import assert from 'node:assert/strict';
import test from 'node:test';
import { PeerConnection } from '../src/core/connection.js';

function setup(t, initiator = false) {
  const events = [];
  let pc;
  class MockConnection {
    transceivers = [];

    constructor() {
      pc = this;
      this.connectionState = 'new';
      this.signalingState = 'stable';
    }

    async setRemoteDescription(description) {
      this.remoteDescription = description;
      events.push(['remote', description]);
    }

    async addIceCandidate(candidate) {
      assert.ok(this.remoteDescription);
      events.push(['ice', candidate]);
    }

    async setLocalDescription() {
      this.localDescription = { type: 'answer' };
      events.push(['local']);
    }

    createDataChannel(label) {
      return { label, readyState: 'connecting' };
    }

    addTrack(track, stream) {
      events.push(['add', track, stream.id]);
      const sender = {
        track,
        async replaceTrack(next) {
          this.track = next;
          events.push(['replace', next]);
        },
      };
      this.transceivers.push({ sender, stop: () => events.push(['stop', sender.track]) });
      return sender;
    }

    getTransceivers() { return this.transceivers; }

    close() {
      this.connectionState = 'closed';
    }
  }

  globalThis.RTCPeerConnection = MockConnection;
  t.after(() => { delete globalThis.RTCPeerConnection; });
  const peer = new PeerConnection('peer-2', {
    signal(id, data) { events.push(['signal', id, data]); },
  }, initiator);
  t.after(() => peer.close());
  return { peer, pc, events };
}

test('ICE arriving before SDP is applied after the remote description', async t => {
  const { peer, events } = setup(t);
  const candidate = { candidate: 'early' };
  const offer = { type: 'offer', sdp: 'remote' };
  await peer.handleSignal({ type: 'ice-candidate', candidate });
  assert.deepEqual(events, []);
  await peer.handleSignal({ type: 'sdp', sdp: offer });

  assert.deepEqual(events, [
    ['remote', offer],
    ['ice', candidate],
    ['local'],
    ['signal', 'peer-2', { type: 'sdp', sdp: { type: 'answer' } }],
  ]);
});

test('the initiating peer keeps its local offer during simultaneous negotiation', async t => {
  const { peer, pc, events } = setup(t, true);
  pc.signalingState = 'have-local-offer';
  await peer.handleSignal({ type: 'sdp', sdp: { type: 'offer' } });
  await peer.handleSignal({ type: 'ice-candidate', candidate: { candidate: 'ignored' } });
  assert.deepEqual(events, []);

  const answer = { type: 'answer', sdp: 'remote' };
  await peer.handleSignal({ type: 'sdp', sdp: answer });
  assert.deepEqual(events, [['remote', answer]]);
});

test('replays a stream with its existing sender and starts a fresh track on source change', async t => {
  const { peer, events } = setup(t);
  const first = { kind: 'video', id: 'old-track' };
  const replay = { kind: 'video', id: 'replay-track' };
  const second = { kind: 'video', id: 'new-track' };
  const one = peer.setMediaStream({ id: 'first', getTracks: () => [first] });
  const end = peer.setMediaStream({ id: 'first', getTracks: () => [] });
  const again = peer.setMediaStream({ id: 'first', getTracks: () => [replay] });
  const two = peer.setMediaStream({ id: 'second', getTracks: () => [second] });
  const stop = peer.setMediaStream(null);
  await Promise.all([one, end, again, two, stop]);

  assert.deepEqual(events, [
    ['add', first, 'first'],
    ['replace', null],
    ['replace', replay],
    ['stop', replay],
    ['add', second, 'second'],
    ['stop', second],
  ]);
});
