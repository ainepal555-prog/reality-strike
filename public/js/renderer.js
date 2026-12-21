/* ═══════════════════════════════════════════════════════════
   AR canvas renderer: target brackets, nameplates, hit zones,
   pose skeleton and combat visual effects.
   Draws above the camera/simulation feed and below the DOM HUD.
   ═══════════════════════════════════════════════════════════ */

const DISPLAY_FONT = "'Barlow Condensed', 'Arial Narrow', Impact, sans-serif";
const MONO_FONT = "'JetBrains Mono', Consolas, monospace";

const COLORS = {
  hostileTeam: '#ff5a4d',
  hostileFfa: '#ff7a3c',
  ally: '#45adff',
  unregistered: '#a4adb5',
  dead: '#7f8991',
  success: '#61e6a4',
  amber: '#ffc857',
  red: '#ff4d5e',
  blue: '#3da6ff',
  orange: '#ff6b2c',
};

const RELATION_LABELS = { enemy: 'HOSTILE', ally: 'ALLY', unregistered: 'UNREGISTERED', dead: 'ELIMINATED' };
const ZONE_LABELS = { head: 'HEAD', torso: 'TORSO', legs: 'LEGS' };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;

function rgba(hex, alpha) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return `rgba(255,255,255,${alpha})`;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function relationColor(relation, mode) {
  if (relation === 'unregistered') return COLORS.unregistered;
  if (relation === 'dead') return COLORS.dead;
  if (relation === 'ally') return COLORS.ally;
  return mode === 'ffa' ? COLORS.hostileFfa : COLORS.hostileTeam;
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = String(text);
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1);
  return `${out}…`;
}

