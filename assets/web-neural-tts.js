(() => {
  // Browser Supertonic neural TTS bridge (Ryan & Amy) backed by a dedicated Web Worker
  // and Cloudflare R2 static model hosting (one-time opt-in download cached in CacheStorage).
  // Streams audio sentence-by-sentence so long broadcasts (e.g. NOAA WX Radio) begin in ~1-2s.
  const VOICE_KEY = 'route-weather-web-voice';
  const VALID = new Set(['system', 'ryan', 'amy']);
  let voice = 'system';
  try {
    const saved = localStorage.getItem(VOICE_KEY);
    if (VALID.has(saved)) voice = saved;
  } catch {}

  let worker = null;
  let state = 'idle'; // idle | loading | ready | error
  let loadPct = 0;
  let readyPromise = null;
  let audioCtx = null;
  let activeSource = null;
  let reqSeq = 0;
  let activeJob = null; // { id, chunks: [], playing: false, workerDone: false, resolve, reject }
  const listeners = new Set();

  function emit() {
    const snap = { voice, state, pct: loadPct };
    for (const fn of listeners) {
      try { fn(snap); } catch {}
    }
  }

  function ensureAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function stopPlayback() {
    if (activeSource) {
      try {
        activeSource.onended = null;
        activeSource.stop();
        activeSource.disconnect();
      } catch {}
      activeSource = null;
    }
  }

  function finishActiveJob(result = true) {
    const job = activeJob;
    if (!job) return;
    activeJob = null;
    stopPlayback();
    job.resolve(result);
  }

  function pumpJobAudio(job) {
    if (!job || activeJob !== job || job.playing) return;
    if (!job.chunks.length) {
      if (job.workerDone) finishActiveJob(true);
      return;
    }
    const ctx = ensureAudioContext();
    if (!ctx) {
      finishActiveJob(false);
      return;
    }
    const { pcm, sampleRate } = job.chunks.shift();
    if (!pcm || !pcm.length) {
      pumpJobAudio(job);
      return;
    }
    job.playing = true;
    const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(pcm);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    activeSource = src;
    src.onended = () => {
      if (activeSource === src) activeSource = null;
      if (activeJob !== job) return;
      job.playing = false;
      pumpJobAudio(job);
    };
    src.start();
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('/web-neural-tts-worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'progress') {
        state = 'loading';
        loadPct = msg.pct || 0;
        emit();
      } else if (msg.type === 'status' && msg.stage === 'initializing') {
        state = 'loading';
        loadPct = 99;
        emit();
      } else if (msg.type === 'ready') {
        state = 'ready';
        loadPct = 100;
        emit();
      } else if (msg.type === 'chunk') {
        if (activeJob && activeJob.id === msg.id) {
          activeJob.chunks.push({ pcm: msg.pcm, sampleRate: msg.sampleRate || 44100 });
          pumpJobAudio(activeJob);
        }
      } else if (msg.type === 'done') {
        if (activeJob && activeJob.id === msg.id) {
          activeJob.workerDone = true;
          if (!activeJob.playing && !activeJob.chunks.length) finishActiveJob(true);
        }
      } else if (msg.type === 'error') {
        if (msg.id && activeJob && activeJob.id === msg.id) {
          const job = activeJob;
          activeJob = null;
          stopPlayback();
          job.reject(new Error(msg.message || 'Neural TTS error'));
        } else {
          state = 'error';
          emit();
        }
      }
    };
    worker.onerror = () => {
      state = 'error';
      emit();
      if (activeJob) {
        const job = activeJob;
        activeJob = null;
        stopPlayback();
        job.reject(new Error('Neural TTS worker failed'));
      }
    };
    return worker;
  }

  function warmUp() {
    if (state === 'ready') return Promise.resolve();
    if (readyPromise) return readyPromise;
    state = 'loading';
    loadPct = 0;
    emit();
    const w = ensureWorker();
    readyPromise = new Promise((resolve, reject) => {
      const onState = (snap) => {
        if (snap.state === 'ready') {
          listeners.delete(onState);
          resolve();
        } else if (snap.state === 'error') {
          listeners.delete(onState);
          readyPromise = null;
          reject(new Error('Could not load neural voice model'));
        }
      };
      listeners.add(onState);
      w.postMessage({ type: 'init' });
    });
    return readyPromise;
  }

  function stop() {
    const prevId = activeJob?.id || reqSeq;
    reqSeq++;
    if (worker) {
      try { worker.postMessage({ type: 'cancel', id: prevId }); } catch {}
    }
    finishActiveJob(true);
  }

  async function speak(text, targetVoice) {
    const v = targetVoice || voice;
    if (v === 'system') return false;
    const ctx = ensureAudioContext();
    if (!ctx) return false;
    await warmUp();
    stop();
    const id = ++reqSeq;
    const w = ensureWorker();
    return await new Promise((resolve, reject) => {
      activeJob = { id, chunks: [], playing: false, workerDone: false, resolve, reject };
      w.postMessage({ type: 'speak', id, text, voice: v });
    });
  }

  function setVoice(next) {
    const normalized = VALID.has(next) ? next : 'system';
    voice = normalized;
    try { localStorage.setItem(VOICE_KEY, voice); } catch {}
    if (voice !== 'system') {
      ensureAudioContext();
      warmUp().catch(() => {});
    } else {
      stop();
    }
    emit();
    return voice;
  }

  // If user previously opted into Ryan/Amy, pre-warm silently from local CacheStorage
  // (only if already cached, so page load never surprises with a network download).
  if (!window.isRouteWeatherAndroid && voice !== 'system' && typeof caches !== 'undefined') {
    caches.open('route-weather-supertonic-v1').then(c => c.keys()).then(keys => {
      if (keys.length >= 10) warmUp().catch(() => {});
    }).catch(() => {});
  }

  globalThis.webNeuralTts = {
    getVoice: () => voice,
    setVoice,
    isNeuralActive: () => !window.isRouteWeatherAndroid && voice !== 'system',
    isReady: () => state === 'ready',
    getState: () => ({ voice, state, pct: loadPct }),
    warmUp,
    speak,
    stop,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();
