/* ═══════════════════════════════════════════════════════════
   Web Audio synthesized sound effects + haptics.
   No audio files — every cue is generated locally.
   ═══════════════════════════════════════════════════════════ */

export class AudioEngine {
  constructor(settings = {}) {
    this.settings = { sound: true, volume: 0.7, haptics: true, ...settings };
    this.ctx = null;
    this.master = null;
    this.noiseBuffer = null;
    this._unlock = this._unlock.bind(this);
    const opts = { capture: true, passive: true };
    window.addEventListener('pointerdown', this._unlock, opts);
    window.addEventListener('keydown', this._unlock, opts);
    window.addEventListener('touchstart', this._unlock, opts);
  }

  configure(partial = {}) {
    Object.assign(this.settings, partial);
    if (this.master && this.ctx) {
      const target = this.settings.sound ? Math.max(0, Math.min(1, this.settings.volume)) * 0.62 : 0;
      try {
        this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
      } catch (_) {
        this.master.gain.value = target;
      }
    }
  }

  _unlock() {
    try {
      if (!this.ctx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        this.ctx = new Ctor();
        this.master = this.ctx.createGain();
        this.master.gain.value = this.settings.sound ? this.settings.volume * 0.62 : 0;
        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.knee.value = 18;
        comp.ratio.value = 5;
        comp.attack.value = 0.003;
        comp.release.value = 0.18;
        this.master.connect(comp);
        comp.connect(this.ctx.destination);

        const length = Math.floor(this.ctx.sampleRate * 1.2);
        const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
        this.noiseBuffer = buffer;
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch (_) {
      /* audio not available */
    }
  }

  _ok() {
    return !!(this.ctx && this.master && this.settings.sound && this.settings.volume > 0);
  }

  _tone({ freq = 440, endFreq = null, type = 'sine', dur = 0.1, gain = 0.2, delay = 0, attack = 0.004 }) {
    if (!this._ok()) return;
    try {
      const t0 = this.ctx.currentTime + delay;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (endFreq != null) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + dur);
      }
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch (_) {
      /* ignore scheduling errors */
    }
  }

  _noise({ dur = 0.08, gain = 0.2, filter = 'bandpass', freq = 1200, endFreq = null, q = 0.8, delay = 0, type = 'lowpass' }) {
    if (!this._ok() || !this.noiseBuffer) return;
    try {
      const t0 = this.ctx.currentTime + delay;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const flt = this.ctx.createBiquadFilter();
      flt.type = filter;
      flt.frequency.setValueAtTime(Math.max(30, freq), t0);
      if (endFreq != null) flt.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), t0 + dur);
      flt.Q.value = q;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(flt);
      flt.connect(g);
      g.connect(this.master);
      src.start(t0);
      src.stop(t0 + dur + 0.03);
    } catch (_) {
      /* ignore */
    }
  }

  haptic(pattern) {
    if (!this.settings.haptics) return;
    try {
      if (typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
    } catch (_) {
      /* ignore */
    }
  }

  /* ── Cues ─────────────────────────────────────────────── */
  shot(weaponId = 'carbine', scale = 1) {
    if (weaponId === 'dmr') {
      this._noise({ dur: 0.2, gain: 0.62 * scale, type: 'lowpass', freq: 3000, endFreq: 260, q: 0.7 });
      this._tone({ freq: 130, endFreq: 36, type: 'sawtooth', dur: 0.22, gain: 0.48 * scale });
      this._noise({ dur: 0.03, gain: 0.3 * scale, type: 'highpass', freq: 2600 });
    } else if (weaponId === 'smg') {
      this._noise({ dur: 0.055, gain: 0.38 * scale, type: 'bandpass', freq: 2300, endFreq: 900, q: 0.7 });
      this._tone({ freq: 200, endFreq: 82, type: 'square', dur: 0.055, gain: 0.2 * scale });
    } else {
      this._noise({ dur: 0.085, gain: 0.48 * scale, type: 'bandpass', freq: 1650, endFreq: 500, q: 0.6 });
      this._tone({ freq: 150, endFreq: 52, type: 'triangle', dur: 0.1, gain: 0.42 * scale });
      this._noise({ dur: 0.02, gain: 0.22 * scale, type: 'highpass', freq: 3200 });
    }
    this.haptic(12);
  }

  dry() {
    this._tone({ freq: 320, endFreq: 170, type: 'square', dur: 0.035, gain: 0.1 });
    this._noise({ dur: 0.02, gain: 0.12, type: 'highpass', freq: 2400 });
    this.haptic(28);
  }

  reloadStart() {
    this._tone({ freq: 240, endFreq: 140, type: 'square', dur: 0.04, gain: 0.1 });
    this._noise({ dur: 0.035, gain: 0.14, type: 'bandpass', freq: 900, q: 1.4, delay: 0.05 });
    this._tone({ freq: 180, endFreq: 110, type: 'square', dur: 0.05, gain: 0.1, delay: 0.14 });
  }

  reloadDone() {
    this._noise({ dur: 0.04, gain: 0.2, type: 'bandpass', freq: 1500, q: 1.2 });
    this._tone({ freq: 420, endFreq: 280, type: 'square', dur: 0.05, gain: 0.1, delay: 0.03 });
  }

  hit(headshot = false) {
    this._tone({ freq: headshot ? 1180 : 940, endFreq: headshot ? 1560 : 1180, type: 'sine', dur: 0.075, gain: 0.24 });
    this._tone({ freq: headshot ? 1760 : 1400, type: 'sine', dur: 0.06, gain: headshot ? 0.18 : 0.07, delay: 0.045 });
    this._noise({ dur: 0.025, gain: 0.1, type: 'highpass', freq: 2800 });
    this.haptic(headshot ? [18, 22, 30] : 22);
  }

  kill() {
    this._tone({ freq: 660, endFreq: 990, type: 'triangle', dur: 0.11, gain: 0.22, delay: 0.08 });
    this._tone({ freq: 990, endFreq: 1320, type: 'triangle', dur: 0.18, gain: 0.2, delay: 0.17 });
    this.haptic([26, 30, 60]);
  }

  miss() {
    this._noise({ dur: 0.045, gain: 0.08, type: 'bandpass', freq: 520, q: 0.8 });
  }

  blocked() {
    this._tone({ freq: 430, endFreq: 380, type: 'square', dur: 0.055, gain: 0.11 });
    this._tone({ freq: 300, endFreq: 250, type: 'square', dur: 0.075, gain: 0.1, delay: 0.055 });
    this.haptic(18);
  }

  hurt() {
    this._noise({ dur: 0.2, gain: 0.46, type: 'lowpass', freq: 700, endFreq: 160, q: 0.8 });
    this._tone({ freq: 110, endFreq: 55, type: 'sine', dur: 0.22, gain: 0.38 });
    this.haptic([34, 26, 44]);
  }

  eliminated() {
    this._tone({ freq: 340, endFreq: 70, type: 'sawtooth', dur: 0.65, gain: 0.22 });
    this._tone({ freq: 180, endFreq: 46, type: 'triangle', dur: 0.8, gain: 0.2, delay: 0.06 });
    this._noise({ dur: 0.5, gain: 0.2, type: 'lowpass', freq: 500, endFreq: 80 });
    this.haptic([70, 50, 130]);
  }

  ui() {
    this._tone({ freq: 700, endFreq: 620, type: 'sine', dur: 0.028, gain: 0.05 });
  }

  alert() {
    this._tone({ freq: 540, type: 'square', dur: 0.07, gain: 0.08 });
    this._tone({ freq: 680, type: 'square', dur: 0.09, gain: 0.08, delay: 0.09 });
  }

  matchStart() {
    this._tone({ freq: 330, type: 'triangle', dur: 0.16, gain: 0.18 });
    this._tone({ freq: 495, type: 'triangle', dur: 0.16, gain: 0.18, delay: 0.12 });
    this._tone({ freq: 660, type: 'triangle', dur: 0.3, gain: 0.22, delay: 0.24 });
    this._noise({ dur: 0.45, gain: 0.12, type: 'bandpass', freq: 400, endFreq: 2400, q: 0.8, delay: 0.12 });
    this.haptic([20, 40, 20]);
  }

  victory() {
    [523, 659, 784, 1047].forEach((freq, i) => {
      this._tone({ freq, type: 'triangle', dur: 0.34, gain: 0.2, delay: i * 0.11 });
    });
    this.haptic([20, 40, 20, 40]);
  }

  defeat() {
    [330, 277, 196].forEach((freq, i) => {
      this._tone({ freq, endFreq: freq * 0.93, type: 'sawtooth', dur: 0.4, gain: 0.12, delay: i * 0.17 });
    });
  }

  pauseCue() {
    this._tone({ freq: 440, endFreq: 300, type: 'triangle', dur: 0.14, gain: 0.14 });
    this._tone({ freq: 300, endFreq: 300, type: 'triangle', dur: 0.14, gain: 0.12, delay: 0.14 });
  }

  resumeCue() {
    this._tone({ freq: 300, type: 'triangle', dur: 0.12, gain: 0.13 });
    this._tone({ freq: 440, type: 'triangle', dur: 0.18, gain: 0.15, delay: 0.1 });
  }
}
