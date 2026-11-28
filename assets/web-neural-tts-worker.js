// Supertonic int8 offline neural TTS Web Worker (Ryan & Amy, 44.1 kHz)
// Loads ONNX Runtime Web (WASM) + Supertonic int8 models from Cloudflare R2,
// caches them permanently in CacheStorage, and streams audio sentence-by-sentence
// with cooperative cancellation so long NOAA WX broadcasts start in ~1-2 seconds.

const BASE_URL = 'https://pub-4389a2be46a544d1a2a9390b67835338.r2.dev/tts/supertonic-v1/';
const CACHE_NAME = 'route-weather-supertonic-v1';

const ASSET_LIST = [
  { name: 'ort.wasm.min.mjs', bytes: 54000 },
  { name: 'ort-wasm-simd-threaded.mjs', bytes: 26000 },
  { name: 'ort-wasm-simd-threaded.wasm', bytes: 15700000 },
  { name: 'tts.json', bytes: 8700 },
  { name: 'unicode_indexer.bin', bytes: 262144 },
  { name: 'voice.bin', bytes: 517168 },
  { name: 'duration_predictor.int8.onnx', bytes: 1550000 },
  { name: 'text_encoder.int8.onnx', bytes: 28000000 },
  { name: 'vector_estimator.int8.onnx', bytes: 40500000 },
  { name: 'vocoder.int8.onnx', bytes: 26000000 },
];
const TOTAL_EST_BYTES = ASSET_LIST.reduce((sum, a) => sum + a.bytes, 0);

let ort = null;
let cfg = null;
let indexer = null;
let voiceFloats = null;
let voiceMeta = null;
let sessions = null;
let initPromise = null;
let currentJobId = 0;
const cancelledIds = new Set();
const blobUrls = [];

async function fetchCachedBuffer(cache, fileName, onBytes) {
  const url = BASE_URL + fileName;
  let resp = cache ? await cache.match(url) : null;
  if (resp && resp.ok) {
    const buf = await resp.arrayBuffer();
    onBytes(buf.byteLength, true);
    return buf;
  }
  resp = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!resp.ok) throw new Error(`Failed to fetch ${fileName} (HTTP ${resp.status})`);
  if (!resp.body) {
    const buf = await resp.arrayBuffer();
    if (cache) await cache.put(url, new Response(buf, { headers: { 'Content-Type': resp.headers.get('Content-Type') || 'application/octet-stream' } }));
    onBytes(buf.byteLength, false);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onBytes(value.byteLength, false);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (cache) {
    try {
      await cache.put(url, new Response(out.buffer, {
        headers: { 'Content-Type': resp.headers.get('Content-Type') || 'application/octet-stream' }
      }));
    } catch {}
  }
  return out.buffer;
}

