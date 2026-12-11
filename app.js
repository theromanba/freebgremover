// ============================================================
// BRAND CONFIG — rename the whole site by changing this one line
// (also update <title> + meta tags in index.html).
const BRAND = 'FreeBgRemover';
// ============================================================

// Model assets served from jsDelivr CDN (GitHub repo theromanba/freebgremover,
// model/ folder): free unlimited bandwidth, so 10k users cost zero egress.
// Render free tier only has 5GB/mo — model must NOT be served from Render.
const MODEL_BASE = 'https://rawcdn.githack.com/theromanba/freebgremover/f15279f5b0e332273857b7ab9e01cf84cff6acea/model/';
const LIB_URL = MODEL_BASE + 'lib.mjs';
const PUBLIC_PATH = MODEL_BASE;
// Client fallback = u2netp (4.4 MB) client-side on the phone CPU. Render free server
// (0.15 CPU) timed out at 90s; phone is far stronger and download is tiny.
const U2NET_URL = 'https://rawcdn.githack.com/theromanba/freebgremover/main/server/u2netp.onnx';
const MAX_SIDE = 2048;          // cap longest side: model runs at 1024 internally;
                                // 2048 keeps output sharp and encode fast (5-10s target)
const MAX_FILE_MB = 30;
const MAX_PIXELS = 50 * 1000 * 1000; // reject >~50MP before decode blowup
// Known first-download totals (model + runtime) for honest, monotonic %.
const DOWNLOAD_BYTES = { small: Math.round(16.6 * 1024 * 1024), medium: Math.round(100.5 * 1024 * 1024) };
// Primary API route is the Render proxy (onrender.com loads fine on
// networks/ISPs where vercel.app is unreachable — user device, 4G).
// Direct Vercel stays as fallback if the proxy itself fails.
const API_ENDPOINTS = [
  { remove: 'https://freebgremover-api.onrender.com/remove', health: 'https://freebgremover-api.onrender.com/health' },
  { remove: 'https://freebgremover-one.vercel.app/api/remove', health: 'https://freebgremover-one.vercel.app/api/health' },
];
const API_URL = API_ENDPOINTS[0].remove;
const HEALTH_URL = API_ENDPOINTS[0].health;
const SERVER_DIRECT_MAX = Math.floor(3.8 * 1024 * 1024); // Vercel 4.5MB payload cap

const $ = (id) => document.getElementById(id);
const els = {
  upload: $('uploadStep'), preview: $('previewStep'), progress: $('progressStep'), result: $('resultStep'),
  previewImg: $('previewImg'), previewMeta: $('previewMeta'),
  removeBtn: $('removeBtn'), changeBtn: $('changeBtn'),
  dropzone: $('dropzone'), fileInput: $('fileInput'), browseBtn: $('browseBtn'),
  sampleBtn: $('sampleBtn'), progressLabel: $('progressLabel'),
  progressTrack: $('progressTrack'),
  progressBar: $('progressBar'), progressPct: $('progressPct'), progressNote: $('progressNote'),
  stageList: $('stageList'), elapsed: $('elapsed'),
  aiStatus: $('aiStatus'), aiStatusPreview: $('aiStatusPreview'),
  sizeLine: $('sizeLine'), compare: $('compare'), beforeWrap: $('beforeWrap'),
  beforeImg: $('beforeImg'), afterImg: $('afterImg'), handle: $('compareHandle'),
  bgOptions: $('bgOptions'), customColor: $('customColor'), customColorWrap: $('customColorWrap'),
  blurRow: $('blurRow'), blurRange: $('blurRange'), blurVal: $('blurVal'),
  bgImageInput: $('bgImageInput'), bgImageWrap: $('bgImageWrap'),
  shadowToggle: $('shadowToggle'),
  resizeOptions: $('resizeOptions'), resizeNote: $('resizeNote'),
  dlPng: $('downloadPngBtn'), dlJpg: $('downloadJpgBtn'), againBtn: $('againBtn'),
  error: $('errorBox'), errorText: $('errorText'), retryBtn: $('retryBtn'),
  dropOverlay: $('dropOverlay'),
};

document.querySelectorAll('[data-brand]').forEach((el) => { el.textContent = BRAND; });

// Anonymous analytics (analytics.js). Fire-and-forget, never awaited,
// never throws into the tool, and never receives image data or file names.
function trackEvent(type, meta) {
  try { if (window.FBRAnalytics) window.FBRAnalytics.track(type, meta); } catch (e) { /* ignore */ }
}
let processingStartedAt = 0;
function sizeBucket(bytes) {
  const mb = bytes / 1048576;
  return mb < 0.5 ? '<0.5MB' : mb < 1 ? '0.5-1MB' : mb < 2 ? '1-2MB' : mb < 3.8 ? '2-3.8MB' : '3.8MB+';
}
function analyticsErrorCode(err) {
  if (err && err.code) return String(err.code).slice(0, 40);
  const m = String((err && err.message) || '');
  if (/heic/i.test(m)) return 'HEIC';
  if (/memory|allocation/i.test(m)) return 'MEMORY';
  if (/Failed to fetch|NetworkError|network/i.test(m)) return 'NETWORK';
  if (/decode|read that image|prepare that image/i.test(m)) return 'DECODE';
  if (/timeout|timed out|abort/i.test(m)) return 'TIMEOUT';
  if (/server|50\d|422|413/i.test(m)) return 'SERVER';
  return 'OTHER';
}
document.title = document.title.replaceAll('FreeBgRemover', BRAND);

let lib = null;                 // { removeBackground, preload }
let libPromise = null;
let originalUrl = null;
let originalImg = null;         // loaded original (for blur background)
let resultBlob = null;
let resultUrl = null;
let resultImg = null;
let baseName = 'image';
let chosenBg = 'transparent';   // transparent | #hex | gradient:x | blur | custom-image
let busy = false;
let downloading = false;
let lastFile = null;            // kept so Retry can re-run without re-picking
let pending = null;             // {file, sourceBlob, decoded, isHeic} waiting for Remove tap
let previewUrl = null;
let decodeAttempt = 0;          // Retry rotates decode path
let currentStep = 'upload';
let fileGen = 0;                // generation token: stale handleFile runs abort
const quality = 'small';        // single server mode; no user-facing mode option
let lastRunQuality = 'small';
// IMPORTANT (root-cause fix): @imgly/background-removal memoizes its
// model/session init by JSON.stringify(config) — including REJECTED
// promises. One interrupted model download therefore poisoned every
// later attempt with the same config until page reload. We keep the
// config identical while things work (session reuse = fast), and bump
// configVersion after any failure so the next attempt gets a fresh
// init (and, on retry, a cache-bypassing model download).
let configVersion = 0;
let aiReadyFast = false;
let goodFresh = false;          // one cache-bypassing attempt after a failure;
                                // reset after that fresh attempt succeeds
let usedFreshThisRun = false;
let progressQuality = 'small';  // quality whose download progress is reporting
let shadowOn = false;
let blurIntensity = 18;
let bgImage = null;             // custom background image element
let bgImageUrl = null;
let resizePreset = 'original';
let trimmedCache = null;        // {canvas} subject trimmed to alpha bbox
let previewCompositeUrl = null;
let previewGen = 0;
let resultMeta = null;          // {downscaled, srcW, srcH} for sizeLine

const RESIZE_PRESETS = {
  original: null,
  square: { w: 1080, h: 1080, pad: 0.08, label: 'Square 1080 × 1080' },
  instagram: { w: 1080, h: 1350, pad: 0.08, label: 'Instagram 1080 × 1350' },
  story: { w: 1080, h: 1920, pad: 0.08, label: 'Story 1080 × 1920' },
  profile: { w: 512, h: 512, pad: 0.15, label: 'Profile 512 × 512 (circle-safe)' },
};

// Must match the CSS swatches in index.html exactly.
const GRADIENTS = {
  violet: ['#7c3aed', '#0071e3'],
  sunset: ['#f59e0b', '#ef4444', '#ec4899'],
  ocean: ['#06b6d4', '#0071e3'],
};

function aiReadyFor() { return aiReadyFast; }
function markAiReady() { aiReadyFast = true; }
function getQuality() { return quality; }

// Warm the Vercel function early (cold start was causing intermittent
// 'check connection' failures on the first upload). Tiny health ping,
// throttled; fired on page load and on file select.
let lastWarmAt = 0;
function warmServer(force) {
  const now = Date.now();
  if (!force && now - lastWarmAt < 15000) return;
  lastWarmAt = now;
  API_ENDPOINTS.forEach((ep) => fetch(ep.health, { cache: 'no-store', keepalive: true }).catch(() => {}));
}

function show(step) {
  currentStep = step;
  els.upload.hidden = step !== 'upload';
  els.preview.hidden = step !== 'preview';
  els.progress.hidden = step !== 'progress';
  els.result.hidden = step !== 'result';
}
function showError(msg, canRetry = true) {
  els.errorText.textContent = msg;
  els.retryBtn.hidden = !canRetry || !lastFile;
  els.error.hidden = false;
}
function clearError() { els.error.hidden = true; }
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function sanitizeName(name) {
  const clean = String(name || 'image').replace(/\.[^.]+$/, '')
    .replace(/[^\w\- ]+/g, '-').replace(/\s+/g, '-').replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  return clean || 'image';
}
function zeroCanvas(c) { if (c) { c.width = 0; c.height = 0; } }
// N1 memory: blur source / custom bg are capped canvases (<=2048), never
// full-res decoded images (a 50MP original would pin ~200MB).
function cappedCanvas(source, w, h, maxSide = MAX_SIDE) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}
function releaseResult() {
  if (originalUrl) { URL.revokeObjectURL(originalUrl); originalUrl = null; }
  if (resultUrl) { URL.revokeObjectURL(resultUrl); resultUrl = null; }
  if (previewCompositeUrl) { URL.revokeObjectURL(previewCompositeUrl); previewCompositeUrl = null; }
  previewGen++;
  resultBlob = null;
  resultImg = null;
  resultMeta = null;
  if (originalImg && originalImg.tagName === 'CANVAS') zeroCanvas(originalImg);
  originalImg = null;
  if (trimmedCache) { zeroCanvas(trimmedCache.canvas); trimmedCache = null; }
  els.beforeImg.removeAttribute('src');
  els.afterImg.removeAttribute('src');
}

// ---------- staged progress UX (honest: a stage only appears if it runs) ----------
const STAGE_ORDER = ['read', 'enhance', 'download', 'detect', 'remove', 'refine', 'prepare'];
const STAGE_LABELS = {
  read: 'Reading image', enhance: 'Enhancing image', download: 'Downloading AI model',
  detect: 'Detecting subject', remove: 'Removing background',
  refine: 'Refining edges', prepare: 'Preparing download',
};
let activeStages = new Set();
let completedStages = new Set();
let currentStageId = null;
let stickyNote = '';            // rescue/retry note progress events must not wipe
let stickyClearOnInference = false;
function setStickyNote(text, clearOnInference = false) {
  stickyNote = text;
  stickyClearOnInference = clearOnInference;
  els.progressPct.textContent = text;
}
let progressDone = false;
let shownPct = 0;
let pctCap = 0;
let pctTimer = null;
let elapsedTimer = null;
let runStartedAt = 0;

