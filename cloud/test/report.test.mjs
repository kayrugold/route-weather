import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import worker from '../index.mjs';
import reportService from '../report.mjs';
import {TripQuota} from '../quota.mjs';

const month = () => new Date().toISOString().slice(0, 7);

// Public fetch to the retired internal path: must be denied regardless of
// headers/Host -- a path/header/Host marker alone is not a trusted boundary.
const sendPublic = (env, headers = {}) =>
  worker.fetch(new Request('https://route-weather.test/__internal__/quota-report', {headers}), env);

// Trusted service-binding RPC: the Business Ops collector invokes the named
// report service entrypoint directly (service identity, no secret).
const sendTrusted = (env) =>
  reportService.fetch(new Request('https://report.internal/report'), env);

// Trusted env: the report service holds the QUOTA durable object binding.
const trustedEnv = (quota) => ({QUOTA: {getByName: () => ({fetch: input => quota.fetch(new Request(input))})}});

// In-memory SQLite storage that records every executed statement so a report
// read can be proven to run SELECTs only and never mutate a counter.
const recording = () => {
  const sqlite = new DatabaseSync(':memory:');
  const executed = [];
  return {
    sqlite,
    storage: {
      sql: {
        exec(sql, ...args) {
          executed.push({sql, args});
          const statement = sqlite.prepare(sql);
          if (/^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)) return {toArray: () => statement.all(...args)};
          statement.run(...args);
        },
      },
    },
    statements: () => executed.map(call => call.sql.trim().split(/\s+/).slice(0, 2).join(' ')),
  };
};

const seedQuota = (sqlite, now) => {
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'routing', 10, 4);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'search', 3, 1);
};

test('trusted service-binding RPC returns the quota and outbound report', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage}); // constructor runs CREATE TABLE
  const now = month();
  seedQuota(sqlite, now);
  quota.outbound.record('search', 'app', 'success');
  quota.outbound.record('routing', 'demo', 'network failure');
  const env = trustedEnv(quota);
  const res = await sendTrusted(env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const report = await res.json();
  assert.equal(report.measuredFrom, '2026-12');
  assert.equal(report.month, now);
  assert.deepEqual(Object.keys(report).sort(), ['buckets', 'coverage', 'measuredFrom', 'month']);
  assert.deepEqual(Object.keys(report.coverage).sort(), ['known', 'unknown']);
  assert.deepEqual(Object.keys(report.coverage.known).sort(), ['currentMonth', 'measuredFrom']);
  assert.equal(report.coverage.known.currentMonth, true);
  assert.equal(report.coverage.known.measuredFrom, '2026-12');
  assert.deepEqual(Object.keys(report.coverage.unknown).sort(), ['completeProviderTotals', 'historical', 'note']);
  assert.equal(report.coverage.unknown.historical, true);
  assert.equal(report.coverage.unknown.completeProviderTotals, false);
  assert.ok(typeof report.coverage.unknown.note === 'string' && report.coverage.unknown.note.length > 0);
  for (const bucket of Object.values(report.buckets)) {
    assert.deepEqual(Object.keys(bucket).sort(), ['caps', 'outbound', 'remaining', 'reservations']);
    assert.deepEqual(Object.keys(bucket.reservations).sort(), ['demo', 'total']);
    assert.deepEqual(Object.keys(bucket.caps).sort(), ['demo', 'total']);
    assert.deepEqual(Object.keys(bucket.remaining).sort(), ['demo', 'total']);
    assert.deepEqual(Object.keys(bucket.outbound).sort(), ['app', 'demo']);
    for (const client of Object.values(bucket.outbound)) {
      assert.deepEqual(Object.keys(client).sort(), ['attempts', 'http_failures', 'network_failures', 'successes']);
    }
  }
  // Reservations, caps, and attempts/outcomes are reported separately.
  assert.deepEqual(report.buckets.routing.reservations, {total: 10, demo: 4});
  assert.deepEqual(report.buckets.search.outbound.app, {attempts: 1, successes: 1, http_failures: 0, network_failures: 0});
  assert.deepEqual(report.buckets.routing.outbound.demo, {attempts: 1, successes: 0, http_failures: 0, network_failures: 1});
  // Exact provider totals are not asserted: unknown coverage is explicit.
  assert.ok(report.coverage.unknown.historical);
});

test('public fetch to the retired internal path is denied (public denial)', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage});
  const now = month();
  seedQuota(sqlite, now);
  quota.outbound.record('search', 'app', 'success');
  // Even when the public worker holds the QUOTA binding, the internal path is
  // retired: no header/Host/path spoof unlocks the report on this worker.
  const res = await sendPublic(trustedEnv(quota));
  assert.equal(res.status, 404);
  // Without any binding at all the public worker has nothing to serve either.
  assert.equal((await sendPublic({})).status, 404);
});

test('spoofed internal marker headers and Host do not unlock the report', async () => {
  assert.equal(
    (await sendPublic({}, {
      'x-internal-service': 'true',
      'x-forwarded-host': 'quota.internal',
      Host: 'quota.internal',
    })).status,
    404,
  );
});

test('no public admin report endpoint is exposed', async () => {
  assert.equal((await worker.fetch(new Request('https://route-weather.test/app-api/report'), {})).status, 404);
  assert.equal((await worker.fetch(new Request('https://route-weather.test/api/report'), {})).status, 404);
});

test('reading the report via the trusted service is read-only: SELECTs only and no counter is incremented', async () => {
  const {sqlite, storage, statements} = recording();
  const quota = new TripQuota({storage}); // constructor runs CREATE TABLE
  const now = month();
  seedQuota(sqlite, now);
  quota.outbound.record('search', 'app', 'success');
  const beforeUsage = sqlite.prepare('SELECT total, demo FROM usage').all();
  const beforeOutbound = sqlite.prepare('SELECT attempts, successes FROM tomtom_outbound').all();
  const statementsBeforeReport = statements().length;
  const report = await sendTrusted(trustedEnv(quota));
  assert.equal(report.status, 200);
  // Every statement executed by the report read is a SELECT.
  const reportStatements = statements().slice(statementsBeforeReport).map(sql => sql.split(/\s+/)[0]);
  assert.ok(reportStatements.length > 0);
  assert.ok(reportStatements.every(sql => sql === 'SELECT'), reportStatements);
  // No reservation or outbound counter was incremented by the read.
  assert.deepEqual(sqlite.prepare('SELECT total, demo FROM usage').all(), beforeUsage);
  assert.deepEqual(sqlite.prepare('SELECT attempts, successes FROM tomtom_outbound').all(), beforeOutbound);
  const body = await report.json();
  assert.deepEqual(body.buckets.routing.reservations, {total: 10, demo: 4});
  assert.deepEqual(body.buckets.search.outbound.app, {attempts: 1, successes: 1, http_failures: 0, network_failures: 0});
  // Re-reading still reports the same counts (no drift).
  const again = await sendTrusted(trustedEnv(quota));
  const againBody = await again.json();
  assert.deepEqual(againBody.buckets.search.outbound.app, {attempts: 1, successes: 1, http_failures: 0, network_failures: 0});
});
