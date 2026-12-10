// Shared background removal (Vercel Function + local test).
// Pipeline (2026-12-10 round3: tile additions restricted to head
// region — round2 top tile re-added a wood chunk at the elbow that
// the base mask had correctly excluded; tile pass now conditional
// on tall/wide aspect or washed-out head alpha for speed):
// round2, zoom-verified face + shawl edge:
//   1. ISNet quint8 letterbox gated by u2netp: alpha=max(isnet,u2) where
//      u2>25 else 0; cleanup (<0.35->0 remap) + drop components <5%.
//   2. TILE SECOND PASS: subject bbox split along long axis into <=2
//      tiles (aspect <=~1.3), ISNet letterbox per tile, merge max.
//      Full-frame letterbox shrinks tall subjects (576px wide) and the
//      face alpha came out ~0.5 = washed-out/half-missing face; the
//      zoomed tile pass restores face/beard/ear solid. fp16 tested:
//      identical to quint8 here, not worth 88MB bundle.
//   3. Alpha levels 0.15-0.50 (semi-transparent fringe 1.96%->0.30%,
//      kills white halo) + erode 1px at output scale.
//      Guided filter / decontamination tested: no visual gain, skipped.
// Fallbacks: ISNet alone (gate erased too much), then u2netp alone.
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
function dropSmallComponents(bytes, w, h, frac = 0.05) {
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
  const keep = sizes.map(s => s >= frac * largest);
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

// Alpha levels: stretch [lo,hi] to [0,1] — solidifies subject interior,
// crushes semi-transparent fringe/halo.
function levels(bytes, lo = 0.15, hi = 0.5) {
  const out = Buffer.alloc(bytes.length);
  const a = lo * 255, b = hi * 255;
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i] <= a ? 0 : bytes[i] >= b ? 255
      : Math.round((bytes[i] - a) / (b - a) * 255);
  }
  return out;
}

// 3x3 min-filter erosion (1px at output scale trims bg-colored fringe).
function erode(bytes, w, h) {
  const out = Buffer.from(bytes);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 255;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) m = Math.min(m, bytes[yy * w + xx]);
    }
    out[y * w + x] = m;
  }
  return out;
}