async function ensureReady() {
  if (sessions) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_NAME).catch(() => null) : null;
    let downloadedBytes = 0;
    let lastPct = -1;
    let anyNetwork = false;
    const reportProgress = (delta, fromCache) => {
      downloadedBytes += delta;
      if (!fromCache) anyNetwork = true;
      const pct = Math.min(99, Math.round((downloadedBytes / TOTAL_EST_BYTES) * 100));
      if (pct !== lastPct) {
        lastPct = pct;
        self.postMessage({ type: 'progress', pct, fromCache: !anyNetwork });
      }
    };

    const buffers = {};
    for (const asset of ASSET_LIST) {
      buffers[asset.name] = await fetchCachedBuffer(cache, asset.name, (delta, fromCache) => reportProgress(delta, fromCache));
    }

    self.postMessage({ type: 'status', stage: 'initializing' });

    const ortJsUrl = URL.createObjectURL(new Blob([buffers['ort.wasm.min.mjs']], { type: 'text/javascript' }));
    const wasmMjsUrl = URL.createObjectURL(new Blob([buffers['ort-wasm-simd-threaded.mjs']], { type: 'text/javascript' }));
    const wasmBinUrl = URL.createObjectURL(new Blob([buffers['ort-wasm-simd-threaded.wasm']], { type: 'application/wasm' }));
    blobUrls.push(ortJsUrl, wasmMjsUrl, wasmBinUrl);

    ort = await import(ortJsUrl);
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { mjs: wasmMjsUrl, wasm: wasmBinUrl };

    cfg = JSON.parse(new TextDecoder().decode(buffers['tts.json']));
    indexer = new Int32Array(buffers['unicode_indexer.bin']);

    const voiceBuf = buffers['voice.bin'];
    const hdr = new BigInt64Array(voiceBuf, 0, 6);
    const numSpk = Number(hdr[0]), ttl1 = Number(hdr[1]), ttl2 = Number(hdr[2]), dp1 = Number(hdr[4]), dp2 = Number(hdr[5]);
    voiceFloats = new Float32Array(voiceBuf, 48);
    voiceMeta = { numSpk, ttl1, ttl2, dp1, dp2, ttlStride: ttl1 * ttl2, dpStride: dp1 * dp2, dpBase: numSpk * ttl1 * ttl2 };

    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const [dp, te, ve, voc] = await Promise.all([
      ort.InferenceSession.create(new Uint8Array(buffers['duration_predictor.int8.onnx']), opts),
      ort.InferenceSession.create(new Uint8Array(buffers['text_encoder.int8.onnx']), opts),
      ort.InferenceSession.create(new Uint8Array(buffers['vector_estimator.int8.onnx']), opts),
      ort.InferenceSession.create(new Uint8Array(buffers['vocoder.int8.onnx']), opts),
    ]);
    sessions = { dp, te, ve, voc };
    self.postMessage({ type: 'ready' });
  })().catch(err => {
    initPromise = null;
    throw err;
  });
  return initPromise;
}

function splitSentences(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const rawParts = clean.match(/[^.!?]+[.!?]*/g) || [clean];
  const chunks = [];
  for (const part of rawParts) {
    const p = part.trim();
    if (!p) continue;
    // Keep the very first chunk short so time-to-first-audio is ~1-2s, and cap later chunks at ~120 chars.
    const maxLen = chunks.length === 0 ? 85 : 125;
    if (p.length <= maxLen) {
      chunks.push(p);
    } else {
      const subParts = p.split(/(?<=[,;:])\s+/);
      let cur = '';
      for (const s of subParts) {
        if (cur && (cur.length + s.length + 1) > maxLen) {
          chunks.push(cur);
          cur = s;
        } else {
          cur = cur ? `${cur} ${s}` : s;
        }
      }
      if (cur) chunks.push(cur);
    }
  }
  return chunks;
}

function isAborted(id) {
  return cancelledIds.has(id) || id !== currentJobId;
}

