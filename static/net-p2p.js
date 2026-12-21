/* ═══════════════════════════════════════════════════════════
   Static (GitHub Pages) transport for REALITY STRIKE.
   No game server process is needed:
     • The room host's browser runs the authoritative engine
       (HostRuntime) and opens a deterministic PeerJS ID.
     • Guests connect directly over a WebRTC data channel.
     • The host's room snapshot is kept in localStorage so a
       reload can restore the room; guests auto-reconnect.
   Exposes the same API the app already uses from js/net.js.
   ═══════════════════════════════════════════════════════════ */

import {
  HostRuntime,
  peerIdForCode,
  PEER_OPTIONS,
  snapshotKey,
} from './p2p-host.js';

const ROLE_KEY = 'rs_p2p_role_v1';
const CODE_RE = /^[A-Z0-9]{6}$/;

export class NetError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'NetError';
    this.code = code;
  }
}

function asNetError(err, fallbackCode = 'REQUEST_FAILED', fallbackMessage = 'Request failed.') {
  if (err instanceof NetError) return err;
  return new NetError((err && err.code) || fallbackCode, (err && err.message) || fallbackMessage);
}

function ackError(res) {
  const error = res && res.error ? res.error : {};
  return new NetError(error.code || 'REQUEST_FAILED', error.message || 'Request failed.');
}

