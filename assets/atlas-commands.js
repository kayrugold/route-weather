(() => {
  'use strict';

  // Fuzzy wake-word regex covering common on-device ASR transcriptions of "Router" / "Atlas"
  const WAKE_WORD_RE = /^(?:(?:hey|ok|okay|yo)\s+)?(?:router|route\s*her|rowter|rauter|roter|routa|outer|louder|route\s*atlas|atlas)\b[\s,.:;!?-]*/i;

  const WORD_NUMBERS = {
    zero: '0', one: '1', two: '2', three: '3', four: '4',
    five: '5', six: '6', seven: '7', eight: '8', nine: '9',
    ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14',
    fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
    twenty: '20', thirty: '30', forty: '40', fifty: '50', hundred: '100',
  };

  function normalizeNumbers(text) {
    return String(text || '').replace(
      /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred)\b/gi,
      m => WORD_NUMBERS[m.toLowerCase()] || m
    );
  }

  function cleanPhrase(text) {
    return String(text || '')
      .replace(/[’']/g, "'")
      .replace(/[.!?,;:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Parse a spoken transcript into a deterministic Route Weather command.
   * Supports natural synonyms, fuzzy wake-word matching, and both single-shot & sequential modes.
   */
  function parseCommand(rawTranscript, { requireWakeWord = false } = {}) {
    if (!rawTranscript || typeof rawTranscript !== 'string') return null;
    const trimmed = cleanPhrase(rawTranscript);
    if (!trimmed) return null;

    const hasWake = WAKE_WORD_RE.test(trimmed);
    if (requireWakeWord && !hasWake) return null;

    let body = hasWake ? cleanPhrase(trimmed.replace(WAKE_WORD_RE, '')) : trimmed;
    if (!body) {
      return hasWake ? { action: 'wake', label: 'Listening…' } : null;
    }

    // Strip polite filler prefixes like "please", "can you", "could you"
    body = cleanPhrase(body.replace(/^(?:please|can\s+you|could\s+you|go\s+ahead\s+and)\s+/i, ''));
    const lower = body.toLowerCase();
    const normNum = normalizeNumbers(lower);

    // 1. Trip planning & destination
    let m = body.match(/^(?:navigate(?:\s+me)?|route(?:\s+me)?|drive(?:\s+me)?|directions)\s+from\s+(.+?)\s+to\s+(.+)$/i);
    if (m && m[1].trim() && m[2].trim()) {
      const origin = cleanPhrase(m[1]);
      const dest = cleanPhrase(m[2]);
      return { action: 'destination', value: dest, origin, label: `Route: ${origin} → ${dest}` };
    }
    m = body.match(/^(?:(?:set\s+)?destination(?:\s+to)?|navigate(?:\s+me)?\s+to|route(?:\s+me)?\s+to|drive(?:\s+me)?\s+to|go\s+to|take\s+me\s+to|head\s+to|directions\s+to)\s+(.+)$/i);
    if (m && m[1].trim()) {
      const dest = cleanPhrase(m[1]);
      return { action: 'destination', value: dest, label: 'Destination: ' + dest };
    }
    if (/^(?:plan(?:\s+a)?\s+(?:trip|route)|open\s+(?:trip\s+)?planner|trip\s+planner|new\s+(?:trip|route)|change\s+destination)$/.test(lower)) {
      return { action: 'plan_trip', label: 'Trip planner' };
    }
    if (/^(?:start\s+(?:navigation|route|driving|trip)|calculate\s+route|begin\s+(?:navigation|route)|let's\s+go|go)$/.test(lower)) {
      return { action: 'start_navigation', label: 'Start navigation' };
    }
    if (/^(?:clear|cancel|stop|end|delete|remove|exit)\s+(?:the\s+)?(?:route|navigation|trip)$/.test(lower)) {
      return { action: 'clear_route', label: 'Clear route' };
    }

    // 2. YouTube / Entertainment controls (natural verbs!)
    m = body.match(/^(?:(?:search|look\s+up|find)\s+(?:youtube|yt)\s+(?:for\s+)?|(?:youtube|yt)\s+search(?:\s+for)?\s+)(.+)$/i)
      || body.match(/^(?:search|look\s+up|find|play)\s+(?:for\s+)?(.+?)\s+on\s+(?:youtube|yt)$/i);
    if (m && m[1].trim()) {
      const q = cleanPhrase(m[1]);
      return { action: 'media_search', value: q, label: 'YouTube: ' + q };
    }
    if (/^(?:open|show|start|launch|enable|turn\s+on|bring\s+up)\s+(?:the\s+)?(?:youtube|entertainment|media\s+bar|video\s+player)$/.test(lower)
      || /^(?:entertainment|youtube)\s+on$/.test(lower)) {
      return { action: 'media_show', label: 'Entertainment on' };
    }
    if (/^(?:close|exit|hide|quit|dismiss|shut|shut\s+down|disable|turn\s+off|get\s+rid\s+of)\s+(?:the\s+)?(?:youtube|entertainment|media\s+bar|video\s+player)$/.test(lower)
      || /^(?:entertainment|youtube)\s+off$/.test(lower)) {
      return { action: 'media_hide', label: 'Entertainment off' };
    }
    if (/^(?:pause|stop|freeze|hold)\s+(?:the\s+)?(?:youtube|video|videos|music|media|playback|entertainment|playing)$/.test(lower)
      || /^(?:pause|stop\s+playing|pause\s+it)$/.test(lower)) {
      return { action: 'media_pause', label: 'Media paused' };
    }
    if (/^(?:play|resume|unpause|continue)\s+(?:the\s+)?(?:youtube|video|videos|music|media|playback|entertainment)$/.test(lower)
      || /^(?:play|resume|unpause|play\s+it)$/.test(lower)) {
      return { action: 'media_play', label: 'Media playing' };
    }
    if (/^(?:next|skip)(?:\s+(?:track|video|song|one))?$/.test(lower)) {
      return { action: 'media_next', label: 'Next track' };
    }
    if (/^(?:previous|prev|last|go\s+back)(?:\s+(?:track|video|song|one))?$/.test(lower)) {
      return { action: 'media_prev', label: 'Previous track' };
    }
    if (/^(?:expand|maximize|bigger|show)\s+(?:the\s+)?video$/.test(lower)) {
      return { action: 'media_expand', label: 'Video expanded' };
    }
    if (/^(?:minimize|collapse|shrink|smaller|hide)\s+(?:the\s+)?video$/.test(lower)) {
      return { action: 'media_collapse', label: 'Video minimized' };
    }

    // 3. Voice guidance / directions
    if (/^(?:mute|silence|quiet|stop|disable|turn\s+off|shut\s+off)\s+(?:the\s+)?(?:directions|voice|guidance|voice\s+directions|spoken\s+directions|navigation\s+voice)$/.test(lower)
      || /^(?:mute|be\s+quiet|shut\s+up)$/.test(lower)) {
      return { action: 'voice_off', label: 'Directions muted' };
    }
    if (/^(?:unmute|enable|turn\s+on|resume)\s+(?:the\s+)?(?:directions|voice|guidance|voice\s+directions|spoken\s+directions)$/.test(lower)
      || /^unmute$/.test(lower)) {
      return { action: 'voice_on', label: 'Directions on' };
    }

    // 4. Map layers, radar, alerts, zoom, follow, theme
    if (/^toggle\s+(?:the\s+)?(?:route\s+)?weather\s+points$/.test(lower)) {
      return { action: 'weather_points', label: 'Weather points toggled' };
    }
    if (/^(?:(?:hide|close|turn\s+off|disable|exit)\s+(?:the\s+)?(?:weather\s+)?radar|radar\s+off)$/.test(lower)) {
      return { action: 'radar_off', label: 'Radar off' };
    }
    if (/^(?:toggle\s+(?:the\s+)?(?:weather\s+)?radar)$/.test(lower)) {
      return { action: 'radar_toggle', label: 'Radar toggled' };
    }
    if (/^(?:(?:show|open|turn\s+on|enable)\s+)?(?:the\s+)?(?:weather\s+)?radar(?:\s+on)?$/.test(lower)) {
      return { action: 'radar_show', label: 'Show radar' };
    }
    if (/^(?:(?:show|open|turn\s+on|toggle|enable)\s+)?(?:the\s+)?(?:weather\s+)?radar(?:\s+on)?$/.test(lower)) {
      return { action: 'radar_toggle', label: 'Radar toggled' };
    }
    if (/^(?:(?:show|open|turn\s+on|toggle|hide|close|turn\s+off)\s+)?(?:the\s+)?traffic(?:\s+(?:on|off))?$/.test(lower)) {
      return { action: 'traffic_toggle', label: 'Traffic toggled' };
    }
    if (/^(?:(?:show|find|open|toggle|hide|nearby)\s+)?(?:the\s+)?(?:truck\s+stops|fuel\s+stops)$/.test(lower)) {
      return { action: 'truck_stops', label: 'Truck stops' };
    }
    if (/^(?:(?:show|find|open|toggle|hide)\s+)?(?:the\s+)?(?:weigh\s+stations|truck\s+scales|scales)$/.test(lower)) {
      return { action: 'scales', label: 'Weigh stations' };
    }
    if (/^(?:(?:show|find|open|toggle|hide)\s+)?(?:the\s+)?(?:rest\s+areas|rest\s+stops)$/.test(lower)) {
      return { action: 'rest_areas', label: 'Rest areas' };
    }
    if (/^(?:dismiss|clear|hide|close|exit)\s+(?:the\s+)?(?:weather\s+|emergency\s+)?alerts?$/.test(lower)) {
      return { action: 'alert_dismiss', label: 'Alert dismissed' };
    }
    if (/^(?:show|view|open)\s+(?:the\s+)?(?:weather\s+|emergency\s+)?(?:alerts?|area)$/.test(lower)
      || /^(?:weather\s+alert|emergency\s+alerts?)$/.test(lower)) {
      return { action: 'alert_show', label: 'Show alert area' };
    }
    m = normNum.match(/^zoom\s+(in|out)(?:\s+(\d{1,2})(?:\s+(?:times?|levels?|steps?))?)?$/i);
    if (m) {
      return { action: 'zoom_' + m[1].toLowerCase(), value: Math.min(10, Math.max(1, Number(m[2] || 1))), label: 'Zoom ' + m[1].toLowerCase() };
    }
    if (/^(?:closer|zoom\s+closer)$/.test(lower)) return { action: 'zoom_in', label: 'Zoom in' };
    if (/^(?:farther|further|back\s+out)$/.test(lower)) return { action: 'zoom_out', label: 'Zoom out' };
    if (/^(?:follow\s+me|center\s+(?:gps|(?:the\s+)?map)|zoom\s+back\s+in|recenter|my\s+location|track\s+me|(?:go\s+)?back\s+to\s+(?:drive|driving|navigation)(?:\s+mode)?|(?:return\s+to\s+)?(?:drive|driving|navigation)\s+mode|return\s+to\s+navigation|resume\s+(?:driving|navigation))$/.test(lower)) {
      return { action: 'follow_me', label: 'Drive mode' };
    }
    if (/^(?:day\s+mode|light\s+mode|daytime)$/.test(lower)) {
      return { action: 'theme_day', label: 'Day mode' };
    }
    if (/^(?:night\s+mode|dark\s+mode|nighttime)$/.test(lower)) {
      return { action: 'theme_night', label: 'Night mode' };
    }

    // 4b. Hands-free road obstruction reporting (flexible natural phrasing for drivers)
    if (/^(?:(?:report|mark|flag|log|drop)\s+(?:a\s+|an\s+)?)?(?:debris|object|something|stuff|tree|downed\s+tree|fallen\s+tree|branch|tire|gator|retread|obstruction|obstacle|hazard)(?:\s+(?:in|on)\s+(?:the\s+)?(?:road|roadway|highway|lane|freeway|interstate))?(?:\s+ahead)?$/.test(lower)) {
      return { action: 'report_obstruction', value: 'Debris in road', label: 'Report: Debris in road' };
    }
    if (/^(?:(?:report|mark|flag|log)\s+(?:a\s+|an\s+)?)?(?:stopped|stalled|disabled|broken\s+down|stranded|abandoned)\s+(?:car|vehicle|truck|semi|rig|auto)(?:\s+(?:on\s+(?:the\s+)?shoulder|in\s+(?:the\s+)?(?:road|lane)))?(?:\s+ahead)?$/.test(lower)
      || /^(?:(?:report|mark)\s+(?:a\s+)?)?(?:car|truck|vehicle)\s+(?:on\s+(?:the\s+)?shoulder|stopped\s+in\s+(?:the\s+)?(?:road|lane)|broken\s+down)$/.test(lower)) {
      return { action: 'report_obstruction', value: 'Stopped vehicle', label: 'Report: Stopped vehicle' };
    }
    if (/^(?:(?:report|mark|flag|log)\s+(?:a\s+|an\s+)?)?(?:(?:car|truck|traffic)\s+)?(?:crash|accident|wreck|collision|pileup)(?:\s+(?:in\s+(?:the\s+)?(?:road|lane)|ahead))?$/.test(lower)) {
      return { action: 'report_obstruction', value: 'Crash', label: 'Report: Crash' };
    }
    if (/^(?:(?:report|mark|flag|log)\s+(?:a\s+|an\s+)?)?(?:(?:blocked|closed)\s+(?:road|roadway|highway|lane|freeway|interstate)|(?:road|roadway|highway|lane|freeway|interstate)\s+(?:is\s+)?(?:blocked|closed)|(?:road\s+)?closure)(?:\s+ahead)?$/.test(lower)) {
      return { action: 'report_obstruction', value: 'Road blocked', label: 'Report: Road blocked' };
    }

    // 5. CB Radio channels & controls (Phase 4)
    if (/^(?:open|show|turn\s+on|enable|start)\s+(?:the\s+)?(?:cb|cb\s+radio|radio)$/.test(lower)
      || /^(?:cb|cb\s+radio)\s+on$/.test(lower)) {
      return { action: 'cb_show', label: 'CB Radio on' };
    }
    if (/^(?:close|hide|turn\s+off|disable|exit)\s+(?:the\s+)?(?:cb|cb\s+radio|radio)$/.test(lower)
      || /^(?:cb|cb\s+radio)\s+off$/.test(lower)) {
      return { action: 'cb_hide', label: 'CB Radio off' };
    }
    if (/^(?:mute|silence|squelch)\s+(?:the\s+)?(?:cb|cb\s+radio|radio)$/.test(lower)) {
      return { action: 'cb_mute', value: true, label: 'CB Muted' };
    }
    if (/^(?:unmute)\s+(?:the\s+)?(?:cb|cb\s+radio|radio)$/.test(lower)) {
      return { action: 'cb_mute', value: false, label: 'CB Unmuted' };
    }
    if (/^(?:say\s+again|repeat\s+(?:that|last|cb|radio)|replay\s+(?:cb|radio|last))$/.test(lower)) {
      return { action: 'cb_replay', label: 'CB Replay' };
    }
    if (/^(?:stop|silence|quiet|turn\s+off)\s+(?:the\s+)?(?:weather\s+radio|wx\s+radio|noaa\s+radio)$/.test(lower)) {
      return { action: 'wx_radio_stop', label: 'WX Radio off' };
    }
    if (/^(?:(?:play|open|start|turn\s+on|listen\s+to)\s+)?(?:the\s+)?(?:weather\s+radio|wx\s+radio|noaa\s+(?:weather\s+)?radio)$/.test(lower)) {
      return { action: 'wx_radio_toggle', label: 'WX Weather Radio' };
    }
    if (/^(?:family\s+channel|switch\s+to\s+family|channel\s+family|go\s+to\s+family)$/.test(lower)) {
      return { action: 'cb_channel', value: 'FAM', label: 'CB: Family' };
    }
    if (/^(?:company\s+channel|switch\s+to\s+company|channel\s+company|fleet\s+channel|go\s+to\s+company)$/.test(lower)) {
      return { action: 'cb_channel', value: 'CMP', label: 'CB: Company' };
    }
    m = normNum.match(/^(?:(?:switch\s+to|go\s+to)\s+)?(?:cb\s+)?channel\s+(\d{1,3})$/i);
    if (m) {
      return { action: 'cb_channel', value: 'CH ' + m[1], label: 'CB: Channel ' + m[1] };
    }
    if (/^(?:(?:set\s+)?(?:cb\s+)?range\s+(?:to\s+)?global|global\s+range)$/.test(lower)) {
      return { action: 'cb_range', value: 0, label: 'CB Range: Global' };
    }
    m = normNum.match(/^(?:(?:set\s+)?(?:cb\s+)?range\s+(?:to\s+)?)(\d{1,3})\s*(?:mi|miles?)?$/i);
    if (m) {
      return { action: 'cb_range', value: Number(m[1]), label: 'CB Range: ' + m[1] + ' mi' };
    }
    if (/^(?:transmit|key\s+mic|talk\s+on\s+cb|open\s+mic|key\s+up)$/.test(lower)) {
      return { action: 'cb_tx_start', label: 'CB Transmit' };
    }
    if (/^(?:end\s+transmission|stop\s+transmitting|over\s+and\s+out|close\s+mic|stop\s+talking)$/.test(lower)) {
      return { action: 'cb_tx_stop', label: 'CB Standby' };
    }
    if (/^(?:enable|turn\s+on|start|arm)\s+(?:hands[\s-]*free\s+cb|cb\s+hands[\s-]*free|vox(?:\s+mode)?)$/.test(lower)) {
      return { action: 'cb_vox', value: true, label: 'Hands-free CB on' };
    }
    if (/^(?:disable|turn\s+off|stop|disarm)\s+(?:hands[\s-]*free\s+cb|cb\s+hands[\s-]*free|vox(?:\s+mode)?)$/.test(lower)) {
      return { action: 'cb_vox', value: false, label: 'Hands-free CB off' };
    }
    if (/^(?:mute)\s+(?:the\s+)?(?:mic|microphone|cb\s+mic|cb\s+microphone)$/.test(lower)) {
      return { action: 'cb_mic_mute', value: true, label: 'Microphone muted' };
    }
    if (/^(?:unmute)\s+(?:the\s+)?(?:mic|microphone|cb\s+mic|cb\s+microphone)$/.test(lower)) {
      return { action: 'cb_mic_mute', value: false, label: 'Microphone unmuted' };
    }

    return null;
  }

  function createDispatcher(handlers = {}) {
    function dispatch(cmd) {
      if (!cmd || !cmd.action) return { ok: false, message: 'Unknown command' };
      const fn = handlers[cmd.action];
      if (typeof fn !== 'function') {
        return { ok: false, message: 'Not available yet: ' + (cmd.label || cmd.action) };
      }
      try {
        const res = fn(cmd.value, cmd);
        if (res === false) return { ok: false, message: cmd.label || cmd.action };
        return { ok: true, label: cmd.label || cmd.action };
      } catch (err) {
        return { ok: false, message: String(err?.message || err || 'Command failed') };
      }
    }

    function handleTranscript(transcript, options) {
      const candidates = Array.isArray(transcript) ? transcript : [transcript];
      let wakeMatch = null;
      for (const candidate of candidates) {
        const cmd = parseCommand(candidate, options);
        if (!cmd) continue;
        if (cmd.action === 'wake') {
          if (!wakeMatch) wakeMatch = cmd;
          continue;
        }
        const result = dispatch(cmd);
        return { matched: true, ...result, cmd, transcript: candidate };
      }
      if (wakeMatch) {
        handlers.wake?.();
        return { matched: true, ok: true, wakeOnly: true, cmd: wakeMatch, transcript: candidates[0] || '' };
      }
      return { matched: false, ok: false, transcript: candidates[0] || '' };
    }

    return { dispatch, handleTranscript, parseCommand };
  }

  globalThis.atlasCommands = {
    parseCommand,
    createDispatcher,
  };
})();
