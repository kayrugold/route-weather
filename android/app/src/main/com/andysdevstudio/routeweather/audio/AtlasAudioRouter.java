package com.andysdevstudio.routeweather.audio;

import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONObject;

import java.util.List;

/**
 * Physical audio device inspection & routing coordinator for Route Atlas CB Radio.
 * Distinct from AudioFocus: ensures incoming CB audio plays through truck Bluetooth A2DP stereo
 * (instead of getting stuck on the phone earpiece/speaker after WebView getUserMedia),
 * supports Bluetooth headsets (HFP/SCO/BLE), wired headsets, tablets, disconnect recovery,
 * and optional user route overrides.
 */
public final class AtlasAudioRouter {
    private static final String TAG = "AtlasAudioRouter";

    public static final String ROUTE_AUTO = "auto";
    public static final String ROUTE_MEDIA = "media";
    public static final String ROUTE_BLUETOOTH_SCO = "bluetooth_sco";
    public static final String ROUTE_SPEAKER = "speaker";

    public interface Listener {
        void onAudioDevicesChanged(String diagnosticsJson);
    }

    private final Context context;
    private final AudioManager audioManager;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private String routePreference = ROUTE_AUTO;
    private boolean txRoutingActive = false;
    private boolean scoStartedLegacy = false;

