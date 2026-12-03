import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  bearingDegrees,
  cardinalDirection,
  generateInviteCode,
  haversineMiles,
  isWithinReceptionRange,
  normalizePublicChannel,
  sanitizeHandle,
} from '../../atlas-radio/src/geo.mjs';

function loadBrowserScript(relPath) {
  const code = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const ctx = { globalThis: {}, console, Math, Date, Number, String, Array, Boolean, Object, RegExp, JSON };
  ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx);
  return ctx;
}

test('atlas-radio geo: Haversine distance & cardinal bearings', () => {
  // Redding, CA to Anderson, CA (~10.5 mi south)
  const d1 = haversineMiles(40.5865, -122.3917, 40.4482, -122.2978);
  assert.ok(d1 > 9 && d1 < 13, `expected ~10.5 mi, got ${d1}`);
  const brg = bearingDegrees(40.5865, -122.3917, 40.4482, -122.2978);
  assert.equal(cardinalDirection(brg), 'SE');

  // Redding, CA to Stockton, CA (~185-205 mi)
  const d2 = haversineMiles(40.5865, -122.3917, 37.9577, -121.2908);
  assert.ok(d2 > 180 && d2 < 210, `expected ~191 mi, got ${d2}`);
});

test('atlas-radio geo: reception range filtering (10/30/100 mi & Global)', () => {
  const redding = { lat: 40.5865, lon: -122.3917, rangeMi: 30 };
  const anderson = { lat: 40.4482, lon: -122.2978, rangeMi: 10 };
  const stockton = { lat: 37.9577, lon: -121.2908, rangeMi: 30 };
  const stocktonGlobal = { lat: 37.9577, lon: -121.2908, rangeMi: 0 };

  assert.equal(isWithinReceptionRange(redding, { ...anderson, rangeMi: 15 }), true);
  assert.equal(isWithinReceptionRange(redding, { ...anderson, rangeMi: 5 }), false);
  assert.equal(isWithinReceptionRange(redding, stockton), false);
  assert.equal(isWithinReceptionRange(redding, stocktonGlobal), true);
});

test('atlas-radio geo: public channel normalization, invite codes, and handles', () => {
  assert.equal(normalizePublicChannel('19'), 'CH19');
  assert.equal(normalizePublicChannel('CH 17'), 'CH17');
  assert.equal(normalizePublicChannel('custom 42'), 'CH42');
  assert.equal(normalizePublicChannel('0'), null);
  assert.equal(normalizePublicChannel('1000'), null);
  assert.equal(normalizePublicChannel('FAM'), null);

  const famCode = generateInviteCode('FAM');
  assert.match(famCode, /^FAM-[2-9A-HJ-NP-Z]{6}$/);
  const cmpCode = generateInviteCode('CMP');
  assert.match(cmpCode, /^CMP-[2-9A-HJ-NP-Z]{6}$/);

  assert.equal(sanitizeHandle('  BigRig <script> #42 '), 'BigRig script #42');
  assert.equal(sanitizeHandle(''), 'Driver');
});

test('atlas-cb-radio frontend helpers', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const cb = ctx.atlasCbRadio;
  assert.equal(cb.normalizeChannelId('channel 19'), 'CH19');
  assert.equal(cb.normalizeChannelId('family'), 'FAM');
  assert.equal(cb.normalizeChannelId('fleet'), 'CMP');
  assert.equal(cb.formatChannelLabel('CH17'), 'CH 17');
  assert.equal(cb.formatRangeLabel(30, 'CH19'), '30 mi');
  assert.equal(cb.formatRangeLabel(30, 'FAM'), 'Global');
  assert.equal(cb.formatRangeLabel(0, 'CH19'), 'Global');
});

