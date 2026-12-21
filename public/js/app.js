/* ═══════════════════════════════════════════════════════════
   Application shell.
   Owns the home screen, room membership handshake, session
   storage / reconnect, the camera-consent flow and transitions
   between home → lobby → live match.
   ═══════════════════════════════════════════════════════════ */

import {
  $,
  icon,
  escapeHtml,
  toast,
  openModal,
  closeAllModals,
  setButtonLoading,
} from './ui.js';
import { LobbyView } from './lobby.js';
import { GameSession } from './game.js';

const STORE_SESSION = 'rs_session_v1';
const STORE_SETTINGS = 'rs_settings_v1';
const STORE_CALLSIGN = 'rs_callsign_v1';

const DEFAULT_SETTINGS = {
  sound: true,
  volume: 0.7,
  haptics: true,
  showZones: false,
  showSkeleton: false,
};

const CALLSIGN_WORDS = [
  'VIPER', 'RAVEN', 'GHOST', 'ONYX', 'NOVA', 'FALCON', 'COBRA', 'LYNX',
  'TITAN', 'ECHO', 'SABER', 'RIFT', 'HAVOC', 'SPECTER', 'BLAZE', 'TALON',
  'ATLAS', 'DRIFT', 'KODA', 'ZERO',
];

const CAMERA_ERROR_COPY = {
  CAMERA_INSECURE: {
    title: 'SECURE CONNECTION REQUIRED',
    text: 'Browsers only allow camera access on HTTPS or localhost. Open this page over an https:// address (the public link or the LAN https address) and try again.',
    fixes: [
      'Use the https:// link shared with you — not a plain http:// LAN address.',
      'On a LAN address, accept the browser warning for the local certificate once.',
      'Or continue with the simulation feed to test aiming and combat rules.',
    ],
  },
  CAMERA_DENIED: {
    title: 'CAMERA PERMISSION DENIED',
    text: 'The browser blocked camera access, so the live battlefield cannot start. Nothing is recorded — the feed is only used on this device.',
    fixes: [
      'Tap the lock / camera icon in the address bar and allow Camera for this site.',
      'Check your phone settings: browser app → Permissions → Camera → Allow.',
      'Close other apps that may be holding the camera, then tap TRY AGAIN.',
    ],
  },
  CAMERA_UNAVAILABLE: {
    title: 'NO CAMERA DETECTED',
    text: 'No usable camera was found on this device or the camera is in use by another app.',
    fixes: [
      'Close other camera apps (video calls, camera app) and try again.',
      'Reload the page after freeing the camera.',
      'Use the simulation feed (test mode) to verify the room and combat rules.',
    ],
  },
  CAMERA_BUSY: {
    title: 'CAMERA IS BUSY',
    text: 'The camera is already in use by another tab or application.',
    fixes: [
      'Close other tabs running REALITY STRIKE in this browser.',
      'Close video-call or camera apps, then tap TRY AGAIN.',
      'Use the simulation feed (test mode) if the camera stays unavailable.',
    ],
  },
  CAMERA_UNSUPPORTED: {
    title: 'CAMERA NOT SUPPORTED HERE',
    text: 'This browser does not expose a usable camera API on this page.',
    fixes: [
      'Open the game in a recent Chrome, Edge, Safari or Firefox.',
      'Make sure the page is loaded over https://.',
      'Use the simulation feed (test mode) on this device instead.',
    ],
  },
  VISION_FAILED: {
    title: 'TRACKING MODEL FAILED TO LOAD',
    text: 'The on-device pose-tracking model could not be initialised. The camera may be fine, but targets cannot be detected.',
    fixes: [
      'Check your connection and reload the page to re-download the model files.',
      'Close other heavy tabs to free memory, then tap TRY AGAIN.',
      'Use the simulation feed (test mode) to continue testing.',
    ],
  },
  CAMERA_ERROR: {
    title: 'CAMERA COULD NOT START',
    text: 'Something interrupted the camera while it was starting.',
    fixes: [
      'Close other apps using the camera, then tap TRY AGAIN.',
      'Reload the page and allow camera access when prompted.',
      'Use the simulation feed (test mode) to continue testing.',
    ],
  },
};

