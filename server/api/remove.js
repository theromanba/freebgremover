const { removeBackground } = require('../lib/remove');
const MAX_BODY = 4 * 1024 * 1024; // Vercel payload cap 4.5MB; frontend compresses first
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (req.method !== 'POST') { res.statusCode = 405; res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({error:'POST only'})); return; }
  try {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) { res.statusCode=413; res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({error:'Image too large. Maximum 4 MB.'})); return; } chunks.push(chunk); }
    const input = Buffer.concat(chunks);
    if (!input.length) throw Object.assign(new Error('No image received.'), {status:400});
    const t0 = Date.now();
    const out = await removeBackground(input);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Content-Length', out.length);
    res.setHeader('X-Process-Ms', String(Date.now()-t0));
    res.end(out);
  } catch (err) {
    console.error('remove failed:', err.message);
    res.statusCode = err.status || 500;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({ error: err.status ? err.message : 'Background removal failed. Please try another image.' }));
  }
};
