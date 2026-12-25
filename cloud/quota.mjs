// These are conservative preview limits. Verify the studio account before raising them.
const limits = {
  search: {total: 10000, demo: 1000},
  places: {total: 2400, demo: 200},
  routing: {total: 5000, demo: 500},
  reverse: {total: 2000, demo: 200},
  traffic: {total: 10000, demo: 1000},
  incidents: {total: 10000, demo: 1500},
};

// Durable aggregate counters for TomTom outbound attempts and response
// outcomes, stored in a table separate from the pre-upstream quota
// reservations above. A row is written only when the Worker actually invokes
// the upstream fetch: quota rejections, cap exhaustion and client throttling
// never reach TomTom and are never counted here. Network failures and
// non-2xx HTTP responses count as failures, so attempts match real upstream
// invocations rather than successful deliveries.
//
// Counters are aggregates for the current UTC month, split by bucket and
// app/demo client. No addresses, IP addresses, credentials, or query strings
// are stored.
//
// Observation began in OUTBOUND_MEASURED_FROM. TomTom activity before that
// month has no durable record: historical counts are unknown, never estimated.
const OUTBOUND_MEASURED_FROM = '2026-12';
const outcomeColumns = {success: 'successes', 'http failure': 'http_failures', 'network failure': 'network_failures'};
const outboundClients = ['app', 'demo'];

