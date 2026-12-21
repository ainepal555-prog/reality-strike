/* ═══════════════════════════════════════════════════════════
   Browser room host runtime.
   Runs the authoritative game engine (server/game.js compiled
   into p2p-engine.js) inside the host's browser tab and bridges
   it to guest browsers over PeerJS / WebRTC data channels.

   Wire protocol (JSON over a reliable, ordered data channel):
     guest -> host : { t:'req', id, event, payload }
     host -> guest : { t:'ack', id, res }
     host -> guest : { t:'ev',  event, payload }
   ═══════════════════════════════════════════════════════════ */

import {
  createGameServer,
  GameError,
  validateName,
  WEAPONS,
  WEAPON_IDS,
  DEFAULT_WEAPON,
  HIT_ZONES,
  LIMITS,
} from './p2p-engine.js';

export const PEER_ID_PREFIX = 'rsx1-room-';
export const SNAPSHOT_PREFIX = 'rs_p2p_room_v1_';

/** STUN only. No TURN relay is configured on the static hosting tier.
 *  Deliberately left mutable: some WebRTC layers (e.g. node-datachannel)
 *  normalize the iceServers objects passed to RTCPeerConnection. */
export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const PEER_OPTIONS = {
  debug: 0,
  config: {
    iceServers: ICE_SERVERS,
    sdpSemantics: 'unified-plan',
  },
};

const RETRYABLE_OPEN_ERRORS = new Set([
  'unavailable-id',
  'network',
  'server-error',
  'socket-error',
  'socket-closed',
]);

// Guests may only send gameplay/room requests. Host-only operations still go
// through the engine's own requireHost() checks; room creation/joining from a
// remote data channel is rejected outright.
const GUEST_ALLOWED_EVENTS = new Set([
  'room:join',
  'room:rejoin',
  'room:leave',
  'room:setReady',
  'room:setTeam',
  'room:updateSettings',
  'room:kick',
  'room:ping',
  'match:start',
  'match:pause',
  'match:resume',
  'match:end',
  'match:returnToLobby',
  'weapon:switch',
  'weapon:reload',
  'combat:fire',
]);

const PERSIST_DELAY_MS = 60;

export function peerIdForCode(code) {
  return `${PEER_ID_PREFIX}${String(code || '').toUpperCase()}`;
}

export function snapshotKey(code) {
  return `${SNAPSHOT_PREFIX}${String(code || '').toUpperCase()}`;
}

function signalingError(message) {
  const err = new Error(message);
  err.code = 'SIGNALING';
  return err;
}

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function hostSignalMessage(type) {
  if (type === 'unavailable-id') {
    return 'The room relay address is still busy. Close any other tab hosting this room and try again.';
  }
  if (type === 'browser-incompatible') {
    return 'This browser does not support WebRTC peer-to-peer rooms.';
  }
  return 'Could not reach the peer-to-peer relay. Check your connection and try again.';
}

function normalizeMessage(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }
  if (raw instanceof ArrayBuffer) {
    try {
      return JSON.parse(new TextDecoder().decode(new Uint8Array(raw)));
    } catch (_) {
      return null;
    }
  }
  if (ArrayBuffer.isView(raw)) {
    try {
      return JSON.parse(new TextDecoder().decode(raw));
    } catch (_) {
      return null;
    }
  }
  if (typeof raw === 'object') return raw;
  return null;
}

/* ────────────────────────────────────────────────────────────
   Virtual Socket.IO surface consumed by server/game.js
   ──────────────────────────────────────────────────────────── */

class VirtualSocket {
  constructor(id, runtime, { local = false, conn = null, entry = null } = {}) {
    this.id = id;
    this.runtime = runtime;
    this.local = local;
    this.conn = conn;
    this._entry = entry;
    this._handlers = new Map();
    this._disconnectHandlers = [];
    this.data = {};
    this.rooms = new Set([id]);
    this.handshake = {
      headers: {
        origin: (typeof window !== 'undefined' && window.location && window.location.origin) || '',
        'user-agent': (typeof navigator !== 'undefined' && navigator.userAgent) || 'browser',
      },
      address: 'browser',
      query: {},
    };
  }

