/* ═══════════════════════════════════════════════════════════
   Live match session.
   Owns the camera / simulation feed, target identity registry,
   HUD updates, combat input and in-match overlays. Everything
   that decides damage, ammo, health or results lives on the
   server — this module mirrors server events for feedback.
   ═══════════════════════════════════════════════════════════ */

import {
  $,
  icon,
  escapeHtml,
  toast,
  openModal,
  confirmDialog,
  setButtonLoading,
  hasOpenModal,
  fmtTime,
  clamp,
  initialOf,
} from './ui.js';
import { IffRegistry, resolveAim, UNREGISTERED } from './targeting.js';
import { PoseTracker } from './pose.js';
import { SimTracker } from './sim.js';
import { ArenaRenderer, RENDER_COLORS, ZONE_LABELS } from './renderer.js';

const DEFAULT_WEAPON_ORDER = ['carbine', 'dmr', 'smg'];
const MIN_HIT_CONFIDENCE = 0.45;

const FALLBACK_WEAPON = {
  id: 'carbine',
  name: 'MK-7 CARBINE',
  short: 'MK-7',
  class: 'ASSAULT RIFLE',
  mag: 30,
  fireIntervalMs: 135,
  reloadMs: 1800,
  damage: { head: 50, torso: 25, legs: 15 },
};

const WEAPON_SVGS = {
  carbine:
    '<svg viewBox="0 0 64 24" aria-hidden="true"><path d="M3 8h22l3-2h13l2 2h12l3 3v3H49l-2 3h-9l-2 5h-6l1-5H21l-4 4H9l3-4H3V8Zm40 0h4v3h-4V8Z"/></svg>',
  dmr:
    '<svg viewBox="0 0 64 24" aria-hidden="true"><path d="M2 9h10l2-2h30l2 2h10v3h-6l-2 3H36l-2 4h-6l1-4H18l-3 4H7l2-4H2V9Zm16-4h6v2h-6V5Zm10 0h9v2h-9V5Zm24 4h6v2h-6V9Z"/></svg>',
  smg:
    '<svg viewBox="0 0 64 24" aria-hidden="true"><path d="M6 8h16l3-2h12l2 2h12v4H40l-1 4h-7l-1-4h-8l-3 4h-7l2-4H6V8Zm30 8h5v6h-5v-6Z"/></svg>',
};

const ZONE_SHOT = { head: 'HEADSHOT', torso: 'TORSO SHOT', legs: 'LEG SHOT' };

function zoneLabel(zone) {
  return ZONE_LABELS[zone] || String(zone || '').toUpperCase();
}

function zoneShot(zone) {
  return ZONE_SHOT[zone] || 'HIT';
}

export class GameSession {
  constructor(app) {
    this.app = app;
    this.net = app.net;
    this.audio = app.audio;
    this.feed = 'camera';
    this.state = null;
    this.phase = 'lobby';
    this.destroyed = false;
    this.active = false;

    this.iff = new IffRegistry();
    this.tracker = null;
    this.sim = null;
    this.rawTargets = [];
    this.entries = [];
    this.aim = { x: 0.5, y: 0.42 };
    this.aimResolved = null;

    this.anchor = null;
    this.pausedRemaining = 0;
    this.reloadUntilLocal = null;
    this.reloadTotalMs = 0;
    this.firing = false;
    this.fireSource = null;
    this.firePointerId = null;
    this.nextFireAt = 0;
    this.shotsInFlight = 0;
    this.reloadPending = false;
    this.weaponPending = false;

    this.elimShown = false;
    this.elimInfo = null;
    this.pausedShown = false;
    this.resultsKey = '';
    this.resultsShown = null;
    this.resultsHostSig = '';
    this.pausedActionsSig = '';
    this.scoreSig = '';
    this.weaponTabsSig = '';
    this.activeWeaponId = '';
    this.weaponTabEls = [];
    this.hostUiSig = '';
    this._pauseIcon = '';
    this.lastFps = 0;
    this.vision = 'loading';
    this.abort = null;
    this.unsubs = [];
    this.feedTimers = [];
    this.domTimers = [];
    this._lastShotSeq = 0;
    this._acting = false;
    this._settingsModal = null;
    this.raf = 0;
    this.ownBadgeKey = '';
    this.ownHpCls = '';
    this.ownAlive = null;
    this.lowVignette = false;
    this.timerLow = false;

    this.el = this._collectElements();
    this.renderer = new ArenaRenderer({ canvas: this.el.arCanvas, stage: this.el.stage });

    this._tick = this._tick.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onWindowBlur = this._onWindowBlur.bind(this);
    this._onVisibility = this._onVisibility.bind(this);
  }

  _collectElements() {
    const game = $('#screen-game');
    return {
      screen: game,
      stage: $('#camera-stage'),
      video: $('#camera-video'),
      simCanvas: $('#sim-canvas'),
      arCanvas: $('#ar-canvas'),
      simBadge: $('#sim-badge'),
      hudMode: $('#hud-mode'),
      hudRoom: $('#hud-room'),
      hudTimer: $('#hud-timer'),
      timerBlock: $('.timer-block'),
      hudAlive: $('#hud-alive'),
      btnSettings: $('#btn-settings'),
      hudScoreboard: $('#hud-scoreboard'),
      visionChip: $('#vision-chip'),
      visionLabel: $('#vision-label'),
      visionFps: $('#vision-fps'),
      killFeed: $('#kill-feed'),
      hostControls: $('#host-controls'),
      btnPause: $('#btn-pause'),
      btnPauseLabel: $('#btn-pause-label'),
      btnEnd: $('#btn-end'),
      reticle: $('#reticle'),
      reticleLabel: $('#reticle-label'),
      confirmBanner: $('#confirm-banner'),
      ownStatus: $('#own-status'),
      ownTeamBadge: $('#own-team-badge'),
      ownName: $('#own-name'),
      ownStatusTag: $('#own-status-tag'),
      ownHpFill: $('#own-hp-fill'),
      ownHpNum: $('#own-hp-num'),
      ownVital: $('#own-vital'),
      ownKills: $('#own-kills'),
      lowHealthVignette: $('#low-health-vignette'),
      damageVignette: $('#damage-vignette'),
      weaponDock: $('#weapon-dock'),
      weaponSelect: $('#weapon-select'),
      weaponClass: $('#weapon-class'),
      weaponName: $('#weapon-name'),
      weaponDamageHint: $('#weapon-damage-hint'),
      ammoCurrent: $('#ammo-current'),
      ammoMag: $('#ammo-mag'),
      ammoBlock: $('#weapon-dock .ammo-block'),
      ammoBarFill: $('#ammo-bar-fill'),
      btnReload: $('#btn-reload'),
      reloadLabel: $('#reload-label'),
      reloadProgress: $('#reload-progress'),
      btnFire: $('#btn-fire'),
      fireWrap: $('.fire-wrap'),
      pausedOverlay: $('#paused-overlay'),
      pausedCopy: $('#paused-copy'),
      pausedTimer: $('#paused-timer'),
      pausedActions: $('#paused-actions'),
      elimOverlay: $('#eliminated-overlay'),
      elimFlash: $('#eliminated-overlay .elim-flash'),
      elimBy: $('#elim-by'),
      downRoundStats: $('#down-round-stats'),
      resultsOverlay: $('#results-overlay'),
      resultsShell: $('#results-shell'),
      gameDisconnect: $('#game-disconnect'),
    };
  }

  /* ── Small DOM helpers (write only on change) ──────────── */

  _setText(node, text) {
    if (!node) return;
    const next = String(text == null ? '' : text);
    if (node.textContent !== next) node.textContent = next;
  }

  _setStyle(node, prop, value) {
    if (!node) return;
    if (node.style[prop] !== value) node.style[prop] = value;
  }

  _setData(node, key, value) {
    if (!node) return;
    if (node.dataset[key] !== value) node.dataset[key] = value;
  }

  _retrigger(node, cls, ms) {
    if (!node) return;
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
    const key = `__rs_${cls}`;
    if (node[key]) clearTimeout(node[key]);
    const timer = setTimeout(() => {
      node.classList.remove(cls);
      node[key] = null;
      this.domTimers = this.domTimers.filter((t) => t !== timer);
    }, ms);
    node[key] = timer;
    this.domTimers.push(timer);
  }

  _me() {
    const state = this.state;
    const you = this.app.you;
    if (!state || !you) return null;
    return state.players.find((p) => p.id === you.id) || null;
  }

  _weaponOrder() {
    const weapons = this.app.config && this.app.config.weapons;
    if (weapons && typeof weapons === 'object') {
      const keys = Object.keys(weapons).filter((k) => weapons[k] && typeof weapons[k] === 'object');
      if (keys.length) return keys;
    }
    return DEFAULT_WEAPON_ORDER;
  }

  _weaponDef(id) {
    const weapons = this.app.config && this.app.config.weapons;
    const def = weapons && id ? weapons[id] : null;
    return def && def.damage ? def : FALLBACK_WEAPON;
  }

  /* ── Feed preparation (camera or simulation test mode) ─── */

  async prepare(state, { feed = 'camera' } = {}) {
    this.state = state || null;
    this.phase = state?.phase || 'lobby';
    this.feed = feed === 'sim' ? 'sim' : 'camera';

    if (this.feed === 'sim') {
      this.el.video.classList.add('is-hidden');
      this.el.simBadge.hidden = false;
      this.el.simCanvas.hidden = false;
      this._setVision('sim', 'SIMULATION FEED · TEST MODE', '');
      this.sim = new SimTracker({ canvas: this.el.simCanvas, getAim: () => this.aim });
      this._syncSim();
      return;
    }

    this.el.video.classList.remove('is-hidden');
    this.el.simBadge.hidden = true;
    this.el.simCanvas.hidden = true;
    this._setVision('loading', 'SENTINEL VISION · STARTING CAMERA', '');
    const tracker = new PoseTracker({
      video: this.el.video,
      onTargets: (targets) => {
        if (this.destroyed || this.tracker !== tracker) return;
        this.rawTargets = Array.isArray(targets) ? targets : [];
      },
      onStatus: (info) => {
        if (this.destroyed || this.tracker !== tracker) return;
        this._onVisionStatus(info);
      },
      onFps: (fps) => {
        if (this.destroyed || this.tracker !== tracker) return;
        this.lastFps = Number(fps) || 0;
        this._setText(this.el.visionFps, `${Math.round(this.lastFps)} FPS`);
      },
    });
    this.tracker = tracker;
    try {
      await tracker.start();
    } catch (err) {
      if (this.tracker === tracker) {
        tracker.destroyed = true;
        try {
          tracker.stop();
        } catch (_) {
          /* ignore */
        }
        this.tracker = null;
      }
      if (!this.destroyed) this._setVision('error', 'SENTINEL VISION · CAMERA OFFLINE', '');
      throw err;
    }
    if (this.destroyed) {
      tracker.destroyed = true;
      try {
        tracker.stop();
      } catch (_) {
        /* ignore */
      }
    }
  }

  _onVisionStatus(info) {
    if (this.destroyed || !info) return;
    const s = info && info.state;
    if (s === 'loading-vision') {
      this._setVision('loading', 'SENTINEL VISION · LOADING MODEL', '');
    } else if (s === 'tracking') {
      this._setVision('tracking', 'SENTINEL VISION · TRACKING', undefined);
    } else if (s === 'error') {
      this._setVision('error', 'SENTINEL VISION · ERROR', '');
    }
  }

  _setVision(state, label, fps) {
    this.vision = state;
    this._setData(this.el.visionChip, 'state', state);
    this._setText(this.el.visionLabel, label);
    if (fps !== undefined) this._setText(this.el.visionFps, fps);
  }

