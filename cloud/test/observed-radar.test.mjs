import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../../assets/index.html', import.meta.url), 'utf8');

test('observed radar paints above the street map and below road labels', () => {
  const streetMap = html.match(/createPane\('streetMap'[^;]+?zIndex=(\d+)/);
  const radar = html.match(/createPane\('observedRadar'[^;]+;observedRadarPane\.style\.zIndex=(\d+)/);
  const streetText = html.match(/stPane\.style\.zIndex=(\d+)/);
  assert.ok(+streetMap[1] < +radar[1] && +radar[1] < +streetText[1]);
  assert.match(html, /tileLayer\.wms\(observedRadarUrl\(window\.isRouteWeatherAndroid\),\{pane:'observedRadar'/);
});

test('showing the current observed frame again preserves already-loaded tiles', () => {
  let redraws = 0, adds = 0;
  const radarLayer = {
    wmsParams: {},
    setParams(params) {Object.assign(this.wmsParams, params); this.redraw();},
    redraw() {redraws++;},
    addTo() {adds++;},
  };
  const context = vm.createContext({radarLayer, map: {hasLayer: () => adds > 0}});
  vm.runInContext(html.slice(html.indexOf('function showObservedRadar('), html.indexOf('function removeObservedRadar(')), context);
  const timestamp = Date.UTC(2026, 10, 30, 5, 12);
  context.showObservedRadar(null);
  context.showObservedRadar(timestamp);
  context.showObservedRadar(timestamp);
  assert.equal(adds, 1);
  assert.equal(redraws, 1);
});

test('Android WMS image URLs go directly to NOAA while the browser uses the worker', () => {
  const context = vm.createContext({});
  vm.runInContext(html.slice(html.indexOf('function observedRadarUrl('), html.indexOf('function showObservedRadar(')), context);
  assert.equal(context.observedRadarUrl(true), 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows');
  assert.equal(context.observedRadarUrl(false), '/api/radar');
});