    private final Runnable verifyNormalModeTask = this::restoreNormalModeInternal;

    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
            handleDeviceTopologyChanged();
        }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
            handleDeviceTopologyChanged();
        }
    };

    public AtlasAudioRouter(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.audioManager = this.context.getSystemService(AudioManager.class);
        this.listener = listener;
        if (audioManager != null) {
            try {
                audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler);
            } catch (Exception e) {
                Log.w(TAG, "registerAudioDeviceCallback failed", e);
            }
        }
    }

    public void setRoutePreference(String route) {
        mainHandler.post(() -> {
            if (ROUTE_MEDIA.equals(route) || ROUTE_BLUETOOTH_SCO.equals(route) || ROUTE_SPEAKER.equals(route)) {
                routePreference = route;
            } else {
                routePreference = ROUTE_AUTO;
            }
            if (txRoutingActive) {
                applyTxRoutingInternal();
            } else {
                restoreNormalModeInternal();
            }
            notifyDevicesChanged();
        });
    }

    public String getRoutePreference() {
        return routePreference;
    }

    /** Called immediately before WebView getUserMedia starts CB TX. */
    public void enterTxRouting() {
        mainHandler.post(() -> {
            mainHandler.removeCallbacks(verifyNormalModeTask);
            txRoutingActive = true;
            applyTxRoutingInternal();
            notifyDevicesChanged();
        });
    }

    /** Called when CB TX ends (or during RX/IDLE) so A2DP truck stereo playback is preserved. */
    public void exitTxRouting() {
        mainHandler.post(() -> {
            txRoutingActive = false;
            restoreNormalModeInternal();
            // Chromium WebView can re-assert setCommunicationDevice(speaker) / MODE_IN_COMMUNICATION
            // while tearing down MediaStream; re-verify MODE_NORMAL at 280ms and 900ms so incoming CB
            // audio reliably returns to truck Bluetooth A2DP stereo instead of sticking on phone speaker.
            mainHandler.removeCallbacks(verifyNormalModeTask);
            mainHandler.postDelayed(verifyNormalModeTask, 280L);
            mainHandler.postDelayed(verifyNormalModeTask, 900L);
            notifyDevicesChanged();
        });
    }

    /** Ensures RX playback uses normal media routing (truck BT A2DP / wired / speaker) and not earpiece. */
    public void ensureRxRouting() {
        mainHandler.post(() -> {
            if (txRoutingActive) return;
            restoreNormalModeInternal();
        });
    }

    public void shutdown() {
        mainHandler.removeCallbacks(verifyNormalModeTask);
        if (audioManager != null) {
            try { audioManager.unregisterAudioDeviceCallback(deviceCallback); } catch (Exception ignored) {}
            txRoutingActive = false;
            restoreNormalModeInternal();
        }
    }

    private void handleDeviceTopologyChanged() {
        if (txRoutingActive) {
            applyTxRoutingInternal();
        } else {
            restoreNormalModeInternal();
        }
        notifyDevicesChanged();
    }

    private void applyTxRoutingInternal() {
        if (audioManager == null) return;
        try {
            if (ROUTE_MEDIA.equals(routePreference)) {
                // Keep A2DP truck stereo output + phone mic cleanly without forcing HFP SCO
                clearCommDeviceCompat();
                audioManager.setMode(AudioManager.MODE_NORMAL);
                return;
            }
            if (ROUTE_SPEAKER.equals(routePreference)) {
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    AudioDeviceInfo spk = findCommDeviceByType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER);
                    if (spk != null) audioManager.setCommunicationDevice(spk);
                } else {
                    stopLegacySco();
                    audioManager.setSpeakerphoneOn(true);
                }
                return;
            }

            // AUTO or BLUETOOTH_SCO: only route communication to Bluetooth if a BT headset with mic is actually present
            boolean hasBtMic = hasBluetoothMicInput();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo btHeadset = findBluetoothCommDevice();
                if (btHeadset != null && (hasBtMic || ROUTE_BLUETOOTH_SCO.equals(routePreference))) {
                    audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    audioManager.setCommunicationDevice(btHeadset);
                    Log.i(TAG, "TX routed to BT communication device: " + describeDevice(btHeadset));
                    return;
                }
                // Wired headset with mic?
                AudioDeviceInfo wired = findWiredCommDevice();
                if (wired != null) {
                    audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    audioManager.setCommunicationDevice(wired);
                    return;
                }
                // Truck Bluetooth A2DP stereo (no HFP mic) or phone only: keep MODE_NORMAL so A2DP stereo isn't hijacked to earpiece
                clearCommDeviceCompat();
                audioManager.setMode(AudioManager.MODE_NORMAL);
            } else {
                if (hasBtMic || ROUTE_BLUETOOTH_SCO.equals(routePreference)) {
                    audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    audioManager.setSpeakerphoneOn(false);
                    audioManager.startBluetoothSco();
                    audioManager.setBluetoothScoOn(true);
                    scoStartedLegacy = true;
                } else {
                    stopLegacySco();
                    audioManager.setMode(AudioManager.MODE_NORMAL);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "applyTxRoutingInternal failed", e);
        }
    }

    private void restoreNormalModeInternal() {
        if (audioManager == null || txRoutingActive) return;
        try {
            // Never disrupt an active telephone call
            int curMode = audioManager.getMode();
            if (curMode == AudioManager.MODE_IN_CALL || curMode == AudioManager.MODE_RINGTONE) {
                return;
            }
            clearCommDeviceCompat();
            if (curMode != AudioManager.MODE_NORMAL) {
                audioManager.setMode(AudioManager.MODE_NORMAL);
            }
        } catch (Exception e) {
            Log.w(TAG, "restoreNormalModeInternal failed", e);
        }
    }

    private void clearCommDeviceCompat() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try { audioManager.clearCommunicationDevice(); } catch (Exception ignored) {}
        } else {
            stopLegacySco();
            try { audioManager.setSpeakerphoneOn(false); } catch (Exception ignored) {}
        }
    }

    @SuppressWarnings("deprecation")
    private void stopLegacySco() {
        if (audioManager == null || !scoStartedLegacy) return;
        scoStartedLegacy = false;
        try {
            audioManager.setBluetoothScoOn(false);
            audioManager.stopBluetoothSco();
        } catch (Exception ignored) {}
    }

    private boolean hasBluetoothMicInput() {
        if (audioManager == null) return false;
        AudioDeviceInfo[] inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS);
        for (AudioDeviceInfo d : inputs) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) return true;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t == AudioDeviceInfo.TYPE_BLE_HEADSET) return true;
        }
        return false;
    }

    private AudioDeviceInfo findBluetoothCommDevice() {
        if (audioManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null;
        List<AudioDeviceInfo> avail = audioManager.getAvailableCommunicationDevices();
        for (AudioDeviceInfo d : avail) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLE_HEADSET || t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                return d;
            }
        }
        return null;
    }

    private AudioDeviceInfo findWiredCommDevice() {
        if (audioManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null;
        List<AudioDeviceInfo> avail = audioManager.getAvailableCommunicationDevices();
        for (AudioDeviceInfo d : avail) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_USB_HEADSET) {
                return d;
            }
        }
        return null;
    }

    private AudioDeviceInfo findCommDeviceByType(int type) {
        if (audioManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null;
        for (AudioDeviceInfo d : audioManager.getAvailableCommunicationDevices()) {
            if (d.getType() == type) return d;
        }
        return null;
    }

    private static String describeDevice(AudioDeviceInfo d) {
        if (d == null) return "Unknown";
        CharSequence name = d.getProductName();
        String label = (name != null && name.length() > 0) ? name.toString().trim() : "";
        String kind;
        switch (d.getType()) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: kind = "Bluetooth Media (A2DP)"; break;
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: kind = "Bluetooth Headset (SCO)"; break;
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: kind = "Wired Headset"; break;
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES: kind = "Wired Headphones"; break;
            case AudioDeviceInfo.TYPE_USB_HEADSET: kind = "USB Headset"; break;
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: kind = "Phone Speaker"; break;
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE: kind = "Phone Earpiece"; break;
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: kind = "Built-in Mic"; break;
            default:
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && d.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                    kind = "Bluetooth LE Headset";
                } else {
                    kind = "Audio Device #" + d.getType();
                }
                break;
        }
        return label.isEmpty() ? kind : (label + " (" + kind + ")");
    }

    private String resolveActiveOutputLabel() {
        if (audioManager == null) return "Unknown";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && txRoutingActive) {
            AudioDeviceInfo comm = audioManager.getCommunicationDevice();
            if (comm != null) return describeDevice(comm);
        }
        AudioDeviceInfo[] outs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        AudioDeviceInfo a2dp = null, wired = null, sco = null, speaker = null;
        for (AudioDeviceInfo d : outs) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) a2dp = d;
            else if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_USB_HEADSET) wired = d;
            else if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t == AudioDeviceInfo.TYPE_BLE_HEADSET)) sco = d;
            else if (t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) speaker = d;
        }
        if (ROUTE_SPEAKER.equals(routePreference) && speaker != null) return describeDevice(speaker);
        if (a2dp != null) return describeDevice(a2dp);
        if (wired != null) return describeDevice(wired);
        if (sco != null) return describeDevice(sco);
        return speaker != null ? describeDevice(speaker) : "Phone Speaker";
    }

    private String resolveActiveInputLabel() {
        if (audioManager == null) return "Unknown";
        AudioDeviceInfo[] ins = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS);
        AudioDeviceInfo bt = null, wired = null, builtin = null;
        for (AudioDeviceInfo d : ins) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t == AudioDeviceInfo.TYPE_BLE_HEADSET)) bt = d;
            else if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_USB_HEADSET) wired = d;
            else if (t == AudioDeviceInfo.TYPE_BUILTIN_MIC) builtin = d;
        }
        if (ROUTE_SPEAKER.equals(routePreference) || ROUTE_MEDIA.equals(routePreference)) {
            return builtin != null ? describeDevice(builtin) : "Built-in Mic";
        }
        if (bt != null) return describeDevice(bt);
        if (wired != null) return describeDevice(wired);
        return builtin != null ? describeDevice(builtin) : "Built-in Mic";
    }

    public String getDiagnosticsJson(String micState, boolean manualSuspended) {
        try {
            JSONObject o = new JSONObject();
            o.put("outputDevice", resolveActiveOutputLabel());
            o.put("inputDevice", resolveActiveInputLabel());
            o.put("routePreference", routePreference);
            o.put("txRoutingActive", txRoutingActive);
            o.put("audioMode", audioManager != null ? audioManager.getMode() : -1);
            o.put("micState", micState != null ? micState : "idle");
            o.put("manualSuspended", manualSuspended);
            o.put("hasBluetoothMic", hasBluetoothMicInput());
            return o.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    private void notifyDevicesChanged() {
        if (listener != null) {
            listener.onAudioDevicesChanged(getDiagnosticsJson(null, false));
        }
    }
}
