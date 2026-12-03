package com.andysdevstudio.routeweather.audio;

import android.content.Context;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Centralized microphone ownership state machine for Route Atlas.
 * Prevents Route Atlas (Sherpa wake-word, SpeechRecognizer, CB WebView capture) from
 * monopolizing the microphone when Google Messages bubbles, Gboard dictation, telephone calls,
 * or system voice assistants need microphone access, and guarantees synchronous AudioRecord
 * release before internal handoffs (eliminating arbitrary sleep delays).
 */
public final class AtlasMicCoordinator {
    private static final String TAG = "AtlasMicCoordinator";

    public enum State {
        IDLE,
        WAKE_STANDBY,
        VOICE_COMMAND,
        CB_TX,
        EXTERNAL_INTERRUPTED,
        SUSPENDED,
        RECOVERY
    }

    public interface Listener {
        void onMicStateChanged(State state);
        void onExternalInterrupt(String reason);
        void onRequestWakePause();
        void onRequestWakeResume();
    }

    private final Context context;
    private final AudioManager audioManager;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService handoffExec = Executors.newSingleThreadExecutor();

    private State state = State.IDLE;
    private boolean windowFocused = true;
    private boolean activityResumed = false;
    private boolean manualSuspended = false;
    private boolean externalRecordingActive = false;
    private int ownWakeSessionId = -1;
    private long lastVoiceCommandEndedAt = 0L;

    private final Runnable recoveryTask = this::runRecovery;

    private void runRecovery() {
        if (state != State.RECOVERY) return;
        if (manualSuspended) {
            transition(State.SUSPENDED);
            return;
        }
        if (!activityResumed || !windowFocused || externalRecordingActive || isCallInProgress()) {
            transition(State.EXTERNAL_INTERRUPTED);
            return;
        }
        transition(State.WAKE_STANDBY);
        listener.onRequestWakeResume();
    }

