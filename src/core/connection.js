import EventBus from '../utils/events.js';
import { createMessage, parseMessage } from './protocol.js';

const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export class PeerConnection extends EventBus {
  constructor(remotePeerId, signaling, isInitiator, iceServers = []) {
    super();
    this.remotePeerId = remotePeerId;
    this._signaling = signaling;
    this._isInitiator = isInitiator;
    this._pc = new RTCPeerConnection({ iceServers: [...STUN_SERVERS, ...iceServers] });
    this._controlChannel = null;
    this._fileChannel = null;
    this._makingOffer = false;
    this._ignoringOffer = false;
    this._earlyCandidates = [];
    this._signalQueue = Promise.resolve();
    this._mediaQueue = Promise.resolve();
    this._mediaSenders = new Map();
    this._mediaStreamId = null;
    this._restarted = false;

    const pc = this._pc;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && this._pc === pc) {
        this._signal({ type: 'ice-candidate', candidate: candidate.toJSON() });
      }
    };
    pc.onnegotiationneeded = async () => {
      try {
        this._makingOffer = true;
        await pc.setLocalDescription();
        if (this._pc === pc) this._signal({ type: 'sdp', sdp: pc.localDescription });
      } catch {
        if (this._pc === pc) this.emit('error', { message: 'Peer connection negotiation failed.' });
      } finally {
        this._makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => {
      if (this._pc !== pc) return;
      const state = pc.connectionState;
      this.emit('state', state);
      if (state === 'connected') this._restarted = false;
      if (state === 'failed' && this._isInitiator && !this._restarted) {
        this._restarted = true;
        pc.restartIce();
      }
    };
    pc.ontrack = event => {
      if (this._pc === pc) this.emit('track', event);
    };
    pc.ondatachannel = ({ channel }) => this._bindChannel(channel);

    if (isInitiator) {
      this._bindChannel(pc.createDataChannel('knot-control', { ordered: true }));
      this._bindChannel(pc.createDataChannel('knot-file', { ordered: true }));
    }
  }

  get state() { return this._pc?.connectionState ?? 'closed'; }
  get fileReady() {
    return this._fileChannel?.readyState === 'open' && this.state === 'connected';
  }
  get controlReady() { return this._controlChannel?.readyState === 'open'; }
  get fileChannelBufferedAmount() { return this._fileChannel?.bufferedAmount ?? 0; }

  _bindChannel(channel) {
    const file = channel.label === 'knot-file';
    const kind = file ? 'file' : 'control';
    const field = file ? '_fileChannel' : '_controlChannel';
    if (!this._pc || (!file && channel.label !== 'knot-control') || this[field]) {
      channel.close();
      return;
    }
    this[field] = channel;
    if (file) channel.binaryType = 'arraybuffer';

    const open = () => {
      if (this[field] === channel) this.emit(`${kind}:open`);
    };
    channel.onopen = open;
    channel.onclose = () => {
      if (this[field] !== channel) return;
      this[field] = null;
      this.emit(`${kind}:close`);
    };
    channel.onmessage = ({ data }) => {
      if (this[field] !== channel) return;
      if (file && data instanceof ArrayBuffer) {
        this.emit('file:data', data);
        return;
      }
      const message = parseMessage(data);
      if (message && typeof message.type === 'string') {
        this.emit(file ? 'file:message' : 'message', message);
      }
    };
    if (channel.readyState === 'open') queueMicrotask(open);
  }

  _signal(data) {
    this._signaling.signal(this.remotePeerId, data);
  }

  handleSignal(data) {
    this._signalQueue = this._signalQueue.then(async () => {
      const pc = this._pc;
      if (!pc) return;
      if (data.type === 'sdp') {
        const description = data.sdp;
        // The channel initiator keeps its offer when both peers make one at once.
        this._ignoringOffer = this._isInitiator && description.type === 'offer'
          && (this._makingOffer || pc.signalingState !== 'stable');
        if (this._ignoringOffer) return;

        await pc.setRemoteDescription(description);
        const candidates = this._earlyCandidates.splice(0);
        for (const candidate of candidates) {
          try { await pc.addIceCandidate(candidate); } catch {}
        }
        if (description.type === 'offer') {
          await pc.setLocalDescription();
          if (this._pc === pc) this._signal({ type: 'sdp', sdp: pc.localDescription });
        }
      } else if (data.type === 'ice-candidate' && data.candidate && !this._ignoringOffer) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else if (this._earlyCandidates.length < 128) this._earlyCandidates.push(data.candidate);
      }
    }).catch(() => {
      if (this._pc) this.emit('error', { message: 'Peer connection negotiation failed.' });
    });
    return this._signalQueue;
  }

  sendControl(type, payload = {}) {
    return this._send(this._controlChannel, JSON.stringify(createMessage(type, payload)));
  }

  sendFileData(buffer) {
    return this._send(this._fileChannel, buffer);
  }

  sendFileMessage(type, payload = {}) {
    return this._send(this._fileChannel, JSON.stringify(createMessage(type, payload)));
  }

  _send(channel, data) {
    if (channel?.readyState !== 'open') return false;
    try {
      channel.send(data);
      return true;
    } catch {
      return false;
    }
  }

  setMediaStream(stream) {
    this._mediaQueue = this._mediaQueue.then(async () => {
      const pc = this._pc;
      if (!pc) return;
      const streamId = stream?.id ?? null;
      if (this._mediaStreamId !== streamId) {
        // A new source needs a new remote track event carrying its stream ID.
        for (const sender of this._mediaSenders.values()) this._stopSender(pc, sender);
        this._mediaSenders.clear();
        this._mediaStreamId = streamId;
      }

      const tracks = new Map(stream?.getTracks().map(track => [track.kind, track]));
      for (const [kind, sender] of this._mediaSenders) {
        const track = tracks.get(kind) ?? null;
        try {
          if (sender.track !== track) await sender.replaceTrack(track);
          tracks.delete(kind);
        } catch {
          if (this._pc !== pc) return;
          this._stopSender(pc, sender);
          this._mediaSenders.delete(kind);
        }
      }
      if (this._pc !== pc) return;
      for (const [kind, track] of tracks) {
        this._mediaSenders.set(kind, pc.addTrack(track, stream));
      }
    }).catch(() => {
      if (this._pc) this.emit('error', { message: 'Unable to send the video to a peer.' });
    });
    return this._mediaQueue;
  }

  _stopSender(pc, sender) {
    const transceiver = pc.getTransceivers().find(item => item.sender === sender);
    if (transceiver) transceiver.stop();
    else pc.removeTrack(sender);
  }

  close() {
    const pc = this._pc;
    this._pc = null;
    this._controlChannel = null;
    this._fileChannel = null;
    this._earlyCandidates.length = 0;
    this._mediaSenders.clear();
    pc?.close();
  }
}