function stageListNow() { return STAGE_ORDER.filter((id) => activeStages.has(id)); }
function renderStages() {
  // Status comes from explicit sets, never list position: a download stage
  // inserted late (cache evicted / retry) sits in STAGE_ORDER position but
  // must render active while it runs, not done because later stages ran.
  const list = stageListNow();
  els.stageList.innerHTML = list.map((id) => {
    const done = progressDone || (completedStages.has(id) && id !== currentStageId);
    const cls = done ? 'done' : id === currentStageId ? 'active' : '';
    const mark = done
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>'
      : '<span class="stage-dot"></span>';
    return `<li class="stage ${cls}"><span class="stage-mark">${mark}</span>${STAGE_LABELS[id]}</li>`;
  }).join('');
}
function addStage(id) {
  if (!activeStages.has(id)) { activeStages.add(id); renderStages(); }
}
function setStage(id, cap) {
  addStage(id);
  // Move forward only — except 'download', which may legitimately start
  // late (evicted cache / fresh retry) after detect/remove already ran.
  const forward = !currentStageId ||
    STAGE_ORDER.indexOf(id) >= STAGE_ORDER.indexOf(currentStageId) || id === 'download';
  if (forward && id !== currentStageId) {
    if (currentStageId) completedStages.add(currentStageId);
    completedStages.delete(id);
    currentStageId = id;
    els.progressLabel.textContent = STAGE_LABELS[id] + '…';
  }
  if (cap !== undefined) pctCap = Math.max(pctCap, cap);
  renderStages();
}
function setBar(pct) {
  els.progressBar.style.width = pct.toFixed(1) + '%';
  els.progressTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
}
function startProgress(q) {
  activeStages = new Set(['read', 'detect', 'remove', 'refine', 'prepare']);
  completedStages = new Set();
  currentStageId = 'read';
  stickyNote = ''; stickyClearOnInference = false;
  progressDone = false;
  shownPct = 0; pctCap = 6;
  runStartedAt = performance.now();
  els.progressBar.classList.remove('indeterminate');
  setBar(0);
  els.progressNote.hidden = true;
  els.progressNote.textContent = '';
  els.progressPct.textContent = '';
  renderStages();
  els.progressLabel.textContent = STAGE_LABELS.read + '…';
  clearInterval(pctTimer); clearInterval(elapsedTimer);
  // Smooth creep toward the current stage cap so it never looks stuck.
  pctTimer = setInterval(() => {
    if (shownPct < pctCap) {
      shownPct = Math.min(pctCap, shownPct + Math.max(0.35, (pctCap - shownPct) * 0.06));
      setBar(shownPct);
    }
  }, 90);
  const tick = () => {
    const s = Math.floor((performance.now() - runStartedAt) / 1000);
    els.elapsed.textContent = s > 0 ? `${s}s` : '';
  };
  tick();
  elapsedTimer = setInterval(tick, 500);
}
function finishProgress() {
  progressDone = true;
  pctCap = 100; shownPct = 100;
  setBar(100);
  renderStages();
  stopProgressTimers();
}
function stopProgressTimers() {
  clearInterval(pctTimer); clearInterval(elapsedTimer);
  pctTimer = elapsedTimer = null;
}

// Real progress events from the library:
//  fetch:<resource> current/total bytes (model + wasm download)
//  compute:decode 0/4, compute:inference 1/4, compute:mask 2/4,
//  compute:encode 3/4 then 4/4
const downloadState = new Map();
let dlShownPct = 0; // monotonic within one download session
function resetDownload(q) {
  downloadState.clear();
  dlShownPct = 0;
  progressQuality = q;
}
function onModelProgress(key, current, total) {
  if (key.startsWith('fetch:')) {
    downloadState.set(key, { current, total });
    let done = 0, all = 0;
    for (const v of downloadState.values()) { done += v.current; all += v.total; }
    // Denominator: known full total for this quality (resources report
    // one by one, so the raw sum undercounts early and % would jump).
    const denom = Math.max(DOWNLOAD_BYTES[progressQuality] || 0, all);
    if (denom > 0 && done < denom) {
      const pct = Math.min(99, Math.floor((done / denom) * 100));
      dlShownPct = Math.max(dlShownPct, pct); // never goes backwards
      if (!busy) {
        setAiStatus(`Preparing AI… ${dlShownPct}%`);
      } else {
        setStage('download', 8 + dlShownPct * 0.5);
        els.progressPct.textContent = `Preparing AI — ${dlShownPct}%`;
      }
    }
    return;
  }
  if (!busy) return;
  if (key === 'compute:inference' && stickyClearOnInference) {
    stickyNote = ''; stickyClearOnInference = false;
  }
  els.progressPct.textContent = stickyNote; // rescue note survives progress events
  if (key === 'compute:decode') setStage('detect', 64);
  else if (key === 'compute:inference') setStage('remove', 82);
  else if (key === 'compute:mask') setStage('refine', 92);
  else if (key === 'compute:encode') setStage('prepare', current >= total ? 99 : 96);
}

// ---------- library loading + intent-only preload ----------
function buildConfig(q, freshDownload) {
  // Identical shape for preload + runs (same memo key = shared session).
  // After a failure configVersion changes the publicPath query, which
  // busts the library's memoized (possibly rejected) init promise
  // without changing where files actually load from.
  const fresh = freshDownload === undefined ? goodFresh : freshDownload;
  if (fresh) usedFreshThisRun = true;
  return {
    model: q, // 'small' (Fast) | 'medium' (Best)
    device: 'cpu',
    publicPath: configVersion ? `${PUBLIC_PATH}?r=${configVersion}` : PUBLIC_PATH,
    fetchArgs: fresh ? { cache: 'reload' } : {},
    output: { format: 'image/png', quality: 1 },
    progress: onModelProgress,
  };
}
async function loadLibrary() {
  if (lib) return lib;
  if (!libPromise) {
    libPromise = import(LIB_URL).then((mod) => {
      const removeBackground = mod.removeBackground || mod.default;
      if (typeof removeBackground !== 'function') throw new Error('Background removal library failed to load');
      lib = { removeBackground, preload: mod.preload };
      return lib;
    }).catch((err) => { libPromise = null; throw err; });
  }
  return libPromise;
}
// ---------- Client fallback: u2netp (mirrors server.js exactly) ----------
const U2_MEAN = [0.485, 0.456, 0.406];
const U2_STD = [0.229, 0.224, 0.225];
let u2SessionPromise = null;

async function fetchWithRetry(url, expectedSize, progressKey) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const u = attempt ? url + (url.includes('?') ? '&' : '?') + 'retry=' + attempt : url;
      const resp = await fetch(u);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const blob = await resp.blob();
      if (expectedSize && blob.size !== expectedSize) {
        throw new Error(`Failed to fetch ${progressKey} with size ${expectedSize} but got ${blob.size}`);
      }
      if (progressKey) onModelProgress('fetch:' + progressKey, blob.size, blob.size);
      return blob;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// Assemble a chunked resource (wasm runtime) from model/resources.json,
// same chunk layout the ISNet library uses. 2-parallel + retries.
async function fetchChunkedResource(path) {
  const metaResp = await fetch(MODEL_BASE + 'resources.json');
  if (!metaResp.ok) throw new Error('Resource metadata not found');
  const meta = (await metaResp.json())[path];
  if (!meta) throw new Error(`Resource ${path} not found`);
  const parts = new Array(meta.chunks.length);
  let next = 0, done = 0;
  async function worker() {
    while (next < meta.chunks.length) {
      const idx = next++;
      const chunk = meta.chunks[idx];
      const size = chunk.offsets[1] - chunk.offsets[0];
      parts[idx] = await fetchWithRetry(MODEL_BASE + chunk.name, size, null);
      done += size;
      onModelProgress('fetch:' + path, done, meta.size);
    }
  }
  await Promise.all([worker(), worker()]);
  return new Blob(parts, { type: meta.mime });
}

function ensureU2netSession() {
  if (!u2SessionPromise) {
    u2SessionPromise = (async () => {
      const ort = (await import(MODEL_BASE + 'ort.mjs')).default;
      const [wasmBlob, mjsBlob, modelBlob] = await Promise.all([
        fetchChunkedResource('/onnxruntime-web/ort-wasm-simd-threaded.wasm'),
        fetchChunkedResource('/onnxruntime-web/ort-wasm-simd-threaded.mjs'),
        fetchWithRetry(U2NET_URL, 4574861, '/models/u2netp'),
      ]);
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = {
        wasm: URL.createObjectURL(wasmBlob),
        mjs: URL.createObjectURL(mjsBlob),
      };
      const modelBuf = await modelBlob.arrayBuffer();
      const session = await ort.InferenceSession.create(modelBuf, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      return { ort, session };
    })().catch((err) => { u2SessionPromise = null; throw err; }); // never poison retries
  }
  return u2SessionPromise;
}

// preparedCanvas: opaque RGB at output size (<=2048). Returns PNG blob
// with alpha = u2netp mask, same shape refineResult/result flow expects.
async function u2netRemove(preparedCanvas) {
  const { ort, session } = await ensureU2netSession();
  if (busy) setStage('detect', 64);
  const small = document.createElement('canvas');
  small.width = 320; small.height = 320;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(preparedCanvas, 0, 0, 320, 320); // fit:'fill', like server
  const px = sctx.getImageData(0, 0, 320, 320).data;
  zeroCanvas(small);
  const plane = 320 * 320;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      input[c * plane + i] = (px[i * 3 + c] / 255 - U2_MEAN[c]) / U2_STD[c];
    }
  }
  if (busy) setStage('remove', 82);
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 320, 320]) };
  const results = await session.run(feeds);
  const mask = results[session.outputNames[0]].data; // 320x320
  if (busy) setStage('refine', 92);
  // Min-max normalize to 0..255 (u2net/rembg standard, mirrors server).
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < plane; i++) {
    if (mask[i] < min) min = mask[i];
    if (mask[i] > max) max = mask[i];
  }
  const range = max - min || 1;
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = 320; maskCanvas.height = 320;
  const mctx = maskCanvas.getContext('2d');
  const mimg = mctx.createImageData(320, 320);
  for (let i = 0; i < plane; i++) {
    mimg.data[i * 4] = 255; mimg.data[i * 4 + 1] = 255; mimg.data[i * 4 + 2] = 255;
    mimg.data[i * 4 + 3] = Math.round(((mask[i] - min) / range) * 255);
  }
  mctx.putImageData(mimg, 0, 0);
  const out = document.createElement('canvas');
  out.width = preparedCanvas.width; out.height = preparedCanvas.height;
  const octx = out.getContext('2d');
  octx.drawImage(preparedCanvas, 0, 0);
  octx.globalCompositeOperation = 'destination-in';
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(maskCanvas, 0, 0, out.width, out.height);
  zeroCanvas(maskCanvas);
  if (busy) setStage('prepare', 96);
  const blob = await canvasBlob(out, 'image/png');
  zeroCanvas(out);
  if (!blob) throw new Error('Could not prepare that image.');
  return blob;
}

// Shim with the library's removeBackground(blob, config) shape so
// refineResult flip-TTA / zoom / flip rescues work unchanged in Fast.
async function u2netRemoveBlob(blob) {
  const bmp = await createImageBitmap(blob).catch(() => null);
  let url = null, src = bmp;
  if (!src) { url = URL.createObjectURL(blob); src = await loadImage(url); }
  try {
    const w = bmp ? bmp.width : src.naturalWidth;
    const h = bmp ? bmp.height : src.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    const out = await u2netRemove(canvas);
    zeroCanvas(canvas);
    return out;
  } finally {
    if (bmp && bmp.close) bmp.close();
    if (url) URL.revokeObjectURL(url);
  }
}

