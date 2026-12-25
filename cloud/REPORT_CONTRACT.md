# Quota / Outbound Report Contract (Job 65)

## Boundary (changed)

The monthly TripQuota / TomTom outbound report is read-only and is no longer served on the public worker.

- `cloud/index.mjs` lines 72-79: `GET /__internal__/quota-report` is retired on the public worker and always returns `404`. A request header/Host/path marker alone is NOT a trusted boundary — the path itself granted access, so the route is removed from the public surface. No secret is added and no public admin API is created.
- `cloud/report.mjs` (new, 19 lines): named service-binding WorkerEntrypoint serving `GET /report`. Invoked only by the Business Ops collector through a service binding (cryptographically verified service identity; no secret, no public admin API). SELECT only; no counter incremented.
- `cloud/quota.mjs` unchanged: `TripQuota.fetch` `GET /report` (lines 100-107) and `fullReport()` (lines 175-206) remain SELECT-only; `OUTBOUND_MEASURED_FROM = '2026-12'` (line 25).

## Report contract

`GET https://report.internal/report` — invoked via the service binding into `cloud/report.mjs`.

- Auth: service binding / cryptographic service identity. No secret, no public admin API.
- Method: `GET` only; anything else -> `404`. Unknown path -> `404`.
- Success: `200 application/json` report body.
- Read-only: `SELECT`s only; no reservation or outbound counter is incremented; re-reads are stable (no drift).

Response shape:

```
{
  month: string,              // current UTC month (YYYY-MM)
  measuredFrom: '2026-12',    // observation start; TomTom activity before this month is unknown
  coverage: {
    known: {currentMonth: true, measuredFrom: '2026-12'},
    unknown: {
      historical: true,            // pre-measuredFrom activity has no durable record
      completeProviderTotals: false, // exact provider totals not asserted
      note: string
    }
  },
  buckets: {
    [bucket]: {
      reservations: {total, demo},
      caps: {total, demo},
      remaining: {total, demo},
      outbound: {
        app: {attempts, successes, http_failures, network_failures},
        demo: {attempts, successes, http_failures, network_failures}
      }
    }
  }
}
```

## Invocation contract for Business Ops collector

The collector holds a named service binding to the report WorkerEntrypoint (`cloud/report.mjs`) and calls:

```
response = await reportServiceBinding.fetch('https://report.internal/report')
```

- `GET` only; service identity is verified by the binding (no secret minted).
- On success: `200` + JSON report. On missing/misconfigured binding: `404`.
- Read-only: the collector never increments a counter by reading.

## Example fixture JSON

See `cloud/test/fixtures/report.fixture.json`.

## Observation-start and data-gap / unknown semantics

- Observation began in `OUTBOUND_MEASURED_FROM = '2026-12'` (quota.mjs line 25). TomTom activity before that month has no durable record: historical counts are unknown and never estimated.
- Current-month reservations/outbounds are known because current-period storage was queried. A missing current-month row is reported as zero (proved absent), not estimated.
- `coverage.unknown.historical = true` and `coverage.unknown.completeProviderTotals = false`: no claim of complete historical provider traffic; exact provider totals are not asserted.
- Stored telemetry reads surface failures (throw) rather than fabricating totals. Outbound telemetry write failures are swallowed so the upstream call still completes, but a failed write can leave the outbound report under-counting; coverage is reported unknown where possible rather than inventing numbers.
