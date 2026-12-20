import EventBus from '../utils/events.js';
import { SignalingClient } from './signaling.js';
import { PeerConnection } from './connection.js';
import { TransferEngine } from './transfer.js';
import { SyncController } from './sync.js';
import { MSG } from './protocol.js';
import { createRoomCode, isRoomCode } from './room-code.js';
import { getIdentity } from '../utils/identity.js';

function getSignalingUrl() {
  if (import.meta.env?.VITE_SIGNALING_URL) return import.meta.env.VITE_SIGNALING_URL;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export class Room extends EventBus {
  constructor() {
    super();
    this.identity = getIdentity();
    this.code = null;
    this.hostId = null;
    this.isHost = false;
    this.peers = new Map();
    this.connections = new Map();
    this.signaling = new SignalingClient(getSignalingUrl());
    this.transfers = new TransferEngine();
    this.sync = null;
    this._iceServers = [];
    this._collisionRetries = 0;

    this._bindSignaling();
    this._bindTransfers();
  }

  create() {
    this._collisionRetries = 0;
    this._connect(createRoomCode(), true);
  }

  join(code) {
    this._connect(typeof code === 'string' ? code.trim().toUpperCase() : null, false);
  }

  _connect(code, isHost) {
    if (!isRoomCode(code)) {
      this.emit('error', { message: 'Enter a valid five-character room code.', fatal: true });
      return;
    }
    if (typeof RTCPeerConnection !== 'function') {
      this.emit('error', { message: 'This browser does not support peer connections.', fatal: true });
      return;
    }
    this.code = code;
    this.isHost = isHost;
    this.sync = new SyncController(isHost, this.connections);
    this.signaling.connect(code, this.identity, isHost ? 'create' : 'join');
    if (!isHost) this.emit('room:joining', { code });
  }

  leave() {
    this.signaling.disconnect();
    this.sync?.dispose();
    this.sync = null;
    this.transfers.close();
    this._resetPeers();
    this.code = null;
    this.hostId = null;
    this.emit('room:left');
  }

  sendFile(peerId, file) {
    const conn = this.connections.get(peerId);
    return conn?.fileReady ? this.transfers.sendFile(peerId, file, conn) : null;
  }

  sendFileToAll(file) {
    let count = 0;
    for (const peerId of this.connections.keys()) {
      if (this.sendFile(peerId, file)) count++;
    }
    return count;
  }

  acceptTransfer(id, writable) { return this.transfers.acceptFile(id, writable); }
  rejectTransfer(id, reason) { return this.transfers.rejectFile(id, reason); }
  cancelTransfer(id) { return this.transfers.cancelTransfer(id); }

  setVideoElement(video) { return this.sync?.setVideoElement(video); }
  streamVideo(file) { return this.sync?.streamVideo(file); }
  stopVideo() { return this.sync?.stopVideo(); }
  hostPlay() { return this.sync?.hostPlay(); }
  hostPause() { return this.sync?.hostPause(); }
  hostSeek(time) { return this.sync?.hostSeek(time); }

  _bindSignaling() {
    this.signaling.on('room_info', msg => {
      this.identity = { ...this.identity, id: msg.yourId, name: msg.yourName ?? this.identity.name };
      this.hostId = msg.hostId;
      this._iceServers = msg.iceServers || [];
      for (const peer of msg.peers) this._addPeer(peer);
    });

    this.signaling.on('connected', () => this.emit('signaling:connected'));

    this.signaling.on('disconnected', () => {
      this.emit('signaling:disconnected');
      this._resetPeers();
    });

    this.signaling.on('peer_joined', msg => this._addPeer(msg));
    this.signaling.on('peer_left', msg => this._removePeer(msg.peerId));
    this.signaling.on('signal', ({ from, data }) => this.connections.get(from)?.handleSignal(data));

    this.signaling.on('error', msg => {
      if (msg.code === 'ROOM_EXISTS' && this.isHost && !this.hostId && this._collisionRetries++ < 3) {
        this.code = createRoomCode();
        this.signaling.connect(this.code, this.identity, 'create');
        return;
      }
      if (msg.fatal) this._resetPeers();
      this.emit('error', msg);
    });
  }

  _addPeer({ peerId, name, color }) {
    if (peerId === this.identity.id || this.peers.has(peerId)) return;
    const peer = { id: peerId, name, color, state: 'connecting' };
    this.peers.set(peerId, peer);
    this.emit('peer:joined', peer);

    try {
      const conn = new PeerConnection(peerId, this.signaling, this.identity.id > peerId, this._iceServers);
      this.connections.set(peerId, conn);
      this._bindPeerConnection(peer, conn);
    } catch {
      peer.state = 'disconnected';
      this.emit('peer:updated', peer);
      this.emit('error', { message: `Unable to connect to ${name}.` });
    }
  }

  _removePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const conn = this.connections.get(peerId);
    this.peers.delete(peerId);
    this.connections.delete(peerId);
    if (conn) {
      this.transfers.closePeer(conn);
      conn.close();
    }
    if (peerId === this.hostId && !this.isHost) this.sync?.disconnectHost();
    this.emit('peer:left', peer);
  }

  _resetPeers() {
    for (const peerId of this.peers.keys()) this._removePeer(peerId);
  }

  _bindPeerConnection(peer, conn) {
    const peerId = peer.id;
    const guestOfPeer = () => !this.isHost && this.hostId === peerId;

    const refresh = () => {
      if (this.connections.get(peerId) !== conn) return;
      const previous = peer.state;
      if (['disconnected', 'failed', 'closed'].includes(conn.state)) peer.state = 'disconnected';
      else if (conn.fileReady && conn.controlReady) peer.state = 'connected';
      else if (previous !== 'connecting') peer.state = 'disconnected';
      if (previous !== peer.state && peer.state !== 'connecting') this.emit(`peer:${peer.state}`, peer);
      this.emit('peer:updated', peer);
    };

    conn.on('state', state => {
      if (state === 'failed' || state === 'closed') this.transfers.closePeer(conn);
      refresh();
    });
    conn.on('control:open', () => {
      if (this.isHost) this.sync?.connectPeer(conn);
      refresh();
    });
    conn.on('control:close', () => {
      if (guestOfPeer()) this.sync?.disconnectHost();
      refresh();
    });
    conn.on('file:open', refresh);
    conn.on('file:close', () => {
      this.transfers.closePeer(conn);
      refresh();
    });
    conn.on('message', msg => {
      if (guestOfPeer() && msg.type === MSG.SYNC_STATE) this.sync?.handleSyncMessage(msg);
    });
    conn.on('track', event => {
      if (guestOfPeer()) this.sync?.attachTrack(event);
    });
    conn.on('file:message', msg => this._handleFileMessage(peerId, msg, conn));
    conn.on('file:data', data => this.transfers.handleFileData(conn, data));
    conn.on('error', error => this.emit('error', error));
  }

  _handleFileMessage(peerId, msg, conn) {
    const payload = msg.payload;
    if (!payload || typeof payload !== 'object') return;
    switch (msg.type) {
      case MSG.FILE_OFFER:
        this.transfers.handleFileOffer(peerId, payload, conn);
        break;
      case MSG.FILE_ACCEPT:
        this.transfers.handleFileAccept(payload.transferId, conn, payload.format, payload.disk);
        break;
      case MSG.FILE_ACK:
        this.transfers.handleFileAck(payload.transferId, conn, payload.offset);
        break;
      case MSG.FILE_REJECT:
        this.transfers.handleFileReject(payload.transferId, conn, payload.reason);
        break;
      case MSG.FILE_COMPLETE:
        this.transfers.handleFileComplete(payload.transferId, conn);
        break;
      case MSG.FILE_CANCEL:
        this.transfers.handleFileCancel(payload.transferId, conn, payload.failed);
        break;
    }
  }

  _bindTransfers() {
    const events = [
      'offer', 'queued', 'started', 'progress', 'complete', 'cancelled', 'rejected', 'failed',
    ];
    for (const event of events) {
      const name = `transfer:${event}`;
      this.transfers.on(name, data => this.emit(name, data));
    }
  }
}