let aiStatusTimer = null;
function setAiStatus(text, ready) {
  // Shown on BOTH upload and preview steps (preload often runs in preview).
  const targets = [els.aiStatus, els.aiStatusPreview].filter(Boolean);
  if (!targets.length) return;
  clearTimeout(aiStatusTimer);
  targets.forEach((el) => {
    el.textContent = text;
    el.classList.toggle('ready', !!ready);
    el.hidden = false;
  });
  if (ready) aiStatusTimer = setTimeout(() => targets.forEach((el) => { el.hidden = true; }), 3500);
}
function hideAiStatus() {
  [els.aiStatus, els.aiStatusPreview].forEach((el) => { if (el) el.hidden = true; });
}
let preloadInFlight = null; // quality currently preloading
let preloadQueued = null;   // quality switch requested during a preload
const lastPreloadFailAt = { small: 0, medium: 0 };
async function preloadAi(q) {
  q = q === 'medium' ? 'medium' : 'small';
  if (busy || aiReadyFor(q)) return;
  if (preloadInFlight) {
    if (preloadInFlight !== q) {
      // User switched quality mid-preload: queue it, run right after.
      preloadQueued = q;
      setAiStatus('Preparing AI…');
    }
    return;
  }
  if (Date.now() - lastPreloadFailAt[q] < 30000) return; // no retry storm on hover
  const conn = navigator.connection;
  if (conn && (conn.saveData || /2g/.test(conn.effectiveType || ''))) {
    setAiStatus('Data saver is on — processing starts when you tap Remove Background.');
    return;
  }
  preloadInFlight = q;
  try {
    setAiStatus('Preparing AI…');
    if (q === 'small') {
      // Server-first, zero download: just warm the API.
      warmServer(true); await new Promise((r) => setTimeout(r, 300));
    } else {
    const { preload } = await loadLibrary();
    if (typeof preload === 'function') {
      resetDownload(q);
      // Never leave "Preparing AI…" stuck forever: time out, hide, and
      // let the first real upload retry with a fresh config.
      const cfg = buildConfig(q);
      await Promise.race([
        preload(cfg),
        new Promise((_, reject) => setTimeout(() => reject(new Error('preload timeout')), 180000)),
      ]);
      if (cfg.fetchArgs.cache === 'reload') goodFresh = false; // fresh success: reset
    }
    }
    markAiReady(q);
    setAiStatus('Ready — images take seconds', true);
  } catch (err) {
    // A failed preload must not poison the first real upload.
    console.warn('AI preload failed; will retry on upload.', err);
    configVersion++;
    goodFresh = true;
    lastPreloadFailAt[q] = Date.now();
    clearTimeout(aiStatusTimer);
    hideAiStatus();
  } finally {
    preloadInFlight = null;
    if (preloadQueued && preloadQueued !== q) {
      const next = preloadQueued;
      preloadQueued = null;
      preloadAi(next); // queued quality switch runs now
    } else preloadQueued = null;
  }
}
// Preload ONLY on intent (hover/focus/touch on upload controls, or after
// a file is chosen) — passive visitors download nothing. Intent always
// preloads the single server mode.
[els.dropzone, els.browseBtn, els.sampleBtn].forEach((el) => {
  el.addEventListener('pointerenter', () => preloadAi(getQuality()));
  el.addEventListener('focus', () => preloadAi(getQuality()));
  el.addEventListener('touchstart', () => preloadAi(getQuality()), { passive: true });
});

// ---------- input handling ----------
els.browseBtn.addEventListener('click', (e) => { e.stopPropagation(); trackEvent('browse_click'); els.fileInput.click(); });
els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (e) => {
  // Nested button: keys on the button must not also trigger the dropzone
  // (that opened the file dialog twice).
  if (e.target !== els.dropzone) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.fileInput.click(); }
});
els.fileInput.addEventListener('change', () => {
  if (els.fileInput.files[0]) handleFile(els.fileInput.files[0]);
  els.fileInput.value = '';
});
['dragenter', 'dragover'].forEach((ev) => els.dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); els.dropzone.classList.add('drag');
}));
['dragleave', 'drop'].forEach((ev) => els.dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); els.dropzone.classList.remove('drag');
}));
// Drop anywhere on the page works; the browser must never navigate away
// to a dropped file. Overlay hint while dragging files over the window.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
    dragDepth++;
    if (!busy) els.dropOverlay.hidden = false;
  }
});
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) dragDepth = 0; else dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropOverlay.hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.hidden = true;
  els.dropzone.classList.remove('drag');
  if (busy) return;
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) handleFile(file);
});
document.addEventListener('paste', (e) => {
  if (busy) return;
  if (currentStep === 'result') return; // never wipe a finished result by pasting
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) { const f = item.getAsFile(); if (f) handleFile(f); }
});
els.sampleBtn.addEventListener('click', async () => {
  trackEvent('sample_click');
  try {
    // demo-before.jpg IS the sample (was duplicated as sample.jpg).
    const res = await fetch('demo-before.jpg');
    if (!res.ok) throw new Error('sample missing');
    handleFile(new File([await res.blob()], 'sample.jpg', { type: 'image/jpeg' }));
  } catch { showError('Sample image could not be loaded. Please choose your own image.', false); }
});
els.retryBtn.addEventListener('click', () => {
  if (!lastFile || busy) return;
  trackEvent('retry_click');
  decodeAttempt++;
  clearPendingDecoded(); // force a real re-decode on the rotated path
  startProcessing();
});
els.removeBtn.addEventListener('click', () => { if (pending && !busy) { trackEvent('remove_click'); startProcessing(); } });
els.changeBtn.addEventListener('click', () => { fileGen++; clearPending(); clearError(); show('upload'); });

// ---------- robust decoding (HEIC / huge / odd formats) ----------
async function sniffHeic(file) {
  if (/heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name || '')) return true;
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const brand = String.fromCharCode(...head.slice(8, 12));
    return head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70 &&
      /heic|heix|hevc|mif1|mif2|heif|heim|heis/.test(brand);
  } catch { return false; }
}
// Read pixel dimensions from the file header (PNG/JPEG/WebP) so a >50MP
// image is rejected before the browser tries to decode it into memory.
async function sniffDimensions(file) {
  try {
    const buf = new Uint8Array(await file.slice(0, 262144).arrayBuffer());
    const be32 = (o) => (buf[o] << 24 | buf[o + 1] << 16 | buf[o + 2] << 8 | buf[o + 3]) >>> 0;
    const be16 = (o) => (buf[o] << 8 | buf[o + 1]);
    const le24 = (o) => buf[o] | buf[o + 1] << 8 | buf[o + 2] << 16;
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { w: be32(16), h: be32(20) };
    }
    // JPEG: scan markers for a Start-Of-Frame
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let o = 2;
      while (o + 9 < buf.length) {
        if (buf[o] !== 0xff) { o++; continue; }
        const marker = buf[o + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: be16(o + 7), h: be16(o + 5) };
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { o += 2; continue; }
        o += 2 + be16(o + 2);
      }
      return null;
    }
    // WebP
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
      const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
      if (chunk === 'VP8X') return { w: le24(24) + 1, h: le24(27) + 1 };
      if (chunk === 'VP8L') {
        const bits = buf[21] | buf[22] << 8 | buf[23] << 16 | buf[24] << 24;
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8 ') {
        return { w: (buf[26] | buf[27] << 8) & 0x3fff, h: (buf[28] | buf[29] << 8) & 0x3fff };
      }
    }
  } catch { /* fall through to decode-time check */ }
  return null;
}
let heicLibPromise = null;
function loadHeicLib() {
  if (!heicLibPromise) {
    heicLibPromise = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = MODEL_BASE + 'heic2any.min.js'; // self-hosted
      sc.onload = () => window.heic2any ? resolve(window.heic2any) : reject(new Error('heic lib missing'));
      sc.onerror = () => reject(new Error('heic lib load failed'));
      document.head.appendChild(sc);
    }).catch((e) => { heicLibPromise = null; throw e; });
  }
  return heicLibPromise;
}
async function convertHeic(file) {
  const heic2any = await loadHeicLib();
  const out = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
  return Array.isArray(out) ? out[0] : out;
}

// Three decode paths; Retry rotates to the next one.
async function decodeSource(blob, attempt) {
  const paths = ['bitmap', 'img', 'dataurl'];
  const order = paths.map((_, i) => paths[(attempt + i) % paths.length]);
  let lastErr = null;
  for (const path of order) {
    try {
      if (path === 'bitmap' && 'createImageBitmap' in window) {
        const bmp = await createImageBitmap(blob);
        return { source: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close && bmp.close() };
      }
      if (path === 'img') {
        const url = URL.createObjectURL(blob);
        try {
          const img = await loadImage(url);
          return { source: img, w: img.naturalWidth, h: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
        } catch (e) { URL.revokeObjectURL(url); throw e; }
      }
      if (path === 'dataurl') {
        const dataUrl = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(r.result); r.onerror = () => rej(new Error('read failed'));
          r.readAsDataURL(blob);
        });
        const img = await loadImage(dataUrl);
        return { source: img, w: img.naturalWidth, h: img.naturalHeight, close: () => {} };
      }
    } catch (e) { lastErr = e; console.warn('decode path failed:', path, e); }
  }
  throw lastErr || new Error('decode failed');
}

// Preview, bulletproof order (device bug: broken-image icon + alt text
// showed when the bitmap-resize/canvas chain failed on his Chrome):
//   1. plain objectURL <img> (no bitmap, no canvas) — simplest path
//   2. bitmap downscale thumbnail (resize options, then plain bitmap)
//   3. heic2any conversion, then plain objectURL / thumbnail again
// The visible <img> NEVER gets a src until an off-DOM preload of that
// exact URL has loaded successfully, stays hidden until then, and has
// alt='' so no alt text can ever render.
async function makePreviewThumb(blob) {
  const drawThumb = async (source, w, h) => {
    const scale = Math.min(1, 800 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    const out = await canvasBlob(c, 'image/jpeg', 0.82);
    zeroCanvas(c);
    return out;
  };
  if (!('createImageBitmap' in window)) return null;
  for (const opts of [{ resizeWidth: 800, resizeQuality: 'medium' }, undefined]) {
    try {
      const bmp = opts ? await createImageBitmap(blob, opts) : await createImageBitmap(blob);
      try { const t = await drawThumb(bmp, bmp.width, bmp.height); if (t) return t; }
      finally { if (bmp.close) bmp.close(); }
    } catch (e) { console.warn('preview bitmap failed:', e); }
  }
  return null;
}
// Preload off-DOM; only swap into the visible img after a real load.
function tryShowPreview(candidate, gen) {
  return new Promise((resolve) => {
    if (!candidate) { resolve(false); return; }
    const url = URL.createObjectURL(candidate);
    const probe = new Image();
    let settled = false;
    const done = (ok) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      if (ok && gen === fileGen && probe.naturalWidth > 0) {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = url;
        els.previewImg.alt = '';
        els.previewImg.onerror = null;
        els.previewImg.src = url;
        els.previewImg.hidden = false;
        resolve(true);
      } else { URL.revokeObjectURL(url); resolve(false); }
    };
    const timer = setTimeout(() => done(false), 10000);
    probe.onload = () => done(true);
    probe.onerror = () => done(false);
    probe.src = url;
  });
}
async function attachPreview(blob, gen) {
  // Hide immediately: no stale/broken image or alt text while trying.
  els.previewImg.hidden = true;
  els.previewImg.alt = '';
  els.previewImg.onerror = null;
  els.previewImg.removeAttribute('src');
  if (await tryShowPreview(blob, gen)) return;                    // 1 plain
  if (gen !== fileGen) return;
  const thumb = await makePreviewThumb(blob).catch(() => null);   // 2 bitmap
  if (thumb && await tryShowPreview(thumb, gen)) return;
  if (gen !== fileGen) return;
  try {                                                            // 3 HEIC
    const converted = await convertHeic(blob);
    if (gen !== fileGen) return;
    if (await tryShowPreview(converted, gen)) return;
    const cThumb = await makePreviewThumb(converted).catch(() => null);
    if (cThumb && await tryShowPreview(cThumb, gen)) return;
  } catch (e) { console.warn('preview heic fallback failed:', e); }
  if (gen !== fileGen) return;
  els.previewImg.hidden = true; // total failure: said in meta, never broken icon
  if (!/Preview unavailable/.test(els.previewMeta.textContent)) {
    els.previewMeta.textContent += ' · Preview unavailable — tap Remove Background';
  }
}
function clearPending() {
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  els.previewImg.onerror = null;
  els.previewImg.alt = '';
  els.previewImg.removeAttribute('src');
  els.previewImg.hidden = true;
  if (pending && pending.decoded) pending.decoded.close();
  pending = null;
}
// Retry variant: drop the decoded image (force re-decode) but keep the
// preview on screen in case the retry fails too.
function clearPendingDecoded() {
  if (pending && pending.decoded) pending.decoded.close();
  pending = null;
}
function tooLargeError(w, h) {
  const err = new Error(`That image is very large (${w} × ${h}). Please use an image under 50 megapixels, or resize it first.`);
  err.code = 'TOO_LARGE';
  return err;
}

