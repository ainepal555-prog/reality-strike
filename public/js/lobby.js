/* ═══════════════════════════════════════════════════════════
   Staging area (lobby) view.
   Pure DOM binding for the static lobby markup in index.html.
   All mutations are server-authoritative — this view only
   renders room state and requests changes.
   ═══════════════════════════════════════════════════════════ */

import {
  $,
  icon,
  escapeHtml,
  toast,
  confirmDialog,
  setButtonLoading,
  initialOf,
  fmtTime,
} from './ui.js';

const DURATION_LABELS = {
  90000: 'BLITZ',
  120000: 'RAPID',
  180000: 'STANDARD',
  300000: 'EXTENDED',
};

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {
    /* fall through to legacy copy */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

function isInsecureInvite(url) {
  if (typeof url !== 'string' || !url.startsWith('http://')) return false;
  try {
    const host = new URL(url).hostname;
    return !['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  } catch (_) {
    return true;
  }
}

export class LobbyView {
  constructor(app) {
    this.app = app;
    this.busy = false;
    this.durationSig = '';
    this.lastRosterHtml = '';
    this.lastOnline = null;
    this.el = {
      phase: $('#lobby-phase-label'),
      connection: $('#lobby-connection'),
      code: $('#lobby-code'),
      qr: $('#lobby-qr'),
      inviteUrl: $('#lobby-invite-url'),
      httpsTip: $('#https-tip'),
      roster: $('#lobby-roster'),
      rosterCount: $('#roster-count'),
      progress: $('#roster-progress-fill'),
      legend: $('#roster-legend'),
      legendRed: $('#legend-red-count'),
      legendBlue: $('#legend-blue-count'),
      rosterHint: $('#roster-hint'),
      modePicker: $('#lobby-mode-picker'),
      modeBtns: Array.from(document.querySelectorAll('#lobby-mode-picker .mode-btn')),
      capMinus: $('#cap-minus'),
      capPlus: $('#cap-plus'),
      capValue: $('#cap-value'),
      capHelp: $('#cap-help'),
      duration: $('#lobby-duration'),
      friendlyRow: $('#friendly-row'),
      friendlyToggle: $('#friendly-toggle'),
      teamBox: $('#lobby-team-box'),
      teamBtns: Array.from(document.querySelectorAll('#lobby-team-box .team-btn')),
      teamCountRed: $('#team-count-red'),
      teamCountBlue: $('#team-count-blue'),
      ffaNote: $('#ffa-note'),
      btnReady: $('#btn-ready'),
      btnReadyLabel: $('#btn-ready-label'),
      btnStart: $('#btn-start'),
      btnStartLabel: $('#btn-start-label'),
      btnStartHint: $('#btn-start-hint'),
      hostNote: $('#lobby-host-note'),
      hostPill: $('#host-pill'),
      btnCopyCode: $('#btn-copy-code'),
      btnCopyInvite: $('#btn-copy-invite'),
      btnShareInvite: $('#btn-share-invite'),
      btnLeave: $('#btn-leave-lobby'),
    };
    this._bind();
  }

  /* ── Helpers ───────────────────────────────────────────── */

  _me() {
    const state = this.app.state;
    const you = this.app.you;
    if (!state || !you) return null;
    return state.players.find((p) => p.id === you.id) || null;
  }

  _invite() {
    return this.app.invite || { inviteUrl: null, qrDataUrl: null };
  }

  async _send(event, payload, button = null) {
    if (this.busy) return null;
    this.busy = true;
    if (button) setButtonLoading(button, true);
    try {
      return await this.app.net.request(event, payload);
    } catch (err) {
      const type = err.code === 'DISCONNECTED' || err.code === 'TIMEOUT' ? 'warning' : 'error';
      toast(err.message || 'Action failed. Please try again.', { type });
      return null;
    } finally {
      this.busy = false;
      if (button) setButtonLoading(button, false);
      const state = this.app.state;
      if (button && state && state.phase === 'lobby' && this.app.screen === 'lobby') {
        this.render(state);
      }
    }
  }

  /* ── Event wiring (once) ───────────────────────────────── */

  _bind() {
    const el = this.el;

    el.modePicker.addEventListener('click', (event) => {
      const btn = event.target.closest('.mode-btn');
      const state = this.app.state;
      const me = this._me();
      if (!btn || !state || !me || !me.isHost || state.phase !== 'lobby') return;
      const mode = btn.dataset.mode;
      if (!mode || mode === state.settings.mode) return;
      this._send('room:updateSettings', { mode });
    });

    el.capMinus.addEventListener('click', () => this._nudgeCapacity(-1));
    el.capPlus.addEventListener('click', () => this._nudgeCapacity(1));

    el.duration.addEventListener('change', () => {
      const state = this.app.state;
      const me = this._me();
      if (!state || !me || !me.isHost) return;
      const durationMs = Number(el.duration.value);
      if (!Number.isFinite(durationMs) || durationMs === state.settings.durationMs) return;
      this._send('room:updateSettings', { durationMs });
    });

    el.friendlyToggle.addEventListener('click', () => {
      const state = this.app.state;
      const me = this._me();
      if (!state || !me || !me.isHost || state.settings.mode === 'ffa') return;
      const next = !state.settings.friendlyFire;
      // Optimistic visual response; render() reconciles with server state.
      el.friendlyToggle.setAttribute('aria-checked', String(next));
      el.friendlyToggle.querySelector('.switch-text').textContent = next ? 'ON' : 'OFF';
      this._send('room:updateSettings', { friendlyFire: next });
    });

    el.teamBox.addEventListener('click', (event) => {
      const btn = event.target.closest('.team-btn');
      const state = this.app.state;
      const me = this._me();
      if (!btn || !state || !me || state.phase !== 'lobby') return;
      if (state.settings.mode !== 'team') return;
      const team = btn.dataset.team;
      if (!team || me.team === team) return;
      this._send('room:setTeam', { team });
    });

    el.btnReady.addEventListener('click', () => {
      const state = this.app.state;
      const me = this._me();
      if (!state || !me || state.phase !== 'lobby') return;
      this._send('room:setReady', { ready: !me.ready }, el.btnReady);
    });

    el.btnStart.addEventListener('click', () => {
      const state = this.app.state;
      const me = this._me();
      if (!state || !me || !me.isHost || el.btnStart.disabled) return;
      this._send('match:start', {}, el.btnStart);
    });

    el.roster.addEventListener('click', async (event) => {
      const btn = event.target.closest('.roster-kick');
      if (!btn) return;
      const playerId = btn.dataset.playerId;
      const name = btn.dataset.playerName || 'This operator';
      if (!playerId) return;
      const confirmed = await confirmDialog({
        eyebrow: 'REMOVE OPERATOR',
        title: 'REMOVE FROM <em>ROOM?</em>',
        bodyHtml: `<p><strong>${escapeHtml(name)}</strong> will be removed from this staging area immediately. They can only return with the room code while the room is still in the lobby.</p>`,
        confirmLabel: 'REMOVE OPERATOR',
        danger: true,
      });
      if (!confirmed) return;
      this._send('room:kick', { playerId });
    });

    el.btnCopyCode.addEventListener('click', async () => {
      const state = this.app.state;
      if (!state) return;
      const ok = await copyText(state.code);
      toast(ok ? `Room code ${state.code} copied to clipboard.` : 'Could not copy automatically — select the code and copy it manually.', {
        type: ok ? 'success' : 'warning',
        title: ok ? 'COPIED' : 'COPY FAILED',
      });
    });

    el.btnCopyInvite.addEventListener('click', async () => {
      const url = this._invite().inviteUrl;
      if (!url) return;
      const ok = await copyText(url);
      toast(ok ? 'Invite link copied. Send it to your squad.' : 'Could not copy automatically — select the link and copy it manually.', {
        type: ok ? 'success' : 'warning',
        title: ok ? 'COPIED' : 'COPY FAILED',
      });
    });

    el.btnShareInvite.addEventListener('click', async () => {
      const invite = this._invite();
      const state = this.app.state;
      const url = invite.inviteUrl || window.location.href;
      const shareData = {
        title: 'REALITY STRIKE — join my operation',
        text: `Join my REALITY STRIKE operation. Room code: ${state?.code || ''}`,
        url,
      };
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share(shareData);
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      const ok = await copyText(url);
      toast(ok ? 'Sharing is not available here — invite link copied instead.' : 'Could not share or copy the invite link.', {
        type: ok ? 'info' : 'warning',
      });
    });

    el.btnLeave.addEventListener('click', async () => {
      const state = this.app.state;
      const me = this._me();
      const isHost = !!me?.isHost;
      const others = state ? state.players.filter((p) => p.id !== me?.id).length : 0;
      const body = isHost && others > 0
        ? `<p>You are the host. If you leave, host controls pass to the longest-serving linked operator.</p><p>Everyone else will stay in the staging area with the same room code.</p>`
        : `<p>You will leave this staging area. Rejoin with room code <strong>${escapeHtml(state?.code || '')}</strong> as long as the room is still open.</p>`;
      const confirmed = await confirmDialog({
        eyebrow: 'LEAVE OPERATION',
        title: 'LEAVE THIS <em>ROOM?</em>',
        bodyHtml: body,
        confirmLabel: 'LEAVE ROOM',
        danger: true,
      });
      if (!confirmed) return;
      await this.app.leaveRoom();
    });
  }

  _nudgeCapacity(delta) {
    const state = this.app.state;
    const me = this._me();
    if (!state || !me || !me.isHost || this.busy) return;
    const min = state.limits?.minPlayers ?? 2;
    const max = state.limits?.maxPlayers ?? 15;
    const floor = Math.max(min, state.players.length);
    const current = state.settings.maxPlayers;
    const next = Math.min(max, Math.max(floor, current + delta));
    if (next === current) return;
    this._send('room:updateSettings', { maxPlayers: next });
  }

  /* ── Connection state ──────────────────────────────────── */

  setConnection(online) {
    const pill = this.el.connection;
    if (!pill || this.lastOnline === online) return;
    this.lastOnline = online;
    pill.classList.toggle('is-offline', !online);
    pill.innerHTML = `<span class="pulse-dot"></span> ${online ? 'CONNECTED' : 'LINK LOST · RECONNECTING'}`;
  }

  /* ── Render ────────────────────────────────────────────── */

  render(state) {
    if (!state) return;
    const me = this._me();
    if (!me) return;
    const el = this.el;
    const settings = state.settings;
    const isHost = !!me.isHost;
    const isFfa = settings.mode === 'ffa';
    const limits = state.limits || { minPlayers: 2, maxPlayers: 15, durationOptionsMs: [180000] };
    const minPlayers = limits.minPlayers ?? 2;
    const maxPlayers = limits.maxPlayers ?? 15;
    const cap = settings.maxPlayers;
    const count = state.players.length;
    const connected = state.players.filter((p) => p.connected);
    const connectedCount = connected.length;
    const host = state.players.find((p) => p.id === state.hostId) || null;
    const hostName = host ? host.name : 'The host';
    const invite = this._invite();

    // Header + invite block
    el.phase.textContent = state.phase === 'lobby' ? 'STAGING · LOBBY' : String(state.phase || '').toUpperCase();
    el.code.textContent = state.code;
    if (invite.qrDataUrl) {
      if (el.qr.getAttribute('src') !== invite.qrDataUrl) el.qr.src = invite.qrDataUrl;
      el.qr.hidden = false;
    } else {
      el.qr.hidden = true;
    }
    if (el.inviteUrl.value !== (invite.inviteUrl || '')) el.inviteUrl.value = invite.inviteUrl || '';
    el.httpsTip.hidden = !isInsecureInvite(invite.inviteUrl);
    el.btnCopyInvite.disabled = !invite.inviteUrl;
    el.btnShareInvite.disabled = !invite.inviteUrl;

    // Roster
    el.rosterCount.textContent = `${count} / ${cap}`;
    el.progress.style.width = `${Math.min(100, Math.round((count / Math.max(1, cap)) * 100))}%`;
    const redCount = state.players.filter((p) => p.team === 'red').length;
    const blueCount = state.players.filter((p) => p.team === 'blue').length;
    el.legend.classList.toggle('is-hidden', isFfa);
    el.legendRed.textContent = String(redCount);
    el.legendBlue.textContent = String(blueCount);

    const sorted = [...state.players].sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    const rosterHtml = sorted
      .map((p) => {
        const isMe = p.id === me.id;
        const teamKey = isFfa ? 'solo' : p.team === 'blue' ? 'blue' : 'red';
        const cls = [
          'roster-card',
          `team-${teamKey}`,
          isMe ? 'is-you' : '',
          !p.connected ? 'is-offline' : '',
          p.connected && p.ready ? 'is-ready' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const statusCls = !p.connected ? 'is-offline' : p.ready ? 'is-ready' : 'is-standby';
        const statusTxt = !p.connected ? 'LINK LOST' : p.ready ? 'READY' : 'STANDBY';
        const chip = isFfa ? 'F' : teamKey === 'red' ? 'R' : 'B';
        const joined = p.joinedAt
          ? new Date(p.joinedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '';
        const kickBtn = isHost && !isMe
          ? `<button type="button" class="roster-kick" data-player-id="${escapeHtml(p.id)}" data-player-name="${escapeHtml(p.name)}" title="Remove ${escapeHtml(p.name)}" aria-label="Remove ${escapeHtml(p.name)} from the room">${icon('x')}</button>`
          : '';
        return `<div class="${cls}">
          <span class="roster-avatar" style="--avatar:${escapeHtml(p.color || '#ff7a45')}">${escapeHtml(initialOf(p.name))}</span>
          <div class="roster-info">
            <div class="roster-name-row">
              <span class="roster-name">${escapeHtml(p.name)}</span>
              ${p.isHost ? `<span class="mini-badge mini-badge-host">${icon('crown')}HOST</span>` : ''}
              ${isMe ? `<span class="mini-badge mini-badge-you">YOU</span>` : ''}
            </div>
            <div class="roster-meta">
              <span class="roster-status ${statusCls}">${statusTxt}</span>
              ${joined ? `<span>LINKED ${escapeHtml(joined)}</span>` : ''}
            </div>
          </div>
          <span class="roster-team-chip team-${teamKey}" title="${isFfa ? 'Free-for-all' : `${teamKey === 'red' ? 'Red' : 'Blue'} team`}">${chip}</span>
          ${kickBtn}
        </div>`;
      })
      .join('');
    if (rosterHtml !== this.lastRosterHtml) {
      this.lastRosterHtml = rosterHtml;
      el.roster.innerHTML = rosterHtml;
    }
    if (!isHost) {
      el.roster.querySelectorAll('.roster-kick').forEach((b) => b.remove());
    }

    if (connectedCount < minPlayers) {
      const missing = minPlayers - connectedCount;
      el.rosterHint.textContent = `NEED ${missing} MORE OPERATOR${missing === 1 ? '' : 'S'} TO DEPLOY`;
    } else if (isHost) {
      const notReady = connected.filter((p) => !p.ready).length;
      el.rosterHint.textContent = notReady === 0
        ? 'ALL OPERATORS READY — LAUNCH WHEN YOUR SQUAD IS SET'
        : `${notReady} OPERATOR${notReady === 1 ? '' : 'S'} STANDBY · READY IS ADVISORY`;
    } else {
      el.rosterHint.textContent = `WAITING FOR ${hostName.toUpperCase()} TO LAUNCH`;
    }

    // Mode picker
    el.modeBtns.forEach((btn) => {
      const active = btn.dataset.mode === settings.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.disabled = !isHost;
    });

    // Capacity stepper
    el.capValue.textContent = String(cap);
    el.capMinus.disabled = !isHost || cap <= Math.max(minPlayers, count);
    el.capPlus.disabled = !isHost || cap >= maxPlayers;
    if (isHost) {
      el.capHelp.textContent = count >= cap
        ? `ROOM FULL AT ${cap} — RAISE CAPACITY TO INVITE MORE`
        : `YOU CONTROL CAPACITY · ${count} OF ${cap} SLOTS FILLED`;
    } else {
      el.capHelp.textContent = `${hostName} set capacity to ${cap} (allowed ${minPlayers}–${maxPlayers}).`;
    }

    // Timer select
    const options = Array.isArray(limits.durationOptionsMs) ? limits.durationOptionsMs : [settings.durationMs];
    const sig = options.join(',');
    if (sig !== this.durationSig) {
      this.durationSig = sig;
      el.duration.innerHTML = options
        .map((ms) => {
          const label = DURATION_LABELS[ms] ? ` · ${DURATION_LABELS[ms]}` : '';
          return `<option value="${ms}">${fmtTime(ms)}${label}</option>`;
        })
        .join('');
    }
    if (options.includes(settings.durationMs)) el.duration.value = String(settings.durationMs);
    el.duration.disabled = !isHost;

    // Friendly fire
    el.friendlyRow.hidden = isFfa;
    const ff = !!settings.friendlyFire;
    el.friendlyToggle.setAttribute('aria-checked', String(ff));
    el.friendlyToggle.classList.toggle('is-on', ff);
    el.friendlyToggle.querySelector('.switch-text').textContent = ff ? 'ON' : 'OFF';
    el.friendlyToggle.disabled = !isHost;

    // Team picker / FFA note
    el.teamBox.hidden = isFfa;
    el.ffaNote.hidden = !isFfa;
    el.teamCountRed.textContent = String(redCount);
    el.teamCountBlue.textContent = String(blueCount);
    el.teamBtns.forEach((btn) => {
      const team = btn.dataset.team;
      const active = !isFfa && me.team === team;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.disabled = isFfa;
    });

    // Ready + start
    el.btnReady.classList.toggle('is-ready', !!me.ready);
    el.btnReady.setAttribute('aria-pressed', String(!!me.ready));
    el.btnReadyLabel.textContent = me.ready ? 'CANCEL READY' : 'MARK READY';
    el.btnReady.disabled = this.busy && el.btnReady.classList.contains('is-loading');

    const canStart = isHost && connectedCount >= minPlayers;
    el.btnStart.disabled = !canStart;
    el.btnStartLabel.textContent = isHost ? 'START MATCH' : 'WAITING FOR HOST';
    let startHint;
    if (!isHost) startHint = `ONLY ${hostName.toUpperCase()} CAN LAUNCH`;
    else if (connectedCount < minPlayers) {
      const missing = minPlayers - connectedCount;
      startHint = `NEED ${missing} MORE OPERATOR${missing === 1 ? '' : 'S'}`;
    } else {
      startHint = `${connectedCount} OPERATOR${connectedCount === 1 ? '' : 'S'} LINKED · ${isFfa ? 'FREE-FOR-ALL' : 'TEAM BATTLE'}`;
    }
    el.btnStartHint.textContent = startHint;

    // Host badges + notes
    el.hostPill.textContent = isHost ? 'HOST CONTROLS' : 'READ-ONLY · HOST ONLY';
    el.hostPill.classList.toggle('tag-accent', isHost);
    el.hostNote.innerHTML = isHost
      ? `<strong>You are the host.</strong> Ready states are advisory — launch whenever at least ${minPlayers} operators are linked. Settings lock once the match begins.`
      : `<strong>${escapeHtml(hostName)}</strong> is hosting this operation. Pick your team, mark ready, and wait for the launch order. Only the host can change mission settings.`;
  }
}