  on(event, callback) {
    if (typeof callback !== 'function') return this;
    if (event === 'disconnect') {
      this._disconnectHandlers.push(callback);
      return this;
    }
    let list = this._handlers.get(event);
    if (!list) {
      list = [];
      this._handlers.set(event, list);
    }
    list.push(callback);
    return this;
  }

  once(event, callback) {
    if (typeof callback !== 'function') return this;
    const wrapper = (...args) => {
      this.off(event, wrapper);
      callback(...args);
    };
    return this.on(event, wrapper);
  }

  off(event, callback) {
    if (event === 'disconnect') {
      this._disconnectHandlers = this._disconnectHandlers.filter((fn) => fn !== callback);
      return this;
    }
    const list = this._handlers.get(event);
    if (list) {
      const next = list.filter((fn) => fn !== callback);
      if (next.length) this._handlers.set(event, next);
      else this._handlers.delete(event);
    }
    return this;
  }

  join(room) {
    this.rooms.add(String(room));
    return this;
  }

  leave(room) {
    this.rooms.delete(String(room));
    return this;
  }

  /** Server -> this socket push. The engine normally uses io.to(...).emit(). */
  emit(event, payload) {
    this.runtime._deliverToSocket(this, event, payload);
    return true;
  }
}

class BrowserIo {
  constructor(runtime) {
    this.runtime = runtime;
    this._connectionHandlers = [];
    this.sockets = { sockets: new Map() };
  }

  on(event, callback) {
    if (event === 'connection' && typeof callback === 'function') {
      this._connectionHandlers.push(callback);
    }
    return this;
  }

  to(target) {
    return {
      emit: (event, payload) => {
        this.runtime._dispatch(target, event, payload);
        return true;
      },
    };
  }

  emit(event, payload) {
    this.runtime._dispatch(null, event, payload);
    return true;
  }
}

/* ────────────────────────────────────────────────────────────
   HostRuntime
   ──────────────────────────────────────────────────────────── */

export class HostRuntime {
  constructor({ code = null, snapshot = null, log = null } = {}) {
    this.code = code ? String(code).toUpperCase() : null;
    this._log = typeof log === 'function' ? log : () => {};
    this._destroyed = false;
    this._eventListeners = new Set();
    this._incoming = new Set();
    this._connSeq = 0;
    this._peer = null;
    this._peerOpen = false;
    this._peerOpenPromise = null;
    this._abortPeerOpen = null;
    this._hostReconnectTimer = null;
    this._persistTimer = null;

    this.io = new BrowserIo(this);
    this.local = null;
    /** @type {ReturnType<typeof createGameServer> | null} */
    this.engine = null;

    // Engine construction may call tick()/emit through io while restoring a
    // snapshot; _dispatch ignores everything until this.engine exists.
    this.engine = createGameServer(this.io, {
      snapshot: snapshot || null,
      disconnectGraceMs: 15000,
      log: (...args) => this._log('[engine]', ...args),
    });

    // Restored peers have no live transport after the host page reloads.
    // They become connected again when they rejoin; the host itself rejoins
    // locally through the normal boot flow.
    for (const room of this.engine.rooms.values()) {
      for (const player of room.players.values()) {
        player.connected = false;
        player.socketId = null;
      }
    }

    this.local = this._registerSocket(new VirtualSocket('host-local', this, { local: true }));

    this._onPageHide = () => this.persistNow();
    this._onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.persistNow();
    };
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('beforeunload', this._onPageHide);
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  /* ── Local event stream (host's own Net driver) ─────────── */

  onEvent(callback) {
    if (typeof callback !== 'function') return () => {};
    this._eventListeners.add(callback);
    return () => this._eventListeners.delete(callback);
  }

  _emitLocal(event, payload) {
    for (const listener of [...this._eventListeners]) {
      try {
        listener(event, payload);
      } catch (err) {
        console.error('[p2p-host] local listener failed', err);
      }
    }
  }

