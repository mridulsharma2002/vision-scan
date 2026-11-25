// Where is the phone, and which way is it pointing?
// Rotation comes from the gyro/compass sensors (DeviceOrientation).
// Position comes from counting footsteps (DeviceMotion), like a car counting wheel turns.
// World frame: x = right, y = forward (the way you faced when you tapped Start), z = up. Metres.

const D = Math.PI / 180;

// W3C DeviceOrientation: device frame -> earth frame, R = Rz(a) Rx(b) Ry(g). Row-major 3x3.
export function eulerToMatrix(alpha, beta, gamma) {
  const cA = Math.cos(alpha * D), sA = Math.sin(alpha * D);
  const cB = Math.cos(beta * D), sB = Math.sin(beta * D);
  const cG = Math.cos(gamma * D), sG = Math.sin(gamma * D);
  return [
    cA * cG - sA * sB * sG, -cB * sA, cG * sA * sB + cA * sG,
    cG * sA + cA * sB * sG, cA * cB, sA * sG - cA * cG * sB,
    -cB * sG, sB, cB * cG,
  ];
}

export function mul3(a, b) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
}

export function rotZ(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

export function apply(R, x, y, z) {
  return [R[0] * x + R[1] * y + R[2] * z, R[3] * x + R[4] * y + R[5] * z, R[6] * x + R[7] * y + R[8] * z];
}

function screenAngle() {
  const a = screen.orientation?.angle ?? window.orientation ?? 0;
  return Number(a) || 0;
}

export class Pose {
  constructor() {
    this.height = 1.35; // phone held at chest height
    this.stepLen = 0.65;
    this.stepSensitivity = 0.9; // m/s^2 above gravity that counts as a footstep
    this.walking = true;
    this.pos = [0, 0, this.height];
    this.Rdev = null; // device -> earth
    this.yaw0 = null;
    this.steps = 0;
    this.trail = [[0, 0]];
    this.hasSensors = false;
    this.la = 9.81;
    this.armed = true;
    this.lastStep = 0;
    this.onStep = null;
  }

  static needsPermission() {
    return typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function';
  }

  // Must be called from a tap on iPhone.
  async requestPermission() {
    try {
      if (Pose.needsPermission()) {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') return false;
      }
      if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
        await DeviceMotionEvent.requestPermission().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  start() {
    this._ori = (e) => {
      if (e.alpha == null) return;
      this.hasSensors = true;
      const R = mul3(eulerToMatrix(e.alpha, e.beta, e.gamma), rotZ(-screenAngle() * D));
      this.Rdev = R;
      if (this.yaw0 == null) this.zero();
    };
    this._mot = (e) => this.motion(e);
    addEventListener('deviceorientation', this._ori);
    addEventListener('devicemotion', this._mot);
  }

  stop() {
    removeEventListener('deviceorientation', this._ori);
    removeEventListener('devicemotion', this._mot);
  }

  // "Forward" = wherever the camera points right now.
  zero() {
    if (!this.Rdev) return;
    const f = apply(this.Rdev, 0, 0, -1);
    this.yaw0 = Math.hypot(f[0], f[1]) > 0.2 ? Math.atan2(f[0], f[1]) : 0;
  }

  reset() {
    this.pos = [0, 0, this.height];
    this.trail = [[0, 0]];
    this.steps = 0;
    this.zero();
  }

  // Camera (screen frame) -> world rotation.
  get R() {
    if (!this.Rdev) return null;
    return mul3(rotZ(this.yaw0 || 0), this.Rdev);
  }

  forward() {
    const R = this.R;
    if (!R) return [0, 1, 0];
    return apply(R, 0, 0, -1);
  }

  motion(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null) return;
    const a = Math.hypot(g.x, g.y, g.z);
    this.la = this.la * 0.6 + a * 0.4;
    const now = performance.now();
    if (this.la < 9.81 + 0.25) this.armed = true;
    if (this.armed && this.la > 9.81 + this.stepSensitivity && now - this.lastStep > 330) {
      this.armed = false;
      this.lastStep = now;
      this.step();
    }
  }

  step(len = this.stepLen) {
    if (!this.walking) return;
    const f = this.forward();
    const h = Math.hypot(f[0], f[1]);
    if (h < 0.3) return; // phone pointed at the floor: don't guess a direction
    this.pos[0] += (f[0] / h) * len;
    this.pos[1] += (f[1] / h) * len;
    this.steps++;
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 400) this.trail.shift();
    this.onStep?.();
  }

  // "Hold to walk": glide forward while the button is held. Works when footsteps don't register.
  glide(dt, speed = 0.7) {
    const f = this.forward();
    const h = Math.hypot(f[0], f[1]);
    if (h < 0.3) return;
    this.pos[0] += (f[0] / h) * speed * dt;
    this.pos[1] += (f[1] / h) * speed * dt;
    const last = this.trail[this.trail.length - 1];
    if (Math.hypot(this.pos[0] - last[0], this.pos[1] - last[1]) > 0.15) this.trail.push([this.pos[0], this.pos[1]]);
  }

  snapshot() {
    const R = this.R;
    return R ? { R, pos: [this.pos[0], this.pos[1], this.height] } : null;
  }
}
