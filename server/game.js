'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');
const {
  WEAPONS,
  WEAPON_IDS,
  DEFAULT_WEAPON,
  HIT_ZONES,
  LIMITS,
} = require('./weapons');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TEAM_IDS = ['red', 'blue'];
const AVATAR_COLORS = [
  '#ff7a45', '#44c2ff', '#b6e34a', '#ffca4b', '#c48bff',
  '#ff5c8a', '#48e0b0', '#ff9a5c', '#8fb4ff', '#e5e07a',
  '#ff6b6b', '#6de3e8', '#d591ff', '#a4e85f', '#ffb86b',
];

class GameError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new GameError(code, message);
}

function reply(ack, payload) {
  if (typeof ack === 'function') {
    try {
      ack(payload);
    } catch (_) {
      /* client went away mid-ack */
    }
  }
}

function ok(ack, payload = {}) {
  reply(ack, { ok: true, ...payload });
}

function failReply(ack, code, message) {
  reply(ack, { ok: false, error: { code, message } });
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateName(raw) {
  const name = cleanText(raw);
  if (name.length < LIMITS.MIN_NAME) {
    fail('INVALID_NAME', `Callsign must be at least ${LIMITS.MIN_NAME} characters.`);
  }
  if (name.length > LIMITS.MAX_NAME) {
    fail('INVALID_NAME', `Callsign must be ${LIMITS.MAX_NAME} characters or fewer.`);
  }
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(name)) {
    fail('INVALID_NAME', 'Callsign may only contain letters, numbers, spaces, _ . -');
  }
  return name;
}

