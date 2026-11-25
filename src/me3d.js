// "Me in 3D": every pixel of the camera becomes a dot, pushed back by how far away the
// AI thinks it is. Drag to look at yourself from the side.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export class Me3D {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(0x0a0c10);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 50);
    this.camera.position.set(0, 0, 0.35);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 0, -0.75);
    this.controls.enableDamping = true;
    this.controls.addEventListener('start', () => (this.userAt = performance.now()));
    this.userAt = 0;
    this.cap = 260 * 260;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.cap * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.cap * 3), 3));
    g.setDrawRange(0, 0);
    this.points = new THREE.Points(g, new THREE.PointsMaterial({ size: 0.006, vertexColors: true }));
    this.points.frustumCulled = false;
    this.scene.add(this.points);
    this.cutBackground = true;
    this.mirror = true;
    this.t0 = performance.now();
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = this.canvas.clientWidth || innerWidth, h = this.canvas.clientHeight || innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // n: normalised relative depth (1 = nearest), rgba: matching colour image
  update(n, rgba, w, h, K) {
    const pos = this.points.geometry.attributes.position.array;
    const col = this.points.geometry.attributes.color.array;
    // Faces: nearest ~0.45 m, background ~2 m.
    const s = 1.72, t = 0.5;
    let c = 0;
    for (let v = 0; v < h; v++) {
      for (let u = 0; u < w; u++) {
        const i = v * w + u;
        const d = n[i];
        if (this.cutBackground && d < 0.3) continue;
        const z = 1 / (s * d + t);
        const x = ((u - K.cx) / K.f) * z * (this.mirror ? -1 : 1);
        const y = (-(v - K.cy) / K.f) * z;
        pos[c * 3] = x;
        pos[c * 3 + 1] = y;
        pos[c * 3 + 2] = -z;
        col[c * 3] = rgba[i * 4] / 255;
        col[c * 3 + 1] = rgba[i * 4 + 1] / 255;
        col[c * 3 + 2] = rgba[i * 4 + 2] / 255;
        c++;
        if (c >= this.cap) break;
      }
    }
    this.points.geometry.setDrawRange(0, c);
    this.points.geometry.attributes.position.needsUpdate = true;
    this.points.geometry.attributes.color.needsUpdate = true;
  }

  frame() {
    // Gentle side-to-side sway until you drag it yourself, so the 3D is obvious on video.
    if (performance.now() - this.userAt > 4000) {
      const a = Math.sin((performance.now() - this.t0) / 1800) * 0.55;
      const r = 1.1;
      this.camera.position.set(Math.sin(a) * r, 0.05, -0.75 + Math.cos(a) * r);
      this.controls.target.set(0, 0, -0.75);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}