async function synthChunk(chunkText, sid, jobId, speed = 1.05, totalSteps = 4) {
  if (isAborted(jobId)) return null;
  const tagged = `<en>${chunkText}</en>`.normalize('NFKD');
  const ids = [];
  for (let i = 0; i < tagged.length; i++) {
    const cp = tagged.charCodeAt(i);
    if (cp < indexer.length && indexer[cp] >= 0) ids.push(BigInt(indexer[cp]));
  }
  if (!ids.length) return new Float32Array(0);
  const T = ids.length;
  const textIds = new ort.Tensor('int64', BigInt64Array.from(ids), [1, T]);
  const textMask = new ort.Tensor('float32', new Float32Array(T).fill(1), [1, 1, T]);
  const { ttl1, ttl2, dp1, dp2, ttlStride, dpStride, dpBase } = voiceMeta;
  const styleTtl = new ort.Tensor('float32', voiceFloats.slice(sid * ttlStride, (sid + 1) * ttlStride), [1, ttl1, ttl2]);
  const styleDp = new ort.Tensor('float32', voiceFloats.slice(dpBase + sid * dpStride, dpBase + (sid + 1) * dpStride), [1, dp1, dp2]);

  const { duration } = await sessions.dp.run({ text_ids: textIds, style_dp: styleDp, text_mask: textMask });
  if (isAborted(jobId)) return null;
  const durSec = Math.max(0.25, duration.data[0] / speed);
  const { text_emb } = await sessions.te.run({ text_ids: textIds, style_ttl: styleTtl, text_mask: textMask });
  if (isAborted(jobId)) return null;

  const sr = cfg.ae.sample_rate;
  const chunkSize = cfg.ae.base_chunk_size * cfg.ttl.chunk_compress_factor;
  const latentDim = cfg.ttl.latent_dim * cfg.ttl.chunk_compress_factor;
  const wavLen = Math.max(chunkSize, Math.floor(durSec * sr));
  const L = Math.ceil(wavLen / chunkSize);
  const latentMask = new ort.Tensor('float32', new Float32Array(L).fill(1), [1, 1, L]);

  const noise = new Float32Array(latentDim * L);
  for (let i = 0; i < noise.length; i += 2) {
    const u1 = Math.max(1e-7, Math.random()), u2 = Math.random();
    const r = Math.sqrt(-2 * Math.log(u1)), th = 2 * Math.PI * u2;
    noise[i] = r * Math.cos(th);
    if (i + 1 < noise.length) noise[i + 1] = r * Math.sin(th);
  }
  let xt = new ort.Tensor('float32', noise, [1, latentDim, L]);
  const totalStepTensor = new ort.Tensor('float32', Float32Array.from([totalSteps]), [1]);
  for (let s = 0; s < totalSteps; s++) {
    if (isAborted(jobId)) return null;
    const curStep = new ort.Tensor('float32', Float32Array.from([s]), [1]);
    const out = await sessions.ve.run({
      noisy_latent: xt,
      text_emb,
      style_ttl: styleTtl,
      latent_mask: latentMask,
      text_mask: textMask,
      current_step: curStep,
      total_step: totalStepTensor,
    });
    xt = out.denoised_latent;
  }
  if (isAborted(jobId)) return null;
  const { wav_tts } = await sessions.voc.run({ latent: xt });
  return wav_tts.data.slice(0, wavLen);
}

// Serialize speak jobs so a newly-cancelled job exits promptly before the next starts.
let speakChain = Promise.resolve();

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'cancel') {
    if (msg.id) cancelledIds.add(msg.id);
    currentJobId = Math.max(currentJobId, (msg.id || 0) + 1);
    return;
  }
  if (msg.type === 'init') {
    ensureReady().catch(err => {
      self.postMessage({ type: 'error', id: msg.id, message: err?.message || String(err) });
    });
    return;
  }
  if (msg.type === 'speak') {
    currentJobId = msg.id;
    speakChain = speakChain.then(async () => {
      if (isAborted(msg.id)) {
        self.postMessage({ type: 'done', id: msg.id, aborted: true });
        return;
      }
      try {
        await ensureReady();
        if (isAborted(msg.id)) {
          self.postMessage({ type: 'done', id: msg.id, aborted: true });
          return;
        }
        const sid = msg.voice === 'amy' ? 0 : 5; // F1 = Amy (0), M1 = Ryan (5)
        const chunks = splitSentences(msg.text);
        for (let i = 0; i < chunks.length; i++) {
          if (isAborted(msg.id)) break;
          const pcm = await synthChunk(chunks[i], sid, msg.id, 1.05, 4);
          if (!pcm || isAborted(msg.id)) break;
          if (pcm.length) {
            self.postMessage({ type: 'chunk', id: msg.id, pcm, sampleRate: cfg.ae.sample_rate }, [pcm.buffer]);
          }
          // Yield to event loop so cancel messages can be processed between chunks.
          await new Promise(r => setTimeout(r, 0));
        }
        self.postMessage({ type: 'done', id: msg.id, aborted: isAborted(msg.id) });
      } catch (err) {
        self.postMessage({ type: 'error', id: msg.id, message: err?.message || String(err) });
      } finally {
        cancelledIds.delete(msg.id);
      }
    });
  }
};