  _syncSim() {
    if (!this.sim || !this.state) return;
    const me = this._me();
    if (!me) return;
    const others = this.state.players.filter((p) => p.id !== me.id && p.connected);
    this.sim.setCombatants(others, this.state.settings.mode);
  }

  /* ── Lifecycle ─────────────────────────────────────────── */

  _applyClocks(state) {
    const now = performance.now();
    if (state.phase === 'playing' && state.match) {
      this.anchor = { remainingMs: Math.max(0, Number(state.match.remainingMs) || 0), atPerf: now };
      this.pausedRemaining = 0;
    } else if (state.phase === 'paused') {
      this.pausedRemaining = Math.max(0, Number(state.match?.remainingMs) || 0);
      this.anchor = null;
    } else {
      this.anchor = null;
      this.pausedRemaining = 0;
    }
    this._applyReloadFromState(state, now);
  }

  _applyReloadFromState(state, now = performance.now()) {
    const me = this._me();
    if (!me || me.reloadEndsAt == null) {
      this.reloadUntilLocal = null;
      this.reloadTotalMs = 0;
      return;
    }
    const remaining = Math.max(0, Number(me.reloadEndsAt) - (Number(state.serverNow) || Date.now()));
    const localEnd = now + Math.min(remaining, 10000);
    if (this.reloadUntilLocal == null || Math.abs(this.reloadUntilLocal - localEnd) > 150) {
      this.reloadUntilLocal = localEnd;
    }
    const def = this._weaponDef(me.weaponId);
    if (!this.reloadTotalMs) this.reloadTotalMs = Number(def.reloadMs) || 1800;
  }

  activate(state) {
    if (this.destroyed || this.active || !state) return;
    this.state = state;
    this.phase = state.phase;
    this.active = true;
    this.abort = new AbortController();
    this._applyClocks(state);

    this._setText(this.el.hudMode, state.settings.mode === 'ffa' ? 'FREE-FOR-ALL' : 'TEAM BATTLE');
    this._setText(this.el.hudRoom, state.code || '------');

    this.elimShown = false;
    this.elimInfo = null;
    this.resultsKey = '';
    this.resultsShown = null;
    this.resultsHostSig = '';
    this.pausedShown = false;
    this.pausedActionsSig = '';
    this.scoreSig = '';
    this.hostUiSig = '';
    this.activeWeaponId = '';
    this.ownBadgeKey = '';
    this.ownHpCls = '';
    this.ownAlive = null;
    this.lowVignette = false;
    this.timerLow = false;
    this.lastFps = 0;
    this._lastShotSeq = 0;
    this.shotsInFlight = 0;
    this.reloadPending = false;
    this.weaponPending = false;
    this._acting = false;

    this.el.screen.classList.remove('is-eliminated');
    this.el.resultsOverlay.hidden = true;
    this.el.resultsShell.innerHTML = '';
    this.el.elimOverlay.hidden = true;
    this.el.elimBy.textContent = '';
    this.el.downRoundStats.textContent = '';
    this.el.pausedOverlay.hidden = true;
    this.el.pausedActions.innerHTML = '';
    this.el.killFeed.innerHTML = '';
    this.el.confirmBanner.classList.remove('is-show');
    this.el.confirmBanner.innerHTML = '';
    this.el.hudScoreboard.innerHTML = '';
    this.el.fireWrap.classList.remove('has-target', 'has-ally');
    this._setText(this.el.visionFps, '');
    this.el.gameDisconnect.hidden = true;

    this._buildWeaponTabs();
    this._bindDom(this.abort.signal);
    this._bindSocket();
    this._syncSim();
    if (this.sim) this.sim.start();
    this.renderer.start(() => this._frame());

    this.audio.matchStart();
    this._showBanner('ENGAGE', `${state.settings.mode === 'ffa' ? 'FREE-FOR-ALL' : 'TEAM BATTLE'} · ROUND ${state.round || 1}`);
    this._setHostControls();
    if (state.phase === 'paused') {
      this._enterPaused(false);
    } else if (state.phase === 'results' && state.results) {
      this._showResults(state.results, { sound: true });
    }
    const me = this._me();
    if (state.phase !== 'results' && me && !me.alive) this._showEliminatedFromState();
    this._tick();
  }

  updateState(state) {
    if (!state) return;
    this.state = state;
    if (!this.active || this.destroyed) return;
    const prevPhase = this.phase;
    const nextPhase = state.phase;
    this.phase = nextPhase;
    const now = performance.now();

    if (nextPhase === 'playing') {
      this.anchor = { remainingMs: Math.max(0, Number(state.match?.remainingMs) || 0), atPerf: now };
      this.pausedRemaining = 0;
    } else if (nextPhase === 'paused') {
      this.pausedRemaining = Math.max(0, Number(state.match?.remainingMs) || 0);
      this.anchor = null;
    } else {
      this.anchor = null;
    }
    this._applyReloadFromState(state, now);
    this._syncSim();

    if (nextPhase === 'paused') {
      if (prevPhase !== 'paused') this._enterPaused(true);
      else this._refreshPausedUi();
    } else if (this.pausedShown) {
      this._leavePaused(prevPhase === 'paused' && nextPhase === 'playing');
    }

    if (nextPhase === 'results' && state.results) {
      this._showResults(state.results, { sound: true });
    }
    this._setHostControls();
  }

  /* ── Host controls + paused overlay ────────────────────── */

  _setHostControls() {
    const state = this.state;
    const me = this._me();
    const show = !!(state && me && me.isHost && (state.phase === 'playing' || state.phase === 'paused'));
    const paused = state?.phase === 'paused';
    const sig = `${show ? 1 : 0}:${paused ? 1 : 0}`;
    if (sig === this.hostUiSig) return;
    this.hostUiSig = sig;
    this.el.hostControls.hidden = !show;
    this._setText(this.el.btnPauseLabel, paused ? 'RESUME' : 'PAUSE');
    const svg = this.el.btnPause.querySelector('svg');
    const wanted = paused ? '<path d="M7 5v14l12-7L7 5Z"/>' : '<path d="M8 5v14M16 5v14"/>';
    if (svg && this._pauseIcon !== wanted) {
      this._pauseIcon = wanted;
      svg.innerHTML = wanted;
    }
  }

  _enterPaused(announce) {
    const wasShown = this.pausedShown;
    this.pausedShown = true;
    this._releaseFire();
    this._refreshPausedUi();
    this.el.pausedOverlay.hidden = false;
    this.hostUiSig = '';
    this._setHostControls();
    if (announce && !wasShown) {
      this.audio.pauseCue();
      this._showBanner('MATCH PAUSED', 'WEAPONS SAFED · AWAITING HOST');
    }
  }

  _refreshPausedUi() {
    const state = this.state;
    if (!state) return;
    const me = this._me();
    const isHost = !!me?.isHost;
    const host = state.players.find((p) => p.id === state.hostId) || null;
    const hostName = String(host?.name || 'THE HOST').toUpperCase();
    this._setText(this.el.pausedTimer, fmtTime(this.pausedRemaining));
    this._setText(
      this.el.pausedCopy,
      isHost
        ? 'You paused the operation. The clock is frozen, weapons are safed and your camera feed stays active. Resume when your squad is ready.'
        : `${hostName} paused the operation. The clock is frozen and weapons are safed. Your live camera feed stays active.`,
    );
    const sig = `${isHost ? 'h' : 'p'}:${state.hostId}:${hostName}`;
    if (sig === this.pausedActionsSig) return;
    this.pausedActionsSig = sig;
    this.el.pausedActions.innerHTML = isHost
      ? `<button type="button" class="btn btn-primary" data-act="resume">${icon('play')} RESUME MATCH</button>
         <button type="button" class="btn btn-ghost-danger" data-act="end">${icon('stop')} END MATCH</button>`
      : `<div class="paused-wait"><span class="spinner"></span> WAITING FOR ${escapeHtml(hostName)} TO RESUME</div>
         <button type="button" class="btn btn-ghost-danger" data-act="leave">${icon('logout')} LEAVE OPERATION</button>`;
  }

  _leavePaused(announce) {
    if (!this.pausedShown) return;
    this.pausedShown = false;
    this.el.pausedOverlay.hidden = true;
    this.el.pausedActions.innerHTML = '';
    this.pausedActionsSig = '';
    if (announce) {
      this.audio.resumeCue();
      this._showBanner('ENGAGE', 'OPERATION RESUMED');
    }
  }

  /* ── Results ───────────────────────────────────────────── */

  _outcomeFor(results) {
    const meId = this.app.you?.id;
    if (!results) return 'defeat';
    if (results.mode === 'ffa') {
      return results.winnerId && results.winnerId === meId ? 'victory' : 'defeat';
    }
    if (results.winnerTeam === 'draw') return 'draw';
    const row = (results.rankings || []).find((r) => r.id === meId);
    const myTeam = row?.team || this._me()?.team;
    return myTeam && myTeam === results.winnerTeam ? 'victory' : 'defeat';
  }

  _showResults(results, { sound = true } = {}) {
    if (!results || this.destroyed) return;
    this.phase = 'results';
    this._releaseFire();
    this.el.pausedOverlay.hidden = true;
    this.el.pausedActions.innerHTML = '';
    this.pausedActionsSig = '';
    this.pausedShown = false;
    const key = `${results.round}:${results.endedAt}`;
    if (key === this.resultsKey && this.resultsShown) {
      this._refreshResultsHost();
      this.hostUiSig = '';
      this._setHostControls();
      return;
    }
    this.resultsKey = key;
    this.resultsShown = results;
    this.resultsHostSig = '';
    this.el.resultsShell.innerHTML = this._buildResultsHtml(results);
    this.el.resultsOverlay.hidden = false;
    this.el.resultsOverlay.scrollTop = 0;
    const me = this._me();
    this.resultsHostSig = `${this.state?.hostId || ''}:${results.round}:${results.endedAt}:${me?.isHost ? 1 : 0}`;
    this.hostUiSig = '';
    this._setHostControls();
    if (sound) {
      const outcome = this._outcomeFor(results);
      if (outcome === 'victory') this.audio.victory();
      else if (outcome === 'defeat') this.audio.defeat();
      else this.audio.ui();
    }
  }

  _refreshResultsHost() {
    const state = this.state;
    const results = this.resultsShown || state?.results;
    if (!state || !results || this.el.resultsOverlay.hidden) return;
    const me = this._me();
    const sig = `${state.hostId}:${results.round}:${results.endedAt}:${me?.isHost ? 1 : 0}`;
    if (sig === this.resultsHostSig) return;
    this.resultsHostSig = sig;
    const top = this.el.resultsOverlay.scrollTop;
    this.el.resultsShell.innerHTML = this._buildResultsHtml(results);
    this.el.resultsOverlay.scrollTop = top;
  }

