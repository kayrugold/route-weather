package com.andysdevstudio.routeweather.audio;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Log;

import com.k2fsa.sherpa.onnx.GeneratedAudio;
import com.k2fsa.sherpa.onnx.OfflineTts;
import com.k2fsa.sherpa.onnx.OfflineTtsConfig;
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig;
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Offline neural TTS engine backed by Sherpa-ONNX Supertonic int8 (44.1 kHz).
 * Supports instant 0ms switching between Male ("ryan", sid=5 / M1) and Female ("amy", sid=0 / F1)
 * with zero espeak-ng dependency and direct AssetManager loading.
 */
public final class SherpaOfflineTtsEngine {
    private static final String TAG = "SherpaOfflineTts";
    private static final String ASSET_ROOT = "tts";
    private static final int SID_AMY_FEMALE = 0; // F1
    private static final int SID_RYAN_MALE = 5;  // M1

    public interface Listener {
        void onStart(String utteranceId);
        void onDone(String utteranceId);
        void onError(String utteranceId, String reason);
    }

    private final Context context;
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "atlas-sherpa-tts");
        t.setPriority(Thread.NORM_PRIORITY);
        return t;
    });

    private final AtomicLong generationSeq = new AtomicLong(0);
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final Object trackLock = new Object();

    private volatile String desiredVoice = "ryan";
    private volatile boolean released = false;

    private OfflineTts tts = null;
    private AudioTrack activeTrack = null;

    public SherpaOfflineTtsEngine(Context context, String initialVoice) {
        this.context = context.getApplicationContext();
        this.desiredVoice = normalizeVoice(initialVoice);
    }

    public static String normalizeVoice(String voice) {
        if ("amy".equalsIgnoreCase(voice)) return "amy";
        return "ryan";
    }

    public String getVoice() {
        return desiredVoice;
    }

    public void setVoice(String voice) {
        String next = normalizeVoice(voice);
        if (next.equals(desiredVoice)) return;
        desiredVoice = next;
        stop();
    }

    /** Pre-warms ONNX model load in the background. */
    public void warmUp() {
        executor.execute(() -> {
            if (released) return;
            ensureLoaded();
        });
    }

    public void speak(String utteranceId, String text, AudioAttributes attributes, Listener listener) {
        if (released) {
            listener.onError(utteranceId, "Engine released");
            return;
        }
        final long seq = generationSeq.incrementAndGet();
        final int sid = "amy".equals(desiredVoice) ? SID_AMY_FEMALE : SID_RYAN_MALE;
        cancelled.set(false);
        stopActiveTrack();

        executor.execute(() -> {
            if (released || seq != generationSeq.get() || cancelled.get()) return;
            try {
                OfflineTts engine = ensureLoaded();
                if (engine == null) {
                    listener.onError(utteranceId, "Offline voice model unavailable");
                    return;
                }
                if (released || seq != generationSeq.get() || cancelled.get()) return;

                GeneratedAudio audio = engine.generate(text, sid, 1.05f);
                if (released || seq != generationSeq.get() || cancelled.get()) return;

                float[] samples = audio != null ? audio.getSamples() : null;
                int sampleRate = audio != null ? audio.getSampleRate() : 44100;
                if (samples == null || samples.length == 0 || sampleRate <= 0) {
                    listener.onError(utteranceId, "Empty neural audio");
                    return;
                }

                short[] pcm = new short[samples.length];
                for (int i = 0; i < samples.length; i++) {
                    float v = samples[i];
                    if (v > 1.0f) v = 1.0f;
                    else if (v < -1.0f) v = -1.0f;
                    pcm[i] = (short) (v * 32767.0f);
                }

                int minBuf = AudioTrack.getMinBufferSize(
                    sampleRate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
                );
                int bufBytes = Math.max(minBuf * 2, 16384);
                AudioTrack track = new AudioTrack.Builder()
                    .setAudioAttributes(attributes)
                    .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build())
                    .setBufferSizeInBytes(bufBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();

                synchronized (trackLock) {
                    if (released || seq != generationSeq.get() || cancelled.get()) {
                        try { track.release(); } catch (Exception ignored) {}
                        return;
                    }
                    activeTrack = track;
                }

                listener.onStart(utteranceId);
                track.play();

                int offset = 0;
                final int chunk = 4096;
                while (offset < pcm.length) {
                    if (released || seq != generationSeq.get() || cancelled.get()) break;
                    int count = Math.min(chunk, pcm.length - offset);
                    int written = track.write(pcm, offset, count);
                    if (written < 0) break;
                    offset += written;
                }

                boolean completed = !released && seq == generationSeq.get() && !cancelled.get();
                synchronized (trackLock) {
                    if (activeTrack == track) activeTrack = null;
                }
                try {
                    if (completed) {
                        track.stop();
                    } else {
                        track.pause();
                        track.flush();
                    }
                } catch (Exception ignored) {}
                try { track.release(); } catch (Exception ignored) {}

                if (completed) {
                    listener.onDone(utteranceId);
                }
            } catch (Throwable t) {
                Log.e(TAG, "Offline TTS synthesis failed", t);
                stopActiveTrack();
                if (!released && seq == generationSeq.get() && !cancelled.get()) {
                    listener.onError(utteranceId, t.getMessage() != null ? t.getMessage() : "Synthesis error");
                }
            }
        });
    }

    public void stop() {
        generationSeq.incrementAndGet();
        cancelled.set(true);
        stopActiveTrack();
    }

    public void shutdown() {
        released = true;
        stop();
        executor.execute(() -> {
            if (tts != null) {
                try { tts.release(); } catch (Exception ignored) {}
                tts = null;
            }
        });
        executor.shutdown();
    }

    private void stopActiveTrack() {
        AudioTrack track;
        synchronized (trackLock) {
            track = activeTrack;
            activeTrack = null;
        }
        if (track != null) {
            try { track.pause(); } catch (Exception ignored) {}
            try { track.flush(); } catch (Exception ignored) {}
            try { track.stop(); } catch (Exception ignored) {}
            try { track.release(); } catch (Exception ignored) {}
        }
    }

    private OfflineTts ensureLoaded() {
        if (tts != null) return tts;
        try {
            OfflineTtsSupertonicModelConfig st = new OfflineTtsSupertonicModelConfig();
            st.setDurationPredictor(ASSET_ROOT + "/duration_predictor.int8.onnx");
            st.setTextEncoder(ASSET_ROOT + "/text_encoder.int8.onnx");
            st.setVectorEstimator(ASSET_ROOT + "/vector_estimator.int8.onnx");
            st.setVocoder(ASSET_ROOT + "/vocoder.int8.onnx");
            st.setTtsJson(ASSET_ROOT + "/tts.json");
            st.setUnicodeIndexer(ASSET_ROOT + "/unicode_indexer.bin");
            st.setVoiceStyle(ASSET_ROOT + "/voice.bin");

            OfflineTtsModelConfig modelConfig = new OfflineTtsModelConfig();
            modelConfig.setSupertonic(st);
            modelConfig.setNumThreads(2);
            modelConfig.setProvider("cpu");
            modelConfig.setDebug(false);

            OfflineTtsConfig config = new OfflineTtsConfig();
            config.setModel(modelConfig);
            config.setMaxNumSentences(2);

            tts = new OfflineTts(context.getAssets(), config);
            Log.i(TAG, "Loaded Supertonic offline neural TTS (sr=" + tts.sampleRate() + ", speakers=" + tts.numSpeakers() + ")");
            return tts;
        } catch (Throwable t) {
            Log.e(TAG, "Failed to load Supertonic offline neural TTS", t);
            return null;
        }
    }
}