// Select -> preview only. Processing starts on "Remove Background" tap.
async function handleFile(file) {
  if (busy) return;
  warmServer();
  const gen = ++fileGen;
  clearError();
  const isHeic = await sniffHeic(file);
  if (gen !== fileGen) return;
  if (!isHeic && file.type && !file.type.startsWith('image/')) {
    showError('That file is not an image. Please choose a JPG, PNG, WebP or HEIC image.', false);
    return;
  }
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    showError(`Image is too large (${fmtBytes(file.size)}). Maximum is ${MAX_FILE_MB} MB.`, false);
    return;
  }
  const sniffed = isHeic ? null : await sniffDimensions(file);
  if (gen !== fileGen) return;
  if (sniffed && sniffed.w * sniffed.h > MAX_PIXELS) {
    showError(tooLargeError(sniffed.w, sniffed.h).message, false);
    return;
  }
  lastFile = file;
  trackEvent('upload_selected', {
    file_type: isHeic ? 'heic' : String(file.type || 'unknown').slice(0, 40),
    size_bucket: sizeBucket(file.size),
    is_heic: !!isHeic,
    width: sniffed ? sniffed.w : 0,
    height: sniffed ? sniffed.h : 0
  });
  baseName = sanitizeName(file.name || 'image');
  if (currentStep === 'result') { clearCustomBg(); releaseResult(); } // new image over a result
  clearPending();
  els.previewMeta.textContent = isHeic ? 'Converting HEIC photo…' : 'Loading preview…';
  show('preview');
  els.removeBtn.disabled = true;
  // Server mode + non-HEIC: never decode the original on-device first (device
  // decode was failing for valid images). Preview is best-effort via
  // object URL; processing posts the original file to the server.
  if (!isHeic && getQuality() === 'small') {
    pending = { file, sourceBlob: file, decoded: null, isHeic: false, decodeFailed: false };
    void attachPreview(file, gen);
    els.previewMeta.textContent =
      `${file.name || 'Image'}${sniffed ? ` · ${sniffed.w} × ${sniffed.h}` : ''} · ${fmtBytes(file.size)}`;
    els.removeBtn.disabled = false;
    preloadAi(getQuality());
    return;
  }
  try {
    const sourceBlob = isHeic ? await convertHeic(file) : file;
    const decoded = await decodeSource(sourceBlob, decodeAttempt);
    if (gen !== fileGen) { decoded.close(); return; }
    if (decoded.w * decoded.h > MAX_PIXELS) {
      decoded.close();
      show('upload');
      showError(tooLargeError(decoded.w, decoded.h).message, false);
      return;
    }
    pending = { file, sourceBlob, decoded, isHeic, decodeFailed: false };
    void attachPreview(sourceBlob, gen);
    els.previewMeta.textContent =
      `${file.name || 'Image'} · ${decoded.w} × ${decoded.h} · ${fmtBytes(file.size)}` +
      (Math.max(decoded.w, decoded.h) > MAX_SIDE ? ` · scaled to ${MAX_SIDE}px for speed` : '');
    els.removeBtn.disabled = false;
    preloadAi(getQuality()); // intent is clear once a file is chosen
  } catch (err) {
    if (gen !== fileGen) return;
    // Preview decode failure must not block processing: Fast posts the
    // original to the server; keep name/size + Remove button available.
    console.warn('Preview decode failed, continuing without preview:', err);
    pending = { file, sourceBlob: file, decoded: null, isHeic, decodeFailed: true };
    els.previewMeta.textContent =
      `${file.name || 'Image'} · ${fmtBytes(file.size)}`;
    void attachPreview(file, gen); // downscaled thumb often works where full decode failed
    els.removeBtn.disabled = false;
    preloadAi(getQuality());
  }
}

// Draw decoded source to a capped canvas; conditional mild enhancement
// only when stats say the image is dark (measured: strong enhancement
// hurt detection; mild conditional is the safe version). Transparent
// input is composited on white first — the model must never see alpha,
// and stats ignore transparent pixels.
function prepareCanvas(decoded, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(decoded.w, decoded.h));
  const w = Math.max(1, Math.round(decoded.w * scale));
  const h = Math.max(1, Math.round(decoded.h * scale));
  // Stats from a tiny thumb, BOTH dims capped (a tall image must not
  // allocate a 96 × 100000 canvas).
  const tScale = Math.min(1, 96 / Math.max(decoded.w, decoded.h));
  const thumb = document.createElement('canvas');
  thumb.width = Math.max(1, Math.round(decoded.w * tScale));
  thumb.height = Math.max(1, Math.round(decoded.h * tScale));
  const tctx = thumb.getContext('2d', { willReadFrequently: true });
  tctx.drawImage(decoded.source, 0, 0, thumb.width, thumb.height);
  const px = tctx.getImageData(0, 0, thumb.width, thumb.height).data;
  const lums = [];
  for (let i = 0; i < px.length; i += 16) {
    if (px[i + 3] < 128) continue; // transparent: not part of the scene
    lums.push(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]);
  }
  zeroCanvas(thumb);
  let mean = 255, contrast = 1;
  if (lums.length) {
    lums.sort((a, b) => a - b);
    mean = lums.reduce((a, b) => a + b, 0) / lums.length;
    contrast = (lums[Math.floor(lums.length * 0.95)] - lums[Math.floor(lums.length * 0.05)]) / 255;
  }
  void contrast;

  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  // Measured on 14 difficult cases: contrast-stretch/unsharp HURT IoU;
  // only very dark images (mean<40) gained from a mild lift. Nothing else.
  let filter = '';
  if (mean < 40) filter = 'brightness(1.28) contrast(1.06)';
  if (filter) { if (busy) setStage('enhance', 14); ctx.filter = filter; }
  ctx.drawImage(decoded.source, 0, 0, w, h);
  ctx.filter = 'none';
  return { canvas, w, h, downscaled: scale < 1, enhanced: !!filter };
}
// Model input is LOSSLESS PNG. JPEG q92 here measurably destroyed mask
// IoU (compression artefacts around edges confuse the model).
const canvasBlob = (canvas, type = 'image/png', q) =>
  new Promise((r) => canvas.toBlob(r, type, q));

// Connected-component labeling of an alpha plane (4-connectivity).
// Shared by mask refinement (threshold 127) and preset trim (threshold 32).
function labelComponents(a, w, h, threshold) {
  const label = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  const comps = [];
  for (let s0 = 0; s0 < w * h; s0++) {
    if (a[s0] <= threshold || label[s0] >= 0) continue;
    const id = comps.length;
    let size = 0, sp = 0;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    stack[sp++] = s0; label[s0] = id;
    while (sp) {
      const cur = stack[--sp]; size++;
      const x = cur % w, y = (cur / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && a[cur - 1] > threshold && label[cur - 1] < 0) { label[cur - 1] = id; stack[sp++] = cur - 1; }
      if (x < w - 1 && a[cur + 1] > threshold && label[cur + 1] < 0) { label[cur + 1] = id; stack[sp++] = cur + 1; }
      if (y > 0 && a[cur - w] > threshold && label[cur - w] < 0) { label[cur - w] = id; stack[sp++] = cur - w; }
      if (y < h - 1 && a[cur + w] > threshold && label[cur + w] < 0) { label[cur + w] = id; stack[sp++] = cur + w; }
    }
    comps.push({ size, minX, minY, maxX, maxY });
  }
  return { label, comps };
}

// Cheap alpha refinement on a downscaled mask (<=1024): remove true
// specks only. Measured: aggressive cleanup destroyed fine strands, so
// thresholds stay tiny. Stats are LARGEST-COMPONENT based: a stray
// false-positive blob far from the subject must not expand the bbox
// (that suppressed flip-TTA for small subjects) or inflate coverage
// (that let rescue passes keep FP garbage). Also returns a weak-alpha
// CENTROID hint (alpha-weighted, alpha>16) so a corner subject can steer
// the zoom rescue crop. Centroid only, never a bbox: sizing the crop from
// the hint bbox spanned 59-94% of the frame (no real zoom).
function refineMask(maskCanvas) {
  const w = maskCanvas.width, h = maskCanvas.height;
  const ctx = maskCanvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const a = new Uint8Array(w * h);
  let sumA = 0, sumAX = 0, sumAY = 0;
  for (let i = 0; i < w * h; i++) {
    a[i] = img.data[i * 4 + 3];
    if (a[i] > 16) {
      sumA += a[i];
      sumAX += a[i] * (i % w);
      sumAY += a[i] * ((i / w) | 0);
    }
  }
  const { label, comps } = labelComponents(a, w, h, 127);
  const speckMax = Math.max(24, w * h * 0.0002);
  let minX = w, minY = h, maxX = -1, maxY = -1, kept = 0;
  let largest = null;
  for (const c of comps) {
    if (c.size >= speckMax && (!largest || c.size > largest.size)) largest = c;
  }
  for (let i = 0; i < w * h; i++) {
    if (a[i] > 127 && comps[label[i]].size < speckMax) a[i] = 0;
    if (a[i] > 127) {
      kept++;
      const x = i % w, y = (i / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    img.data[i * 4] = 255; img.data[i * 4 + 1] = 255; img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = a[i];
  }
  ctx.putImageData(img, 0, 0);
  const bbox = kept ? { minX, minY, maxX, maxY } : null;
  return {
    bbox, maskW: w, maskH: h,
    coverage: kept / (w * h),
    bboxFrac: bbox ? Math.max((maxX - minX + 1) / w, (maxY - minY + 1) / h) : 0,
    largestCoverage: largest ? largest.size / (w * h) : 0,
    largestBboxFrac: largest
      ? Math.max((largest.maxX - largest.minX + 1) / w, (largest.maxY - largest.minY + 1) / h) : 0,
    coherence: kept && largest ? largest.size / kept : 0,
    weakHint: sumA ? {
      cx: (sumAX / sumA + 0.5) / w,
      cy: (sumAY / sumA + 0.5) / h,
    } : null,
  };
}

// Soft-alpha taper (Loop4 sweep-chosen): faint halo <=48 -> 0, mid
// steepened (output 127 at input 147, so the alpha-once halo band
// 128-180 falls below the kept threshold), strong >=200 preserved.
// Piecewise-linear LUT; identical curve in tests/loop4.py (taper F).
const TAPER_POINTS = [[0, 0], [48, 0], [147, 127], [200, 200], [255, 255]];
const TAPER_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    let i = 0;
    while (i < TAPER_POINTS.length - 2 && v > TAPER_POINTS[i + 1][0]) i++;
    const [x0, y0] = TAPER_POINTS[i], [x1, y1] = TAPER_POINTS[i + 1];
    lut[v] = Math.round(y0 + (y1 - y0) * (v - x0) / (x1 - x0));
  }
  return lut;
})();
function taperMask(maskCanvas) {
  const ctx = maskCanvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, maskCanvas.width, maskCanvas.height);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = TAPER_LUT[img.data[i]];
  ctx.putImageData(img, 0, 0);
}

