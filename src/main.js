import { Pose } from './pose.js';
import { Mapper, Store, intrinsics, normalise } from './mapper.js';
import { View3D } from './view3d.js';
import { Me3D } from './me3d.js';
import { simFrame, camR } from './sim.js';
import { Link, newRoomCode } from './net.js';
import QRCode from 'qrcode';
import { Hood } from './hood.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const PALETTE = [0x3e8bff, 0xff922b, 0x51cf66, 0xf06595, 0xfcc419, 0x22b8cf, 0xcc5de8, 0xff6b6b];
const hex = (c) => '#' + c.toString(16).padStart(6, '0');
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ---------- routing ----------
document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => (location.hash = b.dataset.go)));
addEventListener('hashchange', () => location.reload());
$('back').onclick = () => { location.href = location.pathname + (params.get('room') ? `?room=${params.get('room')}` : ''); };
const MODE = location.hash.slice(1);

// ---------- shared state ----------
let fov = MODE === 'me' ? 70 : 67;
let running = false;
let facing = 'environment';
const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
let roomCode = [params.get('room'), store.get('vs-room')].map(cleanCode).find((c) => c.length >= 4) || newRoomCode();
store.set('vs-room', roomCode);
const myId = Math.random().toString(36).slice(2, 8);
const myColor = PALETTE[parseInt(myId, 36) % PALETTE.length];

const pose = new Pose();
const mapper = new Mapper();
let view = null, me3d = null, link = null, hood = null;
let worker = null, busy = false, frameId = 0, pending = null;
let fps = 0, lastDone = 0, lastMs = 0, device = '';
let gliding = false;
let pendingDelta = { add: [], del: [], fl: [] };
let lastSnap = null;

function setStat(s) { $('stat').textContent = s; }

// ---------- depth AI ----------
// ---------- crash-safe engine choice ----------
// iPhones can kill a tab that uses too much memory ("A problem repeatedly occurred").
// We note when the AI starts; if the page dies before it has run cleanly for 15 s,
// the next visit drops to a lighter setting automatically.
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const PROFILES = [
  { name: 'GPU', prefer: 'gpu', w: 196, h: 252 },
  { name: 'CPU', prefer: 'cpu', w: 168, h: 224 },
  { name: 'CPU lite', prefer: 'cpu', w: 126, h: 168 },
];
const chosen = store.get('vs-engine'); // 'auto' | '0' | '1' | '2'
let level = chosen && chosen !== 'auto' ? +chosen : IOS ? 1 : 0;
const crashed = +(store.get('vs-crash') || 0);
let crashNote = '';
if ((!chosen || chosen === 'auto') && crashed > 0) {
  level = Math.min(2, level + crashed);
  crashNote = 'Last time this page ran out of memory, so it is using a lighter setting.';
}
const PROFILE = PROFILES[level];
function armCrashGuard() {
  store.set('vs-crash', String(Math.min(2, crashed + 1)));
  setTimeout(() => store.set('vs-crash', '0'), 15000);
}

function loadModel() {
  return new Promise((resolve, reject) => {
    worker = new Worker(new URL('./depth-worker.js', import.meta.url), { type: 'module' });
    const files = {};
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') {
        files[m.file] = [m.loaded, m.total];
        let a = 0, b = 0;
        for (const [l, t] of Object.values(files)) { a += l; b += t; }
        $('loadBar').style.width = ((a / b) * 100).toFixed(1) + '%';
        $('loadMsg').textContent = `Loading the depth AI… ${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} MB`;
        $('loadSub').textContent = crashNote || `Engine: ${PROFILE.name}. Cached after the first time.`;
      } else if (m.type === 'ready') {
        device = m.device === 'webgpu' ? 'GPU' : 'CPU';
        $('load').hidden = true;
        if (crashNote) setStat(crashNote);
        resolve();
      } else if (m.type === 'error') {
        $('loadMsg').textContent = 'The depth AI could not start on this browser.';
        $('loadSub').textContent = m.message;
        reject(new Error(m.message));
      } else if (m.type === 'depth') {
        onDepth(m);
      }
    };
    armCrashGuard();
    worker.postMessage({ type: 'load', prefer: PROFILE.prefer, w: PROFILE.w, h: PROFILE.h });
  });
}

