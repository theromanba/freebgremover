// ============================================================
// BRAND CONFIG — rename the whole site by changing this one line
// (also update <title> + meta tags in index.html).
const BRAND = 'FreeBgRemover';
// ============================================================

const LIB_URL = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const MAX_SIDE = 4096;          // downscale very large images before processing
const MAX_FILE_MB = 30;

const $ = (id) => document.getElementById(id);
const els = {
  upload: $('uploadStep'), progress: $('progressStep'), result: $('resultStep'),
  dropzone: $('dropzone'), fileInput: $('fileInput'), browseBtn: $('browseBtn'),
  sampleBtn: $('sampleBtn'), progressLabel: $('progressLabel'),
  progressBar: $('progressBar'), progressPct: $('progressPct'), progressNote: $('progressNote'),
  sizeLine: $('sizeLine'), compare: $('compare'), beforeWrap: $('beforeWrap'),
  beforeImg: $('beforeImg'), afterImg: $('afterImg'), handle: $('compareHandle'),
  bgOptions: $('bgOptions'), customColor: $('customColor'),
  dlPng: $('downloadPngBtn'), dlJpg: $('downloadJpgBtn'), againBtn: $('againBtn'),
  error: $('errorBox'),
};

document.querySelectorAll('[data-brand]').forEach((el) => { el.textContent = BRAND; });
document.title = document.title.replaceAll('FreeBgRemover', BRAND);

let removeBackgroundFn = null;  // cached library function
let originalUrl = null;         // object URL of (possibly downscaled) input
let resultBlob = null;          // transparent PNG blob from the model
let resultUrl = null;
let resultImg = null;           // decoded result image for compositing
let baseName = 'image';
let chosenBg = 'transparent';   // 'transparent' | '#hex' | 'gradient:name'
let busy = false;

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
function showError(msg) {
  els.error.textContent = msg;
  els.error.hidden = false;
}
function clearError() { els.error.hidden = true; }
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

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
  } catch { showError('Sample image could not be loaded. Please choose your own image.'); }
});

async function handleFile(file) {
  if (busy) return;
  clearError();
  if (!file.type.startsWith('image/')) {
    showError('That file is not an image. Please choose a JPG, PNG or WebP image.');
    return;
  }
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    showError(`Image is too large (${fmtBytes(file.size)}). Maximum is ${MAX_FILE_MB} MB.`);
    return;
  }
  baseName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  busy = true;
  show('progress');
  setProgress(null, 'Preparing image…', '');
  try {
    const prepared = await prepareImage(file);
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    originalUrl = URL.createObjectURL(prepared.blob);

    const removeBackground = await loadLibrary();
    const quality = document.querySelector('input[name="quality"]:checked').value;
    setProgress(null, 'Removing background…', '');
    resultBlob = await removeBackground(prepared.blob, {
      model: quality, // 'small' (~40MB) or 'medium' (~80MB), cached after first download
      output: { format: 'image/png', quality: 1, type: 'foreground' },
      progress: onModelProgress,
    });
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    resultUrl = URL.createObjectURL(resultBlob);
    resultImg = await loadImage(resultUrl);

    els.beforeImg.src = originalUrl;
    els.afterImg.src = resultUrl;
    els.afterImg.classList.add('checker');
    els.afterImg.style.background = '';
    setCompare(50);
    selectBg('transparent');
    els.sizeLine.innerHTML =
      `<b>${resultImg.naturalWidth} × ${resultImg.naturalHeight}</b> · transparent PNG · ${fmtBytes(resultBlob.size)}` +
      (prepared.downscaled ? `<br><small>Scaled down from ${prepared.origW} × ${prepared.origH} (max ${MAX_SIDE}px) to keep your browser fast.</small>` : '');
    show('result');
    requestAnimationFrame(syncBeforeWidth);
  } catch (err) {
    console.error(err);
    show('upload');
    showError(friendlyError(err));
  } finally {
    busy = false;
  }
}

function friendlyError(err) {
  const m = String(err && err.message || err);
  if (/fetch|network|load/i.test(m)) {
    return 'Could not download the AI model. Check your internet connection and try again — the model only downloads once.';
  }
  if (/memory|allocation/i.test(m)) {
    return 'Your browser ran out of memory for this image. Try a smaller image or the Fast quality option.';
  }
  return 'Something went wrong while removing the background. Please try another image.';
}

// Decode + downscale to MAX_SIDE so huge phone photos don't crash the tab.
async function prepareImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const { naturalWidth: w, naturalHeight: h } = img;
    if (Math.max(w, h) <= MAX_SIDE) return { blob: file, downscaled: false, origW: w, origH: h };
    const scale = MAX_SIDE / Math.max(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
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

// ---------- library + model progress ----------
async function loadLibrary() {
  if (removeBackgroundFn) return removeBackgroundFn;
  setProgress(null, 'Loading AI engine…', '');
  const mod = await import(LIB_URL);
  const fn = mod.default || mod.removeBackground || (mod.default && mod.default.removeBackground);
  if (typeof fn !== 'function') throw new Error('Background removal library failed to load');
  removeBackgroundFn = fn;
  return fn;
}

const downloadState = new Map(); // key -> {current,total}
function onModelProgress(key, current, total) {
  downloadState.set(key, { current, total });
  let done = 0, all = 0;
  for (const v of downloadState.values()) { done += v.current; all += v.total; }
  if (all > 0 && done < all) {
    const pct = Math.round((done / all) * 100);
    setProgress(pct, 'Downloading AI model (first time only)…',
      `${pct}% · ${fmtBytes(done)} of ${fmtBytes(all)} — after this, images take seconds`);
  } else {
    setProgress(null, 'Removing background…', 'AI is working on your device…');
  }
}
function setProgress(pct, label, note) {
  els.progressLabel.textContent = label;
  els.progressPct.textContent = note || '';
  els.progressNote.hidden = !/Downloading|Loading/.test(label);
  if (pct === null) {
    els.progressBar.classList.add('indeterminate');
    els.progressBar.style.width = '';
  } else {
    els.progressBar.classList.remove('indeterminate');
    els.progressBar.style.width = pct + '%';
  }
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
  // Live preview behind the cutout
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
  // Transparent PNG with no background chosen = the model output as-is.
  if (format === 'image/png' && chosenBg === 'transparent') return resultBlob;
  const canvas = document.createElement('canvas');
  canvas.width = resultImg.naturalWidth;
  canvas.height = resultImg.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (chosenBg === 'transparent') {
    ctx.fillStyle = '#ffffff'; // JPG has no transparency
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
  return new Promise((r) => canvas.toBlob(r, format, 0.92));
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
    showError('Download failed. Please try again.');
  }
}
els.dlPng.addEventListener('click', () => download('image/png', 'png'));
els.dlJpg.addEventListener('click', () => download('image/jpeg', 'jpg'));
els.againBtn.addEventListener('click', () => { clearError(); show('upload'); });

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
  // Gentle intro sweep so visitors instantly see the effect (stops on touch).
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
