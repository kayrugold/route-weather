import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {TripQuota} from '../quota.mjs';

const month = () => new Date().toISOString().slice(0, 7);

// In-memory SQLite storage that records every statement executed, so the
// read-only report can be proven to never mutate usage rows.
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

const send = (quota, {client, bucket}) => quota.fetch(new Request('https://quota.internal/', {
  method: 'POST', body: JSON.stringify({client, bucket}),
}));

test('monthly report is read-only: only SELECTs run and no row changes', async () => {
  const {sqlite, storage, statements} = recording();
  const quota = new TripQuota({storage}); // constructor runs CREATE TABLE
  const now = month();
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'routing', 400, 200);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'places', 90, 30);
  const before = sqlite.prepare('SELECT total, demo FROM usage').all();
  const report = quota.monthlyReport();
  const after = sqlite.prepare('SELECT total, demo FROM usage').all();
  const readStatements = statements().map(sql => sql.split(/\s+/)[0]).filter(sql => sql !== 'CREATE');
  assert.ok(readStatements.every(sql => sql === 'SELECT'), readStatements);
  assert.equal(readStatements.length, 6); // one SELECT per configured bucket
  assert.deepEqual(before, after);
  assert.equal(report.month, now);
});

test('monthly report covers every configured bucket with exact caps', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage});
  const report = quota.monthlyReport();
  assert.equal(report.month, month());
  assert.deepEqual(Object.keys(report.buckets).sort(),
    ['incidents', 'places', 'reverse', 'routing', 'search', 'traffic']);
  const expected = {
    search: {total: 10000, demo: 1000},
    places: {total: 2400, demo: 200},
    routing: {total: 5000, demo: 500},
    reverse: {total: 2000, demo: 200},
    traffic: {total: 10000, demo: 1000},
    incidents: {total: 10000, demo: 1500},
  };
  for (const [bucket, cap] of Object.entries(expected)) {
    assert.deepEqual(report.buckets[bucket].caps, cap, bucket);
    assert.deepEqual(report.buckets[bucket].reservations, {total: 0, demo: 0}, bucket);
    assert.deepEqual(report.buckets[bucket].remaining, cap, bucket);
  }
});

test('missing current-month row proves zero reservations; other months ignored', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage});
  const now = month();
  const lastMonth = String(new Date(Date.now() - 86400000 * 35).toISOString().slice(0, 7));
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(lastMonth, 'search', 9999, 999);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'search', 1234, 100);
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'routing', 5, 0);
  const report = quota.monthlyReport();
  assert.deepEqual(report.buckets.search.reservations, {total: 1234, demo: 100});
  assert.deepEqual(report.buckets.search.remaining, {total: 8766, demo: 900});
  assert.deepEqual(report.buckets.routing.reservations, {total: 5, demo: 0});
  assert.deepEqual(report.buckets.places.reservations, {total: 0, demo: 0});
  assert.deepEqual(report.buckets.places.remaining, {total: 2400, demo: 200});
});

test('app and demo reservations are tracked distinctly for the same bucket', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage});
  const now = month();
  await send(quota, {client: 'demo', bucket: 'reverse'});
  await send(quota, {client: 'app', bucket: 'reverse'});
  await send(quota, {client: 'app', bucket: 'reverse'});
  const report = quota.monthlyReport();
  assert.deepEqual(report.buckets.reverse.reservations, {total: 3, demo: 1});
  assert.deepEqual(report.buckets.reverse.remaining, {total: 1997, demo: 199});
});

test('storage failure surfaces as unknown rather than fabricated zeros', () => {
  const failing = {storage: {sql: {exec() { throw new Error('storage unavailable'); }}}};
  assert.throws(() => {
    const quota = new TripQuota(failing);
    quota.monthlyReport();
  }, /storage unavailable/);
});

test('report contains no customer or request data', async () => {
  const {sqlite, storage} = recording();
  const quota = new TripQuota({storage});
  const now = month();
  sqlite.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(now, 'search', 42, 7);
  const report = quota.monthlyReport();
  const payload = JSON.stringify(report);
  assert.deepEqual(Object.keys(report), ['month', 'buckets']);
  assert.equal(report.month, now);
  for (const bucket of Object.values(report.buckets)) {
    assert.deepEqual(Object.keys(bucket).sort(), ['caps', 'remaining', 'reservations']);
    for (const side of [bucket.reservations, bucket.caps, bucket.remaining]) {
      assert.deepEqual(Object.keys(side).sort(), ['demo', 'total']);
      assert.ok(Number.isInteger(side.total) && Number.isInteger(side.demo));
    }
  }
  assert.ok(!payload.includes('SELECT') && !payload.includes('q='));
});
