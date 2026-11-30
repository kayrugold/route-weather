import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../../assets/index.html', import.meta.url), 'utf8');
const between = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));

test('Set Dest uses pinned coordinates and starts a fresh trip when GPS is available', async () => {
  const fields = {start: {}, end: {}};
  const pins = {};
  const ctx = vm.createContext({
    $: id => fields[id], pins, map: {closePopup() {}}, planning: false, trip: null,
    currentGpsLatLon: () => ({lat: 31.7683, lon: 35.2137}),
    buildTrip: (...args) => { assert.deepEqual(args, []); return true; },
  });
  vm.runInContext(between('async function setDestinationFromRoad', 'async function previewWaypoint'), ctx);
  assert.equal(await ctx.setDestinationFromRoad({lat: 31.799, lon: 35.152, label: 'Main Road'}), true);
  assert.equal(pins.start.lat, 31.7683);
  assert.equal(pins.end.lon, 35.152);
  assert.equal(fields.end.value, 'Main Road');
});

test('Set Dest saves the map pin and opens the planner when a start is needed', async () => {
  let opened = false, focused = false;
  const fields = {start: {value: '', focus: () => {focused = true;}}, end: {}, routeStatus: {}};
  const pins = {};
  const ctx = vm.createContext({
    $: id => fields[id], pins, map: {closePopup() {}}, planning: false, trip: null,
    currentGpsLatLon: () => null, openPlanner: () => {opened = true;},
  });
  vm.runInContext(between('async function setDestinationFromRoad', 'async function previewWaypoint'), ctx);
  await ctx.setDestinationFromRoad({lat: 31.799, lon: 35.152, label: 'Main Road'});
  assert.ok(opened && focused);
  assert.equal(pins.end.text, fields.end.value);
});

test('offline vector labels use their own map context and retain local names', () => {
  const ctx = vm.createContext({
    map: {getCenter: () => ({lat: 31.7683, lng: 35.2137})},
    window: {routeWeatherLocalMapNames: () => true},
    streetGeometry: (_tiles, layer, _scale, _origin, accept) => {
      if (layer === 'place') accept(
        {type: 1, properties: {class: 'city', name: 'ירושלים', name_en: 'Jerusalem'}},
        () => [[{x: 90, y: 140}]],
      );
    },
  });
  vm.runInContext(between('function streetLabelCandidates', 'function paintStreetLabels'), ctx);
  assert.equal(ctx.streetLabelCandidates([], 1, {}, 200, 300, 12, point => point)[0].text, 'ירושלים');
});
