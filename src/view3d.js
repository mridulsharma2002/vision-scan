// The 3D view: filled cubes (occupancy), seen floor (drivable space), each phone as a
// little camera with its walking trail, plus the live point cloud of the current frame.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { VS, vdecode, fdecode } from './mapper.js';

// Height colours, low to high, like an occupancy visualiser.
const HEIGHT_COLS = [0x3b5bdb, 0x1c9bd6, 0x12b886, 0x94d82d, 0xfab005, 0xff6b6b].map((c) => new THREE.Color(c));
// "Tesla" look: calm grey-white blocks, a touch lighter the higher they are.
const TL = new THREE.Color(0x6f7a89), TH = new THREE.Color(0xe6ebf2);
function teslaColor(z, out) {
  return out.copy(TL).lerp(TH, Math.max(0, Math.min(1, z / 2.0)));
}
function heightColor(z, out) {
  const t = Math.max(0, Math.min(0.999, z / 2.3)) * (HEIGHT_COLS.length - 1);
  const i = Math.floor(t);
  return out.copy(HEIGHT_COLS[i]).lerp(HEIGHT_COLS[i + 1], t - i);
}

export class View3D {
  constructor(canvas, { maxCubes = 80000 } = {}) {
    this.canvas = canvas;
    const r = (this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false }));
    r.setPixelRatio(Math.min(devicePixelRatio, 2));
    r.setClearColor(0x0a0c10);
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x0a0c10, 12, 30);
    // z-up like the map
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.05, 200);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(-4, -6, 6);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.target.set(0, 0, 0.5);
    this.controls.addEventListener('start', () => { if (this.mode !== 'free') this.setMode('free'); this.onUser?.(); });

    this.scene.add(new THREE.HemisphereLight(0xdde6ff, 0x202530, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(3, -4, 8);
    this.scene.add(sun);

    const grid = new THREE.GridHelper(40, 40, 0x1f2630, 0x161b22);
    grid.rotation.x = Math.PI / 2;
    this.scene.add(grid);

    this.maxCubes = maxCubes;
    const box = new THREE.BoxGeometry(VS * 0.9, VS * 0.9, VS * 0.9);
    this.cubes = new THREE.InstancedMesh(box, new THREE.MeshLambertMaterial(), maxCubes);
    this.cubes.count = 0;
    this.cubes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.cubes.setColorAt(0, new THREE.Color());
    this.cubes.frustumCulled = false; // instances move around; don't cull on a stale bound
    this.scene.add(this.cubes);

    const tile = new THREE.PlaneGeometry(VS * 0.96, VS * 0.96);
    this.floor = new THREE.InstancedMesh(tile, new THREE.MeshBasicMaterial({ color: 0x2b3340 }), 60000);
    this.floor.count = 0;
    this.floor.frustumCulled = false;
    this.scene.add(this.floor);

    this.live = new THREE.Points(
      new THREE.BufferGeometry(),
      new THREE.PointsMaterial({ size: 0.035, vertexColors: true, sizeAttenuation: true, transparent: true, opacity: 0.9 })
    );
    this.live.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 20000), 3));
    this.live.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(3 * 20000), 3));
    this.live.geometry.setDrawRange(0, 0);
    this.live.frustumCulled = false;
    this.scene.add(this.live);

    this.agents = new Map();
    this.colorMode = 'tesla';
    this.mode = 'chase';
    this.follow = null;
    this._m = new THREE.Matrix4();
    this._c = new THREE.Color();
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = this.canvas.clientWidth || innerWidth, h = this.canvas.clientHeight || innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setMode(m) {
    this.mode = m;
    this.onMode?.(m);
  }

  // stores: [{store, color}] ; draws the union.
  sync(stores) {
    const v = stores.map((s) => s.store.version).join(',') + this.colorMode;
    if (v === this._v) return;
    this._v = v;
    let i = 0;
    for (const { store, color } of stores) {
      const tint = color != null ? new THREE.Color(color) : null;
      for (const [k, col] of store.occ) {
        if (i >= this.maxCubes) break;
        const [ix, iy, iz] = vdecode(k);
        const z = (iz + 0.5) * VS;
        this._m.makeTranslation((ix + 0.5) * VS, (iy + 0.5) * VS, z);
        this.cubes.setMatrixAt(i, this._m);
        if (this.colorMode === 'real') this._c.setRGB((col >> 16 & 255) / 255, (col >> 8 & 255) / 255, (col & 255) / 255, THREE.SRGBColorSpace);
        else if (this.colorMode === 'phone' && tint) this._c.copy(tint);
        else if (this.colorMode === 'tesla') teslaColor(z, this._c);
        else heightColor(z, this._c);
        this.cubes.setColorAt(i, this._c);
        i++;
      }
    }
    this.cubes.count = i;
    this.cubes.instanceMatrix.needsUpdate = true;
    if (this.cubes.instanceColor) this.cubes.instanceColor.needsUpdate = true;
    let j = 0;
    const seen = new Set();
    for (const { store } of stores) {
      for (const k of store.floor) {
        if (j >= 60000 || seen.has(k)) continue;
        seen.add(k);
        const [ix, iy] = fdecode(k);
        this._m.makeTranslation((ix + 0.5) * VS, (iy + 0.5) * VS, 0.002);
        this.floor.setMatrixAt(j++, this._m);
      }
    }
    this.floor.count = j;
    this.floor.instanceMatrix.needsUpdate = true;
    this.cubeCount = i;
  }

  setLive(live) {
    const pos = this.live.geometry.attributes.position.array;
    const col = this.live.geometry.attributes.color.array;
    const n = Math.min(live.length / 4, 20000);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = live[i * 4];
      pos[i * 3 + 1] = live[i * 4 + 1];
      pos[i * 3 + 2] = live[i * 4 + 2];
      const c = live[i * 4 + 3];
      col[i * 3] = ((c >> 16) & 255) / 255;
      col[i * 3 + 1] = ((c >> 8) & 255) / 255;
      col[i * 3 + 2] = (c & 255) / 255;
    }
    this.live.geometry.setDrawRange(0, n);
    this.live.geometry.attributes.position.needsUpdate = true;
    this.live.geometry.attributes.color.needsUpdate = true;
  }

  agent(id, color = 0x4dabf7) {
    let a = this.agents.get(id);
    if (a) return a;
    const g = new THREE.Group();
    // camera frustum, pointing along -z in its own frame
    const s = 0.22, d = 0.32;
    const pts = [0, 0, 0, -s, s * 1.3, -d, 0, 0, 0, s, s * 1.3, -d, 0, 0, 0, s, -s * 1.3, -d, 0, 0, 0, -s, -s * 1.3, -d,
      -s, s * 1.3, -d, s, s * 1.3, -d, s, s * 1.3, -d, s, -s * 1.3, -d, s, -s * 1.3, -d, -s, -s * 1.3, -d, -s, -s * 1.3, -d, -s, s * 1.3, -d];
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    g.add(new THREE.LineSegments(fg, new THREE.LineBasicMaterial({ color })));
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 12), new THREE.MeshBasicMaterial({ color }));
    g.add(dot);
    g.matrixAutoUpdate = false;
    this.scene.add(g);
    const trail = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.7 }));
    trail.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 500), 3));
    trail.geometry.setDrawRange(0, 0);
    this.scene.add(trail);
    a = { g, trail, color, R: null, pos: [0, 0, 1.35] };
    this.agents.set(id, a);
    return a;
  }

  removeAgent(id) {
    const a = this.agents.get(id);
    if (!a) return;
    this.scene.remove(a.g, a.trail);
    this.agents.delete(id);
  }

  setAgentPose(id, R, pos, trailPts) {
    const a = this.agent(id);
    a.R = R;
    a.pos = pos;
    const m = new THREE.Matrix4().set(R[0], R[1], R[2], pos[0], R[3], R[4], R[5], pos[1], R[6], R[7], R[8], pos[2], 0, 0, 0, 1);
    a.g.matrix.copy(m);
    if (trailPts) {
      const arr = a.trail.geometry.attributes.position.array;
      const n = Math.min(500, trailPts.length);
      const off = trailPts.length - n;
      for (let i = 0; i < n; i++) {
        arr[i * 3] = trailPts[off + i][0];
        arr[i * 3 + 1] = trailPts[off + i][1];
        arr[i * 3 + 2] = 0.02;
      }
      a.trail.geometry.setDrawRange(0, n);
      a.trail.geometry.attributes.position.needsUpdate = true;
    }
  }

  frame() {
    const a = this.follow && this.agents.get(this.follow);
    if (a && a.R && this.mode !== 'free') {
      const f = [-a.R[2], -a.R[5]];
      const h = Math.hypot(f[0], f[1]) || 1;
      const fx = f[0] / h, fy = f[1] / h;
      const tgt = new THREE.Vector3(a.pos[0] + fx * 1.2, a.pos[1] + fy * 1.2, 0.4);
      let want;
      if (this.mode === 'chase') want = new THREE.Vector3(a.pos[0] - fx * 2.0, a.pos[1] - fy * 2.0, 4.3);
      else want = new THREE.Vector3(a.pos[0] - fx * 1.5, a.pos[1] - fy * 1.5, 8.5);
      this.camera.position.lerp(want, 0.08);
      this.controls.target.lerp(tgt, 0.12);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}