test('atlas-commands parses Phase 4 CB radio voice commands', () => {
  const ctx = loadBrowserScript('../../assets/atlas-commands.js');
  const { parseCommand } = ctx.atlasCommands;

  assert.equal(parseCommand('Router, open CB radio').action, 'cb_show');
  assert.equal(parseCommand('Router, turn off CB radio').action, 'cb_hide');
  assert.deepEqual({ ...parseCommand('Router, mute CB') }, { action: 'cb_mute', value: true, label: 'CB Muted' });
  assert.deepEqual({ ...parseCommand('Router, unmute CB') }, { action: 'cb_mute', value: false, label: 'CB Unmuted' });
  assert.equal(parseCommand('Router, say again').action, 'cb_replay');
  assert.deepEqual({ ...parseCommand('Router, global range') }, { action: 'cb_range', value: 0, label: 'CB Range: Global' });
  assert.deepEqual({ ...parseCommand('Router, channel 19') }, { action: 'cb_channel', value: 'CH 19', label: 'CB: Channel 19' });
  assert.deepEqual({ ...parseCommand('Router, family channel') }, { action: 'cb_channel', value: 'FAM', label: 'CB: Family' });
  assert.deepEqual({ ...parseCommand('Router, company channel') }, { action: 'cb_channel', value: 'CMP', label: 'CB: Company' });
  assert.equal(parseCommand('Router, transmit').action, 'cb_tx_start');
  assert.equal(parseCommand('Router, end transmission').action, 'cb_tx_stop');
  assert.equal(parseCommand('Router, weather radio').action, 'wx_radio_toggle');
  assert.equal(parseCommand('Router, stop weather radio').action, 'wx_radio_stop');
  assert.deepEqual({ ...parseCommand('Router, search YouTube for Brian Greene') }, {
    action: 'media_search', value: 'Brian Greene', label: 'YouTube: Brian Greene',
  });
  assert.deepEqual({ ...parseCommand('Router, play Brian Greene on YouTube') }, {
    action: 'media_search', value: 'Brian Greene', label: 'YouTube: Brian Greene',
  });
  // v0.43 hands-free VOX & mic mute commands
  assert.deepEqual({ ...parseCommand('Router, enable hands-free CB') }, {
    action: 'cb_vox', value: true, label: 'Hands-free CB on',
  });
  assert.deepEqual({ ...parseCommand('Router, disable hands-free CB') }, {
    action: 'cb_vox', value: false, label: 'Hands-free CB off',
  });
  assert.deepEqual({ ...parseCommand('Router, mute microphone') }, {
    action: 'cb_mic_mute', value: true, label: 'Microphone muted',
  });
  assert.deepEqual({ ...parseCommand('Router, unmute microphone') }, {
    action: 'cb_mic_mute', value: false, label: 'Microphone unmuted',
  });
});

test('v0.43 µ-law codec round-trip accuracy and dynamic range', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const { encodeUlawSample, decodeUlawSample, decodeUlawBuffer } = ctx.atlasCbRadio;

  // Silence stays near zero
  const zeroDecoded = decodeUlawSample(encodeUlawSample(0));
  assert.ok(Math.abs(zeroDecoded) < 0.002, `expected ~0, got ${zeroDecoded}`);

  // 1 kHz sine wave at 12 kHz should achieve > 30 dB SNR through 8-bit µ-law
  const n = 960;
  const orig = new Float32Array(n);
  const encoded = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    orig[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 12000);
    encoded[i] = encodeUlawSample(orig[i]);
  }
  const decoded = decodeUlawBuffer(encoded);
  let sigPow = 0, errPow = 0;
  for (let i = 0; i < n; i++) {
    sigPow += orig[i] * orig[i];
    const d = orig[i] - decoded[i];
    errPow += d * d;
  }
  const snrDb = 10 * Math.log10(sigPow / Math.max(1e-12, errPow));
  assert.ok(snrDb > 30, `expected µ-law SNR > 30 dB, got ${snrDb.toFixed(1)} dB`);
});

