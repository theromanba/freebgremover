// Shared background removal (Vercel Function + local test).
// Primary: ISNet quint8 1024 (quality). Fallback: u2netp 320.
// Empty-mask guard: never silently return a fully transparent image.
const path = require('path');
const fs = require('fs');
const os = require('os');
const sharp = require('sharp');
const ort = require('onnxruntime-node');

const MAX_SIDE = 2048;
sharp.cache(false);
sharp.concurrency(1);

function findFile(name) {
  const cands = [path.join(process.cwd(), name), path.join(__dirname, '..', name),
    '/var/task/' + name, '/var/task/server/' + name];
  return cands.find(p => fs.existsSync(p)) || null;
}

// ISNet model ships as 2 chunks (<25MB each for GitHub web upload);
// reassemble once into /tmp (writable on Vercel) and cache.
let isnetPathPromise = null;
function ensureIsnetPath() {
  if (!isnetPathPromise) {
    isnetPathPromise = (async () => {
      const whole = findFile('isnet_quint8.onnx');
      if (whole) return whole;
      const p0 = findFile('isnet_quint8.part00');
      const p1 = findFile('isnet_quint8.part01');
      if (!p0 || !p1) throw new Error('ISNet model files missing');
      const out = path.join(os.tmpdir(), 'isnet_quint8.onnx');
      const expected = fs.statSync(p0).size + fs.statSync(p1).size;
      if (!fs.existsSync(out) || fs.statSync(out).size !== expected) {
        const tmp = out + '.tmp' + process.pid;
        fs.writeFileSync(tmp, Buffer.concat([fs.readFileSync(p0), fs.readFileSync(p1)]));
        fs.renameSync(tmp, out);
      }
      return out;
    })().catch(e => { isnetPathPromise = null; throw e; });
  }
  return isnetPathPromise;
}

const sessions = {};
function getSession(key, modelPathFn) {
  if (!sessions[key]) {
    sessions[key] = (async () => ort.InferenceSession.create(await modelPathFn(), {
      executionProviders: ['cpu'], graphOptimizationLevel: 'all',
      intraOpNumThreads: 1, interOpNumThreads: 1,
      enableCpuMemArena: false, enableMemPattern: false,
    }))().catch(e => { sessions[key] = null; throw e; });
  }
  return sessions[key];
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

async function runMask(inputBuffer, kind) {
  const size = kind === 'isnet' ? 1024 : 320;
  const { data } = await sharp(inputBuffer).rotate().resize(size, size, { fit: 'fill' })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const plane = size * size;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) {
    input[c * plane + i] = kind === 'isnet'
      ? (data[i * 3 + c] - 128) / 256            // client lib tn() defaults
      : (data[i * 3 + c] / 255 - MEAN[c]) / STD[c];
  }
  const session = kind === 'isnet'
    ? await getSession('isnet', ensureIsnetPath)
    : await getSession('u2netp', async () => {
        const p = findFile('u2netp.onnx');
        if (!p) throw new Error('u2netp model missing');
        return p;
      });
  const results = await session.run({
    [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, size, size]),
  });
  const mask = results[session.outputNames[0]].data;
  const bytes = Buffer.alloc(plane);
  if (kind === 'isnet') {
    for (let i = 0; i < plane; i++) bytes[i] = Math.max(0, Math.min(255, Math.round(mask[i] * 255)));
  } else {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < plane; i++) { if (mask[i] < min) min = mask[i]; if (mask[i] > max) max = mask[i]; }
    const range = max - min || 1;
    for (let i = 0; i < plane; i++) bytes[i] = Math.round(((mask[i] - min) / range) * 255);
  }
  let gt = 0;
  for (let i = 0; i < plane; i++) if (bytes[i] > 128) gt++;
  return { bytes, size, coverage: gt / plane };
}

async function removeBackground(inputBuffer) {
  let meta;
  try { meta = await sharp(inputBuffer).metadata(); }
  catch { throw httpError(400, 'Could not read that image. Please choose a JPG, PNG or WebP image.'); }
  if (!meta.width || !meta.height) throw httpError(400, 'Could not read that image.');
  const scale = Math.min(1, MAX_SIDE / Math.max(meta.width, meta.height));
  const outW = Math.max(1, Math.round(meta.width * scale));
  const outH = Math.max(1, Math.round(meta.height * scale));

  let mask = null, lastErr = null;
  for (const kind of ['isnet', 'u2netp']) {
    try {
      const m = await runMask(inputBuffer, kind);
      console.log(`mask ${kind} coverage=${(m.coverage * 100).toFixed(2)}%`);
      if (m.coverage >= 0.001) { mask = m; break; }   // empty-mask guard
      lastErr = new Error(kind + ' mask empty');
    } catch (e) { lastErr = e; console.error(kind + ' failed:', e.message); }
  }
  if (!mask) throw httpError(422, 'No subject found in this image. Please try another photo.');

  const alpha = await sharp(mask.bytes, { raw: { width: mask.size, height: mask.size, channels: 1 } })
    .resize(outW, outH).extractChannel(0).raw().toBuffer();
  const rgb = await sharp(inputBuffer).rotate().resize(outW, outH).removeAlpha().raw().toBuffer();
  const rgba = Buffer.alloc(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    rgba[i * 4] = rgb[i * 3]; rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2]; rgba[i * 4 + 3] = alpha[i];
  }
  // WebP keeps alpha and stays under Vercel 4.5MB response cap.
  return sharp(rgba, { raw: { width: outW, height: outH, channels: 4 } })
    .webp({ quality: 92, alphaQuality: 100 }).toBuffer();
}
module.exports = { removeBackground, httpError };