// ---------- camera ----------
const video = $('vid');
let newFrame = false, lastVT = -1;
async function startCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: facing }, width: { ideal: 640 }, height: { ideal: 480 } },
  });
  video.srcObject = stream;
  await video.play().catch(() => {});
  // Only run the AI on frames the camera actually delivered (saves battery and heat).
  if (video.requestVideoFrameCallback) {
    const onVF = () => { newFrame = true; video.requestVideoFrameCallback(onVF); };
    video.requestVideoFrameCallback(onVF);
  } else {
    setInterval(() => { if (video.currentTime !== lastVT) { lastVT = video.currentTime; newFrame = true; } }, 16);
  }
  const s = stream.getVideoTracks()[0]?.getSettings?.() || {};
  if (s.facingMode === 'user' || (facing === 'user' && !s.facingMode)) $('pip').classList.add('mirror');
}

const cap = document.createElement('canvas');
const capCtx = cap.getContext('2d', { willReadFrequently: true });
function grab() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const portrait = vh >= vw;
  const w = portrait ? PROFILE.w : PROFILE.h, h = portrait ? PROFILE.h : PROFILE.w;
  cap.width = w; cap.height = h;
  const ta = w / h, va = vw / vh;
  let sx = 0, sy = 0, sw = vw, sh = vh;
  if (va > ta) { sw = vh * ta; sx = (vw - sw) / 2; } else { sh = vw / ta; sy = (vh - sh) / 2; }
  capCtx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
  const rgba = capCtx.getImageData(0, 0, w, h).data;
  const cropLong = portrait ? sh / vh : sw / vw;
  return { rgba, w, h, K: intrinsics(w, h, fov, cropLong) };
}

function fallbackPose() {
  // Laptop / no motion sensors: pretend the camera looks straight ahead, slightly down.
  return { R: camR(0, -0.35), pos: [0, 0, pose.height] };
}

function pump() {
  if (!running || busy || !worker || MODE === 'demo' || !newFrame) return;
  newFrame = false;
  const fr = grab();
  if (!fr) return;
  let snap = null;
  if (MODE === 'scan') snap = pose.snapshot() || fallbackPose();
  busy = true;
  pending = { fr, snap, id: ++frameId };
  const copy = fr.rgba.slice();
  worker.postMessage({ type: 'frame', id: pending.id, rgba: copy, w: fr.w, h: fr.h }, [copy.buffer]);
}

function resample(src, sw, sh, w, h) {
  if (sw === w && sh === h) return src;
  const out = new Float32Array(w * h);
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) out[v * w + u] = src[Math.floor((v * sh) / h) * sw + Math.floor((u * sw) / w)];
  return out;
}

function onDepth(m) {
  busy = false;
  const p = pending;
  if (!p || m.id !== p.id) return;
  if (m.error) { setStat('depth error: ' + m.error); return; }
  lastMs = m.ms;
  const { fr, snap } = p;
  const raw = resample(m.depth, m.w, m.h, fr.w, fr.h);
  handleFrame(raw, fr, snap);
  pump();
}

function tick() {
  const now = performance.now();
  if (lastDone) fps = fps * 0.8 + (1000 / (now - lastDone)) * 0.2;
  lastDone = now;
}