test('v0.43 anti-aliased TX resampler attenuates out-of-band noise and detects clipping', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const { createTxResampler, decodeUlawBuffer } = ctx.atlasCbRadio;

  // 48 kHz -> 12 kHz: compare 1 kHz in-band voice vs 15 kHz out-of-band tone (would alias to 3 kHz without LPF)
  function measureOutputRms(freqHz, amp = 0.5) {
    const resampler = createTxResampler(48000, 12000);
    const input = new Float32Array(4800); // 100ms @ 48 kHz
    for (let i = 0; i < input.length; i++) {
      input[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / 48000);
    }
    const bytes = [];
    const metrics = resampler.process(input, b => bytes.push(b));
    const out = decodeUlawBuffer(new Uint8Array(bytes));
    let sumSq = 0;
    for (let i = 100; i < out.length; i++) sumSq += out[i] * out[i];
    return { rms: Math.sqrt(sumSq / (out.length - 100)), metrics, outLen: out.length };
  }

  const voice = measureOutputRms(1000, 0.5);
  const alias = measureOutputRms(15000, 0.5);
  assert.equal(voice.outLen, 1200, '100ms @ 48kHz should decimate to 1200 samples @ 12kHz');
  assert.ok(voice.rms > alias.rms * 5, `expected 15kHz alias attenuation >5x (voice=${voice.rms.toFixed(3)}, alias=${alias.rms.toFixed(3)})`);

  // Clipping indicator triggers on hot signal
  const hot = measureOutputRms(1000, 1.0);
  assert.ok(hot.metrics.clipped > 0, 'expected clipping detector to flag full-scale input');
});

test('v0.43 RxScheduler prevents overlapping playback on burst resets and suppresses duplicate frames', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const { createRxScheduler } = ctx.atlasCbRadio;

  let fakeNowSec = 10.0;
  const createdNodes = [];
  const fakeCtx = {
    get currentTime() { return fakeNowSec; },
    createBuffer(ch, len, rate) {
      return { duration: len / rate, copyToChannel() {} };
    },
    createBufferSource() {
      const node = {
        buffer: null,
        startedAt: null,
        stopped: false,
        disconnected: false,
        onended: null,
        connect() {},
        disconnect() { this.disconnected = true; },
        start(t) { this.startedAt = t; },
        stop() { this.stopped = true; },
      };
      createdNodes.push(node);
      return node;
    },
  };

  const sched = createRxScheduler();
  const speechFrame = new Float32Array(960); // 80ms @ 12kHz non-silent speech
  for (let i = 0; i < speechFrame.length; i++) speechFrame[i] = 0.25 * Math.sin(i * 0.2);
  const rawSpeech = new Uint8Array(960).fill(0x55);

  // Schedule 1st speech frame
  const r1 = sched.schedule(fakeCtx, {}, speechFrame, 12000, 1000, rawSpeech);
  assert.equal(r1.scheduled, true);
  assert.equal(r1.event, 'initial');

  // Identical duplicate speech frame arriving 10ms later must be suppressed
  const dup = sched.schedule(fakeCtx, {}, speechFrame, 12000, 1010, rawSpeech);
  assert.equal(dup.scheduled, false);
  assert.equal(dup.reason, 'duplicate');
  assert.equal(sched.getStats().duplicateFrames, 1);

  // Consecutive legitimate silence frames arriving 10ms apart in a cellular burst MUST NOT be dropped
  const silentFrame = new Float32Array(960); // all zeros
  const rawSilence = new Uint8Array(960).fill(0xff);
  const s1 = sched.schedule(fakeCtx, {}, silentFrame, 12000, 1020, rawSilence);
  const s2 = sched.schedule(fakeCtx, {}, silentFrame, 12000, 1030, rawSilence);
  assert.equal(s1.scheduled, true, 'first silence frame must play');
  assert.equal(s2.scheduled, true, 'consecutive silence frame must not be dropped as duplicate');

  // Simulate a giant cellular burst of 18 distinct frames arriving at once (exceeding 1200ms maxLead)
  for (let i = 0; i < 18; i++) {
    const raw = new Uint8Array(960).fill((i + 1) & 0xff);
    sched.schedule(fakeCtx, {}, speechFrame, 12000, 1080 + i * 5, raw);
  }
  assert.ok(sched.getStats().resets >= 1, 'expected burst to trigger clean scheduler reset');
  // Every node created before the reset MUST have been stopped so audio NEVER overlaps/echoes!
  const stoppedCount = createdNodes.filter(n => n.stopped).length;
  assert.ok(stoppedCount >= 7, `expected prior queued nodes to be cancelled on reset, stopped=${stoppedCount}`);

  // Clean stop cancels all remaining nodes
  sched.stop();
  assert.equal(sched.getActiveCount(), 0);
});

