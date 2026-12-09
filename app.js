// ============================================================
// BRAND CONFIG — rename the whole site by changing this one line
// (also update <title> + meta tags in index.html).
const BRAND = 'FreeBgRemover';
// ============================================================

const LIB_URL = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const PUBLIC_PATH = 'https://staticimgly.com/@imgly/background-removal-data/1.7.0/dist/';
const MAX_SIDE = 2560;          // cap longest side: fast + safe memory on phones
const MAX_FILE_MB = 30;

const $ = (id) => document.getElementById(id);
const els = {
  upload: $('uploadStep'), progress: $('progressStep'), result: $('resultStep'),
  dropzone: $('dropzone'), fileInput: $('fileInput'), browseBtn: $('browseBtn'),
  sampleBtn: $('sampleBtn'), progressLabel: $('progressLabel'),
  progressBar: $('progressBar'), progressPct: $('progressPct'), progressNote: $('progressNote'),
  stageList: $('stageList'), elapsed: $('elapsed'),
  aiStatus: $('aiStatus'),
  sizeLine: $('sizeLine'), compare: $('compare'), beforeWrap: $('beforeWrap'),
  beforeImg: $('beforeImg'), afterImg: $('afterImg'), handle: $('compareHandle'),
  bgOptions: $('bgOptions'), customColor: $('customColor'),
  dlPng: $('downloadPngBtn'), dlJpg: $('downloadJpgBtn'), againBtn: $('againBtn'),
  error: $('errorBox'), errorText: $('errorText'), retryBtn: $('retryBtn'),
};

document.querySelectorAll('[data-brand]').forEach((el) => { el.textContent = BRAND; });
document.title = document.title.replaceAll('FreeBgRemover', BRAND);

let lib = null;                 // { removeBackground, preload }
let libPromise = null;
let originalUrl = null;
let resultBlob = null;
let resultUrl = null;
let resultImg = null;
let baseName = 'image';
let chosenBg = 'transparent';
let busy = false;
let lastFile = null;            // kept so Retry can re-run without re-picking
// IMPORTANT (root-cause fix): @imgly/background-removal memoizes its
// model/session init by JSON.stringify(config) — including REJECTED
// promises. One interrupted model download therefore poisoned every
// later attempt with the same config until page reload. We keep the
// config identical while things work (session reuse = fast), and bump
// configVersion after any failure so the next attempt gets a fresh
// init (and, on retry, a cache-bypassing model download).
let configVersion = 0;
let aiReady = false;
let goodFresh = false; // reuse the config that last succeeded (session reuse)

const GRADIENTS = {
  violet: ['#7c3aed', '#2563eb'],
  sunset: ['#f59e0b', '#ef4444', '#ec4899'],
  ocean: ['#06b6d4', '#2563eb'],
};

