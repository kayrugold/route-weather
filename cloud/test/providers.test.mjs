import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import worker from '../index.mjs';
import {TripQuota} from '../quota.mjs';
import {handleTomTom, normalizeRoute} from '../tomtom.mjs';

const point = (longitude, latitude) => ({longitude, latitude});
const fixture = {routes: [{
  summary: {lengthInMeters: 22000, travelTimeInSeconds: 1200},
  legs: [
    {summary: {lengthInMeters: 11000, travelTimeInSeconds: 500}, points: [point(-122.3, 40.4), point(-122.3, 40.5)]},
    {summary: {lengthInMeters: 11000, travelTimeInSeconds: 700}, points: [point(-122.3, 40.5), point(-122.3, 40.6)]},
  ],
  guidance: {instructions: [
    {routeOffsetInMeters: 0, message: 'Head north', point: point(-122.3, 40.4)},
    {routeOffsetInMeters: 11000, message: 'Continue north', point: point(-122.3, 40.5)},
  ]},
}]};
const request = path => new Request('https://route.example' + path);

test('round trip route contract preserves geometry, via points, leg times and directions', () => {
  const result = normalizeRoute(fixture);
  const route = result.routes[0];
  assert.deepEqual(route.geometry.coordinates, [[-122.3,40.4],[-122.3,40.5],[-122.3,40.6]]);
  assert.deepEqual(result.waypoints[1].location, [-122.3,40.5]);
  assert.deepEqual(route.legs.flatMap(leg => leg.annotation.duration), [500,700]);
  assert.equal(route.legs[1].steps[0].instruction, 'Continue north');
  assert.equal(route.legs[1].steps[0].offset, 11000);
});

test('Worker reserves quota before calling TomTom and never returns its credentials', async () => {
  let reserved = false;
  const QUOTA = {getByName: () => ({fetch: async () => {
    if (reserved) return new Response(null, {status: 429});
    reserved = true;
    return new Response(null, {status: 204});
  }})};
  let calls = 0;
  const provider = async (url, options) => {
    url = new URL(url);
    assert.equal(reserved, true);
    calls++;
    assert.equal(url.hostname, 'api.tomtom.com');
    assert.equal(url.pathname, '/search/2/geocode/Anderson%2C%20CA.json');
    assert.equal(url.searchParams.get('key'), 'test-key');
    assert.equal(options.headers.Referer, 'https://route-weather.andy-596.workers.dev/');
    assert.equal(options.redirect, 'manual');
    return Response.json({results: [{position: {lat: 40.45, lon: -122.3}, address: {freeformAddress: 'Anderson, CA'}}]});
  };
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const req = request('/api/search?q=Anderson%2C%20CA');
  const response = await handleTomTom(req, '/search', env, 'demo', provider);
  assert.deepEqual(await response.json(), [{lat: 40.45, lon: -122.3, display_name: 'Anderson, CA'}]);
  assert.equal((await handleTomTom(req, '/search', env, 'demo', provider)).status, 429);
  assert.equal(calls, 1);
});

test('SQLite cap is shared, and demo exhaustion leaves room for the app', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const quota = new TripQuota({storage: {sql: {
    exec(sql, ...args) {
      const statement = sqlite.prepare(sql);
      if (/RETURNING/.test(sql)) return {toArray: () => statement.all(...args)};
      statement.run(...args);
    },
  }}});
  const send = (client, bucket = 'routing') => quota.fetch(new Request('https://quota.internal', {
    method: 'POST', body: JSON.stringify({client, bucket}),
  }));
  const month = new Date().toISOString().slice(0, 7);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(month, 'routing', 4998, 499);
  const responses = await Promise.all([send('demo'), send('demo')]);
  assert.deepEqual(responses.map(r => r.status).sort(), [204, 429]);
  assert.equal((await send('app')).status, 204);
  assert.equal((await send('app')).status, 429);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(month, 'traffic', 1000, 1000);
  assert.equal((await send('demo', 'traffic')).status, 429);
  assert.equal((await send('app', 'traffic')).status, 204);
  sqlite.close();
});

test('standard address search accepts international coordinates without applying the truck search country filter', async () => {
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const req = request('/api/search?q=Oakham%2C%20UK&lat=52.6694&lon=-0.7288');
  const res = await handleTomTom(req, '/search', env, 'app', async provider => {
    const url = new URL(provider);
    assert.equal(url.pathname, '/search/2/geocode/Oakham%2C%20UK.json');
    assert.equal(url.searchParams.get('lat'), '52.6694');
    assert.equal(url.searchParams.get('lon'), '-0.7288');
    assert.equal(url.searchParams.has('countrySet'), false);
    return Response.json({results: [{position: {lat: 52.67, lon: -0.73}, address: {freeformAddress: 'Oakham, UK'}}]});
  });
  assert.deepEqual(await res.json(), [{lat: 52.67, lon: -0.73, display_name: 'Oakham, UK'}]);
});

