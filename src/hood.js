// "Under the hood": a live look at every stage, frame by frame.
// Everything drawn here is the real data from the frame that was just processed,
// except the travelling pulse through the network blocks, which only shows timing.

const STAGES = [
  {
    key: 'cam',
    title: '1 · Camera',
    say: 'One normal photo. No laser, no depth sensor.',
    tesla: 'Tesla: 8 cameras around the car, about 36 photos a second each.',
  },
  {
    key: 'net',
    title: '2 · Neural network',
    say: 'The photo is cut into 14×14 pixel tiles. Each tile becomes a token, and 12 transformer blocks let every tile look at every other tile to work out what is near and what is far.',
    tesla: 'Tesla: one shared network ("HydraNet") reads all 8 cameras at once.',
  },
  {
    key: 'dep',
    title: '3 · Depth guess',
    say: 'Out comes a distance for every pixel. Warm = near, cool = far. But it has no units yet: it only knows "nearer" and "farther".',
    tesla: 'Tesla: its network outputs depth (and motion) for every direction around the car.',
  },
  {
    key: 'fit',
    title: '4 · The floor is the ruler',
    say: 'You hold the phone at about chest height, so pixels looking down at the floor have a known distance. Each dot is one floor pixel: the AI\'s guess (across) vs the true distance (up). The line that fits the green dots turns guesses into metres.',
    tesla: 'Tesla: knows exactly where each camera is mounted on the car.',
  },
  {
    key: 'lift',
    title: '5 · Pixels become 3D',
    say: 'Pixel position + distance + which way the phone points = one dot in the room.',
    tesla: 'Tesla: does this for all cameras into one shared 3D space ("vector space").',
  },
  {
    key: 'occ',
    title: '6 · Blocks: filled or empty',
    say: 'Dots vote for 10 cm blocks. Enough votes = filled. Blocks the camera sees straight through get erased, so people walking past don\'t leave ghosts.',
    tesla: 'Tesla: the "occupancy network" predicts these blocks directly, so it can see shapes it has no name for.',
  },
];