    private final AudioManager.AudioRecordingCallback recordingCallback = new AudioManager.AudioRecordingCallback() {
        @Override public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configs) {
            mainHandler.post(() -> inspectRecordingConfigs(configs));
        }
    };

    public AtlasMicCoordinator(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.audioManager = this.context.getSystemService(AudioManager.class);
        this.listener = listener;
        if (audioManager != null) {
            try {
                audioManager.registerAudioRecordingCallback(recordingCallback, mainHandler);
            } catch (Exception e) {
                Log.w(TAG, "registerAudioRecordingCallback failed", e);
            }
        }
    }

    public State getState() {
        return state;
    }

    public String getStateName() {
        return state.name().toLowerCase();
    }

    public boolean isManualSuspended() {
        return manualSuspended;
    }

    public boolean canRunWakeWord() {
        return activityResumed
            && windowFocused
            && !manualSuspended
            && !externalRecordingActive
            && !isCallInProgress()
            && state != State.CB_TX
            && state != State.VOICE_COMMAND
            && state != State.EXTERNAL_INTERRUPTED
            && state != State.SUSPENDED;
    }

    public void setOwnWakeSessionId(int sessionId) {
        mainHandler.post(() -> ownWakeSessionId = sessionId);
    }

    public void onActivityResumed(boolean resumed) {
        mainHandler.post(() -> {
            activityResumed = resumed;
            if (!resumed) {
                mainHandler.removeCallbacks(recoveryTask);
                if (state == State.CB_TX) {
                    listener.onExternalInterrupt("app backgrounded");
                }
                listener.onRequestWakePause();
                transition(State.IDLE);
            } else if (!manualSuspended && windowFocused && !externalRecordingActive && !isCallInProgress()) {
                scheduleRecovery(300L);
            }
        });
    }

    /**
     * Critical fix for Google Messages conversation bubbles & Gboard dictation overlays:
     * Floating bubbles take window focus WITHOUT calling Activity.onPause().
     * Releasing AudioRecord immediately on focus loss lets Gboard / Messages dictate cleanly.
     */
    public void onWindowFocusChanged(boolean hasFocus) {
        mainHandler.post(() -> {
            windowFocused = hasFocus;
            if (!hasFocus) {
                mainHandler.removeCallbacks(recoveryTask);
                if (state == State.WAKE_STANDBY || state == State.RECOVERY) {
                    Log.i(TAG, "Window focus lost (bubble/overlay) -> releasing wake-word mic");
                    listener.onRequestWakePause();
                    transition(State.EXTERNAL_INTERRUPTED);
                }
            } else if (activityResumed && !manualSuspended && !externalRecordingActive && !isCallInProgress()) {
                if (state == State.EXTERNAL_INTERRUPTED || state == State.IDLE) {
                    scheduleRecovery(350L);
                }
            }
        });
    }

    public void setManualSuspended(boolean suspended) {
        mainHandler.post(() -> {
            manualSuspended = suspended;
            mainHandler.removeCallbacks(recoveryTask);
            if (suspended) {
                if (state == State.CB_TX) {
                    listener.onExternalInterrupt("manual mic pause");
                }
                listener.onRequestWakePause();
                transition(State.SUSPENDED);
            } else if (activityResumed && windowFocused && !externalRecordingActive && !isCallInProgress()) {
                scheduleRecovery(250L);
            }
        });
    }

    public void enterVoiceCommand() {
        mainHandler.post(() -> {
            mainHandler.removeCallbacks(recoveryTask);
            externalRecordingActive = false;
            transition(State.VOICE_COMMAND);
        });
    }

    public void exitVoiceCommand() {
        mainHandler.post(() -> {
            lastVoiceCommandEndedAt = android.os.SystemClock.elapsedRealtime();
            if (state == State.VOICE_COMMAND) {
                scheduleRecovery(450L);
            }
        });
    }

    /**
     * Synchronously stops SherpaWakeWordEngine off the UI thread and verifies AudioRecord is released
     * before invoking onReady for CB WebView transmission.
     */
    public void acquireForCbTx(SherpaWakeWordEngine wakeEngine, AtlasAudioRouter router, Runnable onReady, Runnable onDenied) {
        mainHandler.post(() -> {
            boolean recentVoiceCmd = state == State.VOICE_COMMAND
                || (android.os.SystemClock.elapsedRealtime() - lastVoiceCommandEndedAt) < 1200L;
            if (manualSuspended || isCallInProgress() || (externalRecordingActive && !recentVoiceCmd)) {
                if (onDenied != null) onDenied.run();
                return;
            }
            externalRecordingActive = false;
            mainHandler.removeCallbacks(recoveryTask);
            transition(State.CB_TX);
            listener.onRequestWakePause();
            handoffExec.execute(() -> {
                if (wakeEngine != null) {
                    wakeEngine.stop();
                }
                if (recentVoiceCmd) {
                    // Allow Android SpeechRecognizer a brief moment to finish releasing its mic session
                    try { Thread.sleep(140L); } catch (InterruptedException ignored) {}
                }
                mainHandler.post(() -> {
                    if (state != State.CB_TX) {
                        if (onDenied != null) onDenied.run();
                        return;
                    }
                    if (router != null) router.enterTxRouting();
                    if (onReady != null) onReady.run();
                });
            });
        });
    }

    public void releaseCbTx(AtlasAudioRouter router) {
        mainHandler.post(() -> {
            if (router != null) router.exitTxRouting();
            if (state == State.CB_TX) {
                scheduleRecovery(350L);
            }
        });
    }

    public void shutdown() {
        mainHandler.removeCallbacks(recoveryTask);
        if (audioManager != null) {
            try { audioManager.unregisterAudioRecordingCallback(recordingCallback); } catch (Exception ignored) {}
        }
        handoffExec.shutdownNow();
    }

    private boolean isCallInProgress() {
        if (audioManager == null) return false;
        int mode = audioManager.getMode();
        return mode == AudioManager.MODE_IN_CALL
            || mode == AudioManager.MODE_RINGTONE
            || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && mode == AudioManager.MODE_CALL_SCREENING);
    }

    private void inspectRecordingConfigs(List<AudioRecordingConfiguration> configs) {
        if (configs == null) return;
        boolean otherAppRecording = false;
        boolean ourWakeSilenced = false;
        for (AudioRecordingConfiguration cfg : configs) {
            int sid = cfg.getClientAudioSessionId();
            if (ownWakeSessionId >= 0 && sid == ownWakeSessionId) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && cfg.isClientSilenced()) {
                    ourWakeSilenced = true;
                }
            } else {
                // Ignore our own WebView CB TX or SpeechRecognizer session while we intentionally own the mic
                if (state != State.CB_TX && state != State.VOICE_COMMAND) {
                    otherAppRecording = true;
                }
            }
        }
        boolean recentVoiceCmd = (android.os.SystemClock.elapsedRealtime() - lastVoiceCommandEndedAt) < 1200L;
        boolean callActive = isCallInProgress();
        externalRecordingActive = callActive || (!recentVoiceCmd && (otherAppRecording || ourWakeSilenced));

        if (externalRecordingActive) {
            mainHandler.removeCallbacks(recoveryTask);
            if (state == State.CB_TX && callActive) {
                Log.i(TAG, "Phone call detected during CB TX -> terminating CB TX safely");
                transition(State.EXTERNAL_INTERRUPTED);
                listener.onExternalInterrupt("phone call");
            } else if (state == State.WAKE_STANDBY || state == State.RECOVERY || ourWakeSilenced) {
                Log.i(TAG, "External app/call requested microphone -> suspending wake-word capture");
                listener.onRequestWakePause();
                transition(State.EXTERNAL_INTERRUPTED);
            }
        } else if (state == State.EXTERNAL_INTERRUPTED && activityResumed && windowFocused && !manualSuspended) {
            scheduleRecovery(450L);
        }
    }

    private void scheduleRecovery(long delayMs) {
        mainHandler.removeCallbacks(recoveryTask);
        transition(State.RECOVERY);
        mainHandler.postDelayed(recoveryTask, delayMs);
    }

    private void transition(State next) {
        if (state == next) return;
        state = next;
        listener.onMicStateChanged(next);
    }
}
