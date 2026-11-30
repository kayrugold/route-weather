import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../../assets/road-awareness.js', import.meta.url), 'utf8');
const slice = (start, end) => script.slice(script.indexOf(start), script.indexOf(end));
const scheduling = slice('  function originMoved(', "  $('openRoadAhead').onclick").replace(
  /  async function checkAgencyFeeds[\s\S]*?(?=  function checkRoadAhead)/,
  '',
);
const speaking = slice('  function announceRoadReport(', '  function updateRoadAhead(');
const waitForFeeds = () => new Promise(resolve => setImmediate(resolve));

test('TomTom publishes and follows the driving position even when California feeds are still pending', async () => {
  let now = 100000;
  const geometry = [[0, 0], [1, 1]];
  const origin = {geometry, gps: true, along: 0};
  const queries = [];
  const feeds = new Map();
  const sandbox = vm.createContext({
    $: () => ({open: false}),
    Date: {now: () => now},
    navigator: {onLine: true},
    gpsFollowing: true,
    mile: 1.609344,
    roadEnabled: true,
    roadOrigin: () => ({...origin}),
    checkSharedReports() {},
    checkAgencyFeeds: () => new Promise(() => {}),
    updateRoadAhead() {},
    feeds,
    tomTomCheck: null,
    lastTomTomCheck: 0,
    lastTomTomOrigin: null,
    agencyCheck: null,
    lastAgencyCheck: 0,
    lastAgencyOrigin: null,
    loadTomTomIncidents: current => {
      queries.push(current.along);
      return {items: [{title: 'Accident'}]};
    },
  });
  vm.runInContext(scheduling, sandbox);
  sandbox.checkRoadAhead();
  await waitForFeeds();
  assert.equal(feeds.get('tomtom').items[0].title, 'Accident');
  now += 15000;
  origin.along += 2.5;
  sandbox.checkRoadAhead();
  await waitForFeeds();
  assert.deepEqual(queries, [0, 2.5]);
});

test('spoken alerts include distance and location and suppress a duplicate from a second feed', () => {
  const spoken = [];
  const sandbox = vm.createContext({
    window: {atlasAudio: {PRIORITY: {NAVIGATION: 2}, speak: (text, opts) => spoken.push({text, opts})}},
    announced: new Map(),
    lastSpokenAt: 0,
    roadNotice: {},
    hazardNames: {collision: 'Collision'},
    reportKey: report => report.source,
    km: () => 0.1,
    noticeKey: null,
    noticeTimer: null,
    clearTimeout() {},
    setTimeout() {},
    hideRoadNotice() {},
  });
  vm.runInContext(speaking, sandbox);
  const crash = {kind: 'collision', source: 'TomTom Live', distance: 14.1, lat: 38.1, lon: -121.4, place: 'I-5 S near CA-12'};
  sandbox.announceRoadReport(crash, 100000);
  sandbox.announceRoadReport({...crash, source: 'CHP'}, 115000);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Collision reported 14 miles ahead. I-5 S near CA-12.');
  assert.equal(spoken[0].opts.priority, 2);
  assert.equal(sandbox.roadNotice.hidden, false);
});