// Coverage/bbox of any drawable's alpha, measured on a <=1024 mask.
function alphaStats(source, W, H) {
  const mScale = Math.min(1, 1024 / Math.max(W, H));
  const mask = document.createElement('canvas');
  mask.width = Math.max(1, Math.round(W * mScale));
  mask.height = Math.max(1, Math.round(H * mScale));
  mask.getContext('2d').drawImage(source, 0, 0, mask.width, mask.height);
  const stats = refineMask(mask);
  zeroCanvas(mask);
  return stats;
}

async function refineResult(blob, preparedCanvas, removeBackground, q, opts = {}) {
  const bmp = await createImageBitmap(blob).catch(() => null);
  let fallbackUrl = null;
  let src = bmp;
  if (!src) { fallbackUrl = URL.createObjectURL(blob); src = await loadImage(fallbackUrl); }
  try {
    const W = bmp ? bmp.width : src.naturalWidth;
    const H = bmp ? bmp.height : src.naturalHeight;
    const mScale = Math.min(1, 1024 / Math.max(W, H));
    const mask = document.createElement('canvas');
    mask.width = Math.max(1, Math.round(W * mScale));
    mask.height = Math.max(1, Math.round(H * mScale));
    mask.getContext('2d').drawImage(src, 0, 0, mask.width, mask.height);
    let stats = refineMask(mask);

    // Small subject: flipped second pass, alpha averaged (TTA).
    // Measured: small-subject-on-busy IoU 0.45 -> 0.99 with flip TTA.
    // Gate uses the LARGEST component's bbox, ignoring stray FP blobs
    // (overall bbox let one stray suppress TTA: IoU .935 -> .439).
    // Normal images pay no extra inference time (2-10s target safe).
    let ttaApplied = false;
    if (opts.allowFlip !== false && stats.bbox && preparedCanvas &&
        stats.largestBboxFrac < 0.35 && stats.coverage < 0.35) {
      try {
        setStage('refine', 94);
        const pw = preparedCanvas.width, ph = preparedCanvas.height;
        const flip = document.createElement('canvas'); flip.width = pw; flip.height = ph;
        const fctx = flip.getContext('2d');
        fctx.translate(pw, 0); fctx.scale(-1, 1);
        fctx.drawImage(preparedCanvas, 0, 0);
        const flipBlob = await canvasBlob(flip, 'image/png'); // lossless
        zeroCanvas(flip);
        if (!flipBlob) throw new Error('flip encode failed');
        const flipResult = await removeBackground(flipBlob, buildConfig(q));
        const flipBmp = await createImageBitmap(flipResult);
        const flipMask = document.createElement('canvas');
        flipMask.width = mask.width; flipMask.height = mask.height;
        const fmctx = flipMask.getContext('2d', { willReadFrequently: true });
        fmctx.translate(mask.width, 0); fmctx.scale(-1, 1);
        fmctx.drawImage(flipBmp, 0, 0, mask.width, mask.height);
        if (flipBmp.close) flipBmp.close();
        const mctx = mask.getContext('2d', { willReadFrequently: true });
        const mImg = mctx.getImageData(0, 0, mask.width, mask.height);
        const fImg = fmctx.getImageData(0, 0, mask.width, mask.height);
        for (let i = 3; i < mImg.data.length; i += 4) {
          mImg.data[i] = (mImg.data[i] + fImg.data[i]) >> 1;
        }
        mctx.putImageData(mImg, 0, 0);
        zeroCanvas(flipMask);
        stats = refineMask(mask);
        ttaApplied = true;
      } catch (e) { console.warn('flip second pass skipped:', e); }
    }

    // Soft-alpha taper, applied ONCE to the final mask — and skipped when
    // flip-TTA ran: TTA averaging already suppresses halo, and tapering
    // averaged alpha destroyed small multi-object subjects in simulation
    // (Loop4: n_multiple_7_objects -0.15 with taper, 0 without). The
    // centroid hint stays the pre-taper one; stats are re-measured on the
    // tapered mask so coverage/EMPTY decisions match the shipped alpha.
    if (!ttaApplied) {
      const hint = stats.weakHint;
      taperMask(mask);
      stats = refineMask(mask);
      stats.weakHint = hint;
    }

    // ALPHA-ONCE composite: prepared RGB (opaque) x mask alpha.
    // Compositing the cutout (alpha already applied) with the mask again
    // squared the alpha and eroded every soft edge. This holds for the
    // flip-TTA averaged mask too: averaged alpha is applied exactly once.
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const octx = out.getContext('2d', { willReadFrequently: true });
    if (preparedCanvas && preparedCanvas.width === W && preparedCanvas.height === H) {
      octx.drawImage(preparedCanvas, 0, 0);
      octx.globalCompositeOperation = 'destination-in';
      octx.drawImage(mask, 0, 0, W, H);
    } else {
      // Defensive fallback (all call sites pass prepared): keep cutout RGB,
      // overwrite alpha with mask alpha — still applied exactly once.
      octx.drawImage(src, 0, 0);
      const fullMask = document.createElement('canvas');
      fullMask.width = W; fullMask.height = H;
      fullMask.getContext('2d', { willReadFrequently: true }).drawImage(mask, 0, 0, W, H);
      const outImg = octx.getImageData(0, 0, W, H);
      const maskImg = fullMask.getContext('2d').getImageData(0, 0, W, H);
      for (let i = 3; i < outImg.data.length; i += 4) outImg.data[i] = maskImg.data[i];
      octx.putImageData(outImg, 0, 0);
      zeroCanvas(fullMask);
    }
    const refined = await canvasBlob(out, 'image/png');
    zeroCanvas(out); zeroCanvas(mask);
    return { blob: refined || blob, ...stats, w: W, h: H };
  } finally {
    if (bmp && bmp.close) bmp.close();
    if (fallbackUrl) URL.revokeObjectURL(fallbackUrl);
  }
}

function isTinyDetection(r) {
  if (!r.bbox) return true;
  // Spread-out multi-subject (group/products): total coverage + overall
  // bbox are healthy even if each subject is small — no rescue needed.
  if (r.coverage >= 0.02 && r.bboxFrac >= 0.2) return false;
  return r.largestCoverage < 0.002 || r.largestBboxFrac < 0.04;
}
// A rescue result may only replace the initial detection if it looks like
// a real subject: sane coverage AND one component dominating. Scattered
// FP garbage (many small blobs, or the whole frame) is rejected, so the
// EMPTY error can fire instead of silently returning garbage.
function isPlausibleRescue(r) {
  return !!r.bbox && r.coverage >= 0.0005 && r.coverage <= 0.9 &&
    r.largestCoverage >= 0.0005 && r.coherence >= 0.4;
}