test('disabled browser traffic and unconfigured app requests fail before upstream', async () => {
  const env = {STUDIO_TRAFFIC: 'off'};
  assert.equal((await worker.fetch(request('/api/traffic/12/1/1'), env)).status, 404);
  assert.equal((await worker.fetch(request('/app-api/route?coords=-122.3,40.4;-122.3,40.5'), env)).status, 503);
  assert.deepEqual(await (await worker.fetch(request('/api/provider-status'), env)).json(), {studioTraffic: false, placesSearch: false});
});

test('both clients can request a traffic tile with the server key', async () => {
  const QUOTA = {getByName: () => ({fetch: async (_, init) => {
    assert.equal(JSON.parse(init.body).bucket, 'traffic');
    return new Response(null, {status: 204});
  }})};
  const env = {QUOTA, STUDIO_TRAFFIC: 'on', TOMTOM_API_KEY: 'test-key'};
  for (const client of ['app', 'demo']) {
    const response = await handleTomTom(request('/api/traffic/12/656/1543'), '/traffic/12/656/1543', env, client, async (url, options) => {
      assert.equal(new URL(url).pathname, '/maps/orbis/traffic/flow/raster/tile/12/656/1543');
      assert.equal(options.headers['TomTom-Api-Key'], 'test-key');
      return new Response(new Uint8Array([137, 80, 78, 71]), {headers: {'Content-Type': 'image/png'}});
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [137, 80, 78, 71]);
  }
});

test('traffic distinguishes a temporary throttle from a monthly cap', async () => {
  const path = '/traffic/12/656/1543';
  const req = request('/api' + path);
  const env = {STUDIO_TRAFFIC: 'on', TOMTOM_API_KEY: 'test-key'};
  const quota = status => ({getByName: () => ({fetch: async () => new Response(null, {status})})});
  const upstream = async () => new Response(null, {status: 429, headers: {'Retry-After': '7'}});
  const limited = await handleTomTom(req, path, {...env, QUOTA: quota(204), CLIENT_RATE: {limit: async ({key}) => {
    assert.equal(key, 'demo:traffic:unknown');
    return {success: false};
  }}}, 'demo', () => assert.fail('client throttle must not call TomTom'));
  assert.equal((await limited.json()).retryAfterSeconds, 60);
  const monthly = await handleTomTom(req, path, {...env, QUOTA: quota(429)}, 'demo',
    () => assert.fail('monthly cap must not call TomTom'));
  assert.equal((await monthly.json()).monthlyLimit, true);
  const tomtom = await handleTomTom(req, path, {...env, QUOTA: quota(204)}, 'demo', upstream);
  assert.equal((await tomtom.json()).retryAfterSeconds, 7);
});

test('place and truck-stop searches use their own quota, preserve names and validate location', async () => {
  const QUOTA = {getByName: () => ({fetch: async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), {bucket: 'places', client: 'app'});
    return new Response(null, {status: 204});
  }})};
  const env = {QUOTA, TOMTOM_API_KEY: 'fixture-key'};
  const respond = async url => {
    const endpoint = new URL(url);
    assert.equal(endpoint.searchParams.get('lat'), '40.45');
    assert.equal(endpoint.searchParams.get('lon'), '-122.3');
    if (endpoint.pathname === '/search/2/nearbySearch/.json') {
      assert.equal(endpoint.searchParams.get('categoryset'), '7358');
      assert.equal(endpoint.searchParams.get('radius'), '50000');
    } else {
      assert.equal(endpoint.pathname, '/search/2/search/Walmart%20Anderson%20CA.json');
      assert.equal(endpoint.searchParams.has('radius'), false);
    }
    return Response.json({results: [{type: 'POI', poi: {name: 'Sample stop'}, dist: 2100,
      address: {freeformAddress: 'Anderson, CA'}, position: {lat: 40.45, lon: -122.3}}]});
  };
  for (const params of ['q=Walmart%20Anderson%20CA&mode=places', 'q=truck%20stop&mode=truck-stops']) {
    const result = await handleTomTom(request('/api/search?' + params + '&lat=40.45&lon=-122.3'), '/search', env, 'app', respond);
    assert.deepEqual(await result.json(), [
      {type: 'POI', display_name: 'Sample stop, Anderson, CA', distance: 2100, lat: 40.45, lon: -122.3},
    ]);
  }
  const invalid = await handleTomTom(request('/api/search?q=truck+stop&mode=truck-stops'), '/search', env, 'app', respond);
  assert.equal(invalid.status, 400);
});