export class Hood {
  constructor(root) {
    this.root = root;
    root.innerHTML = `<div class="hood-h"><b>Under the hood</b><span class="mono" id="hoodLive">live</span><button class="chip" id="hoodX" aria-label="Close">✕</button></div>` +
      STAGES.map((s) => `<section class="st" data-k="${s.key}"><h3>${s.title}<span class="mono stat"></span></h3><div class="viz"></div><p>${s.say}</p><p class="tz">${s.tesla}</p></section>`).join('');
    this.el = (k) => root.querySelector(`[data-k=${k}]`);
    this.stat = (k, t) => { this.el(k).querySelector('.stat').textContent = t; };
    const mk = (k, w, h, cls = '') => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h; c.className = cls;
      this.el(k).querySelector('.viz').append(c);
      return c;
    };
    this.cCam = mk('cam', 98, 126, 'thumb');
    this.cTok = mk('net', 140, 180, 'tok');
    this.cNet = mk('net', 150, 180, 'net');
    this.cDep = mk('dep', 98, 126, 'thumb');
    this.cFit = mk('fit', 280, 150, 'plot');
    this.cLift = mk('lift', 280, 120, 'plot');
    this.cOcc = mk('occ', 280, 90, 'plot');
    this.hist = [];
    this.pulseT = 0;
    this.ms = 30;
    root.querySelector('#hoodX').onclick = () => this.onClose?.();
    this.anim();
  }

  // info: {rgba, w, h, n, ms, device, samples, res, total, floor}
  update(info) {
    if (this.root.hidden) return;
    const { rgba, w, h, n } = info;
    // 1 camera
    put(this.cCam, rgba, w, h);
    this.stat('cam', `${w}×${h} px`);
    // 2 tokens: the real input, averaged into 14x14 tiles
    const tw = Math.floor(w / 14), th = Math.floor(h / 14);
    const g = this.cTok.getContext('2d');
    g.clearRect(0, 0, 140, 180);
    const cs = Math.min(140 / tw, 180 / th);
    for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
      let r = 0, gg = 0, b = 0, c = 0;
      for (let y = ty * 14; y < ty * 14 + 14; y += 3) for (let x = tx * 14; x < tx * 14 + 14; x += 3) {
        const i = (y * w + x) * 4; r += rgba[i]; gg += rgba[i + 1]; b += rgba[i + 2]; c++;
      }
      g.fillStyle = `rgb(${r / c | 0},${gg / c | 0},${b / c | 0})`;
      g.fillRect(tx * cs + 0.5, ty * cs + 0.5, cs - 1, cs - 1);
    }
    this.tokens = tw * th;
    this.ms = info.ms || this.ms;
    this.pulseT = performance.now();
    this.stat('net', info.device === 'demo' ? `${tw * th} tokens · pretend room` : `${tw * th} tokens · ${Math.round(info.ms || 0)} ms on ${info.device}`);
    // 3 depth
    const d = this.cDep.getContext('2d');
    const img = d.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const t = info.turbo[Math.max(0, Math.min(255, (n[i] * 255) | 0))];
      img.data[i * 4] = t[0]; img.data[i * 4 + 1] = t[1]; img.data[i * 4 + 2] = t[2]; img.data[i * 4 + 3] = 255;
    }
    if (this.cDep.width !== w) { this.cDep.width = w; this.cDep.height = h; }
    d.putImageData(img, 0, 0);
    this.stat('dep', `${(w * h).toLocaleString()} distances`);
    // 4 floor fit
    this.drawFit(info.samples, info.camH);
    // 5 lift
    this.drawLift(info.res.live, info.pos);
    this.stat('lift', `${(info.res.live.length / 4).toLocaleString()} dots`);
    // 6 occupancy
    this.hist.push(info.total);
    if (this.hist.length > 120) this.hist.shift();
    this.drawOcc(info.res);
    this.stat('occ', `${info.total.toLocaleString()} blocks`);
  }

  drawFit(S, camH) {
    const c = this.cFit, g = c.getContext('2d');
    const W = c.width, H = c.height, P = 22;
    g.clearRect(0, 0, W, H);
    g.strokeStyle = '#2a3340'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(P, 6); g.lineTo(P, H - P); g.lineTo(W - 6, H - P); g.stroke();
    g.fillStyle = '#8a94a6'; g.font = '10px IBM Plex Mono, monospace';
    g.fillText('AI guess → nearer', P + 4, H - 6);
    g.save(); g.translate(10, H - P - 4); g.rotate(-Math.PI / 2); g.fillText('true 1/distance', 0, 0); g.restore();
    if (!S || !S.xs.length) {
      g.fillStyle = '#c5cbd6'; g.fillText('No floor in view. Tilt the phone down.', P + 10, H / 2);
      this.stat('fit', 'waiting for floor');
      return;
    }
    let ymax = 0;
    for (const y of S.ys) ymax = Math.max(ymax, y);
    ymax *= 1.1;
    const X = (x) => P + x * (W - P - 10), Y = (y) => H - P - (y / ymax) * (H - P - 10);
    for (let i = 0; i < S.xs.length; i++) {
      const good = S.ok && Math.abs(S.s * S.xs[i] + S.t - S.ys[i]) < 0.05 * S.ys[i];
      g.fillStyle = good ? '#51cf66' : '#5a6372';
      g.fillRect(X(S.xs[i]) - 1.5, Y(S.ys[i]) - 1.5, 3, 3);
    }
    if (S.ok) {
      g.strokeStyle = S.rejected ? '#ff6b6b' : '#3e8bff'; g.lineWidth = 2;
      g.beginPath(); g.moveTo(X(0), Y(S.t)); g.lineTo(X(1), Y(S.s + S.t)); g.stroke();
      const near = 1 / (S.s + S.t), far = 1 / S.t;
      this.stat('fit', S.rejected ? 'looked wrong, skipped' : `nearest ${near.toFixed(2)} m · farthest ${far > 20 ? '20+' : far.toFixed(1)} m`);
    } else this.stat('fit', 'not enough floor');
  }

  drawLift(live, pos) {
    // side view of this frame's dots: distance ahead vs height
    const c = this.cLift, g = c.getContext('2d');
    const W = c.width, H = c.height;
    g.fillStyle = '#0a0c10'; g.fillRect(0, 0, W, H);
    g.strokeStyle = '#2a3340'; g.beginPath(); g.moveTo(0, H - 12); g.lineTo(W, H - 12); g.stroke();
    if (!live || !pos) return;
    const sx = (W - 20) / 5, sz = (H - 18) / 2.4;
    for (let i = 0; i < live.length; i += 16) {
      const dx = Math.hypot(live[i] - pos[0], live[i + 1] - pos[1]);
      const z = live[i + 2];
      const col = live[i + 3];
      g.fillStyle = `rgb(${col >> 16 & 255},${col >> 8 & 255},${col & 255})`;
      g.fillRect(14 + dx * sx, H - 12 - z * sz, 2, 2);
    }
    g.fillStyle = '#3e8bff'; g.beginPath(); g.arc(14, H - 12 - pos[2] * sz, 4, 0, 7); g.fill();
    g.fillStyle = '#8a94a6'; g.font = '10px IBM Plex Mono, monospace'; g.fillText('you', 20, H - 14 - pos[2] * sz);
    g.fillText('side view of this frame', W - 150, 12);
  }

  drawOcc(res) {
    const c = this.cOcc, g = c.getContext('2d');
    const W = c.width, H = c.height;
    g.clearRect(0, 0, W, H);
    const max = Math.max(10, ...this.hist);
    g.strokeStyle = '#3e8bff'; g.lineWidth = 1.5; g.beginPath();
    this.hist.forEach((v, i) => { const x = (i / 119) * (W - 4) + 2, y = H - 22 - (v / max) * (H - 30); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke();
    g.font = '11px IBM Plex Mono, monospace';
    g.fillStyle = '#51cf66'; g.fillText(`+${res.added.length / 2 | 0} filled`, 2, H - 4);
    g.fillStyle = '#ff922b'; g.fillText(`−${res.removed.length} erased`, 100, H - 4);
    g.fillStyle = '#8a94a6'; g.fillText(res.mapped ? 'this frame' : 'not mapped (no ruler)', 190, H - 4);
  }

  anim() {
    // network diagram: tokens → 12 blocks → depth head, with a pulse that takes as long as the real run
    const g = this.cNet.getContext('2d');
    const W = this.cNet.width, H = this.cNet.height;
    const draw = () => {
      if (!this.root.hidden) {
        g.clearRect(0, 0, W, H);
        const t = (performance.now() - this.pulseT) / Math.max(30, this.ms * 3);
        const bw = 7, gap = 3.5, x0 = 8;
        for (let i = 0; i < 12; i++) {
          const x = x0 + i * (bw + gap);
          const lit = Math.abs(t * 13 - i) < 1.2;
          g.fillStyle = lit ? '#3e8bff' : '#232a35';
          g.fillRect(x, 20, bw, H - 60);
        }
        g.fillStyle = t * 13 > 12 && t * 13 < 14.5 ? '#ff922b' : '#2a3340';
        g.fillRect(x0 + 12 * (bw + gap) + 2, 40, 14, H - 100);
        g.fillStyle = '#8a94a6'; g.font = '10px IBM Plex Mono, monospace';
        g.fillText('12 blocks', x0, 14);
        g.fillText('24.8M weights', x0, H - 24);
        g.fillText('depth head', x0 + 64, H - 10);
      }
      requestAnimationFrame(draw);
    };
    draw();
  }
}

function put(c, rgba, w, h) {
  if (c.width !== w) { c.width = w; c.height = h; }
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
}
