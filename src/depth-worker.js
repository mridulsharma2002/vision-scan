// Runs the depth AI off the main thread so the camera and 3D view stay smooth.
// Model: Depth Anything V2 (small), ONNX build from Hugging Face, run with WebGPU when
// the browser has it, otherwise WebAssembly on the CPU.
import { AutoModel, Tensor, env } from '@huggingface/transformers';

const MODEL = 'onnx-community/depth-anything-v2-small';
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

env.allowLocalModels = false;

let model = null;
let device = 'wasm';
let inputType = 'float32';

async function hasWebGPU() {
  try {
    if (!self.navigator?.gpu) return false;
    const a = await self.navigator.gpu.requestAdapter();
    // A "fallback" adapter is a software GPU running on the CPU (e.g. SwiftShader):
    // far slower than plain WebAssembly, so skip it.
    if (!a || a.isFallbackAdapter || a.info?.isFallbackAdapter) return false;
    return true;
  } catch {
    return false;
  }
}

async function load(prefer = 'auto', W = 196, H = 252) {
  const progress = (p) => {
    if (p.status === 'progress' && p.total) {
      postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
    }
  };
  const gpu = prefer !== 'cpu' && (await hasWebGPU());
  const tries = gpu ? [['webgpu', 'fp16'], ['webgpu', 'fp32'], ['wasm', 'q8']] : [['wasm', 'q8']];
  if (!gpu) {
    // CPU only: use the plain WebAssembly build (14 MB) instead of the bigger GPU-capable one.
    const v = env.backends.onnx.versions?.web;
    if (v) {
      const base = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${v}/dist/`;
      env.backends.onnx.wasm.wasmPaths = { mjs: base + 'ort-wasm-simd-threaded.mjs', wasm: base + 'ort-wasm-simd-threaded.wasm' };
    }
  }
  let lastErr;
  for (const [dev, dtype] of tries) {
    try {
      model = await AutoModel.from_pretrained(MODEL, { device: dev, dtype, progress_callback: progress });
      device = dev;
      // Warm up once so the first real frame is not slow.
      await run(new Uint8ClampedArray(W * H * 4), W, H);
      postMessage({ type: 'ready', device: dev, dtype });
      return;
    } catch (err) {
      lastErr = err;
      model = null;
    }
  }
  postMessage({ type: 'error', message: String(lastErr?.message || lastErr) });
}

function toHalf(f) {
  // float32 -> float16 bits
  const b = new Float32Array(1);
  const u = new Uint32Array(b.buffer);
  b[0] = f;
  const x = u[0];
  const s = (x >>> 16) & 0x8000;
  let e = ((x >>> 23) & 0xff) - 127 + 15;
  let m = x & 0x7fffff;
  if (e <= 0) return s;
  if (e >= 31) return s | 0x7c00;
  return s | (e << 10) | (m >>> 13);
}

async function run(rgba, w, h) {
  const n = w * h;
  const px = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) px[c * n + i] = (rgba[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  }
  let out;
  try {
    const t = inputType === 'float16'
      ? new Tensor('float16', Uint16Array.from(px, toHalf), [1, 3, h, w])
      : new Tensor('float32', px, [1, 3, h, w]);
    out = await model({ pixel_values: t });
  } catch (err) {
    if (inputType === 'float32' && /float16|type/i.test(String(err))) {
      inputType = 'float16';
      return run(rgba, w, h);
    }
    throw err;
  }
  const d = out.predicted_depth;
  const dims = d.dims;
  const oh = dims[dims.length - 2];
  const ow = dims[dims.length - 1];
  let data = d.data;
  if (!(data instanceof Float32Array)) data = Float32Array.from(data);
  else data = new Float32Array(data);
  return { depth: data, w: ow, h: oh };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'load') return load(m.prefer, m.w, m.h);
  if (m.type === 'frame') {
    if (!model) return postMessage({ type: 'depth', id: m.id, error: 'not ready' });
    const t0 = performance.now();
    try {
      const r = await run(m.rgba, m.w, m.h);
      postMessage({ type: 'depth', id: m.id, ...r, ms: performance.now() - t0, device }, [r.depth.buffer]);
    } catch (err) {
      postMessage({ type: 'depth', id: m.id, error: String(err?.message || err) });
    }
  }
};