function handleFrame(raw, fr, snap) {
  tick();
  if (MODE === 'me') {
    const n = normalise(raw);
    me3d.update(n, fr.rgba, fr.w, fr.h, fr.K);
    drawPip(fr.rgba, n, fr.w, fr.h);
    hood?.update({ rgba: fr.rgba, w: fr.w, h: fr.h, n, ms: lastMs, device, turbo: TURBO, samples: null, res: { live: [], added: [], removed: [] }, total: 0, pos: null });
    setStat(`AI on ${device} · ${fps.toFixed(1)} fps · ${lastMs.toFixed(0)} ms per frame`);
    return;
  }
  lastSnap = snap;
  const res = mapper.integrate({ raw, w: fr.w, h: fr.h, rgba: fr.rgba, K: fr.K, R: snap.R, pos: snap.pos });
  view.setLive(res.live);
  view.sync([{ store: mapper.store, color: myColor }]);
  drawPip(fr.rgba, res.n, fr.w, fr.h);
  hood?.update({ rgba: fr.rgba, w: fr.w, h: fr.h, n: res.n, ms: MODE === 'demo' ? 0 : lastMs, device: MODE === 'demo' ? 'demo' : device, turbo: TURBO, samples: mapper.samples, res, total: mapper.store.occ.size, pos: snap.pos });
  const scale = mapper.lastFit ? 'size from floor ✓' : mapper.floorFits ? 'point at the floor' : 'point at the floor to start';
  const src = MODE === 'demo' ? 'demo' : `AI on ${device}`;
  setStat(`${src} · ${fps.toFixed(1)} fps · ${mapper.store.occ.size.toLocaleString()} cubes · ${scale}`);
  if (link) {
    pendingDelta.add.push(...res.added);
    pendingDelta.del.push(...res.removed);
    pendingDelta.fl.push(...res.floorAdded);
    sendUpdate();
  }
}

// ---------- picture-in-picture ----------
function turbo(x) {
  const c = (v) => Math.max(0, Math.min(255, v));
  return [
    c(34.61 + x * (1172.33 + x * (-10793.56 + x * (33300.12 + x * (-38394.49 + x * 14825.05))))),
    c(23.31 + x * (557.33 + x * (1225.33 + x * (-3574.96 + x * (1073.77 + x * 707.56))))),
    c(27.2 + x * (3211.1 + x * (-15327.97 + x * (27814 + x * (-22569.18 + x * 6838.66))))),
  ];
}
const TURBO = Array.from({ length: 256 }, (_, i) => turbo(i / 255));
function drawPip(rgba, n, w, h) {
  const a = $('camC'), b = $('depC');
  if (a.width !== w || a.height !== h) { a.width = b.width = w; a.height = b.height = h; }
  a.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  const img = new ImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const t = TURBO[Math.max(0, Math.min(255, (n[i] * 255) | 0))];
    img.data[i * 4] = t[0]; img.data[i * 4 + 1] = t[1]; img.data[i * 4 + 2] = t[2]; img.data[i * 4 + 3] = 255;
  }
  b.getContext('2d').putImageData(img, 0, 0);
}

// ---------- room link (phone side) ----------
let lastImg = 0;
function sendUpdate() {
  if (!link?.open) { pendingDelta = { add: [], del: [], fl: [] }; return; }
  const s = lastSnap || fallbackPose();
  link.send({
    t: 'u', id: myId, col: myColor, name: phoneName(),
    R: s.R.map((x) => +x.toFixed(3)), pos: s.pos.map((x) => +x.toFixed(2)),
    add: pendingDelta.add, del: pendingDelta.del, fl: pendingDelta.fl,
    cubes: mapper.store.occ.size, fps: +fps.toFixed(1),
  });
  pendingDelta = { add: [], del: [], fl: [] };
  const now = performance.now();
  if ($('shareImg').checked && now - lastImg > 1200) {
    lastImg = now;
    link.send({ t: 'img', id: myId, cam: $('camC').toDataURL('image/jpeg', 0.6), dep: $('depC').toDataURL('image/jpeg', 0.6) });
  }
}
function sendSnapshot() {
  const occ = [...mapper.store.occ];
  const fl = [...mapper.store.floor];
  for (let i = 0; i < Math.max(occ.length, fl.length, 1); i += 6000) {
    link.send({ t: 'snap', id: myId, col: myColor, first: i === 0, occ: occ.slice(i, i + 6000).flat(), fl: fl.slice(i, i + 6000) });
  }
}
function phoneName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : 'Camera';
  return `${kind} ${myId.slice(0, 3).toUpperCase()}`;
}