function normalizeCode(raw) {
  return cleanText(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function clampNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Creates the authoritative room + match engine and binds it to a Socket.IO
 * server. All damage, ammo, health, elimination, timer and result state lives
 * here — clients only request actions.
 */
function createGameServer(io, options = {}) {
  const config = {
    fallbackJoinBase: 'http://localhost:3000',
    lanIp: null,
    httpsPort: null,
    disconnectGraceMs: 15000,
    allowedDurationsMs: LIMITS.DURATION_OPTIONS_MS,
    log: () => {},
    ...options,
  };

  /** @type {Map<string, any>} */
  const rooms = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const disconnectTimers = new Map();
  /** @type {Map<string, {dataUrl: string, at: number}>} */
  const qrCache = new Map();
  /** @type {Map<string, number>} */
  const lastTickSecond = new Map();

  let shotSeq = 0;
  let feedSeq = 0;
  let ticking = false;

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function log(...args) {
    config.log(...args);
  }

  function newRoomCode() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      let code = '';
      for (let i = 0; i < LIMITS.ROOM_CODE_LENGTH; i += 1) {
        code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
      }
      if (!rooms.has(code)) return code;
    }
    fail('ROOM_CODE_FAILURE', 'Could not allocate a room code. Please try again.');
  }

  function cleanToken(raw) {
    return typeof raw === 'string' && /^[a-f0-9]{32,128}$/i.test(raw) ? raw : null;
  }

  function createPlayerRecord(room, name) {
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('hex');
    const teamCounts = { red: 0, blue: 0 };
    for (const p of room.players.values()) teamCounts[p.team] += 1;
    const team = teamCounts.red <= teamCounts.blue ? 'red' : 'blue';
    return {
      id,
      token,
      name,
      color: AVATAR_COLORS[room.players.size % AVATAR_COLORS.length],
      team,
      ready: false,
      connected: true,
      socketId: null,
      joinedAt: Date.now(),
      ...freshCombatState(),
      stats: freshStats(),
    };
  }

  function freshStats() {
    return { kills: 0, deaths: 0, damage: 0, headshots: 0, shots: 0, hits: 0, score: 0 };
  }

  function freshCombatState() {
    return {
      hp: LIMITS.MAX_HP,
      alive: true,
      weaponId: DEFAULT_WEAPON,
      ammo: WEAPONS[DEFAULT_WEAPON].mag,
      reloadEndsAt: null,
      lastShotAt: 0,
      eliminatedBy: null,
      eliminatedAt: null,
    };
  }

  function resetPlayerForLobby(player) {
    Object.assign(player, freshCombatState());
    player.stats = freshStats();
    player.ready = false;
  }

  function resolveJoinBase(socket) {
    const envBase = cleanText(process.env.PUBLIC_URL);
    if (envBase) return envBase.replace(/\/+$/, '');

    const origin = socket && socket.handshake && socket.handshake.headers
      ? socket.handshake.headers.origin
      : null;
    if (origin) {
      try {
        const url = new URL(origin);
        const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
        if (loopback && config.lanIp && config.httpsPort) {
          return `https://${config.lanIp}:${config.httpsPort}`;
        }
        return url.origin;
      } catch (_) {
        /* fall through */
      }
    }
    if (config.lanIp && config.httpsPort) {
      return `https://${config.lanIp}:${config.httpsPort}`;
    }
    return config.fallbackJoinBase.replace(/\/+$/, '');
  }

  async function ensureQr(room, socket) {
    const inviteUrl = `${resolveJoinBase(socket)}/?room=${room.code}`;
    if (room.inviteUrl === inviteUrl && room.qrDataUrl) {
      return { inviteUrl, qrDataUrl: room.qrDataUrl };
    }
    const cached = qrCache.get(inviteUrl);
    if (cached) {
      room.inviteUrl = inviteUrl;
      room.qrDataUrl = cached.dataUrl;
      return { inviteUrl, qrDataUrl: cached.dataUrl };
    }
    const qrDataUrl = await QRCode.toDataURL(inviteUrl, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 440,
      color: { dark: '#0b1015', light: '#f3f0e6' },
    });
    qrCache.set(inviteUrl, { dataUrl: qrDataUrl, at: Date.now() });
    room.inviteUrl = inviteUrl;
    room.qrDataUrl = qrDataUrl;
    return { inviteUrl, qrDataUrl };
  }

  function getRoom(rawCode) {
    const code = normalizeCode(rawCode);
    if (code.length !== LIMITS.ROOM_CODE_LENGTH) {
      fail('INVALID_CODE', 'Enter a valid 6-character room code.');
    }
    const room = rooms.get(code);
    if (!room) fail('ROOM_NOT_FOUND', 'No operation exists with that room code.');
    return room;
  }

  function requireMembership(socket) {
    const code = socket.data && socket.data.roomCode;
    const playerId = socket.data && socket.data.playerId;
    if (!code || !playerId) fail('NOT_IN_ROOM', 'You are not in a room.');
    const room = rooms.get(code);
    const player = room && room.players.get(playerId);
    if (!room || !player) fail('NOT_IN_ROOM', 'You are not in a room.');
    return { room, player };
  }

  function requireHost(room, player) {
    if (room.hostId !== player.id) {
      fail('NOT_HOST', 'Only the host can perform that action.');
    }
  }

  function bindSocket(socket, room, player) {
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerId = player.id;
    player.socketId = socket.id;
    player.connected = true;
  }

  function cancelDisconnectTimer(playerId) {
    const timer = disconnectTimers.get(playerId);
    if (timer) {
      clearTimeout(timer);
      disconnectTimers.delete(playerId);
    }
  }

  function clearReloadTimer(room, playerId) {
    const timer = room.reloadTimers.get(playerId);
    if (timer) {
      clearTimeout(timer);
      room.reloadTimers.delete(playerId);
    }
  }

  /** Schedule or re-schedule the completion of a player's reload. */
  function scheduleReloadCompletion(room, player, expectedWeapon, reloadEndsAt) {
    clearReloadTimer(room, player.id);
    const delay = Math.max(0, reloadEndsAt - Date.now()) + 10;
    const timer = setTimeout(() => {
      room.reloadTimers.delete(player.id);
      if (!rooms.has(room.code)) return;
      if (room.phase !== 'playing' && room.phase !== 'paused') return;
      const p = room.players.get(player.id);
      if (!p || !p.alive || p.weaponId !== expectedWeapon || p.reloadEndsAt !== reloadEndsAt) return;
      p.ammo = WEAPONS[expectedWeapon].mag;
      p.reloadEndsAt = null;
      io.to(room.code).emit('combat:reloaded', {
        playerId: p.id,
        weaponId: expectedWeapon,
        ammo: p.ammo,
        serverNow: Date.now(),
      });
    }, delay);
    room.reloadTimers.set(player.id, timer);
  }

  function clearRoomTimers(room) {
    for (const timer of room.reloadTimers.values()) clearTimeout(timer);
    room.reloadTimers.clear();
    for (const player of room.players.values()) cancelDisconnectTimer(player.id);
    lastTickSecond.delete(room.code);
  }

  function publicPlayer(room, player) {
    return {
      id: player.id,
      name: player.name,
      color: player.color,
      team: player.team,
      connected: player.connected,
      ready: !!player.ready,
      isHost: room.hostId === player.id,
      hp: player.hp,
      maxHp: LIMITS.MAX_HP,
      alive: player.alive,
      weaponId: player.weaponId,
      ammo: player.ammo,
      reloadEndsAt: player.reloadEndsAt,
      eliminatedBy: player.eliminatedBy,
      joinedAt: player.joinedAt,
      stats: { ...player.stats },
    };
  }

  function buildState(room) {
    const now = Date.now();
    let match = null;
    if (room.phase === 'playing' && room.match) {
      match = {
        startedAt: room.match.startedAt,
        endsAt: room.match.endsAt,
        remainingMs: Math.max(0, room.match.endsAt - now),
        paused: false,
        round: room.round,
      };
    } else if (room.phase === 'paused' && room.match) {
      match = {
        startedAt: room.match.startedAt,
        endsAt: null,
        remainingMs: Math.max(0, room.match.remainingMs),
        paused: true,
        round: room.round,
      };
    }
    return {
      code: room.code,
      hostId: room.hostId,
      phase: room.phase,
      round: room.round,
      settings: { ...room.settings },
      players: [...room.players.values()].map((p) => publicPlayer(room, p)),
      match,
      results: room.phase === 'results' ? room.results : null,
      serverNow: now,
      limits: {
        minPlayers: LIMITS.MIN_PLAYERS,
        maxPlayers: LIMITS.MAX_PLAYERS,
        durationOptionsMs: config.allowedDurationsMs,
      },
    };
  }

  function emitState(room) {
    if (!room || !rooms.has(room.code)) return;
    io.to(room.code).emit('state:sync', buildState(room));
  }

  function emitToPlayer(room, player, event, payload) {
    if (player && player.socketId) io.to(player.socketId).emit(event, payload);
  }

  function teamCounts(room) {
    const counts = { red: 0, blue: 0 };
    for (const p of room.players.values()) counts[p.team] += 1;
    return counts;
  }

  // ---------------------------------------------------------------------------
  // Player lifecycle
  // ---------------------------------------------------------------------------

  function migrateHostIfNeeded(room) {
    if (room.players.has(room.hostId)) return;
    const connected = [...room.players.values()]
      .filter((p) => p.connected)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    const candidates = connected.length ? connected : [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    room.hostId = candidates.length ? candidates[0].id : null;
  }

  function addFeedEntry(room, entry) {
    if (!room.match) return;
    feedSeq += 1;
    room.match.feed.push({ id: feedSeq, at: Date.now(), ...entry });
    if (room.match.feed.length > 20) room.match.feed.shift();
  }

  function eliminatePlayer(room, victim, killer, { zone = null, weaponId = null, reason = 'combat' } = {}) {
    if (!victim.alive) return;
    victim.hp = 0;
    victim.alive = false;
    victim.stats.deaths += 1;
    victim.eliminatedBy = killer ? killer.id : null;
    victim.eliminatedAt = Date.now();
    victim.reloadEndsAt = null;
    clearReloadTimer(room, victim.id);
    addFeedEntry(room, {
      type: 'eliminate',
      reason,
      killerId: killer ? killer.id : null,
      killerName: killer ? killer.name : null,
      killerTeam: killer ? killer.team : null,
      victimId: victim.id,
      victimName: victim.name,
      victimTeam: victim.team,
      weaponId,
      zone,
    });
  }

  /**
   * Remove a player permanently from a room. Handles host migration, slot
   * cleanup, combat consequences and room teardown.
   */
  function removePlayerFromRoom(room, playerId) {
    const player = room.players.get(playerId);
    if (!player) return;
    cancelDisconnectTimer(playerId);
    clearReloadTimer(room, playerId);
    const wasAliveInMatch = (room.phase === 'playing' || room.phase === 'paused') && player.alive;
    const wasHost = room.hostId === playerId;
    room.players.delete(playerId);

    if (room.players.size === 0) {
      clearRoomTimers(room);
      rooms.delete(room.code);
      log(`room ${room.code} closed`);
      return;
    }

    if (wasHost) migrateHostIfNeeded(room);

    if (wasAliveInMatch) {
      // Player was already deleted, so build the feed entry manually.
      addFeedEntry(room, {
        type: 'eliminate',
        reason: 'left',
        killerId: null,
        killerName: null,
        killerTeam: null,
        victimId: player.id,
        victimName: player.name,
        victimTeam: player.team,
        weaponId: null,
        zone: null,
      });
    }

    emitState(room);

    if (wasAliveInMatch && room.phase === 'playing') {
      checkMatchEnd(room, 'elimination');
    }
  }

  function leaveSocketRoom(socket, { explicit = false } = {}) {
    const code = socket.data && socket.data.roomCode;
    const playerId = socket.data && socket.data.playerId;
    if (!code || !playerId) {
      if (explicit) fail('NOT_IN_ROOM', 'You are not in a room.');
      return;
    }
    const room = rooms.get(code);
    socket.leave(code);
    socket.data.roomCode = null;
    socket.data.playerId = null;
    if (!room) return;
    const player = room.players.get(playerId);
    if (!player || player.socketId !== socket.id) return;
    removePlayerFromRoom(room, playerId);
  }

  // ---------------------------------------------------------------------------
  // Match flow
  // ---------------------------------------------------------------------------

  function balanceTeamsForStart(room) {
    const ps = [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    const red = ps.filter((p) => p.team === 'red').length;
    const blue = ps.length - red;
    if (red === 0 || blue === 0 || Math.abs(red - blue) > 1) {
      ps.forEach((p, index) => {
        p.team = index % 2 === 0 ? 'red' : 'blue';
      });
    }
  }

  function startMatch(room, actor) {
    requireHost(room, actor);
    if (room.phase !== 'lobby') fail('INVALID_PHASE', 'The match has already started.');

    // Drop players who never reconnected after refreshing/leaving the lobby.
    const absent = [...room.players.values()].filter((p) => !p.connected);
    for (const p of absent) {
      cancelDisconnectTimer(p.id);
      room.players.delete(p.id);
    }

    if (room.players.size < LIMITS.MIN_PLAYERS) {
      fail('NEED_PLAYERS', `At least ${LIMITS.MIN_PLAYERS} operators are required to start.`);
    }
    if (room.settings.mode === 'team') balanceTeamsForStart(room);

    const now = Date.now();
    room.round += 1;
    room.phase = 'playing';
    room.results = null;
    room.match = {
      startedAt: now,
      endsAt: now + room.settings.durationMs,
      remainingMs: room.settings.durationMs,
      feed: [],
    };
    lastTickSecond.delete(room.code);
    for (const player of room.players.values()) {
      resetPlayerForLobby(player);
      clearReloadTimer(room, player.id);
    }
    log(`match started in ${room.code} (${room.settings.mode}, ${room.players.size} operators)`);
    io.to(room.code).emit('match:started', {
      startedAt: room.match.startedAt,
      endsAt: room.match.endsAt,
      round: room.round,
    });
    emitState(room);
  }

  function computeTeamSummary(room, team) {
    const ps = [...room.players.values()].filter((p) => p.team === team);
    return {
      team,
      players: ps.length,
      survivors: ps.filter((p) => p.alive).length,
      score: ps.reduce((sum, p) => sum + p.stats.score, 0),
      hp: ps.reduce((sum, p) => sum + (p.alive ? p.hp : 0), 0),
      kills: ps.reduce((sum, p) => sum + p.stats.kills, 0),
    };
  }

  function buildResults(room, reason) {
    const now = Date.now();
    const ps = [...room.players.values()];
    const mode = room.settings.mode;
    let winnerTeam = null;
    let winnerId = null;

    if (mode === 'ffa') {
      const sorted = [...ps].sort((a, b) => {
        if (a.alive !== b.alive) return a.alive ? -1 : 1;
        return (
          b.stats.kills - a.stats.kills ||
          b.stats.score - a.stats.score ||
          b.stats.damage - a.stats.damage ||
          b.stats.deaths - a.stats.deaths ||
          a.joinedAt - b.joinedAt
        );
      });
      const top = sorted[0];
      winnerId = top ? top.id : null;
      if (sorted.length) sorted.sort((a, b) => {
        if (a.id === winnerId) return -1;
        if (b.id === winnerId) return 1;
        return (
          b.stats.kills - a.stats.kills ||
          b.stats.score - a.stats.score ||
          b.stats.damage - a.stats.damage ||
          a.joinedAt - b.joinedAt
        );
      });
    }

    const teamSummary = {
      red: computeTeamSummary(room, 'red'),
      blue: computeTeamSummary(room, 'blue'),
    };

    if (mode === 'team') {
      const a = teamSummary.red;
      const b = teamSummary.blue;
      const compare = (x, y) => {
        if (x.survivors !== y.survivors) return x.survivors - y.survivors;
        if (x.score !== y.score) return x.score - y.score;
        if (x.hp !== y.hp) return x.hp - y.hp;
        return 0;
      };
      const diff = compare(a, b);
      winnerTeam = diff > 0 ? 'red' : diff < 0 ? 'blue' : 'draw';
    }

    const ranked = mode === 'ffa'
      ? ps.slice().sort((a, b) => {
        if (a.id === winnerId) return -1;
        if (b.id === winnerId) return 1;
        return (
          b.stats.kills - a.stats.kills ||
          b.stats.score - a.stats.score ||
          b.stats.damage - a.stats.damage ||
          a.joinedAt - b.joinedAt
        );
      })
      : ps.slice().sort((a, b) =>
        b.stats.score - a.stats.score ||
        b.stats.kills - a.stats.kills ||
        b.stats.damage - a.stats.damage ||
        a.joinedAt - b.joinedAt);

    const mvp = ranked[0] || null;
    const rankings = ranked.map((p, index) => {
      const accuracy = p.stats.shots > 0 ? Math.round((p.stats.hits / p.stats.shots) * 100) : 0;
      const isWinner = mode === 'ffa'
        ? p.id === winnerId
        : winnerTeam !== 'draw' && p.team === winnerTeam;
      return {
        rank: index + 1,
        id: p.id,
        name: p.name,
        color: p.color,
        team: mode === 'team' ? p.team : null,
        alive: p.alive,
        hp: p.hp,
        kills: p.stats.kills,
        deaths: p.stats.deaths,
        damage: p.stats.damage,
        headshots: p.stats.headshots,
        shots: p.stats.shots,
        hits: p.stats.hits,
        accuracy,
        score: p.stats.score,
        isWinner,
        isMvp: !!mvp && p.id === mvp.id,
      };
    });

    return {
      reason,
      mode,
      round: room.round,
      startedAt: room.match ? room.match.startedAt : null,
      endedAt: now,
      durationMs: room.match ? Math.max(0, now - room.match.startedAt) : 0,
      winnerTeam,
      winnerId,
      mvpId: mvp ? mvp.id : null,
      rankings,
      teamSummary,
      settings: { ...room.settings },
    };
  }

  function finishMatch(room, reason) {
    if (room.phase !== 'playing' && room.phase !== 'paused') return;
    const results = buildResults(room, reason);
    room.phase = 'results';
    room.results = results;
    for (const timer of room.reloadTimers.values()) clearTimeout(timer);
    room.reloadTimers.clear();
    for (const p of room.players.values()) {
      p.ready = false;
      p.reloadEndsAt = null;
    }
    if (room.match) {
      room.match.endsAt = null;
      room.match.remainingMs = 0;
    }
    lastTickSecond.delete(room.code);
    log(`match ended in ${room.code}: reason=${reason} winner=${results.winnerId || results.winnerTeam || 'none'}`);
    io.to(room.code).emit('match:ended', results);
    emitState(room);
  }

  function checkMatchEnd(room, reason) {
    if (room.phase !== 'playing') return false;
    const ps = [...room.players.values()];
    if (room.settings.mode === 'ffa') {
      const alive = ps.filter((p) => p.alive).length;
      if (alive <= 1) {
        finishMatch(room, reason);
        return true;
      }
      return false;
    }
    const redAlive = ps.filter((p) => p.team === 'red' && p.alive).length;
    const blueAlive = ps.filter((p) => p.team === 'blue' && p.alive).length;
    if (redAlive === 0 || blueAlive === 0) {
      finishMatch(room, reason);
      return true;
    }
    return false;
  }

  function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      for (const room of rooms.values()) {
        if (room.phase !== 'playing' || !room.match) continue;
        const remainingMs = Math.max(0, room.match.endsAt - now);
        if (remainingMs <= 0) {
          finishMatch(room, 'time');
          continue;
        }
        const second = Math.ceil(remainingMs / 1000);
        if (lastTickSecond.get(room.code) !== second) {
          lastTickSecond.set(room.code, second);
          io.to(room.code).emit('match:tick', { remainingMs, serverNow: now, round: room.round });
        }
      }
      // Opportunistic QR cache cleanup.
      if (qrCache.size > 200) {
        for (const [key, value] of qrCache) {
          if (now - value.at > 1000 * 60 * 60) qrCache.delete(key);
        }
      }
    } finally {
      ticking = false;
    }
  }

  const tickTimer = setInterval(tick, 120);
  if (typeof tickTimer.unref === 'function') tickTimer.unref();

  // ---------------------------------------------------------------------------
  // Snapshot persistence
  // Used by the browser-hosted static build: the host page can serialize the
  // authoritative rooms and restore them after a reload. Never used by the
  // Node server (options.snapshot defaults to null).
  // ---------------------------------------------------------------------------

  function exportSnapshot() {
    const snapshotRooms = [];
    for (const room of rooms.values()) {
      snapshotRooms.push({
        code: room.code,
        hostId: room.hostId,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        phase: room.phase,
        settings: { ...room.settings },
        round: room.round,
        inviteUrl: room.inviteUrl || null,
        players: [...room.players.values()].map((p) => ({
          id: p.id,
          token: p.token,
          name: p.name,
          color: p.color,
          team: p.team,
          ready: !!p.ready,
          connected: !!p.connected,
          socketId: null,
          joinedAt: p.joinedAt,
          hp: p.hp,
          alive: !!p.alive,
          weaponId: p.weaponId,
          ammo: p.ammo,
          reloadEndsAt: p.reloadEndsAt || null,
          lastShotAt: p.lastShotAt || 0,
          eliminatedBy: p.eliminatedBy || null,
          eliminatedAt: p.eliminatedAt || null,
          stats: { ...p.stats },
        })),
        match: room.match
          ? {
              startedAt: room.match.startedAt,
              endsAt: room.match.endsAt,
              remainingMs: room.match.remainingMs,
              feed: room.match.feed.map((f) => ({ ...f })),
            }
          : null,
        results: room.results || null,
      });
    }
    return { v: 1, savedAt: Date.now(), rooms: snapshotRooms };
  }

  function restoreSnapshot(snapshot) {
    if (!snapshot || snapshot.v !== 1 || !Array.isArray(snapshot.rooms)) return;
    const now = Date.now();
    for (const raw of snapshot.rooms) {
      if (!raw || typeof raw.code !== 'string' || !/^[A-Z0-9]{6}$/.test(raw.code)) continue;
      const players = new Map();
      for (const rp of Array.isArray(raw.players) ? raw.players : []) {
        if (!rp || typeof rp.id !== 'string' || typeof rp.name !== 'string' || !rp.id) continue;
        players.set(rp.id, {
          ...rp,
          token: typeof rp.token === 'string' ? rp.token : '',
          stats: { kills: 0, deaths: 0, damage: 0, headshots: 0, shots: 0, hits: 0, score: 0, ...(rp.stats || {}) },
          socketId: null,
          connected: !!rp.connected,
        });
      }
      if (!players.size) continue;
      const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
      const settings = {
        mode: rawSettings.mode === 'ffa' ? 'ffa' : 'team',
        maxPlayers: Math.max(
          LIMITS.MIN_PLAYERS,
          Math.min(LIMITS.MAX_PLAYERS, Number(rawSettings.maxPlayers) || LIMITS.DEFAULT_MAX_PLAYERS),
        ),
        friendlyFire: !!rawSettings.friendlyFire,
        durationMs: config.allowedDurationsMs.includes(Number(rawSettings.durationMs))
          ? Number(rawSettings.durationMs)
          : LIMITS.DEFAULT_DURATION_MS,
      };
      const match = raw.match && typeof raw.match === 'object'
        ? {
            startedAt: Number(raw.match.startedAt) || now,
            endsAt: Number(raw.match.endsAt) || null,
            remainingMs: Number(raw.match.remainingMs) || 0,
            feed: Array.isArray(raw.match.feed) ? raw.match.feed.slice(-20) : [],
          }
        : null;
      let phase = ['lobby', 'playing', 'paused', 'results'].includes(raw.phase) ? raw.phase : 'lobby';
      if (phase === 'playing' && (!match || !match.endsAt)) phase = 'lobby';
      if (phase === 'paused' && !match) phase = 'lobby';
      if (phase === 'results' && (!raw.results || typeof raw.results !== 'object')) phase = 'lobby';
      const ordered = [...players.values()].sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
      const room = {
        code: raw.code,
        hostId: players.has(raw.hostId) ? raw.hostId : (ordered[0] ? ordered[0].id : null),
        createdAt: Number(raw.createdAt) || now,
        updatedAt: now,
        phase,
        settings,
        players,
        match: phase === 'lobby' ? null : match,
        results: phase === 'results' ? raw.results : null,
        round: Number.isInteger(raw.round) ? raw.round : 0,
        reloadTimers: new Map(),
        inviteUrl: typeof raw.inviteUrl === 'string' ? raw.inviteUrl : null,
        qrDataUrl: null,
      };
      rooms.set(room.code, room);
      if (room.phase === 'playing' || room.phase === 'paused') {
        for (const p of players.values()) {
          if (p.reloadEndsAt && p.reloadEndsAt > now && WEAPONS[p.weaponId]) {
            scheduleReloadCompletion(room, p, p.weaponId, p.reloadEndsAt);
          } else if (p.reloadEndsAt) {
            const weapon = WEAPONS[p.weaponId] || WEAPONS[DEFAULT_WEAPON];
            p.ammo = weapon.mag;
            p.reloadEndsAt = null;
          }
        }
      } else {
        for (const p of players.values()) p.reloadEndsAt = null;
      }
    }
    if (rooms.size > 0) tick();
  }

  if (options.snapshot) restoreSnapshot(options.snapshot);

  // ---------------------------------------------------------------------------
  // Combat
  // ---------------------------------------------------------------------------

  function normalizeReload(player, now) {
    if (player.reloadEndsAt && now >= player.reloadEndsAt) {
      const weapon = WEAPONS[player.weaponId] || WEAPONS[DEFAULT_WEAPON];
      player.ammo = weapon.mag;
      player.reloadEndsAt = null;
      return true;
    }
    return false;
  }

  function handleSwitchWeapon(room, player, payload, ack) {
    if (room.phase !== 'playing') {
      if (room.phase === 'paused') fail('MATCH_PAUSED', 'Match is paused.');
      fail('NOT_PLAYING', 'No active match.');
    }
    if (!player.alive) fail('ELIMINATED', 'Eliminated operators cannot change weapons.');
    const weaponId = cleanText(payload.weaponId);
    if (!WEAPON_IDS.includes(weaponId)) fail('INVALID_WEAPON', 'Unknown weapon.');
    if (player.weaponId === weaponId) {
      ok(ack, { weaponId, ammo: player.ammo });
      return;
    }
    clearReloadTimer(room, player.id);
    const weapon = WEAPONS[weaponId];
    player.weaponId = weaponId;
    player.ammo = weapon.mag;
    player.reloadEndsAt = null;
    const at = Date.now();
    io.to(room.code).emit('combat:weapon', {
      playerId: player.id,
      weaponId,
      ammo: player.ammo,
      serverNow: at,
    });
    ok(ack, { weaponId, ammo: player.ammo, serverNow: at });
  }

  function handleReload(room, player, payload, ack) {
    if (room.phase !== 'playing') {
      if (room.phase === 'paused') fail('MATCH_PAUSED', 'Match is paused.');
      fail('NOT_PLAYING', 'No active match.');
    }
    if (!player.alive) fail('ELIMINATED', 'Eliminated operators cannot reload.');
    const now = Date.now();
    normalizeReload(player, now);
    const weapon = WEAPONS[player.weaponId] || WEAPONS[DEFAULT_WEAPON];
    if (player.reloadEndsAt && now < player.reloadEndsAt) {
      fail('ALREADY_RELOADING', 'Reload already in progress.');
    }
    if (player.ammo >= weapon.mag) fail('MAG_FULL', 'Magazine is already full.');
    const reloadEndsAt = now + weapon.reloadMs;
    player.reloadEndsAt = reloadEndsAt;
    clearReloadTimer(room, player.id);
    const expectedWeapon = player.weaponId;
    scheduleReloadCompletion(room, player, expectedWeapon, reloadEndsAt);
    io.to(room.code).emit('combat:reload', {
      playerId: player.id,
      weaponId: expectedWeapon,
      reloadEndsAt,
      durationMs: weapon.reloadMs,
      serverNow: now,
    });
    ok(ack, { reloadEndsAt, durationMs: weapon.reloadMs, serverNow: now });
  }

  function handleFire(room, player, payload, ack) {
    if (room.phase !== 'playing') {
      if (room.phase === 'paused') fail('MATCH_PAUSED', 'Match is paused.');
      fail('NOT_PLAYING', 'No active match.');
    }
    if (!player.alive) fail('ELIMINATED', 'Eliminated operators cannot fire.');

    const now = Date.now();
    normalizeReload(player, now);
    const weapon = WEAPONS[player.weaponId] || WEAPONS[DEFAULT_WEAPON];

    if (player.reloadEndsAt && now < player.reloadEndsAt) {
      fail('RELOADING', 'Weapon is reloading.');
    }
    if (now - player.lastShotAt < weapon.fireIntervalMs) {
      fail('COOLDOWN', 'Trigger is cycling.');
    }
    if (player.ammo <= 0) {
      fail('EMPTY', 'Magazine empty — reload required.');
    }

    player.lastShotAt = now;
    player.ammo -= 1;
    player.stats.shots += 1;
    const seq = (shotSeq += 1);

    const rawTargetId = payload.targetId;
    const targetId = typeof rawTargetId === 'string' && rawTargetId.length <= 64 ? rawTargetId : null;
    const zone = HIT_ZONES.includes(payload.zone) ? payload.zone : null;
    const confidence = clampNumber(Number(payload.confidence), 0);

    let target = null;
    let hit = false;
    let blocked = false;
    let killed = false;
    let damage = 0;
    let reason = 'NO_TARGET';

    if (targetId) {
      target = room.players.get(targetId) || null;
      if (!target) {
        reason = 'UNREGISTERED';
        target = null;
      } else if (target.id === player.id) {
        reason = 'SELF_TARGET';
      } else if (!target.alive) {
        reason = 'TARGET_ELIMINATED';
      } else if (!zone || confidence < LIMITS.MIN_HIT_CONFIDENCE) {
        reason = 'INVALID_AIM';
      } else if (
        room.settings.mode === 'team' &&
        target.team === player.team &&
        !room.settings.friendlyFire
      ) {
        blocked = true;
        reason = 'FRIENDLY_FIRE';
      } else {
        hit = true;
        reason = 'HIT';
        damage = weapon.damage[zone];
        const wasAlive = target.alive;
        target.hp = Math.max(0, target.hp - damage);
        player.stats.hits += 1;
        player.stats.damage += damage;
        player.stats.score += damage + (zone === 'head' ? 10 : 0);
        if (zone === 'head') player.stats.headshots += 1;
        if (target.hp <= 0 && wasAlive) {
          killed = true;
          player.stats.kills += 1;
          player.stats.score += 100;
          eliminatePlayer(room, target, player, { zone, weaponId: weapon.id, reason: 'combat' });
        }
      }
    }

    const event = {
      seq,
      at: now,
      serverNow: now,
      shooterId: player.id,
      shooterName: player.name,
      shooterTeam: player.team,
      shooterHp: player.hp,
      shooterAlive: player.alive,
      targetId: target ? target.id : null,
      targetName: target ? target.name : null,
      targetTeam: target ? target.team : null,
      weaponId: weapon.id,
      zone: hit || blocked ? zone : null,
      aimValid: hit,
      hit,
      blocked,
      killed,
      damage,
      targetHp: target ? target.hp : null,
      targetAlive: target ? target.alive : null,
      ammo: player.ammo,
      shots: player.stats.shots,
      hits: player.stats.hits,
      kills: player.stats.kills,
      reason,
    };

    ok(ack, {
      seq,
      reason,
      hit,
      blocked,
      killed,
      damage,
      ammo: player.ammo,
      targetHp: event.targetHp,
    });
    io.to(room.code).emit('combat:shot', event);

    if (killed) checkMatchEnd(room, 'elimination');
  }

  // ---------------------------------------------------------------------------
  // Socket handlers
  // ---------------------------------------------------------------------------

  function on(socket, event, handler) {
    socket.on(event, (payload, ack) => {
      if (typeof payload === 'function') {
        ack = payload;
        payload = {};
      }
      const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const handleError = (err) => {
        if (err instanceof GameError) {
          failReply(ack, err.code, err.message);
        } else {
          console.error(`[${event}]`, err);
          failReply(ack, 'INTERNAL', 'Server error. Please try again.');
        }
      };
      try {
        const result = handler(safePayload, ack);
        if (result && typeof result.then === 'function') result.catch(handleError);
      } catch (err) {
        handleError(err);
      }
    });
  }

  io.on('connection', (socket) => {
    log(`socket connected ${socket.id}`);

    async function createRoomHandler(payload, ack) {
      if (socket.data.roomCode) leaveSocketRoom(socket, { explicit: false });
      const name = validateName(payload.name);
      const code = newRoomCode();
      const createdAt = Date.now();
      const room = {
        code,
        hostId: null,
        createdAt,
        updatedAt: createdAt,
        phase: 'lobby',
        settings: {
          mode: 'team',
          maxPlayers: LIMITS.DEFAULT_MAX_PLAYERS,
          friendlyFire: false,
          durationMs: LIMITS.DEFAULT_DURATION_MS,
        },
        players: new Map(),
        match: null,
        results: null,
        round: 0,
        reloadTimers: new Map(),
        inviteUrl: null,
        qrDataUrl: null,
      };
      rooms.set(code, room);
      const player = createPlayerRecord(room, name);
      room.hostId = player.id;
      room.players.set(player.id, player);
      bindSocket(socket, room, player);
      let invite;
      try {
        invite = await ensureQr(room, socket);
      } catch (err) {
        log('QR generation failed', err.message);
        invite = { inviteUrl: `${resolveJoinBase(socket)}/?room=${code}`, qrDataUrl: null };
      }
      log(`room ${code} created by ${name}`);
      emitState(room);
      ok(ack, {
        room: buildState(room),
        you: { id: player.id, token: player.token },
        ...invite,
      });
    }

    async function joinRoomHandler(payload, ack) {
      if (socket.data.roomCode) fail('ALREADY_IN_ROOM', 'Leave your current room first.');
      const room = getRoom(payload.code);
      const name = validateName(payload.name);
      if (room.phase !== 'lobby') {
        fail('MATCH_IN_PROGRESS', 'That operation is already underway. Wait for its lobby to reopen.');
      }
      if (room.players.size >= room.settings.maxPlayers) {
        fail('ROOM_FULL', `Room is full (${room.settings.maxPlayers}/${room.settings.maxPlayers}).`);
      }
      const lowered = name.toLocaleLowerCase();
      for (const p of room.players.values()) {
        if (p.name.toLocaleLowerCase() === lowered) {
          fail('NAME_TAKEN', 'That callsign is already in use in this room.');
        }
      }
      const player = createPlayerRecord(room, name);
      room.players.set(player.id, player);
      bindSocket(socket, room, player);
      let invite = { inviteUrl: room.inviteUrl, qrDataUrl: room.qrDataUrl };
      try {
        invite = await ensureQr(room, socket);
      } catch (err) {
        log('QR generation failed', err.message);
      }
      log(`${name} joined room ${room.code}`);
      emitState(room);
      ok(ack, {
        room: buildState(room),
        you: { id: player.id, token: player.token },
        ...invite,
      });
    }

    async function rejoinRoomHandler(payload, ack) {
      if (socket.data.roomCode) leaveSocketRoom(socket, { explicit: false });
      const code = normalizeCode(payload.code);
      const room = rooms.get(code);
      const playerId = cleanText(payload.playerId);
      const token = cleanToken(payload.token);
      const player = room && room.players.get(playerId);
      if (!room || !player || !token || player.token !== token) {
        fail('SESSION_EXPIRED', 'Your session has expired. Rejoin from the lobby.');
      }
      cancelDisconnectTimer(player.id);
      bindSocket(socket, room, player);
      let invite = { inviteUrl: room.inviteUrl || `${resolveJoinBase(socket)}/?room=${code}`, qrDataUrl: room.qrDataUrl };
      try {
        invite = await ensureQr(room, socket);
      } catch (err) {
        log('QR generation failed', err.message);
      }
      log(`${player.name} reconnected to room ${code}`);
      emitState(room);
      ok(ack, {
        room: buildState(room),
        you: { id: player.id, token: player.token },
        ...invite,
      });
    }

    on(socket, 'room:create', createRoomHandler);
    on(socket, 'room:join', joinRoomHandler);
    on(socket, 'room:rejoin', rejoinRoomHandler);

    on(socket, 'room:leave', (payload, ack) => {
      leaveSocketRoom(socket, { explicit: true });
      ok(ack);
    });

    on(socket, 'room:setReady', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      if (room.phase !== 'lobby') fail('INVALID_PHASE', 'Readiness can only be changed in the lobby.');
      player.ready = !!payload.ready;
      emitState(room);
      ok(ack, { ready: player.ready });
    });

    on(socket, 'room:setTeam', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      if (room.phase !== 'lobby') fail('INVALID_PHASE', 'Teams are locked during a match.');
      if (room.settings.mode !== 'team') fail('MODE_IS_FFA', 'Team selection is only available in Team Battle.');
      if (!TEAM_IDS.includes(payload.team)) fail('INVALID_TEAM', 'Choose the Red or Blue team.');
      player.team = payload.team;
      emitState(room);
      ok(ack, { team: player.team });
    });

    on(socket, 'room:updateSettings', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'lobby') fail('INVALID_PHASE', 'Settings are locked during a match.');
      const next = { ...room.settings };
      if (payload.mode !== undefined) {
        if (!['team', 'ffa'].includes(payload.mode)) fail('INVALID_MODE', 'Unknown game mode.');
        next.mode = payload.mode;
      }
      if (payload.maxPlayers !== undefined) {
        const maxPlayers = Number(payload.maxPlayers);
        if (!Number.isInteger(maxPlayers) || maxPlayers < LIMITS.MIN_PLAYERS || maxPlayers > LIMITS.MAX_PLAYERS) {
          fail('INVALID_CAPACITY', `Capacity must be between ${LIMITS.MIN_PLAYERS} and ${LIMITS.MAX_PLAYERS}.`);
        }
        if (maxPlayers < room.players.size) {
          fail('CAPACITY_TOO_LOW', `Cannot set capacity below the ${room.players.size} connected operators.`);
        }
        next.maxPlayers = maxPlayers;
      }
      if (payload.friendlyFire !== undefined) {
        if (typeof payload.friendlyFire !== 'boolean') fail('INVALID_SETTING', 'Invalid friendly fire setting.');
        next.friendlyFire = payload.friendlyFire;
      }
      if (payload.durationMs !== undefined) {
        const durationMs = Number(payload.durationMs);
        if (!config.allowedDurationsMs.includes(durationMs)) fail('INVALID_DURATION', 'Unsupported match duration.');
        next.durationMs = durationMs;
      }
      room.settings = next;
      emitState(room);
      ok(ack, { settings: next });
    });

    on(socket, 'room:kick', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'lobby') fail('INVALID_PHASE', 'Operators cannot be removed during a match.');
      const targetId = cleanText(payload.playerId);
      if (targetId === player.id) fail('INVALID_TARGET', 'You cannot remove yourself. Leave the room instead.');
      const target = room.players.get(targetId);
      if (!target) fail('TARGET_NOT_FOUND', 'Operator not found.');
      const targetSocketId = target.socketId;
      if (targetSocketId) {
        io.to(targetSocketId).emit('room:kicked', { code: room.code, reason: 'Removed by host.' });
        const targetSocket = io.sockets.sockets.get(targetSocketId);
        if (targetSocket) {
          targetSocket.leave(room.code);
          targetSocket.data.roomCode = null;
          targetSocket.data.playerId = null;
        }
      }
      target.socketId = null;
      removePlayerFromRoom(room, targetId);
      ok(ack);
    });

    on(socket, 'match:start', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      startMatch(room, player);
      ok(ack, { round: room.round, state: buildState(room) });
    });

    on(socket, 'match:pause', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'playing') fail('INVALID_PHASE', 'Only a running match can be paused.');
      const now = Date.now();
      room.match.remainingMs = Math.max(0, room.match.endsAt - now);
      room.phase = 'paused';
      io.to(room.code).emit('match:paused', {
        byId: player.id,
        remainingMs: room.match.remainingMs,
        serverNow: now,
      });
      emitState(room);
      ok(ack, { remainingMs: room.match.remainingMs });
    });

    on(socket, 'match:resume', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'paused') fail('INVALID_PHASE', 'The match is not paused.');
      const now = Date.now();
      const remainingMs = Math.max(0, room.match.remainingMs);
      room.phase = 'playing';
      room.match.endsAt = now + remainingMs;
      lastTickSecond.delete(room.code);
      io.to(room.code).emit('match:resumed', {
        byId: player.id,
        endsAt: room.match.endsAt,
        remainingMs,
        serverNow: now,
      });
      emitState(room);
      ok(ack, { endsAt: room.match.endsAt, remainingMs });
    });

    on(socket, 'match:end', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'playing' && room.phase !== 'paused') {
        fail('INVALID_PHASE', 'There is no active match to end.');
      }
      finishMatch(room, 'host');
      ok(ack, { results: room.results });
    });

    on(socket, 'match:returnToLobby', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      requireHost(room, player);
      if (room.phase !== 'results') fail('INVALID_PHASE', 'Results are not being shown.');
      room.phase = 'lobby';
      room.results = null;
      room.match = null;
      for (const p of room.players.values()) resetPlayerForLobby(p);
      emitState(room);
      ok(ack, { state: buildState(room) });
    });

    on(socket, 'weapon:switch', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      handleSwitchWeapon(room, player, payload, ack);
    });

    on(socket, 'weapon:reload', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      handleReload(room, player, payload, ack);
    });

    on(socket, 'combat:fire', (payload, ack) => {
      const { room, player } = requireMembership(socket);
      handleFire(room, player, payload, ack);
    });

    on(socket, 'room:ping', (payload, ack) => {
      ok(ack, { pong: true, serverNow: Date.now() });
    });

    socket.on('disconnect', (reason) => {
      const code = socket.data && socket.data.roomCode;
      const playerId = socket.data && socket.data.playerId;
      if (!code || !playerId) return;
      const room = rooms.get(code);
      const player = room && room.players.get(playerId);
      if (!room || !player || player.socketId !== socket.id) return;
      player.connected = false;
      player.socketId = null;
      emitState(room);
      log(`${player.name} disconnected from ${code} (${reason})`);
      cancelDisconnectTimer(playerId);
      const timer = setTimeout(() => {
        disconnectTimers.delete(playerId);
        const r = rooms.get(code);
        const p = r && r.players.get(playerId);
        if (!r || !p || p.connected) return;
        log(`${player.name} timed out of ${code}`);
        removePlayerFromRoom(r, playerId);
      }, config.disconnectGraceMs);
      if (typeof timer.unref === 'function') timer.unref();
      disconnectTimers.set(playerId, timer);
    });
  });

  function dispose() {
    clearInterval(tickTimer);
    for (const room of rooms.values()) clearRoomTimers(room);
    rooms.clear();
  }

  return {
    rooms,
    dispose,
    tick,
    buildState,
    exportSnapshot,
    restoreSnapshot,
    getStats() {
      let players = 0;
      for (const room of rooms.values()) players += room.players.size;
      return { rooms: rooms.size, players };
    },
  };
}

module.exports = { createGameServer, GameError, validateName };