function show(step) {
  els.upload.hidden = step !== 'upload';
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
function releaseResult() {
  if (originalUrl) { URL.revokeObjectURL(originalUrl); originalUrl = null; }
  if (resultUrl) { URL.revokeObjectURL(resultUrl); resultUrl = null; }
  resultBlob = null;
  resultImg = null;
  els.beforeImg.removeAttribute('src');
  els.afterImg.removeAttribute('src');
}

// ---------- staged progress UX ----------
const STAGES = [
  { id: 'read', label: 'Reading image' },
  { id: 'download', label: 'Downloading AI model' },
  { id: 'detect', label: 'Detecting subject' },
  { id: 'remove', label: 'Removing background' },
  { id: 'refine', label: 'Refining edges' },
  { id: 'prepare', label: 'Preparing download' },
];
let stageIdx = 0;
let shownPct = 0;
let pctCap = 0;
let pctTimer = null;
let elapsedTimer = null;
let runStartedAt = 0;

function renderStages() {
  els.stageList.innerHTML = STAGES.map((s, i) => {
    const cls = i < stageIdx ? 'done' : i === stageIdx ? 'active' : '';
    const mark = i < stageIdx
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>'
      : '<span class="stage-dot"></span>';
    return `<li class="stage ${cls}"><span class="stage-mark">${mark}</span>${s.label}</li>`;
  }).join('');
}
function setStage(id, cap) {
  const i = STAGES.findIndex((s) => s.id === id);
  if (i > stageIdx) stageIdx = i;
  if (cap !== undefined) pctCap = Math.max(pctCap, cap);
  els.progressLabel.textContent = STAGES[stageIdx].label + '…';
  renderStages();
}
function startProgress() {
  stageIdx = 0; shownPct = 0; pctCap = 6;
  runStartedAt = performance.now();
  els.progressBar.classList.remove('indeterminate');
  els.progressBar.style.width = '0%';
  els.progressNote.hidden = aiReady;
  els.progressPct.textContent = '';
  renderStages();
  els.progressLabel.textContent = STAGES[0].label + '…';
  clearInterval(pctTimer); clearInterval(elapsedTimer);
  // Smooth creep toward the current stage cap so it never looks stuck.
  pctTimer = setInterval(() => {
    if (shownPct < pctCap) {
      shownPct = Math.min(pctCap, shownPct + Math.max(0.35, (pctCap - shownPct) * 0.06));
      els.progressBar.style.width = shownPct.toFixed(1) + '%';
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
  stageIdx = STAGES.length;
  pctCap = 100; shownPct = 100;
  els.progressBar.style.width = '100%';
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
function onModelProgress(key, current, total) {
  if (key.startsWith('fetch:')) {
    downloadState.set(key, { current, total });
    let done = 0, all = 0;
    for (const v of downloadState.values()) { done += v.current; all += v.total; }
    if (all > 0 && done < all) {
      const pct = Math.round((done / all) * 100);
      setStage('download', 8 + pct * 0.5); // download occupies 8–58%
      els.progressPct.textContent =
        `Downloading AI model (first time only) — ${pct}% · ${fmtBytes(done)} of ${fmtBytes(all)}`;
    } else {
      els.progressPct.textContent = '';
    }
    return;
  }
  els.progressPct.textContent = '';
  if (key === 'compute:decode') setStage('detect', 64);
  else if (key === 'compute:inference') setStage('remove', 82);
  else if (key === 'compute:mask') setStage('refine', 92);
  else if (key === 'compute:encode') setStage('prepare', current >= total ? 99 : 96);
}

// ---------- library loading + idle preload ----------
function buildConfig(quality, freshDownload) {
  // Identical shape for preload + runs (same memo key = shared session).
  // After a failure configVersion changes the publicPath query, which
  // busts the library's memoized (possibly rejected) init promise
  // without changing where files actually load from.
  return {
    model: quality, // 'small' (Fast) | 'medium' (Best)
    device: 'cpu',
    publicPath: configVersion ? `${PUBLIC_PATH}?r=${configVersion}` : PUBLIC_PATH,
    fetchArgs: (freshDownload === undefined ? goodFresh : freshDownload) ? { cache: 'reload' } : {},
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
function setAiStatus(text, ready) {
  if (!els.aiStatus) return;
  els.aiStatus.textContent = text;
  els.aiStatus.classList.toggle('ready', !!ready);
  els.aiStatus.hidden = false;
  if (ready) setTimeout(() => { els.aiStatus.hidden = true; }, 3500);
}
async function preloadAi() {
  const conn = navigator.connection;
  if (conn && (conn.saveData || /2g/.test(conn.effectiveType || ''))) return;
  try {
    setAiStatus('Preparing AI…');
    const { preload } = await loadLibrary();
    if (typeof preload === 'function') {
      downloadState.clear();
      await preload(buildConfig('small'));
    }
    aiReady = true;
    setAiStatus('AI ready — images take seconds', true);
  } catch (err) {
    // A failed preload must not poison the first real upload.
    console.warn('AI preload failed; will retry on upload.', err);
    configVersion++;
    if (els.aiStatus) els.aiStatus.hidden = true;
  }
}
if ('requestIdleCallback' in window) requestIdleCallback(() => preloadAi(), { timeout: 4000 });
else setTimeout(preloadAi, 1500);

// ---------- input handling ----------
els.browseBtn.addEventListener('click', (e) => { e.stopPropagation(); els.fileInput.click(); });
els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (e) => {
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
els.dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) handleFile(file);
});
document.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) { const f = item.getAsFile(); if (f) handleFile(f); }
});
els.sampleBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('sample.jpg');
    if (!res.ok) throw new Error('sample missing');
    handleFile(new File([await res.blob()], 'sample.jpg', { type: 'image/jpeg' }));
  } catch { showError('Sample image could not be loaded. Please choose your own image.', false); }
});
els.retryBtn.addEventListener('click', () => { if (lastFile && !busy) handleFile(lastFile); });

