// Prune onnxruntime-node binaries not needed on Vercel (linux x64 CPU only).
// Without this the bundle is ~590MB (459MB CUDA lib alone) and exceeds limits.
const fs = require('fs'); const path = require('path');
const base = path.join(__dirname, '..', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3');
for (const p of ['darwin', 'win32', path.join('linux','arm64'),
  path.join('linux','x64','libonnxruntime_providers_cuda.so'),
  path.join('linux','x64','libonnxruntime_providers_tensorrt.so')]) {
  try { fs.rmSync(path.join(base, p), { recursive: true, force: true }); console.log('pruned', p); } catch {}
}
