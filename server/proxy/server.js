// FreeBgRemover API proxy — Render (free, 0.15 CPU is plenty for a proxy).
// Why: some user networks/ISPs cannot reach *.vercel.app at all, while
// *.onrender.com loads fine. The real inference stays on Vercel
// (1 vCPU); this service only streams bytes through.
//   POST /remove  -> https://freebgremover-one.vercel.app/api/remove
//   GET  /health  -> https://freebgremover-one.vercel.app/api/health
// Zero dependencies: Node built-ins only, fast deploy, tiny memory.
const http = require('http');
const https = require('https');

const PORT = process.env.PORT || 10000;
const UPSTREAM = 'https://freebgremover-one.vercel.app';
const ROUTES = { '/remove': '/api/remove', '/health': '/api/health' };
const MAX_BODY = 5 * 1024 * 1024; // Vercel payload cap is 4.5MB anyway
const UPSTREAM_TIMEOUT_MS = 60000;

function sendJson(res, status, obj) {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function proxy(req, res, upstreamPath) {
  const headers = {};
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];

  const upstreamReq = https.request(UPSTREAM + upstreamPath, {
    method: req.method,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  }, (upstreamRes) => {
    const outHeaders = {};
    for (const h of ['content-type', 'content-length', 'x-process-ms', 'cache-control']) {
      if (upstreamRes.headers[h]) outHeaders[h] = upstreamRes.headers[h];
    }
    res.writeHead(upstreamRes.statusCode || 502, outHeaders);
    upstreamRes.pipe(res);
    upstreamRes.on('error', () => res.destroy());
  });

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('upstream timeout'));
  });
  upstreamReq.on('error', (err) => {
    console.error('proxy upstream error:', err.message);
    sendJson(res, 502, { error: 'Could not reach the processing server. Please try again.' });
  });

  let size = 0;
  let tooBig = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY && !tooBig) {
      tooBig = true;
      upstreamReq.destroy();
      sendJson(res, 413, { error: 'Image is too large.' });
    }
  });
  req.on('aborted', () => upstreamReq.destroy());
  req.on('error', () => upstreamReq.destroy());
  if (req.method === 'GET' || req.method === 'HEAD') upstreamReq.end();
  else req.pipe(upstreamReq);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, 'http://localhost');
  const upstreamPath = ROUTES[url.pathname];
  const methodOk = (url.pathname === '/remove' && req.method === 'POST')
    || (url.pathname === '/health' && req.method === 'GET');
  if (!upstreamPath || !methodOk) { sendJson(res, 404, { error: 'Not found.' }); return; }
  proxy(req, res, upstreamPath);
});

server.requestTimeout = 90000;
server.headersTimeout = 30000;

server.listen(PORT, () => {
  console.log(`freebgremover-api proxy listening on ${PORT} -> ${UPSTREAM}`);
});