  /* ── Socket table / broadcast routing ───────────────────── */

  _registerSocket(socket) {
    this.io.sockets.sockets.set(socket.id, socket);
    for (const callback of this.io._connectionHandlers) {
      try {
        callback(socket);
      } catch (err) {
        console.error('[p2p-host] connection handler failed', err);
      }
    }
    return socket;
  }

  _targets(target) {
    const out = [];
    for (const socket of this.io.sockets.sockets.values()) {
      if (target == null || socket.id === target || socket.rooms.has(target)) out.push(socket);
    }
    return out;
  }

  _dispatch(target, event, payload) {
    if (this._destroyed || !this.engine) return;
    for (const socket of this._targets(target)) {
      if (socket.local) {
        this._emitLocal(event, payload);
      } else {
        this._send(socket, { t: 'ev', event, payload });
        if (event === 'room:kicked') this._dropRemoteSoon(socket);
      }
    }
    if (event !== 'match:tick') this._schedulePersist();
  }

  _deliverToSocket(socket, event, payload) {
    if (this._destroyed || !this.engine) return;
    if (socket.local) {
      this._emitLocal(event, payload);
    } else {
      this._send(socket, { t: 'ev', event, payload });
      if (event === 'room:kicked') this._dropRemoteSoon(socket);
    }
    if (event !== 'match:tick') this._schedulePersist();
  }

  _send(socket, message) {
    if (this._destroyed || socket.local) return;
    const entry = socket._entry;
    if (!entry || entry.closed || !entry.conn) return;
    try {
      if (entry.conn.open) entry.conn.send(message);
    } catch (err) {
      this._log('[p2p-host] send failed', err && err.message);
    }
  }

  _detachSocket(socket, reason) {
    const entry = socket._entry;
    if (entry && entry.socket === socket) entry.socket = null;
    const table = this.io.sockets.sockets;
    if (table.get(socket.id) === socket) table.delete(socket.id);
    const disconnectHandlers = socket._disconnectHandlers;
    socket._disconnectHandlers = [];
    for (const handler of disconnectHandlers) {
      try {
        handler(reason);
      } catch (err) {
        console.error('[p2p-host] disconnect handler failed', err);
      }
    }
    socket.rooms.clear();
    socket._handlers.clear();
  }

  /* ── Incoming guest data connections ────────────────────── */

  _acceptConnection(conn) {
    if (this._destroyed) {
      try {
        conn.close();
      } catch (_) {
        /* ignore */
      }
      return;
    }
    const entry = {
      conn,
      socket: null,
      queue: [],
      closed: false,
      kickScheduled: false,
      peerId: typeof conn.peer === 'string' ? conn.peer : '',
    };
    this._incoming.add(entry);

    const attach = () => {
      if (entry.closed || entry.socket || this._destroyed) return;
      const socketId = `peer-${String(entry.peerId || 'guest').slice(0, 40)}-${(this._connSeq += 1)}`;
      const socket = new VirtualSocket(socketId, this, { local: false, conn, entry });
      entry.socket = socket;
      this._registerSocket(socket);
      const queued = entry.queue.splice(0);
      for (const data of queued) this._handleData(socket, data);
    };

    const close = (reason) => {
      if (entry.closed) return;
      entry.closed = true;
      this._incoming.delete(entry);
      const socket = entry.socket;
      entry.socket = null;
      entry.queue.length = 0;
      if (socket) this._detachSocket(socket, reason);
    };

    conn.on('open', attach);
    conn.on('data', (data) => {
      if (entry.closed) return;
      if (!entry.socket) {
        // PeerJS usually opens before data, but queue just in case.
        if (entry.queue.length < 200) entry.queue.push(data);
        return;
      }
      this._handleData(entry.socket, data);
    });
    conn.on('close', () => close('transport close'));
    conn.on('error', (err) => {
      this._log('[p2p-host] guest connection error', err && (err.type || err.message));
      if (!entry.socket) {
        close('transport error');
        try {
          conn.close();
        } catch (_) {
          /* ignore */
        }
      }
    });
    if (conn.open) attach();
  }

