/* ═══════════════════════════════════════════════════════════
   Socket.IO transport wrapper — acks become promises.
   ═══════════════════════════════════════════════════════════ */

export class NetError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'NetError';
    this.code = code;
  }
}

export class Net {
  constructor() {
    if (typeof window.io !== 'function') {
      throw new Error('Socket.IO client failed to load.');
    }
    this.statusListeners = new Set();
    this.lastStatus = 'connecting';
    this.socket = window.io({
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 3000,
      timeout: 9000,
    });

    this.socket.on('connect', () => this._emitStatus('connected', { id: this.socket.id }));
    this.socket.on('disconnect', (reason) => this._emitStatus('disconnected', { reason }));
    this.socket.io.on('reconnect_attempt', (attempt) => this._emitStatus('reconnecting', { attempt }));
    this.socket.on('connect_error', (err) => this._emitStatus('error', { message: err?.message || 'Connection failed' }));
  }

  get connected() {
    return this.socket.connected;
  }

  get id() {
    return this.socket.id;
  }

  onStatus(callback) {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  _emitStatus(status, detail = {}) {
    this.lastStatus = status;
    for (const cb of this.statusListeners) {
      try {
        cb(status, detail);
      } catch (err) {
        console.error('[net] status listener failed', err);
      }
    }
  }

  on(event, callback) {
    this.socket.on(event, callback);
    return () => this.socket.off(event, callback);
  }

  /** Emit with ack; resolves with the ack payload or rejects with NetError. */
  request(event, payload = {}, timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
      if (!this.socket.connected) {
        reject(new NetError('DISCONNECTED', 'No uplink to the battle server. Reconnecting…'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new NetError('TIMEOUT', 'The server did not respond in time. Please try again.'));
      }, timeoutMs);
      try {
        this.socket.emit(event, payload, (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (response && response.ok === true) {
            resolve(response);
          } else {
            const err = response && response.error ? response.error : {};
            reject(new NetError(err.code || 'REQUEST_FAILED', err.message || 'Request failed.'));
          }
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new NetError('EMIT_FAILED', err?.message || 'Could not reach the server.'));
      }
    });
  }

  /** Resolve once connected (used by boot flows). */
  waitForConnection(timeoutMs = 7000) {
    if (this.socket.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.socket.off('connect', onConnect);
        resolve(ok);
      };
      const onConnect = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.socket.once('connect', onConnect);
    });
  }
}
