import {TripQuota} from './quota.mjs';

// Named internal report service entrypoint. Invoked only by the Business Ops
// collector through a service binding (cryptographically verified service
// identity -- no secret, no public admin API). Never exposed on a public
// endpoint. SELECT only: no counter is incremented.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Read-only trusted internal service-to-service report path. Served only
    // on the internal report service URL (https://report.internal/report);
    // never on a public HTTP endpoint. SELECT only: no counter is incremented.
    if (request.method === 'GET' && url.pathname === '/report') {
      if (!env.QUOTA) return new Response(null, {status: 404});
      return env.QUOTA.getByName('tomtom').fetch('https://quota.internal/report');
    }
    return new Response(null, {status: 404});
  },
};
