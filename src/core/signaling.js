import EventBus from '../utils/events.js';

const LEFT_ROOM = 4000;

export class SignalingClient extends EventBus {
  constructor(serverUrl) {
    super();
    this._serverUrl = serverUrl;
    this._ws = null;
    this._reconnectTimer = null;
    this._handshakeTimer = null;
    this._connectAttempt = 0;
    this._join = null;
    this._connected = false;
  }

  get connected() { return this._connected; }

  connect(room, identity, mode) {
    this.disconnect();
    const session = Array.from(
      crypto.getRandomValues(new Uint8Array(24)),
      byte => byte.toString(16).padStart(2, '0'),
    ).join('');
    this._join = { type: 'join', room, mode, session, name: identity.name, color: identity.color };
    this._connectAttempt = 0;
    this._doConnect();
  }

  _doConnect() {
    let ws;
    try {
      ws = new WebSocket(this._serverUrl);
    } catch {
      this.emit('error', { message: 'The signaling address is invalid.', fatal: true });
      return;
    }
    this._ws = ws;
    this._handshakeTimer = setTimeout(() => ws.close(), 10_000);

    ws.onopen = () => {
      if (this._ws === ws) ws.send(JSON.stringify(this._join));
    };

    ws.onmessage = event => {
      if (this._ws !== ws) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.type === 'room_info' && !this._connected) {
        clearTimeout(this._handshakeTimer);
        this._connectAttempt = 0;
        this._connected = true;
        this.emit('room_info', message);
        if (this._ws === ws) this.emit('connected', { room: message.room });
      } else if (message?.type === 'error') {
        if (message.fatal) this.disconnect();
        this.emit('error', message);
      } else if (this._connected && ['peer_joined', 'peer_left', 'signal'].includes(message?.type)) {
        this.emit(message.type, message);
      }
    };

    ws.onclose = () => {
      if (this._ws !== ws) return;
      clearTimeout(this._handshakeTimer);
      this._ws = null;
      this._connected = false;
      this.emit('disconnected');
      if (this._join && !this._ws) {
        const delay = Math.min(1_000 * (2 ** this._connectAttempt++), 8_000);
        this._reconnectTimer = setTimeout(() => this._doConnect(), delay);
      }
    };
  }

  signal(to, data) {
    if (!this._connected || this._ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this._ws.send(JSON.stringify({ type: 'signal', to, data }));
      return true;
    } catch {
      return false;
    }
  }

  disconnect() {
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._handshakeTimer);
    const ws = this._ws;
    const wasConnected = this._connected;
    this._ws = null;
    this._connected = false;
    this._join = null;
    if (wasConnected) ws.close(LEFT_ROOM);
    else ws?.close();
  }
}
