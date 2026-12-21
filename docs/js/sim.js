/* ═══════════════════════════════════════════════════════════
   Simulation feed (TEST MODE).
   A synthetic room populated by stylized figures for the other
   connected players in the room — no bots, no fake opponents.
   Drag to pan the scene; the reticle stays fixed at screen centre.
   ═══════════════════════════════════════════════════════════ */

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

const TEAM_COLORS = { red: '#ff4d5e', blue: '#3da6ff', solo: '#ff7a3c' };

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function hexToRgba(hex, alpha) {
  const fallback = `rgba(255, 122, 60, ${alpha})`;
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return fallback;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export class SimTracker {
  constructor({ canvas, getAim }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.getAim = typeof getAim === 'function' ? getAim : () => ({ x: 0.5, y: 0.42 });
    this.running = false;
    this.combatants = [];
    this.mode = 'team';
    this.figures = [];
    this.layoutKey = '';
    this.worldW = 1;
    this.worldH = 1;
    this.panX = 0;
    this.panY = 0;
    this.W = 0;
    this.H = 0;
    this.dpr = 1;
    this.raf = 0;
    this.time = 0;
    this._frame = this._frame.bind(this);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.canvas.hidden = false;
    this._resize();
    if (!this.figures.length) this._rebuildLayout();
    this._centerPan();
    this.raf = requestAnimationFrame(this._frame);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.canvas.hidden = true;
  }

  /**
   * @param {Array} players other connected, alive players
   * @param {'team'|'ffa'} mode
   */
  setCombatants(players, mode = 'team') {
    const list = (players || [])
      .filter((p) => p && p.id)
      .map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        team: p.team,
        joinedAt: p.joinedAt || 0,
      }))
      .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || a.id.localeCompare(b.id));
    const key = list.map((p) => p.id).join('|');
    this.combatants = list;
    this.mode = mode;
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this._rebuildLayout();
      this._centerPan();
    }
  }

  _rebuildLayout() {
    const n = Math.max(1, this.combatants.length);
    const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(n * 1.3))));
    const rows = Math.ceil(n / cols);
    const marginX = 0.2;
    const marginY = 0.2;
    const tileW = 0.64; // viewport-width units
    const tileH = 0.48; // viewport-height units
    this.worldW = marginX * 2 + cols * tileW;
    this.worldH = marginY * 2 + rows * tileH;
    this.cols = cols;
    this.rows = rows;
    this.figures = this.combatants.map((p, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      return {
        ...p,
        cx: marginX + col * tileW + tileW / 2,
        feetY: marginY + row * tileH + tileH - 0.075,
        tileW,
        tileH,
        phase: (hashString(p.id) % 1000) / 1000 * Math.PI * 2,
        lean: ((hashString(`${p.id}-lean`) % 100) / 100 - 0.5) * 0.035,
      };
    });
  }

  _aim() {
    const a = this.getAim() || {};
    return {
      x: Number.isFinite(a.x) ? clamp(a.x, 0.05, 0.95) : 0.5,
      y: Number.isFinite(a.y) ? clamp(a.y, 0.05, 0.95) : 0.42,
    };
  }

  _centerPan() {
    const aim = this._aim();
    this.panX = this.worldW / 2 - aim.x;
    this.panY = this.worldH / 2 - aim.y;
    this._clampPan();
  }

  _clampPan() {
    const aim = this._aim();
    this.panX = clamp(this.panX, -aim.x, Math.max(-aim.x, this.worldW - aim.x));
    this.panY = clamp(this.panY, -aim.y, Math.max(-aim.y, this.worldH - aim.y));
  }

  /** Forward a drag delta in CSS pixels (content follows the finger). */
  panBy(dxPx, dyPx) {
    if (!this.running) return;
    this._resize();
    if (!this.W || !this.H) return;
    this.panX -= dxPx / this.W;
    this.panY -= dyPx / this.H;
    this._clampPan();
  }

  _resize() {
    const W = this.canvas.clientWidth || window.innerWidth || 1;
    const H = this.canvas.clientHeight || window.innerHeight || 1;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (W !== this.W || H !== this.H || dpr !== this.dpr) {
      this.W = W;
      this.H = H;
      this.dpr = dpr;
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
  }

  _figureHeight(f) {
    return Math.min(f.tileH * this.H * 0.76, f.tileW * this.W * 1.22);
  }

  _targetFor(f) {
    const W = this.W;
    const H = this.H;
    if (!W || !H) return null;
    const figH = this._figureHeight(f);
    // Figures are drawn in world space then shifted by the pan offset, so
    // the hit zones reported to the targeting system must use viewport
    // (post-pan) coordinates too.
    const cxPx = (f.cx - this.panX) * W;
    const topPx = (f.feetY - this.panY) * H - figH;
    const rect = (centerX, top, width, height) => ({
      x: (centerX - width / 2) / W,
      y: top / H,
      w: width / W,
      h: height / H,
    });
    const zones = {
      head: rect(cxPx, topPx, figH * 0.42, figH * 0.26),
      torso: rect(cxPx, topPx + figH * 0.24, figH * 0.7, figH * 0.38),
      legs: rect(cxPx, topPx + figH * 0.6, figH * 0.54, figH * 0.42),
    };
    return {
      trackId: `sim-${f.id}`,
      suggestedPlayerId: f.id,
      confidence: 0.99,
      synthetic: true,
      zones,
      bbox: rect(cxPx, topPx - figH * 0.02, figH * 0.7, figH * 1.06),
      anchor: { x: cxPx / W, y: topPx / H },
    };
  }

  getTargets() {
    if (!this.running) return [];
    if (!this.W || !this.H) this._resize();
    const out = [];
    for (const f of this.figures) {
      const target = this._targetFor(f);
      if (target) out.push(target);
    }
    return out;
  }

  _frame(ts) {
    if (!this.running) return;
    this._resize();
    this.time = ts / 1000;
    this._draw();
    this.raf = requestAnimationFrame(this._frame);
  }

  _draw() {
    const ctx = this.ctx;
    const W = this.W;
    const H = this.H;
    if (!ctx || !W || !H) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.translate(-this.panX * W, -this.panY * H);

    const worldPX = this.worldW * W;
    const worldPY = this.worldH * H;
    const padX = W * 0.6;
    const padY = H * 0.55;

    // Base backdrop extended beyond the world so edge-panning never shows gaps.
    const baseGrad = ctx.createLinearGradient(0, -padY, 0, worldPY + padY);
    baseGrad.addColorStop(0, '#152530');
    baseGrad.addColorStop(0.45, '#0e1a22');
    baseGrad.addColorStop(1, '#070c10');
    ctx.fillStyle = baseGrad;
    ctx.fillRect(-padX, -padY, worldPX + padX * 2, worldPY + padY * 2);

    // Warm key light + cool fill light.
    const glow = ctx.createRadialGradient(W * 0.2, H * 0.05, 10, W * 0.2, H * 0.05, Math.max(W, H) * 1.05);
    glow.addColorStop(0, 'rgba(255, 150, 80, 0.26)');
    glow.addColorStop(0.45, 'rgba(255, 120, 50, 0.06)');
    glow.addColorStop(1, 'rgba(255, 120, 50, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(-padX, -padY, worldPX + padX * 2, worldPY + padY * 2);

    this._drawRoom(ctx, W, H, padX, padY);

    // Floor fade toward the bottom.
    const floorGrad = ctx.createLinearGradient(0, worldPY * 0.45, 0, worldPY + padY);
    floorGrad.addColorStop(0, 'rgba(4, 8, 11, 0)');
    floorGrad.addColorStop(1, 'rgba(3, 6, 9, 0.72)');
    ctx.fillStyle = floorGrad;
    ctx.fillRect(-padX, worldPY * 0.45, worldPX + padX * 2, worldPY * 0.55 + padY);

    // Figures, back rows first.
    const sorted = [...this.figures].sort((a, b) => a.feetY - b.feetY);
    for (const f of sorted) this._drawFigure(ctx, f, W, H);

    // Soft vignette inside the simulated feed.
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const vig = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.max(W, H) * 0.72);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.42)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, W, H);
  }

  _drawRoom(ctx, W, H, padX, padY) {
    const tileWpx = 0.64 * W;
    const tileHpx = 0.48 * H;
    const cols = this.cols || 1;
    const rows = this.rows || 1;

    // Structural grid across the whole backdrop.
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(140, 175, 195, 0.055)';
    ctx.beginPath();
    for (let x = -padX; x <= (this.worldW * W) + padX; x += tileWpx / 2) {
      ctx.moveTo(x, -padY);
      ctx.lineTo(x, (this.worldH * H) + padY);
    }
    for (let y = -padY; y <= (this.worldH * H) + padY; y += tileHpx / 2) {
      ctx.moveTo(-padX, y);
      ctx.lineTo((this.worldW * W) + padX, y);
    }
    ctx.stroke();

    // Repeating hall cells: windows, pillars, crates.
    for (let r = -1; r <= rows; r += 1) {
      for (let c = -1; c <= cols; c += 1) {
        const x0 = (0.2 + c * 0.64) * W;
        const y0 = (0.2 + r * 0.48) * H;
        const seed = hashString(`cell-${c}-${r}`);
        const w = tileWpx * 0.86;
        const h = tileHpx * 0.86;

        // Wall panel
        const panel = ctx.createLinearGradient(x0, y0, x0 + w, y0 + h);
        panel.addColorStop(0, r % 2 === 0 ? 'rgba(28, 44, 55, 0.52)' : 'rgba(22, 36, 46, 0.5)');
        panel.addColorStop(1, 'rgba(10, 17, 22, 0.5)');
        ctx.fillStyle = panel;
        ctx.strokeStyle = 'rgba(160, 195, 210, 0.08)';
        ctx.lineWidth = 1;
        this._roundRect(ctx, x0, y0, w, h, Math.min(W, H) * 0.024);
        ctx.fill();
        ctx.stroke();

        // Tall window with night sky + city lights
        const winW = w * 0.42;
        const winH = h * 0.56;
        const wx = x0 + (c % 2 === 0 ? w * 0.1 : w * 0.48);
        const wy = y0 + h * 0.1;
        const sky = ctx.createLinearGradient(wx, wy, wx, wy + winH);
        if ((seed + r + c) % 3 === 0) {
          sky.addColorStop(0, '#3a2a2e');
          sky.addColorStop(0.55, '#222a36');
          sky.addColorStop(1, '#101923');
        } else {
          sky.addColorStop(0, '#1a3348');
          sky.addColorStop(0.6, '#152436');
          sky.addColorStop(1, '#0b141f');
        }
        ctx.fillStyle = sky;
        this._roundRect(ctx, wx, wy, winW, winH, Math.min(W, H) * 0.014);
        ctx.fill();
        ctx.strokeStyle = 'rgba(180, 210, 225, 0.2)';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Window mullions
        ctx.strokeStyle = 'rgba(8, 14, 19, 0.85)';
        ctx.lineWidth = Math.max(2, W * 0.008);
        ctx.beginPath();
        ctx.moveTo(wx + winW / 2, wy);
        ctx.lineTo(wx + winW / 2, wy + winH);
        ctx.moveTo(wx, wy + winH * 0.5);
        ctx.lineTo(wx + winW, wy + winH * 0.5);
        ctx.stroke();

        // Distant lit windows
        ctx.fillStyle = ((seed >> 3) % 2 === 0) ? 'rgba(255, 190, 120, 0.55)' : 'rgba(120, 200, 255, 0.45)';
        for (let k = 0; k < 4; k += 1) {
          const bx = wx + winW * (0.12 + ((seed >> (k * 2)) % 7) * 0.1);
          const by = wy + winH * (0.58 + ((seed >> (k * 3 + 1)) % 3) * 0.1);
          ctx.fillRect(bx, by, Math.max(2, winW * 0.055), Math.max(2, winH * 0.045));
        }

        // Neon strip + hazard marker
        if ((seed >> 5) % 3 === 0) {
          ctx.fillStyle = 'rgba(255, 120, 52, 0.75)';
          ctx.fillRect(wx + winW * 0.12, wy + winH + h * 0.035, winW * 0.76, Math.max(2, H * 0.004));
        }

        // Crate or barrel scenery in the lower corner
        const crateW = w * 0.24;
        const crateH = h * 0.26;
        if ((seed >> 7) % 2 === 0) {
          const bx = x0 + w * 0.68;
          const by = y0 + h * 0.66;
          const crate = ctx.createLinearGradient(bx, by, bx, by + crateH);
          crate.addColorStop(0, '#243640');
          crate.addColorStop(1, '#101a21');
          ctx.fillStyle = crate;
          this._roundRect(ctx, bx, by, crateW, crateH, Math.min(W, H) * 0.01);
          ctx.fill();
          ctx.strokeStyle = 'rgba(170, 200, 215, 0.16)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(bx, by + crateH * 0.32);
          ctx.lineTo(bx + crateW, by + crateH * 0.32);
          ctx.stroke();
        } else {
          const bx = x0 + w * 0.74;
          const by = y0 + h * 0.72;
          ctx.fillStyle = 'rgba(22, 34, 42, 0.9)';
          this._roundRect(ctx, bx, by, w * 0.14, h * 0.2, Math.min(W, H) * 0.012);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255, 140, 70, 0.3)';
          ctx.stroke();
        }
      }
    }
  }

  _drawFigure(ctx, f, W, H) {
    const figH = this._figureHeight(f);
    if (figH < 20) return;
    const u = figH;
    const cx = f.cx * W;
    const feetPx = f.feetY * H;
    const bob = Math.sin(this.time * 1.35 + f.phase) * 0.006 * u;
    const teamColor = this.mode === 'ffa' ? TEAM_COLORS.solo : TEAM_COLORS[f.team] || TEAM_COLORS.solo;

    ctx.save();

    // Ground shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
    ctx.beginPath();
    ctx.ellipse(cx, feetPx + 0.004 * u, 0.27 * u, 0.055 * u, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(cx, feetPx - u + bob);
    ctx.rotate(f.lean * 0.35);

    const limb = (points, width, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      points.forEach(([x, y], i) => {
        if (i === 0) ctx.moveTo(x * u, y * u);
        else ctx.lineTo(x * u, y * u);
      });
      ctx.stroke();
    };

    // Legs
    limb([[-0.055, 0.6], [-0.1, 0.79], [-0.12, 0.985]], u * 0.102, '#121b22');
    limb([[0.055, 0.6], [0.1, 0.79], [0.12, 0.985]], u * 0.102, '#16212a');
    limb([[-0.1, 0.795], [-0.118, 0.975]], u * 0.022, hexToRgba(f.color, 0.42));
    limb([[0.1, 0.795], [0.118, 0.975]], u * 0.022, hexToRgba(f.color, 0.42));
    // Knee pads + boots
    ctx.fillStyle = '#0c141a';
    this._roundRect(ctx, -0.172 * u, 0.955 * u, 0.105 * u, 0.058 * u, 0.02 * u);
    ctx.fill();
    this._roundRect(ctx, 0.067 * u, 0.955 * u, 0.105 * u, 0.058 * u, 0.02 * u);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.beginPath();
    ctx.arc(-0.1 * u, 0.79 * u, 0.026 * u, 0, Math.PI * 2);
    ctx.arc(0.1 * u, 0.79 * u, 0.026 * u, 0, Math.PI * 2);
    ctx.fill();

    // Backpack silhouette behind torso
    ctx.fillStyle = '#0e161c';
    this._roundRect(ctx, -0.115 * u, 0.31 * u, 0.23 * u, 0.24 * u, 0.045 * u);
    ctx.fill();

    // Torso
    const torso = ctx.createLinearGradient(0, 0.27 * u, 0, 0.63 * u);
    torso.addColorStop(0, '#33434f');
    torso.addColorStop(0.55, '#1d2832');
    torso.addColorStop(1, '#111920');
    ctx.fillStyle = torso;
    ctx.beginPath();
    ctx.moveTo(-0.145 * u, 0.275 * u);
    ctx.quadraticCurveTo(-0.225 * u, 0.29 * u, -0.215 * u, 0.355 * u);
    ctx.lineTo(-0.14 * u, 0.61 * u);
    ctx.quadraticCurveTo(0, 0.65 * u, 0.14 * u, 0.61 * u);
    ctx.lineTo(0.215 * u, 0.355 * u);
    ctx.quadraticCurveTo(0.225 * u, 0.29 * u, 0.145 * u, 0.275 * u);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(190, 220, 235, 0.14)';
    ctx.lineWidth = Math.max(1, u * 0.007);
    ctx.stroke();

    // Team vest
    const vest = ctx.createLinearGradient(0, 0.32 * u, 0, 0.56 * u);
    vest.addColorStop(0, hexToRgba(teamColor, 0.72));
    vest.addColorStop(1, hexToRgba(teamColor, 0.26));
    ctx.fillStyle = vest;
    this._roundRect(ctx, -0.135 * u, 0.325 * u, 0.27 * u, 0.215 * u, 0.034 * u);
    ctx.fill();
    ctx.strokeStyle = hexToRgba(teamColor, 0.65);
    ctx.lineWidth = Math.max(1, u * 0.008);
    ctx.stroke();
    // Plate carrier pouches
    ctx.fillStyle = 'rgba(8, 13, 18, 0.55)';
    ctx.fillRect(-0.1 * u, 0.46 * u, 0.06 * u, 0.06 * u);
    ctx.fillRect(-0.025 * u, 0.46 * u, 0.06 * u, 0.06 * u);
    ctx.fillRect(0.05 * u, 0.46 * u, 0.06 * u, 0.06 * u);
    // Chest beacon in operator colour
    ctx.save();
    ctx.shadowColor = f.color || teamColor;
    ctx.shadowBlur = u * 0.055;
    ctx.fillStyle = f.color || '#ffffff';
    ctx.beginPath();
    ctx.arc(0.07 * u, 0.375 * u, 0.018 * u, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Arms holding the virtual rifle across the chest
    limb([[-0.205, 0.335], [-0.255, 0.47], [-0.09, 0.44]], u * 0.078, '#1a2530');
    limb([[0.205, 0.335], [0.25, 0.485], [0.075, 0.47]], u * 0.078, '#22303c');
    // Shoulder pads
    ctx.fillStyle = 'rgba(12, 19, 25, 0.9)';
    ctx.beginPath();
    ctx.ellipse(-0.2 * u, 0.325 * u, 0.052 * u, 0.045 * u, -0.3, 0, Math.PI * 2);
    ctx.ellipse(0.2 * u, 0.325 * u, 0.052 * u, 0.045 * u, 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = hexToRgba(teamColor, 0.85);
    ctx.fillRect(-0.235 * u, 0.35 * u, 0.048 * u, 0.018 * u);
    ctx.fillRect(0.187 * u, 0.35 * u, 0.048 * u, 0.018 * u);

    // Virtual rifle silhouette
    ctx.save();
    ctx.translate(0, 0.442 * u);
    ctx.rotate(-0.36);
    ctx.fillStyle = '#070b0e';
    this._roundRect(ctx, -0.235 * u, -0.03 * u, 0.46 * u, 0.056 * u, 0.014 * u);
    ctx.fill();
    ctx.fillStyle = '#1a232b';
    ctx.fillRect(-0.03 * u, 0.02 * u, 0.055 * u, 0.105 * u); // magazine
    ctx.fillRect(0.14 * u, -0.055 * u, 0.075 * u, 0.028 * u); // sight
    this._roundRect(ctx, -0.31 * u, -0.024 * u, 0.09 * u, 0.044 * u, 0.012 * u); // stock
    ctx.fill();
    ctx.fillStyle = '#ff8a45';
    ctx.fillRect(0.222 * u, -0.014 * u, 0.03 * u, 0.022 * u); // muzzle accent
    ctx.restore();

    // Neck
    ctx.fillStyle = '#1a232b';
    this._roundRect(ctx, -0.045 * u, 0.235 * u, 0.09 * u, 0.075 * u, 0.025 * u);
    ctx.fill();

    // Head + helmet
    const headCy = 0.135 * u;
    ctx.fillStyle = '#2f3b45';
    ctx.beginPath();
    ctx.ellipse(0, headCy, 0.098 * u, 0.112 * u, 0, 0, Math.PI * 2);
    ctx.fill();
    // Helmet shell
    const helmet = ctx.createLinearGradient(0, 0.015 * u, 0, 0.14 * u);
    helmet.addColorStop(0, '#3b4a56');
    helmet.addColorStop(1, '#19232c');
    ctx.fillStyle = helmet;
    ctx.beginPath();
    ctx.ellipse(0, headCy - 0.004 * u, 0.108 * u, 0.108 * u, 0, Math.PI * 1.02, Math.PI * -0.02);
    ctx.quadraticCurveTo(0.07 * u, 0.095 * u, 0, 0.098 * u);
    ctx.quadraticCurveTo(-0.07 * u, 0.095 * u, -0.108 * u, headCy - 0.004 * u);
    ctx.fill();
    ctx.strokeStyle = hexToRgba(teamColor, 0.7);
    ctx.lineWidth = Math.max(1, u * 0.011);
    ctx.beginPath();
    ctx.ellipse(0, headCy - 0.004 * u, 0.108 * u, 0.108 * u, 0, Math.PI * 1.12, Math.PI * 1.88);
    ctx.stroke();
    // Visor
    ctx.save();
    ctx.shadowColor = f.color || teamColor;
    ctx.shadowBlur = u * 0.05;
    const visor = ctx.createLinearGradient(-0.08 * u, 0, 0.08 * u, 0);
    visor.addColorStop(0, 'rgba(8, 14, 19, 0.95)');
    visor.addColorStop(0.5, f.color || teamColor);
    visor.addColorStop(1, 'rgba(8, 14, 19, 0.95)');
    ctx.fillStyle = visor;
    this._roundRect(ctx, -0.078 * u, 0.112 * u, 0.156 * u, 0.044 * u, 0.022 * u);
    ctx.fill();
    ctx.restore();
    // Chin guard
    ctx.fillStyle = 'rgba(10, 16, 21, 0.8)';
    this._roundRect(ctx, -0.05 * u, 0.165 * u, 0.1 * u, 0.035 * u, 0.016 * u);
    ctx.fill();

    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }
}
