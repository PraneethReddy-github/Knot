import EventBus from '../utils/events.js';
import { MSG } from './protocol.js';

const emptyState = () => ({
  streamId: null,
  mediaName: null,
  duration: 0,
  position: 0,
  playing: false,
  ended: false,
});

export class SyncController extends EventBus {
  constructor(isHost, connections) {
    super();
    this._isHost = isHost;
    this._connections = connections;
    this._state = emptyState();
    this._remoteStreams = new Map();
    this._lastBroadcast = 0;
  }

  get state() { return this._state; }
  get canCapture() { return !!(this._video?.captureStream || this._video?.mozCaptureStream); }
  get loading() { return this._loading; }
  get error() { return this._error; }

  setVideoElement(video) {
    this._videoEvents?.abort();
    this._videoEvents = new AbortController();
    this._video = video;
    if (!this._isHost) {
      this._attachRemoteStream();
      return;
    }

    const options = { signal: this._videoEvents.signal };
    video.addEventListener('loadedmetadata', () => this._startCapture(), options);
    video.addEventListener('error', () => {
      if (this._url) this._failVideo('This video could not be opened. Try a different file or format.');
    }, options);
    video.addEventListener('timeupdate', () => {
      this._readVideoState();
      if (this._state.playing && performance.now() - this._lastBroadcast >= 1000) this._sendState();
    }, options);
    for (const event of ['playing', 'pause', 'seeked', 'ended', 'durationchange']) {
      video.addEventListener(event, () => this._broadcastVideoState(), options);
    }
  }

  streamVideo(file) {
    if (!this._isHost || !this.canCapture) return;
    this.stopVideo();
    this._url = URL.createObjectURL(file);
    this._filename = file.name.slice(0, 255);
    this._loading = true;
    this._video.src = this._url;
    this.emit('change');
  }

  stopVideo() {
    if (!this._isHost) return;
    const hadStream = !!this._mediaStream;
    this._releaseCapture();
    if (hadStream) {
      for (const connection of this._connections.values()) connection.setMediaStream(null);
      this._sendState();
    }
    this.emit('change');
  }

  async hostPlay() {
    if (!this._isHost || !this._mediaStream) return;
    const stream = this._mediaStream;
    this._error = null;
    try {
      await this._video.play();
    } catch {
      if (stream !== this._mediaStream) return;
      this._error = 'Playback did not start. Press Play to retry.';
      this.emit('change');
    }
  }

  hostPause() {
    if (this._isHost && this._mediaStream) this._video.pause();
  }

  hostSeek(position) {
    if (!this._isHost || !this._mediaStream || this._state.duration === null || !Number.isFinite(position)) return;
    this._video.currentTime = Math.max(0, Math.min(this._state.duration, position));
  }

  connectPeer(connection) {
    if (!this._isHost) return;
    if (this._mediaStream) connection.setMediaStream(this._mediaStream);
    connection.sendControl(MSG.SYNC_STATE, this._state);
  }

  handleSyncMessage({ payload }) {
    if (this._isHost || !payload) return;
    const { streamId, mediaName, duration, position, playing, ended } = payload;
    if (streamId === null) {
      this._remoteStreams.delete(this._state.streamId);
      this._state = emptyState();
    } else {
      if (typeof streamId !== 'string' || !streamId || streamId.length > 128 ||
          typeof mediaName !== 'string' || mediaName.length > 255 ||
          (duration !== null && (!Number.isFinite(duration) || duration <= 0)) ||
          !Number.isFinite(position) ||
          typeof playing !== 'boolean' || typeof ended !== 'boolean') return;
      if (streamId !== this._state.streamId) this._remoteStreams.delete(this._state.streamId);
      this._state = {
        streamId, mediaName, duration,
        position: Math.max(0, Math.min(position, duration ?? Infinity)),
        playing, ended,
      };
    }
    this._attachRemoteStream();
    this.emit('change');
  }

  attachTrack(event) {
    if (this._isHost) return;
    for (const stream of event.streams) {
      this._remoteStreams.set(stream.id, stream);
      if (this._remoteStreams.size > 3) {
        const oldestPending = [...this._remoteStreams.keys()].find(id => id !== this._state.streamId);
        this._remoteStreams.delete(oldestPending);
      }
    }
    this._attachRemoteStream();
    this.emit('change');
  }

  disconnectHost() {
    if (this._isHost) return;
    this._remoteStreams.clear();
    this._state = emptyState();
    this._attachRemoteStream();
    this.emit('change');
  }

  dispose() {
    this._videoEvents?.abort();
    if (this._isHost) this._releaseCapture();
    else this.disconnectHost();
    this._video = null;
  }

  _startCapture() {
    if (!this._loading || this._video.currentSrc !== this._url) return;
    const video = this._video;
    if (!(video.duration > 0) || !video.videoWidth) {
      this._failVideo('Choose a video file that plays in this browser.');
      return;
    }
    try {
      const capture = video.captureStream || video.mozCaptureStream;
      this._mediaStream = capture.call(video);
    } catch {
      this._failVideo('This video could not be shared. Try a different file.');
      return;
    }
    this._loading = false;
    this._state = {
      ...emptyState(),
      streamId: this._mediaStream.id,
      mediaName: this._filename,
    };
    this._captureEvents = new AbortController();
    for (const event of ['addtrack', 'removetrack']) {
      this._mediaStream.addEventListener(event, () => this._updateTracks(), { signal: this._captureEvents.signal });
    }
    this._updateTracks();
    this._broadcastVideoState();
  }

  _updateTracks() {
    for (const peer of this._connections.values()) peer.setMediaStream(this._mediaStream);
  }

  _readVideoState() {
    if (!this._mediaStream) return;
    Object.assign(this._state, {
      duration: Number.isFinite(this._video.duration) ? this._video.duration : null,
      position: this._video.currentTime,
      playing: !this._video.paused && !this._video.ended,
      ended: this._video.ended,
    });
    this.emit('change');
  }

  _broadcastVideoState() {
    if (!this._mediaStream) return;
    this._readVideoState();
    this._sendState();
  }

  _sendState() {
    this._lastBroadcast = performance.now();
    for (const connection of this._connections.values()) connection.sendControl(MSG.SYNC_STATE, this._state);
  }

  _attachRemoteStream() {
    if (!this._video) return;
    // Signaling and data channels can deliver the track and its metadata in either order.
    const stream = this._remoteStreams.get(this._state.streamId) ?? null;
    if (stream === this._video.srcObject) return;
    this._video.srcObject = stream;
    if (stream) this._video.play().catch(() => this.emit('change'));
  }

  _failVideo(message) {
    this.stopVideo();
    this._error = message;
    this.emit('change');
  }

  _releaseCapture() {
    this._captureEvents?.abort();
    for (const track of this._mediaStream?.getTracks() ?? []) track.stop();
    this._mediaStream = null;
    this._state = emptyState();
    this._loading = false;
    this._error = null;
    if (this._url) {
      this._video.pause();
      this._video.removeAttribute('src');
      this._video.load();
      URL.revokeObjectURL(this._url);
      this._url = null;
    }
  }
}
