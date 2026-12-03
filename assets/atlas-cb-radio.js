(() => {
  'use strict';

  const DEFAULT_SERVER = 'https://atlas-radio.andy-596.workers.dev';
  const STORAGE_KEY = 'route-weather-atlas-cb-v1';
  const MAX_TX_MS = 30_000;
  const DEFAULT_VAD_SILENCE_MS = 1_500;
  const VAD_INITIAL_WAIT_MS = 4_500;
  const VAD_MIN_SPEECH_MS = 450;
  const VAD_THRESHOLD_MAP = { low: 0.032, medium: 0.018, high: 0.011 };
  const REPLAY_LIMIT = 3;
  const PRIORITY_FLASH_MS = 15_000;
  const ULAW_RATE = 12000;
  const TX_FRAME_SAMPLES = 960; // 80ms @ 12kHz (~0.96 KB/frame -> ~12 KB/sec, lower jitter & faster recovery)
  const WS_BACKPRESSURE_LIMIT = 24_576; // Drop stale TX frames if socket buffers > ~2s of audio
  const VOX_PREROLL_SAMPLES = 3840; // 320ms @ 12kHz circular pre-roll buffer so first syllable is never clipped

  // Fast ITU-T G.711 µ-law codec (zero deps, works identically on Android WebView, Chrome, Safari)
  function encodeUlawSample(sample) {
    let s = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0)) * 32767;
    const sign = s < 0 ? 0x80 : 0x00;
    if (s < 0) s = -s;
    if (s > 32635) s = 32635;
    s = (s + 0x84) | 0;
    let exp = 7;
    for (let mask = 0x4000; exp > 0 && !(s & mask); exp--, mask >>= 1) {}
    const mantissa = (s >> (exp + 3)) & 0x0f;
    return (~(sign | (exp << 4) | mantissa)) & 0xff;
  }

  const ULAW_DECODE_TABLE = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const u = (~i) & 0xff;
    const sign = u & 0x80;
    const exp = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    let t = ((mantissa << 3) + 0x84) << exp;
    t -= 0x84;
    ULAW_DECODE_TABLE[i] = (sign ? -t : t) / 32768;
  }

  function decodeUlawSample(byte) {
    return ULAW_DECODE_TABLE[byte & 0xff];
  }

  function decodeUlawBuffer(bytes) {
    const out = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = ULAW_DECODE_TABLE[bytes[i]];
    return out;
  }

  /**
   * Merges encoded µ-law chunks and inserts a burst into the in-memory replay ring
   * (capped at REPLAY_LIMIT = 3; never persisted to disk/localStorage).
   */
  function pushReplayBurst(ring, meta, chunks, sampleRate = ULAW_RATE, limit = REPLAY_LIMIT) {
    if (!Array.isArray(ring) || !Array.isArray(chunks) || !chunks.length) return null;
    const totalLen = chunks.reduce((a, b) => a + (b?.length || 0), 0);
    if (totalLen <= 400) return null;
    const merged = new Uint8Array(totalLen);
    let off = 0;
    for (const c of chunks) {
      if (!c?.length) continue;
      merged.set(c, off);
      off += c.length;
    }
    const savedBurst = { ...meta, samples: merged, sampleRate: sampleRate || ULAW_RATE, ts: Date.now() };
    ring.unshift(savedBurst);
    if (ring.length > limit) ring.length = limit;
    return savedBurst;
  }

  /**
   * Anti-aliased voice pre-conditioner + resampler -> 8-bit µ-law.
   * Applies:
   *  1. 1st-order 90 Hz high-pass filter (removes DC offset and truck cab diesel rumble)
   *  2. 2nd-order Butterworth low-pass anti-aliasing filter at 0.42 * outputRate
   *  3. Soft peak limiter above 0.85 (prevents harsh digital clipping)
   *  4. Linear interpolation decimation to outputRate
   */
  function createTxResampler(inputRate, outputRate = ULAW_RATE) {
    const inRate = Math.max(8000, Number(inputRate) || 48000);
    const outRate = Math.max(8000, Number(outputRate) || ULAW_RATE);
    const ratio = inRate / outRate;

    // 1st-order high-pass @ 90 Hz
    const hpRc = 1 / (2 * Math.PI * 90);
    const hpDt = 1 / inRate;
    const hpAlpha = hpRc / (hpRc + hpDt);
    let hpPrevIn = 0;
    let hpPrevOut = 0;

    // 2nd-order Butterworth low-pass @ min(0.42 * outRate, 0.45 * inRate)
    const lpCutoff = Math.min(outRate * 0.42, inRate * 0.45);
    const omega = (2 * Math.PI * lpCutoff) / inRate;
    const sinW = Math.sin(omega);
    const cosW = Math.cos(omega);
    const alpha = sinW / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b0 = ((1 - cosW) / 2) / a0;
    const b1 = (1 - cosW) / a0;
    const b2 = b0;
    const a1 = (-2 * cosW) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;

    let cursor = 0;
    let prevFiltered = 0;

    function softLimit(v) {
      const av = Math.abs(v);
      if (av <= 0.85) return v;
      const excess = (av - 0.85) / 0.15;
      const limited = 0.85 + 0.145 * Math.tanh(excess);
      return v < 0 ? -limited : limited;
    }

    return {
      inputRate: inRate,
      outputRate: outRate,
      process(inputFloat32, onByte) {
        const len = inputFloat32.length;
        let sumSq = 0;
        let peak = 0;
        let clipped = 0;
        const filtered = new Float32Array(len);

        for (let i = 0; i < len; i++) {
          const raw = inputFloat32[i];
          const absRaw = Math.abs(raw);
          if (absRaw > peak) peak = absRaw;
          if (absRaw >= 0.98) clipped++;

          // High-pass
          const hp = hpAlpha * (hpPrevOut + raw - hpPrevIn);
          hpPrevIn = raw;
          hpPrevOut = hp;

          // Anti-aliasing low-pass (only needed when downsampling, harmless at 1:1)
          let y = hp;
          if (ratio > 1.05) {
            y = b0 * hp + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1; x1 = hp;
            y2 = y1; y1 = y;
          }

          const limited = softLimit(y);
          filtered[i] = limited;
          sumSq += limited * limited;
        }

        let outCount = 0;
        while (cursor < len) {
          const i0 = Math.floor(cursor);
          const frac = cursor - i0;
          const s0 = i0 < 0 ? prevFiltered : filtered[i0];
          const s1 = i0 + 1 < len ? filtered[i0 + 1] : filtered[len - 1];
          const sample = s0 + (s1 - s0) * frac;
          onByte(encodeUlawSample(sample));
          outCount++;
          cursor += ratio;
        }
        cursor -= len;
        if (len > 0) prevFiltered = filtered[len - 1];

        return {
          rms: len > 0 ? Math.sqrt(sumSq / len) : 0,
          peak,
          clipped,
          outCount,
        };
      },
      reset() {
        hpPrevIn = 0; hpPrevOut = 0;
        x1 = 0; x2 = 0; y1 = 0; y2 = 0;
        cursor = 0; prevFiltered = 0;
      },
    };
  }

  /** Fast 32-bit FNV-1a fingerprint for duplicate binary frame suppression. */
  function frameFingerprint(bytes) {
    let h = 0x811c9dc5;
    const step = bytes.length > 128 ? Math.floor(bytes.length / 64) : 1;
    for (let i = 0; i < bytes.length; i += step) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193);
    }
    h ^= bytes.length;
    return h >>> 0;
  }

  /**
   * Per-talker non-overlapping jitter-buffered playback scheduler.
   * Guarantees:
   *  - Every scheduled AudioBufferSourceNode is tracked in activeNodes.
   *  - Any scheduler reset or stop() cancels & disconnects all queued nodes first (NEVER overlaps!).
   *  - Adaptive jitter cushion (80ms..220ms) absorbs cellular LTE/5G jitter smoothly.
   *  - Duplicate back-to-back frames within 40ms are suppressed.
   */
  function createRxScheduler(opts = {}) {
    const baseCushionSec = opts.baseCushionSec ?? 0.090;
    const minCushionSec = opts.minCushionSec ?? 0.080;
    const maxCushionSec = opts.maxCushionSec ?? 0.220;
    const maxLeadSec = opts.maxLeadSec ?? 1.200;

    const activeNodes = new Set();
    let nextTime = 0;
    let adaptiveCushion = baseCushionSec;
    let lastArrivalMs = 0;
    let lastFrameDurationMs = 80;
    let jitterMs = 0;
    let lastFp = 0;
    let lastFpMs = 0;

    const stats = {
      framesPlayed: 0,
      underruns: 0,
      resets: 0,
      duplicateFrames: 0,
      jitterMs: 0,
    };

    function cancelAllNodes() {
      for (const node of activeNodes) {
        try { node.onended = null; } catch {}
        try { node.stop(); } catch {}
        try { node.disconnect(); } catch {}
      }
      activeNodes.clear();
    }

    function schedule(ctx, destination, floatData, sampleRate, nowMs = Date.now(), rawPayload = null) {
      if (!ctx || !destination || !floatData?.length) return { scheduled: false, reason: 'invalid' };

      // Duplicate frame guard: only suppress identical non-silent frames arriving within 25ms
      // (so legitimate consecutive silence/pause frames in a cellular burst are never dropped).
      if (rawPayload && rawPayload.length > 0) {
        let maxAbs = 0;
        const step = floatData.length > 64 ? Math.floor(floatData.length / 64) : 1;
        for (let i = 0; i < floatData.length; i += step) {
          const av = Math.abs(floatData[i]);
          if (av > maxAbs) maxAbs = av;
        }
        if (maxAbs > 0.015) {
          const fp = frameFingerprint(rawPayload);
          if (fp === lastFp && (nowMs - lastFpMs) < 25) {
            stats.duplicateFrames++;
            return { scheduled: false, reason: 'duplicate' };
          }
          lastFp = fp;
          lastFpMs = nowMs;
        } else {
          lastFp = 0;
          lastFpMs = 0;
        }
      }

      const durationSec = floatData.length / sampleRate;
      const durationMs = durationSec * 1000;

      // RFC 3550 EWMA inter-arrival jitter estimate
      if (lastArrivalMs > 0) {
        const deltaMs = Math.abs((nowMs - lastArrivalMs) - lastFrameDurationMs);
        jitterMs = jitterMs + (deltaMs - jitterMs) / 8;
        stats.jitterMs = Math.round(jitterMs);
        adaptiveCushion = Math.max(
          minCushionSec,
          Math.min(maxCushionSec, baseCushionSec + (jitterMs * 1.5) / 1000)
        );
      }
      lastArrivalMs = nowMs;
      lastFrameDurationMs = durationMs;

      const now = ctx.currentTime;
      let event = 'normal';

      if (nextTime === 0) {
        nextTime = now + adaptiveCushion;
        event = 'initial';
      } else if (nextTime < now + 0.012) {
        // Buffer underrun: previous audio already finished (or nearly finished), start fresh without overlap
        stats.underruns++;
        nextTime = Math.max(now + adaptiveCushion, nextTime);
        event = 'underrun';
      } else if (nextTime > now + maxLeadSec) {
        // Excessive latency buildup (e.g. cellular burst): cancel stale queued audio BEFORE resetting!
        stats.resets++;
        cancelAllNodes();
        nextTime = now + adaptiveCushion;
        event = 'reset';
      }

      const audioBuf = ctx.createBuffer(1, floatData.length, sampleRate);
      audioBuf.copyToChannel(floatData, 0);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(destination);

      activeNodes.add(src);
      src.onended = () => {
        activeNodes.delete(src);
        try { src.disconnect(); } catch {}
      };

      const startAt = nextTime;
      src.start(startAt);
      nextTime = startAt + audioBuf.duration;
      stats.framesPlayed++;
      return { scheduled: true, startAt, duration: audioBuf.duration, event, activeCount: activeNodes.size };
    }

    function stop() {
      cancelAllNodes();
      nextTime = 0;
      lastArrivalMs = 0;
      lastFp = 0;
      lastFpMs = 0;
    }

    return {
      schedule,
      stop,
      getActiveCount: () => activeNodes.size,
      getNextTime: () => nextTime,
      getStats: () => ({ ...stats }),
    };
  }

  function randomId(prefix) {
    const arr = new Uint8Array(8);
    try { crypto.getRandomValues(arr); } catch {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return prefix + '_' + Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  }

  function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function normalizeChannelId(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (s === 'FAM' || s === 'FAMILY') return 'FAM';
    if (s === 'CMP' || s === 'COMPANY' || s === 'FLEET') return 'CMP';
    const m = s.match(/^(?:CH\s*|CHANNEL\s*|CUSTOM\s*)?(\d{1,3})$/);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isInteger(n) || n < 1 || n > 999) return null;
    return 'CH' + n;
  }

  function formatChannelLabel(ch) {
    if (ch === 'FAM') return 'FAM';
    if (ch === 'CMP') return 'CMP';
    const m = String(ch || '').match(/^CH(\d+)$/);
    return m ? `CH ${m[1]}` : String(ch || 'CH 19');
  }

  function formatRangeLabel(rangeMi, channel) {
    if (channel === 'FAM' || channel === 'CMP') return 'Global';
    return Number(rangeMi) === 0 ? 'Global' : `${Number(rangeMi)} mi`;
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return null;
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * 3958.7613 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function loadState() {
    const defaults = {
      enabled: false,
      channel: 'CH19',
      lastCustomChannel: '',
      rangeMi: 30,
      handle: 'Driver-' + Math.floor(1000 + Math.random() * 9000),
      userId: randomId('drv'),
      rogerBeep: true,
      autoBreakIn: false,
      bgCallMode: 'alert', // 'alert' (default: beep + pulsing LED, never interrupt) | 'queue' | 'breakin'
      bgCallModeUserSet: false,
      privatePriority: 'FAM', // 'FAM' | 'CMP'
      wxInterrupt: false, // false = Tone + Flash LED Only (default), true = Interrupt & Speak
      muted: false,
      shareCmpPin: true,
      shareFamPin: true,
      famGroup: null,
      cmpGroup: null,
      serverUrl: '',
      // v0.43 CB reliability & hands-free settings
      vadSilenceMs: DEFAULT_VAD_SILENCE_MS,
      txMode: 'ptt', // 'ptt' (default) | 'vox'
      voxSensitivity: 'medium', // 'low' | 'medium' | 'high'
      audioRoute: 'auto', // 'auto' | 'speaker' | 'bluetooth_sco' | 'media'
      hwPttMode: 'off', // 'off' (default) | 'media_toggle' | 'headset_hook' | 'custom'
      hwPttKeyCode: 0,
      hwPttHold: false,
    };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      const merged = { ...defaults, ...saved };
      if (!saved.bgCallModeUserSet) merged.bgCallMode = 'alert';
      merged.vadSilenceMs = Math.max(1000, Math.min(3000, Number(merged.vadSilenceMs) || DEFAULT_VAD_SILENCE_MS));
      if (merged.txMode !== 'vox') merged.txMode = 'ptt';
      if (!VAD_THRESHOLD_MAP[merged.voxSensitivity]) merged.voxSensitivity = 'medium';
      return merged;
    } catch {
      return defaults;
    }
  }

  function saveState(state) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        enabled: state.enabled,
        channel: state.channel,
        lastCustomChannel: state.lastCustomChannel,
        rangeMi: state.rangeMi,
        handle: state.handle,
        userId: state.userId,
        rogerBeep: state.rogerBeep,
        autoBreakIn: state.autoBreakIn,
        bgCallMode: state.bgCallMode,
        bgCallModeUserSet: Boolean(state.bgCallModeUserSet),
        privatePriority: state.privatePriority,
        wxInterrupt: state.wxInterrupt,
        muted: state.muted,
        shareCmpPin: state.shareCmpPin,
        shareFamPin: state.shareFamPin,
        famGroup: state.famGroup,
        cmpGroup: state.cmpGroup,
        serverUrl: state.serverUrl,
        vadSilenceMs: state.vadSilenceMs,
        txMode: state.txMode,
        voxSensitivity: state.voxSensitivity,
        audioRoute: state.audioRoute,
        hwPttMode: state.hwPttMode,
        hwPttKeyCode: state.hwPttKeyCode,
        hwPttHold: Boolean(state.hwPttHold),
      }));
    } catch {}
  }

  function createController(opts = {}) {
    const { map, getGps, getWxImpacts, onToast, onWxTap, onWxInterruptChanged, onRouteToPeer } = opts;
    const state = loadState();
    saveState(state);

    let audioCtx = null;
    let sockets = { pub: null, fam: null, cmp: null };
    let reconnectTimers = { pub: null, fam: null, cmp: null };
    let nearbyCounts = { pub: null, fam: null, cmp: null };
    let publicPresenceAt=0;
    let connectedFlags = { pub: false, fam: false, cmp: false };
    let groupPeers = { fam: [], cmp: [] };
    let groupOnlineIds = { fam: new Set(), cmp: new Set() };
    let groupPinVisibility = { fam: 'all', cmp: 'all' };
    let groupMyRole = { fam: 'member', cmp: 'member' };
    let peerLayerGroup = typeof L !== 'undefined' ? L.layerGroup() : null;
    let peerMarkers = new Map();

    // TX state
    let txActive = false;
    let txStarting = false;
    let txLatched = false;
    let txHasSpoken = false;
    let txStartedAt = 0;
    let txTimer = null;
    let txTickTimer = null;
    let txStream = null;
    let txSourceNode = null;
    let txProcNode = null;
    let txSilentGain = null;
    let txFlushFn = null;
    let txChunks = [];
    let txLastVoiceAt = 0;
    let txNoiseFloor = 0.004;
    let txSpeechPeak = 0;
    let txTargetHandle = '';
    let pttDownAt = 0;
    let pttPointerId = null;
    let pttPendingLatch = false;
    let pttPendingStop = false;

    // VOX continuous hands-free state (never armed on startup)
    let voxArmed = false;
    let voxArming = false;
    let voxStream = null;
    let voxSourceNode = null;
    let voxProcNode = null;
    let voxSilentGain = null;
    let voxResampler = null;
    let voxPreroll = null;
    let voxPrerollHead = 0;
    let voxPrerollCount = 0;
    let voxNoiseFloor = 0.005;
    let micMuted = false;

    // Live RX state
    let rxTalkers = new Map(); // `${slot}:${slotId}` -> { meta, scheduler, gainNode, chunks[], sampleRate, lastFrameAt, livePlayback }
    let rxMasterGain = null;
    let rxLimiter = null;
    let activeRxMeta = null;
    let rxIdleTimer = null;
    let replaySource = null;
    let replayRing = []; // [{ samples: Uint8Array, sampleRate, handle, channelLabel, distanceText, groupType, ts }]
    let bgQueue = []; // Buffered background FAM/CMP calls waiting for channel clear or LED tap
    let ttsYieldingPriority = 0; // 1 = WX, 2 = NAV, 0 = none

    // Diagnostics & self-test telemetry
    const diag = {
      wsRttMs: null,
      rxUnderruns: 0,
      rxResets: 0,
      rxDuplicates: 0,
      rxJitterMs: 0,
      txDroppedFrames: 0,
      txPeak: 0,
      txRms: 0,
      txClipped: false,
      sampleRate: 0,
      micState: 'idle',
      audioDevices: null,
      lastTestSummary: '',
      testRunning: false,
      hwLearning: false,
    };
    let pingInterval = null;
    let pendingMicAcquire = null;
    let micAcquireSeq = 0;

    // Priority LED state
    let ledPulse = { fam: 0, cmp: 0 };
    let ledPulseTimers = { fam: null, cmp: null };
    let wxState = { count: 0, level: 'none' }; // 'none' | 'severe' | 'extreme'
    let wxPlaying = false;
    let wxLoading = false;
    let wxStationLabel = '';
    let wxCache = null; // { lat, lon, ts, script, label }
    let pendingApprovals = { fam: [], cmp: [] };
    let groupMembers = { fam: [], cmp: [] };
    let posInterval = null;
    let approvalPollInterval = null;
    let activeDialogTab = 'channels';

    const $id = id => document.getElementById(id);

    function serverBase() {
      const custom = String(state.serverUrl || '').trim().replace(/\/+$/, '');
      return custom || DEFAULT_SERVER;
    }

    function wsBase() {
      return serverBase().replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    }

    function ensureAudioCtx() {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) audioCtx = new Ctx();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return audioCtx;
    }

    function playRadioTone(kind) {
      const isAlertChime = kind === 'rx_break' || kind === 'rx_break_cmp' || kind === 'busy' || kind === 'wx_alert';
      if (!state.rogerBeep && !isAlertChime) return;
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      try {
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        if (kind === 'tx_start') {
          const t0 = now + 0.025;
          osc.type = 'sine';
          osc.frequency.setValueAtTime(660, t0);
          osc.frequency.exponentialRampToValueAtTime(920, t0 + 0.075);
          gain.gain.setValueAtTime(0.24, t0);
          gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.095);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(t0); osc.stop(t0 + 0.10);
        } else if (kind === 'roger') {
          const t0 = now + 0.015;
          osc.type = 'sine';
          osc.frequency.setValueAtTime(1080, t0);
          osc.frequency.setValueAtTime(860, t0 + 0.065);
          gain.gain.setValueAtTime(0.24, t0);
          gain.gain.setValueAtTime(0.24, t0 + 0.095);
          gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.145);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(t0); osc.stop(t0 + 0.15);
        } else if (kind === 'wx_alert') {
          // Crisp 1050 Hz NOAA Weather Radio attention tone (short & clear, non-jarring)
          osc.type = 'sine';
          osc.frequency.setValueAtTime(1050, now);
          gain.gain.setValueAtTime(0.22, now);
          gain.gain.setValueAtTime(0.22, now + 0.42);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.55);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(now); osc.stop(now + 0.56);
        } else if (kind === 'rx_break' || kind === 'rx_break_cmp') {
          // Crisp, clearly audible 2-note priority attention chime (FAM = higher, CMP = warm mid)
          const f1 = kind === 'rx_break_cmp' ? 740 : 880;
          const f2 = kind === 'rx_break_cmp' ? 988 : 1175;
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(f1, now);
          osc.frequency.setValueAtTime(f2, now + 0.11);
          gain.gain.setValueAtTime(0.24, now);
          gain.gain.setValueAtTime(0.24, now + 0.18);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(now); osc.stop(now + 0.29);
        } else if (kind === 'busy') {
          osc.type = 'square';
          osc.frequency.setValueAtTime(320, now);
          gain.gain.setValueAtTime(0.06, now);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(now); osc.stop(now + 0.15);
        } else if (kind === 'tx_fail') {
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(420, now);
          osc.frequency.setValueAtTime(280, now + 0.08);
          gain.gain.setValueAtTime(0.09, now);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
          osc.connect(gain); gain.connect(ctx.destination);
          osc.start(now); osc.stop(now + 0.19);
        }
      } catch {}
    }

    function playSquelchTail() {
      if (!state.rogerBeep) return;
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      try {
        const len = Math.floor(ctx.sampleRate * 0.065);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          const env = 1 - i / len;
          data[i] = (Math.random() * 2 - 1) * 0.14 * env;
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 1800;
        bp.Q.value = 1.2;
        const gain = ctx.createGain();
        gain.gain.value = 0.22;
        src.connect(bp); bp.connect(gain); gain.connect(ctx.destination);
        src.start();
      } catch {}
    }

    function ensureRxMasterGain() {
      const ctx = ensureAudioCtx();
      if (!ctx) return null;
      if (!rxMasterGain) {
        rxMasterGain = ctx.createGain();
        rxMasterGain.gain.value = ttsYieldingPriority === 2 ? 0.22 : 1.0;
        if (typeof ctx.createDynamicsCompressor === 'function') {
          rxLimiter = ctx.createDynamicsCompressor();
          rxLimiter.threshold.value = -12;
          rxLimiter.knee.value = 12;
          rxLimiter.ratio.value = 6;
          rxLimiter.attack.value = 0.005;
          rxLimiter.release.value = 0.15;
          rxMasterGain.connect(rxLimiter);
          rxLimiter.connect(ctx.destination);
        } else {
          rxMasterGain.connect(ctx.destination);
        }
      }
      return rxMasterGain;
    }

    function notifyAndroidAudio(mode, priority) {
      if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbSetAudioState) {
        try { window.AndroidRoute.cbSetAudioState(mode, priority); } catch {}
      }
    }

    function toast(msg, isErr = false) {
      if (typeof onToast === 'function') onToast(msg, isErr);
    }

    function currentSlot() {
      if (state.channel === 'FAM') return 'fam';
      if (state.channel === 'CMP') return 'cmp';
      return 'pub';
    }

    function currentPriority() {
      return state.channel === 'FAM' || state.channel === 'CMP' ? 4 : 5;
    }

    function setNeedleAngle(level01) {
      const needle = $id('cbNeedleArm');
      if (!needle) return;
      const clamped = Math.max(0, Math.min(1, level01));
      const deg = -52 + clamped * 104; // -52deg left to +52deg right
      needle.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    }

    function syncStripUi() {
      const strip = $id('cbRadioStrip');
      const menuBtn = $id('menuCbRadio');
      if (menuBtn) {
        menuBtn.classList.toggle('enabled', state.enabled);
        menuBtn.setAttribute('aria-pressed', String(state.enabled));
      }
      document.body.classList.toggle('has-cb-radio', state.enabled);
      if (strip) strip.hidden = !state.enabled;
      if (!state.enabled) return;

      const slot = currentSlot();
      const chanText = $id('cbChanLabel');
      const rangeText = $id('cbRangeMeta');
      if (chanText) chanText.textContent = formatChannelLabel(state.channel);
      if (rangeText) {
        const rng = formatRangeLabel(state.rangeMi, state.channel);
        const count=nearbyCounts[slot];
        rangeText.textContent=state.muted?'MUTED':`${rng} · ${connectedFlags[slot]&&count!==null?count:'…'}`;
        rangeText.title=slot==='pub'?'Other listeners on this channel within your range':'Online group members';
        rangeText.setAttribute('aria-label',rangeText.textContent+'. '+rangeText.title);
      }

      const speakerEl = $id('cbSpeakerText');
      const meterBtn = $id('cbMeterBtn');
      if (meterBtn) {
        meterBtn.classList.toggle('rx-live', Boolean(activeRxMeta || replaySource));
        meterBtn.classList.toggle('tx-live', txActive);
      }
      if (speakerEl) {
        const liveTalkers = [...rxTalkers.values()].filter(r => r.livePlayback);
        if (txActive) {
          const secs = Math.max(0, Math.floor((Date.now() - txStartedAt) / 1000));
          const modeTxt = voxArmed ? 'VOX TX' : (txLatched ? 'LIVE TX' : 'ON AIR');
          speakerEl.textContent = txTargetHandle
            ? `${modeTxt} → ${txTargetHandle} · ${secs}s`
            : `${modeTxt} · ${String(secs).padStart(2, '0')}s`;
        } else if (wxLoading) {
          speakerEl.textContent = 'WX Radio: Tuning NWS…';
        } else if (wxPlaying) {
          speakerEl.textContent = `WX Radio · ${wxStationLabel || 'NOAA Live'}`;
        } else if (liveTalkers.length > 1) {
          const first = liveTalkers[0].meta;
          speakerEl.textContent = `${first.handle} + ${liveTalkers.length - 1} talking`;
        } else if (activeRxMeta) {
          const dist = activeRxMeta.distanceText ? ` · ${activeRxMeta.distanceText}` : '';
          const tag = activeRxMeta.groupType === 'FAM' || activeRxMeta.groupType === 'CMP'
            ? `[${activeRxMeta.groupType}] `
            : '';
          speakerEl.textContent = `${tag}${activeRxMeta.handle}${dist}`;
        } else if (voxArmed) {
          speakerEl.textContent = micMuted ? 'VOX Muted' : 'VOX Armed · Speak to TX';
        } else if (state.muted) {
          speakerEl.textContent = 'CB Muted · Tap CH to unmute';
        } else if (replayRing.length) {
          speakerEl.textContent = `Last: ${replayRing[0].handle} · Tap ↺`;
        } else {
          speakerEl.textContent = navigator.onLine===false?'CB offline':
            !connectedFlags[slot]?'Connecting…':nearbyCounts[slot]===null?'Checking channel…':'Standby';
        }
      }

      const presence=$id('cbPublicStatus');
      if(presence){
        const count=nearbyCounts.pub;
        const message=navigator.onLine===false?'CB offline':
          !connectedFlags.pub?'Connecting to the public channel…':
          count===null?'Checking channel presence…':
          `${count} other ${count===1?'listener':'listeners'} on this channel ${state.rangeMi===0?'worldwide':'within '+state.rangeMi+' mi'}`;
        if(presence.textContent!==message)presence.textContent=message;
      }

      // Priority LEDs (NO green: FAM = Atlas Blue, CMP = Amber-Gold, WX = Alert Red)
      const famLed = $id('cbLedFam');
      const cmpLed = $id('cbLedCmp');
      const wxLed = $id('cbLedWx');
      const now = Date.now();

      if (famLed) {
        const joined = state.famGroup?.status === 'approved';
        const hasQueued = bgQueue.some(q => q.slot === 'fam');
        const pulsing = ledPulse.fam > now || pendingApprovals.fam.length > 0 || hasQueued;
        famLed.classList.toggle('ready', joined);
        famLed.classList.toggle('active', state.channel === 'FAM');
        famLed.classList.toggle('pulse', pulsing);
        famLed.title = hasQueued
          ? 'FAM: Buffered call waiting · Tap to hear & reply'
          : pendingApprovals.fam.length
            ? `FAM: ${pendingApprovals.fam.length} pending approval`
            : (joined ? 'Family channel · Tap to switch/reply' : 'Family channel · Tap to set up');
      }

      if (cmpLed) {
        const joined = state.cmpGroup?.status === 'approved';
        const hasQueued = bgQueue.some(q => q.slot === 'cmp');
        const pulsing = ledPulse.cmp > now || pendingApprovals.cmp.length > 0 || hasQueued;
        cmpLed.classList.toggle('ready', joined);
        cmpLed.classList.toggle('active', state.channel === 'CMP');
        cmpLed.classList.toggle('pulse', pulsing);
        cmpLed.title = hasQueued
          ? 'CMP: Buffered call waiting · Tap to hear & reply'
          : pendingApprovals.cmp.length
            ? `CMP: ${pendingApprovals.cmp.length} pending approval`
            : (joined ? 'Company channel · Tap to switch/reply' : 'Company channel · Tap to set up');
      }

      if (wxLed) {
        wxLed.classList.toggle('playing', wxPlaying || wxLoading);
        wxLed.classList.toggle('severe', wxState.level === 'severe');
        wxLed.classList.toggle('extreme', wxState.level === 'extreme');
        wxLed.classList.toggle('pulse', wxState.level === 'extreme' || wxState.level === 'severe');
        wxLed.title = wxPlaying
          ? 'WX Weather Radio playing · Tap to stop'
          : wxState.count
            ? `${wxState.count} active weather alert(s) · Tap to hear WX Radio`
            : 'Tap for Atlas NOAA Weather Radio';
      }

      const pttBtn = $id('cbPttBtn');
      if (pttBtn) {
        pttBtn.classList.toggle('tx-active', txActive);
        pttBtn.classList.toggle('vox-armed', voxArmed && !txActive);
        pttBtn.setAttribute('aria-pressed', String(txActive || voxArmed));
        pttBtn.textContent = txActive ? 'STOP' : (voxArmed ? 'VOX' : 'PTT');
      }
    }

    function clearLedPulse(slot) {
      if (slot !== 'fam' && slot !== 'cmp') return;
      ledPulse[slot] = 0;
      clearTimeout(ledPulseTimers[slot]);
      ledPulseTimers[slot] = null;
    }

    function flashLed(slot) {
      if (slot !== 'fam' && slot !== 'cmp') return;
      ledPulse[slot] = Date.now() + PRIORITY_FLASH_MS;
      clearTimeout(ledPulseTimers[slot]);
      ledPulseTimers[slot] = setTimeout(() => {
        ledPulse[slot] = 0;
        syncStripUi();
      }, PRIORITY_FLASH_MS + 100);
      syncStripUi();
    }

    // -------------------------------------------------------------------------
    // WebSocket management (multi-watch: public + FAM + CMP)
    // -------------------------------------------------------------------------
    function closeSocket(slot) {
      clearTimeout(reconnectTimers[slot]);
      reconnectTimers[slot] = null;
      connectedFlags[slot] = false;
      nearbyCounts[slot] = null;
      const ws = sockets[slot];
      sockets[slot] = null;
      if (ws) {
        try { ws.onclose = null; ws.close(); } catch {}
      }
      if (slot === 'cmp' || slot === 'fam') {
        groupPeers[slot] = [];
        groupOnlineIds[slot] = new Set();
        renderGroupPins();
      }
    }

    function sendPosPayload(ws, slot) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const gps = getGps?.();
      const payload = {
        type: 'pos',
        handle: state.handle,
        lat: gps?.lat ?? null,
        lon: gps?.lon ?? null,
        heading: Number.isFinite(gps?.heading) ? gps.heading : null,
        speedMph: Number.isFinite(gps?.speedMph) ? gps.speedMph : null,
      };
      if (slot === 'pub') payload.rangeMi = state.rangeMi;
      if (slot === 'cmp') payload.sharePin = Boolean(state.shareCmpPin);
      if (slot === 'fam') payload.sharePin = Boolean(state.shareFamPin);
      try { ws.send(JSON.stringify(payload)); } catch {}
    }

    function connectSlot(slot) {
      closeSocket(slot);
      if (!state.enabled||navigator.onLine===false) return;

      let url = '';
      if (slot === 'pub') {
        const pubCh = state.channel.startsWith('CH') ? state.channel : 'CH19';
        url = `${wsBase()}/ws/public/${encodeURIComponent(pubCh)}?clientId=${encodeURIComponent(state.userId)}&handle=${encodeURIComponent(state.handle)}`;
      } else if (slot === 'fam') {
        if (!state.famGroup || state.famGroup.status !== 'approved' || !state.famGroup.memberToken) return;
        url = `${wsBase()}/ws/private/${encodeURIComponent(state.famGroup.groupId)}?token=${encodeURIComponent(state.famGroup.memberToken)}&handle=${encodeURIComponent(state.handle)}`;
      } else if (slot === 'cmp') {
        if (!state.cmpGroup || state.cmpGroup.status !== 'approved' || !state.cmpGroup.memberToken) return;
        url = `${wsBase()}/ws/private/${encodeURIComponent(state.cmpGroup.groupId)}?token=${encodeURIComponent(state.cmpGroup.memberToken)}&handle=${encodeURIComponent(state.handle)}`;
      }
      if (!url) return;

      let ws;
      try {
        ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
      } catch {
        scheduleReconnect(slot);
        return;
      }
      sockets[slot] = ws;

      ws.onopen = () => {
        if (sockets[slot] !== ws) return;
        connectedFlags[slot] = true;
        if(slot==='pub')publicPresenceAt=Date.now();
        sendPosPayload(ws, slot);
        syncStripUi();
      };

      ws.onmessage = ev => {
        if (sockets[slot] !== ws) return;
        if (ev.data instanceof ArrayBuffer) {
          handleLiveRxFrame(slot, new Uint8Array(ev.data));
          return;
        }
        if (typeof ev.data !== 'string') return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        handleWsJson(slot, msg);
      };

      ws.onerror = () => {
        // onclose will handle reconnect
      };

      ws.onclose = () => {
        if (sockets[slot] !== ws) return;
        sockets[slot] = null;
        connectedFlags[slot] = false;
        nearbyCounts[slot] = null;
        syncStripUi();
        if (state.enabled) scheduleReconnect(slot);
      };
    }

    function scheduleReconnect(slot) {
      clearTimeout(reconnectTimers[slot]);
      reconnectTimers[slot] = setTimeout(() => {
        if (state.enabled) connectSlot(slot);
      }, 3500);
    }

    function syncConnections() {
      if (!state.enabled) {
        closeSocket('pub');
        closeSocket('fam');
        closeSocket('cmp');
        return;
      }
      if (!sockets.pub && state.channel.startsWith('CH')) connectSlot('pub');
      if (state.famGroup?.status === 'approved' && !sockets.fam) connectSlot('fam');
      if (state.cmpGroup?.status === 'approved' && !sockets.cmp) connectSlot('cmp');
      syncStripUi();
    }

    function handleWsJson(slot, msg) {
      if (!msg || !msg.type) return;
      switch (msg.type) {
        case 'presence': {
          if (slot === 'cmp' || slot === 'fam') {
            if (Array.isArray(msg.onlineIds)) groupOnlineIds[slot] = new Set(msg.onlineIds);
            const activeCount = Number.isFinite(Number(msg.onlineCount))
              ? Number(msg.onlineCount)
              : (Array.isArray(msg.onlineIds) ? msg.onlineIds.length + 1 : Number(msg.nearbyCount || 0) + 1);
            nearbyCounts[slot] = activeCount;
            if (Array.isArray(msg.peers)) {
              groupPeers[slot] = msg.peers;
              if (msg.pinVisibility) groupPinVisibility[slot] = msg.pinVisibility;
              renderGroupPins();
            }
            if ($id('cbRadioDialog')?.open && activeDialogTab === slot) renderDialog();
          } else {
            if(Number.isInteger(msg.nearbyCount)&&msg.nearbyCount>=0){
              nearbyCounts[slot]=msg.nearbyCount;
              publicPresenceAt=Date.now();
            }
          }
          syncStripUi();
          break;
        }
        case 'tx_busy': {
          if (txActive) stopTransmit(false);
          playRadioTone('busy');
          toast(`Channel busy: ${msg.by || 'another driver'} is transmitting`, true);
          break;
        }
        case 'driver_ping': {
          const pingSlot = msg.groupType === 'FAM' ? 'fam' : 'cmp';
          flashLed(pingSlot);
          playRadioTone(pingSlot === 'cmp' ? 'rx_break_cmp' : 'rx_break');
          toast(`${msg.groupType || 'CMP'}: ${msg.fromHandle || 'Driver'} is calling you`);
          break;
        }
        case 'kicked': {
          const kickedSlot = msg.groupType === 'FAM' ? 'fam' : 'cmp';
          clearRemovedGroup(kickedSlot, `You were removed from ${msg.groupType || kickedSlot.toUpperCase()}`);
          break;
        }
        case 'pong': {
          if (Number.isFinite(msg.clientTs)) {
            diag.wsRttMs = Math.max(1, Math.round(Date.now() - Number(msg.clientTs)));
          }
          break;
        }
        case 'rx_clash': {
          // v0.43: artificial clash interference removed; multiple drivers play cleanly & concurrently.
          break;
        }
        case 'rx_start': {
          const distText = Number.isFinite(msg.distanceMi)
            ? `${msg.distanceMi < 1 ? '<1' : Math.round(msg.distanceMi)} mi${msg.direction ? ' ' + msg.direction : ''}`
            : '';
          const key = `${slot}:${msg.slotId || 1}`;
          const prevRec = rxTalkers.get(key);
          if (prevRec?.scheduler) prevRec.scheduler.stop();
          const meta = {
            handle: msg.handle || 'Driver',
            targetHandle: msg.targetHandle || '',
            channelId: msg.channelId,
            channelLabel: msg.groupType === 'FAM' ? 'FAM' : msg.groupType === 'CMP' ? 'CMP' : formatChannelLabel(msg.channelId),
            groupType: msg.groupType || 'PUB',
            priority: msg.priority || (slot === 'pub' ? 5 : 4),
            distanceText: distText,
            slot,
            slotId: msg.slotId || 1,
          };
          const isTuned = isOnTunedChannel(meta);
          const isPrivate = meta.groupType === 'FAM' || meta.groupType === 'CMP';
          const busyNow = txActive || Boolean(activeRxMeta) || Boolean(replaySource);

          let livePlayback = false;
          if (!state.muted && ttsYieldingPriority !== 1) {
            if (isTuned) {
              livePlayback = true;
            } else if (isPrivate) {
              flashLed(slot);
              playRadioTone(slot === 'cmp' ? 'rx_break_cmp' : 'rx_break');
              const mode = state.bgCallMode || 'alert';
              if (mode === 'breakin') {
                livePlayback = !txActive;
              } else if (mode === 'queue') {
                // Live immediately when tuned channel is quiet; buffer cleanly if mid-call or transmitting
                livePlayback = !busyNow;
                if (!livePlayback) {
                  toast(`${meta.channelLabel}: ${meta.handle} calling (queued)`);
                }
              } else {
                // LED Alert Only: never interrupt; tap pulsing LED to hear & reply
                livePlayback = false;
                toast(`${meta.channelLabel}: ${meta.handle} calling — tap ${meta.channelLabel} LED`);
              }
            }
          }

          rxTalkers.set(key, {
            meta,
            scheduler: createRxScheduler(),
            chunks: [],
            sampleRate: ULAW_RATE,
            lastFrameAt: Date.now(),
            livePlayback,
          });
          if (livePlayback) {
            activeRxMeta = meta;
            notifyAndroidAudio('rx', meta.priority);
          }
          syncStripUi();
          break;
        }
        case 'rx_end': {
          const key = `${slot}:${msg.slotId || 1}`;
          const rec = rxTalkers.get(key);
          rxTalkers.delete(key);
          if (rec && rec.chunks.length) {
            const savedBurst = pushReplayBurst(replayRing, rec.meta, rec.chunks, rec.sampleRate || ULAW_RATE);
            if (savedBurst && !rec.livePlayback && (rec.meta.groupType === 'FAM' || rec.meta.groupType === 'CMP')) {
              // If this was a background FAM/CMP call that was buffered instead of played live, enqueue it
              enqueueBgCall(savedBurst);
            }
          }
          const anyLiveTalker = [...rxTalkers.values()].find(r => r.livePlayback);
          if (!anyLiveTalker) {
            clearTimeout(rxIdleTimer);
            rxIdleTimer = setTimeout(() => {
              const stillLive = [...rxTalkers.values()].find(r => r.livePlayback);
              if (!stillLive && !replaySource) {
                activeRxMeta = null;
                setNeedleAngle(0);
                if (!txActive) notifyAndroidAudio('idle', 5);
                if (rec?.livePlayback && !state.muted && !txActive) playSquelchTail();
                syncStripUi();
                if ((state.bgCallMode || 'queue') === 'queue' && bgQueue.length && !txActive) {
                  setTimeout(() => drainBgQueue(), 260);
                }
              }
            }, 220);
          } else {
            activeRxMeta = anyLiveTalker.meta;
            syncStripUi();
          }
          break;
        }
      }
    }

    function isOnTunedChannel(meta) {
      return (
        (meta.groupType === 'FAM' && state.channel === 'FAM') ||
        (meta.groupType === 'CMP' && state.channel === 'CMP') ||
        (meta.groupType === 'PUB' && state.channel === meta.channelId)
      );
    }

    function privateRank(groupType) {
      const top = state.privatePriority === 'CMP' ? 'CMP' : 'FAM';
      return groupType === top ? 0 : 1;
    }

    function enqueueBgCall(burst) {
      bgQueue.push(burst);
      bgQueue.sort((a, b) => privateRank(a.groupType) - privateRank(b.groupType) || a.ts - b.ts);
      if (bgQueue.length > 4) bgQueue.length = 4;
      flashLed(burst.slot);
      syncStripUi();
    }

    function playBufferedBurst(burst, onDone) {
      const ctx = ensureAudioCtx();
      const master = ensureRxMasterGain();
      if (!ctx || !master || !burst?.samples?.length) {
        onDone?.();
        return false;
      }
      if (replaySource) {
        try { replaySource.stop(); } catch {}
        replaySource = null;
      }
      const floatData = new Float32Array(burst.samples.length);
      for (let i = 0; i < burst.samples.length; i++) floatData[i] = ULAW_DECODE_TABLE[burst.samples[i]];
      const buf = ctx.createBuffer(1, floatData.length, burst.sampleRate || ULAW_RATE);
      buf.copyToChannel(floatData, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(master);
      replaySource = src;
      activeRxMeta = burst;
      notifyAndroidAudio('rx', burst.priority || 4);
      setNeedleAngle(0.55);
      syncStripUi();
      src.onended = () => {
        if (replaySource === src) {
          replaySource = null;
          activeRxMeta = null;
          setNeedleAngle(0);
          if (!txActive) notifyAndroidAudio('idle', 5);
          playSquelchTail();
          syncStripUi();
          onDone?.();
        }
      };
      src.start();
      return true;
    }

    function drainBgQueue(onlySlot = null) {
      if (state.muted || txActive || replaySource || ttsYieldingPriority === 1) return false;
      const liveNow = [...rxTalkers.values()].some(r => r.livePlayback);
      if (liveNow && !onlySlot) return false;
      const idx = onlySlot ? bgQueue.findIndex(b => b.slot === onlySlot) : 0;
      if (idx < 0 || !bgQueue.length) return false;
      const next = bgQueue.splice(idx, 1)[0];
      syncStripUi();
      return playBufferedBurst(next, () => {
        if ((state.bgCallMode || 'queue') === 'queue' && bgQueue.length && !txActive) {
          setTimeout(() => drainBgQueue(), 300);
        }
      });
    }

    function handleLiveRxFrame(slot, bytes) {
      if (!bytes || bytes.length < 5 || bytes[0] !== 0x01) return;
      const senderSlot = bytes[1];
      const rateHundreds = (bytes[2] << 8) | bytes[3];
      const sampleRate = rateHundreds >= 80 && rateHundreds <= 480 ? rateHundreds * 100 : ULAW_RATE;
      const payload = bytes.subarray(4);
      const key = `${slot}:${senderSlot}`;
      let rec = rxTalkers.get(key);
      if (!rec) {
        const meta = {
          handle: 'Driver',
          channelId: state.channel,
          channelLabel: formatChannelLabel(state.channel),
          groupType: slot === 'fam' ? 'FAM' : slot === 'cmp' ? 'CMP' : 'PUB',
          priority: slot === 'pub' ? 5 : 4,
          distanceText: '',
          slot,
          slotId: senderSlot,
        };
        rec = {
          meta,
          scheduler: createRxScheduler(),
          chunks: [],
          sampleRate,
          lastFrameAt: Date.now(),
          livePlayback: isOnTunedChannel(meta) && !state.muted && ttsYieldingPriority !== 1,
        };
        rxTalkers.set(key, rec);
      }
      rec.sampleRate = sampleRate;
      rec.lastFrameAt = Date.now();
      rec.chunks.push(new Uint8Array(payload));

      // If driver switched onto this channel mid-transmission, join live immediately!
      if (!rec.livePlayback && isOnTunedChannel(rec.meta) && !state.muted && ttsYieldingPriority !== 1) {
        rec.livePlayback = true;
      }
      if (!rec.livePlayback || state.muted || ttsYieldingPriority === 1) return;
      activeRxMeta = rec.meta;

      const ctx = ensureAudioCtx();
      const master = ensureRxMasterGain();
      if (!ctx || !master) return;
      diag.sampleRate = ctx.sampleRate || 0;

      const floatData = new Float32Array(payload.length);
      let sumSq = 0;
      for (let i = 0; i < payload.length; i++) {
        const v = ULAW_DECODE_TABLE[payload[i]];
        floatData[i] = v;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / payload.length);
      if (!txActive) setNeedleAngle(Math.min(1, rms * 4.0));

      const res = rec.scheduler.schedule(ctx, master, floatData, sampleRate, Date.now(), payload);
      const st = rec.scheduler.getStats();
      diag.rxJitterMs = st.jitterMs;
      if (res.event === 'underrun') diag.rxUnderruns++;
      if (res.event === 'reset') diag.rxResets++;
      if (res.reason === 'duplicate') diag.rxDuplicates++;
      syncStripUi();
    }

    function stopRxPlayback(preserveBackgroundBuffers = false) {
      clearTimeout(rxIdleTimer);
      if (replaySource) {
        try { replaySource.stop(); } catch {}
        replaySource = null;
      }
      if (preserveBackgroundBuffers) {
        for (const [k, rec] of rxTalkers.entries()) {
          if (rec.scheduler) rec.scheduler.stop();
          if (rec.meta.slot === 'fam' || rec.meta.slot === 'cmp') {
            rec.livePlayback = false;
          } else {
            rxTalkers.delete(k);
          }
        }
      } else {
        for (const rec of rxTalkers.values()) {
          if (rec.scheduler) rec.scheduler.stop();
        }
        rxTalkers.clear();
      }
      activeRxMeta = null;
      setNeedleAngle(0);
      if (!txActive) notifyAndroidAudio('idle', 5);
      syncStripUi();
    }

    function replayLast() {
      if (!replayRing.length) {
        toast('No recent CB transmission to replay');
        return false;
      }
      const last = replayRing[0];
      toast(`Replaying ${last.handle} (${last.channelLabel})`);
      return playBufferedBurst(last);
    }

    // -------------------------------------------------------------------------
    // Native Android Verified Mic Acquisition & Routing Helpers
    // -------------------------------------------------------------------------
    function acquireAndroidMicForTx(priority) {
      if (!window.isRouteWeatherAndroid) return Promise.resolve({ ok: true });
      if (window.AndroidRoute?.cbAcquireMic) {
        return new Promise(resolve => {
          const reqId = ++micAcquireSeq;
          const timer = setTimeout(() => {
            if (pendingMicAcquire?.reqId === reqId) {
              pendingMicAcquire = null;
              resolve({ ok: true, timedOut: true });
            }
          }, 800);
          pendingMicAcquire = {
            reqId,
            resolve: info => {
              clearTimeout(timer);
              resolve(info || { ok: true });
            },
          };
          try {
            window.AndroidRoute.cbAcquireMic(reqId, priority);
          } catch {
            clearTimeout(timer);
            pendingMicAcquire = null;
            resolve({ ok: true });
          }
        });
      }
      notifyAndroidAudio('tx', priority);
      return new Promise(r => setTimeout(() => r({ ok: true }), 140));
    }

    function refreshAndroidAudioDiag() {
      if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbGetAudioDiagnostics) {
        try {
          const parsed = JSON.parse(window.AndroidRoute.cbGetAudioDiagnostics());
          diag.audioDevices = parsed;
          if (parsed?.micState) diag.micState = parsed.micState;
        } catch {}
      }
      return diag.audioDevices;
    }

    function applyAndroidAudioRoute(route) {
      state.audioRoute = route || 'auto';
      saveState(state);
      if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbSetAudioRoute) {
        try { window.AndroidRoute.cbSetAudioRoute(state.audioRoute); } catch {}
      }
      refreshAndroidAudioDiag();
    }

    function syncAndroidHwPtt() {
      if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbSetHardwarePttConfig) {
        try {
          window.AndroidRoute.cbSetHardwarePttConfig(
            state.hwPttMode || 'off',
            Number(state.hwPttKeyCode) || 0,
            Boolean(state.hwPttHold)
          );
        } catch {}
      }
    }

    function baseVadThreshold() {
      return VAD_THRESHOLD_MAP[state.voxSensitivity] || VAD_THRESHOLD_MAP.medium;
    }

    function effectiveVadSilenceMs() {
      return Math.max(1000, Math.min(3000, Number(state.vadSilenceMs) || DEFAULT_VAD_SILENCE_MS));
    }

    // -------------------------------------------------------------------------
    // Half-Duplex TX (PTT Hold + Quick-Tap Latch + Voice Command + Adaptive VAD)
    // -------------------------------------------------------------------------
    async function startTransmit({ latched = false, targetHandle = '', fromVox = false } = {}) {
      if (!state.enabled) setEnabled(true);
      if (txActive || txStarting) return true;
      if (micMuted) {
        toast('Microphone is muted — say "Router, unmute microphone"', true);
        playRadioTone('tx_fail');
        return false;
      }
      if (ttsYieldingPriority === 1) {
        toast('Weather alert active — wait before transmitting', true);
        playRadioTone('busy');
        return false;
      }
      const slot = currentSlot();
      if (slot === 'fam' && state.famGroup?.status !== 'approved') {
        openDialog('fam');
        toast('Join or create a Family channel first', true);
        return false;
      }
      if (slot === 'cmp' && state.cmpGroup?.status !== 'approved') {
        openDialog('cmp');
        toast('Join or create a Company channel first', true);
        return false;
      }
      const ws = sockets[slot];
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        connectSlot(slot);
        playRadioTone('tx_fail');
        toast('Connecting to CB channel… try again in a second', true);
        return false;
      }

      txStarting = true;
      try {
        // Suspend Sherpa wake-word engine + duck YouTube before grabbing mic (preserve any background FAM/CMP buffers!)
        stopRxPlayback(true);
        if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbHasMicPermission && !window.AndroidRoute.cbHasMicPermission()) {
          window.atlasCbMicPermission = granted => {
            window.atlasCbMicPermission = null;
            if (granted) toast('Microphone enabled — tap PTT again to transmit');
            else toast('Microphone permission denied in Android', true);
          };
          window.AndroidRoute.cbEnsureMicPermission?.();
          toast('Allow Microphone permission to transmit');
          return false;
        }

        const acq = await acquireAndroidMicForTx(currentPriority());
        if (acq && acq.ok === false) {
          playRadioTone('tx_fail');
          toast(acq.reason || 'Microphone busy in another app', true);
          return false;
        }

        // Verify WS is still open after async mic handoff
        if (sockets[slot] !== ws || ws.readyState !== WebSocket.OPEN) {
          notifyAndroidAudio('idle', 5);
          playRadioTone('tx_fail');
          toast('CB connection interrupted — try again', true);
          return false;
        }

        if (!navigator.mediaDevices?.getUserMedia) {
          notifyAndroidAudio('idle', 5);
          playRadioTone('tx_fail');
          toast('Microphone unavailable in this browser', true);
          return false;
        }

        let stream;
        if (fromVox && voxStream && voxStream.active) {
          stream = voxStream;
        } else {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
                channelCount: 1,
              },
            });
          } catch (err) {
            notifyAndroidAudio('idle', 5);
            playRadioTone('tx_fail');
            const name = err?.name || '';
            if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
              if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbEnsureMicPermission) {
                window.AndroidRoute.cbEnsureMicPermission();
              }
              toast('Microphone permission needed to transmit', true);
            } else {
              toast(`Mic unavailable (${name || 'busy'}) — try again`, true);
            }
            return false;
          }
        }

        const ctx = ensureAudioCtx();
        if (!ctx) {
          if (stream !== voxStream) stream.getTracks().forEach(t => t.stop());
          notifyAndroidAudio('idle', 5);
          playRadioTone('tx_fail');
          toast('Web Audio unavailable on this device', true);
          return false;
        }
        diag.sampleRate = ctx.sampleRate || 0;
        refreshAndroidAudioDiag();

        if (pttPendingStop && !latched && !fromVox) {
          pttPendingStop = false;
          pttPendingLatch = false;
          if (stream !== voxStream) stream.getTracks().forEach(t => t.stop());
          notifyAndroidAudio('idle', 5);
          return false;
        }
        const shouldLatch = Boolean(latched || fromVox || pttPendingLatch);
        pttPendingLatch = false;
        pttPendingStop = false;

        txStream = stream;
        txActive = true;
        txLatched = shouldLatch;
        txHasSpoken = Boolean(fromVox);
        txTargetHandle = targetHandle || '';
        txStartedAt = Date.now();
        txLastVoiceAt = Date.now();
        txNoiseFloor = fromVox ? voxNoiseFloor : 0.004;
        txSpeechPeak = 0;
        txChunks = [];
        diag.txClipped = false;

        playRadioTone('tx_start');
        try {
          ws.send(JSON.stringify({
            type: 'tx_start',
            codec: 'ulaw-12k',
            targetHandle: txTargetHandle,
          }));
        } catch {}

        // Live anti-aliased 12 kHz µ-law streaming capture (80 ms frames) + adaptive VAD
        const srcNode = ctx.createMediaStreamSource(stream);
        const procNode = ctx.createScriptProcessor(2048, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0; // Prevents mic loopback echo on local speaker
        txSourceNode = srcNode;
        txProcNode = procNode;
        txSilentGain = silentGain;

        const resampler = createTxResampler(ctx.sampleRate, ULAW_RATE);
        const rateHundreds = Math.round(ULAW_RATE / 100);
        const frameBuf = new Uint8Array(4 + TX_FRAME_SAMPLES);
        frameBuf[0] = 0x01;
        frameBuf[1] = 0x00;
        frameBuf[2] = (rateHundreds >> 8) & 0xff;
        frameBuf[3] = rateHundreds & 0xff;
        let frameIdx = 4;

        const flushFrame = () => {
          if (frameIdx <= 4) return;
          // Retain encoded outgoing µ-law payload locally in memory for Say Again / needle-tap replay
          txChunks.push(frameBuf.slice(4, frameIdx));
          const activeWs = sockets[slot];
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            if (activeWs.bufferedAmount > WS_BACKPRESSURE_LIMIT) {
              diag.txDroppedFrames++;
            } else {
              try { activeWs.send(frameBuf.slice(0, frameIdx).buffer); } catch {}
            }
          }
          frameIdx = 4;
        };
        txFlushFn = flushFrame;

        // If triggered from VOX, prepend the 320ms circular pre-roll buffer so first syllable is never clipped
        if (fromVox && voxPreroll && voxPrerollCount > 0) {
          const total = Math.min(voxPrerollCount, VOX_PREROLL_SAMPLES);
          const startIdx = (voxPrerollHead - total + VOX_PREROLL_SAMPLES) % VOX_PREROLL_SAMPLES;
          for (let i = 0; i < total; i++) {
            frameBuf[frameIdx++] = voxPreroll[(startIdx + i) % VOX_PREROLL_SAMPLES];
            if (frameIdx >= frameBuf.length) flushFrame();
          }
          voxPrerollCount = 0;
        }

        const baseThresh = baseVadThreshold();
        const silenceMs = effectiveVadSilenceMs();

        procNode.onaudioprocess = ev => {
          if (!txActive) return;
          const input = ev.inputBuffer.getChannelData(0);
          const metrics = resampler.process(input, byte => {
            frameBuf[frameIdx++] = byte;
            if (frameIdx >= frameBuf.length) flushFrame();
          });

          diag.txRms = metrics.rms;
          diag.txPeak = metrics.peak;
          if (metrics.clipped > 2) diag.txClipped = true;
          setNeedleAngle(Math.min(1, metrics.rms * 4.2));

          const now = Date.now();
          // Speech-peak-relative + rolling noise floor threshold so Android AGC silence boost never holds TX open
          if (metrics.rms < txNoiseFloor) {
            txNoiseFloor = txNoiseFloor * 0.8 + metrics.rms * 0.2;
          }
          const peakFloor = txHasSpoken ? Math.min(0.055, txSpeechPeak * 0.24) : 0;
          const adaptiveThresh = Math.max(baseThresh, Math.min(0.065, txNoiseFloor * 2.1), peakFloor);
          if (metrics.rms >= adaptiveThresh) {
            // Ignore the brief tx_start chime bleed during the first 220ms
            if ((now - txStartedAt) > 220 || fromVox) {
              txHasSpoken = true;
              txLastVoiceAt = now;
              if (metrics.rms > txSpeechPeak) txSpeechPeak = metrics.rms;
              else txSpeechPeak = txSpeechPeak * 0.992 + metrics.rms * 0.008;
            }
          } else {
            txNoiseFloor = txNoiseFloor * 0.94 + metrics.rms * 0.06;
            if (txLatched) {
              if (txHasSpoken && (now - txStartedAt) > VAD_MIN_SPEECH_MS && (now - txLastVoiceAt) > silenceMs) {
                flushFrame();
                stopTransmit(true);
                return;
              }
              if (!txHasSpoken && (now - txStartedAt) > VAD_INITIAL_WAIT_MS) {
                flushFrame();
                stopTransmit(true);
                return;
              }
            } else if ((now - txLastVoiceAt) > 6500) {
              // Dead-key protection: auto-unkey if mic is completely silent for 6.5s
              flushFrame();
              toast('Auto-unkeyed after silence');
              stopTransmit(true);
              return;
            }
          }
        };

        srcNode.connect(procNode);
        procNode.connect(silentGain);
        silentGain.connect(ctx.destination);

        clearTimeout(txTimer);
        txTimer = setTimeout(() => {
          if (txActive) {
            toast('30s transmit limit reached — standby');
            stopTransmit(true);
          }
        }, MAX_TX_MS);

        clearInterval(txTickTimer);
        txTickTimer = setInterval(syncStripUi, 500);
        syncStripUi();
        return true;
      } finally {
        txStarting = false;
      }
    }

    function stopTransmit(withRoger = true) {
      if (!txActive) return;
      const slot = currentSlot();
      // Flush final encoded audio frame before ending transmission
      if (txFlushFn) {
        try { txFlushFn(); } catch {}
        txFlushFn = null;
      }
      if (txChunks.length) {
        const outgoingChunks = txChunks;
        txChunks = [];
        pushReplayBurst(replayRing, {
          handle: state.handle || 'You',
          channelId: state.channel,
          channelLabel: formatChannelLabel(state.channel),
          groupType: slot === 'fam' ? 'FAM' : slot === 'cmp' ? 'CMP' : 'PUB',
          priority: currentPriority(),
          distanceText: 'TX',
          slot,
          isSelfTx: true,
        }, outgoingChunks, ULAW_RATE);
      }
      txActive = false;
      txLatched = false;
      txHasSpoken = false;
      txTargetHandle = '';
      clearTimeout(txTimer);
      clearInterval(txTickTimer);

      if (txProcNode) {
        try { txProcNode.onaudioprocess = null; txProcNode.disconnect(); } catch {}
        txProcNode = null;
      }
      if (txSourceNode) {
        try { txSourceNode.disconnect(); } catch {}
        txSourceNode = null;
      }
      if (txSilentGain) {
        try { txSilentGain.disconnect(); } catch {}
        txSilentGain = null;
      }
      if (txStream) {
        if (txStream !== voxStream) {
          txStream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        }
        txStream = null;
      }

      const ws = sockets[slot];
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'tx_end' })); } catch {}
      }

      setNeedleAngle(0);
      if (!voxArmed) {
        notifyAndroidAudio('idle', 5);
      }
      if (withRoger) {
        // Delay roger beep slightly so Android finishes restoring MODE_NORMAL after getUserMedia teardown
        setTimeout(() => playRadioTone('roger'), window.isRouteWeatherAndroid ? 110 : 0);
      }
      syncStripUi();
      if ((state.bgCallMode || 'queue') === 'queue' && bgQueue.length) {
        setTimeout(() => drainBgQueue(), 320);
      }
    }

    // -------------------------------------------------------------------------
    // Optional Continuous Hands-Free Mode (VOX) — Explicit Opt-In Only
    // -------------------------------------------------------------------------
    async function armVox() {
      if (voxArmed || voxArming) return true;
      if (!state.enabled) setEnabled(true);
      if (micMuted) {
        toast('Unmute microphone before enabling hands-free CB', true);
        return false;
      }
      const slot = currentSlot();
      const ws = sockets[slot];
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        connectSlot(slot);
        toast('Connecting to CB channel… try arming VOX again in a second', true);
        return false;
      }
      voxArming = true;
      try {
        if (window.isRouteWeatherAndroid && window.AndroidRoute?.cbHasMicPermission && !window.AndroidRoute.cbHasMicPermission()) {
          window.AndroidRoute.cbEnsureMicPermission?.();
          toast('Allow Microphone permission for hands-free CB');
          return false;
        }
        const acq = await acquireAndroidMicForTx(currentPriority());
        if (acq && acq.ok === false) {
          toast(acq.reason || 'Microphone busy in another app', true);
          return false;
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          notifyAndroidAudio('idle', 5);
          toast('Microphone unavailable', true);
          return false;
        }
        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            },
          });
        } catch (err) {
          notifyAndroidAudio('idle', 5);
          toast(`VOX mic unavailable (${err?.name || 'busy'})`, true);
          return false;
        }
        const ctx = ensureAudioCtx();
        if (!ctx) {
          stream.getTracks().forEach(t => t.stop());
          notifyAndroidAudio('idle', 5);
          return false;
        }
        voxStream = stream;
        voxPreroll = new Uint8Array(VOX_PREROLL_SAMPLES);
        voxPrerollHead = 0;
        voxPrerollCount = 0;
        voxNoiseFloor = 0.005;
        voxResampler = createTxResampler(ctx.sampleRate, ULAW_RATE);
        const srcNode = ctx.createMediaStreamSource(stream);
        const procNode = ctx.createScriptProcessor(2048, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        voxSourceNode = srcNode;
        voxProcNode = procNode;
        voxSilentGain = silentGain;
        voxArmed = true;

        let speechFrames = 0;
        procNode.onaudioprocess = ev => {
          if (!voxArmed || txActive || txStarting || micMuted) {
            speechFrames = 0;
            return;
          }
          // Do not self-trigger on incoming CB RX, replay, or TTS/WX announcements
          const rxBusy = Boolean(activeRxMeta || replaySource || ttsYieldingPriority > 0 || wxPlaying);
          const input = ev.inputBuffer.getChannelData(0);
          const metrics = voxResampler.process(input, byte => {
            voxPreroll[voxPrerollHead] = byte;
            voxPrerollHead = (voxPrerollHead + 1) % VOX_PREROLL_SAMPLES;
            if (voxPrerollCount < VOX_PREROLL_SAMPLES) voxPrerollCount++;
          });
          diag.txRms = metrics.rms;
          diag.txPeak = metrics.peak;
          if (rxBusy) {
            speechFrames = 0;
            return;
          }
          const thresh = Math.max(baseVadThreshold() * 1.15, Math.min(0.075, voxNoiseFloor * 2.5));
          if (metrics.rms >= thresh) {
            speechFrames++;
            if (speechFrames >= 2) {
              speechFrames = 0;
              void startTransmit({ latched: true, fromVox: true });
            }
          } else {
            speechFrames = 0;
            voxNoiseFloor = voxNoiseFloor * 0.96 + metrics.rms * 0.04;
          }
        };

        srcNode.connect(procNode);
        procNode.connect(silentGain);
        silentGain.connect(ctx.destination);
        playRadioTone('tx_start');
        toast('Hands-free VOX armed — speak to transmit');
        syncStripUi();
        return true;
      } finally {
        voxArming = false;
      }
    }

    function disarmVox(reason = '') {
      if (txActive) stopTransmit(false);
      if (!voxArmed && !voxStream) return;
      voxArmed = false;
      if (voxProcNode) {
        try { voxProcNode.onaudioprocess = null; voxProcNode.disconnect(); } catch {}
        voxProcNode = null;
      }
      if (voxSourceNode) {
        try { voxSourceNode.disconnect(); } catch {}
        voxSourceNode = null;
      }
      if (voxSilentGain) {
        try { voxSilentGain.disconnect(); } catch {}
        voxSilentGain = null;
      }
      if (voxStream) {
        voxStream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        voxStream = null;
      }
      voxPreroll = null;
      voxPrerollCount = 0;
      notifyAndroidAudio('idle', 5);
      if (reason) toast(reason);
      syncStripUi();
    }

    function setVoxEnabled(enabled) {
      if (enabled) {
        state.txMode = 'vox';
        saveState(state);
        return armVox();
      }
      disarmVox('Hands-free CB disabled');
      return true;
    }

    function setMicMuted(muted) {
      micMuted = Boolean(muted);
      if (micMuted && txActive) stopTransmit(false);
      toast(micMuted ? 'CB microphone muted' : 'CB microphone unmuted');
      syncStripUi();
      return true;
    }

    function handleExternalMicInterrupt(reason = 'another app') {
      const wasActive = txActive || voxArmed;
      if (txActive) stopTransmit(false);
      if (voxArmed) disarmVox('');
      if (wasActive) {
        playRadioTone('tx_fail');
        toast(`CB mic released for ${reason} — tap PTT to re-enable`, true);
      }
      diag.micState = 'external_interrupted';
      syncStripUi();
    }

    function handleHardwarePtt(action, keyCode = 0, keyName = '') {
      if (diag.hwLearning) {
        if (action === 'down' || action === 'toggle') {
          diag.hwLearning = false;
          state.hwPttMode = 'custom';
          state.hwPttKeyCode = Number(keyCode) || 0;
          saveState(state);
          syncAndroidHwPtt();
          toast(`Assigned hardware button: ${keyName || ('Key ' + keyCode)}`);
          if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
        }
        return true;
      }
      if (!state.enabled) return false;
      if (action === 'down' && state.hwPttHold) {
        if (!txActive) void startTransmit({ latched: false });
        return true;
      }
      if (action === 'up' && state.hwPttHold) {
        if (txActive) stopTransmit(true);
        return true;
      }
      // Toggle-to-transmit (with automatic silence release) or VOX arm/disarm
      if (action === 'toggle' || action === 'down') {
        if (state.txMode === 'vox') {
          if (voxArmed) disarmVox('Hands-free VOX disarmed');
          else void armVox();
        } else if (txActive) {
          stopTransmit(true);
        } else {
          void startTransmit({ latched: true });
        }
        return true;
      }
      return false;
    }

    // -------------------------------------------------------------------------
    // Mandatory Self-Testing: Local Mic Loopback & Private Cloudflare Echo Test
    // -------------------------------------------------------------------------
    async function captureEncodedSample(durationMs = 3200, onFrame = null) {
      if (txActive) stopTransmit(false);
      if (voxArmed) disarmVox('');
      stopRxPlayback(true);
      const acq = await acquireAndroidMicForTx(currentPriority());
      if (acq && acq.ok === false) throw new Error(acq.reason || 'Mic busy in another app');
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone unavailable');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      const ctx = ensureAudioCtx();
      if (!ctx) {
        stream.getTracks().forEach(t => t.stop());
        notifyAndroidAudio('idle', 5);
        throw new Error('Web Audio unavailable');
      }
      diag.sampleRate = ctx.sampleRate || 0;
      const srcNode = ctx.createMediaStreamSource(stream);
      const procNode = ctx.createScriptProcessor(2048, 1, 1);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;

      const resampler = createTxResampler(ctx.sampleRate, ULAW_RATE);
      const rateHundreds = Math.round(ULAW_RATE / 100);
      const frames = [];
      let frameBuf = new Uint8Array(4 + TX_FRAME_SAMPLES);
      frameBuf[0] = 0x01; frameBuf[1] = 0x01;
      frameBuf[2] = (rateHundreds >> 8) & 0xff; frameBuf[3] = rateHundreds & 0xff;
      let frameIdx = 4;
      let maxPeak = 0;
      let rmsSum = 0;
      let rmsCount = 0;
      let clippedSamples = 0;

      const pushFrame = () => {
        if (frameIdx <= 4) return;
        const copy = frameBuf.slice(0, frameIdx);
        frames.push(copy);
        if (onFrame) onFrame(copy);
        frameIdx = 4;
      };

      procNode.onaudioprocess = ev => {
        const input = ev.inputBuffer.getChannelData(0);
        const m = resampler.process(input, b => {
          frameBuf[frameIdx++] = b;
          if (frameIdx >= frameBuf.length) pushFrame();
        });
        if (m.peak > maxPeak) maxPeak = m.peak;
        rmsSum += m.rms;
        rmsCount++;
        clippedSamples += m.clipped;
        diag.txPeak = m.peak;
        diag.txRms = m.rms;
        diag.txClipped = clippedSamples > 4;
      };

      srcNode.connect(procNode);
      procNode.connect(silentGain);
      silentGain.connect(ctx.destination);

      await new Promise(r => setTimeout(r, durationMs));
      pushFrame();

      try { procNode.onaudioprocess = null; procNode.disconnect(); } catch {}
      try { srcNode.disconnect(); } catch {}
      try { silentGain.disconnect(); } catch {}
      stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
      notifyAndroidAudio('idle', 5);
      // Allow Android audio router to restore normal/A2DP playback before replaying sample
      if (window.isRouteWeatherAndroid) await new Promise(r => setTimeout(r, 260));

      return {
        frames,
        sampleRate: ctx.sampleRate,
        avgRms: rmsCount ? rmsSum / rmsCount : 0,
        maxPeak,
        clippedSamples,
      };
    }

    function playEncodedFrames(frames, onComplete) {
      const ctx = ensureAudioCtx();
      const master = ensureRxMasterGain();
      if (!ctx || !master || !frames.length) {
        onComplete?.();
        return;
      }
      // Decode and concatenate all frames into ONE seamless AudioBuffer so self-test playback
      // never triggers live jitter-scheduler resets or frame-boundary gaps.
      let sampleRate = ULAW_RATE;
      const decodedChunks = [];
      let totalSamples = 0;
      for (const frame of frames) {
        const hasHeader = frame.length > 4 && frame[0] === 0x01;
        const payload = hasHeader ? frame.subarray(4) : frame;
        if (hasHeader) {
          const rateH = (frame[2] << 8) | frame[3];
          if (rateH >= 80 && rateH <= 480) sampleRate = rateH * 100;
        }
        const floats = decodeUlawBuffer(payload);
        decodedChunks.push(floats);
        totalSamples += floats.length;
      }
      if (!totalSamples) {
        onComplete?.();
        return;
      }
      const merged = new Float32Array(totalSamples);
      let off = 0;
      for (const chunk of decodedChunks) {
        merged.set(chunk, off);
        off += chunk.length;
      }
      const buf = ctx.createBuffer(1, merged.length, sampleRate);
      buf.copyToChannel(merged, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(master);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { src.disconnect(); } catch {}
        onComplete?.();
      };
      const fallbackTimer = setTimeout(finish, Math.ceil((merged.length / sampleRate) * 1000) + 500);
      src.onended = () => {
        clearTimeout(fallbackTimer);
        finish();
      };
      src.start();
    }

    async function runLocalLoopbackTest() {
      if (diag.testRunning) return;
      diag.testRunning = true;
      diag.lastTestSummary = 'Recording 3s private local loopback… speak now!';
      if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
      toast('Local loopback: speak for 3 seconds…');
      try {
        const cap = await captureEncodedSample(3000);
        const levelHint = cap.maxPeak < 0.015 ? 'Very quiet mic' : cap.clippedSamples > 8 ? 'Clipping detected' : 'Good mic level';
        diag.lastTestSummary = `Local loopback playing (${cap.frames.length} frames @ ${cap.sampleRate}→12kHz · Peak ${(cap.maxPeak * 100).toFixed(0)}% · ${levelHint})`;
        if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
        await new Promise(resolve => playEncodedFrames(cap.frames, resolve));
        diag.lastTestSummary = `Local OK: ${cap.frames.length} frames, ${cap.sampleRate}Hz→12kHz µ-law, Peak ${(cap.maxPeak * 100).toFixed(0)}%, ${levelHint}`;
      } catch (err) {
        diag.lastTestSummary = `Local test failed: ${err?.message || err}`;
      } finally {
        diag.testRunning = false;
        refreshAndroidAudioDiag();
        if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
      }
    }

    async function runServerRoundTripTest() {
      if (diag.testRunning) return;
      diag.testRunning = true;
      diag.lastTestSummary = 'Connecting private Cloudflare echo test…';
      if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
      let echoWs = null;
      try {
        const echoUrl = `${wsBase()}/ws/echo`;
        const wsOpen = await new Promise(resolve => {
          let settled = false;
          const timer = setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, 3000);
          try {
            echoWs = new WebSocket(echoUrl);
            echoWs.binaryType = 'arraybuffer';
            echoWs.onopen = () => {
              if (!settled) { settled = true; clearTimeout(timer); resolve(true); }
            };
            echoWs.onerror = () => {
              if (!settled) { settled = true; clearTimeout(timer); resolve(false); }
            };
            echoWs.onclose = () => {
              if (!settled) { settled = true; clearTimeout(timer); resolve(false); }
            };
          } catch {
            clearTimeout(timer);
            resolve(false);
          }
        });

        if (!wsOpen || !echoWs || echoWs.readyState !== WebSocket.OPEN) {
          // Graceful fallback if production Cloudflare worker hasn't been deployed with /ws/echo yet
          diag.lastTestSummary = 'Production server /ws/echo not yet deployed — running private WS ping + local codec loopback…';
          if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
          const activeWs = sockets[currentSlot()];
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            try { activeWs.send(JSON.stringify({ type: 'ping', ts: Date.now() })); } catch {}
          }
          const cap = await captureEncodedSample(3000);
          await new Promise(resolve => playEncodedFrames(cap.frames, resolve));
          diag.lastTestSummary = `Local fallback OK (${cap.frames.length} frames, RTT ${diag.wsRttMs ?? '—'}ms). Deploy v0.43 atlas-radio worker to enable live /ws/echo.`;
          return;
        }

        const returnedFrames = [];
        const sentTimes = [];
        const rttSamples = [];
        echoWs.onmessage = ev => {
          if (ev.data instanceof ArrayBuffer) {
            const idx = returnedFrames.length;
            if (sentTimes[idx]) rttSamples.push(Date.now() - sentTimes[idx]);
            returnedFrames.push(new Uint8Array(ev.data));
          }
        };

        echoWs.send(JSON.stringify({ type: 'echo_start' }));
        toast('Server round-trip: speak for 3 seconds (private — not broadcast)…');
        diag.lastTestSummary = 'Recording & streaming 3s private Cloudflare round-trip…';
        if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();

        const cap = await captureEncodedSample(3000, frame => {
          if (echoWs && echoWs.readyState === WebSocket.OPEN) {
            sentTimes.push(Date.now());
            try { echoWs.send(frame.buffer); } catch {}
          }
        });
        try { echoWs.send(JSON.stringify({ type: 'echo_end' })); } catch {}
        await new Promise(r => setTimeout(r, 450));
        try { echoWs.close(); } catch {}

        const avgRtt = rttSamples.length
          ? Math.round(rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length)
          : (diag.wsRttMs ?? 0);
        if (avgRtt > 0) diag.wsRttMs = avgRtt;

        if (!returnedFrames.length) {
          diag.lastTestSummary = `Server echo returned 0/${cap.frames.length} frames (check connection or worker version).`;
          return;
        }
        diag.lastTestSummary = `Playing ${returnedFrames.length}/${cap.frames.length} echoed frames (RTT ${avgRtt}ms)…`;
        if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
        await new Promise(resolve => playEncodedFrames(returnedFrames, resolve));
        const lossPct = cap.frames.length ? Math.max(0, Math.round((1 - returnedFrames.length / cap.frames.length) * 100)) : 0;
        diag.lastTestSummary = `Server Round-Trip OK: ${returnedFrames.length}/${cap.frames.length} frames (${lossPct}% loss, RTT ${avgRtt}ms, Peak ${(cap.maxPeak * 100).toFixed(0)}%)`;
      } catch (err) {
        diag.lastTestSummary = `Server test failed: ${err?.message || err}`;
      } finally {
        try { echoWs?.close(); } catch {}
        diag.testRunning = false;
        refreshAndroidAudioDiag();
        if ($id('cbRadioDialog')?.open && activeDialogTab === 'settings') renderDialog();
      }
    }

    // -------------------------------------------------------------------------
    // Live Fleet (CMP amber) & Family (FAM green) Dots on Route Atlas Map
    // Shown ONLY when CMP or FAM is the active/highlighted channel
    // -------------------------------------------------------------------------
    function renderGroupPins() {
      if (!map || !peerLayerGroup) return;
      const activeSlot = state.channel === 'CMP' ? 'cmp' : state.channel === 'FAM' ? 'fam' : null;
      const grp = activeSlot === 'cmp' ? state.cmpGroup : activeSlot === 'fam' ? state.famGroup : null;
      const peers = activeSlot ? (groupPeers[activeSlot] || []) : [];

      if (!state.enabled || !activeSlot || grp?.status !== 'approved' || !peers.length) {
        peerLayerGroup.clearLayers();
        peerMarkers.clear();
        if (map.hasLayer(peerLayerGroup)) map.removeLayer(peerLayerGroup);
        return;
      }
      if (!map.hasLayer(peerLayerGroup)) peerLayerGroup.addTo(map);
      const myGps = getGps?.();
      const activeIds = new Set();
      const isFam = activeSlot === 'fam';
      const chLabel = isFam ? 'FAM' : 'CMP';
      const dotCls = isFam ? 'fam' : 'cmp';

      for (const peer of peers) {
        if (!Number.isFinite(peer.lat) || !Number.isFinite(peer.lon)) continue;
        const markerKey = `${activeSlot}:${peer.clientId}`;
        activeIds.add(markerKey);
        const hasHeading = Number.isFinite(peer.heading);
        const heading = hasHeading ? Math.round(peer.heading) : 0;
        const isOfflinePin = peer.online === false;
        const speedTxt = isOfflinePin
          ? 'Last known location'
          : (Number.isFinite(peer.speedMph) && peer.speedMph >= 2 ? `${Math.round(peer.speedMph)} mph` : 'Stopped');
        const distMi = myGps ? haversineMiles(myGps.lat, myGps.lon, peer.lat, peer.lon) : null;
        const distTxt = distMi !== null ? `${distMi < 1 ? '<1' : Math.round(distMi)} mi away` : '';
        const ageSec = peer.updatedAt ? Math.max(0, Math.round((Date.now() - peer.updatedAt) / 1000)) : null;
        const ageTxt = ageSec !== null
          ? (ageSec < 60 ? `${ageSec}s ago` : ageSec < 3600 ? `${Math.round(ageSec / 60)}m ago` : `${Math.round(ageSec / 3600)}h ago`)
          : '';
        const roleTag = peer.role === 'owner' ? 'Owner' : peer.role === 'manager' ? 'Manager' : (isFam ? 'Family' : 'Driver');

        const icon = L.divIcon({
          className: 'cb-truck-pin',
          iconSize: [34, 34],
          iconAnchor: [17, 14],
          html: `<div class="cb-truck-badge" style="${isOfflinePin ? 'opacity:0.72' : ''}">
            ${hasHeading && !isOfflinePin ? `<div class="cb-truck-arrow ${dotCls}" style="transform:rotate(${heading}deg)">▲</div>` : ''}
            <div class="cb-truck-dot ${dotCls}"></div>
            <span class="cb-truck-name ${dotCls}">${escHtml(peer.handle)}</span>
          </div>`,
        });

        const popupHtml = `<div class="cb-truck-popup">
          <strong>${escHtml(peer.handle)} <small style="font-weight:500">(${escHtml(roleTag)})</small></strong>
          <small>${chLabel} · ${escHtml(speedTxt)}${distTxt ? ' · ' + escHtml(distTxt) : ''}${ageTxt ? ' · ' + escHtml(ageTxt) : ''}</small>
          <div class="cb-pin-actions">
            <button type="button" class="cb-pin-radio-btn" data-slot="${activeSlot}" data-client-id="${escHtml(peer.clientId)}" data-handle="${escHtml(peer.handle)}">📻 Call ${chLabel}</button>
            <button type="button" class="cb-pin-route-btn" data-slot="${activeSlot}" data-client-id="${escHtml(peer.clientId)}" data-handle="${escHtml(peer.handle)}" data-lat="${peer.lat}" data-lon="${peer.lon}">🧭 Route</button>
          </div>
        </div>`;

        let marker = peerMarkers.get(markerKey);
        if (marker) {
          marker.setLatLng([peer.lat, peer.lon]);
          marker.setIcon(icon);
          marker.setPopupContent(popupHtml);
        } else {
          marker = L.marker([peer.lat, peer.lon], { icon, zIndexOffset: 420 });
          marker.bindPopup(popupHtml, { maxWidth: 250, className: 'awareness-popup' });
          marker.addTo(peerLayerGroup);
          peerMarkers.set(markerKey, marker);
        }
      }

      for (const [id, marker] of peerMarkers.entries()) {
        if (!activeIds.has(id)) {
          peerLayerGroup.removeLayer(marker);
          peerMarkers.delete(id);
        }
      }
    }

    function waitForSlotOpen(slot, timeoutMs = 2500) {
      const existing = sockets[slot];
      if (existing && existing.readyState === WebSocket.OPEN) return Promise.resolve(existing);
      if (!existing || existing.readyState === WebSocket.CLOSED || existing.readyState === WebSocket.CLOSING) {
        connectSlot(slot);
      }
      return new Promise(resolve => {
        const start = Date.now();
        const check = () => {
          const ws = sockets[slot];
          if (ws && ws.readyState === WebSocket.OPEN) { resolve(ws); return; }
          if (Date.now() - start >= timeoutMs) { resolve(null); return; }
          setTimeout(check, 80);
        };
        check();
      });
    }

    async function callGroupPeer(slot, targetClientId, targetHandle) {
      const ch = slot === 'fam' ? 'FAM' : 'CMP';
      if (state.channel !== ch) setChannel(ch);
      const ws = await waitForSlotOpen(slot, 2500);
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'ping_driver', targetClientId })); } catch {}
      }
      toast(`Calling ${targetHandle} on ${ch}…`);
      startTransmit({ latched: true, targetHandle });
    }

    function locateGroupPeer(slot, clientId) {
      const peers = groupPeers[slot] || [];
      const peer = peers.find(p => p.clientId === clientId && Number.isFinite(p.lat) && Number.isFinite(p.lon));
      if (!peer) {
        toast('That member is not sharing a live pin right now', true);
        return false;
      }
      const ch = slot === 'fam' ? 'FAM' : 'CMP';
      if (state.channel !== ch) setChannel(ch);
      $id('cbRadioDialog')?.close();
      if (map) {
        const targetZoom = Math.max(map.getZoom ? map.getZoom() : 13, 14);
        if (typeof map.flyTo === 'function') map.flyTo([peer.lat, peer.lon], targetZoom, { duration: 0.7 });
        else if (typeof map.setView === 'function') map.setView([peer.lat, peer.lon], targetZoom);
        setTimeout(() => {
          const marker = peerMarkers.get(`${slot}:${peer.clientId}`);
          if (marker) marker.openPopup();
        }, 350);
      }
      return true;
    }

    function fitAllGroupPeers(slot) {
      const peers = (groupPeers[slot] || []).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
      if (!peers.length) {
        toast('No other pins visible on the map right now', true);
        return false;
      }
      const ch = slot === 'fam' ? 'FAM' : 'CMP';
      if (state.channel !== ch) setChannel(ch);
      $id('cbRadioDialog')?.close();
      if (map && typeof map.fitBounds === 'function') {
        const pts = peers.map(p => [p.lat, p.lon]);
        const myGps = getGps?.();
        if (myGps && Number.isFinite(myGps.lat) && Number.isFinite(myGps.lon)) {
          pts.push([myGps.lat, myGps.lon]);
        }
        map.fitBounds(pts, { padding: [56, 56], maxZoom: 14 });
      }
      return true;
    }

    function clearRemovedGroup(slot, reason) {
      closeSocket(slot);
      if (slot === 'fam') state.famGroup = null; else state.cmpGroup = null;
      pendingApprovals[slot] = [];
      groupMembers[slot] = [];
      groupPeers[slot] = [];
      groupMyRole[slot] = '';
      if (state.channel === slot.toUpperCase()) state.channel = 'CH19';
      saveState(state);
      syncConnections();
      renderGroupPins();
      if ($id('cbRadioDialog')?.open) renderDialog();
      if (reason) toast(reason, true);
    }

    // -------------------------------------------------------------------------
    // Private Group REST API (FAM & CMP invite-code + 1-tap approval)
    // -------------------------------------------------------------------------
    async function apiJson(path, options = {}) {
      const res = await fetch(serverBase() + path, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return data;
    }

    async function createPrivateGroup(type, name) {
      const data = await apiJson('/api/groups/create', {
        method: 'POST',
        body: JSON.stringify({ type, name, userId: state.userId, handle: state.handle }),
      });
      if (type === 'FAM') state.famGroup = data;
      else state.cmpGroup = data;
      saveState(state);
      connectSlot(type.toLowerCase());
      renderDialog();
      toast(`${type} group created: ${data.inviteCode}`);
      return data;
    }

    async function joinPrivateGroup(type, inviteCode) {
      const data = await apiJson('/api/groups/join', {
        method: 'POST',
        body: JSON.stringify({ inviteCode: inviteCode.trim().toUpperCase(), userId: state.userId, handle: state.handle }),
      });
      if (data.type !== type) {
        // Store under the group's actual type so FAM code goes to FAM and CMP code goes to CMP
        if (data.type === 'FAM') state.famGroup = data;
        else state.cmpGroup = data;
      } else {
        if (type === 'FAM') state.famGroup = data;
        else state.cmpGroup = data;
      }
      saveState(state);
      if (data.status === 'approved') {
        connectSlot(data.type.toLowerCase());
        toast(`Joined ${data.type}: ${data.name}`);
      } else {
        toast(`Join request sent for ${data.name} — waiting for owner approval`);
      }
      renderDialog();
      return data;
    }

    async function pollGroupStatusAndApprovals() {
      if (!state.enabled) return;
      for (const slot of ['fam', 'cmp']) {
        const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
        if (!grp) continue;
        try {
          if (grp.status === 'pending') {
            const st = await apiJson(`/api/groups/status?groupId=${encodeURIComponent(grp.groupId)}&userId=${encodeURIComponent(state.userId)}`);
            if (st.status === 'approved' && st.memberToken) {
              const updated = { ...grp, ...st };
              if (slot === 'fam') state.famGroup = updated; else state.cmpGroup = updated;
              saveState(state);
              connectSlot(slot);
              flashLed(slot);
              toast(`Approved for ${updated.type}: ${updated.name}!`);
              renderDialog();
            } else if (st.status === 'rejected') {
              if (slot === 'fam') state.famGroup = null; else state.cmpGroup = null;
              saveState(state);
              toast(`Join request declined for ${grp.name}`, true);
              renderDialog();
            }
          } else if (grp.status === 'approved' && grp.memberToken) {
            const info = await apiJson(`/api/groups/pending?groupId=${encodeURIComponent(grp.groupId)}&token=${encodeURIComponent(grp.memberToken)}`);
            const prevCount = pendingApprovals[slot].length;
            pendingApprovals[slot] = Array.isArray(info.pending) ? info.pending : [];
            groupMembers[slot] = Array.isArray(info.approved) ? info.approved : [];
            if (info.pinVisibility) groupPinVisibility[slot] = info.pinVisibility;
            if (info.myRole) groupMyRole[slot] = info.myRole;
            if (pendingApprovals[slot].length > prevCount) {
              flashLed(slot);
              toast(`${grp.type}: New join request awaiting your 1-tap approval`);
            }
            syncStripUi();
            if ($id('cbRadioDialog')?.open) renderDialog();
          }
        } catch (err) {
          if (err?.status === 401 || err?.status === 403) {
            clearRemovedGroup(slot, `You are no longer a member of ${grp.type}`);
          }
        }
      }
    }

    async function decideApproval(slot, targetUserId, approve) {
      const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
      if (!grp?.memberToken) return;
      try {
        await apiJson('/api/groups/approve', {
          method: 'POST',
          body: JSON.stringify({
            groupId: grp.groupId,
            token: grp.memberToken,
            targetUserId,
            approve,
          }),
        });
        toast(approve ? 'Driver approved!' : 'Request declined');
        await pollGroupStatusAndApprovals();
        renderDialog();
      } catch (err) {
        toast(err.message || 'Approval failed', true);
      }
    }

    async function leaveGroup(slot) {
      const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
      if (!grp) return;
      try {
        if (grp.memberToken) {
          await apiJson('/api/groups/leave', {
            method: 'POST',
            body: JSON.stringify({ groupId: grp.groupId, token: grp.memberToken }),
          });
        }
      } catch {}
      closeSocket(slot);
      if (slot === 'fam') state.famGroup = null; else state.cmpGroup = null;
      pendingApprovals[slot] = [];
      groupMembers[slot] = [];
      if (state.channel === slot.toUpperCase()) state.channel = 'CH19';
      saveState(state);
      syncConnections();
      renderDialog();
      toast(`Left ${slot.toUpperCase()} group`);
    }

    // -------------------------------------------------------------------------
    // Public API Controls
    // -------------------------------------------------------------------------
    function setEnabled(next) {
      state.enabled = Boolean(next);
      saveState(state);
      if (!state.enabled) {
        if (voxArmed) disarmVox('');
        stopTransmit(false);
        txChunks = [];
        replayRing = [];
        stopRxPlayback();
        syncConnections();
        renderGroupPins();
        syncStripUi();
        return;
      }
      syncStripUi();
      syncConnections();
      pollGroupStatusAndApprovals();
    }

    function setChannel(raw) {
      const norm = normalizeChannelId(raw);
      if (!norm) return false;
      if (txActive) stopTransmit(false);
      if (voxArmed) disarmVox('Hands-free VOX disarmed on channel change');
      state.channel = norm;
      if (norm.startsWith('CH') && norm !== 'CH17' && norm !== 'CH19') {
        state.lastCustomChannel = norm;
      }
      saveState(state);
      if (!state.enabled) setEnabled(true);
      if (norm.startsWith('CH')) {
        clearLedPulse('fam');
        clearLedPulse('cmp');
        connectSlot('pub');
        // Ensure background FAM/CMP monitors stay connected while on public/side channels
        if (state.famGroup?.status === 'approved' && (!sockets.fam || sockets.fam.readyState !== WebSocket.OPEN)) connectSlot('fam');
        if (state.cmpGroup?.status === 'approved' && (!sockets.cmp || sockets.cmp.readyState !== WebSocket.OPEN)) connectSlot('cmp');
      } else if (norm === 'FAM') {
        clearLedPulse('fam');
        if (state.famGroup?.status === 'approved') {
          if (!sockets.fam || (sockets.fam.readyState !== WebSocket.OPEN && sockets.fam.readyState !== WebSocket.CONNECTING)) {
            connectSlot('fam');
          }
        } else {
          openDialog('fam');
        }
      } else if (norm === 'CMP') {
        clearLedPulse('cmp');
        if (state.cmpGroup?.status === 'approved') {
          if (!sockets.cmp || (sockets.cmp.readyState !== WebSocket.OPEN && sockets.cmp.readyState !== WebSocket.CONNECTING)) {
            connectSlot('cmp');
          }
        } else {
          openDialog('cmp');
        }
      }
      syncStripUi();
      renderGroupPins();
      if ($id('cbRadioDialog')?.open) renderDialog();
      return true;
    }

    function setRange(miles) {
      const n = Number(miles);
      if (!Number.isFinite(n) || n < 0) return false;
      state.rangeMi = n === 0 ? 0 : Math.min(500, Math.max(1, Math.round(n)));
      saveState(state);
      if (sockets.pub) sendPosPayload(sockets.pub, 'pub');
      syncStripUi();
      renderGroupPins();
      if ($id('cbRadioDialog')?.open) renderDialog();
      return true;
    }

    function setMuted(muted) {
      state.muted = Boolean(muted);
      saveState(state);
      if (state.muted) stopRxPlayback();
      syncStripUi();
      if ($id('cbRadioDialog')?.open) renderDialog();
    }

    function updateWxStatus(impacts) {
      const list = Array.isArray(impacts) ? impacts : [];
      const hasExtreme = list.some(i => i?.alert?.level === 'extreme');
      wxState = {
        count: list.length,
        level: hasExtreme ? 'extreme' : (list.length ? 'severe' : 'none'),
      };
      syncStripUi();
    }

    function setWxInterrupt(enabled) {
      state.wxInterrupt = Boolean(enabled);
      saveState(state);
      onWxInterruptChanged?.(state.wxInterrupt);
      if ($id('cbRadioDialog')?.open) renderDialog();
      return state.wxInterrupt;
    }

    function stopWxRadio() {
      wxLoading = false;
      if (!wxPlaying) { syncStripUi(); return; }
      wxPlaying = false;
      try { window.atlasAudio?.stop?.(window.atlasAudio.PRIORITY.EMERGENCY); } catch {}
      playSquelchTail();
      syncStripUi();
    }

    async function fetchNwsWeatherRadioScript(lat, lon) {
      const fetcher = window.routeProviderFetch || window.fetch;
      const headers = { Accept: 'application/geo+json, application/json' };
      const ptRes = await fetcher(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, { headers });
      if (!ptRes.ok) throw new Error('NWS point lookup failed');
      const pt = await ptRes.json();
      const rel = pt?.properties?.relativeLocation?.properties;
      const city = rel?.city || '';
      const st = rel?.state || '';
      const label = [city, st].filter(Boolean).join(', ') || 'your area';

      const parts = [`Atlas Weather Radio for ${label}.`];

      // Lead with any active NWS Severe / Extreme alerts impacting truck or route
      const impacts = typeof getWxImpacts === 'function' ? (getWxImpacts() || []) : [];
      if (impacts.length) {
        const top = impacts[0];
        const scopeWord = top.scope === 'here' ? 'in your current area' : top.scope === 'nearby' ? 'nearby' : 'ahead on your route';
        parts.push(`Active weather alert ${scopeWord}: ${top.alert.event}.`);
        if (top.alert.headline && top.alert.headline !== top.alert.event) {
          parts.push(top.alert.headline.slice(0, 140) + '.');
        }
      }

      // Fetch live station observation + local NWS forecast in parallel
      const stationsUrl = pt?.properties?.observationStations;
      const forecastUrl = pt?.properties?.forecast;
      const [obsText, fcText] = await Promise.all([
        (async () => {
          if (!stationsUrl) return '';
          try {
            const sRes = await fetcher(stationsUrl, { headers });
            if (!sRes.ok) return '';
            const sJson = await sRes.json();
            const firstId = sJson?.features?.[0]?.id;
            if (!firstId) return '';
            const oRes = await fetcher(`${firstId}/observations/latest`, { headers });
            if (!oRes.ok) return '';
            const o = (await oRes.json())?.properties;
            if (!o) return '';
            const bits = [];
            if (Number.isFinite(o.temperature?.value)) {
              bits.push(`${Math.round(o.temperature.value * 9 / 5 + 32)} degrees`);
            }
            if (o.textDescription) bits.push(o.textDescription.toLowerCase());
            if (Number.isFinite(o.windSpeed?.value) && o.windSpeed.value > 0) {
              const mph = Math.round(o.windSpeed.value * 0.621371);
              const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
              const dir = Number.isFinite(o.windDirection?.value) ? dirs[Math.round(((o.windDirection.value % 360) / 45)) % 8] + ' ' : '';
              bits.push(`wind ${dir}at ${mph} miles per hour`);
            }
            if (Number.isFinite(o.windGust?.value) && o.windGust.value > 0) {
              bits.push(`gusting to ${Math.round(o.windGust.value * 0.621371)}`);
            }
            if (Number.isFinite(o.visibility?.value) && o.visibility.value < 16000) {
              const visMi = Math.max(0.25, Math.round((o.visibility.value / 1609.34) * 4) / 4);
              bits.push(`visibility ${visMi} miles`);
            }
            return bits.length ? `Currently ${bits.join(', ')}.` : '';
          } catch { return ''; }
        })(),
        (async () => {
          if (!forecastUrl) return '';
          try {
            const fRes = await fetcher(forecastUrl, { headers });
            if (!fRes.ok) return '';
            const periods = (await fRes.json())?.properties?.periods || [];
            return periods.slice(0, 2).map(p => `${p.name}: ${p.shortForecast}, ${p.isDaytime ? 'high' : 'low'} near ${p.temperature}.`).join(' ');
          } catch { return ''; }
        })(),
      ]);

      if (obsText) parts.push(obsText);
      if (fcText) parts.push(fcText);
      if (!impacts.length) parts.push('No severe trucker weather alerts active.');
      return { label, script: parts.join(' ').slice(0, 580) };
    }

    async function toggleWxRadio() {
      if (wxPlaying || wxLoading) {
        stopWxRadio();
        return;
      }
      if (!state.enabled) setEnabled(true);
      const gps = getGps?.();
      const center = map?.getCenter?.();
      const lat = Number.isFinite(gps?.lat) ? gps.lat : center?.lat;
      const lon = Number.isFinite(gps?.lon) ? gps.lon : center?.lng;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        toast('Waiting for location for WX Weather Radio', true);
        return;
      }
      playRadioTone(wxState.count ? 'wx_alert' : 'tx_start');
      wxLoading = true;
      syncStripUi();
      try {
        let result;
        const cacheFresh = wxCache && (Date.now() - wxCache.ts < 180_000)
          && haversineMiles(lat, lon, wxCache.lat, wxCache.lon) < 10;
        if (cacheFresh) {
          result = wxCache;
        } else {
          const fetched = await fetchNwsWeatherRadioScript(lat, lon);
          wxCache = { lat, lon, ts: Date.now(), ...fetched };
          result = wxCache;
        }
        if (!wxLoading) return; // user cancelled while fetching
        wxLoading = false;
        wxPlaying = true;
        wxStationLabel = result.label;
        syncStripUi();
        if (window.atlasAudio?.speak) {
          window.atlasAudio.speak(result.script, {
            priority: window.atlasAudio.PRIORITY.VOICE_CMD,
            key: 'wx-radio:' + Date.now(),
            interrupt: true,
            pauseMedia: false,
          });
        } else {
          wxPlaying = false;
          syncStripUi();
          toast(result.script);
        }
      } catch {
        wxLoading = false;
        wxPlaying = false;
        syncStripUi();
        toast('Could not reach NOAA NWS right now', true);
      }
    }

    function onAtlasAudioEvent(event, priority) {
      if (event === 'start' && priority <= 2) {
        ttsYieldingPriority = priority;
        if (priority === 1 && txActive) {
          stopTransmit(false);
          toast('TX yielded for emergency weather alert', true);
        }
        if (priority === 1) {
          stopRxPlayback();
        } else if (rxMasterGain) {
          rxMasterGain.gain.value = 0.22;
        }
      } else if (event === 'done' || event === 'error' || event === 'idle') {
        ttsYieldingPriority = 0;
        if (wxPlaying && (event === 'done' || event === 'error' || event === 'idle')) {
          wxPlaying = false;
          playSquelchTail();
          syncStripUi();
        }
        if (rxMasterGain) rxMasterGain.gain.value = 1.0;
      }
    }

    // -------------------------------------------------------------------------
    // Dialog UI Rendering
    // -------------------------------------------------------------------------
    function openDialog(tab = 'channels') {
      activeDialogTab = tab;
      const dlg = $id('cbRadioDialog');
      if (!dlg) return;
      renderDialog();
      if (!dlg.open) dlg.showModal();
    }

    function renderGroupTab(slot) {
      const type = slot.toUpperCase();
      const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
      const label = type === 'FAM' ? 'Family' : 'Company Fleet';

      if (!grp) {
        return `
          <p class="cb-help">Private ${label} channel with invite-code &amp; 1-tap owner approval.${type === 'CMP' ? ' Includes live fleet truck pins directly on the Route Atlas map.' : ''}</p>
          <div class="cb-card">
            <h3>Create ${label} Channel</h3>
            <div class="cb-stack">
              <input id="cbNewGroupName" type="text" maxlength="40" placeholder="${type === 'FAM' ? 'e.g. Smith Family' : 'e.g. Sierra Freight'}">
              <button type="button" id="cbCreateGroupBtn" class="primary">Create ${label} Channel</button>
            </div>
          </div>
          <div class="cb-card">
            <h3>Join with Invite Code</h3>
            <div class="cb-stack">
              <input id="cbJoinCodeInput" type="text" maxlength="16" placeholder="${type}-XXXXXX" autocapitalize="characters">
              <button type="button" id="cbJoinGroupBtn">Request Join</button>
            </div>
          </div>
        `;
      }

      if (grp.status === 'pending') {
        return `
          <div class="cb-card">
            <h3>${escHtml(grp.name)} (${type})</h3>
            <p class="cb-help">Invite code <strong>${escHtml(grp.inviteCode)}</strong> — waiting for the owner to tap Approve…</p>
            <div class="cb-actions-2">
              <button type="button" id="cbCheckApprovalBtn">Check Status</button>
              <button type="button" id="cbLeaveGroupBtn">Cancel Request</button>
            </div>
          </div>
        `;
      }

      const pending = pendingApprovals[slot] || [];
      const members = groupMembers[slot] || [];
      const pendingHtml = pending.length
        ? `<div class="cb-card cb-pending-card">
            <h3>Pending Approvals (${pending.length})</h3>
            ${pending.map(p => `
              <div class="cb-member-row">
                <span>${escHtml(p.handle)}</span>
                <div class="cb-row-tight">
                  <button type="button" class="cb-approve-btn primary" data-uid="${escHtml(p.user_id)}">Approve</button>
                  <button type="button" class="cb-deny-btn" data-uid="${escHtml(p.user_id)}">Deny</button>
                </div>
              </div>
            `).join('')}
          </div>`
        : '';

      const peers = groupPeers[slot] || [];
      const onlineSet = groupOnlineIds[slot] || new Set();
      const peerById = new Map(peers.map(p => [p.clientId, p]));
      const myGps = getGps?.();
      const shareChecked = type === 'CMP' ? state.shareCmpPin : state.shareFamPin;
      const myRole = groupMyRole[slot] || grp.role || 'member';
      const isOwner = myRole === 'owner';
      const isManager = myRole === 'manager';
      const vis = type === 'CMP' && groupPinVisibility[slot] === 'managers' ? 'managers' : 'all';
      const pinLabel = type === 'CMP'
        ? `Share my truck pin on map (${peers.length} other truck${peers.length === 1 ? '' : 's'} visible)`
        : `Share my green pin on FAM map (${peers.length} other member${peers.length === 1 ? '' : 's'} visible)`;
      const sharePinHtml = `<label class="cb-toggle-row"><input type="checkbox" id="cbSharePinChk" ${shareChecked ? 'checked' : ''}> ${pinLabel}</label>`;
      const ownerVisHtml = type === 'CMP'
        ? (isOwner
          ? `<div class="cb-stack" style="margin-top:6px">
              <label for="cbPinVisSelect" class="cb-muted">Who can see CMP pins on the map</label>
              <select id="cbPinVisSelect">
                <option value="all" ${vis === 'all' ? 'selected' : ''}>All approved fleet members</option>
                <option value="managers" ${vis === 'managers' ? 'selected' : ''}>Owner &amp; Managers only</option>
              </select>
            </div>`
          : (vis === 'managers' ? `<small class="cb-muted">Pin visibility is set to Owner &amp; Managers only (CB voice still connects all coworkers).</small>` : ''))
        : '';
      const fitAllBtnHtml = peers.length
        ? `<button type="button" id="cbFitAllPinsBtn" style="margin-top:6px;width:100%">🗺 Fit All on Map (${peers.length})</button>`
        : '';

      return `
        <div class="cb-card">
          <div class="cb-row-between">
            <div>
              <h3>${escHtml(grp.name)}</h3>
              <small class="cb-muted">Invite Code: <strong id="cbInviteCodeVal">${escHtml(grp.inviteCode)}</strong> · Global Range</small>
            </div>
            <button type="button" id="cbCopyCodeBtn">Copy Code</button>
          </div>
          ${sharePinHtml}
          ${ownerVisHtml}
          ${fitAllBtnHtml}
          <div class="cb-actions-2" style="margin-top:8px">
            <button type="button" id="cbTuneGroupBtn" class="primary">Tune to ${type}</button>
            <button type="button" id="cbLeaveGroupBtn">Leave</button>
          </div>
        </div>
        ${pendingHtml}
        <div class="cb-card">
          <h3>Approved Members (${members.length || 1})</h3>
          <div class="cb-member-list">
            ${(members.length ? members : [{ handle: state.handle, role: grp.role, user_id: state.userId }]).map(m => {
              const isSelf = m.user_id && m.user_id === state.userId;
              const isOnline = isSelf ? connectedFlags[slot] : onlineSet.has(m.user_id);
              const peer = m.user_id ? peerById.get(m.user_id) : null;
              const distMi = peer && myGps && Number.isFinite(peer.lat) && Number.isFinite(peer.lon)
                ? haversineMiles(myGps.lat, myGps.lon, peer.lat, peer.lon)
                : null;
              const distTag = distMi !== null ? ` <small class="cb-muted">· ${distMi < 1 ? '<1' : Math.round(distMi)} mi</small>` : '';
              const statusDot = isOnline
                ? `<span title="Online" style="color:#4ade80;margin-right:4px">●</span>`
                : `<span title="Offline" style="color:#64748b;margin-right:4px">○</span>`;
              const callBtn = !isSelf && isOnline && m.user_id
                ? `<button type="button" class="cb-call-member-btn" data-uid="${escHtml(m.user_id)}" data-handle="${escHtml(m.handle)}" title="Call ${escHtml(m.handle)} on ${type}" style="min-height:30px;padding:2px 8px;font-size:12px">📻 Call</button>`
                : '';
              const locateBtn = peer && Number.isFinite(peer.lat) && Number.isFinite(peer.lon)
                ? `<button type="button" class="cb-locate-btn" data-uid="${escHtml(m.user_id)}" title="Zoom to ${escHtml(m.handle)} on map" style="min-height:30px;padding:2px 8px;font-size:12px">📍</button>`
                : '';
              const roleBtn = isOwner && m.role !== 'owner' && m.user_id
                ? `<button type="button" class="cb-role-btn" data-uid="${escHtml(m.user_id)}" data-next-role="${m.role === 'manager' ? 'member' : 'manager'}" style="min-height:30px;padding:2px 7px;font-size:11px">${m.role === 'manager' ? '★ Mgr' : 'Make Mgr'}</button>`
                : `<small class="cb-muted">${escHtml(m.role)}</small>`;
              const canRemove = m.user_id && m.user_id !== state.userId && (
                (isOwner && m.role !== 'owner') ||
                (isManager && m.role === 'member')
              );
              const removeBtn = canRemove
                ? `<button type="button" class="cb-remove-btn" data-uid="${escHtml(m.user_id)}" data-handle="${escHtml(m.handle)}" title="Remove ${escHtml(m.handle)}" style="min-height:30px;padding:2px 8px;font-size:11px;color:#fca5a5;border-color:rgba(248,113,113,0.45)">✕</button>`
                : '';
              return `<div class="cb-member-row">
                <span>${statusDot}${escHtml(m.handle)}${distTag}</span>
                <div class="cb-row-tight">${callBtn}${locateBtn}${roleBtn}${removeBtn}</div>
              </div>`;
            }).join('')}
          </div>
        </div>
      `;
    }

    function renderDialog() {
      const body = $id('cbDialogBody');
      if (!body) return;
      document.querySelectorAll('#cbDialogTabs button').forEach(b => {
        b.classList.toggle('active', b.dataset.cbtab === activeDialogTab);
      });

      if (activeDialogTab === 'channels') {
        const customVal = state.channel.startsWith('CH') && state.channel !== 'CH17' && state.channel !== 'CH19'
          ? state.channel.slice(2)
          : (state.lastCustomChannel ? state.lastCustomChannel.slice(2) : '');
        const lastCustomChip = state.lastCustomChannel
          ? `<button type="button" class="cb-pill ${state.channel === state.lastCustomChannel ? 'active' : ''}" data-ch="${escHtml(state.lastCustomChannel)}" style="margin-top:8px">Side Channel: ${escHtml(formatChannelLabel(state.lastCustomChannel))}<small>Tap to jump back</small></button>`
          : '';
        body.innerHTML = `
          <div class="cb-section-title">Channel</div>
          <div class="cb-grid-4">
            <button type="button" class="cb-pill ${state.channel === 'CH17' ? 'active' : ''}" data-ch="CH17">CH 17<small>I-5 / West</small></button>
            <button type="button" class="cb-pill ${state.channel === 'CH19' ? 'active' : ''}" data-ch="CH19">CH 19<small>Interstate</small></button>
            <button type="button" class="cb-pill cb-pill-fam ${state.channel === 'FAM' ? 'active' : ''}" data-ch="FAM">FAM<small>${state.famGroup?.status === 'approved' ? 'Connected' : 'Setup'}</small></button>
            <button type="button" class="cb-pill cb-pill-cmp ${state.channel === 'CMP' ? 'active' : ''}" data-ch="CMP">CMP<small>${state.cmpGroup?.status === 'approved' ? 'Connected' : 'Setup'}</small></button>
          </div>
          ${lastCustomChip}
          <div class="cb-row" style="margin-top:8px">
            <input id="cbCustomChanInput" type="number" min="1" max="999" placeholder="Custom CH # (1–999)" value="${escHtml(customVal)}">
            <button type="button" id="cbCustomChanBtn">Tune #</button>
          </div>
          <div class="cb-section-title" style="margin-top:10px">Reception Range (Public Channels)</div>
          <p id="cbPublicStatus" class="cb-help" aria-live="polite"></p>
          <div class="cb-grid-4">
            ${[10, 30, 100, 0].map(r => `
              <button type="button" class="cb-pill ${state.rangeMi === r ? 'active' : ''}" data-range="${r}">${r === 0 ? 'Global' : r + ' mi'}</button>
            `).join('')}
          </div>
          <div class="cb-actions-2" style="margin-top:10px">
            <button type="button" id="cbMuteToggleBtn">${state.muted ? '🔇 Unmute CB' : '🔊 Mute / Squelch'}</button>
            <button type="button" id="cbReplayBtn" ${replayRing.length ? '' : 'disabled'}>↺ Say Again (${replayRing.length})</button>
          </div>
        `;
        syncStripUi();
        body.querySelectorAll('[data-ch]').forEach(btn => {
          btn.onclick = () => setChannel(btn.dataset.ch);
        });
        body.querySelectorAll('[data-range]').forEach(btn => {
          btn.onclick = () => setRange(Number(btn.dataset.range));
        });
        const customBtn = $id('cbCustomChanBtn');
        if (customBtn) {
          customBtn.onclick = () => {
            const val = $id('cbCustomChanInput')?.value;
            if (!setChannel(val)) toast('Enter a channel number from 1 to 999', true);
          };
        }
        if ($id('cbMuteToggleBtn')) $id('cbMuteToggleBtn').onclick = () => setMuted(!state.muted);
        if ($id('cbReplayBtn')) $id('cbReplayBtn').onclick = () => replayLast();
        return;
      }

      if (activeDialogTab === 'fam' || activeDialogTab === 'cmp') {
        const slot = activeDialogTab;
        const type = slot.toUpperCase();
        body.innerHTML = renderGroupTab(slot);
        if ($id('cbCreateGroupBtn')) {
          $id('cbCreateGroupBtn').onclick = async () => {
            const name = $id('cbNewGroupName')?.value.trim() || (type === 'FAM' ? 'My Family' : 'My Fleet');
            try { await createPrivateGroup(type, name); } catch (e) { toast(e.message, true); }
          };
        }
        if ($id('cbJoinGroupBtn')) {
          $id('cbJoinGroupBtn').onclick = async () => {
            const code = $id('cbJoinCodeInput')?.value.trim();
            if (!code) { toast('Enter an invite code', true); return; }
            try { await joinPrivateGroup(type, code); } catch (e) { toast(e.message, true); }
          };
        }
        if ($id('cbCheckApprovalBtn')) $id('cbCheckApprovalBtn').onclick = () => pollGroupStatusAndApprovals();
        if ($id('cbLeaveGroupBtn')) $id('cbLeaveGroupBtn').onclick = () => leaveGroup(slot);
        if ($id('cbTuneGroupBtn')) $id('cbTuneGroupBtn').onclick = () => { setChannel(type); $id('cbRadioDialog')?.close(); };
        if ($id('cbCopyCodeBtn')) {
          $id('cbCopyCodeBtn').onclick = () => {
            const code = $id('cbInviteCodeVal')?.textContent || '';
            navigator.clipboard?.writeText(code).then(() => toast('Invite code copied: ' + code)).catch(() => toast(code));
          };
        }
        if ($id('cbSharePinChk')) {
          $id('cbSharePinChk').onchange = e => {
            if (slot === 'cmp') state.shareCmpPin = Boolean(e.target.checked);
            else state.shareFamPin = Boolean(e.target.checked);
            saveState(state);
            if (sockets[slot]) sendPosPayload(sockets[slot], slot);
          };
        }
        if ($id('cbPinVisSelect')) {
          $id('cbPinVisSelect').onchange = async e => {
            const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
            if (!grp?.memberToken) return;
            const pinVisibility = e.target.value === 'managers' ? 'managers' : 'all';
            try {
              await apiJson('/api/groups/pin-visibility', {
                method: 'POST',
                body: JSON.stringify({ groupId: grp.groupId, token: grp.memberToken, pinVisibility }),
              });
              groupPinVisibility[slot] = pinVisibility;
              if (sockets[slot]?.readyState === WebSocket.OPEN) {
                sockets[slot].send(JSON.stringify({ type: 'update_policy', pinVisibility }));
              }
              toast(pinVisibility === 'managers' ? `${type} pins: Managers only` : `${type} pins: All members`);
            } catch (err) { toast(err.message, true); }
          };
        }
        if ($id('cbFitAllPinsBtn')) {
          $id('cbFitAllPinsBtn').onclick = () => fitAllGroupPeers(slot);
        }
        body.querySelectorAll('.cb-call-member-btn').forEach(b => {
          b.onclick = () => {
            $id('cbRadioDialog')?.close();
            callGroupPeer(slot, b.dataset.uid, b.dataset.handle || 'Driver');
          };
        });
        body.querySelectorAll('.cb-locate-btn').forEach(b => {
          b.onclick = () => locateGroupPeer(slot, b.dataset.uid);
        });
        body.querySelectorAll('.cb-role-btn').forEach(b => {
          b.onclick = async () => {
            const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
            if (!grp?.memberToken) return;
            const targetUserId = b.dataset.uid;
            const role = b.dataset.nextRole === 'manager' ? 'manager' : 'member';
            try {
              await apiJson('/api/groups/set-role', {
                method: 'POST',
                body: JSON.stringify({ groupId: grp.groupId, token: grp.memberToken, targetUserId, role }),
              });
              if (sockets[slot]?.readyState === WebSocket.OPEN) {
                sockets[slot].send(JSON.stringify({ type: 'update_policy', targetClientId: targetUserId, role }));
              }
              toast(role === 'manager' ? 'Promoted to Manager' : 'Changed to Driver/Member');
              await pollGroupStatusAndApprovals();
              renderDialog();
            } catch (err) { toast(err.message, true); }
          };
        });
        body.querySelectorAll('.cb-remove-btn').forEach(b => {
          b.onclick = async () => {
            const grp = slot === 'fam' ? state.famGroup : state.cmpGroup;
            if (!grp?.memberToken) return;
            const targetUserId = b.dataset.uid;
            const targetHandle = b.dataset.handle || 'this member';
            if (!window.confirm(`Remove ${targetHandle} from ${type}?`)) return;
            try {
              await apiJson('/api/groups/leave', {
                method: 'POST',
                body: JSON.stringify({ groupId: grp.groupId, token: grp.memberToken, targetUserId }),
              });
              if (sockets[slot]?.readyState === WebSocket.OPEN) {
                sockets[slot].send(JSON.stringify({ type: 'update_policy', kickClientId: targetUserId }));
              }
              toast(`Removed ${targetHandle} from ${type}`);
              await pollGroupStatusAndApprovals();
              renderDialog();
            } catch (err) { toast(err.message, true); }
          };
        });
        body.querySelectorAll('.cb-approve-btn').forEach(b => {
          b.onclick = () => decideApproval(slot, b.dataset.uid, true);
        });
        body.querySelectorAll('.cb-deny-btn').forEach(b => {
          b.onclick = () => decideApproval(slot, b.dataset.uid, false);
        });
        return;
      }

      // Settings tab
      const bgMode = state.bgCallMode || 'alert';
      const pri = state.privatePriority === 'CMP' ? 'CMP' : 'FAM';
      const hasNativeVoice = Boolean(window.isRouteWeatherAndroid && window.AndroidRoute?.getRouterVoice);
      const curVoice = hasNativeVoice ? (window.AndroidRoute.getRouterVoice() || 'ryan') : 'system';
      const devInfo = refreshAndroidAudioDiag();
      const micName = devInfo?.inputDevice || (window.isRouteWeatherAndroid ? 'Android default mic' : 'Browser microphone');
      const outName = devInfo?.outputDevice || (window.isRouteWeatherAndroid ? 'Android active output' : 'Browser speaker');
      const srText = diag.sampleRate ? `${diag.sampleRate} Hz → 12000 Hz µ-law` : '12000 Hz µ-law';
      const rttText = diag.wsRttMs !== null ? `${diag.wsRttMs} ms` : '—';
      const micManualPaused = Boolean(devInfo?.manualSuspended);
      const voiceCardHtml = hasNativeVoice
        ? `<div class="cb-card">
            <h3>Router Voice (Offline Neural)</h3>
            <div class="cb-row">
              <select id="cbRouterVoiceSelect" style="flex:1 1 auto">
                <option value="ryan" ${curVoice === 'ryan' ? 'selected' : ''}>Ryan (Male · Offline Neural)</option>
                <option value="amy" ${curVoice === 'amy' ? 'selected' : ''}>Amy (Female · Offline Neural)</option>
                <option value="system" ${curVoice === 'system' ? 'selected' : ''}>Device System Voice</option>
              </select>
              <button type="button" id="cbTestVoiceBtn">🔊 Test</button>
            </div>
          </div>`
        : '';
      const audioRouteHtml = window.isRouteWeatherAndroid
        ? `<label for="cbAudioRouteSelect" style="margin-top:6px">Audio Routing (Bluetooth / Speaker)</label>
           <select id="cbAudioRouteSelect">
             <option value="auto" ${state.audioRoute === 'auto' ? 'selected' : ''}>Auto (Truck BT / Headset / Speaker)</option>
             <option value="media" ${state.audioRoute === 'media' ? 'selected' : ''}>Truck Bluetooth Stereo / Media (Phone Mic)</option>
             <option value="bluetooth_sco" ${state.audioRoute === 'bluetooth_sco' ? 'selected' : ''}>Bluetooth Headset Mic + Speaker (HFP/SCO)</option>
             <option value="speaker" ${state.audioRoute === 'speaker' ? 'selected' : ''}>Phone Speaker &amp; Built-in Mic</option>
           </select>
           <div class="cb-actions-2" style="margin-top:8px">
             <button type="button" id="cbPauseMicBtn">${micManualPaused ? '▶ Resume Router Mic' : '⏸ Pause Mic for Other Apps'}</button>
             <button type="button" id="cbRefreshDiagBtn">↻ Refresh Audio</button>
           </div>`
        : '';
      const hwPttHtml = window.isRouteWeatherAndroid
        ? `<div class="cb-card">
            <h3>Bluetooth / Hardware PTT (Parked Setup)</h3>
            <select id="cbHwPttSelect">
              <option value="off" ${state.hwPttMode === 'off' ? 'selected' : ''}>Off (Default — preserve media controls)</option>
              <option value="headset_hook" ${state.hwPttMode === 'headset_hook' ? 'selected' : ''}>Headset Multifunction Button → CB PTT</option>
              <option value="media_toggle" ${state.hwPttMode === 'media_toggle' ? 'selected' : ''}>Bluetooth Play/Pause → CB PTT</option>
              <option value="custom" ${state.hwPttMode === 'custom' ? 'selected' : ''}>Custom Learned Button${state.hwPttKeyCode ? ' (Key ' + state.hwPttKeyCode + ')' : ''}</option>
            </select>
            <label class="cb-toggle-row"><input type="checkbox" id="cbHwPttHoldChk" ${state.hwPttHold ? 'checked' : ''}> Hold-to-talk (when hardware supports press &amp; release)</label>
            <div class="cb-row" style="margin-top:6px">
              <button type="button" id="cbHwPttLearnBtn">${diag.hwLearning ? 'Listening… press BT button now' : 'Learn Bluetooth / HID Button'}</button>
            </div>
            <p class="cb-help">Voice activation ("Router, transmit") always remains available as fallback.</p>
          </div>`
        : '';
      body.innerHTML = `
        <div class="cb-card">
          <label for="cbHandleInput">CB Handle</label>
          <div class="cb-stack">
            <input id="cbHandleInput" type="text" maxlength="24" value="${escHtml(state.handle)}">
            <button type="button" id="cbSaveHandleBtn" class="primary">Save Handle</button>
          </div>
          <label class="cb-toggle-row"><input type="checkbox" id="cbRogerChk" ${state.rogerBeep ? 'checked' : ''}> Subtle radio squelch &amp; roger beep</label>
          <label class="cb-toggle-row"><input type="checkbox" id="cbWxInterruptChk" ${state.wxInterrupt ? 'checked' : ''}> WX Auto-Interrupt &amp; Speak urgent alerts (off = Tone + Flash WX LED)</label>
        </div>
        <div class="cb-card">
          <h3>Transmission &amp; Hands-Free</h3>
          <label for="cbTxModeSelect">Transmission Mode</label>
          <select id="cbTxModeSelect">
            <option value="ptt" ${state.txMode !== 'vox' ? 'selected' : ''}>Standard PTT (Default — tap/hold + auto-release)</option>
            <option value="vox" ${state.txMode === 'vox' ? 'selected' : ''}>Continuous Hands-Free VOX (Experimental — tap PTT to arm)</option>
          </select>
          <label for="cbVadSilenceSelect" style="margin-top:6px">Auto-Release Silence Timeout</label>
          <select id="cbVadSilenceSelect">
            ${[1000, 1500, 2000, 2500, 3000].map(ms => `
              <option value="${ms}" ${effectiveVadSilenceMs() === ms ? 'selected' : ''}>${(ms / 1000).toFixed(1)}s${ms === 1500 ? ' (Recommended)' : ''}</option>
            `).join('')}
          </select>
          <label for="cbVoxSensSelect" style="margin-top:6px">Microphone Sensitivity (VAD / VOX)</label>
          <select id="cbVoxSensSelect">
            <option value="low" ${state.voxSensitivity === 'low' ? 'selected' : ''}>Low (Loud cab / diesel noise)</option>
            <option value="medium" ${state.voxSensitivity === 'medium' ? 'selected' : ''}>Medium (Balanced · Default)</option>
            <option value="high" ${state.voxSensitivity === 'high' ? 'selected' : ''}>High (Quiet cab / headset mic)</option>
          </select>
        </div>
        <div class="cb-card">
          <h3>Audio Diagnostics &amp; Self-Test (While Parked)</h3>
          <p id="cbDiagLiveSummary" class="cb-help" style="margin:0 0 6px;line-height:1.45">
            <strong>Mic:</strong> ${escHtml(micName)}<br>
            <strong>Output:</strong> ${escHtml(outName)}<br>
            <strong>Rate:</strong> ${escHtml(srText)} · <strong>Mic State:</strong> ${escHtml(diag.micState)}<br>
            <strong>Level:</strong> ${(diag.txPeak * 100).toFixed(0)}%${diag.txClipped ? ' (CLIPPING)' : ''} · <strong>RTT:</strong> ${escHtml(rttText)} · <strong>Jitter:</strong> ${diag.rxJitterMs} ms<br>
            <strong>RX Underruns/Resets/Dups:</strong> ${diag.rxUnderruns} / ${diag.rxResets} / ${diag.rxDuplicates}
          </p>
          ${audioRouteHtml}
          <div class="cb-actions-2" style="margin-top:8px">
            <button type="button" id="cbLocalTestBtn" ${diag.testRunning ? 'disabled' : ''}>🎙 Local Loopback</button>
            <button type="button" id="cbServerTestBtn" ${diag.testRunning ? 'disabled' : ''}>☁ Server Round-Trip</button>
          </div>
          ${diag.lastTestSummary ? `<p class="cb-help" style="margin-top:6px;color:#bfe4ff">${escHtml(diag.lastTestSummary)}</p>` : ''}
        </div>
        ${hwPttHtml}
        ${voiceCardHtml}
        <div class="cb-card">
          <h3>Background Calls (FAM / CMP)</h3>
          <select id="cbBgModeSelect">
            <option value="queue" ${bgMode === 'queue' ? 'selected' : ''}>Smart Queue (Wait for clear, live if standby)</option>
            <option value="alert" ${bgMode === 'alert' ? 'selected' : ''}>LED + Chime Only (Tap LED to hear)</option>
            <option value="breakin" ${bgMode === 'breakin' ? 'selected' : ''}>Instant Break-In (Cut in live)</option>
          </select>
          <label for="cbPrioritySelect" style="margin-top:4px">Private Channel Priority</label>
          <select id="cbPrioritySelect">
            <option value="FAM" ${pri === 'FAM' ? 'selected' : ''}>FAM over CMP</option>
            <option value="CMP" ${pri === 'CMP' ? 'selected' : ''}>CMP over FAM</option>
          </select>
        </div>
        <div class="cb-card">
          <h3>Hands-Free "Router" Voice Commands</h3>
          <p class="cb-help">"Router, channel 19" · "Router, transmit" · "Router, enable hands-free CB" · "Router, disable hands-free CB" · "Router, mute microphone" · "Router, say again"</p>
        </div>
      `;
      if ($id('cbSaveHandleBtn')) {
        $id('cbSaveHandleBtn').onclick = async () => {
          const next = ($id('cbHandleInput')?.value || '').trim().slice(0, 24);
          if (!next) return;
          state.handle = next;
          saveState(state);
          for (const slot of ['pub', 'fam', 'cmp']) {
            if (sockets[slot]) sendPosPayload(sockets[slot], slot);
          }
          for (const grp of [state.famGroup, state.cmpGroup]) {
            if (grp?.groupId && grp?.memberToken) {
              try {
                await apiJson('/api/groups/update-handle', {
                  method: 'POST',
                  body: JSON.stringify({ groupId: grp.groupId, token: grp.memberToken, handle: next }),
                });
              } catch {}
            }
          }
          await pollGroupStatusAndApprovals();
          toast('CB handle saved: ' + next);
        };
      }
      if ($id('cbRogerChk')) {
        $id('cbRogerChk').onchange = e => { state.rogerBeep = Boolean(e.target.checked); saveState(state); };
      }
      if ($id('cbWxInterruptChk')) {
        $id('cbWxInterruptChk').onchange = e => {
          setWxInterrupt(Boolean(e.target.checked));
          toast(state.wxInterrupt ? 'WX Alerts: Interrupt & Speak' : 'WX Alerts: Tone + Flash LED Only');
        };
      }
      if ($id('cbBgModeSelect')) {
        $id('cbBgModeSelect').onchange = e => {
          state.bgCallMode = e.target.value;
          state.bgCallModeUserSet = true;
          saveState(state);
          toast('Background calls: ' + (state.bgCallMode === 'queue' ? 'Smart Queue' : state.bgCallMode === 'alert' ? 'LED Alert Only' : 'Instant Break-In'));
        };
      }
      if ($id('cbPrioritySelect')) {
        $id('cbPrioritySelect').onchange = e => {
          state.privatePriority = e.target.value === 'CMP' ? 'CMP' : 'FAM';
          saveState(state);
          toast(`Priority: ${state.privatePriority === 'CMP' ? 'CMP over FAM' : 'FAM over CMP'}`);
        };
      }
      if ($id('cbRouterVoiceSelect')) {
        $id('cbRouterVoiceSelect').onchange = e => {
          const v = e.target.value;
          window.AndroidRoute?.setRouterVoice?.(v);
          window.syncRouterVoiceMenu?.();
          const label = v === 'amy' ? 'Amy' : v === 'system' ? 'System' : 'Ryan';
          toast(`Router voice: ${label}`);
        };
      }
      if ($id('cbTestVoiceBtn')) {
        $id('cbTestVoiceBtn').onclick = () => {
          const v = $id('cbRouterVoiceSelect')?.value || 'ryan';
          const name = v === 'amy' ? 'Amy' : v === 'system' ? 'System voice' : 'Ryan';
          window.atlasAudio?.speak?.(`Router online with ${name}. Clear roads ahead on Interstate five.`, {
            priority: window.atlasAudio.PRIORITY.VOICE_CMD,
            key: 'voice-test:' + Date.now(),
            interrupt: true,
            pauseMedia: false,
          });
        };
      }
      if ($id('cbTxModeSelect')) {
        $id('cbTxModeSelect').onchange = e => {
          const next = e.target.value === 'vox' ? 'vox' : 'ptt';
          state.txMode = next;
          saveState(state);
          if (next !== 'vox' && voxArmed) disarmVox('');
          toast(next === 'vox' ? 'VOX selected — tap PTT to arm hands-free' : 'Standard PTT selected');
          syncStripUi();
        };
      }
      if ($id('cbVadSilenceSelect')) {
        $id('cbVadSilenceSelect').onchange = e => {
          state.vadSilenceMs = Math.max(1000, Math.min(3000, Number(e.target.value) || DEFAULT_VAD_SILENCE_MS));
          saveState(state);
          toast(`Silence auto-release: ${(state.vadSilenceMs / 1000).toFixed(1)}s`);
        };
      }
      if ($id('cbVoxSensSelect')) {
        $id('cbVoxSensSelect').onchange = e => {
          state.voxSensitivity = VAD_THRESHOLD_MAP[e.target.value] ? e.target.value : 'medium';
          saveState(state);
          toast(`Mic sensitivity: ${state.voxSensitivity}`);
        };
      }
      if ($id('cbAudioRouteSelect')) {
        $id('cbAudioRouteSelect').onchange = e => {
          applyAndroidAudioRoute(e.target.value);
          toast(`Audio route: ${state.audioRoute}`);
          renderDialog();
        };
      }
      if ($id('cbPauseMicBtn')) {
        $id('cbPauseMicBtn').onclick = () => {
          const next = !Boolean(diag.audioDevices?.manualSuspended);
          if (next && (txActive || voxArmed)) handleExternalMicInterrupt('manual pause');
          window.AndroidRoute?.cbSetManualMicSuspended?.(next);
          refreshAndroidAudioDiag();
          toast(next ? 'Router mic paused for other apps' : 'Router mic resumed');
          renderDialog();
        };
      }
      if ($id('cbRefreshDiagBtn')) {
        $id('cbRefreshDiagBtn').onclick = () => {
          refreshAndroidAudioDiag();
          const ws = sockets[currentSlot()];
          if (ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: 'ping', ts: Date.now() })); } catch {}
          }
          renderDialog();
        };
      }
      if ($id('cbLocalTestBtn')) {
        $id('cbLocalTestBtn').onclick = () => { void runLocalLoopbackTest(); };
      }
      if ($id('cbServerTestBtn')) {
        $id('cbServerTestBtn').onclick = () => { void runServerRoundTripTest(); };
      }
      if ($id('cbHwPttSelect')) {
        $id('cbHwPttSelect').onchange = e => {
          state.hwPttMode = e.target.value || 'off';
          saveState(state);
          syncAndroidHwPtt();
          toast(`Hardware PTT: ${state.hwPttMode}`);
        };
      }
      if ($id('cbHwPttHoldChk')) {
        $id('cbHwPttHoldChk').onchange = e => {
          state.hwPttHold = Boolean(e.target.checked);
          saveState(state);
          syncAndroidHwPtt();
        };
      }
      if ($id('cbHwPttLearnBtn')) {
        $id('cbHwPttLearnBtn').onclick = () => {
          diag.hwLearning = !diag.hwLearning;
          window.AndroidRoute?.cbSetHardwarePttLearn?.(diag.hwLearning);
          if (diag.hwLearning) toast('Press your Bluetooth / HID button now…');
          renderDialog();
        };
      }
    }

    // -------------------------------------------------------------------------
    // Bind Strip & Dialog DOM events
    // -------------------------------------------------------------------------
    function bindDom() {
      const chanBtn = $id('cbChanBtn');
      if (chanBtn) chanBtn.onclick = () => openDialog('channels');

      const meterBtn = $id('cbMeterBtn');
      if (meterBtn) meterBtn.onclick = () => replayLast();

      const famLed = $id('cbLedFam');
      if (famLed) {
        famLed.onclick = () => {
          if (pendingApprovals.fam.length || state.famGroup?.status !== 'approved') {
            openDialog('fam');
          } else {
            setChannel('FAM');
            drainBgQueue('fam');
          }
        };
      }

      const cmpLed = $id('cbLedCmp');
      if (cmpLed) {
        cmpLed.onclick = () => {
          if (pendingApprovals.cmp.length || state.cmpGroup?.status !== 'approved') {
            openDialog('cmp');
          } else {
            setChannel('CMP');
            drainBgQueue('cmp');
          }
        };
      }

      const wxLed = $id('cbLedWx');
      if (wxLed) {
        wxLed.onclick = () => {
          toggleWxRadio();
          if (typeof onWxTap === 'function' && wxState.count) onWxTap();
        };
      }

      // PTT button: Standard PTT (hold-to-talk >350ms OR quick-tap-to-latch <350ms with VAD silence auto-release)
      // or VOX mode (tap to arm/disarm continuous hands-free)
      const pttBtn = $id('cbPttBtn');
      if (pttBtn) {
        pttBtn.addEventListener('pointerdown', ev => {
          ev.preventDefault();
          pttPointerId = ev.pointerId;
          try { pttBtn.setPointerCapture(ev.pointerId); } catch {}
          if (state.txMode === 'vox') {
            pttDownAt = 0;
            if (txActive || voxArmed) disarmVox('Hands-free VOX disarmed');
            else void armVox();
            return;
          }
          if (txActive) {
            // Tapping while latched stops TX immediately
            pttDownAt = 0;
            stopTransmit(true);
            return;
          }
          pttDownAt = Date.now();
          pttPendingLatch = false;
          pttPendingStop = false;
          startTransmit({ latched: false });
        });
        const onRelease = ev => {
          if (pttPointerId !== null && ev.pointerId !== pttPointerId) return;
          pttPointerId = null;
          if (!pttDownAt) return;
          const heldMs = Date.now() - pttDownAt;
          pttDownAt = 0;
          if (!txActive) {
            // Finger lifted while startTransmit is still acquiring mic: remember tap-vs-hold intent!
            if (txStarting) {
              if (heldMs < 350) pttPendingLatch = true;
              else pttPendingStop = true;
            }
            return;
          }
          if (heldMs < 350) {
            // Quick tap -> switch into hands-free latched mode with VAD auto-release
            txLatched = true;
            txLastVoiceAt = Date.now();
            syncStripUi();
          } else {
            stopTransmit(true);
          }
        };
        pttBtn.addEventListener('pointerup', onRelease);
        pttBtn.addEventListener('pointercancel', onRelease);
      }

      document.querySelectorAll('#cbDialogTabs button').forEach(b => {
        b.onclick = () => {
          activeDialogTab = b.dataset.cbtab;
          renderDialog();
        };
      });

      const closeBtn = $id('cbDialogClose');
      if (closeBtn) closeBtn.onclick = () => $id('cbRadioDialog')?.close();

      // Delegated click handler for FAM/CMP map dot popup buttons so periodic presence
      // updates calling marker.setPopupContent() can never wipe out button clicks.
      document.addEventListener('click', ev => {
        const radioBtn = ev.target?.closest?.('.cb-pin-radio-btn');
        if (radioBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const slot = radioBtn.dataset.slot === 'fam' ? 'fam' : 'cmp';
          const clientId = radioBtn.dataset.clientId || '';
          const handle = radioBtn.dataset.handle || 'Driver';
          try { map?.closePopup?.(); } catch {}
          callGroupPeer(slot, clientId, handle);
          return;
        }
        const routeBtn = ev.target?.closest?.('.cb-pin-route-btn');
        if (routeBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const lat = Number(routeBtn.dataset.lat);
          const lon = Number(routeBtn.dataset.lon);
          const handle = routeBtn.dataset.handle || 'Driver';
          try { map?.closePopup?.(); } catch {}
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            onRouteToPeer?.(lat, lon, handle);
          }
        }
      });

      window.addEventListener('online',()=>{if(state.enabled)syncConnections()});
      window.addEventListener('offline',()=>{
        if (voxArmed) disarmVox('Hands-free VOX disarmed (offline)');
        for(const slot of ['pub','fam','cmp'])closeSocket(slot);
        syncStripUi();
      });

      // Native Android coordinator callbacks
      window.atlasCbMicReady = (reqId, infoJson) => {
        if (pendingMicAcquire && pendingMicAcquire.reqId === reqId) {
          const cb = pendingMicAcquire.resolve;
          pendingMicAcquire = null;
          let info = { ok: true };
          try { if (infoJson) info = JSON.parse(infoJson); } catch {}
          cb(info);
        }
      };
      window.atlasCbMicInterrupted = reason => {
        handleExternalMicInterrupt(reason || 'another app');
      };
      window.atlasAudioDeviceChanged = infoJson => {
        try {
          if (infoJson) diag.audioDevices = JSON.parse(infoJson);
          if (diag.audioDevices?.micState) diag.micState = diag.audioDevices.micState;
        } catch {}
        // Update ONLY the diagnostics readout paragraph — never call renderDialog() here,
        // because Android WebView native <select> popups trigger window focus changes!
        const el = $id('cbDiagLiveSummary');
        if (el) {
          const micName = diag.audioDevices?.inputDevice || (window.isRouteWeatherAndroid ? 'Android default mic' : 'Browser microphone');
          const outName = diag.audioDevices?.outputDevice || (window.isRouteWeatherAndroid ? 'Android active output' : 'Browser speaker');
          const srText = diag.sampleRate ? `${diag.sampleRate} Hz → 12000 Hz µ-law` : '12000 Hz µ-law';
          const rttText = diag.wsRttMs !== null ? `${diag.wsRttMs} ms` : '—';
          el.innerHTML = `
            <strong>Mic:</strong> ${escHtml(micName)}<br>
            <strong>Output:</strong> ${escHtml(outName)}<br>
            <strong>Rate:</strong> ${escHtml(srText)} · <strong>Mic State:</strong> ${escHtml(diag.micState)}<br>
            <strong>Level:</strong> ${(diag.txPeak * 100).toFixed(0)}%${diag.txClipped ? ' (CLIPPING)' : ''} · <strong>RTT:</strong> ${escHtml(rttText)} · <strong>Jitter:</strong> ${diag.rxJitterMs} ms<br>
            <strong>RX Underruns/Resets/Dups:</strong> ${diag.rxUnderruns} / ${diag.rxResets} / ${diag.rxDuplicates}
          `;
        }
      };
      window.atlasCbHardwarePtt = (action, keyCode, keyName) => {
        return handleHardwarePtt(action, keyCode, keyName);
      };

      // Sync saved Android audio route & hardware PTT config on startup
      if (window.isRouteWeatherAndroid) {
        if (state.audioRoute && state.audioRoute !== 'auto') applyAndroidAudioRoute(state.audioRoute);
        syncAndroidHwPtt();
      }

      // Periodic GPS, keepalive & RTT ping check
      posInterval = setInterval(() => {
        if (!state.enabled) return;
        if(connectedFlags.pub&&Date.now()-publicPresenceAt>28000)connectSlot('pub');
        syncConnections();
        for (const slot of ['pub', 'fam', 'cmp']) {
          if (sockets[slot]?.readyState === WebSocket.OPEN) sendPosPayload(sockets[slot], slot);
        }
        const activeWs = sockets[currentSlot()];
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          try { activeWs.send(JSON.stringify({ type: 'ping', ts: Date.now() })); } catch {}
        }
      }, 8000);

      approvalPollInterval = setInterval(() => {
        if (state.enabled) pollGroupStatusAndApprovals();
      }, 15000);

      syncStripUi();
      if (state.enabled) {
        syncConnections();
        pollGroupStatusAndApprovals();
      }
    }

    bindDom();

    return {
      isEnabled: () => state.enabled,
      getState: () => ({ ...state }),
      getDiagnostics: () => ({ ...diag }),
      setEnabled,
      toggle: () => setEnabled(!state.enabled),
      setChannel,
      setRange,
      setMuted,
      setMicMuted,
      setVoxEnabled,
      isVoxArmed: () => voxArmed,
      startTransmit: () => startTransmit({ latched: true }),
      stopTransmit: () => stopTransmit(true),
      handleHardwarePtt,
      handleExternalMicInterrupt,
      runLocalLoopbackTest,
      runServerRoundTripTest,
      replayLast,
      openDialog,
      updateWxStatus,
      toggleWxRadio,
      stopWxRadio,
      isWxInterruptEnabled: () => Boolean(state.wxInterrupt),
      setWxInterrupt,
      playWxTone: () => playRadioTone('wx_alert'),
      onAtlasAudioEvent,
      destroy() {
        clearInterval(posInterval);
        clearInterval(approvalPollInterval);
        clearInterval(pingInterval);
        if (voxArmed) disarmVox('');
        stopTransmit(false);
        txChunks = [];
        replayRing = [];
        stopRxPlayback();
        closeSocket('pub');
        closeSocket('fam');
        closeSocket('cmp');
      },
    };
  }

  globalThis.atlasCbRadio = {
    createController,
    normalizeChannelId,
    formatChannelLabel,
    formatRangeLabel,
    encodeUlawSample,
    decodeUlawSample,
    decodeUlawBuffer,
    createTxResampler,
    createRxScheduler,
    frameFingerprint,
    pushReplayBurst,
    ULAW_RATE,
    TX_FRAME_SAMPLES,
  };
})();