function guestError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeData(raw) {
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

function normalizeCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* ── Browser storage (session role + host snapshot) ───────── */

function readStoredRole() {
  try {
    const raw = window.sessionStorage.getItem(ROLE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || (parsed.role !== 'host' && parsed.role !== 'guest')) return null;
    const code = normalizeCode(parsed.code);
    if (!CODE_RE.test(code)) return null;
    return { role: parsed.role, code };
  } catch (_) {
    return null;
  }
}

function writeStoredRole(role, code) {
  try {
    window.sessionStorage.setItem(ROLE_KEY, JSON.stringify({ role, code }));
  } catch (_) {
    /* storage may be unavailable in private modes */
  }
}

function clearStoredRole() {
  try {
    window.sessionStorage.removeItem(ROLE_KEY);
  } catch (_) {
    /* ignore */
  }
}

function readSnapshot(code) {
  try {
    const raw = window.localStorage.getItem(snapshotKey(code));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.rooms)) return null;
    if (!parsed.rooms.some((r) => r && r.code === code)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

/* ────────────────────────────────────────────────────────────
   GuestClient — one outgoing PeerJS transport to the host
   ──────────────────────────────────────────────────────────── */

class GuestClient {
  constructor({ code, onEvent, onOpen, onDown, onCycleStart, onCycleFailed }) {
    this.code = code;
    this.hostPeerId = peerIdForCode(code);
    this.onEvent = onEvent || (() => {});
    this.onOpen = onOpen || (() => {});
    this.onDown = onDown || (() => {});
    this.onCycleStart = onCycleStart || (() => {});
    this.onCycleFailed = onCycleFailed || (() => {});

    this._stopped = false;
    this._peer = null;
    this._peerOpen = false;
    this._peerWaiters = [];
    this._conn = null;
    this._attempt = null;
    this._cyclePromise = null;
    this._reconnectPromise = null;
    this._initialPromise = null;
    this._pending = new Map();
    this._timers = new Set();
    this._signalTimer = null;
    this._reqSeq = 0;
    this._idPrefix = Math.random().toString(36).slice(2, 8);
    this._everOpened = false;
    this._fatal = null;
    this._lastFailure = '';
  }

  isOpen() {
    return !!(this._conn && this._conn.open);
  }

  /* ── Timers ─────────────────────────────────────────────── */

  _delay(ms) {
    return new Promise((resolve) => {
      const entry = { timer: null, resolve };
      entry.timer = setTimeout(() => {
        this._timers.delete(entry);
        resolve();
      }, Math.max(0, ms));
      this._timers.add(entry);
    });
  }

  _clearTimers() {
    for (const entry of [...this._timers]) {
      clearTimeout(entry.timer);
      this._timers.delete(entry);
      try {
        entry.resolve();
      } catch (_) {
        /* ignore */
      }
    }
    if (this._signalTimer) {
      clearTimeout(this._signalTimer);
      this._signalTimer = null;
    }
  }

  /* ── PeerJS signaling (client side, random peer ID) ─────── */

  _createPeer() {
    let peer;
    try {
      peer = new window.Peer(undefined, PEER_OPTIONS);
    } catch (err) {
      throw guestError('SIGNALING', 'Could not start peer-to-peer networking in this browser.');
    }
    this._peer = peer;
    this._peerOpen = false;

    peer.on('open', () => {
      if (this._peer !== peer) return;
      this._peerOpen = true;
      this._resolvePeerWaiters(peer);
    });
    peer.on('connection', (conn) => {
      // Guests never accept inbound connections.
      try {
        conn.close();
      } catch (_) {
        /* ignore */
      }
    });
    peer.on('disconnected', () => {
      if (this._peer !== peer) return;
      this._peerOpen = false;
      this._scheduleSignalReconnect(peer);
    });
    peer.on('close', () => {
      if (this._peer !== peer) return;
      this._peer = null;
      this._peerOpen = false;
      this._failPeerWaiters(guestError('SIGNALING', 'The peer relay connection closed.'));
    });
    peer.on('error', (err) => this._onPeerError(peer, err));
    return peer;
  }

  _resolvePeerWaiters(peer) {
    const waiters = this._peerWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve(peer);
  }

  _failPeerWaiters(err) {
    const waiters = this._peerWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  _destroyPeer(peer) {
    if (this._peer === peer) {
      this._peer = null;
      this._peerOpen = false;
    }
    if (peer && !peer.destroyed) {
      try {
        peer.destroy();
      } catch (_) {
        /* ignore */
      }
    }
  }

  _scheduleSignalReconnect(peer) {
    if (this._stopped || this._fatal || this._signalTimer) return;
    this._signalTimer = setTimeout(() => {
      this._signalTimer = null;
      if (this._stopped || this._fatal || this._peer !== peer) return;
      if (!peer.destroyed && peer.disconnected) {
        try {
          peer.reconnect();
        } catch (_) {
          /* the next attempt will recreate the peer if needed */
        }
      }
    }, 700);
  }

  _onPeerError(peer, err) {
    if (this._stopped || peer !== this._peer) return;
    const type = err && err.type ? String(err.type) : 'unknown';

    if (type === 'browser-incompatible') {
      const fatal = guestError('SIGNALING', 'This browser does not support peer-to-peer WebRTC connections.');
      this._fatal = fatal;
      this._failPeerWaiters(fatal);
      if (this._attempt) this._attempt.finish(fatal);
      this._destroyPeer(peer);
      return;
    }

    if (type === 'peer-unavailable') {
      this._lastFailure = 'peer-unavailable';
      const unavailable = guestError(
        'ROOM_NOT_FOUND',
        'The room host is offline or that room code is not open. Check the code and make sure the host tab is still open.',
      );
      if (this._attempt) this._attempt.finish(unavailable);
      return;
    }

    // Signaling problem. If a P2P data channel is already open, keep using it.
    if (this.isOpen()) return;

    this._failPeerWaiters(guestError('SIGNALING', 'Lost connection to the peer-to-peer relay.'));
    const sigErr = guestError(
      'SIGNALING',
      'Could not reach the peer-to-peer relay. Check your internet connection and try again.',
    );
    if (this._attempt) this._attempt.finish(sigErr);
    this._destroyPeer(peer);
  }

  _ensurePeer(timeoutMs) {
    if (this._stopped) return Promise.reject(guestError('STOPPED', 'Connection cancelled.'));
    if (this._fatal) return Promise.reject(this._fatal);
    if (typeof window.Peer !== 'function') {
      const err = guestError('SIGNALING', 'The peer-to-peer relay script did not load. Reload the page and try again.');
      this._fatal = err;
      return Promise.reject(err);
    }

    let peer = this._peer;
    if (!peer || peer.destroyed) {
      try {
        peer = this._createPeer();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (peer.open && !peer.disconnected) {
      this._peerOpen = true;
      return Promise.resolve(peer);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        timer: null,
        resolve: (p) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          resolve(p);
        },
        reject: (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          reject(e);
        },
      };
      waiter.timer = setTimeout(() => {
        if (settled) return;
        this._peerWaiters = this._peerWaiters.filter((w) => w !== waiter);
        waiter.reject(
          guestError('SIGNALING', 'The peer-to-peer relay did not respond. Check your connection and try again.'),
        );
      }, Math.max(250, timeoutMs));
      this._peerWaiters.push(waiter);

      if (peer.disconnected) {
        try {
          peer.reconnect();
        } catch (_) {
          this._failPeerWaiters(
            guestError('SIGNALING', 'Could not reconnect to the peer-to-peer relay.'),
          );
        }
      }
    });
  }

  /* ── Data channel ───────────────────────────────────────── */

  _connectOnce(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this._stopped) {
        reject(guestError('STOPPED', 'Connection cancelled.'));
        return;
      }
      if (this._fatal) {
        reject(this._fatal);
        return;
      }

      let done = false;
      let conn = null;
      let timer = null;

      const attempt = {
        finish: (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this._attempt === attempt) this._attempt = null;
          if (err) {
            if (conn) {
              try {
                conn.close();
              } catch (_) {
                /* ignore */
              }
            }
            reject(err);
          } else {
            resolve(conn);
          }
        },
      };
      this._attempt = attempt;

      timer = setTimeout(() => {
        const offline = this._lastFailure === 'peer-unavailable';
        attempt.finish(
          offline
            ? guestError('ROOM_NOT_FOUND', 'The room host is offline or that room code is not open.')
            : guestError(
                'SIGNALING',
                'The room host did not answer. Check the room code and make sure the host tab is open.',
              ),
        );
      }, Math.max(350, timeoutMs));

      this._ensurePeer(Math.max(350, timeoutMs)).then(
        (peer) => {
          if (done) return;
          if (this._stopped) {
            attempt.finish(guestError('STOPPED', 'Connection cancelled.'));
            return;
          }
          let c;
          try {
            c = peer.connect(this.hostPeerId, {
              reliable: true,
              serialization: 'json',
              metadata: { v: 1 },
            });
          } catch (_) {
            attempt.finish(guestError('SIGNALING', 'Could not start a connection to the room host.'));
            return;
          }
          if (!c) {
            attempt.finish(guestError('SIGNALING', 'Could not start a connection to the room host.'));
            return;
          }
          conn = c;
          c.on('open', () => {
            if (done) return;
            this._lastFailure = '';
            attempt.finish(null);
          });
          c.on('data', (data) => this._onData(c, data));
          c.on('close', () => {
            if (this._conn === c) {
              this._handleConnDown(c, 'closed');
              return;
            }
            if (done) return;
            const offline = this._lastFailure === 'peer-unavailable';
            attempt.finish(
              offline
                ? guestError('ROOM_NOT_FOUND', 'The room host is offline or that room code is not open.')
                : guestError('SIGNALING', 'The room host closed the connection before it opened.'),
            );
          });
          c.on('error', (err) => {
            if (this._conn === c) {
              this._handleConnDown(c, (err && err.type) || 'connection-error');
              return;
            }
            if (done) return;
            const type = err && err.type ? String(err.type) : '';
            if (type === 'peer-unavailable') {
              this._lastFailure = 'peer-unavailable';
              attempt.finish(
                guestError('ROOM_NOT_FOUND', 'The room host is offline or that room code is not open.'),
              );
            } else {
              attempt.finish(guestError('SIGNALING', 'Could not connect to the room host.'));
            }
          });
        },
        (err) => {
          attempt.finish(err);
        },
      );
    });
  }

  _onConnEstablished(conn) {
    this._conn = conn;
    this._lastFailure = '';
    const wasReconnect = this._everOpened;
    this._everOpened = true;
    this.onOpen({ wasReconnect });
  }

  _handleConnDown(conn, reason) {
    if (conn !== this._conn) return;
    this._conn = null;
    try {
      conn.close();
    } catch (_) {
      /* ignore */
    }
    this._rejectPending(guestError('DISCONNECTED', 'No uplink to the room host. Reconnecting…'));
    if (this._stopped) return;
    this.onDown({ reason: reason || 'connection lost' });
    this._startReconnectLoop();
  }

  _rejectPending(err) {
    const pending = [...this._pending.values()];
    this._pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch (_) {
        /* ignore */
      }
    }
  }

  _onData(conn, raw) {
    if (this._stopped) return;
    const msg = normalizeData(raw);
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'ack') {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg.res);
      return;
    }
    if (msg.t === 'ev' && typeof msg.event === 'string') {
      this.onEvent(msg.event, msg.payload);
    }
  }

  request(event, payload = {}, timeoutMs = 9000) {
    if (!this.isOpen()) {
      return Promise.reject(new NetError('DISCONNECTED', 'No uplink to the room host. Reconnecting…'));
    }
    const id = `${this._idPrefix}-${(this._reqSeq += 1)}`;
    const conn = this._conn;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this._pending.get(id);
        if (!entry) return;
        this._pending.delete(id);
        reject(guestError('TIMEOUT', 'The room host did not respond in time. Please try again.'));
      }, Math.max(200, timeoutMs));
      this._pending.set(id, { resolve, reject, timer });
      try {
        conn.send({ t: 'req', id, event, payload });
      } catch (_) {
        const entry = this._pending.get(id);
        if (entry) {
          this._pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(guestError('DISCONNECTED', 'No uplink to the room host. Reconnecting…'));
        }
      }
    });
  }

  /* ── Initial connect + reconnect cycles ─────────────────── */

  async _runConnectAttempts({ attempts = 2, perAttempt = 2800, gapMs = 400, deadline = 0 }) {
    if (this._cyclePromise) return this._cyclePromise;
    const run = (async () => {
      let lastErr = null;
      for (let i = 1; i <= attempts; i += 1) {
        if (this._stopped) return { ok: false, error: guestError('STOPPED', 'Connection cancelled.') };
        if (this._fatal) return { ok: false, error: this._fatal };
        const now = Date.now();
        if (deadline && now >= deadline - 180) break;
        const budget = deadline ? Math.min(perAttempt, deadline - now) : perAttempt;
        if (budget < 280) break;
        try {
          const conn = await this._connectOnce(budget);
          if (this._stopped) {
            try {
              conn.close();
            } catch (_) {
              /* ignore */
            }
            return { ok: false, error: guestError('STOPPED', 'Connection cancelled.') };
          }
          this._onConnEstablished(conn);
          return { ok: true, error: null };
        } catch (err) {
          lastErr = err;
          if (this._stopped) break;
          if (this._fatal) return { ok: false, error: this._fatal };
          if (i < attempts) {
            if (deadline && Date.now() + 280 >= deadline) break;
            await this._delay(gapMs);
          }
        }
      }
      return {
        ok: false,
        error:
          lastErr ||
          guestError('SIGNALING', 'Could not reach the room host. Make sure the host tab is open.'),
      };
    })();
    this._cyclePromise = run;
    try {
      return await run;
    } finally {
      if (this._cyclePromise === run) this._cyclePromise = null;
    }
  }

  /** Used while the visitor is waiting on a code/link join. */
  async ensureOpen(budgetMs = 6000) {
    if (this.isOpen()) return true;
    if (this._fatal) throw this._fatal;
    const deadline = Date.now() + Math.max(1000, budgetMs);
    const res = await this._runConnectAttempts({
      attempts: 2,
      perAttempt: 2800,
      gapMs: 350,
      deadline,
    });
    if (res.ok) return true;
    throw res.error || guestError('SIGNALING', 'Could not reach the room host.');
  }

  /** Restored guest session at boot: one initial cycle, then keep retrying. */
  startInitial(budgetMs = 6500) {
    if (this._initialPromise) return this._initialPromise;
    this._initialPromise = (async () => {
      if (this.isOpen()) return true;
      const deadline = Date.now() + Math.max(1200, budgetMs);
      const res = await this._runConnectAttempts({
        attempts: 2,
        perAttempt: 2800,
        gapMs: 350,
        deadline,
      });
      if (res.ok) return true;
      if (!this._stopped && !this._fatal) this._startReconnectLoop();
      return false;
    })();
    return this._initialPromise;
  }

  _startReconnectLoop() {
    if (this._stopped || this._fatal || this._reconnectPromise || this.isOpen()) return;
    const run = (async () => {
      let cycle = 0;
      while (!this._stopped && !this._fatal && !this.isOpen()) {
        cycle += 1;
        this.onCycleStart(cycle);
        const res = await this._runConnectAttempts({
          attempts: 3,
          perAttempt: 2600,
          gapMs: 650,
          deadline: Date.now() + 10500,
        });
        if (res.ok) {
          if (this.isOpen()) break;
          // The channel dropped between opening and this tick; keep cycling.
          await this._delay(300);
          continue;
        }
        if (this._stopped || this._fatal) break;
        this.onCycleFailed(res.error || guestError('SIGNALING', 'Reconnecting…'), cycle);
        await this._delay(2200);
      }
    })();
    this._reconnectPromise = run;
    run.finally(() => {
      if (this._reconnectPromise === run) this._reconnectPromise = null;
    });
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._clearTimers();
    this._failPeerWaiters(guestError('STOPPED', 'Connection cancelled.'));
    if (this._attempt) {
      const attempt = this._attempt;
      this._attempt = null;
      try {
        attempt.finish(guestError('STOPPED', 'Connection cancelled.'));
      } catch (_) {
        /* ignore */
      }
    }
    this._rejectPending(guestError('DISCONNECTED', 'Connection closed.'));
    const conn = this._conn;
    this._conn = null;
    if (conn) {
      try {
        conn.close();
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
  }
}

/* ────────────────────────────────────────────────────────────
   Net — app-facing transport (same surface as the Socket.IO one)
   ──────────────────────────────────────────────────────────── */

export class Net {
  constructor() {
    this.statusListeners = new Set();
    this.eventListeners = new Map();
    this.lastStatus = 'connected';

    this._role = null; // 'host' | 'guest' | null
    this._id = null;
    this._host = null;
    this._hostUnsub = null;
    this._guest = null;
    this._clientSeq = 0;
    this._joining = false;
    this._suppressGuestConnected = false;
    this._announceTimer = null;
    this._initPromise = Promise.resolve(true);

    this._restore();
  }

  /* ── Restore a session after reload ─────────────────────── */

  _restore() {
    const saved = readStoredRole();
    if (!saved) {
      this._initPromise = Promise.resolve(true);
      return;
    }

    if (saved.role === 'host') {
      const snapshot = readSnapshot(saved.code);
      if (!snapshot) {
        clearStoredRole();
        this._initPromise = Promise.resolve(true);
        return;
      }
      try {
        const runtime = new HostRuntime({ code: saved.code, snapshot });
        this._attachHost(runtime);
        this._role = 'host';
        this._id = `host-${saved.code}`;
        this._initPromise = runtime
          .openPeer(saved.code, 6000)
          .then(() => {
            if (this._host !== runtime) return false;
            this._emitStatus('connected', { id: this._id });
            return true;
          })
          .catch((err) => {
            if (this._host !== runtime) return false;
            console.warn('[net] could not restore hosted room:', (err && err.message) || err);
            this._dropHost({ removeSnapshot: true, clearRole: true });
            return false;
          });
      } catch (err) {
        console.warn('[net] hosted room snapshot could not be restored:', err);
        clearStoredRole();
        this._initPromise = Promise.resolve(true);
      }
      return;
    }

    if (saved.role === 'guest') {
      try {
        const guest = this._createGuest(saved.code);
        this._role = 'guest';
        this._initPromise = guest
          .startInitial(6500)
          .then((ok) => !!ok)
          .catch(() => false);
      } catch (err) {
        console.warn('[net] guest session could not be restored:', err);
        clearStoredRole();
        this._initPromise = Promise.resolve(true);
      }
      return;
    }

    clearStoredRole();
    this._initPromise = Promise.resolve(true);
  }

  _attachHost(runtime) {
    this._host = runtime;
    this._hostUnsub = runtime.onEvent((event, payload) => {
      if (this._host === runtime) this._emitEvent(event, payload);
    });
  }

  _createGuest(code) {
    let guest = null;
    guest = new GuestClient({
      code,
      onEvent: (event, payload) => {
        if (this._guest === guest) this._handleGuestEvent(event, payload);
      },
      onOpen: (info) => {
        if (this._guest === guest) this._handleGuestOpen(guest, info);
      },
      onDown: (info) => {
        if (this._guest === guest) this._handleGuestDown(guest, info);
      },
      onCycleStart: (attempt) => {
        if (this._guest === guest) this._handleGuestCycleStart(guest, attempt);
      },
      onCycleFailed: (err) => {
        if (this._guest === guest) this._handleGuestCycleFailed(guest, err);
      },
    });
    this._guest = guest;
    return guest;
  }

  /* ── Guest lifecycle callbacks ──────────────────────────── */

  _handleGuestEvent(event, payload) {
    if (event === 'room:kicked') {
      this._emitEvent(event, payload);
      this._dropGuest();
      return;
    }
    this._emitEvent(event, payload);
  }

  _handleGuestOpen(guest, { wasReconnect }) {
    if (guest !== this._guest) return;
    this._id = `guest-${guest.code}-${(this._clientSeq += 1)}`;
    if (wasReconnect || !this._suppressGuestConnected) {
      this._emitStatus('connected', { id: this._id });
    }
  }

  _handleGuestDown(guest, info) {
    if (guest !== this._guest) return;
    this._id = null;
    if (this._joining) return;
    this._emitStatus('disconnected', { reason: (info && info.reason) || 'connection lost' });
    this._emitStatus('reconnecting', { attempt: 1 });
  }

  _handleGuestCycleStart(guest) {
    if (guest !== this._guest || this._joining) return;
    this._emitStatus('reconnecting', { attempt: 1 });
  }

  _handleGuestCycleFailed(guest, err) {
    if (guest !== this._guest || this._joining) return;
    this._emitStatus('error', { message: (err && err.message) || 'Reconnecting to the room host…' });
  }

  _dropGuest() {
    const guest = this._guest;
    this._guest = null;
    if (guest) guest.stop();
    if (this._role === 'guest') {
      this._role = null;
      clearStoredRole();
    }
    if (!this._host) this._id = null;
  }

  _dropHost({ removeSnapshot = false, clearRole = false } = {}) {
    const runtime = this._host;
    this._host = null;
    if (this._hostUnsub) {
      try {
        this._hostUnsub();
      } catch (_) {
        /* ignore */
      }
      this._hostUnsub = null;
    }
    if (runtime) runtime.destroy({ removeSnapshot });
    if (clearRole && this._role === 'host') {
      this._role = null;
      clearStoredRole();
    }
    if (!this._guest) this._id = null;
  }

  _announceConnectedSoon() {
    if (this._announceTimer) clearTimeout(this._announceTimer);
    this._announceTimer = setTimeout(() => {
      this._announceTimer = null;
      if (this.connected) this._emitStatus('connected', { id: this.id });
    }, 0);
  }

  /* ── Public API used by the app ─────────────────────────── */

  get connected() {
    if (this._guest) return this._guest.isOpen();
    return true;
  }

  get id() {
    return this._id;
  }

  onStatus(callback) {
    this.statusListeners.add(callback);
    return () => this.statusListeners.delete(callback);
  }

  _emitStatus(status, detail = {}) {
    this.lastStatus = status;
    for (const cb of [...this.statusListeners]) {
      try {
        cb(status, detail);
      } catch (err) {
        console.error('[net] status listener failed', err);
      }
    }
  }

  on(event, callback) {
    let list = this.eventListeners.get(event);
    if (!list) {
      list = new Set();
      this.eventListeners.set(event, list);
    }
    list.add(callback);
    return () => {
      const current = this.eventListeners.get(event);
      if (!current) return;
      current.delete(callback);
      if (!current.size) this.eventListeners.delete(event);
    };
  }

  _emitEvent(event, payload) {
    const list = this.eventListeners.get(event);
    if (!list) return;
    for (const cb of [...list]) {
      try {
        cb(payload);
      } catch (err) {
        console.error(`[net] "${event}" listener failed`, err);
      }
    }
  }

  /** Optional teardown hook called by the app shell when leaving a room. */
  clearRoom() {
    const host = this._host;
    const guest = this._guest;
    if (host) this._dropHost({ removeSnapshot: true, clearRole: this._role === 'host' });
    if (guest) this._dropGuest();
    if (this._role) {
      this._role = null;
      clearStoredRole();
    }
    if (!this._host && !this._guest) this._id = null;
  }

  async request(event, payload = {}, timeoutMs = 9000) {
    switch (event) {
      case 'room:create':
        return this._handleCreate(payload, timeoutMs);
      case 'room:join':
        return this._handleJoin(payload, timeoutMs);
      case 'room:rejoin':
        return this._handleRejoin(payload, timeoutMs);
      case 'room:leave':
        return this._handleLeave(payload, timeoutMs);
      default:
        return this._handleRpc(event, payload, timeoutMs);
    }
  }

  _unwrap(res) {
    if (res && res.ok === true) return res;
    throw ackError(res);
  }

  async _handleRpc(event, payload, timeoutMs) {
    if (this._host && this._role === 'host') {
      let res;
      try {
        res = await this._host.localRpc(event, payload, timeoutMs);
      } catch (err) {
        throw asNetError(err, 'DISCONNECTED', 'The room host is not responding. Please try again.');
      }
      return this._unwrap(res);
    }
    if (this._guest && this._guest.isOpen()) {
      let res;
      try {
        res = await this._guest.request(event, payload, timeoutMs);
      } catch (err) {
        throw asNetError(err, 'DISCONNECTED', 'No uplink to the room host. Reconnecting…');
      }
      return this._unwrap(res);
    }
    throw new NetError('DISCONNECTED', 'No uplink to the room host. Reconnecting…');
  }

  async _handleCreate(payload, timeoutMs) {
    if (this._host || this._guest) this.clearRoom();

    let runtime = null;
    try {
      runtime = new HostRuntime({ code: null, snapshot: null });
      this._attachHost(runtime);
      const boundedTimeout = Math.max(3000, timeoutMs);
      let res;
      try {
        res = await runtime.localRpc('room:create', payload || {}, boundedTimeout);
      } catch (err) {
        throw asNetError(err, 'REQUEST_FAILED', 'Could not create the room.');
      }
      this._unwrap(res);

      const code = res.room && res.room.code;
      if (!code || !CODE_RE.test(code)) {
        throw new NetError('INTERNAL', 'The room host returned an invalid room.');
      }

      runtime.setCode(code);
      this._role = 'host';
      this._id = `host-${code}`;
      writeStoredRole('host', code);

      // Reserve enough of the app's request timeout to open the relay.
      const peerBudget = Math.max(1200, Math.min(5500, timeoutMs - 2300));
      try {
        await runtime.openPeer(code, peerBudget);
      } catch (err) {
        throw new NetError(
          'SIGNALING',
          (err && err.message) ||
            'Could not open the room relay. Check your internet connection and try again.',
        );
      }
      this._announceConnectedSoon();
      return res;
    } catch (err) {
      if (runtime && this._host === runtime) {
        this._dropHost({ removeSnapshot: true, clearRole: true });
      }
      throw asNetError(err, 'REQUEST_FAILED', 'Could not create the room.');
    }
  }

  async _handleJoin(payload, timeoutMs) {
    if (this._host || this._guest) this.clearRoom();
    const started = Date.now();
    const body = payload && typeof payload === 'object' ? payload : {};
    const code = normalizeCode(body.code);
    if (!CODE_RE.test(code)) {
      throw new NetError('INVALID_CODE', 'Enter a valid 6-character room code.');
    }

    let guest = null;
    this._joining = true;
    this._suppressGuestConnected = true;
    try {
      guest = this._createGuest(code);
      const connectBudget = Math.max(1500, Math.min(6200, timeoutMs - 2500));
      try {
        await guest.ensureOpen(connectBudget);
      } catch (err) {
        if (err && err.code === 'ROOM_NOT_FOUND') {
          throw new NetError(
            'ROOM_NOT_FOUND',
            err.message || 'The room host is offline or that room code is not open.',
          );
        }
        throw new NetError(
          'SIGNALING',
          (err && err.message) ||
            'Could not reach the room host. Make sure the host tab is open and try again.',
        );
      }

      const remaining = Math.max(1200, timeoutMs - (Date.now() - started));
      let res;
      try {
        res = await guest.request('room:join', { ...body, code }, remaining);
      } catch (err) {
        throw asNetError(err, 'DISCONNECTED', 'Could not join the room. The host connection was lost.');
      }
      this._unwrap(res);

      const joinedCode = (res.room && res.room.code) || code;
      this._role = 'guest';
      writeStoredRole('guest', joinedCode);
      this._announceConnectedSoon();
      return res;
    } catch (err) {
      if (guest && this._guest === guest) this._dropGuest();
      throw asNetError(err, 'REQUEST_FAILED', 'Could not join the room.');
    } finally {
      this._joining = false;
      this._suppressGuestConnected = false;
    }
  }

  async _handleRejoin(payload, timeoutMs) {
    if (this._host && this._role === 'host') {
      let res;
      try {
        res = await this._host.localRpc('room:rejoin', payload || {}, timeoutMs);
      } catch (err) {
        throw asNetError(err, 'DISCONNECTED', 'The room host did not respond. Reconnecting…');
      }
      if (res && res.ok === true) return res;
      const err = ackError(res);
      if (err.code === 'SESSION_EXPIRED' || err.code === 'ROOM_NOT_FOUND') {
        this._dropHost({ removeSnapshot: true, clearRole: true });
      }
      throw err;
    }

    if (this._guest && this._role === 'guest') {
      if (!this._guest.isOpen()) {
        throw new NetError('DISCONNECTED', 'Reconnecting to the room host…');
      }
      let res;
      try {
        res = await this._guest.request('room:rejoin', payload || {}, timeoutMs);
      } catch (err) {
        throw asNetError(err, 'DISCONNECTED', 'Reconnecting to the room host…');
      }
      if (res && res.ok === true) return res;
      const err = ackError(res);
      if (err.code === 'SESSION_EXPIRED' || err.code === 'ROOM_NOT_FOUND') {
        this._dropGuest();
      }
      throw err;
    }

    throw new NetError('SESSION_EXPIRED', 'Your session has expired. Rejoin from the lobby.');
  }

  async _handleLeave(payload, timeoutMs) {
    if (this._host && this._role === 'host') {
      const runtime = this._host;
      let res = null;
      let failure = null;
      try {
        res = await runtime.localRpc('room:leave', {}, Math.min(timeoutMs, 4000));
      } catch (err) {
        failure = err;
      }
      if (this._host === runtime) {
        this._dropHost({ removeSnapshot: true, clearRole: true });
      }
      this._announceConnectedSoon();
      if (res && res.ok === true) return res;
      throw asNetError(failure || ackError(res), 'DISCONNECTED', 'The room host did not respond.');
    }

    if (this._guest) {
      const guest = this._guest;
      let res = null;
      if (guest.isOpen()) {
        try {
          res = await guest.request('room:leave', {}, Math.min(timeoutMs, 2200));
        } catch (_) {
          /* leaving locally anyway */
        }
      }
      if (this._guest === guest) this._dropGuest();
      this._announceConnectedSoon();
      return res && res.ok === true ? res : { ok: true };
    }

    if (this._role) {
      this._role = null;
      clearStoredRole();
    }
    this._id = null;
    return { ok: true };
  }

  /** Resolve once the transport is ready (used by the boot flow). */
  waitForConnection(timeoutMs = 7000) {
    const init = this._initPromise || Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(!!this.connected);
      }, Math.max(100, timeoutMs));
      init
        .then((ok) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(!!ok);
        })
        .catch(() => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(false);
        });
    });
  }
}

// Re-exported so tests or diagnostics can inspect the deterministic room ID.
export { peerIdForCode, PEER_OPTIONS };
