// FreeBgRemover API — server-side background removal (u2netp, ONNX).
// POST /remove  body: raw image bytes (Content-Type: image/*)
//               returns: PNG with transparent background
// GET  /health  returns: { ok: true, model: 'u2netp' }
const http = require('http');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ort = require('onnxruntime-node');

const PORT = process.env.PORT || 10000;
const MAX_BODY = 15 * 1024 * 1024; // 15 MB upload limit
const MAX_SIDE = 2048;             // cap output longest side
const MODEL_PATH = path.join(__dirname, 'u2netp.onnx');
// u2net standard normalization
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

sharp.cache(false);
sharp.concurrency(1); // free tier: keep memory low

let sessionPromise = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
    });
  }
  return sessionPromise;
}

async function removeBackground(inputBuffer) {
  let meta;
  try { meta = await sharp(inputBuffer).metadata(); }
  catch { throw httpError(400, 'Could not read that image. Please choose a JPG, PNG or WebP image.'); }
  if (!meta.width || !meta.height) throw httpError(400, 'Could not read that image.');

  // Output size: cap longest side at MAX_SIDE, keep aspect.
  const scale = Math.min(1, MAX_SIDE / Math.max(meta.width, meta.height));
  const outW = Math.max(1, Math.round(meta.width * scale));
  const outH = Math.max(1, Math.round(meta.height * scale));

  // Preprocess: resize 320x320, normalize, NCHW float32.
  const { data } = await sharp(inputBuffer)
    .rotate()
    .resize(320, 320, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const input = new Float32Array(3 * 320 * 320);
  const plane = 320 * 320;
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      input[c * plane + i] = (data[i * 3 + c] / 255 - MEAN[c]) / STD[c];
    }
  }

  const session = await getSession();
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 320, 320]) };
  const results = await session.run(feeds);
  const mask = results[session.outputNames[0]].data; // 320x320, values ~0..1

  // Normalize mask to 0..255 (min-max, u2net/rembg standard).
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] < min) min = mask[i];
    if (mask[i] > max) max = mask[i];
  }
  const range = max - min || 1;
  const maskBytes = Buffer.alloc(plane);
  for (let i = 0; i < plane; i++) {
    maskBytes[i] = Math.round(((mask[i] - min) / range) * 255);
  }

  // Resize mask to output size, use as alpha over original RGB.
  const alpha = await sharp(maskBytes, { raw: { width: 320, height: 320, channels: 1 } })
    .resize(outW, outH)
    .raw()
    .toBuffer();

  const rgb = await sharp(inputBuffer)
    .rotate()
    .resize(outW, outH)
    .removeAlpha()
    .raw()
    .toBuffer();

  const rgba = Buffer.alloc(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = alpha[i];
  }

  return sharp(rgba, { raw: { width: outW, height: outH, channels: 4 } })
    .png({ compressionLevel: 6 })
    .toBuffer();
}

// Serialize processing: Render free = 512MB RAM. One at a time keeps
// peak memory safe; extra requests queue (each job ~1s).
let queue = Promise.resolve();
function enqueue(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true, model: 'u2netp' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/remove') {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; return; } // drain, don't store
      if (!tooBig) chunks.push(chunk);
    });
    req.on('end', async () => {
      if (tooBig) { sendJson(res, 413, { error: 'Image is too large. Maximum size is 15 MB.' }); return; }
      try {
        const input = Buffer.concat(chunks);
        if (!input.length) throw httpError(400, 'No image received.');
        const t0 = Date.now();
        const png = await enqueue(() => removeBackground(input));
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': png.length,
          'X-Process-Ms': String(Date.now() - t0),
        });
        res.end(png);
      } catch (err) {
        console.error('remove failed:', err.message);
        sendJson(res, err.status || 500, { error: err.status ? err.message : 'Background removal failed. Please try another image.' });
      }
    });
    req.on('error', () => { /* client aborted */ });
    return;
  }

  sendJson(res, 404, { error: 'Not found.' });
});

server.requestTimeout = 120000;
server.headersTimeout = 30000;

server.listen(PORT, async () => {
  console.log(`freebgremover-api listening on ${PORT}`);
  try { await getSession(); console.log('u2netp session ready'); }
  catch (e) { console.error('model load failed:', e.message); }
});
