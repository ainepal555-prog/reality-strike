/* ═══════════════════════════════════════════════════════════
   Bootstraps REALITY STRIKE: load server config, build the
   audio engine + transport + app shell, then start.
   ═══════════════════════════════════════════════════════════ */

import { App } from './app.js';
import { Net } from './net.js';
import { AudioEngine } from './audio.js';

const STORE_SETTINGS = 'rs_settings_v1';
const DEFAULT_SETTINGS = {
  sound: true,
  volume: 0.7,
  haptics: true,
  showZones: false,
  showSkeleton: false,
};

function readSettings() {
  try {
    const raw = window.localStorage.getItem(STORE_SETTINGS);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SETTINGS };
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    const vol = Number(merged.volume);
    merged.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : DEFAULT_SETTINGS.volume;
    return merged;
  } catch (_) {
    return { ...DEFAULT_SETTINGS };
  }
}

function showBootError(message) {
  const host = document.getElementById('deploy-card') || document.body;
  let box = document.getElementById('boot-error');
  if (!box) {
    box = document.createElement('div');
    box.id = 'boot-error';
    box.className = 'boot-error';
    box.setAttribute('role', 'alert');
    box.style.cssText =
      'margin-top:12px;padding:12px 14px;border-radius:10px;border:1px solid rgba(255,77,94,.4);background:rgba(255,77,94,.1);color:#ffd3d7;font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:10px;';
    const msg = document.createElement('span');
    msg.id = 'boot-error-text';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-secondary btn-sm';
    retry.textContent = 'RELOAD';
    retry.style.alignSelf = 'flex-start';
    retry.addEventListener('click', () => window.location.reload());
    box.appendChild(msg);
    box.appendChild(retry);
    host.appendChild(box);
  }
  const text = box.querySelector('#boot-error-text');
  if (text) text.textContent = message;
  for (const id of ['btn-create', 'btn-join']) {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = true;
  }
}

async function start() {
  let config = null;
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) throw new Error(`Config request failed (${res.status})`);
    const data = await res.json();
    if (!data || data.ok !== true || !data.weapons || typeof data.weapons !== 'object') {
      throw new Error('Invalid config response');
    }
    config = data;
  } catch (err) {
    console.error('[boot] config failed', err);
    showBootError('Could not load the game configuration from the server. Check your connection and reload the page.');
    return;
  }

  try {
    const settings = readSettings();
    const net = new Net();
    const audio = new AudioEngine(settings);
    const app = new App({ net, audio, config, settings });
    window.__realityStrike = app;
    await app.boot();
  } catch (err) {
    console.error('[boot] failed', err);
    showBootError(`REALITY STRIKE failed to start: ${(err && err.message) || 'unknown error'}`);
  }
}

start();