test('v0.43 supports 1, 2, 3, and 5 simultaneous talkers independently without interference', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const { createRxScheduler } = ctx.atlasCbRadio;

  const fakeCtx = {
    currentTime: 5.0,
    createBuffer(ch, len, rate) { return { duration: len / rate, copyToChannel() {} }; },
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() {}, stop() {}, onended: null };
    },
  };

  for (const talkerCount of [1, 2, 3, 5]) {
    const schedulers = Array.from({ length: talkerCount }, () => createRxScheduler());
    const frame = new Float32Array(960);
    for (let t = 0; t < talkerCount; t++) {
      const raw = new Uint8Array(960).fill(0x20 + t);
      const res = schedulers[t].schedule(fakeCtx, {}, frame, 12000, 5000 + t, raw);
      assert.equal(res.scheduled, true);
      assert.equal(schedulers[t].getActiveCount(), 1);
    }
    // Stopping talker 0 does not affect other concurrent talkers
    schedulers[0].stop();
    assert.equal(schedulers[0].getActiveCount(), 0);
    for (let t = 1; t < talkerCount; t++) {
      assert.equal(schedulers[t].getActiveCount(), 1);
    }
  }
});

test('v0.43 replayRing captures both outgoing TX and incoming RX encoded bursts with 3-item limit', () => {
  const ctx = loadBrowserScript('../../assets/atlas-cb-radio.js');
  const { pushReplayBurst, ULAW_RATE } = ctx.atlasCbRadio;

  const ring = [];
  // Tiny sub-400-byte key-click must not pollute replay history
  const ignored = pushReplayBurst(ring, { handle: 'Andy', channelLabel: 'CH 19', isSelfTx: true }, [new Uint8Array(100)]);
  assert.equal(ignored, null);
  assert.equal(ring.length, 0);

  // 1. Outgoing TX burst (2 x 960-byte encoded µ-law frames)
  const tx1 = pushReplayBurst(
    ring,
    { handle: 'Andy', channelLabel: 'CH 19', isSelfTx: true },
    [new Uint8Array(960).fill(0x55), new Uint8Array(960).fill(0x66)],
    ULAW_RATE
  );
  assert.ok(tx1);
  assert.equal(ring.length, 1);
  assert.equal(ring[0].handle, 'Andy');
  assert.equal(ring[0].isSelfTx, true);
  assert.equal(ring[0].samples.length, 1920);
  assert.equal(ring[0].samples[0], 0x55);
  assert.equal(ring[0].samples[960], 0x66);

  // 2. Incoming RX burst
  pushReplayBurst(ring, { handle: 'Ted', channelLabel: 'CH 19', isSelfTx: false }, [new Uint8Array(960).fill(0x44)], ULAW_RATE);
  assert.equal(ring.length, 2);
  assert.equal(ring[0].handle, 'Ted');
  assert.equal(ring[1].handle, 'Andy');

  // 3. Another outgoing TX + another incoming RX -> oldest evicted, 3-item cap enforced
  pushReplayBurst(ring, { handle: 'Andy', channelLabel: 'CH 19', isSelfTx: true }, [new Uint8Array(960).fill(0x33)], ULAW_RATE);
  pushReplayBurst(ring, { handle: 'Dispatch', channelLabel: 'CMP', isSelfTx: false }, [new Uint8Array(960).fill(0x22)], ULAW_RATE);
  assert.equal(ring.length, 3, 'replayRing must enforce 3-transmission limit');
  assert.deepEqual(ring.map(b => b.handle), ['Dispatch', 'Andy', 'Ted']);
});
