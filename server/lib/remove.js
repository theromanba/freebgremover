// Shared background removal (Vercel Function + local test).
// Pipeline (2026-12-10, visually verified on portrait + product):
//   ISNet quint8 letterbox (reflect pad, aspect preserved) gated by
//   u2netp letterbox mask: alpha = max(isnet,u2) where u2>25, else 0.
//   Then alpha cleanup (<0.35 -> 0, remap) + drop components <5% of largest.
// Why: fill-resize distorted tall photos (head merged into bg, bg chunks
// kept); ISNet letterbox alone lost the head + kept a second person;
// u2netp alone is soft. Gated ensemble kept head, dropped 2nd person/bg.
// Fallbacks: ISNet letterbox alone (if u2 gate would erase most of ISNet,
// e.g. small subject u2 misses), then u2netp alone. Empty-mask guard:
// never silently return a fully transparent image.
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

function reflect(i, n) {
  if (n === 1) return 0;
  const p = 2 * n - 2;
  i = ((i % p) + p) % p;
  return i < n ? i : p - i;
}

// Letterbox: fit aspect into size x size, reflect-pad, run model,
// crop mask back to fitted size. Returns {bytes,w,h,coverage}.
async function runMask(inputBuffer, kind, srcW, srcH) {
  const size = kind === 'isnet' ? 1024 : 320;
  const scale = Math.min(size / srcW, size / srcH);
  const fw = Math.max(1, Math.round(srcW * scale));
  const fh = Math.max(1, Math.round(srcH * scale));
  const fit = await sharp(inputBuffer).rotate().resize(fw, fh)
    .removeAlpha().raw().toBuffer();
  const ox = Math.floor((size - fw) / 2), oy = Math.floor((size - fh) / 2);
  const data = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    const sy = reflect(y - oy, fh);
    for (let x = 0; x < size; x++) {
      const sx = reflect(x - ox, fw);
      const s = (sy * fw + sx) * 3, d = (y * size + x) * 3;
      data[d] = fit[s]; data[d + 1] = fit[s + 1]; data[d + 2] = fit[s + 2];
    }
  }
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
  const full = Buffer.alloc(plane);
  if (kind === 'isnet') {
    for (let i = 0; i < plane; i++) full[i] = Math.max(0, Math.min(255, Math.round(mask[i] * 255)));
  } else {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < plane; i++) { if (mask[i] < min) min = mask[i]; if (mask[i] > max) max = mask[i]; }
    const range = max - min || 1;
    for (let i = 0; i < plane; i++) full[i] = Math.round(((mask[i] - min) / range) * 255);
  }
  const bytes = Buffer.alloc(fw * fh);
  for (let y = 0; y < fh; y++) {
    full.copy(bytes, y * fw, (y + oy) * size + ox, (y + oy) * size + ox + fw);
  }
  return { bytes, w: fw, h: fh, coverage: coverage(bytes) };
}

function coverage(bytes) {
  let gt = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] > 128) gt++;
  return gt / bytes.length;
}

// alpha < 0.35 -> 0, remap the rest to full range (kills bg haze/chunks).
function cleanup(bytes) {
  const out = Buffer.from(bytes);
  const t = 0.35 * 255;
  for (let i = 0; i < out.length; i++) {
    out[i] = out[i] <= t ? 0 : Math.round((out[i] - t) / (255 - t) * 255);
  }
  return out;
}

// Drop connected components smaller than 5% of the largest
// (multi-object subjects survive; stray bg islands do not).
function dropSmallComponents(bytes, w, h) {
  const n = w * h;
  const label = new Int32Array(n).fill(-1);
  const sizes = [];
  const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (bytes[i] <= 128 || label[i] >= 0) continue;
    const id = sizes.length;
    let sp = 0, count = 0;
    stack[sp++] = i; label[i] = id;
    while (sp) {
      const p = stack[--sp]; count++;
      const x = p % w, y = (p / w) | 0;
      if (x > 0 && bytes[p - 1] > 128 && label[p - 1] < 0) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && bytes[p + 1] > 128 && label[p + 1] < 0) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && bytes[p - w] > 128 && label[p - w] < 0) { label[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && bytes[p + w] > 128 && label[p + w] < 0) { label[p + w] = id; stack[sp++] = p + w; }
    }
    sizes.push(count);
  }
  if (!sizes.length) return bytes;
  const largest = Math.max(...sizes);
  const keep = sizes.map(s => s >= 0.05 * largest);
  const out = Buffer.from(bytes);
  for (let i = 0; i < n; i++) if (label[i] >= 0 && !keep[label[i]]) out[i] = 0;
  return out;
}

function finish(mask) {
  const bytes = dropSmallComponents(cleanup(mask.bytes), mask.w, mask.h);
  return { bytes, w: mask.w, h: mask.h, coverage: coverage(bytes) };
}

async function buildMask(inputBuffer, srcW, srcH) {
  let isnet = null, u2 = null;
  try { isnet = await runMask(inputBuffer, 'isnet', srcW, srcH); }
  catch (e) { console.error('isnet failed:', e.message); }
  try { u2 = await runMask(inputBuffer, 'u2netp', srcW, srcH); }
  catch (e) { console.error('u2netp failed:', e.message); }

  if (isnet && u2 && isnet.coverage >= 0.001 && u2.coverage >= 0.001) {
    const u2up = await sharp(u2.bytes, { raw: { width: u2.w, height: u2.h, channels: 1 } })
      .resize(isnet.w, isnet.h).extractChannel(0).raw().toBuffer();
    const gated = Buffer.alloc(isnet.bytes.length);
    for (let i = 0; i < gated.length; i++) {
      gated[i] = u2up[i] > 25 ? Math.max(isnet.bytes[i], u2up[i]) : 0;
    }
    const ens = finish({ bytes: gated, w: isnet.w, h: isnet.h });
    console.log(`mask ensemble coverage=${(ens.coverage * 100).toFixed(2)}% ` +
      `isnet=${(isnet.coverage * 100).toFixed(2)}% u2=${(u2.coverage * 100).toFixed(2)}%`);
    // If the gate erased most of ISNet, u2 probably missed the subject
    // (e.g. small object) — trust ISNet alone instead.
    if (ens.coverage >= 0.001 && ens.coverage >= 0.3 * isnet.coverage) return ens;
    console.log('gate erased too much, falling back to ISNet alone');
  }
  if (isnet && isnet.coverage >= 0.001) {
    const m = finish(isnet);
    if (m.coverage >= 0.001) return m;
  }
  if (u2 && u2.coverage >= 0.001) {
    const m = finish(u2);
    if (m.coverage >= 0.001) return m;
  }
  return null;
}

async function removeBackground(inputBuffer) {
  let meta;
  try { meta = await sharp(inputBuffer).metadata(); }
  catch { throw httpError(400, 'Could not read that image. Please choose a JPG, PNG or WebP image.'); }
  if (!meta.width || !meta.height) throw httpError(400, 'Could not read that image.');
  const srcW = (meta.autoOrient && meta.autoOrient.width) || meta.width;
  const srcH = (meta.autoOrient && meta.autoOrient.height) || meta.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const mask = await buildMask(inputBuffer, srcW, srcH);
  if (!mask) throw httpError(422, 'No subject found in this image. Please try another photo.');

  const alpha = await sharp(mask.bytes, { raw: { width: mask.w, height: mask.h, channels: 1 } })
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
