import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const networkSrc = fs.readFileSync(new URL('../../assets/network.js', import.meta.url), 'utf8');
const offlineNavSrc = fs.readFileSync(new URL('../../assets/offline-nav.js', import.meta.url), 'utf8');
const commandsSrc = fs.readFileSync(new URL('../../assets/atlas-commands.js', import.meta.url), 'utf8');

function createHarness({
  hasInternet = true,
  hasSearch = true,
  hasRouting = true,
  mode = 'auto',
  fetchBehavior = 'hang', // 'hang' | 'ok' | '502-empty' | 'network-error'
  lieFiMs = 40,
} = {}) {
  const storage = new Map([['route-weather-offline-nav-mode', mode]]);
  const listeners = new Map();
  const calls = { providerFetch: 0, offlineSearch: 0, offlineRoute: 0, fallbackEvents: [] };
  let online = hasInternet;

  const bridge = {
    serviceOrigin: () => 'https://route-weather.andy-596.workers.dev',
    hasInternet: () => online,
    wifi: () => online,
    offlineStatus: () => JSON.stringify({ hasTiles: hasRouting, hasRouting, hasSearch, packages: hasSearch ? ['norcal'] : [] }),
    offlineSearch: (q) => {
      calls.offlineSearch++;
      return JSON.stringify([{ lat: 37.9577, lon: -121.2908, label: `${q} (Offline)` }]);
    },
    offlineRoute: () => {
      calls.offlineRoute++;
      return JSON.stringify({ routes: [{ distance: 12000, duration: 900, geometry: { coordinates: [[-122.3, 40.45], [-121.29, 37.95]] }, legs: [] }] });
    },
    offlineNearestRoad: (lat, lon) => JSON.stringify({ lat, lon, label: 'Offline road', hint: false }),
    fetch(id, url) {
      calls.providerFetch++;
      if (fetchBehavior === 'hang') return; // simulates 1-bar 4G stalling forever
      if (fetchBehavior === '502-empty') {
        queueMicrotask(() => sandbox.window.routeWeatherReply(id, 502, 'text/plain', '', true));
        return;
      }
      if (fetchBehavior === 'ok') {
        const body = url.includes('/search')
          ? JSON.stringify([{ lat: 37.9577, lon: -121.2908, label: 'Online result' }])
          : JSON.stringify({ routes: [{ distance: 11000, duration: 850, geometry: { coordinates: [[-122.3, 40.45], [-121.29, 37.95]] }, legs: [] }] });
        const b64 = Buffer.from(body, 'utf8').toString('base64');
        queueMicrotask(() => sandbox.window.routeWeatherReply(id, 200, 'application/json', b64, true));
      }
    },
  };

  const sandbox = {
    URL,
    Response,
    Headers,
    AbortController,
    Uint8Array,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    Date,
    location: { href: 'https://appassets.androidplatform.net/index.html', origin: 'https://appassets.androidplatform.net' },
    navigator: { get onLine() { return online; } },
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.AndroidRoute = bridge;
  sandbox.fetch = async () => { throw new Error('unexpected browserFetch'); };
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  sandbox.__routeWeatherLieFiTimeoutMs = {
    '/api/search': lieFiMs,
    '/api/route': lieFiMs,
    '/api/nearest-road': lieFiMs,
  };
  sandbox.routeWeatherOfflineFallback = (pathname, reason) => {
    calls.fallbackEvents.push({ pathname, reason });
  };

  vm.createContext(sandbox);
  vm.runInContext(offlineNavSrc, sandbox, { filename: 'offline-nav.js' });
  vm.runInContext(networkSrc, sandbox, { filename: 'network.js' });
  vm.runInContext(commandsSrc, sandbox, { filename: 'atlas-commands.js' });

  return {
    sandbox,
    calls,
    setOnline(val) {
      online = val;
      if (val) for (const fn of listeners.get('online') || []) fn();
    },
    setFetchBehavior(b) { fetchBehavior = b; },
  };
}

test('Airplane Mode WITH offline package routes search & route straight to offline in 0ms', async () => {
  const { sandbox, calls } = createHarness({ hasInternet: false, hasSearch: true, hasRouting: true });
  const rSearch = await sandbox.fetch('/api/search?q=1624+Army+Court+Stockton+CA');
  assert.equal(rSearch.status, 200);
  const results = await rSearch.json();
  assert.match(results[0].label, /Offline/);

  const rRoute = await sandbox.fetch('/api/route?coords=-122.3,40.45;-121.29,37.95');
  assert.equal(rRoute.status, 200);
  const route = await rRoute.json();
  assert.equal(route.routes.length, 1);
  assert.equal(calls.providerFetch, 0);
  assert.equal(calls.offlineSearch, 1);
  assert.equal(calls.offlineRoute, 1);
});

test('Airplane Mode WITHOUT offline package returns clean JSON 503 (never unreadable empty 502)', async () => {
  const { sandbox, calls } = createHarness({ hasInternet: false, hasSearch: false, hasRouting: false, fetchBehavior: '502-empty' });
  const r = await sandbox.fetch('/api/search?q=1624+Army+Court+Stockton+CA');
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.offline, true);
  assert.match(body.error, /offline map package/i);
  assert.equal(calls.providerFetch, 0);
});

