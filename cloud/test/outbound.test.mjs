import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {TripQuota, TomTomOutbound} from '../quota.mjs';
import {handleTomTom} from '../tomtom.mjs';

const month = () => new Date().toISOString().slice(0, 7);
const request = path => new Request('https://route.example' + path);

// In-memory SQLite storage that executes SELECT/RETURNING as queries and
// everything else as mutations, mirroring the Durable Object storage shape.
const inMemory = () => {
  const sqlite = new DatabaseSync(':memory:');
  return {
    sqlite,
    storage: {
      sql: {
        exec(sql, ...args) {
          const statement = sqlite.prepare(sql);
          if (/^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)) return {toArray: () => statement.all(...args)};
          statement.run(...args);
        },
      },
    },
  };
};

const sendOutbound = (quota, {bucket, client, outcome}) =>
  quota.fetch(new Request('https://quota.internal/outbound', {
    method: 'POST', body: JSON.stringify({bucket, client, outcome}),
  }));

test('TomTomOutbound records a successful upstream attempt and outcome', async () => {
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  counter.record('routing', 'app', 'success');
  const row = sqlite.prepare('SELECT attempts, successes, http_failures, network_failures FROM tomtom_outbound').get();
  assert.equal(row.attempts, 1);
  assert.equal(row.successes, 1);
  assert.equal(row.http_failures, 0);
  assert.equal(row.network_failures, 0);
});

test('TomTomOutbound counts http failures and network failures as failures', async () => {
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  counter.record('search', 'demo', 'http failure');
  counter.record('search', 'demo', 'network failure');
  const row = sqlite.prepare('SELECT attempts, successes, http_failures, network_failures FROM tomtom_outbound').get();
  assert.equal(row.attempts, 2);
  assert.equal(row.successes, 0);
  assert.equal(row.http_failures, 1);
  assert.equal(row.network_failures, 1);
});

test('concurrent attempts are accounted without lost updates', async () => {
  const {storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  await Promise.all(Array.from({length: 50}, () => counter.record('traffic', 'demo', 'success')));
  const report = counter.outboundReport();
  assert.deepEqual(report.buckets.traffic.demo, {attempts: 50, successes: 50, http_failures: 0, network_failures: 0});
});

test('counters are scoped by UTC month, bucket and client', async () => {
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  counter.record('routing', 'app', 'success');
  counter.record('routing', 'demo', 'network failure');
  counter.record('search', 'app', 'success');
  const rows = sqlite.prepare('SELECT month, bucket, client, attempts FROM tomtom_outbound ORDER BY bucket, client').all();
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.month, month());
  assert.deepEqual(rows.map(row => [row.bucket, row.client, row.attempts]).sort(),
    [['routing', 'app', 1], ['routing', 'demo', 1], ['search', 'app', 1]]);
  // Same key aggregates instead of duplicating.
  counter.record('routing', 'app', 'http failure');
  const aggregate = sqlite.prepare('SELECT attempts, http_failures FROM tomtom_outbound WHERE bucket = ? AND client = ?').get('routing', 'app');
  assert.equal(aggregate.attempts, 2);
  assert.equal(aggregate.http_failures, 1);
});

test('outbound report starts from the measured coverage month', async () => {
  const {storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  const report = counter.outboundReport();
  assert.equal(report.measuredFrom, '2026-12');
  assert.equal(report.month, month());
  assert.deepEqual(Object.keys(report).sort(), ['buckets', 'measuredFrom', 'month']);
  assert.deepEqual(Object.keys(report.buckets).sort(),
    ['incidents', 'places', 'reverse', 'routing', 'search', 'traffic']);
  for (const bucket of Object.values(report.buckets)) {
    assert.deepEqual(Object.keys(bucket).sort(), ['app', 'demo']);
    for (const client of Object.values(bucket)) {
      assert.deepEqual(Object.keys(client).sort(), ['attempts', 'http_failures', 'network_failures', 'successes']);
      assert.deepEqual(client, {attempts: 0, http_failures: 0, network_failures: 0, successes: 0});
    }
  }
});

test('outbound report covers only the current UTC month', async () => {
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  const lastMonth = String(new Date(Date.now() - 86400000 * 35).toISOString().slice(0, 7));
  sqlite.prepare('INSERT INTO tomtom_outbound VALUES (?, ?, ?, ?, ?, ?, ?)').run(lastMonth, 'search', 'demo', 9, 0, 9, 0);
  counter.record('search', 'demo', 'success');
  const report = counter.outboundReport();
  assert.deepEqual(report.buckets.search.demo, {attempts: 1, successes: 1, http_failures: 0, network_failures: 0});
  assert.notDeepEqual(report.month, lastMonth);
});

test('outbound report contains no customer, credential, or request data', async () => {
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  counter.record('search', 'app', 'success');
  const report = counter.outboundReport();
  const payload = JSON.stringify(report);
  assert.ok(!payload.includes('q=') && !payload.includes('key=') && !payload.includes('lat') && !payload.includes('lon'));
  for (const bucket of Object.values(report.buckets)) {
    for (const client of Object.values(bucket)) {
      assert.deepEqual(Object.keys(client).sort(), ['attempts', 'http_failures', 'network_failures', 'successes']);
      for (const value of Object.values(client)) assert.ok(Number.isInteger(value));
    }
  }
});

test('outbound report read failure surfaces as unknown, not fabricated totals', () => {
  const sqlite = new DatabaseSync(':memory:');
  const failing = {storage: {sql: {exec(sql, ...args) {
    const statement = sqlite.prepare(sql);
    if (/^\s*SELECT/i.test(sql)) throw new Error('storage read unavailable');
    if (/RETURNING/i.test(sql)) return {toArray: () => statement.all(...args)};
    statement.run(...args);
  }}}};
  assert.throws(() => new TripQuota(failing).outbound.outboundReport(), /storage read unavailable/);
});

test('outbound write failure is swallowed and never fails the caller', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const failingWrite = {storage: {sql: {exec(sql, ...args) {
    if (/CREATE TABLE/i.test(sql)) return sqlite.exec(sql);
    if (/tomtom_outbound/i.test(sql)) throw new Error('storage write unavailable');
    const statement = sqlite.prepare(sql);
    if (/^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)) return {toArray: () => statement.all(...args)};
    statement.run(...args);
  }}}};
  const quota = new TripQuota(failingWrite);
  const res = await sendOutbound(quota, {bucket: 'routing', client: 'app', outcome: 'success'});
  assert.equal(res.status, 204);
});