function readStore(key, storage) {
  try {
    const store = storage || window.localStorage;
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeStore(key, value, storage) {
  try {
    const store = storage || window.localStorage;
    if (value == null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(value));
    return true;
  } catch (_) {
    return false;
  }
}

function randomCallsign() {
  const word = CALLSIGN_WORDS[Math.floor(Math.random() * CALLSIGN_WORDS.length)];
  const num = String(1 + Math.floor(Math.random() * 99)).padStart(2, '0');
  return `${word}-${num}`;
}

function normalizeCallsign(raw) {
  return String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ').slice(0, 14);
}

function cleanCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function cameraErrorCopy(err) {
  const code = (err && err.code) || 'CAMERA_ERROR';
  const known = CAMERA_ERROR_COPY[code];
  return { code, ...(known || CAMERA_ERROR_COPY.CAMERA_ERROR) };
}

export class App {
  constructor({ net, audio, config, settings }) {
    this.net = net;
    this.audio = audio;
    this.config = config || { weapons: {}, defaultWeapon: 'carbine', limits: {} };
    this.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    this.audio.configure(this.settings);

    this.state = null;
    this.you = null;
    this.invite = { inviteUrl: null, qrDataUrl: null };
    this.session = null;
    this.screen = 'home';
    this.inviteCode = null;

    this.joinPending = false;
    this.rejoinPending = false;
    this.enteringMatch = false;
    this.leaving = false;
    this.flowModal = null;
    this.boundSocketId = null;
    this.unsubs = [];

    this.lobby = new LobbyView(this);
    this.el = {
      app: $('#app'),
      home: $('#screen-home'),
      lobby: $('#screen-lobby'),
      game: $('#screen-game'),
      callsign: $('#callsign-input'),
      btnRandom: $('#btn-random-callsign'),
      btnCreate: $('#btn-create'),
      codeInput: $('#room-code-input'),
      btnJoin: $('#btn-join'),
      inviteBanner: $('#invite-banner'),
      inviteBannerCode: $('#invite-banner-code'),
      systemCheck: $('#system-check'),
      btnHow: $('#btn-how'),
      btnPrivacy: $('#btn-privacy'),
      btnAbout: $('#btn-about'),
    };

    this._bindHome();
    this.unsubs.push(
      this.net.onStatus((status) => this._onNetStatus(status)),
      this.net.on('state:sync', (state) => this._onStateSync(state)),
      this.net.on('room:kicked', (info) => this._onKicked(info)),
    );
  }

  /* ── Boot ──────────────────────────────────────────────── */

  async boot() {
    const savedCall = String(readStore(STORE_CALLSIGN, window.localStorage)?.name || '').trim();
    this.el.callsign.value = normalizeCallsign(savedCall) || randomCallsign();
    this._renderSystemCheck();
    this._applyConnection(this.net.connected ? 'connected' : 'connecting');

    // Invite links look like /?room=ABC123
    try {
      const params = new URLSearchParams(window.location.search);
      const code = cleanCode(params.get('room') || '');
      if (code.length >= 4) {
        this.inviteCode = code;
        this.el.codeInput.value = code;
        this.el.inviteBanner.hidden = false;
        this.el.inviteBannerCode.textContent = code;
      }
    } catch (_) {
      /* ignore malformed URLs */
    }

    const online = await this.net.waitForConnection(7000);
    if (online) {
      this._applyConnection('connected');
      this._rejoinIfNeeded();
    } else {
      this._applyConnection('error');
      toast('Cannot reach the battle server yet. Retrying automatically…', {
        type: 'warning',
        title: 'UPLINK OFFLINE',
        duration: 4200,
      });
    }
  }

  /* ── Home screen wiring ────────────────────────────────── */

  _bindHome() {
    const el = this.el;

    el.callsign.addEventListener('input', () => {
      const next = normalizeCallsign(el.callsign.value).toUpperCase();
      if (el.callsign.value !== next) el.callsign.value = next;
    });
    el.callsign.addEventListener('blur', () => {
      const name = normalizeCallsign(el.callsign.value);
      if (name.length >= 2) writeStore(STORE_CALLSIGN, { name }, window.localStorage);
    });
    el.callsign.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (cleanCode(el.codeInput.value).length >= 4) this.joinRoom();
      else this.createRoom();
    });

    el.btnRandom.addEventListener('click', () => {
      el.callsign.value = randomCallsign();
      writeStore(STORE_CALLSIGN, { name: el.callsign.value }, window.localStorage);
      this.audio.ui();
      el.callsign.focus();
    });

    el.codeInput.addEventListener('input', () => {
      const next = cleanCode(el.codeInput.value);
      if (el.codeInput.value !== next) el.codeInput.value = next;
    });
    el.codeInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      this.joinRoom();
    });

    el.btnCreate.addEventListener('click', () => this.createRoom());
    el.btnJoin.addEventListener('click', () => this.joinRoom());

    el.btnHow.addEventListener('click', () => {
      this.audio.ui();
      this._openInfo('how');
    });
    el.btnPrivacy.addEventListener('click', () => {
      this.audio.ui();
      this._openInfo('privacy');
    });
    el.btnAbout.addEventListener('click', () => {
      this.audio.ui();
      this._openInfo('manual');
    });
  }

  _renderSystemCheck() {
    const root = this.el.systemCheck;
    if (!root) return;
    const items = [];
    const secure = !!window.isSecureContext || window.location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(window.location.hostname);
    if (window.location.protocol === 'https:') items.push({ state: 'ok', label: 'SECURE LINK · HTTPS' });
    else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') items.push({ state: 'ok', label: 'LOCAL HOST · CAMERA ALLOWED' });
    else if (secure) items.push({ state: 'ok', label: 'SECURE CONTEXT' });
    else items.push({ state: 'warn', label: 'HTTP · CAMERA NEEDS HTTPS' });

    const hasCam = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
    items.push(hasCam ? { state: 'ok', label: 'CAMERA API READY' } : { state: 'bad', label: 'NO CAMERA API' });

    let webgl = false;
    try {
      const c = document.createElement('canvas');
      webgl = !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch (_) {
      webgl = false;
    }
    items.push(webgl ? { state: 'ok', label: 'GPU ACCEL READY' } : { state: 'warn', label: 'SOFTWARE RENDER' });

    const online = !!this.net.connected;
    items.push(online ? { state: 'ok', label: 'SERVER LINK ONLINE' } : { state: 'bad', label: 'SERVER LINK OFFLINE' });

    root.innerHTML = items
      .map((it) => `<span class="sys-item${it.state === 'ok' ? '' : it.state === 'warn' ? ' is-warn' : ' is-bad'}"><i></i>${escapeHtml(it.label)}</span>`)
      .join('');
  }

  _applyConnection(status) {
    const mapped = status === 'connected' ? 'connected' : status === 'disconnected' || status === 'error' ? 'offline' : status === 'reconnecting' ? 'reconnecting' : 'connecting';
    this.el.app.dataset.connection = mapped;
    const online = mapped === 'connected';
    const pill = document.querySelector('.home-status .status-pill');
    if (pill) {
      const label = online ? 'SYSTEM ONLINE' : mapped === 'offline' ? 'SERVER OFFLINE · RETRYING' : mapped === 'reconnecting' ? 'RECONNECTING…' : 'CONNECTING…';
      if (pill.lastChild && pill.lastChild.nodeType === 3) pill.lastChild.textContent = ` ${label}`;
    }
    try {
      this.lobby.setConnection(online);
    } catch (_) {
      /* ignore */
    }
    if (this.session) this.session.setConnection(online);
    if (this.screen === 'home') this._renderSystemCheck();
  }

  _onNetStatus(status) {
    this._applyConnection(status);
    if (status === 'connected') this._rejoinIfNeeded();
  }

  _onStateSync(state) {
    if (!state || !this.you) return;
    if (this.joinPending || this.rejoinPending) return;
    this.handleState(state);
  }

  _onKicked(info) {
    if (!this.you) return;
    const reason = info && info.reason ? String(info.reason) : 'Removed by the host';
    this._teardownToHome();
    toast(`Removed from operation — ${reason}`, {
      type: 'warning',
      title: 'REMOVED FROM ROOM',
      duration: 4500,
    });
  }

  /* ── Info modals (home) ────────────────────────────────── */

  _openInfo(kind) {
    let eyebrow = '';
    let title = '';
    let bodyHtml = '';
    if (kind === 'how') {
      eyebrow = 'FIELD MANUAL';
      title = 'HOW IT <em>WORKS</em>';
      bodyHtml = `
        <div class="consent-lead">${icon('camera')}<p>REALITY STRIKE turns your phone's <strong>back camera</strong> into the battlefield. Real people in front of you are detected on-device and become the targets — no 3D stand-ins.</p></div>
        <div class="step-list">
          <div class="step-item"><span class="step-no">1</span><div><strong>CREATE OR JOIN A PRIVATE ROOM</strong><p>One operator hosts and shares the room code or QR link. Up to 15 operators can join; every phone runs its own camera.</p></div></div>
          <div class="step-item"><span class="step-no">2</span><div><strong>PICK MODE, TEAM AND READY UP</strong><p>Choose Team Battle (Red vs Blue, friendly fire off by default) or Free-For-All, set the capacity and round length, then the host starts the round.</p></div></div>
          <div class="step-item"><span class="step-no">3</span><div><strong>CONSENT &amp; RAISE YOUR CAMERA</strong><p>Each operator explicitly allows the camera and on-device pose tracking. Frames are analysed locally and never recorded or uploaded.</p></div></div>
          <div class="step-item"><span class="step-no">4</span><div><strong>AIM, FIRE &amp; RELOAD</strong><p>Point the reticle at a tracked body. Head hits deal 50, torso 25 and legs 15 with the default MK-7 carbine. Hold FIRE (or SPACE) to fire, RELOAD (or R) to reload, 1–3 to switch weapons.</p></div></div>
          <div class="step-item"><span class="step-no">5</span><div><strong>IDENTITY LINK</strong><p>Only registered, consenting operators are valid targets — bystanders stay unregistered and take no damage. Tap a nameplate (or press N) to cycle or swap which operator a body belongs to.</p></div></div>
          <div class="step-item"><span class="step-no">6</span><div><strong>WIN THE ROUND</strong><p>Team Battle: last team standing or highest survivors, score and health when the clock expires. Free-For-All: last operator alive. Results and the scoreboard appear for everyone.</p></div></div>
        </div>
        <p class="consent-foot-note"><strong>No camera available?</strong> After consent, a clearly labelled <strong>simulation feed (test mode)</strong> is offered if your camera cannot start, so you can still test rooms and combat.</p>`;
    } else if (kind === 'privacy') {
      eyebrow = 'TRUST BY DESIGN';
      title = 'PRIVACY &amp; <em>SAFETY</em>';
      bodyHtml = `
        <div class="consent-lead">${icon('shield')}<p>This is a game of virtual tag played with real-world camera AR. Consent, local processing and clear target identity rules are built into every round.</p></div>
        <div class="feature-grid">
          <div class="feature-card">${icon('camera')}<strong>ON-DEVICE PROCESSING</strong><p>Camera frames are analysed locally by MediaPipe pose tracking. No footage is recorded, uploaded or stored — frames exist only in memory.</p></div>
          <div class="feature-card">${icon('shield')}<strong>CONSENT FIRST</strong><p>Nothing starts until each operator explicitly confirms. Only people who joined the room and gave consent are targetable.</p></div>
          <div class="feature-card">${icon('users')}<strong>REGISTERED TARGETS ONLY</strong><p>Unregistered bodies, bystanders, walls and furniture are shown gray and never register hits. You can never hit yourself or an ally while friendly fire is off.</p></div>
          <div class="feature-card">${icon('info')}<strong>NO REAL WEAPONS</strong><p>All weapons, ammo and effects are virtual. Real firearms, projectiles and physical force are never part of the game.</p></div>
          <div class="feature-card">${icon('target')}<strong>AUTHORITATIVE FAIR PLAY</strong><p>Damage, ammo, reloads, health, eliminations, timer and results are decided by one authoritative game engine — never by the device that fires.</p></div>
          <div class="feature-card">${icon('alert')}<strong>PLAY SAFE</strong><p>Stay aware of your surroundings, do not play near traffic, heights or hazards, and keep the phone at arm's length instead of chasing people.</p></div>
        </div>
        <p class="consent-foot-note">No personal data is collected beyond the callsign you choose and the temporary room state. Room state lives only in memory and disappears when the room is empty.</p>`;
    } else {
      eyebrow = 'OPERATOR BRIEF';
      title = 'FIELD <em>MANUAL</em>';
      const weapons = (this.config && this.config.weapons) || {};
      const order = Object.keys(weapons).filter((k) => weapons[k] && weapons[k].damage);
      const weaponRows = order.length
        ? `<div class="step-list">${order
            .map((id, i) => {
              const w = weapons[id];
              return `<div class="step-item"><span class="step-no">${i + 1}</span><div><strong>${escapeHtml(String(w.name || id).toUpperCase())} — ${escapeHtml(String(w.class || 'WEAPON').toUpperCase())}</strong><p>${w.mag} rounds · ${(Number(w.fireIntervalMs) / 1000).toFixed(3)}s cycle · ${(Number(w.reloadMs) / 1000).toFixed(1)}s reload · damage: head ${w.damage.head}, torso ${w.damage.torso}, legs ${w.damage.legs}.</p></div></div>`;
            })
            .join('')}</div>`
        : '';
      bodyHtml = `
        <div class="consent-lead">${icon('info')}<p>The default MK-7 carbine deals <strong>50</strong> to the head, <strong>25</strong> to the torso and <strong>15</strong> to the legs. Every shot consumes a round, even a miss or a blocked friendly-fire shot.</p></div>
        <h3>WEAPONS</h3>
        ${weaponRows}
        <h3>CONTROLS</h3>
        <ul class="settings-tips">
          <li><strong>FIRE</strong> — hold the fire button or <kbd>SPACE</kbd></li>
          <li><strong>RELOAD</strong> — tap RELOAD or press <kbd>R</kbd> (auto-reloads when empty)</li>
          <li><strong>WEAPON</strong> — tap a weapon tab or press <kbd>1</kbd>–<kbd>3</kbd></li>
          <li><strong>IDENTITY LINK</strong> — tap a nameplate or press <kbd>N</kbd> to cycle a body's operator</li>
          <li><strong>HOST</strong> — <kbd>P</kbd> pauses or resumes; the host can also end the round early</li>
          <li><strong>TEST MODE</strong> — drag on the simulation feed to pan the arena</li>
        </ul>
        <h3>SCORING &amp; TIEBREAKERS</h3>
        <ul class="settings-tips">
          <li>Score = damage dealt + 10 per headshot + 100 per elimination.</li>
          <li>Team Battle: survivors → team score → remaining team health.</li>
          <li>Free-For-All: eliminations → score → damage → join order.</li>
        </ul>`;
    }

    let handle = null;
    handle = openModal({
      eyebrow,
      title,
      bodyHtml,
      wide: true,
      dismissible: true,
      footerHtml: `<button type="button" class="btn btn-primary" data-autofocus data-close-info>${icon('check')} GOT IT</button>`,
      onMount(h) {
        h.foot.querySelector('[data-close-info]')?.addEventListener('click', () => h.close('done'));
      },
    });
    return handle;
  }

  /* ── Room membership ───────────────────────────────────── */

  _homeCallsign() {
    const name = normalizeCallsign(this.el.callsign.value).toUpperCase();
    this.el.callsign.value = name;
    if (name.length < 2) {
      toast('Enter an operator callsign with at least 2 characters.', { type: 'error', title: 'CALLSIGN REQUIRED' });
      this.el.callsign.focus();
      return null;
    }
    if (name.length > 14) {
      toast('Callsigns can be at most 14 characters.', { type: 'error', title: 'CALLSIGN TOO LONG' });
      this.el.callsign.focus();
      return null;
    }
    writeStore(STORE_CALLSIGN, { name }, window.localStorage);
    return name;
  }

  async createRoom() {
    if (this.joinPending || this.leaving) return;
    const name = this._homeCallsign();
    if (!name) return;
    this.audio.ui();
    this.joinPending = true;
    setButtonLoading(this.el.btnCreate, true);
    try {
      const res = await this.net.request('room:create', { name }, 9000);
      this._applyRoom(res);
    } catch (err) {
      const msg = err && err.code === 'DISCONNECTED' ? 'No uplink to the battle server. Reconnecting…' : (err && err.message) || 'Could not create the room.';
      toast(msg, { type: err && err.code === 'DISCONNECTED' ? 'warning' : 'error' });
    } finally {
      this.joinPending = false;
      setButtonLoading(this.el.btnCreate, false);
    }
  }

  async joinRoom() {
    if (this.joinPending || this.leaving) return;
    const name = this._homeCallsign();
    if (!name) return;
    const code = cleanCode(this.el.codeInput.value);
    this.el.codeInput.value = code;
    if (code.length < 4) {
      toast('Enter the room code your host shared with you.', { type: 'error', title: 'ROOM CODE NEEDED' });
      this.el.codeInput.focus();
      return;
    }
    this.audio.ui();
    this.joinPending = true;
    setButtonLoading(this.el.btnJoin, true);
    try {
      const res = await this.net.request('room:join', { code, name }, 9000);
      this._applyRoom(res);
    } catch (err) {
      const errCode = err && err.code;
      let msg = (err && err.message) || 'Could not join the room.';
      if (errCode === 'DISCONNECTED') msg = 'No uplink to the battle server. Reconnecting…';
      else if (errCode === 'ROOM_NOT_FOUND') msg = `No open room with code ${code}. Check the code with your host.`;
      toast(msg, { type: errCode === 'DISCONNECTED' ? 'warning' : 'error' });
      if (errCode === 'ROOM_NOT_FOUND' || errCode === 'INVALID_CODE') this.el.codeInput.focus();
    } finally {
      this.joinPending = false;
      setButtonLoading(this.el.btnJoin, false);
    }
  }

  /** Called by the lobby view when leaving; also used for consent decline etc. */
  async leaveRoom() {
    if (this.leaving) return;
    this.leaving = true;
    try {
      if (this.net.connected && this.you) {
        try {
          await this.net.request('room:leave', {}, 2500);
        } catch (_) {
          /* leaving locally anyway */
        }
      }
    } finally {
      this.leaving = false;
      this._teardownToHome();
    }
  }

  _applyRoom(res) {
    if (!res || !res.room || !res.you) return;
    const name = normalizeCallsign(this.el.callsign.value).toUpperCase();
    this.you = { id: res.you.id, token: res.you.token };
    this.invite = { inviteUrl: res.inviteUrl || null, qrDataUrl: res.qrDataUrl || null };
    this.boundSocketId = this.net.id;
    writeStore(
      STORE_SESSION,
      { code: res.room.code, playerId: res.you.id, token: res.you.token, name },
      window.sessionStorage,
    );
    this._stripInviteQuery();
    this.handleState(res.room);
  }

  _stripInviteQuery() {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('room')) return;
      url.searchParams.delete('room');
      const next = `${url.pathname}${url.search ? url.search : ''}${url.hash}`;
      window.history.replaceState(null, '', next || '/');
    } catch (_) {
      /* ignore */
    }
  }

  _savedSession() {
    const s = readStore(STORE_SESSION, window.sessionStorage);
    if (!s || typeof s.code !== 'string' || typeof s.playerId !== 'string' || typeof s.token !== 'string') return null;
    return s;
  }

  _clearSavedSession() {
    writeStore(STORE_SESSION, null, window.sessionStorage);
  }

  async _rejoinIfNeeded() {
    if (this.rejoinPending || this.joinPending || this.leaving) return;
    if (!this.net.connected) return;
    if (this.boundSocketId === this.net.id) return;
    const saved = this._savedSession();
    if (!saved) return;
    this.rejoinPending = true;
    const wasInRoom = !!this.you || this.screen !== 'home';
    try {
      const res = await this.net.request(
        'room:rejoin',
        { code: saved.code, playerId: saved.playerId, token: saved.token },
        8000,
      );
      if (saved.name && !normalizeCallsign(this.el.callsign.value)) this.el.callsign.value = saved.name;
      this._applyRoom(res);
    } catch (err) {
      const code = err && err.code;
      if (code === 'DISCONNECTED' || code === 'TIMEOUT') return;
      this._clearSavedSession();
      this._teardownToHome();
      if (code === 'SESSION_EXPIRED' || code === 'ROOM_NOT_FOUND') {
        toast(
          wasInRoom
            ? 'Your seat in the room expired. Ask your host for a new invite or create a new room.'
            : 'That invite is no longer active. Ask your host for a new room code.',
          { type: 'warning', title: 'SESSION EXPIRED', duration: 5000 },
        );
        if (this.inviteCode) {
          this.el.codeInput.value = this.inviteCode;
        }
      }
    } finally {
      this.rejoinPending = false;
    }
  }

  /* ── State routing ─────────────────────────────────────── */

  handleState(state) {
    if (!state || !this.you) return;
    const players = Array.isArray(state.players) ? state.players : [];
    const me = players.find((p) => p.id === this.you.id);
    if (!me) {
      this._teardownToHome();
      toast('You are no longer part of this room.', { type: 'warning', title: 'REMOVED FROM ROOM', duration: 4200 });
      return;
    }
    for (const p of players) p.isHost = p.id === state.hostId;
    this.state = state;

    if (state.phase === 'lobby') {
      if (this.session) {
        const old = this.session;
        this.session = null;
        old.destroy();
      }
      this._closeFlow();
      this.enteringMatch = false;
      this.showScreen('lobby');
      this.lobby.render(state);
      return;
    }

    // playing | paused | results
    if (this.session) {
      this.session.updateState(state);
    } else if (!this.enteringMatch) {
      this._enterMatchFlow(state);
    }
  }

  showScreen(name) {
    const target = name === 'lobby' || name === 'game' ? name : 'home';
    this.screen = target;
    this.el.home.classList.toggle('is-active', target === 'home');
    this.el.lobby.classList.toggle('is-active', target === 'lobby');
    this.el.game.classList.toggle('is-active', target === 'game');
    this.el.app.dataset.screen = target;
  }

  _closeFlow() {
    const modal = this.flowModal;
    this.flowModal = null;
    if (modal) {
      try {
        modal.close('cancelled');
      } catch (_) {
        /* ignore */
      }
    }
  }

  /* ── Consent → session preparation ─────────────────────── */

  _enterMatchFlow(state) {
    if (this.enteringMatch || this.session) return;
    this.enteringMatch = true;
    const modeLabel = state.settings?.mode === 'ffa' ? 'FREE-FOR-ALL' : 'TEAM BATTLE';
    const round = state.round || 1;
    const bodyHtml = `
      <div class="consent-lead">${icon('camera')}<p><strong>${modeLabel} · ROUND ${escapeHtml(round)}</strong> is starting. Before the live camera feed opens, confirm how REALITY STRIKE uses your camera.</p></div>
      <ul class="consent-list">
        <li><strong>On-device processing.</strong> Camera frames are analysed locally on this phone by the pose-tracking model to find people. Frames are never recorded, uploaded or stored.</li>
        <li><strong>Only consenting operators are targets.</strong> Bodies are linked to players who joined this room. Unregistered people, bystanders, walls and furniture stay unregistered and can never take damage.</li>
        <li><strong>Virtual weapons only.</strong> Every weapon, round and hit is simulated by the room's authoritative game engine. There are no real weapons, projectiles or physical effects.</li>
        <li><strong>You can leave at any time.</strong> Leaving the room or closing the page stops the camera immediately.</li>
      </ul>
      <label class="consent-check" for="consent-check"><input type="checkbox" id="consent-check"><span>I agree to let REALITY STRIKE use my camera for on-device pose tracking during this match, and I understand nothing is recorded or uploaded.</span></label>
      <p class="consent-foot-note"><strong>Camera can't start?</strong> After you allow the camera, a clearly labelled <strong>simulation feed (test mode)</strong> is offered as a fallback so you can still test the room and combat rules.</p>`;

    let settled = false;
    const modal = openModal({
      eyebrow: 'CAMERA & TRACKING CONSENT',
      title: 'ENTER THE <em>LIVE ARENA</em>',
      bodyHtml,
      footerHtml: `
        <button type="button" class="btn btn-ghost-danger" data-consent-act="decline">${icon('logout')} DECLINE &amp; LEAVE</button>
        <button type="button" class="btn btn-primary" data-consent-act="accept" data-autofocus disabled>${icon('camera')} ALLOW CAMERA &amp; DEPLOY</button>`,
      dismissible: false,
      wide: true,
      className: 'modal-consent',
      onMount: (handle) => {
        const check = handle.body.querySelector('#consent-check');
        const accept = handle.foot.querySelector('[data-consent-act="accept"]');
        const decline = handle.foot.querySelector('[data-consent-act="decline"]');
        check?.addEventListener('change', () => {
          if (accept) accept.disabled = !check.checked;
        });
        accept?.addEventListener('click', () => {
          if (check && check.checked) handle.close('accept');
        });
        decline?.addEventListener('click', () => handle.close('decline'));
      },
      onClose: (reason) => {
        if (this.flowModal === modal) this.flowModal = null;
        if (settled) return;
        settled = true;
        if (reason === 'accept') {
          const latest = this.state;
          if (!latest || latest.phase === 'lobby' || !this.you) {
            this.enteringMatch = false;
            return;
          }
          this._prepareSession('camera', latest);
        } else if (reason === 'decline') {
          this.leaveRoom();
        } else {
          this.enteringMatch = false;
        }
      },
    });
    this.flowModal = modal;
  }

  async _prepareSession(feed, state) {
    if (!this.you || !state || state.phase === 'lobby') {
      this.enteringMatch = false;
      return;
    }
    this.enteringMatch = true;
    if (this.session) {
      const old = this.session;
      this.session = null;
      old.destroy();
    }
    this.invite = this.invite || { inviteUrl: null, qrDataUrl: null };
    this.showScreen('game');

    const useSim = feed === 'sim';
    const loading = openModal({
      eyebrow: useSim ? 'TEST MODE' : 'LIVE AR FIELD',
      title: useSim ? 'STARTING <em>SIMULATION</em>' : 'DEPLOYING <em>OPERATOR</em>',
      bodyHtml: useSim
        ? `<div class="modal-loading"><div class="loader-ring"></div><h3>SIMULATION FEED · TEST MODE</h3><p>Standing up the synthetic arena. No camera is used in test mode.</p></div>`
        : `<div class="modal-loading"><div class="loader-ring"></div><h3>PREPARING DEPLOYMENT</h3><p>Starting your camera and loading on-device pose tracking. Allow camera access if your browser asks.</p></div>`,
      dismissible: false,
      onClose: () => {
        if (this.flowModal === loading) this.flowModal = null;
      },
    });
    this.flowModal = loading;

    const session = new GameSession(this);
    this.session = session;

    let failure = null;
    try {
      await session.prepare(state, { feed: useSim ? 'sim' : 'camera' });
    } catch (err) {
      failure = err || new Error('Feed failed to start.');
    }

    if (this.session !== session || session.destroyed || !this.you) return;
    const latest = this.state;
    if (latest && latest.phase === 'lobby') {
      this.session = null;
      session.destroy();
      loading.close('cancelled');
      this.enteringMatch = false;
      return;
    }

    if (failure) {
      this.session = null;
      session.destroy();
      loading.close('camera-error');
      if (!latest || !this.you) {
        this.enteringMatch = false;
        return;
      }
      this._showCameraError(failure, latest);
      return;
    }

    loading.close('ready');
    this.enteringMatch = false;
    session.activate(latest);
  }

  _showCameraError(err, state) {
    const copy = cameraErrorCopy(err);
    const fixes = (copy.fixes || []).map((f) => `<li>${escapeHtml(f)}</li>`).join('');
    const bodyHtml = `
      <div class="camera-error-head">${icon('alert')}<div><strong>${escapeHtml(copy.title)}</strong><p>${escapeHtml(copy.text)}</p><span class="camera-error-code">${escapeHtml(copy.code)}</span></div></div>
      <p>The battle can still run on a <strong>simulation feed (test mode)</strong> — a clearly labelled synthetic arena for checking rooms, aiming and combat rules without a camera. It is never used as the default.</p>
      <h3>QUICK FIXES</h3>
      <ul class="consent-list">${fixes}</ul>`;

    let settled = false;
    const modal = openModal({
      eyebrow: 'CAMERA UNAVAILABLE',
      title: 'CAMERA COULD NOT <em>START</em>',
      bodyHtml,
      footerHtml: `
        <button type="button" class="btn btn-ghost-danger" data-ce-act="leave">${icon('logout')} LEAVE OPERATION</button>
        <button type="button" class="btn btn-secondary" data-ce-act="sim">${icon('info')} USE SIMULATION FEED (TEST MODE)</button>
        <button type="button" class="btn btn-primary" data-ce-act="retry">${icon('reload')} TRY AGAIN</button>`,
      dismissible: false,
      wide: true,
      className: 'modal-camera-error',
      onMount: (handle) => {
        handle.foot.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-ce-act]');
          if (!btn || btn.disabled) return;
          handle.close(btn.dataset.ceAct);
        });
      },
      onClose: (reason) => {
        if (this.flowModal === modal) this.flowModal = null;
        if (settled) return;
        settled = true;
        if (reason === 'leave') {
          this.leaveRoom();
          return;
        }
        const latest = this.state;
        if ((reason === 'sim' || reason === 'retry') && latest && latest.phase !== 'lobby' && this.you) {
          this._prepareSession(reason === 'sim' ? 'sim' : 'camera', latest);
        } else {
          this.enteringMatch = false;
        }
      },
    });
    this.flowModal = modal;
  }

  _teardownToHome() {
    this._closeFlow();
    try {
      // Static P2P transport: release any host runtime / guest reconnect loop.
      // The Socket.IO transport has no such hook.
      if (typeof this.net.clearRoom === 'function') this.net.clearRoom();
    } catch (_) {
      /* ignore */
    }
    try {
      closeAllModals('teardown');
    } catch (_) {
      /* ignore */
    }
    if (this.session) {
      const old = this.session;
      this.session = null;
      try {
        old.destroy();
      } catch (_) {
        /* ignore */
      }
    }
    this.you = null;
    this.state = null;
    this.invite = { inviteUrl: null, qrDataUrl: null };
    this.enteringMatch = false;
    this.joinPending = false;
    this._clearSavedSession();
    this.boundSocketId = null;
    this.showScreen('home');
  }

  /* ── Settings ──────────────────────────────────────────── */

  updateSettings(partial = {}) {
    const next = { ...this.settings };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!Object.prototype.hasOwnProperty.call(partial, key)) continue;
      if (key === 'volume') {
        const n = Number(partial[key]);
        next.volume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_SETTINGS.volume;
      } else {
        next[key] = !!partial[key];
      }
    }
    this.settings = next;
    writeStore(STORE_SETTINGS, next, window.localStorage);
    try {
      this.audio.configure(next);
    } catch (_) {
      /* ignore */
    }
    return next;
  }
}