  _handleData(socket, raw) {
    const msg = normalizeMessage(raw);
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

    if (msg.t === 'req') {
      const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
      if (id === null) return;
      const event = typeof msg.event === 'string' ? msg.event : '';
      const payload =
        msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
          ? msg.payload
          : {};
      if (!event || event.length > 64) {
        this._send(socket, {
          t: 'ack',
          id,
          res: { ok: false, error: { code: 'INVALID_EVENT', message: 'Invalid request.' } },
        });
        return;
      }
      this._invoke(socket, event, payload).then((res) => {
        if (!this._destroyed) this._send(socket, { t: 'ack', id, res });
      });
      return;
    }

    if (msg.t === 'ping') {
      this._send(socket, { t: 'pong', at: Date.now(), echo: msg.at });
    }
  }

  /** Invoke an engine request handler and resolve with its ack payload. */
  _invoke(socket, event, payload) {
    return new Promise((resolve) => {
      let settled = false;
      const ack = (res) => {
        if (settled) return;
        settled = true;
        resolve(
          res && typeof res === 'object'
            ? res
            : { ok: false, error: { code: 'INTERNAL', message: 'Malformed room host response.' } },
        );
      };
      if (!socket.local && !GUEST_ALLOWED_EVENTS.has(event)) {
        ack({ ok: false, error: { code: 'FORBIDDEN', message: 'That request is not allowed over a guest link.' } });
        return;
      }
      const handlers = socket._handlers.get(event);
      if (!handlers || !handlers.length) {
        ack({ ok: false, error: { code: 'UNKNOWN_EVENT', message: 'Unknown request.' } });
        return;
      }
      try {
        // The engine registers exactly one wrapper per event; it converts
        // GameErrors to failReply() and calls ack(payload).
        const result = handlers[0](payload, ack);
        if (result && typeof result.then === 'function') {
          result.catch((err) => {
            console.error(`[p2p-host:${event}]`, err);
            ack({ ok: false, error: { code: 'INTERNAL', message: 'Room host error. Please try again.' } });
          });
        }
      } catch (err) {
        console.error(`[p2p-host:${event}]`, err);
        ack({ ok: false, error: { code: 'INTERNAL', message: 'Room host error. Please try again.' } });
      }
    });
  }

  _dropRemoteSoon(socket) {
    const entry = socket._entry;
    if (!entry || entry.closed || entry.kickScheduled) return;
    entry.kickScheduled = true;
    setTimeout(() => {
      if (this._destroyed || entry.closed) return;
      entry.closed = true;
      this._incoming.delete(entry);
      entry.socket = null;
      try {
        if (entry.conn && entry.conn.open) entry.conn.close();
      } catch (_) {
        /* ignore */
      }
      this._detachSocket(socket, 'kicked');
    }, 80);
  }

  /* ── Local (host tab) RPC ───────────────────────────────── */