  _buildResultsHtml(results) {
    const meId = this.app.you?.id;
    const state = this.state;
    const me = this._me();
    const isHost = !!(me && me.isHost);
    const host = state?.players?.find((p) => p.id === state.hostId) || null;
    const hostName = String(host?.name || 'THE HOST').toUpperCase();
    const isFfa = results.mode === 'ffa';
    const outcome = this._outcomeFor(results);
    const rankings = Array.isArray(results.rankings) ? results.rankings : [];
    const total = rankings.length;
    const mine = rankings.find((r) => r.id === meId) || null;
    const mvp = rankings.find((r) => r.isMvp) || rankings.find((r) => r.id === results.mvpId) || null;
    const winner = rankings.find((r) => r.id === results.winnerId) || null;
    const winnerTeam = !isFfa && (results.winnerTeam === 'red' || results.winnerTeam === 'blue') ? results.winnerTeam : null;
    const draw = !isFfa && results.winnerTeam === 'draw';
    const teamSummary = results.teamSummary || {};
    const round = results.round ?? state?.round ?? 1;
    const reasonText = results.reason === 'time' ? 'TIME EXPIRED' : results.reason === 'host' ? 'ENDED BY HOST' : 'ELIMINATION';
    const esc = escapeHtml;

    // Title + badge
    let titleTail;
    if (draw) titleTail = 'STALEMATE';
    else if (isFfa) titleTail = outcome === 'victory' ? 'LAST ONE STANDING' : `${String(winner?.name || 'WINNER').toUpperCase()} TAKES IT`;
    else titleTail = winnerTeam === 'red' ? 'RED TEAM' : 'BLUE TEAM';
    const titleMain = outcome === 'victory' ? 'VICTORY' : outcome === 'draw' ? 'DRAW' : 'DEFEAT';

    let badgeCls = 'draw';
    let badgeKicker = 'RESULT';
    let badgeStrong = 'DRAW';
    let badgeSmall = 'EVENLY MATCHED';
    if (!draw) {
      if (isFfa) {
        const wk = Number(winner?.kills) || 0;
        badgeCls = 'solo';
        badgeKicker = 'WINNER';
        badgeStrong = String(winner?.name || '—').toUpperCase();
        badgeSmall = `${wk} KILL${wk === 1 ? '' : 'S'} · ${Number(winner?.score) || 0} SCORE`;
      } else {
        const ts = teamSummary[winnerTeam] || {};
        const sv = Number(ts.survivors) || 0;
        badgeCls = `team-${winnerTeam}`;
        badgeKicker = 'WINNING SIDE';
        badgeStrong = winnerTeam === 'red' ? 'RED' : 'BLUE';
        badgeSmall = `${sv} SURVIVOR${sv === 1 ? '' : 'S'} · ${Number(ts.score) || 0} SCORE`;
      }
    }

    // Sub copy
    let sub;
    const winTs = winnerTeam ? teamSummary[winnerTeam] || {} : null;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    if (isFfa) {
      if (outcome === 'victory') {
        sub = `You were the last operator standing with <strong>${plural(Number(mine?.kills) || 0, 'kill')}</strong> and <strong>${Number(mine?.score) || 0} score</strong>.`;
      } else {
        sub = `<strong>${esc(winner?.name || 'The winner')}</strong> took the round with <strong>${plural(Number(winner?.kills) || 0, 'kill')}</strong> and <strong>${Number(winner?.score) || 0} score</strong>.`;
      }
    } else if (draw) {
      sub = 'Both teams finished level on survivors, score and remaining health.';
    } else {
      const wLabel = winnerTeam === 'red' ? 'Red Team' : 'Blue Team';
      const tail = `with <strong>${plural(Number(winTs?.survivors) || 0, 'survivor')}</strong> and <strong>${Number(winTs?.score) || 0} score</strong>.`;
      sub = outcome === 'victory' ? `Your team outlasted the opposition ${tail}` : `${wLabel} took the round ${tail}`;
    }
    if (results.reason === 'elimination' && !isFfa) sub += ' The round ended when one team was wiped out.';
    else if (results.reason === 'host') sub += ' The host ended the round early.';
    else if (results.reason === 'time') sub += ' The match clock ran out.';

    // My stat strip
    const deaths = Number(mine?.deaths) || 0;
    const statsHtml = [
      ['KILLS', mine ? String(Number(mine.kills) || 0) : '0', mine ? `#${mine.rank} OF ${total} · ${deaths} DEATH${deaths === 1 ? '' : 'S'}` : 'DID NOT PLAY'],
      ['DAMAGE', mine ? String(Number(mine.damage) || 0) : '0', mine ? `${Number(mine.accuracy) || 0}% ACCURACY · ${Number(mine.hits) || 0}/${Number(mine.shots) || 0} HITS` : 'NO SHOTS FIRED'],
      ['HEADSHOTS', mine ? String(Number(mine.headshots) || 0) : '0', '+10 SCORE BONUS EACH'],
      ['SCORE', mine ? String(Number(mine.score) || 0) : '0', mvp ? `MVP ${esc(String(mvp.name).toUpperCase())}` : 'NO MVP AWARDED'],
    ]
      .map(([label, value, hint]) => `<div class="result-stat"><small>${label}</small><b>${esc(value)}</b><span>${hint}</span></div>`)
      .join('');

    // Team summary or FFA podium
    let summaryHtml;
    if (isFfa) {
      summaryHtml = `<div class="podium">${rankings
        .slice(0, 3)
        .map((r) => {
          const cls = ['podium-card', r.rank === 1 ? 'is-first' : '', r.id === meId ? 'is-me' : ''].filter(Boolean).join(' ');
          const tags = [];
          if (r.isMvp) tags.push('<span class="podium-tag is-mvp">MVP</span>');
          if (r.rank === 1) tags.push('<span class="podium-tag">WINNER</span>');
          if (r.id === meId) tags.push('<span class="podium-tag">YOU</span>');
          const k = Number(r.kills) || 0;
          return `<div class="${cls}">
            <span class="podium-rank">${r.rank}</span>
            <span class="podium-avatar" style="--pc:${esc(r.color || '#ff7a45')}">${esc(initialOf(r.name))}</span>
            <div class="podium-copy"><strong>${esc(r.name)}</strong><small>${k} KILL${k === 1 ? '' : 'S'} · ${Number(r.damage) || 0} DMG · ${Number(r.score) || 0} SCORE</small></div>
            ${tags.join('')}
          </div>`;
        })
        .join('')}</div>`;
    } else {
      summaryHtml = ['red', 'blue']
        .map((team) => {
          const ts = teamSummary[team] || { players: 0, survivors: 0, score: 0, hp: 0, kills: 0 };
          const isWinner = winnerTeam === team;
          const size = Math.max(0, Number(ts.players) || 0);
          const bar = size ? clamp(((Number(ts.hp) || 0) / (size * 100)) * 100, 0, 100) : 0;
          return `<div class="team-result team-${team}${isWinner ? ' is-winner' : ''}">
            <div class="team-result-head">
              <span class="team-result-letter">${team === 'red' ? 'R' : 'B'}</span>
              <div><strong>${team === 'red' ? 'RED TEAM' : 'BLUE TEAM'}</strong><small>${size} OPERATOR${size === 1 ? '' : 'S'}</small></div>
              ${isWinner ? '<span class="team-result-tag">WINNER</span>' : ''}
            </div>
            <div class="team-result-grid">
              <div><small>SURVIVORS</small><b>${Number(ts.survivors) || 0}/${size}</b></div>
              <div><small>KILLS</small><b>${Number(ts.kills) || 0}</b></div>
              <div><small>SCORE</small><b>${Number(ts.score) || 0}</b></div>
              <div><small>HEALTH</small><b>${Number(ts.hp) || 0}</b></div>
            </div>
            <div class="team-result-bar"><i style="width:${bar.toFixed(1)}%"></i></div>
          </div>`;
        })
        .join('');
    }

    const noteText = isFfa
      ? 'Tiebreakers: eliminations, then score, damage and join order. Every operator fights for themselves — teams are ignored.'
      : `Tiebreakers: survivors, then team score, then remaining team health. Friendly fire was <strong>${results.settings?.friendlyFire ? 'enabled' : 'disabled'}</strong> this round.`;

    // Scoreboard rows
    const rowsHtml = rankings
      .map((r) => {
        const isMe = r.id === meId;
        const cls = [isMe ? 'is-me' : '', r.isWinner ? 'is-winner' : ''].filter(Boolean).join(' ');
        const teamKey = isFfa ? 'solo' : r.team === 'blue' ? 'blue' : 'red';
        const letter = isFfa ? 'F' : teamKey === 'red' ? 'R' : 'B';
        const tags = [];
        if (r.isMvp) tags.push('<span class="rt-tag rt-tag-mvp">MVP</span>');
        if (isMe) tags.push('<span class="rt-tag rt-tag-you">YOU</span>');
        if (!r.alive) tags.push('<span class="rt-tag rt-tag-out">OUT</span>');
        return `<tr${cls ? ` class="${cls}"` : ''}>
          <td class="rt-rank">${r.rank}</td>
          <td><div class="rt-operator"><span class="rt-team team-${teamKey}">${letter}</span><span class="rt-avatar" style="--pc:${esc(r.color || '#ff7a45')}">${esc(initialOf(r.name))}</span><span class="rt-name">${esc(r.name)}</span>${tags.join('')}</div></td>
          <td>${Number(r.kills) || 0}</td><td>${Number(r.deaths) || 0}</td><td>${Number(r.damage) || 0}</td><td>${Number(r.headshots) || 0}</td><td>${Number(r.accuracy) || 0}%</td><td class="rt-score">${Number(r.score) || 0}</td>
        </tr>`;
      })
      .join('');

    const footCopy = `<strong>ROUND ${esc(round)} CLOSED</strong> · ${fmtTime(results.durationMs)} ELAPSED · ${isFfa ? 'FREE-FOR-ALL' : 'TEAM BATTLE'}`;
    const footActions = isHost
      ? `<button type="button" class="btn btn-primary" data-act="lobby" data-autofocus>RETURN TO LOBBY</button>
         <button type="button" class="btn btn-ghost-danger" data-act="leave">LEAVE ROOM</button>`
      : `<div class="results-wait"><span class="spinner"></span> WAITING FOR ${esc(hostName)} TO REOPEN THE LOBBY</div>
         <button type="button" class="btn btn-ghost-danger" data-act="leave">LEAVE ROOM</button>`;

    return `<div class="results-panel results-panel--${outcome}">
      <div class="results-head">
        <div class="results-head-copy">
          <div class="eyebrow"><span class="eyebrow-line"></span> MATCH COMPLETE · ROUND ${esc(round)} · ${reasonText}</div>
          <h1 class="results-title">${titleMain} <em>${esc(titleTail)}</em></h1>
          <p class="results-sub">${sub}</p>
        </div>
        <div class="results-badge ${badgeCls}">
          <span class="results-badge-kicker">${badgeKicker}</span>
          <strong style="overflow-wrap:anywhere">${esc(badgeStrong)}</strong>
          <small>${esc(badgeSmall)}</small>
        </div>
      </div>
      <div class="results-stats">${statsHtml}</div>
      <div class="results-body">
        <div class="results-summary">
          <h3 class="results-section-title">${isFfa ? 'FINAL STANDINGS <span>TOP 3</span>' : 'TEAM SUMMARY <span>RED VS BLUE</span>'}</h3>
          ${summaryHtml}
          <div class="results-note">${icon('info')}<span>${noteText}</span></div>
        </div>
        <div class="results-board">
          <h3 class="results-section-title">SCOREBOARD <span>ROUND ${esc(round)}</span></h3>
          <div class="results-table-wrap">
            <table class="results-table">
              <thead><tr><th>#</th><th>OPERATOR</th><th>K</th><th>D</th><th>DMG</th><th>HS</th><th>ACC</th><th>SCORE</th></tr></thead>
              <tbody>${rowsHtml || '<tr><td colspan="8">No operators recorded.</td></tr>'}</tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="results-foot">
        <div class="results-foot-copy">${footCopy}</div>
        <div class="results-foot-actions">${footActions}</div>
      </div>
    </div>`;
  }

  /* ── Per-frame HUD loop ────────────────────────────────── */

  _tick() {
    if (!this.active || this.destroyed) return;
    this.raf = requestAnimationFrame(this._tick);
    const state = this.state;
    if (!state) return;
    const me = this._me();
    if (!me) return;
    this._computeAim();
    const raw = this.sim ? this.sim.getTargets() : this.rawTargets;
    this.entries = this.iff.sync(raw, state, me);
    this.aimResolved = resolveAim(this.entries, this.aim);
    this._updateReticle(me);
    this._updateClock();
    this._updateOwnHud(me);
    this._updateWeaponHud(me);
    this._updateScoreboard(state, me);
    this._updateHoldFire(me);
    if (state.phase !== 'results' && !me.alive && !this.elimShown) this._showEliminatedFromState();
  }

