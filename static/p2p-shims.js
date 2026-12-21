/* ═══════════════════════════════════════════════════════════
   Browser shims for the authoritative game engine.
   The exact same server/game.js logic runs inside the room
   host's browser on the static (GitHub Pages) build. Only the
   small Node surface it touches is replaced here.
   ═══════════════════════════════════════════════════════════ */

import qrcode from '../vendor/qrcode.mjs';

// .../reality-strike/js/p2p-shims.js -> .../reality-strike
const BASE_URL = new URL('../', import.meta.url).href.replace(/\/+$/, '');

export const browserProcess = Object.freeze({
  env: Object.freeze({ PUBLIC_URL: BASE_URL }),
});

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export const browserCrypto = Object.freeze({
  randomInt(min, max) {
    const lo = Number(min);
    const hi = Number(max);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi <= lo) {
      throw new RangeError('randomInt: invalid range');
    }
    const range = hi - lo;
    const limit = Math.floor(0x100000000 / range) * range;
    const buf = new Uint32Array(1);
    for (let i = 0; i < 64; i += 1) {
      globalThis.crypto.getRandomValues(buf);
      if (buf[0] < limit) return lo + (buf[0] % range);
    }
    return lo + Math.floor(Math.random() * range);
  },

  randomUUID() {
    if (typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    const b = new Uint8Array(16);
    globalThis.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = toHex(b);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },

  randomBytes(size) {
    const n = Math.max(0, Number(size) || 0);
    const bytes = new Uint8Array(n);
    globalThis.crypto.getRandomValues(bytes);
    return {
      length: n,
      toString(encoding) {
        if (encoding === 'hex' || encoding == null) return toHex(bytes);
        if (encoding === 'base64') {
          let binary = '';
          for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
          return btoa(binary);
        }
        throw new Error(`Unsupported encoding: ${encoding}`);
      },
    };
  },
});

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, (ch) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    '"': '&quot;',
    "'": '&apos;',
  }[ch]));
}

/**
 * Minimal drop-in for the `qrcode` npm package used by the engine:
 * only `toDataURL(text, options)` is needed. Produces a crisp SVG data URL.
 */
export const QRCode = Object.freeze({
  async toDataURL(text, options = {}) {
    const value = String(text == null ? '' : text);
    const ecc = ['L', 'M', 'Q', 'H'].includes(options.errorCorrectionLevel)
      ? options.errorCorrectionLevel
      : 'M';
    const qr = qrcode(0, ecc);
    qr.addData(value, 'Byte');
    qr.make();
    const count = qr.getModuleCount();
    const margin = Number.isFinite(Number(options.margin)) ? Math.max(0, Math.min(8, Math.round(Number(options.margin)))) : 2;
    const size = count + margin * 2;
    const dark = options.color && options.color.dark ? options.color.dark : '#0b1015';
    const light = options.color && options.color.light ? options.color.light : '#ffffff';
    let path = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) path += `M${col + margin},${row + margin}h1v1h-1z`;
      }
    }
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" ` +
      `shape-rendering="crispEdges" role="img" aria-label="${escapeXml(options.alt || 'Room invite QR code')}">` +
      `<rect width="100%" height="100%" fill="${escapeXml(light)}"/>` +
      `<path d="${path}" fill="${escapeXml(dark)}"/></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  },
});
