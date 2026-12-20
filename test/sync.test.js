import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';
import { MSG } from '../src/core/protocol.js';
import { SyncController } from '../src/core/sync.js';

class FakeStream extends EventTarget {
  stopped = false;

  constructor(id) {
    super();
    this.id = id;
  }

  getTracks() {
    return [{ stop: () => { this.stopped = true; } }];
  }
}

class HostVideo extends EventTarget {
  currentTime = 0;
  duration = 60;
  videoWidth = 640;
  paused = true;
  ended = false;
  stream = new FakeStream('first');

  get currentSrc() { return this.src; }
  captureStream() { return this.stream; }
  removeAttribute(name) { delete this[name]; }
  load() {}

  async play() {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  }

  pause() {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}

const videoFile = (name) => Object.assign(new Blob(['video']), { name });

function recordConnection() {
  return {
    stream: null,
    messages: [],
    setMediaStream(stream) { this.stream = stream; },
    sendControl(type, data) { this.messages.push({ type, ...data }); },
  };
}

test('publishes the host timeline and active stream, then releases it on replacement', async (t) => {
  const connection = recordConnection();
  const sync = new SyncController(true, new Map([['guest', connection]]));
  t.after(() => sync.dispose());
  const video = new HostVideo();
  sync.setVideoElement(video);
  sync.streamVideo(videoFile('first.webm'));
  const firstUrl = video.src;
  const first = video.stream;
  video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(connection.stream, first);
  assert.equal(connection.messages.at(-1).type, MSG.SYNC_STATE);
  assert.equal(connection.messages.at(-1).mediaName, 'first.webm');

  sync.hostSeek(15);
  await sync.hostPlay();
  assert.equal(connection.messages.at(-1).position, 15);
  assert.equal(connection.messages.at(-1).playing, true);

  const lateGuest = recordConnection();
  sync.connectPeer(lateGuest);
  assert.equal(lateGuest.stream, first);
  assert.equal(lateGuest.messages.at(-1).position, 15);

  sync.hostPause();
  assert.equal(connection.messages.at(-1).playing, false);
  video.currentTime = 60;
  video.ended = true;
  video.dispatchEvent(new Event('ended'));
  assert.equal(connection.messages.at(-1).ended, true);

  video.stream = new FakeStream('second');
  sync.streamVideo(videoFile('second.webm'));
  assert.equal(first.stopped, true);
  assert.equal(resolveObjectURL(firstUrl), undefined);
  assert.equal(connection.messages.at(-1).streamId, null);
  video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(connection.stream, video.stream);
  assert.equal(connection.messages.at(-1).mediaName, 'second.webm');

  sync.stopVideo();
  assert.equal(video.stream.stopped, true);
  assert.equal(connection.stream, null);
  assert.equal(connection.messages.at(-1).streamId, null);
});

test('failed host playback stays paused and an unreadable file is released', async (t) => {
  const connection = recordConnection();
  const sync = new SyncController(true, new Map([['guest', connection]]));
  t.after(() => sync.dispose());
  const video = new HostVideo();
  video.play = () => Promise.reject(new Error('decode failed'));
  sync.setVideoElement(video);
  sync.streamVideo(videoFile('video.webm'));
  video.dispatchEvent(new Event('loadedmetadata'));
  await sync.hostPlay();
  assert.equal(connection.messages.at(-1).playing, false);
  assert.match(sync.error, /Press Play/);

  const url = video.src;
  video.dispatchEvent(new Event('error'));
  assert.equal(connection.stream, null);
  assert.equal(resolveObjectURL(url), undefined);
  assert.match(sync.error, /could not be opened/);
});

test('shares videos with unknown duration and enables seeking when it becomes known', (t) => {
  const connection = recordConnection();
  const sync = new SyncController(true, new Map([['guest', connection]]));
  t.after(() => sync.dispose());
  const video = new HostVideo();
  video.duration = Infinity;
  sync.setVideoElement(video);
  sync.streamVideo(videoFile('recording.webm'));
  video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(connection.stream, video.stream);
  assert.equal(connection.messages.at(-1).duration, null);
  sync.hostSeek(8);
  assert.equal(video.currentTime, 0);

  video.duration = 20;
  video.dispatchEvent(new Event('durationchange'));
  assert.equal(connection.messages.at(-1).duration, 20);
  sync.hostSeek(8);
  assert.equal(video.currentTime, 8);
});

test('guests match metadata and tracks in either order without seeking the live element', async () => {
  const sync = new SyncController(false, new Map());
  const video = {
    srcObject: null,
    plays: 0,
    async play() { this.plays++; },
    pause() { assert.fail('The live element should not be paused by host state'); },
    set currentTime(_) { assert.fail('The live element should not be seeked'); },
  };
  const handle = (streamId, details = {}) => sync.handleSyncMessage({ payload: {
    streamId,
    mediaName: 'clip.webm',
    duration: 30,
    position: 15,
    playing: false,
    ended: false,
    ...details,
  } });
  const first = new FakeStream('first');
  sync.attachTrack({ streams: [first] });
  handle('first');
  sync.setVideoElement(video);
  assert.equal(video.srcObject, first);
  assert.equal(video.plays, 1);

  handle('first', { position: 20, playing: true, timestamp: Date.now() + 10 ** 8 });
  assert.equal(sync.state.position, 20);
  assert.equal(video.plays, 1);
  handle('first', { position: Infinity });
  assert.equal(sync.state.position, 20);

  handle('second');
  assert.equal(video.srcObject, null);
  sync.attachTrack({ streams: [first] });
  assert.equal(video.srcObject, null);
  const second = new FakeStream('second');
  sync.attachTrack({ streams: [second] });
  assert.equal(video.srcObject, second);
  assert.equal(video.plays, 2);

  sync.disconnectHost();
  assert.equal(video.srcObject, null);
  assert.equal(sync.state.streamId, null);

  handle('second', { position: 25, playing: true });
  assert.equal(video.srcObject, null);
  const reconnected = new FakeStream('second');
  sync.attachTrack({ streams: [reconnected] });
  assert.equal(video.srcObject, reconnected);
  assert.equal(video.plays, 3);
  assert.equal(sync.state.position, 25);
});
