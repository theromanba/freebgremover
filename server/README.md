# FreeBgRemover API (server-side)

Model runs on server — user downloads nothing.

- `POST /remove` — raw image body (`Content-Type: image/*`), returns PNG with transparency. Max 15 MB.
- `GET /health` — `{ ok: true, model: 'u2netp' }`
- Model: u2netp (4.4 MB, 320x320). Output capped at 2048px longest side.
- Requests are serialized (queue) to stay within Render free 512 MB RAM.
- Deploy: Render web service, free plan, `npm install` + `npm start` (see render.yaml).
  Note: free tier sleeps after ~15 min idle; first request then takes ~30-60s to wake.

## Frontend integration plan (app.js, not yet applied)

1. On "Remove Background" tap, first try server:
   ```js
   const API = 'https://freebgremover-api.onrender.com'; // set after deploy
   async function removeViaServer(blob) {
     const ctrl = new AbortController();
     const timer = setTimeout(() => ctrl.abort(), 90000); // wake-up can be slow
     try {
       const r = await fetch(API + '/remove', {
         method: 'POST', body: blob,
         headers: { 'Content-Type': blob.type || 'image/jpeg' },
         signal: ctrl.signal,
       });
       if (!r.ok) throw new Error('server ' + r.status);
       return await r.blob(); // PNG with alpha
     } finally { clearTimeout(timer); }
   }
   ```
2. Show staged progress while waiting ("Uploading… / Removing background…");
   if it takes >10s show "Server is waking up, first photo takes a little longer…".
3. On any server failure (network, timeout, non-200), fall back to the existing
   client-side ISNet flow unchanged — user still gets a result.
4. "Best" quality can keep using client ISNet; "Fast" uses server u2netp.
   Or server for both, client only as fallback. Decide with Roman.
5. Warm-up: on page load / image select, `fetch(API + '/health')` (fire-and-forget)
   so the free instance wakes before the user taps Remove.
