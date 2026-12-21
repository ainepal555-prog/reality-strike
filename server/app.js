'use strict';

const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { createGameServer } = require('./game');
const { WEAPONS, LIMITS, DEFAULT_WEAPON } = require('./weapons');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function pickLanIp() {
  const os = require('os');
  const candidates = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) candidates.push(net.address);
    }
  }
  const preferred = candidates.find((ip) => ip.startsWith('192.168.')) ||
    candidates.find((ip) => ip.startsWith('10.')) ||
    candidates.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip));
  return preferred || candidates[0] || null;
}

/**
 * Express app + Socket.IO attachment. Kept separate from index.js so tests can
 * boot an isolated server on an ephemeral port.
 */
function createRealtime(options = {}) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    next();
  });

  let game = null;
  let ioRef = null;

  app.get('/api/health', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      name: 'REALITY STRIKE',
      time: Date.now(),
      ...(game ? game.getStats() : { rooms: 0, players: 0 }),
    });
  });

  app.get('/api/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      weapons: WEAPONS,
      defaultWeapon: DEFAULT_WEAPON,
      limits: LIMITS,
    });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const room = game && game.rooms.get(code);
    res.setHeader('Cache-Control', 'no-store');
    if (!room) {
      res.status(404).json({ ok: false, error: 'ROOM_NOT_FOUND' });
      return;
    }
    res.json({
      ok: true,
      room: {
        code: room.code,
        phase: room.phase,
        players: room.players.size,
        maxPlayers: room.settings.maxPlayers,
        mode: room.settings.mode,
      },
    });
  });

  // Static assets. Code and markup are revalidated on every load so a running
  // server picks up changes; heavy vendor files may be cached.
  const staticMiddleware = express.static(PUBLIC_DIR, {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css') {
        res.setHeader('Cache-Control', 'no-cache');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
      if (ext === '.wasm') res.setHeader('Content-Type', 'application/wasm');
      if (ext === '.task') res.setHeader('Content-Type', 'application/octet-stream');
    },
  });
  app.use(staticMiddleware);

  app.use('/api', (req, res) => {
    res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  });

  // Single-page app fallback for room invite links.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.includes('.')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[express]', err.message);
    if (res.headersSent) return;
    res.status(500).json({ ok: false, error: 'SERVER_ERROR' });
  });

  function attach(httpServer) {
    if (ioRef) {
      // Attach the existing Socket.IO server to an additional HTTP(S) listener
      // (the LAN HTTPS listener) so both share one authoritative game engine.
      ioRef.attach(httpServer);
      return { io: ioRef, game };
    }
    const io = new Server(httpServer, {
      cors: { origin: true, credentials: true },
      maxHttpBufferSize: 16 * 1024,
      pingInterval: 10000,
      pingTimeout: 8000,
      serveClient: true,
    });
    game = createGameServer(io, {
      fallbackJoinBase: options.fallbackJoinBase || 'http://localhost:3000',
      lanIp: options.lanIp || null,
      httpsPort: options.httpsPort || null,
      disconnectGraceMs: options.disconnectGraceMs || 15000,
      allowedDurationsMs: options.allowedDurationsMs,
      snapshot: options.snapshot || null,
      log: options.verbose ? (...args) => console.log('[game]', ...args) : () => {},
    });
    ioRef = io;
    return { io, game };
  }

  return {
    app,
    attach,
    get io() {
      return ioRef;
    },
    get game() {
      return game;
    },
  };
}

module.exports = { createRealtime, pickLanIp, PUBLIC_DIR };