// ---------- UI ----------
function setupControls() {
  const seg = (id, attr, fn) => {
    const el = $(id);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      fn(b.dataset[attr]);
    });
  };
  seg('viewSeg', 'v', (v) => view?.setMode(v));
  seg('colSeg', 'c', (c) => { if (view) { view.colorMode = c; view._v = null; } });
  if (view) view.onMode = (m) => $('viewSeg').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === m));

  const wb = $('walkBtn');
  const on = (e) => { e.preventDefault(); gliding = true; wb.classList.add('on'); };
  const off = () => { gliding = false; wb.classList.remove('on'); };
  wb.addEventListener('pointerdown', on);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => wb.addEventListener(ev, off));

  $('stepsBtn').onclick = () => {
    pose.walking = !pose.walking;
    $('stepsBtn').textContent = pose.walking ? `Steps on · ${pose.steps}` : 'Steps off';
    $('stepsBtn').classList.toggle('on', pose.walking);
  };
  $('stepsBtn').classList.add('on');
  pose.onStep = () => { $('stepsBtn').textContent = `Steps on · ${pose.steps}`; };

  $('resetBtn').onclick = () => {
    mapper.reset();
    pose.reset();
    if (view) view._v = null;
    link?.send({ t: 'reset', id: myId });
  };
  $('setBtn').onclick = () => ($('settings').hidden = !$('settings').hidden);
  $('engIn').value = store.get('vs-engine') || 'auto';
  $('engOut').textContent = 'now: ' + PROFILE.name;
  $('engIn').onchange = () => { store.set('vs-engine', $('engIn').value); store.set('vs-crash', '0'); location.reload(); };
  if (MODE === 'view') $('hoodBtn').hidden = true;
  else {
    hood = new Hood($('hood'));
    if (MODE === 'me') ['fit', 'lift', 'occ'].forEach((k) => (hood.el(k).hidden = true));
    const setHood = (on) => {
      $('hood').hidden = !on;
      $('hoodBtn').classList.toggle('on', on);
      $('tiles').hidden = true;
      store.set('vs-hood', on ? '1' : '0');
    };
    hood.onClose = () => setHood(false);
    $('hoodBtn').onclick = () => setHood($('hood').hidden);
    const pref = store.get('vs-hood');
    setHood(pref ? pref === '1' : innerWidth > 900);
  }
  $('setClose').onclick = () => ($('settings').hidden = true);
  const slider = (inp, out, unit, fn) => {
    const upd = () => { $(out).textContent = $(inp).value + unit; fn(+$(inp).value); };
    $(inp).addEventListener('input', upd);
    upd();
  };
  $('fovIn').value = fov;
  slider('hIn', 'hOut', ' m', (v) => (pose.height = v));
  slider('fovIn', 'fovOut', '°', (v) => (fov = v));
  slider('slIn', 'slOut', ' m', (v) => (pose.stepLen = v));
  slider('rgIn', 'rgOut', ' m', (v) => (mapper.maxRange = v));
  $('bgCut').onchange = () => { if (me3d) me3d.cutBackground = $('bgCut').checked; };

  // room code editor lives in settings
  const lab = document.createElement('label');
  lab.innerHTML = 'Room code <output class="mono"></output><input id="roomIn" class="mono" maxlength="8" autocapitalize="characters" autocomplete="off" style="grid-column:span 2;background:#0f1319;border:1px solid #2a3340;border-radius:8px;color:inherit;padding:8px;font-size:16px;letter-spacing:.15em">';
  $('settings').prepend(lab);
  $('roomIn').value = roomCode;
  $('roomIn').addEventListener('change', () => {
    const v = $('roomIn').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (v.length >= 4) {
      store.set('vs-room', v);
      const u = new URL(location.href);
      u.searchParams.set('room', v);
      location.href = u.toString();
    }
  });
  $('roomChip').onclick = () => {
    if (MODE === 'view') $('join').hidden = !$('join').hidden;
    else $('settings').hidden = !$('settings').hidden;
  };
}

function gate(title, text, btn) {
  return new Promise((resolve) => {
    $('gateTitle').textContent = title;
    $('gateText').textContent = text;
    $('gateGo').textContent = btn;
    $('gate').hidden = false;
    $('gateGo').onclick = async () => {
      $('gate').hidden = true;
      resolve();
    };
  });
}

