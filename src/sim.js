// A pretend room for the demo (and for testing without a phone).
// It produces exactly what a phone would: a camera picture, a *relative* depth picture
// (like the AI gives, no units), and the phone's rotation + position.

const ROOM = { x0: -3, x1: 3, y0: -2.5, y1: 2.5, z1: 2.6 };
const OBJS = [
  { name: 'couch', a: [-2.7, -2.4, 0], b: [-0.9, -1.5, 0.8], col: [70, 92, 140] },
  { name: 'table', a: [0.4, 0.2, 0], b: [1.6, 1.0, 0.74], col: [150, 105, 70] },
  { name: 'shelf', a: [2.55, -1.2, 0], b: [3.0, 0.6, 1.9], col: [190, 180, 160] },
  { name: 'plant', a: [-2.6, 1.8, 0], b: [-2.1, 2.3, 1.3], col: [60, 140, 80] },
  { name: 'chair', a: [1.9, 1.5, 0], b: [2.4, 2.0, 0.95], col: [200, 80, 60] },
  { name: 'pillar', a: [-0.2, -0.3, 0], b: [0.2, 0.1, 2.6], col: [160, 160, 170] },
];

function hitBox(o, d, a, b) {
  let t0 = 1e-4, t1 = 1e9, axis = -1;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < a[i] || o[i] > b[i]) return null;
      continue;
    }
    let ta = (a[i] - o[i]) / d[i], tb = (b[i] - o[i]) / d[i];
    if (ta > tb) [ta, tb] = [tb, ta];
    if (ta > t0) { t0 = ta; axis = i; }
    if (tb < t1) t1 = tb;
    if (t0 > t1) return null;
  }
  return { t: t0, axis };
}

function trace(o, d) {
  // inside of the room
  let best = 1e9, col = [200, 200, 205], axis = 2;
  for (let i = 0; i < 3; i++) {
    const lo = i === 0 ? ROOM.x0 : i === 1 ? ROOM.y0 : 0;
    const hi = i === 0 ? ROOM.x1 : i === 1 ? ROOM.y1 : ROOM.z1;
    if (d[i] > 1e-9) { const t = (hi - o[i]) / d[i]; if (t < best) { best = t; axis = i; } }
    else if (d[i] < -1e-9) { const t = (lo - o[i]) / d[i]; if (t < best) { best = t; axis = i; } }
  }
  let obj = null;
  for (const b of OBJS) {
    const h = hitBox(o, d, b.a, b.b);
    if (h && h.t < best) { best = h.t; obj = b; axis = h.axis; }
  }
  const p = [o[0] + d[0] * best, o[1] + d[1] * best, o[2] + d[2] * best];
  if (obj) col = obj.col;
  else if (axis === 2 && d[2] < 0) {
    // wooden floor planks
    const plank = (Math.floor(p[0] / 0.25) + Math.floor(p[1] / 1.2) * 3) % 4;
    col = [120 + plank * 12, 90 + plank * 8, 62 + plank * 5];
  } else if (axis === 2) col = [230, 230, 232];
  else col = axis === 0 ? [214, 208, 196] : [196, 202, 210];
  const shade = axis === 2 ? 1 : axis === 0 ? 0.86 : 0.93;
  return { t: best, col: col.map((c) => Math.min(255, c * shade)) };
}

export function camR(yaw, pitch) {
  const f = [Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch)];
  const r = [Math.cos(yaw), -Math.sin(yaw), 0];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  // columns: right, up, back(-f)
  return [r[0], u[0], -f[0], r[1], u[1], -f[1], r[2], u[2], -f[2]];
}

// A slow walk around the room, looking around, phone tilted a bit down.
export function simPose(T) {
  const loop = 40; // seconds per lap
  const s = (T % loop) / loop;
  const path = [[-1.6, 0.9], [1.2, 1.5], [1.6, -1.0], [-0.5, -1.3], [-1.6, 0.9]];
  const seg = s * (path.length - 1);
  const i = Math.floor(seg), f = seg - i;
  const a = path[i], b = path[i + 1];
  const x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f;
  const yaw = T * 0.45 + Math.sin(T * 0.3) * 0.6;
  const pitch = -0.32 + Math.sin(T * 0.7) * 0.12;
  return { R: camR(yaw, pitch), pos: [x, y, 1.35] };
}

export function simFrame(T, w, h, K) {
  const { R, pos } = simPose(T);
  const rgba = new Uint8ClampedArray(w * h * 4);
  const raw = new Float32Array(w * h);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const x = (u - K.cx) / K.f, y = -(v - K.cy) / K.f;
      const d = [R[0] * x + R[1] * y - R[2], R[3] * x + R[4] * y - R[5], R[6] * x + R[7] * y - R[8]];
      const hit = trace(pos, d);
      const i = v * w + u;
      // hit.t is along a ray whose camera-z length is 1, so t = depth in metres.
      raw[i] = 3.1 / hit.t + 0.55 + (Math.random() - 0.5) * 0.03;
      const noise = (Math.random() - 0.5) * 10;
      rgba[i * 4] = hit.col[0] + noise;
      rgba[i * 4 + 1] = hit.col[1] + noise;
      rgba[i * 4 + 2] = hit.col[2] + noise;
      rgba[i * 4 + 3] = 255;
    }
  }
  return { rgba, raw, R, pos };
}

export const SIM_ROOM = { ROOM, OBJS };