// Rescue pass 1: zoom crop so a small subject fills more of the model's
// view, then place the cutout back into the full frame. Crop is a FIXED
// 55% of the frame per axis, centered on the weak-alpha centroid when one
// exists (corner subjects are missed by a fixed center crop), else the
// frame center. Never larger: hint-bbox sizing spanned 59-94% of the
// frame, which is not a zoom.
async function zoomCropPass(preparedCanvas, removeBackground, q, hint) {
  const pw = preparedCanvas.width, ph = preparedCanvas.height;
  const cropW = Math.max(1, Math.round(pw * 0.55));
  const cropH = Math.max(1, Math.round(ph * 0.55));
  const cropX = Math.min(pw - cropW,
    Math.max(0, Math.round((hint ? hint.cx : 0.5) * pw - cropW / 2)));
  const cropY = Math.min(ph - cropH,
    Math.max(0, Math.round((hint ? hint.cy : 0.5) * ph - cropH / 2)));
  const crop = document.createElement('canvas'); crop.width = cropW; crop.height = cropH;
  crop.getContext('2d').drawImage(preparedCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  const cropBlob = await canvasBlob(crop, 'image/png');
  if (!cropBlob) { zeroCanvas(crop); throw new Error('crop encode failed'); }
  const cut = await removeBackground(cropBlob, buildConfig(q));
  // Prepared crop RGB x mask alpha (alpha once); crop kept alive for this.
  const refined = await refineResult(cut, crop, removeBackground, q, { allowFlip: false });
  zeroCanvas(crop);
  const bmp = await createImageBitmap(refined.blob).catch(() => null);
  let url = null;
  const img = bmp || await loadImage(url = URL.createObjectURL(refined.blob));
  const full = document.createElement('canvas'); full.width = pw; full.height = ph;
  full.getContext('2d').drawImage(img, cropX, cropY, cropW, cropH);
  if (bmp && bmp.close) bmp.close();
  if (url) URL.revokeObjectURL(url);
  const stats = alphaStats(full, pw, ph);
  const blob = await canvasBlob(full, 'image/png');
  zeroCanvas(full);
  if (!blob) throw new Error('crop composite failed');
  return { blob, ...stats, w: pw, h: ph };
}

// Rescue pass 2: full-frame flipped pass, unflipped back.
async function flipPass(preparedCanvas, removeBackground, q) {
  const pw = preparedCanvas.width, ph = preparedCanvas.height;
  const flip = document.createElement('canvas'); flip.width = pw; flip.height = ph;
  const fctx = flip.getContext('2d');
  fctx.translate(pw, 0); fctx.scale(-1, 1);
  fctx.drawImage(preparedCanvas, 0, 0);
  const flipBlob = await canvasBlob(flip, 'image/png');
  if (!flipBlob) { zeroCanvas(flip); throw new Error('flip encode failed'); }
  const cut = await removeBackground(flipBlob, buildConfig(q));
  // Prepared flipped RGB x mask alpha (alpha once), unflipped below.
  const refined = await refineResult(cut, flip, removeBackground, q, { allowFlip: false });
  zeroCanvas(flip);
  const bmp = await createImageBitmap(refined.blob).catch(() => null);
  let url = null;
  const img = bmp || await loadImage(url = URL.createObjectURL(refined.blob));
  const full = document.createElement('canvas'); full.width = pw; full.height = ph;
  const ctx = full.getContext('2d');
  ctx.translate(pw, 0); ctx.scale(-1, 1);
  ctx.drawImage(img, 0, 0, pw, ph);
  if (bmp && bmp.close) bmp.close();
  if (url) URL.revokeObjectURL(url);
  const stats = alphaStats(full, pw, ph);
  const blob = await canvasBlob(full, 'image/png');
  zeroCanvas(full);
  if (!blob) throw new Error('flip composite failed');
  return { blob, ...stats, w: pw, h: ph };
}

// ---------- Server-first, zero download ----------
// One POST used to fail intermittently (cold start / slow upload /
// transient 5xx) and surface as 'check connection'. Retry up to 3x
// with backoff on network/abort/5xx; 4xx (bad image) fails fast.
async function fetchServer(body, contentType) {
  let lastErr = null;
  // Proxy first (reachable where vercel.app is not), direct Vercel as
  // fallback, then proxy again once both have had a chance to wake.
  const route = [API_ENDPOINTS[0], API_ENDPOINTS[1], API_ENDPOINTS[0]];
  for (let attempt = 0; attempt < route.length; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const resp = await fetch(route[attempt].remove, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body, signal: ctrl.signal,
      });
      if (resp.ok) return resp;
      const err = new Error('Server removal failed (' + resp.status + ')');
      err.status = resp.status;
      if (resp.status < 500 && resp.status !== 408 && resp.status !== 429) throw err;
      lastErr = err;
    } catch (e) {
      if (e && e.status && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
      lastErr = e;
    } finally { clearTimeout(timer); }
    if (attempt < route.length - 1) {
      console.warn('Server attempt failed, retrying:', lastErr);
      setStickyNote('Server waking up, retrying…');
      warmServer(true);
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('Server removal failed');
}
async function serverRemove(preparedCanvas) {
  const scale = Math.min(1, 1600 / Math.max(preparedCanvas.width, preparedCanvas.height));
  const up = document.createElement('canvas');
  up.width = Math.max(1, Math.round(preparedCanvas.width * scale));
  up.height = Math.max(1, Math.round(preparedCanvas.height * scale));
  up.getContext('2d').drawImage(preparedCanvas, 0, 0, up.width, up.height);
  let jpg = null;
  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    jpg = await canvasBlob(up, 'image/jpeg', quality);
    if (jpg && jpg.size <= 500 * 1024) break;
  }
  zeroCanvas(up);
  if (!jpg) throw new Error('Could not prepare that image.');
  setStickyNote('Uploading photo…');
  const resp = await fetchServer(jpg, 'image/jpeg');
  setStickyNote('Removing background on server…');
  const webp = await resp.blob();
  // Convert WebP alpha result to PNG at prepared size, RGB from prepared.
  const bmp = await createImageBitmap(webp).catch(() => null);
  let src = bmp, url = null;
  if (!src) { url = URL.createObjectURL(webp); src = await loadImage(url); }
  const out = document.createElement('canvas');
  out.width = preparedCanvas.width; out.height = preparedCanvas.height;
  const octx = out.getContext('2d');
  octx.drawImage(preparedCanvas, 0, 0);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(src, 0, 0, out.width, out.height);
  if (bmp && bmp.close) bmp.close();
  if (url) URL.revokeObjectURL(url);
  const png = await canvasBlob(out, 'image/png');
  zeroCanvas(out);
  if (!png) throw new Error('Could not prepare result.');
  return png;
}


// Direct: POST the untouched original file. No on-device decode at all.
async function serverRemoveDirect(blob) {
  setStickyNote('Uploading photo to server…');
  setStage('remove', 70);
  const resp = await fetchServer(blob, blob.type || 'application/octet-stream');
  setStickyNote('Removing background on server…');
  setStage('prepare', 92);
  const webp = await resp.blob();
  if (!webp || !webp.size) throw new Error('Server removal failed (empty result)');
  return webp;
}

// Install a server WebP result. Decode only the (smaller) result; if even
// that fails, still show the result step with a working download.
async function installDirectResult(webp, isRerun) {
  const newResultUrl = URL.createObjectURL(webp);
  const newOriginalUrl = URL.createObjectURL(lastFile);
  let newResultImg = null;
  let blob = webp;
  try {
    newResultImg = await loadImage(newResultUrl);
    // Convert to real PNG so Download PNG is honest; keep WebP if this fails.
    const c = document.createElement('canvas');
    c.width = newResultImg.naturalWidth; c.height = newResultImg.naturalHeight;
    c.getContext('2d').drawImage(newResultImg, 0, 0);
    const png = await canvasBlob(c, 'image/png');
    zeroCanvas(c);
    if (png) blob = png;
  } catch (e) {
    console.warn('Result decode failed; offering download anyway:', e);
    newResultImg = null;
  }
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  if (originalImg && originalImg.tagName === 'CANVAS') zeroCanvas(originalImg);
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  if (previewCompositeUrl) { URL.revokeObjectURL(previewCompositeUrl); previewCompositeUrl = null; }
  previewGen++;
  if (trimmedCache) { zeroCanvas(trimmedCache.canvas); trimmedCache = null; }
  originalUrl = newOriginalUrl;
  originalImg = null; // original was never decoded; blur bg falls back safely
  resultBlob = blob;
  resultUrl = blob === webp ? newResultUrl : URL.createObjectURL(blob);
  if (blob !== webp) URL.revokeObjectURL(newResultUrl);
  resultImg = newResultImg;
  markAiReady('small');
  finishProgress();
  els.beforeImg.src = originalUrl;
  els.afterImg.src = resultUrl;
  setCompare(50);
  if (!isRerun) {
    shadowOn = false;
    els.shadowToggle.checked = false;
    setResizePreset('original');
    selectBg('transparent');
  } else {
    selectBg(chosenBg);
    updateResizeNote();
  }
  if (!newResultImg) els.afterImg.src = resultUrl;
  resultMeta = newResultImg
    ? { downscaled: false, srcW: newResultImg.naturalWidth, srcH: newResultImg.naturalHeight }
    : null;
  if (newResultImg) updateSizeLine();
  else els.sizeLine.innerHTML = `<b>Background removed</b> · ${fmtBytes(resultBlob.size)} · tap Download`;
  clearPending();
  show('result');
  requestAnimationFrame(syncBeforeWidth);
}

async function startProcessing() {
  if (busy || !lastFile) return;
  processingStartedAt = Date.now();
  clearError();
  busy = true;
  usedFreshThisRun = false;
  const q = getQuality();
  const prevRunQuality = lastRunQuality;
  lastRunQuality = q;
  const isRerun = !!resultBlob; // keep the old result until the new one succeeds
  show('progress');
  startProgress(q);
  let prepared = null;
  let directFailed = false;
  try {
    // File fits payload cap: post original directly, zero decode.
    if (q === 'small' && lastFile.size <= SERVER_DIRECT_MAX) {
      const directHeic = pending ? pending.isHeic : await sniffHeic(lastFile);
      if (!directHeic) {
        try {
          const webp = await serverRemoveDirect(lastFile);
          await installDirectResult(webp, isRerun);
          trackEvent('image_success', { route: 'server_direct', duration_ms: Date.now() - processingStartedAt, is_rerun: !!isRerun });
          return;
        } catch (directErr) {
          console.warn('Direct server removal failed, trying on-device path:', directErr);
          directFailed = true;
          setStickyNote('Server busy — trying on your device…');
          if (!pending || !pending.decoded) {
            try {
              const decoded0 = await decodeSource(lastFile, decodeAttempt);
              pending = { file: lastFile, sourceBlob: lastFile, decoded: decoded0, isHeic: false, decodeFailed: false };
            } catch (decErr) {
              throw directErr; // honest server error, not a decode error
            }
          }
        }
      }
    }
    // Re-decode on retry with the alternate path; first run reuses preview decode.
    let decoded = pending && pending.decoded;
    let sourceBlob = pending && pending.sourceBlob;
    if (!decoded) {
      const isHeic = await sniffHeic(lastFile);
      sourceBlob = isHeic ? await convertHeic(lastFile) : lastFile;
      try {
        decoded = await decodeSource(sourceBlob, decodeAttempt);
      } catch (decErr) {
        if (q === 'small' && lastFile.size > SERVER_DIRECT_MAX) {
          const err = new Error(`This image is ${fmtBytes(lastFile.size)} and your browser could not open it to shrink it for the server. Please choose a smaller copy of this image (under 3.8 MB).`);
          err.code = 'TOO_BIG_DECODE';
          throw err;
        }
        throw decErr;
      }
      pending = { file: lastFile, sourceBlob, decoded, isHeic, decodeFailed: false };
    }
    if (decoded.w * decoded.h > MAX_PIXELS) throw tooLargeError(decoded.w, decoded.h);
    prepared = prepareCanvas(decoded, MAX_SIDE);
    const inputBlob = await canvasBlob(prepared.canvas, 'image/png');
    if (!inputBlob) throw new Error('Could not prepare that image.');
    if (aiReadyFor(q)) setStage('detect', 62);
    else {
      // Download stage appears only when fetch progress actually runs.
      pctCap = Math.max(pctCap, 18);
      els.progressPct.textContent = 'Uploading photo to server…';
    }

    // Client fallback shim (same shape, rescues unchanged).
    const removeBackground = q === 'small'
      ? u2netRemoveBlob
      : (await loadLibrary()).removeBackground;
    let blob;
    try {
      resetDownload(q);
      if (q === 'small') {
        if (directFailed) blob = await u2netRemove(prepared.canvas);
        else try { blob = await serverRemove(prepared.canvas); }
        catch (serverErr) {
          console.warn('Server removal failed, falling back to on-device:', serverErr);
          setStickyNote('Server busy — removing on your device instead…');
          blob = await u2netRemove(prepared.canvas);
        }
      } else blob = await removeBackground(inputBlob, buildConfig(q));
    } catch (firstErr) {
      console.warn('First attempt failed, retrying fresh:', firstErr);
      configVersion++;
      setStickyNote('Retrying…', true);
      pctCap = Math.max(pctCap, 24);
      const smaller = prepareCanvas(decoded, 1600);
      const smallerBlob = await canvasBlob(smaller.canvas, 'image/png');
      if (!smallerBlob) { zeroCanvas(smaller.canvas); throw firstErr; }
      zeroCanvas(prepared.canvas);
      prepared = smaller;
      resetDownload(q);
      blob = q === 'small'
        ? await u2netRemove(smaller.canvas)
        : await removeBackground(smallerBlob, buildConfig(q, true));
    }
    markAiReady(q);
    setStage('refine', 93);
    let best = await refineResult(blob, prepared.canvas, removeBackground, q);

    // Empty/tiny detection: never return a blank (or FP garbage) silently.
    // ALWAYS run both rescues — zoom crop (hint-steered) AND flip pass —
    // a zoom "success" must not suppress the flip pass or the EMPTY error.
    // A rescue only replaces the initial result if plausible (sane
    // coverage + dominant component) and its largest component is bigger.
    if (isTinyDetection(best)) {
      setStickyNote('Subject looks small — trying a closer view…');
      try {
        const zoomed = await zoomCropPass(prepared.canvas, removeBackground, q, best.weakHint);
        if (isPlausibleRescue(zoomed) && zoomed.largestCoverage > best.largestCoverage) best = zoomed;
      } catch (e) { console.warn('zoom rescue skipped:', e); }
      try {
        const flipped = await flipPass(prepared.canvas, removeBackground, q);
        if (isPlausibleRescue(flipped) && flipped.largestCoverage > best.largestCoverage) best = flipped;
      } catch (e) { console.warn('flip rescue skipped:', e); }
      setStickyNote('');
    }
    if (!best.bbox || best.largestCoverage < 0.0005) {
      const err = new Error('We could not find a clear subject in this image. Try a closer crop with the subject larger in the frame, then remove again.');
      err.code = 'EMPTY';
      throw err;
    }
    blob = best.blob;

    // Swap in the new result (old URLs revoked only now). Original/blur
    // source is a <=2048 canvas from the already-decoded image — never a
    // second full-res decode. Before-view uses a capped JPEG of it.
    const newOriginalImg = cappedCanvas(decoded.source, decoded.w, decoded.h);
    const beforeBlob = await canvasBlob(newOriginalImg, 'image/jpeg', 0.92);
    const newOriginalUrl = beforeBlob ? URL.createObjectURL(beforeBlob) : URL.createObjectURL(sourceBlob);
    const newResultUrl = URL.createObjectURL(blob);
    let newResultImg;
    try {
      newResultImg = await loadImage(newResultUrl);
    } catch (e) {
      URL.revokeObjectURL(newOriginalUrl);
      URL.revokeObjectURL(newResultUrl);
      zeroCanvas(newOriginalImg);
      throw e;
    }
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    if (originalImg && originalImg.tagName === 'CANVAS') zeroCanvas(originalImg);
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    if (previewCompositeUrl) { URL.revokeObjectURL(previewCompositeUrl); previewCompositeUrl = null; }
    previewGen++;
    if (trimmedCache) { zeroCanvas(trimmedCache.canvas); trimmedCache = null; }
    originalUrl = newOriginalUrl;
    originalImg = newOriginalImg;
    resultBlob = blob;
    resultUrl = newResultUrl;
    resultImg = newResultImg;
    finishProgress();

    els.beforeImg.src = originalUrl;
    els.afterImg.src = resultUrl;
    setCompare(50);
    if (!isRerun) {
      shadowOn = false;
      els.shadowToggle.checked = false;
      setResizePreset('original');
      selectBg('transparent');
    } else {
      selectBg(chosenBg); // re-render preview composite for the new cutout
      updateResizeNote();
    }
      resultMeta = { downscaled: prepared.downscaled, srcW: decoded.w, srcH: decoded.h };
    updateSizeLine();
    clearPending(); // decoded image + preview released; lastFile kept for re-run
    show('result');
    requestAnimationFrame(syncBeforeWidth);
    trackEvent('image_success', { route: directFailed ? 'device_fallback' : 'server_or_device', duration_ms: Date.now() - processingStartedAt, is_rerun: !!isRerun });
    if (usedFreshThisRun) goodFresh = false; // one fresh success is enough
  } catch (err) {
    console.error('Background removal failed:', err);
    trackEvent('image_error', { error_code: analyticsErrorCode(err), duration_ms: Date.now() - processingStartedAt });
    if (err.code !== 'EMPTY' && err.code !== 'TOO_LARGE') {
      configVersion++;
      goodFresh = true; // next attempt bypasses a possibly-poisoned cache once
    }
    stopProgressTimers();
    if (isRerun && resultBlob) {
      // Rerun failed: old result stays, so quality + label must describe
      // IT again, not the failed attempt.
      lastRunQuality = prevRunQuality;
        }
    if (!resultBlob && originalUrl) { URL.revokeObjectURL(originalUrl); originalUrl = null; }
    if (resultBlob) show('result');               // re-run failed: old result intact
    else if ((previewUrl || pending) && err.code !== 'TOO_LARGE') { show('preview'); els.removeBtn.disabled = false; }
    else show('upload');
    showError(friendlyError(err), err.code !== 'TOO_LARGE');
  } finally {
    if (prepared) zeroCanvas(prepared.canvas);
    busy = false;
  }
}

function friendlyError(err) {
  if (err && (err.code === 'EMPTY' || err.code === 'TOO_LARGE' || err.code === 'TOO_BIG_DECODE')) return err.message;
  const m = String((err && err.message) || err || '');
  if (/heic/i.test(m)) {
    return 'This HEIC photo could not be converted in your browser. Open it in your gallery, save/export it as JPG, then choose that JPG here.';
  }
  if (/Failed to fetch .* with size|Resource .* not found|Resource metadata/i.test(m)) {
    return 'The AI model download was interrupted, so the saved copy is incomplete. Tap Retry — it will download a fresh copy.';
  }
  if (/Failed to create session/i.test(m)) {
    return 'The AI engine could not start on this device. Tap Retry.';
  }
  if (/memory|allocation|out of memory/i.test(m)) {
    return 'Your browser ran out of memory for this image. Tap Retry (a smaller copy will be used) or choose a smaller image.';
  }
  if (/Failed to fetch|NetworkError|network request failed/i.test(m)) {
    return 'Could not reach the server. Check your connection, then tap Retry.';
  }
  if (/decode|read that image|prepare that image/i.test(m)) {
    return 'Your browser could not open this image. Tap Retry to try another way, or choose a JPG or PNG.';
  }
  return `Something went wrong (${m.slice(0, 120) || 'unknown error'}). Tap Retry — if it keeps happening, try another image.`;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode failed'));
    img.src = src;
  });
}