let wakeLock = null;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && running) keepAwake(); });

let lastT = performance.now();
function loop() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  if (MODE === 'me') me3d.frame();
  else {
    if (MODE === 'scan') {
      if (gliding) pose.glide(dt);
      const s = pose.snapshot() || fallbackPose();
      view.setAgentPose('me', s.R, s.pos, pose.trail);
    }
    view.frame();
  }
  pump();
  requestAnimationFrame(loop);
}

// ---------- modes ----------
async function start(mode) {
  $('home').hidden = true;
  $('app').hidden = false;
  document.title = { me: 'Me in 3D', scan: 'Scan a room', view: 'Big screen', demo: 'Demo room' }[mode] + ' · Vision Scan';
  $('title').textContent = { me: 'Me in 3D', scan: 'Scan a room', view: 'Big screen', demo: 'Demo room' }[mode];
  const hide = (...ids) => ids.forEach((i) => ($(i).hidden = true));

  if (mode === 'me') {
    me3d = new Me3D($('gl'));
    hide('viewSeg', 'colSeg', 'walkBtn', 'stepsBtn', 'resetBtn');
    facing = 'user';
    setupControls();
    loop();
    try { await loadModel(); } catch { return; }
    await gate('Me in 3D', 'Turn on the selfie camera and watch yourself become a 3D cloud of dots. Drag to look from the side.', 'Turn on camera');
    try { await startCamera(); } catch (e) { return cameraError(e); }
    running = true;
    keepAwake();
    return;
  }

  view = new View3D($('gl'));
  setupControls();

  if (mode === 'demo') {
    hide('walkBtn', 'stepsBtn', 'load', 'roomChip');
    $('hIn').disabled = true;
    view.follow = 'me';
    view.agent('me', myColor);
    loop();
    runDemo();
    // With ?room=CODE the demo also streams to a big screen, handy for testing without a phone.
    if (params.get('room')) link = new Link(roomCode, 'phone', (m) => { if (m.t === 'hello') sendSnapshot(); });
    return;
  }

  if (mode === 'view') {
    hide('pip', 'walkBtn', 'stepsBtn', 'resetBtn', 'load');
    $('colPhone').hidden = false;
    $('tiles').hidden = false;
    $('roomChip').hidden = false;
    $('roomChip').textContent = `Room ${roomCode}`;
    view.setMode('free');
    loop();
    startViewer();
    return;
  }

  // scan
  view.follow = 'me';
  view.agent('me', myColor);
  $('roomChip').hidden = false;
  $('roomChip').textContent = `Room ${roomCode}`;
  loop();
  try { await loadModel(); } catch { return; }
  await gate(
    'Scan a room',
    'Hold your phone upright at chest height and aim at the floor a few steps ahead (the floor is how it learns real sizes). Tap Start, then walk slowly and look around. If footsteps don\'t register, hold "Hold to walk".',
    'Start'
  );
  const ok = await pose.requestPermission();
  pose.start();
  try { await startCamera(); } catch (e) { return cameraError(e); }
  if (!ok) setStat('motion sensors blocked: map will not follow you');
  setTimeout(() => pose.reset(), 300);
  running = true;
  keepAwake();
  link = new Link(roomCode, 'phone', (m) => {
    if (m.t === 'hello') sendSnapshot();
  });
}

function cameraError(e) {
  $('gateTitle').textContent = 'Camera is off';
  $('gateText').textContent = 'This needs the camera. Allow camera access for this site in your browser settings, then reload. (' + (e?.name || e) + ')';
  $('gateGo').textContent = 'Reload';
  $('gateGo').onclick = () => location.reload();
  $('gate').hidden = false;
}