  localRpc(event, payload = {}, timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
      if (this._destroyed || !this.local) {
        reject(rpcError('DISCONNECTED', 'The room host is not running.'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(rpcError('TIMEOUT', 'The room host did not respond in time. Please try again.'));
      }, Math.max(200, timeoutMs));
      this._invoke(this.local, event, payload).then((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  setCode(code) {
    this.code = code ? String(code).toUpperCase() : null;
    if (this.code) this.persistNow();
  }

  /* ── Persistence (host reload / tab restore) ────────────── */

  _schedulePersist() {
    if (this._destroyed || this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.persistNow();
    }, PERSIST_DELAY_MS);
  }

  persistNow() {
    if (this._destroyed || !this.engine || !this.code) return;
    try {
      const snapshot = this.engine.exportSnapshot();
      if (snapshot.rooms.length > 0) {
        window.localStorage.setItem(snapshotKey(this.code), JSON.stringify(snapshot));
      } else {
        window.localStorage.removeItem(snapshotKey(this.code));
      }
    } catch (err) {
      this._log('[p2p-host] persist failed', err && err.message);
    }
  }

  removePersisted() {
    if (!this.code) return;
    try {
      window.localStorage.removeItem(snapshotKey(this.code));
    } catch (_) {
      /* ignore */
    }
  }

  /* ── PeerJS signaling (host registers a deterministic ID) ─ */

  openPeer(code, timeoutMs = 6000) {
    const normalized = String(code || '').toUpperCase();
    const peerId = peerIdForCode(normalized);
    if (this._destroyed) {
      return Promise.reject(signalingError('The room host was closed.'));
    }
    if (this._peer && !this._peer.destroyed && this._peer.open && this._peer.id === peerId) {
      return Promise.resolve(this._peer);
    }
    if (this._peerOpenPromise) return this._peerOpenPromise;

    const deadline = Date.now() + Math.max(900, timeoutMs);
    let abortOpen = null;

    const promise = new Promise((resolve, reject) => {
      let settled = false;
      let activePeer = null;
      let openTimer = null;
      let retryTimer = null;
      let lastType = '';
      let lastError = '';

      const cleanupTimers = () => {
        if (openTimer) clearTimeout(openTimer);
        if (retryTimer) clearTimeout(retryTimer);
        openTimer = null;
        retryTimer = null;
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (activePeer) {
          const p = activePeer;
          activePeer = null;
          try {
            p.destroy();
          } catch (_) {
            /* ignore */
          }
        }
        if (this._abortPeerOpen === abortOpen) this._abortPeerOpen = null;
        if (this._peerOpenPromise === promise) this._peerOpenPromise = null;
        fn(value);
      };
      const fail = (message) => {
        const err = signalingError(message || hostSignalMessage(lastType));
        if (lastType) err.type = lastType;
        if (lastError) err.detail = lastError;
        finish(reject, err);
      };
      const succeed = (peer) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (this._abortPeerOpen === abortOpen) this._abortPeerOpen = null;
        if (this._peerOpenPromise === promise) this._peerOpenPromise = null;
        activePeer = null;
        this._peer = peer;
        this._peerOpen = true;
        this._attachPeer(peer);
        resolve(peer);
      };
      const scheduleRetry = () => {
        if (settled) return;
        const remaining = deadline - Date.now();
        if (remaining < 160) {
          fail();
          return;
        }
        const delay = lastType === 'unavailable-id' ? 350 : 500;
        retryTimer = setTimeout(attempt, Math.min(delay, remaining - 100));
      };
      const attempt = () => {
        retryTimer = null;
        if (settled) return;
        if (this._destroyed) {
          fail('The room host was closed.');
          return;
        }
        const remaining = deadline - Date.now();
        if (remaining < 140) {
          fail();
          return;
        }
        if (typeof window.Peer !== 'function') {
          lastType = 'no-peerjs';
          fail('The peer-to-peer relay script did not load. Reload the page and try again.');
          return;
        }
        let peer;
        try {
          peer = new window.Peer(peerId, PEER_OPTIONS);
        } catch (err) {
          lastType = 'exception';
          lastError = err && err.message;
          fail('Could not start the peer-to-peer relay.');
          return;
        }
        activePeer = peer;
        let thisAttemptDone = false;

        openTimer = setTimeout(() => {
          if (thisAttemptDone || settled || activePeer !== peer) return;
          thisAttemptDone = true;
          lastType = 'timeout';
          activePeer = null;
          try {
            peer.destroy();
          } catch (_) {
            /* ignore */
          }
          scheduleRetry();
        }, Math.max(900, Math.min(remaining - 80, 2600)));

        peer.on('open', () => {
          if (thisAttemptDone || settled || activePeer !== peer) return;
          thisAttemptDone = true;
          clearTimeout(openTimer);
          openTimer = null;
          activePeer = null;
          succeed(peer);
        });

        peer.on('error', (err) => {
          if (thisAttemptDone || settled || activePeer !== peer) return;
          thisAttemptDone = true;
          clearTimeout(openTimer);
          openTimer = null;
          activePeer = null;
          lastType = err && err.type ? String(err.type) : 'unknown';
          lastError = (err && err.message) || '';
          try {
            peer.destroy();
          } catch (_) {
            /* ignore */
          }
          if (RETRYABLE_OPEN_ERRORS.has(lastType)) scheduleRetry();
          else fail();
        });
      };

      abortOpen = () => {
        if (settled) return;
        lastType = 'aborted';
        finish(reject, signalingError('The room host was closed.'));
      };
      this._abortPeerOpen = abortOpen;
      // Defer the first attempt so `promise` is assigned before any callback
      // can settle it (PeerJS may report some errors synchronously).
      retryTimer = setTimeout(attempt, 0);
    });

    this._peerOpenPromise = promise;
    return promise;
  }

  _attachPeer(peer) {
    peer.on('connection', (conn) => {
      if (this._destroyed || this._peer !== peer) {
        try {
          conn.close();
        } catch (_) {
          /* ignore */
        }
        return;
      }
      this._acceptConnection(conn);
    });

    peer.on('disconnected', () => {
      if (this._destroyed || this._peer !== peer) return;
      this._peerOpen = false;
      this._scheduleHostReconnect(peer, 600);
    });

    peer.on('error', (err) => {
      if (this._destroyed || this._peer !== peer) return;
      const type = err && err.type ? String(err.type) : '';
      this._log('[p2p-host] relay error', type);
      if (!peer.open && RETRYABLE_OPEN_ERRORS.has(type)) {
        this._peerOpen = false;
        this._scheduleHostReconnect(peer, 650);
      }
    });

    peer.on('close', () => {
      if (this._peer !== peer) return;
      this._peer = null;
      this._peerOpen = false;
    });
  }

  _scheduleHostReconnect(peer, delay = 600) {
    if (this._destroyed || this._peer !== peer || this._hostReconnectTimer) return;
    this._hostReconnectTimer = setTimeout(() => {
      this._hostReconnectTimer = null;
      if (this._destroyed || this._peer !== peer) return;
      if (peer.open || peer.destroyed) return;
      if (peer.disconnected) {
        try {
          peer.reconnect();
        } catch (_) {
          this._scheduleHostReconnect(peer, 1200);
        }
      }
      // If the reconnect attempt fails, PeerJS emits error/disconnected again
      // and another retry is scheduled. Existing P2P data channels stay up.
    }, delay);
  }

  isSignalingOpen() {
    return !!(this._peer && !this._peer.destroyed && this._peer.open);
  }

  destroy({ removeSnapshot = false } = {}) {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = null;
    if (this._hostReconnectTimer) clearTimeout(this._hostReconnectTimer);
    this._hostReconnectTimer = null;
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('beforeunload', this._onPageHide);
    document.removeEventListener('visibilitychange', this._onVisibility);

    if (this._abortPeerOpen) {
      const abort = this._abortPeerOpen;
      this._abortPeerOpen = null;
      try {
        abort();
      } catch (_) {
        /* ignore */
      }
    }
    const peer = this._peer;
    this._peer = null;
    this._peerOpen = false;
    if (peer && !peer.destroyed) {
      try {
        peer.destroy();
      } catch (_) {
        /* ignore */
      }
    }

    for (const entry of [...this._incoming]) {
      entry.closed = true;
      entry.socket = null;
      try {
        if (entry.conn) entry.conn.close();
      } catch (_) {
        /* ignore */
      }
    }
    this._incoming.clear();
    this.io.sockets.sockets.clear();
    this._eventListeners.clear();

    if (this.engine) {
      try {
        this.engine.dispose();
      } catch (err) {
        console.error('[p2p-host] engine dispose failed', err);
      }
    }
    if (removeSnapshot) this.removePersisted();
  }
}

// Keep named engine exports reachable from this module's static bundling.
export { WEAPONS, WEAPON_IDS, DEFAULT_WEAPON, HIT_ZONES, LIMITS, GameError, validateName };
