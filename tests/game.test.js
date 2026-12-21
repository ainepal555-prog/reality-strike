'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { io: createClient } = require('socket.io-client');
const { createRealtime } = require('../server/app');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer(t, options = {}) {
  const realtime = createRealtime({
    disconnectGraceMs: 70,
    allowedDurationsMs: [250, 400, 180000],
    ...options,
  });
  const server = http.createServer(realtime.app);
  const { io, game } = realtime.attach(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) {
      try {
        c.socket.disconnect();
      } catch (_) {
        /* ignore */
      }
    }
    await new Promise((resolve) => io.close(resolve));
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    game.dispose();
  });
  return { url, io, game, clients, server };
}

async function connect(ctx) {
  const socket = createClient(ctx.url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    timeout: 3000,
  });
  ctx.clients.push({ socket });
  await once(socket, 'connect');
  const emit = (event, payload = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ack timeout: ${event}`)), 3000);
      socket.emit(event, payload, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
  const waitFor = (event, predicate = () => true, timeout = 3000) =>
    new Promise((resolve, reject) => {
      const match = typeof predicate === 'function' ? predicate : () => true;
      const timer = setTimeout(() => {
        socket.off(event, handler);
        reject(new Error(`event timeout: ${event}`));
      }, timeout);
      function handler(data) {
        if (!match(data)) return;
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
      socket.on(event, handler);
    });
  socket.on('state:sync', (state) => {
    socket.lastState = state;
  });
  return { socket, emit, waitFor };
}

async function createRoom(ctx, name = 'Alpha') {
  const c = await connect(ctx);
  const res = await c.emit('room:create', { name });
  assert.equal(res.ok, true, JSON.stringify(res));
  c.code = res.room.code;
  c.you = res.you;
  c.invite = { inviteUrl: res.inviteUrl, qrDataUrl: res.qrDataUrl };
  return c;
}

async function joinRoom(ctx, code, name) {
  const c = await connect(ctx);
  const res = await c.emit('room:join', { code, name });
  assert.equal(res.ok, true, JSON.stringify(res));
  c.code = code;
  c.you = res.you;
  return c;
}

const fire = (c, targetId, zone = 'torso', confidence = 0.9) =>
  c.emit('combat:fire', { targetId, zone, confidence });

test('private rooms: codes, QR invites, validation, capacity up to 15, kick and host controls', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, 'Alpha');
  assert.match(host.code, /^[A-Z2-9]{6}$/);
  assert.match(host.invite.inviteUrl, new RegExp(`\\?room=${host.code}$`));
  assert.match(host.invite.qrDataUrl, /^data:image\/png;base64,/);

  const bad = await connect(ctx);
  const badCode = await bad.emit('room:join', { code: 'ZZZZZZ', name: 'Bravo' });
  assert.equal(badCode.ok, false);
  assert.equal(badCode.error.code, 'ROOM_NOT_FOUND');

  const soloStart = await host.emit('match:start', {});
  assert.equal(soloStart.error.code, 'NEED_PLAYERS');

  const dup = await connect(ctx);
  const dupRes = await dup.emit('room:join', { code: host.code, name: 'alpha' });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.error.code, 'NAME_TAKEN');

  const badName = await dup.emit('room:join', { code: host.code, name: 'x' });
  assert.equal(badName.error.code, 'INVALID_NAME');

  const guest = await joinRoom(ctx, host.code, 'Bravo');
  assert.equal(guest.you.id !== host.you.id, true);

  // Non-host cannot touch settings or start.
  const notHost = await guest.emit('room:updateSettings', { mode: 'ffa' });
  assert.equal(notHost.error.code, 'NOT_HOST');
  const notHostStart = await guest.emit('match:start', {});
  assert.equal(notHostStart.error.code, 'NOT_HOST');

  // Capacity cannot go below current operators; upper bound is 15.
  const tooLow = await host.emit('room:updateSettings', { maxPlayers: 1 });
  assert.equal(tooLow.error.code, 'INVALID_CAPACITY');
  const belowCurrent = await host.emit('room:updateSettings', { maxPlayers: 2 });
  assert.equal(belowCurrent.ok, true);

  // Fill to 15 and reject the 16th.
  const full = await host.emit('room:updateSettings', { maxPlayers: 15 });
  assert.equal(full.ok, true);
  const extras = [];
  for (let i = 3; i <= 15; i += 1) {
    extras.push(await joinRoom(ctx, host.code, `Operator${i}`));
  }
  const overflow = await connect(ctx);
  const overflowRes = await overflow.emit('room:join', { code: host.code, name: 'Sixteenth' });
  assert.equal(overflowRes.error.code, 'ROOM_FULL');
  const state = await new Promise((resolve) => {
    host.socket.once('state:sync', resolve);
    host.emit('room:setReady', { ready: true });
  });
  assert.equal(state.players.length, 15);
  assert.equal(state.settings.maxPlayers, 15);

  // Kick works for host and notifies the removed player.
  const kicked = extras[0];
  const kickNotice = kicked.waitFor('room:kicked');
  const kickAck = await host.emit('room:kick', { playerId: kicked.you.id });
  assert.equal(kickAck.ok, true);
  const notice = await kickNotice;
  assert.equal(notice.code, host.code);

  // Ready + team selection + mode switching + timer.
  const red = await guest.emit('room:setTeam', { team: 'red' });
  assert.equal(red.ok, true);
  const ffa = await host.emit('room:updateSettings', { mode: 'ffa', durationMs: 180000 });
  assert.equal(ffa.ok, true);
  const teamDuringFfa = await guest.emit('room:setTeam', { team: 'blue' });
  assert.equal(teamDuringFfa.error.code, 'MODE_IS_FFA');
  const backToTeam = await host.emit('room:updateSettings', { mode: 'team' });
  assert.equal(backToTeam.ok, true);
});

test('team battle: friendly fire block, zone damage, ammo/reload, elimination, results and rematch', async (t) => {
  const ctx = await startServer(t);
  const alpha = await createRoom(ctx, 'Alpha'); // red
  const bravo = await joinRoom(ctx, alpha.code, 'Bravo'); // blue
  const charlie = await joinRoom(ctx, alpha.code, 'Charlie'); // red
  const delta = await joinRoom(ctx, alpha.code, 'Delta'); // blue

  const started = bravo.waitFor('state:sync', (s) => s.phase === 'playing');
  const startAck = await alpha.emit('match:start', {});
  assert.equal(startAck.ok, true);
  const playing = await started;

  const teamOf = (id) => playing.players.find((p) => p.id === id).team;
  assert.equal(teamOf(alpha.you.id), 'red');
  assert.equal(teamOf(charlie.you.id), 'red');
  assert.equal(teamOf(bravo.you.id), 'blue');
  assert.equal(teamOf(delta.you.id), 'blue');
  assert.ok(alpha.socket.lastState.players.every((p) => p.hp === 100 && p.alive));

  // Friendly fire is disabled by default: ally takes no damage, round is spent.
  const blockedEvt = alpha.waitFor('combat:shot', (e) => e.seq > 0);
  const blocked = await fire(alpha, charlie.you.id, 'torso');
  assert.equal(blocked.ok, true);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.damage, 0);
  const bEvent = await blockedEvt;
  assert.equal(bEvent.reason, 'FRIENDLY_FIRE');
  assert.equal(bEvent.ammo, 29);
  const room = ctx.game.rooms.get(alpha.code);
  assert.equal(room.players.get(charlie.you.id).hp, 100);
  assert.equal(room.players.get(alpha.you.id).stats.shots, 1);
  assert.equal(room.players.get(alpha.you.id).stats.hits, 0);

  // Headshot: 50, torso: 25, legs: 15, torso: 25 => 115 total, elimination.
  await sleep(150);
  let shotPromise = alpha.waitFor('combat:shot', (e) => e.hit && e.zone === 'head');
  let ack = await fire(alpha, bravo.you.id, 'head');
  assert.equal(ack.ok, true);
  assert.equal(ack.damage, 50);
  let evt = await shotPromise;
  assert.equal(evt.targetHp, 50);
  assert.equal(evt.ammo, 28);

  await sleep(150);
  shotPromise = alpha.waitFor('combat:shot', (e) => e.hit && e.zone === 'torso');
  ack = await fire(alpha, bravo.you.id, 'torso');
  assert.equal(ack.damage, 25);
  evt = await shotPromise;
  assert.equal(evt.targetHp, 25);
  await sleep(150);
  ack = await fire(alpha, bravo.you.id, 'legs');
  assert.equal(ack.damage, 15);
  await sleep(150);
  const ended = alpha.waitFor('match:ended');
  const killShot = alpha.waitFor('combat:shot', (e) => e.killed);
  ack = await fire(alpha, bravo.you.id, 'torso');
  assert.equal(ack.killed, true);
  assert.equal(ack.targetHp, 0);
  const killEvt = await killShot;
  assert.equal(killEvt.targetHp, 0);
  assert.equal(killEvt.targetAlive, false);
  // Two blue players, so one elimination does not end the match yet.
  assert.equal(ctx.game.rooms.get(alpha.code).phase, 'playing');

  // Eliminated players cannot fire.
  const deadShot = await fire(bravo, alpha.you.id, 'head');
  assert.equal(deadShot.ok, false);
  assert.equal(deadShot.error.code, 'ELIMINATED');

  // Reload lifecycle.
  const reloaded = alpha.waitFor('combat:reloaded', (e) => e.playerId === alpha.you.id, 3500);
  const reloadAck = await alpha.emit('weapon:reload', {});
  assert.equal(reloadAck.ok, true);
  const tooSoon = await fire(alpha, delta.you.id, 'head');
  assert.equal(tooSoon.error.code, 'RELOADING');
  const refill = await reloaded;
  assert.equal(refill.ammo, 30);

  // Switch to DMR (8 rounds) and finish Delta.
  await sleep(150);
  const weaponAck = await alpha.emit('weapon:switch', { weaponId: 'dmr' });
  assert.equal(weaponAck.ok, true);
  assert.equal(weaponAck.ammo, 8);
  const endedPromise = alpha.waitFor('match:ended');
  await fire(alpha, delta.you.id, 'torso');
  await sleep(600);
  ack = await fire(alpha, delta.you.id, 'head');
  assert.equal(ack.killed, true, JSON.stringify(ack));
  const results = await endedPromise;
  assert.equal(results.mode, 'team');
  assert.equal(results.winnerTeam, 'red');
  assert.equal(results.winnerId, null);
  assert.equal(results.mvpId, alpha.you.id);
  const top = results.rankings[0];
  assert.equal(top.name, 'Alpha');
  assert.equal(top.kills, 2);
  assert.equal(top.headshots, 2);
  assert.equal(top.isWinner, true);
  assert.equal(results.teamSummary.red.survivors, 2);
  assert.equal(results.teamSummary.blue.survivors, 0);

  // Firing while results are shown is rejected.
  const afterEnd = await fire(delta, alpha.you.id, 'head');
  assert.equal(afterEnd.ok, false);

  // Host returns everyone to the lobby; health and stats reset.
  const lobbySync = delta.waitFor('state:sync', (s) => s.phase === 'lobby');
  const lobbyAck = await alpha.emit('match:returnToLobby', {});
  assert.equal(lobbyAck.ok, true);
  const lobby = await lobbySync;
  assert.ok(lobby.players.every((p) => p.hp === 100 && p.alive && p.stats.kills === 0 && p.ready === false));
});

test('free-for-all, pause/resume, host end, map timer and host migration', async (t) => {
  const ctx = await startServer(t);
  const alpha = await createRoom(ctx, 'Alpha');
  const bravo = await joinRoom(ctx, alpha.code, 'Bravo');
  const charlie = await joinRoom(ctx, alpha.code, 'Charlie');

  let sync = bravo.waitFor('state:sync', (s) => s.phase === 'lobby' && s.settings.mode === 'ffa');
  let ack = await alpha.emit('room:updateSettings', { mode: 'ffa', durationMs: 400 });
  assert.equal(ack.ok, true);
  let state = await sync;
  assert.equal(state.settings.mode, 'ffa');

  const started = bravo.waitFor('state:sync', (s) => s.phase === 'playing');
  ack = await alpha.emit('match:start', {});
  assert.equal(ack.ok, true);
  state = await started;

  // Pause freezes combat.
  const paused = bravo.waitFor('match:paused');
  ack = await alpha.emit('match:pause', {});
  assert.equal(ack.ok, true);
  await paused;
  let blocked = await fire(alpha, bravo.you.id, 'head');
  assert.equal(blocked.error.code, 'MATCH_PAUSED');
  const resumedByGuest = await bravo.emit('match:resume', {});
  assert.equal(resumedByGuest.error.code, 'NOT_HOST');
  const resumed = bravo.waitFor('match:resumed');
  ack = await alpha.emit('match:resume', {});
  assert.equal(ack.ok, true);
  await resumed;

  // Wait for the server-authoritative round timer to expire.
  const timedOut = await bravo.waitFor('match:ended', null, 2500);
  assert.equal(timedOut.reason, 'time');
  // Three players all survived with zero score: earliest joined ranks first.
  assert.equal(timedOut.winnerId, alpha.you.id);
  assert.equal(timedOut.mode, 'ffa');

  // Return to lobby; switch back to team battle for the host-end flow.
  sync = alpha.waitFor('state:sync', (s) => s.phase === 'lobby');
  ack = await alpha.emit('match:returnToLobby', {});
  assert.equal(ack.ok, true);
  await sync;
  sync = alpha.waitFor('state:sync', (s) => s.settings.mode === 'team');
  ack = await alpha.emit('room:updateSettings', { mode: 'team', durationMs: 180000 });
  assert.equal(ack.ok, true);
  await sync;

  sync = charlie.waitFor('state:sync', (s) => s.phase === 'playing');
  ack = await alpha.emit('match:start', {});
  assert.equal(ack.ok, true);
  await sync;
  const endedByHost = charlie.waitFor('match:ended');
  const endAck = await alpha.emit('match:end', {});
  assert.equal(endAck.ok, true);
  const hostResults = await endedByHost;
  assert.equal(hostResults.reason, 'host');

  // Host migration after host disconnects past the grace period.
  alpha.socket.disconnect();
  const migrated = await bravo.waitFor('state:sync', (s) => s.hostId === bravo.you.id && !s.players.some((p) => p.id === alpha.you.id), 2000);
  assert.equal(migrated.players.some((p) => p.id === alpha.you.id), false);
  // Bravo (longest-connected remaining) is now host. Since we're in results,
  // the new host can return the room to the lobby.
  const lobbyBack = charlie.waitFor('state:sync', (s) => s.phase === 'lobby');
  ack = await bravo.emit('match:returnToLobby', {});
  assert.equal(ack.ok, true);
  const lobby = await lobbyBack;
  assert.equal(lobby.hostId, bravo.you.id);
});

test('rejoin preserves a lobby seat and rejected inputs are safe', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, 'Alpha');
  const guest = await connect(ctx);
  const joined = await guest.emit('room:join', { code: host.code, name: 'Bravo' });
  assert.equal(joined.ok, true);

  await host.emit('room:ping', {}); // drain
  // Wait for disconnect to be noticed, then reconnect within the grace period.
  await new Promise((resolve) => {
    host.socket.on('state:sync', (s) => {
      if (s.players.some((p) => p.name === 'Bravo' && p.connected === false)) resolve();
    });
    guest.socket.disconnect();
  });
  const revived = await connect(ctx);
  const res = await revived.emit('room:rejoin', {
    code: host.code,
    playerId: joined.you.id,
    token: joined.you.token,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const sync = await new Promise((resolve) => {
    host.socket.once('state:sync', resolve);
    revived.emit('room:setReady', { ready: true });
  });
  assert.equal(sync.players.find((p) => p.id === joined.you.id).connected, true);

  // Malformed payloads never crash the server.
  const malformed = await revived.emit('room:setTeam', { team: '<script>' });
  assert.equal(malformed.error.code, 'INVALID_TEAM');
  const badWeapon = await host.emit('weapon:switch', { weaponId: 'railgun' });
  assert.equal(badWeapon.error.code, 'NOT_PLAYING');
  const wrongToken = await connect(ctx);
  const badRejoin = await wrongToken.emit('room:rejoin', {
    code: host.code,
    playerId: joined.you.id,
    token: 'deadbeef'.repeat(8),
  });
  assert.equal(badRejoin.error.code, 'SESSION_EXPIRED');
});

test('engine snapshot restores a live match for the browser-hosted P2P build and rejects junk', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, 'Alpha');
  const guest = await joinRoom(ctx, host.code, 'Bravo');
  const started = await host.emit('match:start', {});
  assert.equal(started.ok, true);

  const hit = await fire(guest, host.you.id, 'head', 0.9);
  assert.equal(hit.hit, true);
  assert.equal(hit.targetHp, 50);
  const reload = await guest.emit('weapon:reload', {});
  assert.equal(reload.ok, true);
  assert.equal(reload.durationMs, 1800);

  // Simulate the host page saving its room to localStorage and being reloaded.
  const snapshot = JSON.parse(JSON.stringify(ctx.game.exportSnapshot()));
  assert.equal(snapshot.v, 1);
  assert.equal(snapshot.rooms.length, 1);
  assert.equal(snapshot.rooms[0].code, host.code);
  assert.equal(snapshot.rooms[0].players.length, 2);
  assert.equal(snapshot.rooms[0].players.find((p) => p.id === host.you.id).hp, 50);

  const ctx2 = await startServer(t, { snapshot });
  const host2 = await connect(ctx2);
  const rejoinedHost = await host2.emit('room:rejoin', {
    code: host.code,
    playerId: host.you.id,
    token: host.you.token,
  });
  assert.equal(rejoinedHost.ok, true, JSON.stringify(rejoinedHost));
  assert.equal(rejoinedHost.room.phase, 'playing');
  assert.equal(rejoinedHost.room.round, 1);
  assert.equal(rejoinedHost.room.hostId, host.you.id);
  assert.equal(rejoinedHost.room.match.endsAt, snapshot.rooms[0].match.endsAt);
  const hostView = rejoinedHost.room.players.find((p) => p.id === host.you.id);
  assert.equal(hostView.hp, 50);
  assert.equal(hostView.isHost, true);

  // Pending reloads are rescheduled and complete on the restored host.
  const guest2 = await connect(ctx2);
  const reloaded = guest2.waitFor('combat:reloaded', (d) => d.playerId === guest.you.id, 4000);
  const rejoinedGuest = await guest2.emit('room:rejoin', {
    code: host.code,
    playerId: guest.you.id,
    token: guest.you.token,
  });
  assert.equal(rejoinedGuest.ok, true, JSON.stringify(rejoinedGuest));
  const reloadDone = await reloaded;
  assert.equal(reloadDone.ammo, 30);
  // The restored match is fully playable: firing after the reload consumes from the full magazine.
  await sleep(160);
  const shot = await fire(guest2, host.you.id, 'torso', 0.9);
  assert.equal(shot.ok, true, JSON.stringify(shot));
  assert.equal(shot.ammo, 29);
  assert.equal(shot.targetHp, 25);

  // Tampered / malformed snapshots never crash and are safely normalised.
  const ctx3 = await startServer(t, {
    snapshot: {
      v: 1,
      rooms: [
        null,
        { code: 'bad' },
        { code: 'ABC234', players: [] },
        {
          code: 'DEF567',
          phase: 'playing',
          match: null,
          round: 'lots',
          settings: { mode: 'weird', maxPlayers: 999, durationMs: 1, friendlyFire: 'yes' },
          players: [{ id: 'x1', name: 'Ghost', connected: true, joinedAt: 1 }],
        },
      ],
    },
  });
  assert.equal(ctx3.game.rooms.size, 1);
  const normalised = ctx3.game.rooms.get('DEF567');
  assert.equal(normalised.phase, 'lobby');
  assert.equal(normalised.hostId, 'x1');
  assert.equal(normalised.round, 0);
  assert.equal(normalised.settings.mode, 'team');
  assert.equal(normalised.settings.maxPlayers, 15);
  assert.equal(normalised.settings.friendlyFire, true);
  assert.equal(normalised.players.get('x1').hp, undefined);
});