export class TomTomOutbound {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tomtom_outbound (
      month TEXT NOT NULL,
      bucket TEXT NOT NULL,
      client TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      successes INTEGER NOT NULL DEFAULT 0,
      http_failures INTEGER NOT NULL DEFAULT 0,
      network_failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (month, bucket, client)
    )`);
  }

  record(bucket, client, outcome) {
    const column = outcomeColumns[outcome];
    if (!column || !Object.hasOwn(limits, bucket) || !outboundClients.includes(client)) {
      throw new Error('Invalid outbound telemetry');
    }
    const month = new Date().toISOString().slice(0, 7);
    const [attempts, successes, httpFailures, networkFailures] = outcome === 'success'
      ? [1, 1, 0, 0]
      : outcome === 'http failure'
      ? [1, 0, 1, 0]
      : [1, 0, 0, 1];
    // One atomic statement per attempt. Durable Objects serialize access to
    // this instance, so concurrent upstream calls cannot lose updates.
    this.sql.exec(`
      INSERT INTO tomtom_outbound (month, bucket, client, attempts, successes, http_failures, network_failures)
      SELECT ?, ?, ?, ?, ?, ?, ?
      ON CONFLICT (month, bucket, client) DO UPDATE SET
        attempts = attempts + 1,
        ${column} = ${column} + 1
    `, month, bucket, client, attempts, successes, httpFailures, networkFailures);
    this.sql.exec('DELETE FROM tomtom_outbound WHERE month < ?', month);
  }

  // Read-only snapshot of current-month outbound aggregates. SELECT only;
  // storage failures surface (throw) rather than fabricating totals.
  outboundReport() {
    const month = new Date().toISOString().slice(0, 7);
    const buckets = {};
    for (const bucket of Object.keys(limits)) {
      buckets[bucket] = {};
      for (const client of outboundClients) {
        const row = this.sql.exec(
          'SELECT attempts, successes, http_failures, network_failures FROM tomtom_outbound WHERE month = ? AND bucket = ? AND client = ?',
          month,
          bucket,
          client,
        ).toArray()[0];
        buckets[bucket][client] = row
          ? {attempts: row.attempts, successes: row.successes, http_failures: row.http_failures, network_failures: row.network_failures}
          : {attempts: 0, successes: 0, http_failures: 0, network_failures: 0};
      }
    }
    return {measuredFrom: OUTBOUND_MEASURED_FROM, month, buckets};
  }
}

export class TripQuota {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS usage (
      month TEXT NOT NULL, bucket TEXT NOT NULL, total INTEGER NOT NULL, demo INTEGER NOT NULL,
      PRIMARY KEY (month, bucket)
    )`);
    this.outbound = new TomTomOutbound(state);
  }

  async fetch(request) {
    const url = new URL(request.url);
    // Read-only trusted internal service-to-service report path. Served only
    // on the internal Durable Object URL (https://quota.internal/report);
    // never on a public HTTP endpoint. SELECT only: no counter is incremented.
    if (request.method === 'GET' && url.pathname === '/report') {
      return Response.json(this.fullReport());
    }
    // Outbound telemetry write path: separate from quota reservations, and
    // written only for real upstream TomTom fetch attempts.
    if (request.method === 'POST' && url.pathname === '/outbound') {
      let body;
      try { body = await request.json(); } catch { return new Response(null, {status: 400}); }
      if (!Object.hasOwn(limits, body.bucket) || !outboundClients.includes(body.client)
          || !Object.hasOwn(outcomeColumns, body.outcome)) {
        return new Response(null, {status: 400});
      }
      try { this.outbound.record(body.bucket, body.client, body.outcome); } catch {}
      return new Response(null, {status: 204});
    }
    if (request.method !== 'POST') return new Response(null, {status: 405});
    const {bucket, client} = await request.json();
    if (!Object.hasOwn(limits, bucket) || !['app', 'demo'].includes(client)) {
      return new Response(null, {status: 400});
    }
    const month = new Date().toISOString().slice(0, 7);
    const demo = Number(client === 'demo');
    const cap = limits[bucket];
    // A single synchronous SQL statement reserves each upstream call atomically.
    const reserved = this.sql.exec(`
      INSERT INTO usage (month, bucket, total, demo)
      SELECT ?, ?, 1, ? WHERE ? <= ?
      ON CONFLICT (month, bucket) DO UPDATE SET total = total + 1, demo = demo + excluded.demo
      WHERE total < ? AND demo + excluded.demo <= ?
      RETURNING total
    `, month, bucket, demo, demo, cap.demo, cap.total, cap.demo).toArray();
    this.sql.exec('DELETE FROM usage WHERE month < ?', month);
    return new Response(null, {status: reserved.length ? 204 : 429});
  }

  // Read-only snapshot of the current UTC month's shared TripQuota counters.
  // SELECT only: never inserts, updates, or deletes usage rows, and never
  // touches TomTom. No HTTP endpoint is exposed here -- a follow-up task adds
  // the authenticated admin/service-to-service path (no credentials minted).
  monthlyReport() {
    const month = new Date().toISOString().slice(0, 7);
    const buckets = {};
    for (const [bucket, cap] of Object.entries(limits)) {
      const row = this.sql.exec(
        'SELECT total, demo FROM usage WHERE month = ? AND bucket = ?',
        month,
        bucket,
      ).toArray()[0];
      // A missing row is reported as zero reservations only because
      // current-period storage was queried and proved no row exists. A
      // storage failure surfaces as unknown (thrown) rather than fabricated.
      const reservations = row ? {total: row.total, demo: row.demo} : {total: 0, demo: 0};
      buckets[bucket] = {
        reservations,
        caps: {total: cap.total, demo: cap.demo},
        remaining: {
          total: Math.max(0, cap.total - reservations.total),
          demo: Math.max(0, cap.demo - reservations.demo),
        },
      };
    }
    return {month, buckets};
  }

  // Read-only snapshot combining the current-month TripQuota reservations with
  // the TomTom outbound attempt/outcome aggregates. SELECT only: never inserts,
  // updates, or deletes any row, never touches TomTom, and never increments a
  // counter. Historical TomTom activity before OUTBOUND_MEASURED_FROM has no
  // durable record and is never estimated; exact provider totals are not
  // asserted, so coverage is reported as known/unknown rather than as totals.
  fullReport() {
    const month = new Date().toISOString().slice(0, 7);
    const quotaReport = this.monthlyReport();
    const outboundReport = this.outbound.outboundReport();
    const buckets = {};
    for (const bucket of Object.keys(limits)) {
      const q = quotaReport.buckets[bucket] || {};
      const o = (outboundReport.buckets[bucket] || {});
      buckets[bucket] = {
        reservations: q.reservations || {total: 0, demo: 0},
        caps: q.caps || {total: limits[bucket].total, demo: limits[bucket].demo},
        remaining: q.remaining || {total: limits[bucket].total, demo: limits[bucket].demo},
        outbound: {
          app: o.app || {attempts: 0, successes: 0, http_failures: 0, network_failures: 0},
          demo: o.demo || {attempts: 0, successes: 0, http_failures: 0, network_failures: 0},
        },
      };
    }
    return {
      month,
      measuredFrom: OUTBOUND_MEASURED_FROM,
      coverage: {
        known: {currentMonth: true, measuredFrom: OUTBOUND_MEASURED_FROM},
        unknown: {
          historical: true,
          completeProviderTotals: false,
          note: 'TomTom activity before the measuredFrom month has no durable record; historical counts are unknown and are never estimated. Exact provider totals are not asserted.',
        },
      },
      buckets,
    };
  }
}