async function handleFile(file) {
  if (busy) return;
  clearError();
  if (!file.type.startsWith('image/')) {
    showError('That file is not an image. Please choose a JPG, PNG or WebP image.', false);
    return;
  }
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    showError(`Image is too large (${fmtBytes(file.size)}). Maximum is ${MAX_FILE_MB} MB.`, false);
    return;
  }
  lastFile = file;
  baseName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  busy = true;
  releaseResult();
  show('progress');
  startProgress();
  const quality = document.querySelector('input[name="quality"]:checked').value;
  try {
    const prepared = await prepareImage(file, MAX_SIDE);
    originalUrl = URL.createObjectURL(prepared.blob);
    setStage(aiReady ? 'detect' : 'download', aiReady ? 62 : 10);

    const { removeBackground } = await loadLibrary();
    let blob;
    try {
      downloadState.clear();
      blob = await removeBackground(prepared.blob, buildConfig(quality));
    } catch (firstErr) {
      // One automatic recovery attempt: fresh init (new memo key),
      // model re-downloaded bypassing a possibly corrupt HTTP cache,
      // and a smaller image if memory was the problem.
      console.warn('First attempt failed, retrying fresh:', firstErr);
      configVersion++;
      els.progressPct.textContent = 'Retrying with a fresh AI download…';
      setStage('download', Math.max(pctCap, 20));
      const smaller = await prepareImage(file, 2048);
      downloadState.clear();
      blob = await removeBackground(smaller.blob, buildConfig(quality, true));
      goodFresh = true;
      prepared.blob = smaller.blob;
      prepared.downscaled = smaller.downscaled;
      prepared.origW = smaller.origW; prepared.origH = smaller.origH;
      if (originalUrl) URL.revokeObjectURL(originalUrl);
      originalUrl = URL.createObjectURL(prepared.blob);
    }
    aiReady = true;
    resultBlob = blob;
    resultUrl = URL.createObjectURL(resultBlob);
    resultImg = await loadImage(resultUrl);
    finishProgress();

    els.beforeImg.src = originalUrl;
    els.afterImg.src = resultUrl;
    els.afterImg.classList.add('checker');
    els.afterImg.style.background = '';
    setCompare(50);
    selectBg('transparent');
    els.sizeLine.innerHTML =
      `<b>${resultImg.naturalWidth} × ${resultImg.naturalHeight}</b> · transparent PNG · ${fmtBytes(resultBlob.size)}` +
      (prepared.downscaled ? `<br><small>Scaled down from ${prepared.origW} × ${prepared.origH} to keep your browser fast.</small>` : '');
    show('result');
    requestAnimationFrame(syncBeforeWidth);
  } catch (err) {
    console.error('Background removal failed:', err);
    configVersion++; goodFresh = false; // next manual retry also gets a fresh init
    stopProgressTimers();
    show('upload');
    showError(friendlyError(err));
  } finally {
    busy = false;
  }
}