// ---------- before/after sliders (pointer + keyboard) ----------
function syncBeforeWidth() {
  els.beforeImg.style.width = els.compare.clientWidth + 'px';
}
window.addEventListener('resize', syncBeforeWidth);
let comparePct = 50;
function setCompare(pct) {
  comparePct = Math.min(100, Math.max(0, pct));
  els.beforeWrap.style.width = comparePct + '%';
  els.handle.style.left = comparePct + '%';
  els.compare.setAttribute('aria-valuenow', String(Math.round(comparePct)));
  els.compare.setAttribute('aria-valuetext', `${Math.round(comparePct)}% before`);
}
function sliderKeys(e, get, set) {
  const step = e.shiftKey ? 10 : 2;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); set(get() - step); }
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); set(get() + step); }
  else if (e.key === 'Home') { e.preventDefault(); set(0); }
  else if (e.key === 'End') { e.preventDefault(); set(100); }
}
els.compare.addEventListener('keydown', (e) => sliderKeys(e, () => comparePct, setCompare));
let dragging = false;
function compareFromEvent(e) {
  const rect = els.compare.getBoundingClientRect();
  setCompare(((e.clientX - rect.left) / rect.width) * 100);
}
els.compare.addEventListener('pointerdown', (e) => {
  dragging = true; els.compare.setPointerCapture(e.pointerId); compareFromEvent(e);
});
els.compare.addEventListener('pointermove', (e) => { if (dragging) compareFromEvent(e); });
['pointerup', 'pointercancel'].forEach((ev) =>
  els.compare.addEventListener(ev, () => { dragging = false; }));

// ---------- background choice, shadow, resize presets ----------
function needsCompositePreview() {
  // A resize preset must preview trimmed/centered/padded exactly like the
  // download — CSS background alone cannot show that.
  return shadowOn || chosenBg === 'blur' || chosenBg === 'custom-image' ||
    !!RESIZE_PRESETS[resizePreset];
}
// sizeLine always reflects the actual download: preset dims or original,
// background/format, and the real PNG size only when it IS the download.
function updateSizeLine() {
  if (!resultImg) return;
  const preset = RESIZE_PRESETS[resizePreset];
  const bgLabel = chosenBg === 'transparent' ? 'transparent PNG'
    : chosenBg === 'blur' ? 'blurred background · PNG / JPG'
    : chosenBg === 'custom-image' ? 'custom background · PNG / JPG'
    : 'new background · PNG / JPG';
  let line = preset
    ? `<b>${preset.w} × ${preset.h}</b> · ${preset.label} · ${bgLabel}`
    : `<b>${resultImg.naturalWidth} × ${resultImg.naturalHeight}</b> · ${bgLabel}`;
  if (!preset && chosenBg === 'transparent' && !shadowOn && resultBlob) {
    line += ` · ${fmtBytes(resultBlob.size)}`;
  }
  if (resultMeta && resultMeta.downscaled) {
    line += `<br><small>Scaled down from ${resultMeta.srcW} × ${resultMeta.srcH} to keep it fast.</small>`;
  }
  els.sizeLine.innerHTML = line;
}
function selectBg(value) {
  chosenBg = value;
  els.bgOptions.querySelectorAll('.swatch[data-bg]').forEach((s) => {
    const on = s.dataset.bg === value;
    s.classList.toggle('selected', on);
    s.setAttribute('aria-pressed', String(on));
  });
  const customOn = value.startsWith('#') &&
    !els.bgOptions.querySelector(`.swatch[data-bg="${value}"]`);
  // Labels cannot carry aria-pressed; selected ring + labelled inputs only.
  els.customColorWrap.classList.toggle('selected', customOn);
  els.bgImageWrap.classList.toggle('selected', value === 'custom-image');
  els.blurRow.hidden = value !== 'blur';
  els.afterImg.classList.toggle('checker', value === 'transparent' && !shadowOn);
  if (needsCompositePreview()) {
    els.afterImg.style.background = '';
    renderPreviewComposite();
  } else {
    if (previewCompositeUrl) { URL.revokeObjectURL(previewCompositeUrl); previewCompositeUrl = null; }
    previewGen++;
    if (resultUrl) els.afterImg.src = resultUrl;
    if (value === 'transparent') els.afterImg.style.background = '';
    else if (value.startsWith('gradient:')) {
      const colors = GRADIENTS[value.slice(9)];
      els.afterImg.style.background = `linear-gradient(135deg, ${colors.join(',')})`;
    } else els.afterImg.style.background = value;
  }
  updateSizeLine();
}
els.bgOptions.addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch[data-bg]');
  if (sw) selectBg(sw.dataset.bg);
});
els.customColor.addEventListener('input', () => selectBg(els.customColor.value));
els.blurRange.addEventListener('input', () => {
  blurIntensity = Number(els.blurRange.value);
  els.blurVal.textContent = blurIntensity;
  if (chosenBg === 'blur') renderPreviewComposite();
});
const MAX_BG_MB = 15;
function clearCustomBg() {
  if (bgImage && bgImage.tagName === 'CANVAS') zeroCanvas(bgImage);
  bgImage = null;
  if (bgImageUrl) { URL.revokeObjectURL(bgImageUrl); bgImageUrl = null; }
  els.bgImageWrap.style.backgroundImage = '';
  els.bgImageWrap.classList.remove('has-image', 'selected');
  if (chosenBg === 'custom-image') chosenBg = 'transparent';
}
els.bgImageInput.addEventListener('change', async () => {
  const file = els.bgImageInput.files[0];
  els.bgImageInput.value = '';
  if (!file) return;
  if (file.size > MAX_BG_MB * 1024 * 1024) {
    showError(`That background image is too large (${fmtBytes(file.size)}). Maximum is ${MAX_BG_MB} MB.`, false);
    return;
  }
  const isHeic = await sniffHeic(file);
  if (!isHeic && file.type && !file.type.startsWith('image/')) {
    showError('That file is not an image. Choose a JPG, PNG, WebP or HEIC background.', false);
    return;
  }
  let decoded = null;
  try {
    const sourceBlob = isHeic ? await convertHeic(file) : file;
    decoded = await decodeSource(sourceBlob, 0);
    if (decoded.w * decoded.h > MAX_PIXELS) throw tooLargeError(decoded.w, decoded.h);
    const canvas = cappedCanvas(decoded.source, decoded.w, decoded.h);
    const thumbBlob = await canvasBlob(canvas, 'image/jpeg', 0.85);
    clearCustomBg();
    bgImage = canvas;
    bgImageUrl = thumbBlob ? URL.createObjectURL(thumbBlob) : null;
    if (bgImageUrl) els.bgImageWrap.style.backgroundImage = `url("${bgImageUrl}")`;
    els.bgImageWrap.classList.add('has-image');
    selectBg('custom-image');
  } catch (err) {
    console.error('Custom background failed:', err);
    showError(isHeic
      ? 'This HEIC background could not be converted in your browser. Save/export it as JPG, then choose that JPG here.'
      : 'That background image could not be opened. Try a JPG or PNG.', false);
  } finally {
    if (decoded) decoded.close();
  }
});
els.shadowToggle.addEventListener('change', () => {
  shadowOn = els.shadowToggle.checked;
  selectBg(chosenBg);
});
function setResizePreset(value) {
  resizePreset = RESIZE_PRESETS[value] !== undefined ? value : 'original';
  els.resizeOptions.querySelectorAll('[data-preset]').forEach((b) => {
    const on = b.dataset.preset === resizePreset;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
  });
  updateResizeNote();
  updateSizeLine();
  if (resultImg) selectBg(chosenBg); // preview composite gains/loses preset framing
}
function updateResizeNote() {
  const preset = RESIZE_PRESETS[resizePreset];
  els.resizeNote.textContent = preset
    ? `Download size: ${preset.w} × ${preset.h} — subject auto-trimmed, centered with padding.`
    : 'Download size: original, no trimming.';
}
els.resizeOptions.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-preset]');
  if (btn) setResizePreset(btn.dataset.preset);
});

