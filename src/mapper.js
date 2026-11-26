// Turns one depth picture + where the phone was into a 3D "occupancy" map:
// space is cut into 10 cm cubes, and each cube is either filled (something is there)
// or not. This is the same idea as Tesla's occupancy network output, built the slow,
// simple way: lift every pixel into 3D and drop it into a cube.
import { apply } from './pose.js';

export const VS = 0.1; // cube size, metres

export const vkey = (ix, iy, iz) => ((ix + 1024) * 2048 + (iy + 1024)) * 128 + (iz + 16);
export function vdecode(k) {
  const iz = (k % 128) - 16;
  const k2 = Math.floor(k / 128);
  return [Math.floor(k2 / 2048) - 1024, (k2 % 2048) - 1024, iz];
}
export const fkey = (ix, iy) => (ix + 1024) * 2048 + (iy + 1024);
export const fdecode = (k) => [Math.floor(k / 2048) - 1024, (k % 2048) - 1024];

// Camera focal length in model pixels, from the video size, crop and lens field of view.
export function intrinsics(w, h, fovLongDeg, cropFracLong = 1) {
  const long = Math.max(w, h);
  const half = Math.atan(Math.tan((fovLongDeg / 2) * Math.PI / 180) * cropFracLong);
  return { f: long / 2 / Math.tan(half), cx: w / 2, cy: h / 2 };
}

// The AI gives "relative" depth (near/far, no units). Normalise each frame to 0..1.
export function normalise(raw, stride = 5) {
  const s = [];
  for (let i = 0; i < raw.length; i += stride) s.push(raw[i]);
  s.sort((a, b) => a - b);
  const lo = s[Math.floor(s.length * 0.02)];
  const hi = s[Math.floor(s.length * 0.98)];
  const span = Math.max(1e-6, hi - lo);
  const n = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) n[i] = Math.min(1.05, Math.max(0, (raw[i] - lo) / span));
  n.lo = lo;
  n.span = span;
  return n;
}

export class Store {
  // Plain occupied set: what gets drawn and what gets sent to the viewer.
  constructor() {
    this.occ = new Map(); // vkey -> 0xRRGGBB
    this.floor = new Set(); // fkey
    this.version = 0;
  }
  clear() {
    this.occ.clear();
    this.floor.clear();
    this.version++;
  }
}

export class Mapper {
  constructor() {
    this.cells = new Map(); // vkey -> {w, r, g, b}
    this.store = new Store();
    this.maxRange = 5.0;
    this.ceiling = 2.3;
    this.threshold = 2.5;
    // inverse depth (1/metres) = s * n + t. Starts with a guess, then learns from the floor.
    this.s = 1.875;
    this.t = 0.125;
    this.scaleLocked = false;
    this.maxStale = 0;
    this.prev = null;
    this.rejects = 0;
    this.floorFits = 0;
    this.lastFit = null;
  }

  reset() {
    this.cells.clear();
    this.store.clear();
    this.floorFits = 0;
    this.prev = null;
  }

  // Tesla knows exactly how high each camera sits on the car. We know roughly how high
  // you hold the phone. Any pixel looking down at the floor then has a known distance,
  // which turns the AI's relative depth into metres.
  fitScale(n, w, h, K, R, camH) {
    const xs = [], ys = [];
    const step = 6;
    for (let v = 0; v < h; v += step) {
      for (let u = 0; u < w; u += step) {
        const x = (u - K.cx) / K.f, y = -(v - K.cy) / K.f;
        const r = apply(R, x, y, -1);
        const len = Math.hypot(r[0], r[1], r[2]);
        if (r[2] / len > -0.3) continue; // not looking down enough
        const z = camH / -r[2];
        if (z > 4.5) continue;
        const nv = n[v * w + u];
        if (nv <= 0.01 || nv >= 1.0) continue;
        xs.push(nv);
        ys.push(1 / z);
      }
    }
    const N = xs.length;
    this.samples = { xs, ys, s: 0, t: 0, ok: false };
    if (N < 30) return null;
    let best = null, bestIn = 0;
    for (let it = 0; it < 150; it++) {
      const i = (Math.random() * N) | 0, j = (Math.random() * N) | 0;
      const dn = xs[i] - xs[j];
      if (Math.abs(dn) < 0.04) continue;
      const s = (ys[i] - ys[j]) / dn;
      const t = ys[i] - s * xs[i];
      if (s <= 0.05 || t < 0.02 || t > 1.5) continue;
      let c = 0;
      for (let k = 0; k < N; k++) if (Math.abs(s * xs[k] + t - ys[k]) < 0.05 * ys[k]) c++;
      if (c > bestIn) { bestIn = c; best = [s, t]; }
    }
    if (!best || bestIn < Math.max(25, N * 0.3)) return null;
    // least squares on the inliers
    let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
    for (let k = 0; k < N; k++) {
      if (Math.abs(best[0] * xs[k] + best[1] - ys[k]) < 0.05 * ys[k]) {
        sx += xs[k]; sy += ys[k]; sxx += xs[k] * xs[k]; sxy += xs[k] * ys[k]; m++;
      }
    }
    const den = m * sxx - sx * sx;
    if (Math.abs(den) < 1e-9) return null;
    const s = (m * sxy - sx * sy) / den;
    const t = (sy - s * sx) / m;
    if (s <= 0.05 || t < 0.02) return null;
    this.samples = { xs, ys, s, t, ok: true };
    return { s, t, inliers: m / N, n: N };
  }

