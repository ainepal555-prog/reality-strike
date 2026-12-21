/* ═══════════════════════════════════════════════════════════
   Sentinel Vision — on-device pose tracking.
   MediaPipe Pose Landmarker runs locally on the live back-camera
   feed. Frames are never recorded, uploaded or stored.
   ═══════════════════════════════════════════════════════════ */

// Resolved against this module so the game also works from a sub-path
// (for example GitHub Pages project sites) as well as the site root.
const VISION_BUNDLE = new URL('../vendor/mediapipe/vision_bundle.mjs', import.meta.url).href;
const WASM_PATH = new URL('../vendor/mediapipe/', import.meta.url).href.replace(/\/+$/, '');
const MODEL_PATH = new URL('../models/pose_landmarker_lite.task', import.meta.url).href;

const MAX_MISSED_FRAMES = 5;
const MAX_TRACK_AGE_MS = 850;

let sharedLandmarkerPromise = null;

function poseError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadLandmarker() {
  if (!sharedLandmarkerPromise) {
    sharedLandmarkerPromise = (async () => {
      const vision = await import(VISION_BUNDLE);
      const fileset = await vision.FilesetResolver.forVisionTasks(WASM_PATH);
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: MODEL_PATH, delegate },
        runningMode: 'VIDEO',
        numPoses: 8,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputSegmentationMasks: false,
      });
      try {
        return await vision.PoseLandmarker.createFromOptions(fileset, options('GPU'));
      } catch (gpuError) {
        console.warn('[pose] GPU delegate unavailable, falling back to CPU:', gpuError?.message || gpuError);
        return await vision.PoseLandmarker.createFromOptions(fileset, options('CPU'));
      }
    })().catch((err) => {
      sharedLandmarkerPromise = null;
      throw err;
    });
  }
  return sharedLandmarkerPromise;
}

function mapCameraError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return poseError(
      'CAMERA_DENIED',
      'Camera permission was denied. Allow camera access in your browser settings and try again.',
    );
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return poseError('CAMERA_UNAVAILABLE', 'No usable camera was found on this device.');
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return poseError('CAMERA_BUSY', 'The camera is busy or already in use by another app or tab. Close it and retry.');
  }
  return poseError('CAMERA_ERROR', err?.message || 'The camera could not be started.');
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const lerp = (a, b, t) => a + (b - a) * t;

function lerpRect(prev, next, t) {
  if (!prev) return { ...next };
  return {
    x: lerp(prev.x, next.x, t),
    y: lerp(prev.y, next.y, t),
    w: lerp(prev.w, next.w, t),
    h: lerp(prev.h, next.h, t),
  };
}

function cloneRects(zones) {
  return {
    head: { ...zones.head },
    torso: { ...zones.torso },
    legs: { ...zones.legs },
  };
}

