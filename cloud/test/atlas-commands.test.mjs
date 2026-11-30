import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../../assets/atlas-commands.js', import.meta.url), 'utf8');
const sandbox = { globalThis: {} };
vm.runInNewContext(src, sandbox);
const api = sandbox.globalThis.atlasCommands;

test('parseCommand handles wake-word prefixed and direct commands', () => {
  const wake = api.parseCommand('Router', { requireWakeWord: true });
  assert.equal(wake.action, 'wake');
  assert.equal(wake.label, 'Listening…');
  assert.equal(api.parseCommand('turn on the radio', { requireWakeWord: true }), null);

  const dest = api.parseCommand('Router, destination Stockton California', { requireWakeWord: true });
  assert.equal(dest.action, 'destination');
  assert.equal(dest.value, 'Stockton California');

  const yt = api.parseCommand('Router stop YouTube', { requireWakeWord: true });
  assert.equal(yt.action, 'media_pause');

  const radar = api.parseCommand('weather radar');
  assert.equal(radar.action, 'radar_show');

  const mute = api.parseCommand('mute directions');
  assert.equal(mute.action, 'voice_off');

  const ch19 = api.parseCommand('Router, channel nineteen', { requireWakeWord: true });
  assert.equal(ch19.action, 'cb_channel');
  assert.equal(ch19.value, 'CH 19');

  const fam = api.parseCommand('family channel');
  assert.equal(fam.action, 'cb_channel');
  assert.equal(fam.value, 'FAM');

  const cmp = api.parseCommand('company channel');
  assert.equal(cmp.action, 'cb_channel');
  assert.equal(cmp.value, 'CMP');

  const rng = api.parseCommand('range fifty miles');
  assert.equal(rng.action, 'cb_range');
  assert.equal(rng.value, 50);

  const dismiss = api.parseCommand('dismiss alert');
  assert.equal(dismiss.action, 'alert_dismiss');

  // Natural synonyms & fuzzy wake-word variants
  assert.equal(api.parseCommand('exit entertainment').action, 'media_hide');
  assert.equal(api.parseCommand('turn off entertainment').action, 'media_hide');
  assert.equal(api.parseCommand('bring up entertainment').action, 'media_show');
  assert.equal(api.parseCommand('Router open entertainment', { requireWakeWord: true }).action, 'media_show');
  assert.equal(api.parseCommand('Route her open entertainment', { requireWakeWord: true }).action, 'media_show');
  assert.equal(api.parseCommand('Outer exit entertainment', { requireWakeWord: true }).action, 'media_hide');

  // Flexible hands-free road obstruction reporting
  for (const phrase of [
    'Router, report debris',
    'Router tree in the road',
    'Router object on the highway',
    'Router gator in the lane',
    'Router report a hazard ahead',
  ]) {
    const cmd = api.parseCommand(phrase, { requireWakeWord: true });
    assert.equal(cmd?.action, 'report_obstruction', phrase);
    assert.equal(cmd?.value, 'Debris in road', phrase);
  }
  for (const phrase of [
    'Router, report stopped car',
    'Router broken down truck on the shoulder',
    'Router disabled vehicle ahead',
    'Router car on the shoulder',
  ]) {
    const cmd = api.parseCommand(phrase, { requireWakeWord: true });
    assert.equal(cmd?.action, 'report_obstruction', phrase);
    assert.equal(cmd?.value, 'Stopped vehicle', phrase);
  }
  for (const phrase of [
    'Router, report crash',
    'Router accident ahead',
    'Router report a wreck in the lane',
  ]) {
    const cmd = api.parseCommand(phrase, { requireWakeWord: true });
    assert.equal(cmd?.action, 'report_obstruction', phrase);
    assert.equal(cmd?.value, 'Crash', phrase);
  }
  for (const phrase of [
    'Router, report blocked road',
    'Router highway is closed ahead',
    'Router road blocked',
  ]) {
    const cmd = api.parseCommand(phrase, { requireWakeWord: true });
    assert.equal(cmd?.action, 'report_obstruction', phrase);
    assert.equal(cmd?.value, 'Road blocked', phrase);
  }
});

test('createDispatcher executes registered handlers, multi-hypothesis lists, and wake callback', () => {
  const calls = [];
  const dispatcher = api.createDispatcher({
    wake: () => calls.push('wake'),
    plan_trip: () => calls.push('plan_trip'),
    destination: v => calls.push('dest:' + v),
    media_pause: () => calls.push('pause'),
    media_show: () => calls.push('show'),
  });

  const r1 = dispatcher.handleTranscript('Router', { requireWakeWord: true });
  assert.equal(r1.wakeOnly, true);

  const r2 = dispatcher.handleTranscript('plan trip', { requireWakeWord: false });
  assert.equal(r2.ok, true);

  const r3 = dispatcher.handleTranscript('destination Red Bluff CA', { requireWakeWord: false });
  assert.equal(r3.ok, true);

  const r4 = dispatcher.handleTranscript(['garbled text', 'Router open entertainment'], { requireWakeWord: true });
  assert.equal(r4.ok, true);

  const r5 = dispatcher.handleTranscript('Router, stop YouTube', { requireWakeWord: true });
  assert.equal(r5.ok, true);

  assert.deepEqual(calls, ['wake', 'plan_trip', 'dest:Red Bluff CA', 'show', 'pause']);
});

test('driving radar can be opened, zoomed by voice and exited directly', () => {
  const parse = text => api.parseCommand(text, {requireWakeWord: true});
  assert.equal(parse('Router, show radar').action, 'radar_show');
  assert.equal(parse('Router, toggle radar').action, 'radar_toggle');
  assert.equal(parse('Router, hide radar').action, 'radar_off');
  for (const phrase of ['zoom out 4 times', 'zoom out four times', 'zoom out four levels']) {
    const cmd = parse('Router, ' + phrase);
    assert.equal(cmd.action, 'zoom_out');
    assert.equal(cmd.value, 4);
  }
  for (const phrase of ['return to drive mode', 'resume navigation', 'center map', 'zoom back in']) {
    assert.equal(parse('Router, ' + phrase).action, 'follow_me');
  }
});

test('Router toggles the route weather points through the command dispatcher', () => {
  let visible = true;
  const dispatcher = api.createDispatcher({weather_points: () => {visible = !visible;}});
  for (const phrase of ['Router, toggle weather points', 'Router, toggle the route weather points']) {
    assert.equal(dispatcher.handleTranscript(phrase, {requireWakeWord: true}).ok, true);
    assert.equal(visible, phrase.includes('the route'));
  }
});