function seeded(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

export class ArenaRenderer {
  constructor({ canvas, stage }) {
    this.canvas = canvas;
    this.stage = stage;
    this.ctx = canvas.getContext('2d');
    this.provider = null;
    this.running = false;
    this.raf = 0;
    this.W = 0;
    this.H = 0;
    this.dpr = 1;
    this.fx = [];
    this.nameplates = [];
    this.fxSeq = 1;
    this._frame = this._frame.bind(this);
  }

  start(provider) {
    this.provider = provider;
    if (this.running) return;
    this.running = true;
    this._resize();
    this.raf = requestAnimationFrame(this._frame);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.fx = [];
    this.nameplates = [];
    if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** Queue a visual effect. Coordinates are normalised to the stage. */
  addFx(effect) {
    if (!effect || !effect.type) return;
    const fx = { at: performance.now(), seed: this.fxSeq++, ...effect };
    if (fx.ttl == null) fx.ttl = 300;
    if (fx.delay == null) fx.delay = 0;
    this.fx.push(fx);
    if (this.fx.length > 80) this.fx.splice(0, this.fx.length - 80);
  }

  /** Returns the trackId of the nameplate under the given client coords. */
  hitNameplate(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    for (let i = this.nameplates.length - 1; i >= 0; i -= 1) {
      const p = this.nameplates[i];
      if (x >= p.x - 3 && x <= p.x + p.w + 3 && y >= p.y - 3 && y <= p.y + p.h + 3) return p.trackId;
    }
    return null;
  }

  _resize() {
    const W = this.stage.clientWidth || window.innerWidth || 1;
    const H = this.stage.clientHeight || window.innerHeight || 1;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (W !== this.W || H !== this.H || dpr !== this.dpr) {
      this.W = W;
      this.H = H;
      this.dpr = dpr;
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
  }

  _frame(ts) {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this._frame);
    this._resize();
    const ctx = this.ctx;
    const W = this.W;
    const H = this.H;
    if (!ctx || !W || !H) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    this.nameplates.length = 0;
    if (!this.provider) return;
    const frame = this.provider();
    if (!frame) return;
    const entries = Array.isArray(frame.entries) ? frame.entries : [];
    for (const entry of entries) {
      this._drawTarget(ctx, entry, frame, W, H);
    }
    this._drawFx(ctx, W, H);
  }

  /* ── Target overlay ────────────────────────────────────── */

  _drawTarget(ctx, entry, frame, W, H) {
    if (!entry || !entry.bbox || !entry.zones) return;
    const mode = frame.mode || 'team';
    const rel = entry.relation || 'unregistered';
    const color = relationColor(rel, mode);
    const bbox = entry.bbox;
    const bx = bbox.x * W;
    const by = bbox.y * H;
    const bw = bbox.w * W;
    const bh = bbox.h * H;
    if (bw < 6 || bh < 10) return;
    const pad = 5;
    const left = bx - pad;
    const top = by - pad;
    const right = bx + bw + pad;
    const bottom = by + bh + pad;
    const locked = frame.lockedTrackId === entry.trackId;
    const dim = rel === 'dead';
    const ghost = rel === 'unregistered';
    const baseAlpha = dim ? 0.52 : ghost ? 0.85 : 1;
    const conf = clamp(Number(entry.confidence) || 0, 0, 1);
    const synthetic = !!entry.synthetic;
    const showAllZones = !!frame.settings?.showZones;
    const alphaJitter = 1;

    ctx.save();
    ctx.globalAlpha = baseAlpha * alphaJitter;

    // Skeleton (optional)
    if (frame.settings?.showSkeleton && entry.landmarks) {
      this._drawSkeleton(ctx, entry.landmarks, color, W, H, rel === 'dead' || ghost ? 0.35 : 0.6);
    }

    // Zone overlays
    const zones = entry.zones;
    if (showAllZones || locked) {
      const zoneAlpha = ghost || dim ? 0.55 : 1;
      this._drawZone(ctx, zones.legs, 'legs', color, { W, H, alpha: zoneAlpha, weapon: frame.weapon });
      this._drawZone(ctx, zones.torso, 'torso', color, { W, H, alpha: zoneAlpha, weapon: frame.weapon });
      this._drawZone(ctx, zones.head, 'head', color, { W, H, alpha: zoneAlpha, weapon: frame.weapon });
      if ((locked || showAllZones) && !ghost && !dim) {
        this._drawZoneLabels(ctx, zones, frame.weapon, conf, synthetic, W, H, locked);
      }
    }

    // Hit-area brackets
    const bracketLen = clamp(Math.min(bw, bh) * 0.2, 10, 25) + (locked ? 3 : 0);
    ctx.strokeStyle = color;
    ctx.lineWidth = locked ? 2.6 : ghost || dim ? 1.6 : 2;
    ctx.lineCap = 'square';
    ctx.shadowColor = color;
    ctx.shadowBlur = locked ? 12 : ghost || dim ? 0 : 7;
    if (ghost || dim) ctx.setLineDash([5, 4]);
    const corners = [
      [left, top, 1, 1],
      [right, top, -1, 1],
      [left, bottom, 1, -1],
      [right, bottom, -1, -1],
    ];
    ctx.beginPath();
    for (const [cx, cy, sx, sy] of corners) {
      ctx.moveTo(cx + sx * bracketLen, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * bracketLen);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.shadowBlur = 0;

    // Locked frame halo
    if (locked && !ghost && !dim) {
      ctx.fillStyle = rgba(color, 0.055);
      roundRect(ctx, left, top, right - left, bottom - top, 4);
      ctx.fill();
    }

    // Confidence pips (top-left above the brackets)
    if (!synthetic) {
      const lit = conf >= 0.72 ? 3 : conf >= 0.45 ? 2 : 1;
      const px = left + 1;
      const py = top - 11;
      for (let i = 0; i < 3; i += 1) {
        const hBar = 4 + i * 2.6;
        ctx.fillStyle = i < lit ? rgba(color, 0.95) : 'rgba(255,255,255,0.22)';
        ctx.fillRect(px + i * 5, py + (8 - hBar), 3, hBar);
      }
    }

    // Nameplate
    this._drawNameplate(ctx, entry, frame, { left, top, right, bottom, bw, bh, color, rel, mode, conf, synthetic, W, H, dim, ghost });

    ctx.restore();
  }

  _drawSkeleton(ctx, points, color, W, H, alpha) {
    const links = [
      [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
      [11, 23], [12, 24], [23, 24],
      [23, 25], [25, 27], [24, 26], [26, 28],
      [7, 0], [8, 0],
    ];
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const [a, b] of links) {
      const pa = points[a];
      const pb = points[b];
      if (!pa || !pb) continue;
      ctx.moveTo(pa.x * W, pa.y * H);
      ctx.lineTo(pb.x * W, pb.y * H);
    }
    ctx.stroke();
    ctx.fillStyle = color;
    for (const key of Object.keys(points)) {
      const p = points[key];
      if (!p) continue;
      ctx.beginPath();
      ctx.arc(p.x * W, p.y * H, 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  _drawZone(ctx, rect, zone, fallbackColor, { W, H, alpha, weapon }) {
    if (!rect) return;
    const x = rect.x * W;
    const y = rect.y * H;
    const w = rect.w * W;
    const h = rect.h * H;
    if (w < 2 || h < 2) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    const styles = {
      head: { stroke: '#ff9a5a', fill: 'rgba(255, 107, 44, 0.115)', dash: [] },
      torso: { stroke: 'rgba(235, 240, 244, 0.48)', fill: 'rgba(255, 255, 255, 0.035)', dash: [5, 4] },
      legs: { stroke: 'rgba(255, 200, 87, 0.55)', fill: 'rgba(255, 200, 87, 0.04)', dash: [3, 4] },
    };
    const st = styles[zone] || styles.torso;
    ctx.fillStyle = st.fill;
    roundRect(ctx, x, y, w, h, zone === 'head' ? 5 : 3);
    ctx.fill();
    ctx.strokeStyle = st.stroke;
    ctx.lineWidth = zone === 'head' ? 1.4 : 1;
    ctx.setLineDash(st.dash);
    ctx.stroke();
    ctx.setLineDash([]);
    // Corner tick marks in each zone corner
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 1;
    const t = Math.min(6, w * 0.18, h * 0.18);
    ctx.beginPath();
    ctx.moveTo(x, y + t); ctx.lineTo(x, y); ctx.lineTo(x + t, y);
    ctx.moveTo(x + w - t, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + t);
    ctx.moveTo(x, y + h - t); ctx.lineTo(x, y + h); ctx.lineTo(x + t, y + h);
    ctx.moveTo(x + w - t, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - t);
    ctx.stroke();
    ctx.restore();
    void fallbackColor;
    void weapon;
  }

  _drawZoneLabels(ctx, zones, weapon, conf, synthetic, W, H, locked) {
    const damage = weapon?.damage || { head: 50, torso: 25, legs: 15 };
    const styles = {
      head: { color: '#ffd2b4', border: 'rgba(255, 140, 86, 0.6)', bg: 'rgba(28, 12, 5, 0.84)' },
      torso: { color: '#e9edf0', border: 'rgba(255, 255, 255, 0.2)', bg: 'rgba(8, 13, 17, 0.82)' },
      legs: { color: '#ffe1ab', border: 'rgba(255, 200, 87, 0.34)', bg: 'rgba(20, 15, 6, 0.84)' },
    };
    ctx.save();
    ctx.font = `700 8px ${MONO_FONT}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const zone of ['head', 'torso', 'legs']) {
      const rect = zones[zone];
      if (!rect) continue;
      const x = rect.x * W;
      const y = rect.y * H;
      const w = rect.w * W;
      const h = rect.h * H;
      if (w < 26 || h < 14) continue;
      const st = styles[zone];
      const pct = synthetic ? '' : ` · ${Math.round(conf * 100)}%`;
      const text = `${ZONE_LABELS[zone]} +${damage[zone]}${zone === 'head' && locked ? ' ★' : ''}${pct}`;
      const tw = ctx.measureText(text).width;
      const px = clamp(x + 4, 4, W - tw - 12);
      const py = clamp(y + 4, 4, H - 18);
      ctx.fillStyle = st.bg;
      roundRect(ctx, px, py, tw + 10, 14, 3);
      ctx.fill();
      ctx.strokeStyle = st.border;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = st.color;
      ctx.fillText(text, px + 5, py + 7.6);
    }
    ctx.restore();
  }

  _drawNameplate(ctx, entry, frame, info) {
    const { left, top, right, color, rel, mode, conf, synthetic, W, H, dim, ghost } = info;
    const player = entry.player;
    const name = String(player?.name || 'UNREGISTERED').toUpperCase();
    const isFfa = mode === 'ffa';
    const teamName = player?.team ? `${player.team.toUpperCase()} TEAM` : '';
    let sub;
    if (rel === 'unregistered') sub = 'NOT A TARGET · TAP TO ASSIGN';
    else if (rel === 'dead') sub = isFfa ? 'ELIMINATED' : `ELIMINATED · ${teamName}`;
    else if (rel === 'ally') sub = `ALLY · ${teamName}`;
    else if (!synthetic && conf < 0.45) sub = isFfa ? 'HOSTILE · LOW CONFIDENCE' : `HOSTILE · LOW CONFIDENCE`;
    else sub = isFfa ? 'HOSTILE · FREE-FOR-ALL' : `HOSTILE · ${teamName}`;

    const nameFont = `700 15px ${DISPLAY_FONT}`;
    const subFont = `600 7px ${MONO_FONT}`;
    ctx.save();
    ctx.font = nameFont;
    const nameW = Math.min(ctx.measureText(name).width, 138);
    ctx.font = subFont;
    const subW = Math.min(ctx.measureText(sub).width, 156);
    const maxPlateW = Math.min(204, W - 12);
    const plateW = Math.round(clamp(38 + Math.max(nameW, subW) + 22, 126, maxPlateW));
    const plateH = 40;
    const centerX = (left + right) / 2;
    const plateX = clamp(centerX - plateW / 2, 6, W - plateW - 6);
    const minTop = H > W ? 86 : 68;
    let plateY = top - plateH - 15;
    if (plateY < minTop) plateY = Math.min(top + 4, H - plateH - 120);
    plateY = clamp(plateY, 6, H - plateH - 6);

    // Plate background
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 5;
    ctx.fillStyle = rel === 'unregistered' || rel === 'dead' ? 'rgba(11, 16, 20, 0.86)' : 'rgba(7, 12, 16, 0.9)';
    roundRect(ctx, plateX, plateY, plateW, plateH, 6);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Border + left accent
    ctx.strokeStyle = rgba(color, ghost || dim ? 0.34 : frame.lockedTrackId === entry.trackId ? 0.85 : 0.5);
    ctx.lineWidth = 1;
    roundRect(ctx, plateX + 0.5, plateY + 0.5, plateW - 1, plateH - 1, 6);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillRect(plateX, plateY + 6, 3, plateH - 12);

    // Team badge
    const badgeX = plateX + 9;
    const badgeY = plateY + 8;
    const badgeSize = 23;
    let badgeBg = '#8b96a0';
    let badgeFg = '#0c1218';
    let badgeLetter = '?';
    if (rel === 'unregistered') {
      badgeBg = '#5f6b75';
      badgeFg = '#e6ebef';
      badgeLetter = '?';
    } else if (rel === 'dead') {
      badgeBg = '#4d5963';
      badgeFg = '#cfd6dc';
      badgeLetter = '×';
    } else if (isFfa) {
      badgeBg = COLORS.hostileFfa;
      badgeFg = '#1c0c04';
      badgeLetter = 'F';
    } else if (player?.team === 'red') {
      badgeBg = COLORS.red;
      badgeFg = '#26070b';
      badgeLetter = 'R';
    } else if (player?.team === 'blue') {
      badgeBg = COLORS.blue;
      badgeFg = '#041524';
      badgeLetter = 'B';
    }
    ctx.fillStyle = badgeBg;
    roundRect(ctx, badgeX, badgeY, badgeSize, badgeSize, 5);
    ctx.fill();
    ctx.fillStyle = badgeFg;
    ctx.font = `800 16px ${DISPLAY_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badgeLetter, badgeX + badgeSize / 2, badgeY + badgeSize / 2 + 0.5);

    // Name
    const textX = badgeX + badgeSize + 7;
    const textMax = plateW - (textX - plateX) - 20;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = nameFont;
    ctx.fillStyle = rel === 'unregistered' || rel === 'dead' ? '#c4ccd2' : '#f6f4ee';
    const nameText = fitText(ctx, name, Math.max(30, textMax));
    ctx.fillText(nameText, textX, plateY + 19);
    if (rel === 'dead') {
      const nw = ctx.measureText(nameText).width;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(textX, plateY + 14.5);
      ctx.lineTo(textX + nw, plateY + 14.5);
      ctx.stroke();
    }

    // Reassign hint (tap nameplate)
    ctx.font = `700 12px ${MONO_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = rgba(color, 0.8);
    ctx.fillText('⇄', plateX + plateW - 7, plateY + 17);

    // Sub-label
    ctx.font = subFont;
    ctx.textAlign = 'left';
    const subColor = rel === 'unregistered' || rel === 'dead'
      ? 'rgba(178, 189, 197, 0.85)'
      : rel === 'ally'
        ? 'rgba(156, 212, 255, 0.95)'
        : 'rgba(255, 176, 156, 0.95)';
    ctx.fillStyle = subColor;
    ctx.fillText(fitText(ctx, sub, plateW - (textX - plateX) - 8), textX, plateY + 30);

    // Health bar
    const barX = plateX + 9;
    const barW = plateW - 18;
    const barY = plateY + plateH - 6;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.13)';
    roundRect(ctx, barX, barY, barW, 3, 1.5);
    ctx.fill();
    if (player && rel !== 'dead' && rel !== 'unregistered') {
      const hpRatio = clamp((Number(player.hp) || 0) / (Number(player.maxHp) || 100), 0, 1);
      ctx.fillStyle = hpRatio > 0.5 ? COLORS.success : hpRatio > 0.25 ? COLORS.amber : COLORS.red;
      roundRect(ctx, barX, barY, Math.max(0, barW * hpRatio), 3, 1.5);
      ctx.fill();
    }

    this.nameplates.push({
      trackId: entry.trackId,
      x: plateX,
      y: plateY,
      w: plateW,
      h: plateH,
    });
  }

  /* ── Visual effects ────────────────────────────────────── */

  _drawFx(ctx, W, H) {
    if (!this.fx.length) return;
    const now = performance.now();
    const minDim = Math.min(W, H);
    for (let i = this.fx.length - 1; i >= 0; i -= 1) {
      const f = this.fx[i];
      const age = now - f.at - (f.delay || 0);
      if (age >= f.ttl) {
        this.fx.splice(i, 1);
        continue;
      }
      if (age < 0) continue;
      const t = age / f.ttl;
      const px = (f.pos?.x ?? 0.5) * W;
      const py = (f.pos?.y ?? 0.5) * H;
      const fromPx = (f.from?.x ?? 0.5) * W;
      const fromPy = (f.from?.y ?? 0.5) * H;
      const color = f.color || '#ffb27a';
      ctx.save();
      switch (f.type) {
        case 'tracer': {
          const prog = clamp(t * 2.2, 0, 1);
          const ease = 1 - (1 - prog) * (1 - prog);
          const tipX = lerp(fromPx, px, ease);
          const tipY = lerp(fromPy, py, ease);
          const tailX = lerp(fromPx, px, Math.max(0, ease - 0.42));
          const tailY = lerp(fromPy, py, Math.max(0, ease - 0.42));
          const grad = ctx.createLinearGradient(tailX, tailY, tipX, tipY);
          grad.addColorStop(0, rgba(color, 0));
          grad.addColorStop(1, rgba(color, (1 - t) * 0.95));
          ctx.strokeStyle = grad;
          ctx.lineCap = 'round';
          ctx.lineWidth = 5;
          ctx.globalAlpha = 0.22 * (1 - t);
          ctx.beginPath();
          ctx.moveTo(tailX, tailY);
          ctx.lineTo(tipX, tipY);
          ctx.stroke();
          ctx.globalAlpha = 1;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.moveTo(tailX, tailY);
          ctx.lineTo(tipX, tipY);
          ctx.stroke();
          break;
        }
        case 'muzzle': {
          const r = minDim * (0.03 + t * 0.045) * (f.scale || 1);
          const g = ctx.createRadialGradient(fromPx, fromPy, 0, fromPx, fromPy, r);
          g.addColorStop(0, rgba('#ffe2c4', (1 - t) * 0.95));
          g.addColorStop(0.4, rgba(color, (1 - t) * 0.65));
          g.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(fromPx, fromPy, r, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case 'impact': {
          const scale = f.scale || 1;
          const alpha = 1 - t;
          const ringR = (8 + t * 34) * scale;
          ctx.strokeStyle = rgba(color, alpha * 0.85);
          ctx.lineWidth = 2.2 * (1 - t) + 0.6;
          ctx.beginPath();
          ctx.arc(px, py, ringR, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = rgba('#ffffff', alpha * 0.75);
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(px, py, ringR * 0.55, 0, Math.PI * 2);
          ctx.stroke();
          const rays = 9;
          ctx.strokeStyle = rgba(color, alpha);
          ctx.lineWidth = 2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          for (let k = 0; k < rays; k += 1) {
            const ang = (k / rays) * Math.PI * 2 + seeded(f.seed + k) * 0.7;
            const inner = (4 + t * 10) * scale;
            const outer = (14 + t * 36 + seeded(f.seed + k + 9) * 12) * scale;
            ctx.moveTo(px + Math.cos(ang) * inner, py + Math.sin(ang) * inner);
            ctx.lineTo(px + Math.cos(ang) * outer, py + Math.sin(ang) * outer);
          }
          ctx.stroke();
          const flashR = (16 + t * 18) * scale;
          const g = ctx.createRadialGradient(px, py, 0, px, py, flashR);
          g.addColorStop(0, rgba('#fff3e4', alpha * 0.85));
          g.addColorStop(0.5, rgba(color, alpha * 0.45));
          g.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, flashR, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case 'ring': {
          const alpha = 1 - t;
          const radius = lerp(10, f.radius || 80, 1 - (1 - t) * (1 - t));
          ctx.strokeStyle = rgba(color, alpha * 0.9);
          ctx.lineWidth = 4 * (1 - t) + 0.8;
          ctx.beginPath();
          ctx.arc(px, py, radius, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = rgba('#ffffff', alpha * 0.4);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(px, py, radius * 0.72, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 'shards': {
          const count = f.count || 12;
          const alpha = 1 - t;
          const dist = (f.radius || 70) * (1 - (1 - t) * (1 - t));
          ctx.fillStyle = rgba(color, alpha);
          for (let k = 0; k < count; k += 1) {
            const ang = (k / count) * Math.PI * 2 + seeded(f.seed + k) * 0.8;
            const d = dist * (0.55 + seeded(f.seed + k + 5) * 0.65);
            const sx = px + Math.cos(ang) * d;
            const sy = py + Math.sin(ang) * d + t * t * 46;
            const len = (4 + seeded(f.seed + k + 3) * 7) * (1 - t * 0.5);
            ctx.save();
            ctx.translate(sx, sy);
            ctx.rotate(ang);
            ctx.fillRect(-len / 2, -1.6, len, 3.2);
            ctx.restore();
          }
          break;
        }
        case 'popup': {
          const rise = 46 * (1 - (1 - t) * (1 - t));
          const pop = t < 0.16 ? 0.72 + (t / 0.16) * 0.38 : 1.1 - Math.min(0.1, (t - 0.16) * 0.4);
          const alpha = t < 0.68 ? 1 : Math.max(0, (1 - t) / 0.32);
          const big = !!f.big;
          const size = (big ? 36 : 26) * (f.scale || 1);
          ctx.globalAlpha = alpha;
          ctx.translate(px, py - rise);
          ctx.scale(pop, pop);
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = `800 ${size}px ${DISPLAY_FONT}`;
          ctx.lineWidth = Math.max(3, size * 0.12);
          ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
          ctx.lineJoin = 'round';
          ctx.shadowColor = rgba(color, 0.65);
          ctx.shadowBlur = big ? 20 : 10;
          ctx.strokeText(String(f.text || ''), 0, 0);
          ctx.fillStyle = color;
          ctx.fillText(String(f.text || ''), 0, 0);
          ctx.shadowBlur = 0;
          if (f.sub) {
            ctx.font = `700 ${big ? 10 : 8.5}px ${MONO_FONT}`;
            ctx.lineWidth = 3;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.strokeText(String(f.sub), 0, size * 0.62);
            ctx.fillStyle = f.subColor || '#f2f0e9';
            ctx.fillText(String(f.sub), 0, size * 0.62);
          }
          break;
        }
        case 'flash': {
          const r = (f.radius || 90) * (0.6 + t * 0.6);
          const g = ctx.createRadialGradient(px, py, 0, px, py, r);
          g.addColorStop(0, rgba(color, (1 - t) * 0.42));
          g.addColorStop(1, rgba(color, 0));
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        default:
          break;
      }
      ctx.restore();
    }
  }
}

export { COLORS as RENDER_COLORS, ZONE_LABELS };