function friendlyError(err) {
  const m = String((err && err.message) || err || '');
  if (/Failed to fetch .* with size|Resource .* not found|Resource metadata/i.test(m)) {
    return 'The AI model download was interrupted, so the saved copy is incomplete. Tap Retry — it will download a fresh copy.';
  }
  if (/Failed to create session/i.test(m)) {
    return 'The AI engine could not start on this device. Tap Retry, or try the Fast quality option.';
  }
  if (/memory|allocation|out of memory/i.test(m)) {
    return 'Your browser ran out of memory for this image. Tap Retry (a smaller copy will be used) or choose a smaller image.';
  }
  if (/^TypeError: Failed to fetch|NetworkError|network request failed/i.test(m)) {
    return 'Network error while downloading the AI model. Check your connection, then tap Retry.';
  }
  if (/Could not read that image/i.test(m)) return m;
  return `Something went wrong (${m.slice(0, 120) || 'unknown error'}). Tap Retry — if it keeps happening, try another image.`;
}

// Decode + downscale so huge phone photos stay fast and don't OOM the tab.
async function prepareImage(file, maxSide) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const { naturalWidth: w, naturalHeight: h } = img;
    if (Math.max(w, h) <= maxSide) return { blob: file, downscaled: false, origW: w, origH: h };
    const scale = maxSide / Math.max(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    canvas.width = 0; canvas.height = 0; // release backing store
    if (!blob) throw new Error('Could not read that image. It may be corrupted or an unsupported format.');
    return { blob, downscaled: true, origW: w, origH: h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not read that image. It may be corrupted or an unsupported format.'));
    img.src = src;
  });
}

// ---------- before/after slider ----------
function syncBeforeWidth() {
  els.beforeImg.style.width = els.compare.clientWidth + 'px';
}
window.addEventListener('resize', syncBeforeWidth);
function setCompare(pct) {
  pct = Math.min(100, Math.max(0, pct));
  els.beforeWrap.style.width = pct + '%';
  els.handle.style.left = pct + '%';
}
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

// ---------- background choice + compositing ----------
function selectBg(value) {
  chosenBg = value;
  els.bgOptions.querySelectorAll('.swatch[data-bg]').forEach((s) =>
    s.classList.toggle('selected', s.dataset.bg === value));
  els.afterImg.classList.toggle('checker', value === 'transparent');
  if (value === 'transparent') els.afterImg.style.background = '';
  else if (value.startsWith('gradient:')) {
    const colors = GRADIENTS[value.slice(9)];
    els.afterImg.style.background = `linear-gradient(135deg, ${colors.join(',')})`;
  } else els.afterImg.style.background = value;
}
els.bgOptions.addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch[data-bg]');
  if (sw) selectBg(sw.dataset.bg);
});
els.customColor.addEventListener('input', () => selectBg(els.customColor.value));

async function compositeBlob(format) {
  if (format === 'image/png' && chosenBg === 'transparent') return resultBlob;
  const canvas = document.createElement('canvas');
  canvas.width = resultImg.naturalWidth;
  canvas.height = resultImg.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (chosenBg === 'transparent') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else if (chosenBg.startsWith('gradient:')) {
    const colors = GRADIENTS[chosenBg.slice(9)];
    const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    ctx.fillStyle = chosenBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(resultImg, 0, 0);
  const blob = await new Promise((r) => canvas.toBlob(r, format, 0.92));
  canvas.width = 0; canvas.height = 0;
  return blob;
}

async function download(format, ext) {
  try {
    const blob = await compositeBlob(format);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${baseName}-no-background.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (err) {
    console.error(err);
    showError('Download failed. Please try again.', false);
  }
}
els.dlPng.addEventListener('click', () => download('image/png', 'png'));
els.dlJpg.addEventListener('click', () => download('image/jpeg', 'jpg'));
els.againBtn.addEventListener('click', () => {
  clearError();
  releaseResult();
  show('upload');
});

// ---------- hero demo before/after slider ----------
(function demoSlider() {
  const box = $('demoCompare');
  if (!box) return;
  const wrap = $('demoBeforeWrap'), handle = $('demoHandle'), img = $('demoBeforeImg');
  const sync = () => { img.style.width = box.clientWidth + 'px'; };
  const set = (pct) => {
    pct = Math.min(100, Math.max(0, pct));
    wrap.style.width = pct + '%';
    handle.style.left = pct + '%';
  };
  sync(); set(50);
  window.addEventListener('resize', sync);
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
