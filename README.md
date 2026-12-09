# FreeBgRemover — Free AI Background Remover (100% client-side)

Static site, zero build step, zero server cost. The AI model
(`@imgly/background-removal` 1.7.0, ONNX Runtime Web) runs entirely in the
visitor's browser; images never leave their device.

## Files
- `index.html` — tool page (SEO meta, OG, JSON-LD, FAQ, hidden ad slot)
- `styles.css` — dark premium UI (matches Enhanzo)
- `app.js` — all logic (ES module, dynamic CDN import on first use)
- `about.html` / `contact.html` / `privacy.html` / `terms.html`
- `sample.jpg` — sample image for the "try a sample" button
- `sitemap.xml`, `robots.txt`

## How processing works
1. User drops/pastes/chooses an image. Images over 4096px on the longest
   side are downscaled in-browser first (with an on-screen note).
2. First use only: the library loads from jsDelivr and the model downloads
   from IMG.LY's CDN (`staticimgly.com`) — ~50 MB total for Fast (`small`,
   isnet_quint8) or ~95 MB total for Best (`medium`). Progress is shown; the
   browser caches everything, so later images take seconds.
3. Result is a transparent PNG. User can preview on checkerboard, drag a
   before/after slider, pick transparent/white/black/custom/gradient
   background, and download PNG or JPG (composited on canvas).

## Rename the brand
Change `BRAND` at the top of `app.js`, plus `<title>`/meta in `index.html`
(and the static pages). Placeholder name: **FreeBgRemover**.

## Deploy (any static host — free)
- **Render**: New → Static Site → connect repo / upload folder.
  Build command: *(empty)*. Publish directory: `.`
- **Cloudflare Pages / Netlify / GitHub Pages**: drag-and-drop this folder.

No server, no env vars, no API keys. Bandwidth cost is tiny (HTML/CSS/JS +
sample); the heavy model is served by IMG.LY's CDN, not by us.

## Before public launch
- [ ] Replace `freebgremover.example.com` in canonical/OG/sitemap/robots with the real domain
- [ ] Replace `support@example.com` in `contact.html`
- [ ] Add Adsterra code into the hidden `.ad-slot` in `index.html` (remove `hidden`)
- [ ] Confirm final brand name

## Notes / limits
- Needs a modern browser with WebAssembly (all current Chrome/Edge/Firefox/Safari).
- First image needs internet for the model download; after caching it works offline.
- Very large images are capped at 4096px longest side to protect mobile memory.
- If a CSP is added later, allow `connect-src https://cdn.jsdelivr.net https://staticimgly.com`
  and `script-src` for jsDelivr + `wasm-unsafe-eval`.
