# FreeBgRemover — Free AI Background Remover (100% client-side)

Live: https://freebgremover-bcga.onrender.com
Repo: https://github.com/theromanba/freebgremover

Static site, zero build step, zero server cost. The AI model
(`@imgly/background-removal` 1.7.0, ONNX Runtime Web) is **self-hosted
same-origin** in `model/` and runs entirely in the visitor's browser.
Images never leave their device. No third-party CDN is contacted for the
library, runtime, or model.

## Files to deploy (all of them)
- `index.html` — tool page (SEO meta, OG, JSON-LD, FAQ, hidden ad slot)
- `styles.css` — premium light UI
- `app.js` — all logic (ES module; loads `model/lib.mjs` on first use)
- `about.html` / `contact.html` / `privacy.html` / `terms.html`
- `remove-bg-alternative.html` — SEO landing page (honest competitor comparison)
- `sample.jpg`, `demo-before.jpg`, `demo-after.png` — sample + hero showcase
- `sitemap.xml`, `robots.txt`
- `render.yaml` — Render static-site config + cache/security headers (see below)
- `model/` — **41 files, ~140 MB, MUST ship with the site** (see below)

## Self-hosted model (`model/`, 41 files)
- `lib.mjs` — @imgly/background-removal 1.7.0, patched to import local `ort.mjs`
- `ort.mjs` — onnxruntime-web 1.21.0
- `resources.json` — trimmed manifest (isnet_quint8 Fast + isnet_fp16 Best +
  CPU wasm; no jsep/WebGPU) + 37 content-addressed chunk files,
  every chunk SHA-256 verified against `resources.json`
- `heic2any.min.js` — lazy-loaded only for HEIC photos
- App config `publicPath` points at same-origin `model/`.

## How processing works
1. User drops/pastes/chooses an image (JPG, PNG, WebP, HEIC).
   Images over **2048px** on the longest side are downscaled in-browser
   first (with an on-screen note) to protect mobile memory and encode time.
2. First use only: the browser downloads the model from this site —
   **Fast ≈ 57 MB** (`small`, isnet_quint8) or **Best ≈ 100 MB**
   (`medium`, isnet_fp16), including the WASM runtime. Progress is shown;
   the browser caches everything, so later images take seconds and work
   offline after caching.
3. Result is a transparent PNG. User can preview on checkerboard, drag a
   before/after slider, pick transparent/white/black/custom/gradient
   background, and download PNG or JPG (composited on canvas).

## Deploy (Render static, manual)
- Service already exists (`freebgremover-bcga.onrender.com`); deploys are
  **manual** — push/upload to the GitHub repo, then trigger Manual Deploy
  in the Render dashboard. Build command: *(empty)*. Publish directory: `.`
- The repo carries ~140 MB of model chunks (37 files, each ≤ 4 MB);
  GitHub web upload can take them in batches.
- `render.yaml` declares the static service and header rules, but a
  manually created service may ignore it and dashboard rules can override
  it. **After every deploy, verify headers live** and fix in the dashboard
  if they differ:
  ```
  curl -I https://freebgremover-bcga.onrender.com/
  curl -I https://freebgremover-bcga.onrender.com/app.js
  curl -I https://freebgremover-bcga.onrender.com/model/resources.json
  curl -I https://freebgremover-bcga.onrender.com/model/<a-chunk-file>
  ```
  Expected: HTML/`app.js`/`styles.css`/`resources.json`/`lib.mjs`/`ort.mjs`/
  `heic2any.min.js` = `Cache-Control: no-cache`; model chunks =
  `public, max-age=604800, stale-while-revalidate=86400`; plus `nosniff`,
  referrer/permissions policy, and CSP in report-only mode (heic2any needs
  eval; future ads will need extra CSP sources before enforcing).
- Any other static host (Cloudflare Pages / Netlify / GitHub Pages) also
  works — upload the whole folder including `model/` — but recreate the
  cache headers there; without them, returning visitors may keep stale
  `app.js`/`resources.json`.

## License note (AGPL)
`@imgly/background-removal` is AGPL-3.0. This project's source is public on
GitHub (theromanba/freebgremover), which is how the AGPL source-availability
obligation is met. Keep the repo public while the site is live; if the code
is ever moved or the site is rebranded, keep an equivalent public source
link. Support is via GitHub Issues (see `contact.html`) — there is no
support email.

## Before / after launch checklist
- [ ] Verify cache + security headers live with `curl -I` (above)
- [ ] Add ad code into the hidden `.ad-slot` in `index.html` (remove
      `hidden`), then update `privacy.html` (currently: no cookies, no ads)
      and widen the CSP before enforcing it
- [ ] Confirm final brand name; if a custom domain is added, update
      canonical/OG URLs, `sitemap.xml`, and `robots.txt`

## Notes / limits
- Needs a modern browser with WebAssembly (all current Chrome/Edge/Firefox/Safari).
- First image needs internet for the model download; after caching it works offline.
- Output is capped at 2048px longest side (model runs at 1024px internally).
- Bandwidth: first visit per user pulls ~57 MB (Fast) from the host —
  watch Render bandwidth if traffic grows; Best (~100 MB) is on demand only.

## Testing
See `TEST-LOG.md` for the autonomous test log (model quality cases,
competitor research, static audit findings and fixes).