// Demo: a pretend room, same mapper and same 3D view as a real phone.
function runDemo() {
  running = true;
  const t0 = performance.now();
  const w = 196, h = 252;
  const K = intrinsics(w, h, 67);
  const trail = [];
  const step = () => {
    const T = (performance.now() - t0) / 1000;
    const fr = simFrame(T, w, h, K);
    const last = trail[trail.length - 1];
    if (!last || Math.hypot(fr.pos[0] - last[0], fr.pos[1] - last[1]) > 0.1) trail.push([fr.pos[0], fr.pos[1]]);
    view.setAgentPose('me', fr.R, fr.pos, trail);
    handleFrame(fr.raw, { rgba: fr.rgba, w, h, K }, { R: fr.R, pos: fr.pos });
    setTimeout(step, 120);
  };
  step();
}

// ---------- big screen ----------
function startViewer() {
  const phones = new Map();
  const url = `${location.origin}/?room=${roomCode}#scan`;
  $('joinCode').textContent = roomCode;
  $('joinUrl').textContent = location.host;
  QRCode.toCanvas($('qr'), url, { width: 150, margin: 1, color: { dark: '#0a0c10', light: '#e8ecf2' } }).catch(() => {});
  $('join').hidden = false;

  const stores = () => [...phones.values()].map((p) => ({ store: p.store, color: p.col }));
  const phone = (m) => {
    let p = phones.get(m.id);
    if (!p) {
      const el = document.createElement('div');
      el.className = 'ptile';
      el.innerHTML = `<header><i style="background:${hex(m.col ?? 0x3e8bff)}"></i><b></b><span></span></header><div class="imgs"><img alt="camera"><img alt="AI depth"></div>`;
      $('tiles').append(el);
      p = { store: new Store(), col: m.col ?? 0x3e8bff, el, trail: [], last: 0 };
      phones.set(m.id, p);
      view.agent(m.id, p.col);
      if (!view.follow) { view.follow = m.id; }
      $('join').hidden = true;
    }
    p.last = performance.now();
    p.el.classList.remove('stale');
    return p;
  };
  const applyOcc = (p, arr) => { for (let i = 0; i < arr.length; i += 2) p.store.occ.set(arr[i], arr[i + 1]); };

  link = new Link(roomCode, 'view', (m) => {
    if (m.t === '_open') { link.send({ t: 'hello' }); setStat(`connected · ${phones.size} phone(s)`); return; }
    if (m.t === '_closed') { setStat('reconnecting…'); return; }
    if (!m.id) return;
    if (m.t === 'u') {
      const p = phone(m);
      applyOcc(p, m.add || []);
      for (const k of m.del || []) p.store.occ.delete(k);
      for (const k of m.fl || []) p.store.floor.add(k);
      p.store.version++;
      const last = p.trail[p.trail.length - 1];
      if (!last || Math.hypot(m.pos[0] - last[0], m.pos[1] - last[1]) > 0.1) p.trail.push([m.pos[0], m.pos[1]]);
      view.setAgentPose(m.id, m.R, m.pos, p.trail);
      p.el.querySelector('b').textContent = m.name || 'Phone';
      p.el.querySelector('span').textContent = `${m.fps} fps · ${(m.cubes || 0).toLocaleString()}`;
      view.sync(stores());
    } else if (m.t === 'snap') {
      const p = phone(m);
      if (m.first) p.store.clear();
      applyOcc(p, m.occ || []);
      for (const k of m.fl || []) p.store.floor.add(k);
      p.store.version++;
      view.sync(stores());
    } else if (m.t === 'img') {
      const p = phone(m);
      const [a, b] = p.el.querySelectorAll('img');
      if (m.cam) a.src = m.cam;
      if (m.dep) b.src = m.dep;
    } else if (m.t === 'reset') {
      const p = phones.get(m.id);
      if (p) { p.store.clear(); p.trail = []; view.sync(stores()); }
    }
    let total = 0;
    for (const p of phones.values()) total += p.store.occ.size;
    setStat(`room ${roomCode} · ${phones.size} phone${phones.size === 1 ? '' : 's'} · ${total.toLocaleString()} cubes`);
  });

  setInterval(() => {
    const now = performance.now();
    for (const p of phones.values()) if (now - p.last > 15000) p.el.classList.add('stale');
  }, 2000);
}

if (['me', 'scan', 'view', 'demo'].includes(MODE)) start(MODE);