function bboxOf(bytes, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (bytes[y * w + x] > 128) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

// Second pass: ISNet on zoomed tiles covering the subject bbox.
// alpha is at output resolution (outW x outH); oriented is the
// EXIF-rotated source buffer at srcW x srcH.
async function tilePass(oriented, srcW, srcH, alpha, outW, outH) {
  const bb = bboxOf(alpha, outW, outH);
  if (!bb) return alpha;
  const sx = srcW / outW, sy = srcH / outH;
  const padX = Math.round((bb.x1 - bb.x0) * 0.12 * sx) + 8;
  const padY = Math.round((bb.y1 - bb.y0) * 0.08 * sy) + 8;
  const left = Math.max(0, Math.floor(bb.x0 * sx) - padX);
  const top = Math.max(0, Math.floor(bb.y0 * sy) - padY);
  const right = Math.min(srcW, Math.ceil((bb.x1 + 1) * sx) + padX);
  const bottom = Math.min(srcH, Math.ceil((bb.y1 + 1) * sy) + padY);
  const bw = right - left, bh = bottom - top;
  if (bw < 32 || bh < 32) return alpha;
  // Tiles along the long axis so each tile aspect <= ~1.3 (max 2 tiles).
  const vertical = bh > bw;
  const aspect = Math.max(bw, bh) / Math.min(bw, bh);
  const nTiles = Math.min(2, Math.max(1, Math.ceil(aspect / 1.3)));
  const out = Buffer.from(alpha);
  for (let t = 0; t < nTiles; t++) {
    // Round4 speed: later tiles only refine existing alpha; skip
    // when that region is already solid (mean of present pixels
    // high). Roman photo: alpha diff vs both tiles 0.21% of px,
    // saves one full ISNet run (~1/3 of tall-photo time).
    if (t > 0) {
      const y0 = vertical ? Math.floor(bb.y0 + (bb.y1 - bb.y0) * t / nTiles) : bb.y0;
      const x0 = vertical ? bb.x0 : Math.floor(bb.x0 + (bb.x1 - bb.x0) * t / nTiles);
      let sum = 0, cnt = 0;
      for (let y = y0; y <= bb.y1; y++) for (let x = x0; x <= bb.x1; x++) {
        const v = alpha[y * outW + x];
        if (v > 25) { sum += v; cnt++; }
      }
      if (cnt > 100 && sum / cnt >= 200) {
        console.log(`tile ${t} skipped, region alpha solid mean=${Math.round(sum / cnt)}`);
        continue;
      }
    }
    const tLen = Math.ceil((vertical ? bh : bw) / nTiles * 1.15); // 15% overlap
    const tOff = Math.floor((vertical ? bh : bw) * t / nTiles);
    const tLeft = vertical ? left : Math.min(left + tOff, right - 16);
    const tTop = vertical ? Math.min(top + tOff, bottom - 16) : top;
    const tW = vertical ? bw : Math.min(tLen, right - tLeft);
    const tH = vertical ? Math.min(tLen, bottom - tTop) : bh;
    if (tW < 16 || tH < 16) continue;
    const tileBuf = await sharp(oriented)
      .extract({ left: tLeft, top: tTop, width: tW, height: tH })
      .jpeg({ quality: 95 }).toBuffer();
    const m = await runMask(tileBuf, 'isnet', tW, tH);
    // Tile mask -> output-resolution region, cleanup, merge max.
    const oLeft = Math.round(tLeft / sx), oTop = Math.round(tTop / sy);
    const oW = Math.min(outW - oLeft, Math.round(tW / sx));
    const oH = Math.min(outH - oTop, Math.round(tH / sy));
    const region = cleanup(await sharp(m.bytes,
      { raw: { width: m.w, height: m.h, channels: 1 } })
      .resize(oW, oH).extractChannel(0).raw().toBuffer());
    // New-region additions only in the head zone (top 22% of subject
    // bbox, vertical subjects): face rescue needs it there, but the
    // round2 top tile also re-added a wood chunk at the elbow
    // (~55% down) and bg bits at the shawl corner that the base
    // mask had excluded. Everywhere else tiles only refine alpha
    // where the base mask already exists.
    const headBottom = bb.y0 + 0.22 * (bb.y1 - bb.y0);
    for (let y = 0; y < oH; y++) for (let x = 0; x < oW; x++) {
      const i = (oTop + y) * outW + oLeft + x;
      if (alpha[i] <= 25 && !(vertical && t === 0 && (oTop + y) <= headBottom)) continue;
      if (region[y * oW + x] > out[i]) out[i] = region[y * oW + x];
    }
  }
  return dropSmallComponents(out, outW, outH);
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

  let alpha = await sharp(mask.bytes, { raw: { width: mask.w, height: mask.h, channels: 1 } })
    .resize(outW, outH).extractChannel(0).raw().toBuffer();
  // Tile pass is expensive (~2 extra ISNet runs): only when the
  // frame is tall/wide (letterbox shrinks subject, face washout)
  // or the head zone alpha looks washed out (mean of present
  // pixels in top 25% of bbox is low). Normal photos skip it.
  const aspect = Math.max(srcW, srcH) / Math.min(srcW, srcH);
  let needTiles = aspect > 1.4;
  if (!needTiles) {
    const bb = bboxOf(alpha, outW, outH);
    if (bb) {
      const yEnd = Math.floor(bb.y0 + 0.25 * (bb.y1 - bb.y0));
      let sum = 0, cnt = 0;
      for (let y = bb.y0; y <= yEnd; y++) for (let x = bb.x0; x <= bb.x1; x++) {
        const v = alpha[y * outW + x];
        if (v > 25) { sum += v; cnt++; }
      }
      if (cnt > 100 && sum / cnt < 170) needTiles = true;
    }
  }
  console.log(`tile pass ${needTiles ? 'ON' : 'skipped'} aspect=${aspect.toFixed(2)}`);
  if (needTiles) {
    const oriented = await sharp(inputBuffer).rotate().jpeg({ quality: 95 }).toBuffer();
    try {
      alpha = await tilePass(oriented, srcW, srcH, alpha, outW, outH);
    } catch (e) { console.error('tile pass failed, keeping base mask:', e.message); }
  }
  alpha = erode(levels(alpha), outW, outH);
  // Final speck sweep: tiny islands (<0.2% of subject) that levels
  // solidified (left speck in round2). Real second objects are far
  // larger than this.
  alpha = dropSmallComponents(alpha, outW, outH, 0.002);
  if (coverage(alpha) < 0.001) throw httpError(422, 'No subject found in this image. Please try another photo.');
  const rgb = await sharp(inputBuffer).rotate().resize(outW, outH).removeAlpha().raw().toBuffer();
  const rgba = Buffer.alloc(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    rgba[i * 4] = rgb[i * 3]; rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2]; rgba[i * 4 + 3] = alpha[i];
  }
  // WebP keeps alpha and stays under Vercel 4.5MB response cap.
  return sharp(rgba, { raw: { width: outW, height: outH, channels: 4 } })
    .webp({ quality: 90, alphaQuality: 100, effort: 2 }).toBuffer();
}
module.exports = { removeBackground, httpError };