test('outbound write path rejects invalid buckets, clients, and outcomes', async () => {
  const {storage} = inMemory();
  const quota = new TripQuota({storage});
  const send = body => quota.fetch(new Request('https://quota.internal/outbound', {
    method: 'POST', body: JSON.stringify(body),
  }));
  assert.equal((await send({bucket: 'routing', client: 'app', outcome: 'success'})).status, 204);
  assert.equal((await send({bucket: 'bogus', client: 'app', outcome: 'success'})).status, 400);
  assert.equal((await send({bucket: 'routing', client: 'driver', outcome: 'success'})).status, 400);
  assert.equal((await send({bucket: 'routing', client: 'app', outcome: 'maybe'})).status, 400);
});

test('quota rejection makes no upstream call and no outbound count', async () => {
  let providerCalls = 0;
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 429})})};
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const res = await handleTomTom(request('/api/search?q=Castle%20Rock'), '/search', env, 'demo',
    async () => { providerCalls++; return Response.json({results: []}); },
    async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.equal(res.status, 429);
  assert.equal(providerCalls, 0);
  assert.deepEqual(outbound, []);
});

test('successful TomTom response counts one attempt and one success', async () => {
  let providerCalls = 0;
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const provider = async (url) => {
    providerCalls++;
    assert.equal(new URL(url).hostname, 'api.tomtom.com');
    return Response.json({results: [{position: {lat: 40.45, lon: -122.3}, address: {freeformAddress: 'Anderson, CA'}}]});
  };
  const res = await handleTomTom(request('/api/search?q=Anderson%2C%20CA'), '/search', env, 'demo',
    provider, async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.deepEqual(await res.json(), [{lat: 40.45, lon: -122.3, display_name: 'Anderson, CA'}]);
  assert.equal(providerCalls, 1);
  assert.deepEqual(outbound, [{bucket: 'search', client: 'demo', outcome: 'success'}]);
});

test('non-2xx TomTom response counts an http failure and still returns the mapped error', async () => {
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const provider = async () => new Response(null, {status: 500});
  const res = await handleTomTom(request('/api/route?coords=-122.3,40.4;-122.3,40.5'), '/route', env, 'app',
    provider, async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.equal(res.status, 502);
  assert.deepEqual(outbound, [{bucket: 'routing', client: 'app', outcome: 'http failure'}]);
});

test('TomTom throttle response counts an http failure, not a reservation', async () => {
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const env = {STUDIO_TRAFFIC: 'on', QUOTA, TOMTOM_API_KEY: 'test-key'};
  const provider = async () => new Response(null, {status: 429, headers: {'Retry-After': '3'}});
  const res = await handleTomTom(request('/api/traffic/12/656/1543'), '/traffic/12/656/1543', env, 'demo',
    provider, async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.equal(res.status, 429);
  assert.equal((await res.json()).retryAfterSeconds, 3);
  assert.deepEqual(outbound, [{bucket: 'traffic', client: 'demo', outcome: 'http failure'}]);
});

test('network failure counts an attempt and a network failure', async () => {
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const env = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const res = await handleTomTom(request('/api/search?q=Oakham'), '/search', env, 'app',
    async () => { throw new TypeError('Failed to fetch'); },
    async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.equal(res.status, 502);
  assert.deepEqual(outbound, [{bucket: 'search', client: 'app', outcome: 'network failure'}]);
});

test('app and demo clients are counted separately', async () => {
  const outbound = [];
  const QUOTA = {getByName: () => ({fetch: async () => new Response(null, {status: 204})})};
  const baseEnv = {QUOTA, TOMTOM_API_KEY: 'test-key'};
  const provider = async () => Response.json({results: []});
  await handleTomTom(request('/api/search?q=Oakham'), '/search', baseEnv, 'app',
    provider, async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  await handleTomTom(request('/api/search?q=Oakham'), '/search', baseEnv, 'demo',
    provider, async (bucket, client, outcome) => outbound.push({bucket, client, outcome}));
  assert.deepEqual(outbound.sort(), [
    {bucket: 'search', client: 'app', outcome: 'success'},
    {bucket: 'search', client: 'demo', outcome: 'success'},
  ]);
});

test('outbound telemetry follows the current UTC month with mocked time', async t => {
  t.mock.timers.enable({apis: ['Date'], now: new Date(Date.UTC(2026, 7, 15)).getTime()});
  const {sqlite, storage} = inMemory();
  const counter = new TomTomOutbound({storage});
  counter.record('incidents', 'demo', 'network failure');
  const row = sqlite.prepare('SELECT month FROM tomtom_outbound').get();
  assert.equal(row.month, '2026-08');
  assert.equal(counter.outboundReport().month, '2026-08');
  assert.equal(counter.outboundReport().measuredFrom, '2026-12');
});