function smoothPoints(prev, next, t) {
  const out = {};
  for (const key of Object.keys(next)) {
    const p = next[key];
    const old = prev ? prev[key] : null;
    if (old) {
      out[key] = { x: lerp(old.x, p.x, t), y: lerp(old.y, p.y, t), v: lerp(old.v, p.v, t) };
    } else {
      out[key] = { ...p };
    }
  }
  return out;
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, x2 - x1);
  const ih = Math.max(0, y2 - y1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export class PoseTracker {
  constructor({ video, onTargets, onStatus, onFps }) {
    this.video = video;
    this.onTargets = typeof onTargets === 'function' ? onTargets : null;
    this.onStatus = typeof onStatus === 'function' ? onStatus : null;
    this.onFps = typeof onFps === 'function' ? onFps : null;

    this.stream = null;
    this.landmarker = null;
    this.running = false;
    this.raf = 0;
    this.lastVideoTime = -1;
    this.lastDetectAt = 0;
    this.lastTimestamp = 0;
    this.fps = 0;
    this.fpsFrames = 0;
    this.fpsWindowStart = 0;
    this.facingMode = 'environment';
    this.tracks = new Map();
    this.nextTrackId = 1;
    this.destroyed = false;
    this._loop = this._loop.bind(this);
  }

  _emitStatus(state, extra = {}) {
    if (this.onStatus) {
      try {
        this.onStatus({ state, ...extra });
      } catch (err) {
        console.error('[pose] status callback failed', err);
      }
    }
  }

  /* ── Lifecycle ─────────────────────────────────────────── */

  async start() {
    this.destroyed = false;
    await this._startCamera(this.facingMode);
    this._emitStatus('loading-vision');
    try {
      this.landmarker = await loadLandmarker();
    } catch (err) {
      console.error('[pose] model load failed', err);
      this.stop();
      throw poseError('VISION_FAILED', `Sentinel Vision could not start: ${err?.message || 'model failed to load'}`);
    }
    if (this.destroyed) {
      this.stop();
      return;
    }
    this.running = true;
    this.lastVideoTime = -1;
    this.lastDetectAt = 0;
    this.fps = 0;
    this.fpsFrames = 0;
    this.fpsWindowStart = 0;
    this._emitStatus('tracking', { fps: 0 });
    this.raf = requestAnimationFrame(this._loop);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch (_) {
          /* ignore */
        }
      }
    }
    this.stream = null;
    try {
      this.video.pause();
    } catch (_) {
      /* ignore */
    }
    this.video.srcObject = null;
    this.video.classList.remove('is-mirrored');
    this.tracks.clear();
    if (this.onTargets) this.onTargets([]);
  }

  /** Stop the current stream, flip between back and front camera, restart. */
  async switchCamera() {
    const previous = this.facingMode;
    const next = previous === 'environment' ? 'user' : 'environment';
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch (_) {
          /* ignore */
        }
      }
    }
    this.stream = null;
    try {
      this.video.pause();
    } catch (_) {
      /* ignore */
    }
    this.video.srcObject = null;
    try {
      await this._startCamera(next);
    } catch (err) {
      try {
        await this._startCamera(previous);
      } catch (_) {
        /* stay on the failed state; retry will recreate */
      }
      throw err;
    }
    this.tracks.clear();
    this.lastVideoTime = -1;
    this.lastDetectAt = 0;
    return next;
  }

  async _startCamera(facingMode) {
    const secure = window.isSecureContext || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname);
    if (!secure) {
      throw poseError(
        'CAMERA_INSECURE',
        'Camera access needs a secure connection. Open the HTTPS address shown on the host device (or localhost on this computer).',
      );
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw poseError('CAMERA_UNSUPPORTED', 'This browser does not support camera capture.');
    }
    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 60 },
      },
    };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        } catch (fallbackErr) {
          throw mapCameraError(fallbackErr);
        }
      } else {
        throw mapCameraError(err);
      }
    }
    if (this.destroyed) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.stream = stream;
    this.facingMode = facingMode;
    this.video.srcObject = stream;
    this.video.classList.toggle('is-mirrored', facingMode === 'user');
    try {
      await this.video.play();
    } catch (_) {
      /* muted + playsinline should autoplay; metadata wait below covers slow starts */
    }
    if (!this.video.videoWidth && this.video.readyState < 1) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.video.removeEventListener('loadedmetadata', finish);
          resolve();
        };
        this.video.addEventListener('loadedmetadata', finish);
        setTimeout(finish, 1500);
      });
    }
  }

  /* ── Detection loop ────────────────────────────────────── */

  _loop() {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this._loop);
    const video = this.video;
    if (!this.landmarker || this.destroyed) return;
    if (video.readyState < 2 || !video.videoWidth) return;
    // Only run inference on genuinely new camera frames.
    if (video.currentTime === this.lastVideoTime) return;
    const now = performance.now();
    if (now - this.lastDetectAt < 28) return; // hard cap ≈ 35 Hz
    this.lastDetectAt = now;
    this.lastVideoTime = video.currentTime;

    const timestamp = Math.max(Math.floor(now), this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    let result;
    try {
      result = this.landmarker.detectForVideo(video, timestamp);
    } catch (err) {
      console.warn('[pose] detection error', err);
      return;
    }
    const targets = this._processResult(result, now);
    if (this.onTargets) this.onTargets(targets);
    this._updateFps(now);
  }

  _updateFps(now) {
    this.fpsFrames += 1;
    if (!this.fpsWindowStart) this.fpsWindowStart = now;
    const elapsed = now - this.fpsWindowStart;
    if (elapsed >= 850) {
      this.fps = Math.round((this.fpsFrames * 1000) / elapsed);
      this.fpsFrames = 0;
      this.fpsWindowStart = now;
      if (this.onFps) this.onFps(this.fps);
    }
  }

  _processResult(result, now) {
    const landmarksList = Array.isArray(result?.landmarks) ? result.landmarks : [];
    const detections = [];
    for (const landmarks of landmarksList) {
      const detection = this._buildDetection(landmarks);
      if (detection) detections.push(detection);
    }

    // Expire old tracks and mark everything unmatched for this frame.
    for (const [id, track] of [...this.tracks]) {
      if (now - track.lastSeen > MAX_TRACK_AGE_MS) this.tracks.delete(id);
      else track._matched = false;
    }
    const liveTracks = [...this.tracks.values()];

    // Greedy association by normalised centre distance + overlap.
    const pairs = [];
    for (let di = 0; di < detections.length; di += 1) {
      const det = detections[di];
      const detDiag = Math.max(Math.hypot(det.bbox.w, det.bbox.h), 0.05);
      for (let ti = 0; ti < liveTracks.length; ti += 1) {
        const trk = liveTracks[ti];
        const trkDiag = Math.max(Math.hypot(trk.bbox.w, trk.bbox.h), 0.05);
        const scale = Math.max(detDiag, trkDiag);
        const dist = Math.hypot(det.center.x - trk.center.x, det.center.y - trk.center.y);
        const overlap = iou(det.bbox, trk.bbox);
        const gap = (now - trk.lastSeen) / 1000;
        const distLimit = 0.55 + gap * 0.5;
        if ((dist / scale <= distLimit || overlap > 0.08) && dist <= 0.24) {
          pairs.push({ di, ti, cost: dist / scale + (1 - overlap) * 0.35 - overlap * 0.25 });
        }
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const usedDet = new Set();
    const usedTrk = new Set();
    for (const pair of pairs) {
      if (usedDet.has(pair.di) || usedTrk.has(pair.ti)) continue;
      usedDet.add(pair.di);
      usedTrk.add(pair.ti);
      this._updateTrack(liveTracks[pair.ti], detections[pair.di], now);
    }

    // Unmatched detections spawn new anonymous tracks.
    for (let di = 0; di < detections.length; di += 1) {
      if (usedDet.has(di)) continue;
      const track = {
        id: `pose-${this.nextTrackId}`,
        zones: cloneRects(detections[di].zones),
        bbox: { ...detections[di].bbox },
        center: { ...detections[di].center },
        confidence: detections[di].confidence,
        points: smoothPoints(null, detections[di].points, 1),
        lastSeen: now,
        missed: 0,
        _matched: true,
      };
      this.nextTrackId += 1;
      this.tracks.set(track.id, track);
    }

    // Coast briefly through missed frames, decaying confidence.
    for (const [id, track] of [...this.tracks]) {
      if (track._matched) continue;
      track.missed += 1;
      track.confidence *= 0.85;
      if (track.missed > MAX_MISSED_FRAMES || track.confidence < 0.28) {
        this.tracks.delete(id);
      }
    }

    const targets = [];
    for (const track of this.tracks.values()) {
      if (now - track.lastSeen > MAX_TRACK_AGE_MS) continue;
      targets.push({
        trackId: track.id,
        confidence: clamp01(track.confidence),
        zones: cloneRects(track.zones),
        bbox: { ...track.bbox },
        anchor: { x: track.bbox.x + track.bbox.w / 2, y: track.bbox.y },
        landmarks: track.points,
        missing: track.missed,
      });
    }
    return targets;
  }

  _updateTrack(track, det, now) {
    const a = 0.58;
    track.zones = {
      head: lerpRect(track.zones.head, det.zones.head, a),
      torso: lerpRect(track.zones.torso, det.zones.torso, a),
      legs: lerpRect(track.zones.legs, det.zones.legs, a),
    };
    track.bbox = lerpRect(track.bbox, det.bbox, a);
    track.center = { x: track.bbox.x + track.bbox.w / 2, y: track.bbox.y + track.bbox.h / 2 };
    track.confidence = clamp01(track.confidence * 0.34 + det.confidence * 0.66);
    track.points = smoothPoints(track.points, det.points, 0.62);
    track.lastSeen = now;
    track.missed = 0;
    track._matched = true;
  }

  /* ── Landmarks → display-space hit zones ───────────────── */

  _buildDetection(landmarks) {
    const video = this.video;
    if (!Array.isArray(landmarks) || landmarks.length < 29) return null;
    const W = video.clientWidth;
    const H = video.clientHeight;
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    if (!W || !H) return null;

    // object-fit: cover mapping from video pixels to displayed stage pixels.
    const scale = Math.max(W / vw, H / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (W - dw) / 2;
    const oy = (H - dh) / 2;
    const mirror = this.facingMode === 'user';

    const visOf = (l) => clamp01(Number(l?.visibility ?? l?.presence ?? 1) || 0);
    const pt = (i) => {
      const l = landmarks[i];
      if (!l || !Number.isFinite(l.x) || !Number.isFinite(l.y)) return null;
      let x = ox + l.x * dw;
      if (mirror) x = W - x;
      return { x, y: oy + l.y * dh, vis: visOf(l) };
    };
    const ok = (p, min = 0.22) => !!p && p.vis >= min;

    const lSh = pt(11);
    const rSh = pt(12);
    const lHip = pt(23);
    const rHip = pt(24);
    if (!ok(lSh, 0.25) || !ok(rSh, 0.25) || !ok(lHip, 0.2) || !ok(rHip, 0.2)) return null;

    const nose = pt(0);
    const lEar = pt(7);
    const rEar = pt(8);
    const lKnee = pt(25);
    const rKnee = pt(26);
    const lAnk = pt(27);
    const rAnk = pt(28);

    // Confidence = mean visibility across the 9 core landmarks; missing ones
    // count as zero so partially visible bodies are harder to hit.
    const coreIdx = [0, 11, 12, 23, 24, 25, 26, 27, 28];
    let visSum = 0;
    for (const i of coreIdx) visSum += visOf(landmarks[i]);
    let confidence = visSum / coreIdx.length;
    if (confidence < 0.34) return null;

    const sh = { x: (lSh.x + rSh.x) / 2, y: (lSh.y + rSh.y) / 2 };
    const hp = { x: (lHip.x + rHip.x) / 2, y: (lHip.y + rHip.y) / 2 };
    const torsoDx = hp.x - sh.x;
    const torsoDy = hp.y - sh.y;
    const torsoLen = Math.hypot(torsoDx, torsoDy);
    if (torsoLen < 14) return null;
    const upX = -torsoDx / torsoLen;
    const upY = -torsoDy / torsoLen;

    const shoulderW = Math.hypot(lSh.x - rSh.x, lSh.y - rSh.y);
    const shHalf = Math.max(shoulderW / 2, torsoLen * 0.36);

    // Head zone — follows the nose, or sits along the spine if the face is hidden.
    const earDist = ok(lEar, 0.3) && ok(rEar, 0.3) ? Math.hypot(lEar.x - rEar.x, lEar.y - rEar.y) : 0;
    const headW = Math.max(earDist * 1.6, shoulderW * 0.52, torsoLen * 0.5);
    const headH = headW * 1.24;
    let headCx;
    let headCy;
    if (ok(nose, 0.25)) {
      headCx = nose.x;
      headCy = nose.y + headH * 0.04;
    } else if (ok(lEar, 0.3) && ok(rEar, 0.3)) {
      headCx = (lEar.x + rEar.x) / 2;
      headCy = (lEar.y + rEar.y) / 2;
    } else {
      headCx = sh.x + upX * torsoLen * 0.46;
      headCy = sh.y + upY * torsoLen * 0.46;
    }
    const headPx = { x: headCx - headW / 2, y: headCy - headH / 2, w: headW, h: headH };

    // Torso zone — includes shoulders, chest, abdomen and upper arms.
    const shMinX = Math.min(lSh.x, rSh.x);
    const shMaxX = Math.max(lSh.x, rSh.x);
    const hpMinX = Math.min(lHip.x, rHip.x);
    const hpMaxX = Math.max(lHip.x, rHip.x);
    const torsoTop = Math.min(lSh.y, rSh.y, sh.y) - torsoLen * 0.07;
    const torsoBottom = Math.max(lHip.y, rHip.y, hp.y) + torsoLen * 0.11;
    const torsoLeft = Math.min(shMinX, hpMinX) - shHalf * 0.68;
    const torsoRight = Math.max(shMaxX, hpMaxX) + shHalf * 0.68;
    const torsoPx = { x: torsoLeft, y: torsoTop, w: torsoRight - torsoLeft, h: torsoBottom - torsoTop };

    // Legs zone — hips down to ankles (or knees if the feet are hidden).
    const knees = [lKnee, rKnee].filter((p) => ok(p, 0.25));
    const ankles = [lAnk, rAnk].filter((p) => ok(p, 0.25));
    const legsTop = torsoBottom - torsoLen * 0.045;
    let legsBottom;
    if (ankles.length) legsBottom = Math.max(...ankles.map((p) => p.y)) + torsoLen * 0.09;
    else if (knees.length) legsBottom = Math.max(...knees.map((p) => p.y)) + torsoLen * 0.42;
    else legsBottom = hp.y + torsoLen * 1.05;
    legsBottom = Math.max(legsBottom, legsTop + torsoLen * 0.55);
    const legXs = [lHip.x, rHip.x, ...knees.map((p) => p.x), ...ankles.map((p) => p.x)];
    const legPad = Math.max(shoulderW * 0.34, torsoLen * 0.2);
    const legLeft = Math.min(...legXs) - legPad;
    const legRight = Math.max(...legXs) + legPad;
    const legsPx = { x: legLeft, y: legsTop, w: legRight - legLeft, h: legsBottom - legsTop };

    const norm = (r) => ({
      x: r.x / W,
      y: r.y / H,
      w: Math.max(0.006, r.w / W),
      h: Math.max(0.006, r.h / H),
    });
    const zones = { head: norm(headPx), torso: norm(torsoPx), legs: norm(legsPx) };

    const bx1 = Math.min(zones.head.x, zones.torso.x, zones.legs.x);
    const by1 = Math.min(zones.head.y, zones.torso.y, zones.legs.y);
    const bx2 = Math.max(zones.head.x + zones.head.w, zones.torso.x + zones.torso.w, zones.legs.x + zones.legs.w);
    const by2 = Math.max(zones.head.y + zones.head.h, zones.torso.y + zones.torso.h, zones.legs.y + zones.legs.h);
    const bbox = { x: bx1, y: by1, w: bx2 - bx1, h: by2 - by1 };

    // Reject tiny or almost entirely off-screen bodies.
    const ix = Math.max(0, Math.min(1, bx2) - Math.max(0, bx1));
    const iy = Math.max(0, Math.min(1, by2) - Math.max(0, by1));
    const visibleRatio = bbox.w * bbox.h > 0 ? (ix * iy) / (bbox.w * bbox.h) : 0;
    if (visibleRatio < 0.14 || bbox.h < 0.07 || bbox.w < 0.035) return null;
    if (visibleRatio < 0.55) confidence *= 0.9;
    confidence = clamp01(confidence);

    // Skeleton points (normalised) for the optional pose overlay.
    const wanted = [0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
    const points = {};
    for (const i of wanted) {
      const p = pt(i);
      if (p && p.vis >= 0.28) {
        const nx = p.x / W;
        const ny = p.y / H;
        if (nx > -0.15 && nx < 1.15 && ny > -0.15 && ny < 1.15) {
          points[i] = { x: nx, y: ny, v: p.vis };
        }
      }
    }

    return {
      zones,
      bbox,
      center: { x: bbox.x + bbox.w / 2, y: bbox.y + bbox.h / 2 },
      confidence,
      points,
    };
  }
}