test('1-bar 4G lie-fi (hanging network) fails over rapidly to offline and uses 0ms cooldown for follow-up route', async () => {
  const { sandbox, calls, setOnline, setFetchBehavior } = createHarness({
    hasInternet: true,
    hasSearch: true,
    hasRouting: true,
    fetchBehavior: 'hang',
    lieFiMs: 35,
  });

  // First call hangs on 1-bar 4G -> times out at 35ms -> falls back to offline search
  const t0 = Date.now();
  const rSearch = await sandbox.fetch('/api/search?q=2575+Toyon+Street+Anderson+CA');
  const elapsed = Date.now() - t0;
  assert.equal(rSearch.status, 200);
  assert.match((await rSearch.json())[0].label, /Offline/);
  assert(elapsed < 1000, `Expected fast lie-fi failover, took ${elapsed}ms`);
  assert.equal(calls.providerFetch, 1);
  assert.equal(calls.fallbackEvents.length, 1);
  assert.equal(calls.fallbackEvents[0].reason, 'timeout');

  // Immediate follow-up /api/route hits offline in 0ms due to lie-fi cooldown (no second hang!)
  const rRoute = await sandbox.fetch('/api/route?coords=-122.3,40.45;-122.28,40.46');
  assert.equal(rRoute.status, 200);
  assert.equal(calls.providerFetch, 1); // still 1 — did NOT call hanging network again!
  assert.equal(calls.offlineRoute, 1);

  // When connectivity recovers, online event clears cooldown and online calls work again
  setFetchBehavior('ok');
  setOnline(true);
  const rOnline = await sandbox.fetch('/api/search?q=Redding+CA');
  assert.equal(rOnline.status, 200);
  assert.equal((await rOnline.json())[0].label, 'Online result');
  assert.equal(calls.providerFetch, 2);
});

test('1-bar 4G returning empty 502 falls back to offline when installed, or clean JSON error when not', async () => {
  const hWith = createHarness({ hasInternet: true, hasSearch: true, hasRouting: true, fetchBehavior: '502-empty' });
  const r1 = await hWith.sandbox.fetch('/api/search?q=Stockton');
  assert.equal(r1.status, 200);
  assert.match((await r1.json())[0].label, /Offline/);

  const hWithout = createHarness({ hasInternet: true, hasSearch: false, hasRouting: false, fetchBehavior: '502-empty' });
  const r2 = await hWithout.sandbox.fetch('/api/search?q=Stockton');
  assert.equal(r2.status, 502);
  const body = await r2.json();
  assert.match(body.error, /weak or dropped signal/i);
});

test('Router voice parses both GPS-origin navigate-to and explicit from-X-to-Y', () => {
  const { sandbox } = createHarness();
  const cmd1 = sandbox.atlasCommands.parseCommand('Router, navigate to 2575 Toyon Street, Anderson CA', { requireWakeWord: true });
  assert.equal(cmd1.action, 'destination');
  assert.equal(cmd1.value, '2575 Toyon Street, Anderson CA');
  assert.equal(cmd1.origin, undefined);

  const cmd2 = sandbox.atlasCommands.parseCommand('Router, navigate from Safeway in Anderson to 2575 Toyon Street, Anderson CA', { requireWakeWord: true });
  assert.equal(cmd2.action, 'destination');
  assert.equal(cmd2.origin, 'Safeway in Anderson');
  assert.equal(cmd2.value, '2575 Toyon Street, Anderson CA');
});
