// Shared u2netp background removal (Vercel Function + local test).
const path = require('path');
const sharp = require('sharp');
const ort = require('onnxruntime-node');

const MAX_SIDE = 2048;
const fs=require('fs');const MODEL_PATH=[path.join(process.cwd(),'u2netp.onnx'),path.join(__dirname,'..','u2netp.onnx'),'/var/task/u2netp.onnx','/var/task/server/u2netp.onnx'].find(p=>fs.existsSync(p))||path.join(process.cwd(),'u2netp.onnx');
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
sharp.cache(false);
sharp.concurrency(1);

let sessionPromise = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
      executionProviders: ['cpu'], graphOptimizationLevel: 'all',
      intraOpNumThreads: 1, interOpNumThreads: 1,
      enableCpuMemArena: false, enableMemPattern: false,
    }).catch(e => { sessionPromise = null; throw e; });
  }
  return sessionPromise;
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

async function removeBackground(inputBuffer) {
  let meta;
  try { meta = await sharp(inputBuffer).metadata(); }
  catch { throw httpError(400, 'Could not read that image. Please choose a JPG, PNG or WebP image.'); }
  if (!meta.width || !meta.height) throw httpError(400, 'Could not read that image.');
  const scale = Math.min(1, MAX_SIDE / Math.max(meta.width, meta.height));
  const outW = Math.max(1, Math.round(meta.width * scale));
  const outH = Math.max(1, Math.round(meta.height * scale));
  const { data } = await sharp(inputBuffer).rotate().resize(320, 320, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const input = new Float32Array(3 * 320 * 320); const plane = 320 * 320;
  for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) input[c * plane + i] = (data[i * 3 + c] / 255 - MEAN[c]) / STD[c];
  const session = await getSession();
  const results = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 320, 320]) });
  const mask = results[session.outputNames[0]].data;
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < mask.length; i++) { if (mask[i] < min) min = mask[i]; if (mask[i] > max) max = mask[i]; }
  const range = max - min || 1; const maskBytes = Buffer.alloc(plane);
  for (let i = 0; i < plane; i++) maskBytes[i] = Math.round(((mask[i] - min) / range) * 255);
  const alpha = await sharp(maskBytes, { raw: { width: 320, height: 320, channels: 1 } }).resize(outW, outH).raw().toBuffer();
  const rgb = await sharp(inputBuffer).rotate().resize(outW, outH).removeAlpha().raw().toBuffer();
  const rgba = Buffer.alloc(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) { rgba[i*4]=rgb[i*3]; rgba[i*4+1]=rgb[i*3+1]; rgba[i*4+2]=rgb[i*3+2]; rgba[i*4+3]=alpha[i]; }
  // WebP keeps alpha and stays under Vercel 4.5MB response cap.
  return sharp(rgba, { raw: { width: outW, height: outH, channels: 4 } }).webp({ quality: 92, alphaQuality: 100 }).toBuffer();
}
module.exports = { removeBackground, httpError };