// Subject trimmed to its alpha bbox (cached per result). Bbox from a
// <=1024 mask: alpha>32 and components under 0.1% of the frame ignored,
// so faint noise/specks cannot expand the trim and shrink the subject.
function getTrimmed() {
  if (trimmedCache) return trimmedCache.canvas;
  const W = resultImg.naturalWidth, H = resultImg.naturalHeight;
  const mScale = Math.min(1, 1024 / Math.max(W, H));
  const mw = Math.max(1, Math.round(W * mScale));
  const mh = Math.max(1, Math.round(H * mScale));
  const mask = document.createElement('canvas'); mask.width = mw; mask.height = mh;
  const mctx = mask.getContext('2d', { willReadFrequently: true });
  mctx.drawImage(resultImg, 0, 0, mw, mh);
  const data = mctx.getImageData(0, 0, mw, mh).data;
  const a = new Uint8Array(mw * mh);
  for (let i = 0; i < mw * mh; i++) a[i] = data[i * 4 + 3];
  zeroCanvas(mask);
  const { comps } = labelComponents(a, mw, mh, 32);
  const minComp = mw * mh * 0.001;
  let minX = mw, minY = mh, maxX = -1, maxY = -1;
  for (const c of comps) {
    if (c.size < minComp) continue;
    if (c.minX < minX) minX = c.minX; if (c.maxX > maxX) maxX = c.maxX;
    if (c.minY < minY) minY = c.minY; if (c.maxY > maxY) maxY = c.maxY;
  }
  if (maxX < 0) { // nothing solid: whole frame, untrimmed
    const full = document.createElement('canvas'); full.width = W; full.height = H;
    full.getContext('2d').drawImage(resultImg, 0, 0);
    trimmedCache = { canvas: full };
    return full;
  }
  const margin = Math.ceil(1 / mScale) + 1;
  const x0 = Math.max(0, Math.floor(minX / mScale) - margin);
  const y0 = Math.max(0, Math.floor(minY / mScale) - margin);
  const x1 = Math.min(W - 1, Math.ceil((maxX + 1) / mScale) + margin);
  const y1 = Math.min(H - 1, Math.ceil((maxY + 1) / mScale) + margin);
  const trimmed = document.createElement('canvas');
  trimmed.width = x1 - x0 + 1;
  trimmed.height = y1 - y0 + 1;
  trimmed.getContext('2d').drawImage(resultImg, x0, y0, trimmed.width, trimmed.height, 0, 0, trimmed.width, trimmed.height);
  trimmedCache = { canvas: trimmed };
  return trimmed;
}

function drawCover(ctx, img, W, H) {
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const scale = Math.max(W / iw, H / ih);
  const dw = iw * scale, dh = ih * scale;
  ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
}
function fillBackground(ctx, W, H, opaqueFallback) {
  if (chosenBg === 'transparent') {
    if (opaqueFallback) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H); }
    return;
  }
  if (chosenBg === 'blur' && originalImg) {
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H); // transparent originals
    // Downscale-upscale blur (works everywhere, unlike ctx.filter).
    // With a preset the subject is trimmed/centered, so the blurred
    // original's subject ghost no longer aligns under it: blur much
    // stronger + overscan-scale more so no ghost outline survives.
    const presetBlur = !!RESIZE_PRESETS[resizePreset];
    const divisor = Math.max(2, blurIntensity * (presetBlur ? 2.4 : 1));
    const small = document.createElement('canvas');
    small.width = Math.max(2, Math.round(W / divisor));
    small.height = Math.max(2, Math.round(H / divisor));
    drawCover(small.getContext('2d'), originalImg, small.width, small.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Slight overscan hides soft edges.
    const over = Math.max(4, Math.round(Math.min(W, H) * (presetBlur ? 0.07 : 0.02)));
    ctx.drawImage(small, -over, -over, W + over * 2, H + over * 2);
    zeroCanvas(small);
    return;
  }
  if (chosenBg === 'custom-image' && bgImage) {
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    drawCover(ctx, bgImage, W, H);
    return;
  }
  if (chosenBg.startsWith('gradient:')) {
    const colors = GRADIENTS[chosenBg.slice(9)];
    const grad = ctx.createLinearGradient(0, 0, W, H);
    colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c));
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = chosenBg.startsWith('#') ? chosenBg : '#ffffff';
  }
  ctx.fillRect(0, 0, W, H);
}
function drawSubject(ctx, img, dx, dy, dw, dh, canvasW, canvasH) {
  if (shadowOn) {
    // Silhouette offscreen pass ONLY: drawing the subject itself with a
    // shadow then again plain double-composited semi-transparent edges
    // (dark fringe). Here a black silhouette is drawn off-canvas with a
    // compensating shadow offset, so only its shadow lands in frame;
    // the subject is then drawn exactly once.
    const profile = resizePreset === 'profile';
    const blur = Math.max(4, Math.min(canvasW, canvasH) * (profile ? 0.014 : 0.03));
    const offsetY = Math.max(1, canvasH * (profile ? 0.006 : 0.015));
    const sil = document.createElement('canvas');
    sil.width = Math.max(1, Math.ceil(dw));
    sil.height = Math.max(1, Math.ceil(dh));
    const sctx = sil.getContext('2d');
    sctx.drawImage(img, 0, 0, sil.width, sil.height);
    sctx.globalCompositeOperation = 'source-in';
    sctx.fillStyle = '#000000';
    sctx.fillRect(0, 0, sil.width, sil.height);
    const shift = Math.ceil(canvasW + dw + blur * 2);
    ctx.save();
    ctx.shadowColor = profile ? 'rgba(0,0,0,0.28)' : 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = blur;
    ctx.shadowOffsetX = shift;
    ctx.shadowOffsetY = offsetY;
    ctx.drawImage(sil, dx - shift, dy, dw, dh);
    ctx.restore();
    zeroCanvas(sil);
  }
  ctx.drawImage(img, dx, dy, dw, dh);
}

// Build the download/preview canvas. presetDims=null -> original frame.
function buildCompositeCanvas(opaqueFallback, maxSide) {
  const preset = RESIZE_PRESETS[resizePreset];
  let W, H;
  if (preset) { W = preset.w; H = preset.h; }
  else { W = resultImg.naturalWidth; H = resultImg.naturalHeight; }
  if (maxSide && Math.max(W, H) > maxSide) {
    // Preview: same framing (trim/center/padding), scaled down.
    const s = maxSide / Math.max(W, H);
    W = Math.max(1, Math.round(W * s)); H = Math.max(1, Math.round(H * s));
  }
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  fillBackground(ctx, W, H, opaqueFallback);
  if (preset) {
    const subject = getTrimmed();
    const padX = W * preset.pad, padY = H * preset.pad;
    const availW = W - padX * 2, availH = H - padY * 2;
    const scale = Math.min(availW / subject.width, availH / subject.height);
    const dw = subject.width * scale, dh = subject.height * scale;
    drawSubject(ctx, subject, (W - dw) / 2, (H - dh) / 2, dw, dh, W, H);
  } else {
    drawSubject(ctx, resultImg, 0, 0, W, H, W, H);
  }
  return canvas;
}

let previewTimer = null;
function renderPreviewComposite() {
  if (!resultImg) return;
  const gen = ++previewGen;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    try {
      const canvas = buildCompositeCanvas(false, 1024);
      const blob = await canvasBlob(canvas, 'image/png');
      zeroCanvas(canvas);
      if (!blob || gen !== previewGen) return;
      const url = URL.createObjectURL(blob);
      if (previewCompositeUrl) URL.revokeObjectURL(previewCompositeUrl);
      previewCompositeUrl = url;
      els.afterImg.src = url;
      els.afterImg.classList.toggle('checker', chosenBg === 'transparent');
    } catch (e) { console.warn('preview composite failed:', e); }
  }, 60);
}

async function compositeBlob(format) {
  if (!resultImg) return resultBlob; // result decode failed: raw download still works
  const preset = RESIZE_PRESETS[resizePreset];
  if (format === 'image/png' && chosenBg === 'transparent' && !shadowOn && !preset) {
    return resultBlob;
  }
  const canvas = buildCompositeCanvas(format === 'image/jpeg', 0);
  const blob = await new Promise((r) => canvas.toBlob(r, format, 0.92));
  zeroCanvas(canvas);
  if (!blob) throw new Error('Could not create the download file.');
  return blob;
}

async function download(format, ext) {
  if (downloading || !resultBlob) return;
  downloading = true;
  els.dlPng.disabled = true;
  els.dlJpg.disabled = true;
  els.dlPng.setAttribute('aria-busy', 'true');
  try {
    const blob = await compositeBlob(format);
    if (!blob) throw new Error('Could not create the download file.');
    const preset = RESIZE_PRESETS[resizePreset];
    const suffix = preset ? `-${preset.w}x${preset.h}` : '';
    const realExt = blob.type === 'image/webp' ? 'webp' : ext;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${sanitizeName(baseName)}-no-background${suffix}.${realExt}`;
    document.body.appendChild(a);
    a.click();
    trackEvent(realExt === 'jpg' ? 'download_jpg' : 'download_png', {
      format: realExt, background: String(chosenBg).slice(0, 30),
      preset: String(resizePreset).slice(0, 30), shadow: !!shadowOn
    });
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (err) {
    console.error(err);
    trackEvent('download_error', { format: ext });
    showError('Download failed. Please try again.', false);
  } finally {
    downloading = false;
    els.dlPng.disabled = false;
    els.dlJpg.disabled = false;
    els.dlPng.removeAttribute('aria-busy');
  }
}
els.dlPng.addEventListener('click', () => download('image/png', 'png'));
els.dlJpg.addEventListener('click', () => download('image/jpeg', 'jpg'));
els.againBtn.addEventListener('click', () => {
  trackEvent('again_click');
  fileGen++;
  clearError();
  clearCustomBg();
  releaseResult();
  clearPending();
  show('upload');
});

// ---------- hero demo before/after slider ----------
(function demoSlider() {
  const box = $('demoCompare');
  if (!box) return;
  const wrap = $('demoBeforeWrap'), handle = $('demoHandle'), img = $('demoBeforeImg');
  const sync = () => { img.style.width = box.clientWidth + 'px'; };
  let pct = 50;
  const set = (p) => {
    pct = Math.min(100, Math.max(0, p));
    wrap.style.width = pct + '%';
    handle.style.left = pct + '%';
    box.setAttribute('aria-valuenow', String(Math.round(pct)));
    box.setAttribute('aria-valuetext', `${Math.round(pct)}% before`);
  };
  sync(); set(50);
  window.addEventListener('resize', sync);
  box.addEventListener('keydown', (e) => sliderKeys(e, () => pct, set));
  let down = false, touched = false;
  const fromEvent = (e) => {
    const r = box.getBoundingClientRect();
    set(((e.clientX - r.left) / r.width) * 100);
  };
  box.addEventListener('pointerdown', (e) => {
    down = true; touched = true;
    box.setPointerCapture(e.pointerId); fromEvent(e);
  });
  box.addEventListener('pointermove', (e) => { if (down) fromEvent(e); });
  ['pointerup', 'pointercancel'].forEach((ev) =>
    box.addEventListener(ev, () => { down = false; }));
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const t0 = performance.now();
    const tick = (t) => {
      if (touched) return;
      const p = (t - t0) / 2600;
      if (p >= 1) { set(50); return; }
      set(50 + Math.sin(p * Math.PI * 2) * 26 * (1 - p));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
})();

updateResizeNote();
warmServer(true); // wake server on page load, before first upload