  _computeAim() {
    const stageRect = this.el.stage.getBoundingClientRect();
    const retRect = this.el.reticle.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height || !retRect.width) {
      this.aim = { x: 0.5, y: 0.42 };
      return;
    }
    this.aim = {
      x: clamp((retRect.left + retRect.width / 2 - stageRect.left) / stageRect.width, 0, 1),
      y: clamp((retRect.top + retRect.height / 2 - stageRect.top) / stageRect.height, 0, 1),
    };
  }

  _frame() {
    if (!this.active || !this.state) return null;
    const me = this._me();
    if (!me) return null;
    const settings = this.app.settings || {};
    const res = this.aimResolved;
    const entry = res?.entry || null;
    const enemyLock = !!(entry && res.relation === 'enemy' && res.confidence >= MIN_HIT_CONFIDENCE && entry.boundTo && entry.boundTo !== UNREGISTERED);
    return {
      entries: this.entries,
      lockedTrackId: entry ? entry.trackId : null,
      lockedZone: enemyLock ? res.zone : null,
      settings: { showZones: !!settings.showZones, showSkeleton: !!settings.showSkeleton },
      weapon: this._weaponDef(me.weaponId),
      me,
      mode: this.state.settings.mode,
    };
  }

  _updateReticle(me) {
    const state = this.state;
    const playing = state.phase === 'playing';
    const res = this.aimResolved;
    const entry = res?.entry || null;
    const player = entry?.player || null;
    const name = String(player?.name || 'OPERATOR').toUpperCase();
    let stateName = 'idle';
    let label = '';

    if (state.phase === 'paused') {
      stateName = 'idle';
      label = 'MATCH PAUSED';
    } else if (state.phase === 'results') {
      stateName = 'idle';
      label = 'MATCH COMPLETE';
    } else if (!res || !entry) {
      if (!me.alive) {
        stateName = 'dead';
        label = 'ELIMINATED — SPECTATING';
      } else if (this.entries.length > 0) {
        label = 'MOVE RETICLE OVER A TARGET';
      } else if (this.sim) {
        label = 'DRAG TO PAN · MOVE RETICLE OVER A TARGET';
      } else {
        label = 'SCANNING FOR TARGETS';
      }
    } else if (res.relation === 'unregistered') {
      stateName = 'civilian';
      label = 'UNREGISTERED · NOT A TARGET · TAP NAMEPLATE';
    } else if (!me.alive) {
      stateName = 'dead';
      label = 'ELIMINATED — SPECTATING';
    } else if (res.relation === 'dead') {
      stateName = 'dead';
      label = `ELIMINATED · ${name}`;
    } else if (res.relation === 'ally') {
      stateName = 'ally';
      label = `ALLY · ${name} · FRIENDLY FIRE OFF`;
    } else if (res.confidence < MIN_HIT_CONFIDENCE) {
      stateName = 'hostile';
      label = `LOW CONFIDENCE ${Math.round(res.confidence * 100)}% · ${name} · HOLD STEADY`;
    } else {
      stateName = 'hostile';
      const dmg = this._weaponDef(me.weaponId).damage[res.zone] ?? 0;
      label = `HOSTILE · ${name} · ${zoneLabel(res.zone)} +${dmg}`;
    }

    this._setData(this.el.reticle, 'state', stateName);
    this._setData(this.el.reticleLabel, 'state', stateName);
    this._setText(this.el.reticleLabel, label);

    const canAim = playing && me.alive && !!res;
    const hasTarget = !!(canAim && res.relation === 'enemy' && res.confidence >= MIN_HIT_CONFIDENCE);
    const hasAlly = !!(canAim && res.relation === 'ally');
    this.el.fireWrap.classList.toggle('has-target', hasTarget);
    this.el.fireWrap.classList.toggle('has-ally', hasAlly);
    this.el.btnFire.disabled = !(playing && me.alive);
  }

  _updateClock() {
    const state = this.state;
    const now = performance.now();
    let remaining = 0;
    if (state.phase === 'playing' && this.anchor) {
      remaining = Math.max(0, this.anchor.remainingMs - (now - this.anchor.atPerf));
    } else if (state.phase === 'paused') {
      remaining = Math.max(0, this.pausedRemaining);
      this._setText(this.el.pausedTimer, fmtTime(remaining));
    }
    this._setText(this.el.hudTimer, fmtTime(remaining));
    const low = state.phase === 'playing' && remaining > 0 && remaining <= 10000;
    if (low !== this.timerLow) {
      this.timerLow = low;
      this.el.timerBlock.classList.toggle('is-low', low);
    }
  }

  _updateOwnHud(me) {
    const state = this.state;
    const isFfa = state.settings.mode === 'ffa';
    const teamKey = isFfa ? 'solo' : me.team === 'blue' ? 'blue' : 'red';
    if (teamKey !== this.ownBadgeKey) {
      this.ownBadgeKey = teamKey;
      this.el.ownTeamBadge.className = `team-badge team-${teamKey}`;
      this.el.ownTeamBadge.textContent = isFfa ? 'F' : teamKey === 'red' ? 'R' : 'B';
    }
    this._setText(this.el.ownName, String(me.name || 'OPERATOR').toUpperCase());
    const maxHp = Math.max(1, Number(me.maxHp) || 100);
    const hp = clamp(Math.round(Number(me.hp) || 0), 0, maxHp);
    const hpCls = hp <= 25 ? 'crit' : hp <= 50 ? 'warn' : '';
    this._setText(this.el.ownHpNum, String(hp));
    this._setStyle(this.el.ownHpFill, 'width', `${((hp / maxHp) * 100).toFixed(1)}%`);
    if (hpCls !== this.ownHpCls) {
      this.ownHpCls = hpCls;
      this.el.ownHpFill.classList.toggle('is-warn', hpCls === 'warn');
      this.el.ownHpFill.classList.toggle('is-crit', hpCls === 'crit');
      this.el.ownStatus.classList.toggle('is-warn', hpCls === 'warn');
      this.el.ownStatus.classList.toggle('is-crit', hpCls === 'crit');
    }
    const alive = !!me.alive;
    if (alive !== this.ownAlive) {
      this.ownAlive = alive;
      this.el.ownStatusTag.textContent = alive ? 'ACTIVE' : 'ELIMINATED';
      this.el.ownStatusTag.classList.toggle('is-down', !alive);
    }
    const vital = !alive || hp <= 0 ? 'FLATLINE' : hp <= 25 ? 'CRITICAL' : hp <= 50 ? 'WOUNDED' : 'STABLE';
    this._setText(this.el.ownVital, vital);
    const kills = Number(me.stats?.kills) || 0;
    this._setText(this.el.ownKills, `${kills} KILL${kills === 1 ? '' : 'S'}`);
    const lowActive = alive && hp > 0 && hp <= 30 && state.phase === 'playing';
    if (lowActive !== this.lowVignette) {
      this.lowVignette = lowActive;
      this.el.lowHealthVignette.classList.toggle('is-active', lowActive);
    }
  }

  _isReloading(me) {
    if (!me || me.reloadEndsAt == null) return false;
    return this.reloadUntilLocal == null || this.reloadUntilLocal > performance.now();
  }

  _reloadRemaining(me) {
    if (!me || me.reloadEndsAt == null || this.reloadUntilLocal == null) return 0;
    return Math.max(0, this.reloadUntilLocal - performance.now());
  }

  _updateWeaponHud(me) {
    const state = this.state;
    const def = this._weaponDef(me.weaponId);
    const mag = Math.max(0, Number(def.mag) || 0);
    const ammo = clamp(Number(me.ammo) || 0, 0, mag);
    this._setText(this.el.weaponClass, String(def.class || '').toUpperCase());
    this._setText(this.el.weaponName, String(def.name || '').toUpperCase());
    const dmg = def.damage || FALLBACK_WEAPON.damage;
    this._setText(this.el.weaponDamageHint, `HEAD ${dmg.head} · BODY ${dmg.torso} · LEG ${dmg.legs}`);
    this._setText(this.el.ammoCurrent, String(ammo));
    this._setText(this.el.ammoMag, String(mag));
    this._setStyle(this.el.ammoBarFill, 'width', mag ? `${clamp((ammo / mag) * 100, 0, 100).toFixed(1)}%` : '0%');

    const playing = state.phase === 'playing';
    const reloading = this._isReloading(me);
    const rem = reloading ? this._reloadRemaining(me) : 0;
    const past = reloading && this.reloadUntilLocal != null && rem <= 0;
    const full = !reloading && ammo >= mag;
    let label;
    let progress = 0;
    if (reloading) {
      label = past ? '…' : `${(rem / 1000).toFixed(1)}S`;
      progress = past ? 100 : clamp(100 * (1 - rem / Math.max(1, this.reloadTotalMs || def.reloadMs || 1800)), 0, 100);
    } else {
      label = full ? 'FULL' : 'RELOAD';
    }
    this._setText(this.el.reloadLabel, label);
    this._setStyle(this.el.reloadProgress, 'width', `${progress.toFixed(1)}%`);
    const canReload = playing && !!me.alive && !reloading && ammo < mag;
    this.el.btnReload.disabled = !canReload;
    this.el.btnReload.classList.toggle('is-reloading', reloading);
    this.el.btnReload.classList.toggle('is-full', full);
    this.el.weaponDock.classList.toggle('is-reloading', reloading);
    const lowAmmo = !reloading && ammo > 0 && mag > 0 && ammo <= mag * 0.25;
    const emptyAmmo = !reloading && ammo <= 0;
    this.el.ammoBlock.classList.toggle('is-low', lowAmmo);
    this.el.ammoBlock.classList.toggle('is-empty', emptyAmmo);

    if (this.activeWeaponId !== me.weaponId) {
      this.activeWeaponId = me.weaponId;
      for (const tab of this.weaponTabEls) {
        const active = tab.dataset.weapon === me.weaponId;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
      }
    }
  }

  _buildWeaponTabs() {
    const order = this._weaponOrder();
    const sig = order.join('|');
    if (sig !== this.weaponTabsSig || !this.el.weaponSelect.children.length) {
      this.weaponTabsSig = sig;
      this.el.weaponSelect.innerHTML = order
        .map((id, i) => {
          const def = this._weaponDef(id);
          return `<button type="button" class="weapon-tab" role="tab" data-weapon="${escapeHtml(id)}" aria-selected="false" title="${escapeHtml(def.name || id)}">${WEAPON_SVGS[id] || WEAPON_SVGS.carbine}<span>${escapeHtml(def.short || def.name || id)}</span><span class="weapon-key">${i + 1}</span></button>`;
        })
        .join('');
      this.weaponTabEls = Array.from(this.el.weaponSelect.querySelectorAll('.weapon-tab'));
      this.activeWeaponId = '';
    }
  }

  _updateScoreboard(state, me) {
    const players = state.players;
    const aliveCount = players.filter((p) => p.alive).length;
    this._setText(this.el.hudAlive, String(aliveCount));
    let html = '';
    if (state.settings.mode === 'ffa') {
      const sorted = [...players]
        .sort((a, b) => {
          if (a.alive !== b.alive) return a.alive ? -1 : 1;
          return (
            (Number(b.stats?.kills) || 0) - (Number(a.stats?.kills) || 0) ||
            (Number(b.stats?.score) || 0) - (Number(a.stats?.score) || 0) ||
            (Number(b.stats?.damage) || 0) - (Number(a.stats?.damage) || 0) ||
            (a.joinedAt || 0) - (b.joinedAt || 0)
          );
        })
        .slice(0, 6);
      html = sorted
        .map((p, i) => {
          const cls = ['score-ffa', i === 0 ? 'is-first' : '', p.id === me.id ? 'is-own' : '', p.alive ? '' : 'is-dead'].filter(Boolean).join(' ');
          return `<div class="${cls}" title="${escapeHtml(p.name)} · ${Number(p.stats?.score) || 0} score"><span class="ffa-rank">${i + 1}</span><span class="ffa-name">${escapeHtml(p.name)}</span><span class="ffa-kills">${Number(p.stats?.kills) || 0}K</span><span class="ffa-alive-dot"></span></div>`;
        })
        .join('');
    } else {
      const teams = ['red', 'blue'].map((team) => {
        const ps = players.filter((p) => p.team === team);
        return {
          team,
          size: ps.length,
          survivors: ps.filter((p) => p.alive).length,
          score: ps.reduce((sum, p) => sum + (Number(p.stats?.score) || 0), 0),
          hp: ps.reduce((sum, p) => sum + (p.alive ? Number(p.hp) || 0 : 0), 0),
        };
      });
      const diff = teams[0].survivors - teams[1].survivors || teams[0].score - teams[1].score || teams[0].hp - teams[1].hp;
      const leader = diff > 0 ? 'red' : diff < 0 ? 'blue' : null;
      html = teams
        .map((t) => {
          const cls = ['score-row', `team-${t.team}`, me.team === t.team ? 'is-own' : '', leader === t.team ? 'is-leading' : ''].filter(Boolean).join(' ');
          const pct = t.size ? clamp((t.hp / (t.size * 100)) * 100, 0, 100) : 0;
          const title = `${t.survivors} of ${t.size} alive · ${t.score} score · ${t.hp} health`;
          return `<div class="${cls}" title="${title}"><span class="score-letter">${t.team === 'red' ? 'R' : 'B'}</span><span class="score-name">${t.team.toUpperCase()}</span><span class="score-track"><i style="width:${pct.toFixed(1)}%"></i></span><span class="score-survivors">${t.survivors}</span></div>`;
        })
        .join('');
    }
    if (html !== this.scoreSig) {
      this.scoreSig = html;
      this.el.hudScoreboard.innerHTML = html;
    }
  }

  /* ── Firing ────────────────────────────────────────────── */

  _updateHoldFire(me) {
    if (!this.firing) return;
    const state = this.state;
    if (!state || state.phase !== 'playing' || !me.alive) {
      this._releaseFire();
      return;
    }
    const def = this._weaponDef(me.weaponId);
    const reloading = this._isReloading(me);
    if (me.ammo <= 0 && !reloading && !this.reloadPending) this.reload();
    if (this.shotsInFlight >= 2 || performance.now() < this.nextFireAt) return;
    if (reloading || this.reloadPending || this.weaponPending || me.ammo <= 0) return;

    const res = this.aimResolved;
    const entry = res?.entry || null;
    const payload = entry
      ? { targetId: entry.boundTo, zone: res.zone, confidence: res.confidence }
      : { targetId: null, zone: null, confidence: 0 };
    this.nextFireAt = performance.now() + Math.max(40, Number(def.fireIntervalMs) || 135);
    this.shotsInFlight += 1;
    this._attemptFire(payload);
  }

  async _attemptFire(payload) {
    try {
      const res = await this.net.request('combat:fire', payload, 5000);
      if (this.destroyed) return;
      const me = this._me();
      if (me && res && typeof res.ammo === 'number' && res.ammo < me.ammo) me.ammo = res.ammo;
    } catch (err) {
      if (this.destroyed) return;
      const code = err && err.code;
      if (code === 'COOLDOWN' || code === 'RELOADING' || code === 'DISCONNECTED' || code === 'TIMEOUT') return;
      const me = this._me();
      if (code === 'EMPTY') {
        if (me) me.ammo = 0;
        this.reload();
      } else if (code === 'ELIMINATED') {
        if (me) me.alive = false;
        this._releaseFire();
        this._showEliminatedFromState();
      } else if (code === 'MATCH_PAUSED' || code === 'NOT_PLAYING') {
        this._releaseFire();
      }
    } finally {
      this.shotsInFlight = Math.max(0, this.shotsInFlight - 1);
    }
  }

  _pressFire(source) {
    if (this.destroyed || hasOpenModal()) return false;
    const state = this.state;
    const me = this._me();
    if (!state || !me || state.phase !== 'playing' || !me.alive) {
      this._denyFire();
      return false;
    }
    if (this._isReloading(me) && me.ammo <= 0) {
      this._denyFire();
      return false;
    }
    if (this.firing) {
      this.fireSource = source;
      return true;
    }
    this.firing = true;
    this.fireSource = source;
    this.nextFireAt = 0;
    this.el.btnFire.classList.add('is-firing');
    return true;
  }

  _releaseFire() {
    if (!this.el || !this.el.btnFire) return;
    if (this.firePointerId != null) {
      try {
        this.el.btnFire.releasePointerCapture(this.firePointerId);
      } catch (_) {
        /* ignore */
      }
      this.firePointerId = null;
    }
    this.firing = false;
    this.fireSource = null;
    this.el.btnFire.classList.remove('is-firing');
  }

  _denyFire() {
    this._retrigger(this.el.btnFire, 'is-denied', 320);
    this.audio.blocked();
  }

  _onPointerEnd(e) {
    if (this.firePointerId == null) return;
    if (e && e.pointerId !== undefined && e.pointerId !== this.firePointerId) return;
    const id = this.firePointerId;
    this.firePointerId = null;
    try {
      this.el.btnFire.releasePointerCapture(id);
    } catch (_) {
      /* ignore */
    }
    if (this.fireSource === 'pointer') this._releaseFire();
  }

  /* ── Reload + weapon switching ─────────────────────────── */

  async reload() {
    if (this.destroyed) return;
    const state = this.state;
    const me = this._me();
    if (!state || !me || state.phase !== 'playing' || !me.alive) return;
    if (this._isReloading(me) || this.reloadPending) return;
    const def = this._weaponDef(me.weaponId);
    if (me.ammo >= def.mag) return;
    this.reloadPending = true;
    try {
      const res = await this.net.request('weapon:reload', {}, 5000);
      if (this.destroyed) return;
      const p = this._me();
      if (p && res) {
        p.reloadEndsAt = res.reloadEndsAt;
        const duration = Number(res.durationMs) || Number(def.reloadMs) || 1800;
        const now = performance.now();
        if (this.reloadUntilLocal == null || this.reloadUntilLocal <= now) {
          this.reloadUntilLocal = now + duration;
          this.reloadTotalMs = duration;
          this.audio.reloadStart();
        }
      }
    } catch (err) {
      if (this.destroyed) return;
      const code = err && err.code;
      const p = this._me();
      if (code === 'ALREADY_RELOADING' || code === 'COOLDOWN' || code === 'DISCONNECTED' || code === 'TIMEOUT' || code === 'RELOADING') return;
      if (code === 'MAG_FULL') {
        if (p) p.reloadEndsAt = null;
        this.reloadUntilLocal = null;
      } else if (code === 'ELIMINATED') {
        if (p) p.alive = false;
        this._releaseFire();
        this._showEliminatedFromState();
      } else if (code === 'MATCH_PAUSED' || code === 'NOT_PLAYING') {
        return;
      } else {
        toast((err && err.message) || 'Reload failed.', { type: 'error' });
      }
    } finally {
      this.reloadPending = false;
    }
  }

  async _selectWeapon(id) {
    if (this.destroyed || !id) return;
    const state = this.state;
    const me = this._me();
    if (!state || !me || state.phase !== 'playing') return;
    if (!me.alive) {
      this._denyFire();
      return;
    }
    if (me.weaponId === id) return;
    const weapons = this.app.config && this.app.config.weapons;
    if (weapons && !weapons[id]) return;
    if (this.weaponPending) return;
    this._releaseFire();
    this.weaponPending = true;
    try {
      const res = await this.net.request('weapon:switch', { weaponId: id }, 5000);
      if (this.destroyed) return;
      const p = this._me();
      if (p && res && p.weaponId !== res.weaponId) {
        p.weaponId = res.weaponId;
        p.ammo = res.ammo;
        p.reloadEndsAt = null;
        this.reloadUntilLocal = null;
        this.reloadTotalMs = 0;
      }
    } catch (err) {
      if (this.destroyed) return;
      const code = err && err.code;
      if (code === 'DISCONNECTED' || code === 'TIMEOUT' || code === 'MATCH_PAUSED' || code === 'NOT_PLAYING' || code === 'INVALID_WEAPON') return;
      if (code === 'ELIMINATED') {
        const p = this._me();
        if (p) p.alive = false;
        this._showEliminatedFromState();
        return;
      }
      toast((err && err.message) || 'Could not switch weapon.', { type: 'error' });
    } finally {
      this.weaponPending = false;
    }
  }

  /* ── Server combat broadcasts ──────────────────────────── */

  _bindSocket() {
    this.unsubs.push(
      this.net.on('combat:shot', (ev) => this._onShot(ev)),
      this.net.on('combat:reload', (ev) => this._onReload(ev)),
      this.net.on('combat:reloaded', (ev) => this._onReloaded(ev)),
      this.net.on('combat:weapon', (ev) => this._onWeapon(ev)),
      this.net.on('match:tick', (ev) => this._onTick(ev)),
    );
  }

  /**
   * Re-anchor the countdown to the server clock once per second so a
   * throttled / backgrounded tab (or a drifted device clock) snaps back
   * to the authoritative remaining time instead of running long.
   */
  _onTick(ev) {
    if (!ev || this.destroyed || !this.active || !this.state) return;
    if (this.state.phase !== 'playing' || !this.state.match) return;
    if (ev.round != null && this.state.round != null && ev.round !== this.state.round) return;
    const remainingMs = Math.max(0, Number(ev.remainingMs) || 0);
    this.state.match.remainingMs = remainingMs;
    if (ev.serverNow != null) this.state.serverNow = ev.serverNow;
    // Ticks arrive slightly after the server stamped `remainingMs`, so the
    // local countdown normally reads a little ahead of each tick (by roughly
    // the round-trip latency). Only correct drift that is clearly wrong:
    // running long / behind the server, or far ahead after a suspended tab.
    if (!this.anchor) {
      this.anchor = { remainingMs, atPerf: performance.now() };
      return;
    }
    const local = this.anchor.remainingMs - (performance.now() - this.anchor.atPerf);
    if (local < remainingMs - 350 || local > remainingMs + 1500) {
      this.anchor = { remainingMs, atPerf: performance.now() };
    }
  }

  _onReload(ev) {
    if (!ev || !this.state) return;
    const p = this.state.players.find((x) => x.id === ev.playerId);
    if (!p) return;
    p.reloadEndsAt = ev.reloadEndsAt;
    if (ev.playerId === this.app.you?.id && !this.destroyed) {
      const duration = Number(ev.durationMs) || Number(this._weaponDef(ev.weaponId).reloadMs) || 1800;
      this.reloadUntilLocal = performance.now() + duration;
      this.reloadTotalMs = duration;
      this.audio.reloadStart();
    }
  }

  _onReloaded(ev) {
    if (!ev || !this.state) return;
    const p = this.state.players.find((x) => x.id === ev.playerId);
    if (!p) return;
    p.ammo = ev.ammo;
    p.reloadEndsAt = null;
    if (ev.playerId === this.app.you?.id && !this.destroyed) {
      this.reloadUntilLocal = null;
      this.reloadTotalMs = 0;
      this.audio.reloadDone();
      this._retrigger(this.el.weaponDock, 'is-kick', 200);
    }
  }

  _onWeapon(ev) {
    if (!ev || !this.state) return;
    const p = this.state.players.find((x) => x.id === ev.playerId);
    if (!p) return;
    p.weaponId = ev.weaponId;
    p.ammo = ev.ammo;
    p.reloadEndsAt = null;
    if (ev.playerId === this.app.you?.id && !this.destroyed) {
      this.reloadUntilLocal = null;
      this.reloadTotalMs = 0;
      this.audio.ui();
      this._retrigger(this.el.reticle, 'is-kick', 170);
    }
  }

  /* ── Input bindings ────────────────────────────────────── */

  _bindDom(signal) {
    const fire = this.el.btnFire;
    fire.addEventListener(
      'pointerdown',
      (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        if (this.firePointerId != null) return;
        this.firePointerId = e.pointerId;
        try {
          fire.setPointerCapture(e.pointerId);
        } catch (_) {
          /* ignore */
        }
        this._pressFire('pointer');
      },
      { signal },
    );
    fire.addEventListener(
      'contextmenu',
      (e) => e.preventDefault(),
      { signal },
    );
    fire.addEventListener(
      'click',
      (e) => {
        // Keyboard / assistive activation produces a click with detail === 0.
        if (e.detail !== 0) return;
        if (!this._pressFire('assist')) return;
        const timer = setTimeout(() => {
          if (this.fireSource === 'assist') this._releaseFire();
          this.domTimers = this.domTimers.filter((t) => t !== timer);
        }, 80);
        this.domTimers.push(timer);
      },
      { signal },
    );
    window.addEventListener('pointerup', (e) => this._onPointerEnd(e), { capture: true, signal });
    window.addEventListener('pointercancel', (e) => this._onPointerEnd(e), { capture: true, signal });

    this.el.btnReload.addEventListener(
      'click',
      () => {
        this.reload();
      },
      { signal },
    );
    this.el.btnSettings.addEventListener(
      'click',
      () => {
        this._openSettings();
      },
      { signal },
    );
    this.el.btnPause.addEventListener(
      'click',
      () => {
        this._togglePause(this.el.btnPause);
      },
      { signal },
    );
    this.el.btnEnd.addEventListener(
      'click',
      () => {
        this._confirmEnd(this.el.btnEnd);
      },
      { signal },
    );
    this.el.weaponSelect.addEventListener(
      'click',
      (e) => {
        const tab = e.target.closest('.weapon-tab[data-weapon]');
        if (!tab) return;
        this._selectWeapon(tab.dataset.weapon);
      },
      { signal },
    );
    this.el.pausedActions.addEventListener(
      'click',
      (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn || btn.disabled) return;
        const act = btn.dataset.act;
        if (act === 'resume') this._togglePause(btn);
        else if (act === 'end') this._confirmEnd(btn);
        else if (act === 'leave') this._confirmLeave(btn);
      },
      { signal },
    );
    this.el.resultsShell.addEventListener(
      'click',
      (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn || btn.disabled) return;
        const act = btn.dataset.act;
        if (act === 'lobby') this._confirmLobbyReturn(btn);
        else if (act === 'leave') this._confirmLeave(btn);
      },
      { signal },
    );

    this._bindStage(signal);

    window.addEventListener('keydown', this._onKeyDown, { signal });
    window.addEventListener('keyup', this._onKeyUp, { signal });
    window.addEventListener('blur', this._onWindowBlur, { signal });
    document.addEventListener('visibilitychange', this._onVisibility, { signal });
  }

  _bindStage(signal) {
    const stage = this.el.stage;
    let drag = null;

    stage.addEventListener(
      'pointerdown',
      (e) => {
        if (!this.sim || this.feed !== 'sim') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest('button, .weapon-dock, .hud-top, .hud-bottom, .paused-overlay, .eliminated-overlay, .results-overlay, .host-controls')) return;
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false, t: performance.now() };
      },
      { signal },
    );

    stage.addEventListener(
      'pointermove',
      (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.lastX;
        const dy = e.clientY - drag.lastY;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        if (!drag.moved) {
          if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) <= 6) return;
          drag.moved = true;
          try {
            stage.setPointerCapture(e.pointerId);
          } catch (_) {
            /* ignore */
          }
        }
        if (this.sim && this.state?.phase !== 'results') this.sim.panBy(dx, dy);
      },
      { signal },
    );

    const endDrag = (e, cancelled) => {
      if (!drag || e.pointerId !== drag.id) return;
      const info = drag;
      drag = null;
      try {
        if (info.moved && stage.hasPointerCapture?.(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* ignore */
      }
      if (cancelled || info.moved) return;
      if (performance.now() - info.t > 650) return;
      this._tapStage(e.clientX, e.clientY);
    };

    stage.addEventListener('pointerup', (e) => endDrag(e, false), { signal });
    stage.addEventListener('pointercancel', (e) => endDrag(e, true), { signal });
    stage.addEventListener(
      'contextmenu',
      (e) => {
        if (this.sim) e.preventDefault();
      },
      { signal },
    );
  }

  _isTypingTarget(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return target.isContentEditable;
  }

  _onKeyDown(e) {
    if (this.destroyed || !this.active) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (hasOpenModal() || this._isTypingTarget(e.target)) return;
    const state = this.state;
    if (!state) return;
    const key = e.key;

    if (key === ' ' || key === 'Spacebar' || e.code === 'Space') {
      if (e.repeat) return;
      e.preventDefault();
      this._pressFire('keyboard');
      return;
    }
    if (key === 'r' || key === 'R') {
      if (e.repeat) return;
      e.preventDefault();
      this.reload();
      return;
    }
    if (key === 'n' || key === 'N') {
      if (e.repeat) return;
      e.preventDefault();
      this._cycleAtReticle();
      return;
    }
    if (key === 'p' || key === 'P') {
      if (e.repeat) return;
      const me = this._me();
      if (me && me.isHost && (state.phase === 'playing' || state.phase === 'paused')) {
        e.preventDefault();
        this._togglePause(null);
      }
      return;
    }
    if (key >= '1' && key <= '9') {
      if (state.phase !== 'playing') return;
      const order = this._weaponOrder();
      const idx = Number(key) - 1;
      if (idx >= 0 && idx < order.length) {
        e.preventDefault();
        this._selectWeapon(order[idx]);
      }
    }
  }

  _onKeyUp(e) {
    if (this.destroyed) return;
    if (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space') {
      if (this.fireSource === 'keyboard') {
        e.preventDefault();
        this._releaseFire();
      }
    }
  }

  _onWindowBlur() {
    if (this.fireSource === 'keyboard' || this.fireSource === 'pointer' || this.firePointerId != null) {
      this._releaseFire();
    }
  }

  _onVisibility() {
    if (document.hidden && this.firing) this._releaseFire();
  }

  /* ── Identity cycling (tap a nameplate to reassign a body) ─ */

  _tapStage(x, y) {
    if (this.destroyed || !this.active) return;
    const state = this.state;
    if (!state || state.phase !== 'playing') return;
    const trackId = this.renderer.hitNameplate(x, y);
    if (trackId) this._cycleNameplate(trackId);
  }

  _cycleAtReticle() {
    if (this.destroyed || !this.active) return;
    const state = this.state;
    if (!state || state.phase !== 'playing') return;
    const retRect = this.el.reticle.getBoundingClientRect();
    let trackId = null;
    if (retRect.width) trackId = this.renderer.hitNameplate(retRect.left + retRect.width / 2, retRect.top + retRect.height / 2);
    if (!trackId) trackId = this.aimResolved?.entry?.trackId || null;
    if (!trackId) {
      toast('Point the reticle at a tracked body first, or tap its nameplate.', { type: 'info', title: 'NO BODY SELECTED' });
      return;
    }
    this._cycleNameplate(trackId);
  }

  _cycleNameplate(trackId) {
    if (this.destroyed || !this.active || !trackId) return;
    const state = this.state;
    const me = this._me();
    if (!state || !me || state.phase !== 'playing') return;
    const res = this.iff.cycle(trackId, state, me);
    if (!res) return;
    this.audio.ui();
    this.audio.haptic?.(8);
    if (res.boundTo === UNREGISTERED || !res.player) {
      toast('Body unlinked — it is now unregistered and cannot be targeted.', {
        type: 'info',
        title: 'IDENTITY LINK',
        duration: 3200,
      });
    } else {
      const rel = res.relation === 'ally' ? 'ALLY' : res.relation === 'dead' ? 'ELIMINATED' : 'HOSTILE';
      const swapped = res.swappedTrack ? ' Identities swapped.' : '';
      toast(`Body linked to ${res.player.name} (${rel}).${swapped}`, {
        type: res.relation === 'enemy' ? 'success' : 'info',
        title: 'IDENTITY LINK',
        duration: 3200,
      });
    }
  }

  /* ── Host / match actions ──────────────────────────────── */

  _togglePause(button) {
    if (this.destroyed || this._acting) return;
    const state = this.state;
    const me = this._me();
    if (!state || !me || !me.isHost) return;
    if (state.phase !== 'playing' && state.phase !== 'paused') return;
    const pausing = state.phase === 'playing';
    this._releaseFire();
    this._act(button, pausing ? 'match:pause' : 'match:resume', {}, pausing ? 'Match paused.' : 'Match resumed.');
  }

  async _confirmEnd(button) {
    if (this.destroyed || this._acting) return;
    const state = this.state;
    const me = this._me();
    if (!state || !me || !me.isHost) return;
    if (state.phase !== 'playing' && state.phase !== 'paused') return;
    this._releaseFire();
    const ok = await confirmDialog({
      eyebrow: 'END MATCH',
      title: 'END THIS <em>ROUND?</em>',
      bodyHtml:
        '<p>The round will stop immediately and final results will be shown to every operator in the room. This cannot be undone.</p>',
      confirmLabel: 'END MATCH',
      cancelLabel: 'KEEP PLAYING',
      danger: true,
    });
    if (!ok || this.destroyed || this._acting) return;
    await this._act(button && button.isConnected ? button : null, 'match:end', {}, 'Match ended.');
  }

  async _confirmLeave(button) {
    if (this.destroyed || this._acting) return;
    this._releaseFire();
    const isHost = !!this._me()?.isHost;
    const body = isHost
      ? '<p>You are the host. Leaving hands host duties to the longest-serving operator in the room and removes you from this operation.</p>'
      : '<p>You will be removed from this operation. You can rejoin later with a fresh invite if the room is still open.</p>';
    const ok = await confirmDialog({
      eyebrow: 'LEAVE OPERATION',
      title: 'LEAVE THIS <em>MATCH?</em>',
      bodyHtml: body,
      confirmLabel: 'LEAVE MATCH',
      cancelLabel: 'STAY',
      danger: true,
    });
    if (!ok || this.destroyed) return;
    this.app.leaveRoom();
  }

  _confirmLobbyReturn(button) {
    if (this.destroyed || this._acting) return;
    this._act(button, 'match:returnToLobby', {}, 'Returned to staging area.');
  }

  async _act(button, event, payload, okMessage) {
    if (this.destroyed || this._acting) return;
    this._acting = true;
    setButtonLoading(button, true);
    try {
      const res = await this.net.request(event, payload, 8000);
      // The server broadcasts state:sync before the ack, so returning to the
      // lobby may already have torn this session down. The action still
      // succeeded, so report it before bailing out.
      if (okMessage) toast(okMessage, { type: 'success', duration: 2400 });
      if (this.destroyed) return;
      if (event === 'match:end' && res && res.results && this.state && this.state.phase !== 'results') {
        this._showResults(res.results, { sound: true });
      } else if (event === 'match:returnToLobby' && res && res.state && this.active && !this.destroyed) {
        this.app.handleState(res.state);
      }
    } catch (err) {
      if (this.destroyed) return;
      const code = err && err.code;
      if (code === 'DISCONNECTED' || code === 'TIMEOUT') return;
      toast((err && err.message) || 'Action failed. Try again.', { type: 'error' });
    } finally {
      this._acting = false;
      if (button && button.isConnected) setButtonLoading(button, false);
    }
  }

  /* ── Settings modal ────────────────────────────────────── */

  _openSettings() {
    if (this.destroyed || this._settingsModal) return;
    this._releaseFire();
    const s = this.app.settings || {};
    const vol = Math.round(clamp(Number(s.volume) || 0, 0, 1) * 100);
    const checkRow = (key, title, desc) =>
      `<label class="setting-row"><span class="setting-copy"><strong>${title}</strong><small>${desc}</small></span><input class="setting-check" type="checkbox" data-setting="${key}" ${s[key] ? 'checked' : ''}></label>`;
    const bodyHtml = `<div class="settings-form">
      <div class="settings-group">
        <p class="settings-heading">AUDIO &amp; FEEDBACK</p>
        ${checkRow('sound', 'Sound effects', 'Synthesised shots, hit markers and alerts.')}
        <label class="setting-row"><span class="setting-copy"><strong>Volume</strong><small>Master level for all combat audio.</small></span><input type="range" min="0" max="100" step="1" value="${vol}" data-setting="volume" aria-label="Master volume"></label>
        ${checkRow('haptics', 'Haptics', 'Vibration feedback on hits and eliminations (supported phones).')}
      </div>
      <div class="settings-group">
        <p class="settings-heading">TARGETING OVERLAYS</p>
        ${checkRow('showZones', 'Hit zones', 'Draw head, torso and leg hitboxes on every tracked body.')}
        ${checkRow('showSkeleton', 'Pose wireframe', 'Draw the tracked pose skeleton (camera feed only).')}
      </div>
      <div class="settings-group">
        <p class="settings-heading">CONTROLS</p>
        <ul class="settings-tips">
          <li><kbd>SPACE</kbd> hold to fire · <kbd>R</kbd> reload · <kbd>1</kbd>–<kbd>3</kbd> switch weapon</li>
          <li><kbd>N</kbd> or tap a nameplate reassigns a body's identity (only registered operators can be hit)</li>
          <li><kbd>P</kbd> host pause / resume · drag the feed in test mode to pan</li>
        </ul>
        <div class="settings-actions">
          ${this.feed === 'camera' ? `<button type="button" class="btn btn-secondary" data-act="flip">${icon('camera')} FLIP CAMERA</button>` : ''}
          <button type="button" class="btn btn-ghost-danger" data-act="leave">${icon('logout')} LEAVE OPERATION</button>
        </div>
      </div>
      <p class="settings-privacy">${icon('shield')}<span>Frames are analysed on this device and never recorded, uploaded or stored. Only registered, consenting operators are valid targets.</span></p>
    </div>`;

    const applySetting = (input) => {
      const key = input.dataset.setting;
      if (!key) return;
      if (key === 'volume') {
        const value = clamp(Number(input.value) / 100, 0, 1);
        this.app.updateSettings({ volume: value });
      } else {
        this.app.updateSettings({ [key]: !!input.checked });
      }
    };

    const modal = openModal({
      eyebrow: 'FIELD SETTINGS',
      title: 'OPERATOR <em>SETTINGS</em>',
      bodyHtml,
      footerHtml: `<button type="button" class="btn btn-primary" data-act="done" data-autofocus>${icon('check')} DONE</button>`,
      dismissible: true,
      className: 'modal-settings',
      onMount: (handle) => {
        handle.el.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-act]');
          if (!btn || btn.disabled) return;
          const act = btn.dataset.act;
          if (act === 'done') handle.close('done');
          else if (act === 'leave') {
            handle.close('leave');
            this._confirmLeave(null);
          } else if (act === 'flip') {
            this._flipCamera(btn);
          }
        });
        handle.body.addEventListener('change', (e) => {
          const input = e.target.closest('input[data-setting]');
          if (!input) return;
          if (input.type === 'range') return;
          applySetting(input);
          this.audio.ui();
        });
        handle.body.addEventListener('input', (e) => {
          const input = e.target.closest('input[type="range"][data-setting="volume"]');
          if (input) applySetting(input);
        });
      },
      onClose: () => {
        if (this._settingsModal === modal) this._settingsModal = null;
      },
    });
    this._settingsModal = modal;
  }

  async _flipCamera(button) {
    const tracker = this.tracker;
    if (!tracker || tracker.destroyed || this.destroyed) return;
    if (button) {
      button.disabled = true;
      button.classList.add('is-loading');
    }
    try {
      await tracker.switchCamera();
      if (this.destroyed) return;
      this.rawTargets = [];
      this.iff.reset();
      this.audio.ui();
      const front = tracker.facingMode === 'user';
      toast(front ? 'Switched to the front camera.' : 'Switched to the back camera.', { type: 'success', duration: 2200 });
    } catch (err) {
      if (!this.destroyed) {
        toast((err && err.message) || 'Could not switch cameras on this device.', { type: 'error', title: 'CAMERA SWITCH FAILED' });
      }
    } finally {
      if (button && button.isConnected) {
        button.disabled = false;
        button.classList.remove('is-loading');
      }
    }
  }

  /* ── Combat broadcasts ─────────────────────────────────── */

  _zoneCenter(targetId, zone) {
    if (targetId) {
      const entry = this.entries.find((e) => e && e.boundTo === targetId);
      const rect = entry && zone ? entry.zones?.[zone] : null;
      if (rect) return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
      if (entry && entry.anchor) return { x: entry.anchor.x, y: entry.anchor.y };
    }
    return { x: this.aim.x, y: this.aim.y };
  }

  _onShot(ev) {
    if (!ev || typeof ev.seq !== 'number') return;
    if (ev.seq <= this._lastShotSeq) return;
    this._lastShotSeq = ev.seq;
    if (!this.active || this.destroyed || !this.state) return;

    const state = this.state;
    const meId = this.app.you?.id;
    const shooter = state.players.find((p) => p.id === ev.shooterId) || null;
    const target = state.players.find((p) => p.id === ev.targetId) || null;
    const isLocal = ev.shooterId === meId;
    const isVictim = ev.targetId === meId;

    // Mirror authoritative server results onto the local roster copy.
    if (shooter) {
      if (typeof ev.shooterHp === 'number') shooter.hp = ev.shooterHp;
      if (typeof ev.shooterAlive === 'boolean') shooter.alive = ev.shooterAlive;
      if (typeof ev.ammo === 'number') shooter.ammo = ev.ammo;
      shooter.stats = shooter.stats || {};
      if (typeof ev.shots === 'number') shooter.stats.shots = ev.shots;
      if (typeof ev.hits === 'number') shooter.stats.hits = ev.hits;
      if (typeof ev.kills === 'number') shooter.stats.kills = ev.kills;
      if (ev.hit && !ev.blocked) {
        const dmg = Math.max(0, Number(ev.damage) || 0);
        shooter.stats.damage = (Number(shooter.stats.damage) || 0) + dmg;
        shooter.stats.score = (Number(shooter.stats.score) || 0) + dmg + (ev.zone === 'head' ? 10 : 0);
        if (ev.zone === 'head') shooter.stats.headshots = (Number(shooter.stats.headshots) || 0) + 1;
      }
      if (ev.killed) shooter.stats.score = (Number(shooter.stats.score) || 0) + 100;
    }
    if (target) {
      if (typeof ev.targetHp === 'number') target.hp = ev.targetHp;
      if (typeof ev.targetAlive === 'boolean') target.alive = ev.targetAlive;
      target.stats = target.stats || {};
      if (ev.killed) {
        target.stats.deaths = (Number(target.stats.deaths) || 0) + 1;
        target.eliminatedBy = ev.shooterId;
      }
    }

    const renderer = this.renderer;
    const shotColor = isLocal ? RENDER_COLORS.amber : RENDER_COLORS.orange;
    const muzzle = { x: 0.5, y: 0.94 };
    const pos = this._zoneCenter(ev.targetId, ev.zone);
    const dmg = Math.max(0, Number(ev.damage) || 0);
    const targetName = String(ev.targetName || target?.name || 'TARGET');
    const shooterName = String(ev.shooterName || shooter?.name || 'UNKNOWN');
    const zoneTxt = zoneShot(ev.zone);

    if (ev.reason !== 'NO_TARGET') {
      renderer.addFx({
        type: 'muzzle',
        from: muzzle,
        color: '#ffb27a',
        ttl: 140,
        scale: ev.weaponId === 'dmr' ? 1.5 : ev.weaponId === 'smg' ? 0.85 : 1.1,
      });
    }

    if (ev.hit && !ev.blocked) {
      renderer.addFx({ type: 'tracer', from: muzzle, pos, color: shotColor, ttl: 130 });
      renderer.addFx({ type: 'impact', pos, color: ev.killed ? '#ff4d5e' : '#ffb27a', ttl: 340, scale: ev.zone === 'head' ? 1.25 : 1 });
      if (ev.killed) {
        renderer.addFx({ type: 'ring', pos, color: '#ff4d5e', ttl: 620, radius: 130 });
        renderer.addFx({ type: 'flash', pos, color: '#ff4d5e', ttl: 460, radius: 170 });
        renderer.addFx({ type: 'shards', pos, color: '#ff6b7a', ttl: 720, radius: 110, count: 16 });
        renderer.addFx({ type: 'popup', pos, color: '#ff5a4d', ttl: 1150, text: `ELIMINATED +${dmg}`, sub: zoneTxt, big: true });
      } else {
        renderer.addFx({
          type: 'popup',
          pos,
          color: ev.zone === 'head' ? '#ffd39c' : '#ffb27a',
          ttl: 900,
          text: `-${dmg}`,
          sub: `${zoneTxt} · ${targetName.toUpperCase()}`,
          big: ev.zone === 'head',
        });
      }
    } else if (ev.blocked) {
      renderer.addFx({ type: 'tracer', from: muzzle, pos, color: '#9aa6b0', ttl: 120 });
      renderer.addFx({
        type: 'popup',
        pos,
        color: '#b8c2ca',
        ttl: 900,
        text: ev.reason === 'FRIENDLY_FIRE' ? 'HOLD FIRE' : 'NO EFFECT',
        sub: ev.reason === 'FRIENDLY_FIRE' ? 'FRIENDLY FIRE DISABLED' : `${targetName.toUpperCase()} · NO DAMAGE`,
        scale: 0.8,
      });
    } else if (ev.reason === 'INVALID_AIM' || ev.reason === 'UNREGISTERED') {
      renderer.addFx({ type: 'tracer', from: muzzle, pos, color: '#8f9ba5', ttl: 110 });
      renderer.addFx({
        type: 'popup',
        pos,
        color: '#c9d2d9',
        ttl: 850,
        text: ev.reason === 'INVALID_AIM' ? 'HOLD STEADY' : 'NO EFFECT',
        sub: ev.reason === 'INVALID_AIM' ? 'LOW CONFIDENCE' : 'UNREGISTERED BODY — NOT A TARGET',
        scale: 0.78,
      });
    }

    /* Local shooter feedback */
    if (isLocal) {
      this.audio.shot(ev.weaponId, 1);
      if (ev.hit && !ev.blocked) {
        this.audio.hit(ev.zone === 'head');
        this._retrigger(this.el.reticle, 'is-kick', 150);
        if (ev.killed) {
          this.audio.kill();
          this.audio.haptic([18, 28, 40]);
          this._showBanner('TARGET DOWN', `${targetName} · ${zoneTxt} · +100`);
        } else {
          this.audio.haptic(14);
          if (ev.zone === 'head') this._showBanner('HEADSHOT', `${targetName} · -${dmg} HP · ${Math.max(0, Number(ev.targetHp) || 0)} LEFT`);
        }
      } else if (ev.reason === 'FRIENDLY_FIRE') {
        this.audio.blocked();
        this._showBanner('HOLD FIRE', 'FRIENDLY FIRE IS DISABLED — ROUND SPENT');
      } else if (ev.reason === 'INVALID_AIM') {
        this.audio.blocked();
        this._showBanner('HOLD STEADY', 'LOW CONFIDENCE — LOCK ONTO THE TARGET');
      } else if (ev.reason === 'UNREGISTERED') {
        this.audio.blocked();
        this._showBanner('NO EFFECT', 'UNREGISTERED BODY — NOT A TARGET');
      } else if (ev.reason === 'SELF_TARGET') {
        this.audio.blocked();
        this._showBanner('NO EFFECT', 'YOU CANNOT TARGET YOURSELF');
      } else if (ev.reason === 'TARGET_ELIMINATED') {
        this.audio.blocked();
        this._showBanner('NO EFFECT', 'TARGET ALREADY ELIMINATED');
      } else if (ev.reason === 'NO_TARGET') {
        this.audio.miss();
      }
      if (typeof ev.ammo === 'number' && ev.ammo <= 0 && this.firing) {
        this.reload();
      }
    }

    /* Victim feedback */
    if (isVictim && target && !isLocal) {
      if (ev.killed) {
        this._showEliminated({
          byId: ev.shooterId,
          byName: shooterName,
          weaponId: ev.weaponId,
          zone: ev.zone,
        });
      } else if (ev.hit && !ev.blocked) {
        this.audio.hurt();
        this.audio.haptic(30);
        this._retrigger(this.el.damageVignette, 'is-hit', 560);
        renderer.addFx({ type: 'flash', pos: { x: 0.5, y: 0.5 }, color: '#ff2d3f', ttl: 420, radius: 300 });
        this._showBanner(`-${dmg} HP`, `HIT BY ${shooterName} · ${zoneTxt} · ${Math.max(0, Number(ev.targetHp) || 0)} HP LEFT`);
      }
    }

    if (ev.killed) this._addFeed(ev);
  }

  _addFeed(ev) {
    const feed = this.el.killFeed;
    if (!feed) return;
    const isFfa = this.state?.settings.mode === 'ffa';
    const teamCls = (team) => (isFfa ? 'solo' : team === 'blue' ? 'blue' : 'red');
    const def = this._weaponDef(ev.weaponId);
    const item = document.createElement('div');
    item.className = 'feed-item';
    const zoneCls = ev.zone === 'head' ? ' is-head' : '';
    item.innerHTML =
      `<span class="feed-name team-${teamCls(ev.shooterTeam)}">${escapeHtml(String(ev.shooterName || 'OPERATOR').toUpperCase())}</span>` +
      `<span class="feed-weapon">${escapeHtml(String(def.short || def.name || ev.weaponId || 'WEAPON').toUpperCase())}</span>` +
      `<span class="feed-zone${zoneCls}">${escapeHtml(zoneShot(ev.zone))}</span>` +
      `<span class="feed-name team-${teamCls(ev.targetTeam)}">${escapeHtml(String(ev.targetName || 'TARGET').toUpperCase())}</span>`;
    feed.appendChild(item);
    while (feed.children.length > 5) feed.removeChild(feed.firstChild);

    const outTimer = setTimeout(() => {
      item.classList.add('is-out');
      const killTimer = setTimeout(() => {
        item.remove();
        this.feedTimers = this.feedTimers.filter((t) => t !== killTimer);
      }, 480);
      this.feedTimers.push(killTimer);
      this.feedTimers = this.feedTimers.filter((t) => t !== outTimer);
    }, 5500);
    this.feedTimers.push(outTimer);
  }

  _showBanner(strong, span) {
    const banner = this.el.confirmBanner;
    if (!banner) return;
    banner.innerHTML = `<strong>${escapeHtml(String(strong || ''))}</strong>${span ? `<span>${escapeHtml(String(span))}</span>` : ''}`;
    banner.classList.remove('is-show');
    void banner.offsetWidth;
    banner.classList.add('is-show');
  }

  _showEliminated(info = {}) {
    if (this.elimShown || this.destroyed) return;
    this.elimShown = true;
    this.elimInfo = info || {};
    const me = this._me();
    if (me) me.alive = false;
    this._releaseFire();
    this.reloadPending = false;
    this.reloadUntilLocal = null;
    this.reloadTotalMs = 0;
    this._setText(this.el.hudTimer, fmtTime(this._currentRemaining()));
    if (this.el.elimBy) this.el.elimBy.innerHTML = this._elimByHtml(this.elimInfo);
    const stats = me?.stats || {};
    const kills = Number(stats.kills) || 0;
    const damage = Number(stats.damage) || 0;
    this._setText(this.el.downRoundStats, `${kills} KILL${kills === 1 ? '' : 'S'} · ${damage} DAMAGE`);
    this.el.screen.classList.add('is-eliminated');
    this.el.elimOverlay.hidden = false;
    const flash = this.el.elimFlash;
    if (flash) {
      flash.style.animation = 'none';
      void flash.offsetWidth;
      flash.style.animation = '';
    }
    this.audio.eliminated();
    this.audio.haptic([60, 40, 90]);
    this._retrigger(this.el.damageVignette, 'is-hit', 650);
  }

  _currentRemaining() {
    const state = this.state;
    if (!state) return 0;
    if (state.phase === 'paused') return Math.max(0, this.pausedRemaining);
    if (state.phase === 'playing' && this.anchor) {
      return Math.max(0, this.anchor.remainingMs - (performance.now() - this.anchor.atPerf));
    }
    return 0;
  }

  _elimByHtml(info) {
    if (!info) return 'You were eliminated.';
    const name = info.byName ? String(info.byName).toUpperCase() : null;
    if (!name) return 'You were eliminated.';
    let weapon = null;
    if (info.weaponId) {
      const def = this._weaponDef(info.weaponId);
      weapon = String(def.short || def.name || info.weaponId).toUpperCase();
    }
    const zoneTxt = info.zone ? zoneShot(info.zone) : '';
    const tail = [weapon, zoneTxt].filter(Boolean).join(' ');
    return `Eliminated by <strong>${escapeHtml(name)}</strong>${tail ? ` · ${escapeHtml(tail)}` : ''}`;
  }

  _showEliminatedFromState() {
    if (this.elimShown || this.destroyed) return;
    const me = this._me();
    const state = this.state;
    if (!me || !state || state.phase === 'results') return;
    let byName = null;
    let weaponId = null;
    let zone = null;
    if (me.eliminatedBy) {
      if (typeof me.eliminatedBy === 'string') {
        const killer = state.players.find((p) => p.id === me.eliminatedBy);
        byName = killer ? killer.name : null;
      } else if (typeof me.eliminatedBy === 'object') {
        const killer = state.players.find((p) => p.id === me.eliminatedBy.byId || p.id === me.eliminatedBy.id);
        byName = killer?.name || me.eliminatedBy.byName || me.eliminatedBy.name || null;
        weaponId = me.eliminatedBy.weaponId || null;
        zone = me.eliminatedBy.zone || null;
      }
    }
    this._showEliminated({ byId: me.eliminatedBy?.byId || (typeof me.eliminatedBy === 'string' ? me.eliminatedBy : null), byName, weaponId, zone });
  }

  /* ── Connection + teardown ─────────────────────────────── */

  setConnection(online) {
    if (!this.el || !this.el.gameDisconnect) return;
    this.el.gameDisconnect.hidden = !!online;
    if (!online) {
      this._releaseFire();
      this.reloadPending = false;
      this.weaponPending = false;
      this.shotsInFlight = 0;
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = false;
    this._releaseFire();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.abort) {
      try {
        this.abort.abort();
      } catch (_) {
        /* ignore */
      }
      this.abort = null;
    }
    const unsubs = this.unsubs.splice(0);
    for (const unsub of unsubs) {
      try {
        if (typeof unsub === 'function') unsub();
      } catch (_) {
        /* ignore */
      }
    }
    for (const timer of this.feedTimers) clearTimeout(timer);
    this.feedTimers = [];
    for (const timer of this.domTimers) clearTimeout(timer);
    this.domTimers = [];

    if (this._settingsModal) {
      const modal = this._settingsModal;
      this._settingsModal = null;
      try {
        modal.close('teardown');
      } catch (_) {
        /* ignore */
      }
    }

    if (this.tracker) {
      const tracker = this.tracker;
      this.tracker = null;
      tracker.destroyed = true;
      try {
        tracker.stop();
      } catch (_) {
        /* ignore */
      }
    }
    if (this.sim) {
      const sim = this.sim;
      this.sim = null;
      try {
        sim.stop();
      } catch (_) {
        /* ignore */
      }
    }
    try {
      this.renderer.stop();
    } catch (_) {
      /* ignore */
    }

    const el = this.el;
    el.resultsOverlay.hidden = true;
    el.resultsShell.innerHTML = '';
    el.elimOverlay.hidden = true;
    el.elimBy.innerHTML = '';
    el.downRoundStats.textContent = '';
    el.pausedOverlay.hidden = true;
    el.pausedActions.innerHTML = '';
    el.killFeed.innerHTML = '';
    el.confirmBanner.classList.remove('is-show');
    el.confirmBanner.innerHTML = '';
    el.hudScoreboard.innerHTML = '';
    el.screen.classList.remove('is-eliminated');
    el.hostControls.hidden = true;
    el.gameDisconnect.hidden = true;
    el.simBadge.hidden = true;
    el.simCanvas.hidden = true;
    el.video.classList.remove('is-hidden');
    el.fireWrap.classList.remove('has-target', 'has-ally');
    el.btnFire.disabled = false;
    el.btnFire.classList.remove('is-denied', 'is-firing');
    el.weaponDock.classList.remove('is-kick', 'is-reloading');
    el.reticle.classList.remove('is-kick');
    el.reticle.dataset.state = 'idle';
    el.reticleLabel.dataset.state = 'idle';
    el.reticleLabel.textContent = 'SCANNING FOR TARGETS';
    el.damageVignette.classList.remove('is-hit');
    el.lowHealthVignette.classList.remove('is-active');
    el.timerBlock.classList.remove('is-low');
    el.ownStatus.classList.remove('is-warn', 'is-crit');
    el.ownHpFill.classList.remove('is-warn', 'is-crit');
    el.ownStatusTag.classList.remove('is-down');
    el.visionChip.dataset.state = 'loading';
    this._setText(el.visionFps, '');
    this._setText(el.hudTimer, '00:00');
    this._setText(el.hudAlive, '0');

    this.rawTargets = [];
    this.entries = [];
    this.aimResolved = null;
    this.iff.reset();
    this._lastShotSeq = 0;
    this.shotsInFlight = 0;
    this.firing = false;
    this.fireSource = null;
    this.firePointerId = null;
    this.reloadPending = false;
    this.weaponPending = false;
    this._acting = false;
    this.state = null;
    this.phase = 'lobby';
    this.elimShown = false;
    this.elimInfo = null;
    this.pausedShown = false;
    this.resultsShown = null;
    this.resultsKey = '';
    this.resultsHostSig = '';
    this.pausedActionsSig = '';
    this.scoreSig = '';
    this.hostUiSig = '';
    this.weaponTabsSig = '';
    this.activeWeaponId = '';
    this.weaponTabEls = [];
    this.ownBadgeKey = '';
    this.ownHpCls = '';
    this.ownAlive = null;
    this.lowVignette = false;
    this.timerLow = false;
    this.anchor = null;
    this.pausedRemaining = 0;
    this.reloadUntilLocal = null;
    this.reloadTotalMs = 0;
    this.lastFps = 0;
    this.vision = 'loading';
  }
}