  // frame: {raw, w, h, rgba, K, R, pos, camH}
  integrate(frame) {
    const { w, h, rgba, K, R, pos } = frame;
    const n = normalise(frame.raw);
    if (!this.scaleLocked) {
      let fit = this.fitScale(n, w, h, K, R, pos[2]);
      this.lastFit = fit;
      // The AI's depth scale changes every frame, so each frame gets its own fit.
      // No floor in view? Reuse the last good one (close enough for a few frames).
      // Sanity check against the last good fit (the AI's scale drifts slowly between
      // frames). A table top looks like "floor" with the wrong height; this catches it.
      if (fit && this.prev && this.rejects < 6) {
        const ps = this.prev.S * n.span, pt = this.prev.S * n.lo + this.prev.T;
        const off = (a) => Math.abs((fit.s * a + fit.t) / (ps * a + pt) - 1);
        if (off(0.3) > 0.2 || off(0.8) > 0.2) { this.rejects++; this.lastFit = null; fit = null; if (this.samples) this.samples.rejected = true; }
      }
      if (fit) {
        this.rejects = 0;
        this.prev = { S: fit.s / n.span, T: fit.t - (fit.s * n.lo) / n.span };
        this.s = fit.s;
        this.t = fit.t;
        this.floorFits++;
        this.staleFrames = 0;
      } else {
        this.staleFrames = (this.staleFrames || 0) + 1;
      }
    }
    const inv = new Float32Array(n.length);
    for (let i = 0; i < n.length; i++) inv[i] = this.s * n[i] + this.t;

    // Without a fresh floor fit the metres are a guess, so show the frame but don't map it.
    const mapIt = this.scaleLocked || (this.floorFits > 0 && this.staleFrames <= this.maxStale);
    const added = [], removed = [], floorAdded = [];
    let carved = 0;
    const touched = new Set();
    const cells = this.cells;
    const st = 2;
    const live = [];
    for (let v = 0; v < h - st; v += st) {
      for (let u = 0; u < w - st; u += st) {
        const i = v * w + u;
        const id = inv[i];
        if (id <= 0) continue;
        // skip "flying pixels" on object edges
        const e1 = Math.abs(id - inv[i + st]) / id, e2 = Math.abs(id - inv[i + st * w]) / id;
        if (e1 > 0.06 || e2 > 0.06) continue;
        const z = 1 / id;
        if (z < 0.25 || z > this.maxRange) continue;
        const x = (u - K.cx) / K.f, y = -(v - K.cy) / K.f;
        const r = apply(R, x, y, -1);
        const px = pos[0] + r[0] * z, py = pos[1] + r[1] * z, pz = pos[2] + r[2] * z;
        const col = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
        live.push(px, py, pz, col);
        if (!mapIt) continue;
        const ix = Math.floor(px / VS), iy = Math.floor(py / VS);
        if (pz < 0.08) {
          const fk = fkey(ix, iy);
          if (!this.store.floor.has(fk)) { this.store.floor.add(fk); floorAdded.push(fk); }
          continue;
        }
        if (pz > this.ceiling) continue;
        const iz = Math.floor(pz / VS);
        const k = vkey(ix, iy, iz);
        let c = cells.get(k);
        if (!c) { c = { w: 0, r: 0, g: 0, b: 0 }; cells.set(k, c); }
        const wt = 1 / (1 + 0.25 * z);
        c.w = Math.min(12, c.w + wt);
        const a = 0.25;
        c.r += ((col >> 16 & 255) - c.r) * a;
        c.g += ((col >> 8 & 255) - c.g) * a;
        c.b += ((col & 255) - c.b) * a;
        touched.add(k);
      }
    }

    // Free-space carving: the camera saw *through* these cubes, so they must be empty.
    // This erases ghosts (people walking past, early wrong guesses).
    for (let v = 4; mapIt && v < h - 4; v += 10) {
      for (let u = 4; u < w - 4; u += 10) {
        const id = inv[v * w + u];
        if (id <= 0) continue;
        const z = Math.min(1 / id, this.maxRange);
        const x = (u - K.cx) / K.f, y = -(v - K.cy) / K.f;
        const r = apply(R, x, y, -1);
        const len = Math.hypot(r[0], r[1], r[2]) * z;
        const stepT = VS / len;
        for (let t = 0.3 / len; t < 1 - (0.25 / len); t += stepT) {
          const pz = pos[2] + r[2] * z * t;
          const k = vkey(Math.floor((pos[0] + r[0] * z * t) / VS), Math.floor((pos[1] + r[1] * z * t) / VS), Math.floor(pz / VS));
          const c = cells.get(k);
          if (c) { c.w -= 0.6; touched.add(k); carved++; }
        }
      }
    }

    for (const k of touched) {
      const c = cells.get(k);
      const was = this.store.occ.has(k);
      if (c.w <= -1) { cells.delete(k); }
      const on = c.w >= this.threshold;
      if (on) {
        const col = (c.r << 16) | (c.g << 8) | c.b;
        this.store.occ.set(k, col);
        if (!was) added.push(k, col);
      } else if (was) {
        this.store.occ.delete(k);
        removed.push(k);
      }
    }
    if (added.length || removed.length || floorAdded.length) this.store.version++;
    return { added, removed, floorAdded, live, n, inv, carved, mapped: mapIt };
  }
}
