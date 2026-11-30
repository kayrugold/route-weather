(() => {
  const MANIFEST_URL_KEY = 'route-weather-offline-manifest-url';
  const DEFAULT_MANIFEST_URL = 'https://pub-4389a2be46a544d1a2a9390b67835338.r2.dev/offline-maps/manifest.json';
  const UNITS_KEY = 'route-atlas-navigation-units';

  let catalog = null;
  let catalogRequest = 0;
  let view = "library";
  let routeFilter = false;
  let installedForUnits;
  let catalogForUnits = [];
  const expanded = new Map();
  const activeProgress = new Map();
  let units = 'auto';
  try { units = localStorage.getItem(UNITS_KEY) || 'auto'; } catch {}
  function geographicPackages() {
    installedForUnits ??= window.routeWeatherOffline?.getStatus()?.packages ?? [];
    return [...installedForUnits, ...catalogForUnits];
  }
  window.routeWeatherLocalMapNames = coordinates => Boolean(window.routeWeatherMapCatalog.coverageAt(
    geographicPackages().filter(pkg => pkg.preferLocalNames), coordinates));
  window.routeWeatherNavigationUnits = coordinates => {
    if (units === 'metric' || units === 'imperial') return units;
    return window.routeWeatherMapCatalog.mapUnits(geographicPackages(), coordinates, navigator.language);
  };

  function el(id) {
    return document.getElementById(id);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    if (bytes >= 1024 ** 3) return (bytes / (1024 ** 3)).toFixed(2) + ' GB';
    return (bytes / (1024 ** 2)).toFixed(1) + ' MB';
  }

  function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function getManifestUrl() {
    try {
      const saved = localStorage.getItem(MANIFEST_URL_KEY);
      if (saved && !saved.includes('maps.routeweather.pages.dev')) return saved;
      return DEFAULT_MANIFEST_URL;
    } catch {
      return DEFAULT_MANIFEST_URL;
    }
  }

  function renderDialog() {
    const offline = window.routeWeatherOffline;
    const summaryEl = el('offlineSummary');
    const modeSel = el('offlineModeSelect');
    const profileSel = el('offlineProfileSelect');
    const truckWarn = el('offlineTruckWarning');
    const installedEl = el('offlineInstalledList');
    const catalogEl = el('offlineCatalogList');
    if (!offline || !summaryEl) return;

    const st = offline.getStatus();
    installedForUnits = st.packages ?? [];
    const mode = offline.getMode();
    const profile = offline.getProfile();

    if (modeSel) modeSel.value = mode;
    if (profileSel) profileSel.value = profile;
    if (truckWarn) truckWarn.hidden = profile !== 'truck';

    if (!st.available) {
      summaryEl.innerHTML = 'Offline engine runs inside the <strong>Route Weather Android app</strong>. Browser mode uses online services.';
    } else {
      const readyParts = [
        st.hasTiles ? 'Maps ready' : 'No maps',
        st.hasRouting ? 'Routing ready' : 'No routing',
        st.hasSearch ? 'Search ready' : 'No search',
      ];
      summaryEl.innerHTML =
        `<strong>${readyParts.join(' · ')}</strong><br>` +
        `Installed: <strong>${formatBytes(st.installedBytes)}</strong> · ` +
        `Free storage: <strong>${formatBytes(st.availableBytes)}</strong>` +
        (st.tileCount || st.routingCount || st.searchCount
          ? ` (${st.tileCount} map, ${st.routingCount} route, ${st.searchCount} search files)`
          : '');
    }

    const library = window.routeWeatherMapCatalog;
    const installed = new Map((st.packages || []).map(pkg => [pkg.id, pkg]));
    const packages = library.availablePackages(catalog);
    const byId = new Map(packages.map(pkg => [pkg.id, pkg]));
    const query = el('offlineLibrarySearch').value;
    const coordinates = window.routeWeatherOfflineRouteCoordinates?.() ?? [];
    const routeButton = el('offlineRouteFilter');
    routeButton.hidden = coordinates.length < 2;
    if (routeButton.hidden) routeFilter = false;
    routeButton.setAttribute('aria-pressed', String(routeFilter));

    installedEl.hidden = view !== 'installed';
    installedEl.innerHTML = installed.size ? [...installed.values()].map(pkg =>
      renderPackage(byId.get(pkg.id) ?? pkg, pkg, st.available, true)).join('') :
      `<p class="help">${st.hasTiles || st.hasRouting || st.hasSearch
        ? 'Sideloaded map files are ready to use.' : 'No downloaded packages yet.'}</p>`;

    el('offlineLibraryPanel').hidden = view !== 'library';
    const candidates = routeFilter ? library.alongRoute(packages, installed, coordinates) : packages;
    const groups = library.group(candidates, query, Boolean(catalog) && !routeFilter);
    catalogEl.innerHTML = groups.length ? groups.map(group =>
      renderGroup(group, [], Boolean(query.trim() || routeFilter), installed, st.available)).join('') :
      `<p class="help">${routeFilter ? 'No missing catalog packages overlap the planned route.' :
        catalog ? 'No downloadable maps match your search.' : 'Downloadable maps appear when the catalog loads.'}</p>`;

    for (const button of document.querySelectorAll('[data-offline-view]')) {
      button.setAttribute('aria-pressed', String(button.dataset.offlineView === view));
    }
  }

  function renderGroup(group, parents, autoOpen, installed, available) {
    const key = JSON.stringify([...parents, group.name]);
    const empty = !group.children.size && !group.packages.length;
    const open = autoOpen || (expanded.get(key) ?? (parents.length === 0 && !empty));
    return `<details class="offline-library-group" data-offline-group="${escHtml(key)}"${open ? ' open' : ''}>
      <summary>${group.flag ? `<span aria-hidden="true">${group.flag}</span> ` : ''}<bdi>${escHtml(group.name)}</bdi></summary>
      ${[...group.children.values()].sort((a, b) => a.name.localeCompare(b.name)).map(child =>
        renderGroup(child, [...parents, group.name], autoOpen, installed, available)).join('')}
      ${group.packages.map(pkg => renderPackage(pkg, installed.get(pkg.id), available)).join('')}
      ${empty ? '<p class="help">No downloadable maps yet.</p>' : ''}
    </details>`;
  }

  function renderPackage(pkg, installed, available, manage = false) {
    const progress = activeProgress.get(pkg.id);
    const running = ['queued', 'downloading', 'verifying'].includes(progress?.state);
    const canPause = progress?.state === 'downloading';
    const pct = progress?.totalBytes > 0 ? Math.min(100, Math.round(progress.downloadedBytes / progress.totalBytes * 100)) : 0;
    const size = manage ? installed.installedBytes : window.routeWeatherMapCatalog.packageBytes(pkg);
    const update = installed && pkg.version && pkg.version !== installed.version;
    const id = escHtml(pkg.id);
    const downloadLabel = progress?.state === 'paused' ? 'Resume' : update ? 'Update' : 'Download';
    return `<div class="offline-pkg-row">
      <div class="offline-package-info">
        <strong><bdi>${escHtml(pkg.name || pkg.id)}</bdi></strong>
        <small title="${Number(size || 0).toLocaleString()} bytes">${formatBytes(size)}
          ${installed ? update ? ' · Update available' : ' · Installed' : ''}
          ${pkg.version ? ' · ' + escHtml(pkg.version) : ''}</small>
        ${progress ? `<div class="offline-prog-msg">${escHtml(progress.message || progress.state)}${running ? ` (${pct}%)` : ''}</div>` : ''}
        ${running ? `<progress max="100" value="${pct}" aria-label="Download progress"></progress>` : ''}
      </div><div class="offline-package-actions">
        ${available && canPause ? `<button type="button" data-offline-pause="${id}">Pause</button>` : ''}
        ${available && !running && (!installed || update) ? `<button type="button" class="primary" data-offline-download="${id}">${downloadLabel}</button>` : ''}
        ${manage && available ? `<button type="button" data-offline-delete="${id}" ${running ? 'disabled' : ''}>Delete</button>` : ''}
      </div></div>`;
  }

  async function refreshCatalog() {
    const statusEl = el('offlineCatalogStatus');
    const urlInput = el('offlineManifestUrl');
    const url = (urlInput?.value || getManifestUrl()).trim();
    if (!/^https:\/\//i.test(url)) {
      if (statusEl) statusEl.textContent = 'Manifest URL must start with https://';
      return;
    }
    const request = ++catalogRequest;
    if (statusEl) statusEl.textContent = 'Checking offline map catalog…';
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw Error('Catalog server returned HTTP ' + res.status);
      const next = await res.json();
      if (!Array.isArray(next?.packages)) throw Error('Invalid map catalog');
      if (request !== catalogRequest) return;
      catalog = next;
      catalogForUnits = window.routeWeatherMapCatalog.availablePackages(next);
      try { localStorage.setItem(MANIFEST_URL_KEY, url); } catch {}
      if (statusEl) statusEl.textContent = '';
    } catch (err) {
      if (request !== catalogRequest) return;
      if (statusEl) statusEl.textContent = 'Catalog unavailable (' + (err.message || 'offline') + '). Sideloaded maps still work offline.';
    }
    renderDialog();
  }

  function bindUi() {
    const openBtn = el('openOfflineMaps');
    const dialog = el('offlineMapsDialog');
    if (!openBtn || !dialog) return;

    const urlInput = el('offlineManifestUrl');
    if (urlInput) urlInput.value = getManifestUrl();

    openBtn.onclick = () => {
      if (typeof window.closeSurfaces === 'function') window.closeSurfaces();
      window.AndroidRoute?.offlineReload?.();
      renderDialog();
      dialog.showModal();
      if (!catalog) refreshCatalog();
    };

    el('offlineModeSelect')?.addEventListener('change', event => {
      window.routeWeatherOffline?.setMode(event.target.value);
      if (typeof window.refreshDownloadedMap === 'function') window.refreshDownloadedMap();
      renderDialog();
    });

    el('offlineProfileSelect')?.addEventListener('change', event => {
      window.routeWeatherOffline?.setProfile(event.target.value);
      renderDialog();
    });

    el('offlineReloadBtn')?.addEventListener('click', () => {
      window.AndroidRoute?.offlineReload?.();
      if (typeof window.refreshDownloadedMap === 'function') window.refreshDownloadedMap();
      renderDialog();
    });

    el('offlineCheckCatalogBtn')?.addEventListener('click', refreshCatalog);
    const unitSelect = el('offlineUnitsSelect');
    unitSelect.value = units;
    unitSelect.addEventListener('change', () => {
      units = unitSelect.value;
      try { localStorage.setItem(UNITS_KEY, units); } catch {}
      window.routeWeatherRefreshNavigationUnits?.();
    });

    el('offlineLibrarySearch').addEventListener('input', renderDialog);
    el('offlineRouteFilter').addEventListener('click', () => {
      routeFilter = !routeFilter;
      renderDialog();
    });
    dialog.addEventListener('toggle', event => {
      const group = event.target;
      if (group.isConnected && group.dataset?.offlineGroup && !routeFilter && !el('offlineLibrarySearch').value.trim()) {
        expanded.set(group.dataset.offlineGroup, group.open);
      }
    }, true);
    dialog.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      const data = button.dataset;
      const offline = window.routeWeatherOffline;
      if (data.offlineView) {
        view = data.offlineView;
        renderDialog();
      } else if (data.offlineDelete) {
        const pkg = offline.getStatus().packages?.find(item => item.id === data.offlineDelete);
        if (pkg && window.confirm('Delete ' + (pkg.name || pkg.id) + ' from this device?')) {
          if (offline.deletePackage(pkg.id)) activeProgress.delete(pkg.id);
          else activeProgress.set(pkg.id, {state: 'error', message: 'Could not delete this map.'});
          renderDialog();
        }
      } else if (data.offlinePause) {
        offline.pauseDownload(data.offlinePause);
      } else if (data.offlineDownload) {
        const pkg = window.routeWeatherMapCatalog.availablePackages(catalog).find(item => item.id === data.offlineDownload);
        if (!pkg) return;
        try {
          activeProgress.set(pkg.id, {state: 'queued', message: 'Queued for download.'});
          offline.downloadPackage(pkg);
          renderDialog();
        } catch (error) {
          activeProgress.set(pkg.id, {state: 'error', message: error.message});
          renderDialog();
        }
      }
    });
    bindOfflinePoiLayers();

    window.routeWeatherOffline?.onEvent(ev => {
      if (ev.type === 'installed-changed') installedForUnits = ev.status?.packages ?? [];
      if (ev.type === 'progress' && ev.packageId) {
        activeProgress.set(ev.packageId, ev);
      }
      if (dialog.open) renderDialog();
    });
  }

  // Toggleable offline POI map layers inside the Layers dropdown
  const POI_LAYERS = [
    { id: 'layerRestAreas', kind: 'rest-areas', label: 'Rest areas', badge: 'R', color: '#2ea043' },
    { id: 'layerHospitals', kind: 'hospitals',  label: 'Hospitals',  badge: 'H', color: '#e5484d' },
    { id: 'layerPolice',    kind: 'police',     label: 'Police / Patrol', badge: 'P', color: '#2f81f7' },
    { id: 'layerRepair',    kind: 'repair',     label: 'Auto & truck repair', badge: '🔧', color: '#d29922' },
  ];

  function bindOfflinePoiLayers() {
    // Expandable "Places & services" category inside Layers menu
    const catBtn = el('togglePlacesCategory');
    const subMenu = el('offlinePoiSubmenu');
    if (catBtn && subMenu) {
      catBtn.addEventListener('click', () => {
        const open = subMenu.hidden;
        subMenu.hidden = !open;
        catBtn.setAttribute('aria-expanded', String(open));
        catBtn.textContent = open ? 'Places & services ▴' : 'Places & services ▾';
      });
    }

    const active = new Map(); // kind -> { def, group, markers: Map<id, L.Marker> }
    const webCache = new Map(); // kind -> { key, ts, items }
    let webFetchTimer = null;

    const OVERPASS_QUERIES = {
      'rest-areas': (s, w, n, e) => `nwr["highway"~"rest_area|services"](${s},${w},${n},${e});`,
      'hospitals':  (s, w, n, e) => `nwr["amenity"~"hospital|clinic"](${s},${w},${n},${e});`,
      'police':     (s, w, n, e) => `nwr["amenity"="police"](${s},${w},${n},${e});`,
      'repair':     (s, w, n, e) => `nwr["shop"~"car_repair|tyres|truck_repair"](${s},${w},${n},${e});`,
    };

    function buildDemoSamples(kind, def, center) {
      const lat = Number.isFinite(center?.lat) ? center.lat : 40.45;
      const lon = Number.isFinite(center?.lng) ? center.lng : -122.30;
      const offsets = [
        [0.018, -0.022, 'North Corridor'],
        [-0.021, 0.019, 'South Exit'],
        [0.011, 0.028, 'East Junction'],
      ];
      return offsets.map(([dLat, dLon, tag], i) => ({
        id: `demo-${kind}-${i}`,
        name: `${def.label} (${tag} · Demo)`,
        address: 'Sample preview — full nationwide offline POI database in Android app',
        lat: lat + dLat,
        lon: lon + dLon,
      }));
    }

    function renderItemsForEntry(entry, items) {
      const { def, group, markers } = entry;
      const seen = new Set();
      for (const item of items) {
        if (!Number.isFinite(item.lat) || !Number.isFinite(item.lon)) continue;
        const key = String(item.id || `${item.lat.toFixed(5)},${item.lon.toFixed(5)}`);
        seen.add(key);
        if (markers.has(key)) continue;
        const icon = L.divIcon({
          className: 'offline-poi-pin',
          html: `<div style="width:24px;height:24px;border-radius:50%;background:${def.color};color:#fff;border:2px solid #fff;font:700 12px/20px system-ui,sans-serif;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.45)">${def.badge}</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        });
        const marker = L.marker([item.lat, item.lon], { icon });
        const title = escHtml(item.name || def.label);
        const sub = escHtml(item.address || def.label);
        marker.bindPopup(
          `<strong>${title}</strong><br><small>${sub}</small><br>` +
          `<button type="button" class="primary" style="margin-top:6px;padding:4px 10px" ` +
          `onclick="event.stopPropagation();window.routeWeatherRouteToPoi(${item.lat},${item.lon},${JSON.stringify(item.name || def.label).replace(/"/g, '&quot;')})">Route here</button>`,
          { className: 'state-road-popup', closeOnClick: false, autoClose: false, closeOnEscapeKey: false, autoPan: false }
        );
        marker.on('popupopen', e => {
          const elPopup = e.popup?.getElement?.();
          if (elPopup) L.DomEvent.off(elPopup, 'mousedown touchstart', L.DomEvent.stopPropagation);
        });
        marker.addTo(group);
        markers.set(key, marker);
      }
      // Remove only off-screen markers that do NOT have an open popup
      for (const [key, marker] of markers.entries()) {
        if (!seen.has(key) && !marker.isPopupOpen()) {
          group.removeLayer(marker);
          markers.delete(key);
        }
      }
    }

    async function fetchWebPois(entry, m) {
      const { def } = entry;
      const center = m.getCenter();
      const b = m.getBounds();
      // Clamp query box to ~0.7 deg max so Overpass stays fast and never uses TomTom quota
      const halfLat = Math.min(0.35, Math.max(0.08, (b.getNorth() - b.getSouth()) / 2));
      const halfLon = Math.min(0.45, Math.max(0.10, (b.getEast() - b.getWest()) / 2));
      const s = (center.lat - halfLat).toFixed(3);
      const n = (center.lat + halfLat).toFixed(3);
      const w = (center.lng - halfLon).toFixed(3);
      const e = (center.lng + halfLon).toFixed(3);
      const cacheKey = `${Math.round(center.lat * 4)},${Math.round(center.lng * 4)}`;
      const cached = webCache.get(def.kind);
      if (cached && cached.key === cacheKey && Date.now() - cached.ts < 5 * 60 * 1000) {
        renderItemsForEntry(entry, cached.items);
        return;
      }
      const qBuilder = OVERPASS_QUERIES[def.kind];
      if (!qBuilder) return;
      const query = `[out:json][timeout:6];(${qBuilder(s, w, n, e)});out center 40;`;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 6500) : null;
      try {
        const res = await fetch('https://overpass-api.de/api/interpreter', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(query),
          signal: ctrl?.signal,
        });
        if (!res.ok) throw new Error('overpass_' + res.status);
        const json = await res.json();
        const elements = Array.isArray(json?.elements) ? json.elements : [];
        const items = elements.map(el => {
          const lat = el.lat ?? el.center?.lat;
          const lon = el.lon ?? el.center?.lon;
          const tags = el.tags || {};
          const addr = [tags['addr:housenumber'], tags['addr:street'], tags['addr:city']].filter(Boolean).join(' ')
            || tags.operator || 'OpenStreetMap live preview';
          return {
            id: `osm-${el.type}-${el.id}`,
            name: tags.name || tags.brand || def.label,
            address: addr,
            lat,
            lon,
          };
        }).filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lon));
        const finalItems = items.length ? items : buildDemoSamples(def.kind, def, center);
        webCache.set(def.kind, { key: cacheKey, ts: Date.now(), items: finalItems });
        if (active.has(def.kind)) renderItemsForEntry(entry, finalItems);
        if (typeof window.status === 'function') {
          window.status(items.length
            ? `Showing ${items.length} ${def.label.toLowerCase()} (OpenStreetMap preview).`
            : `Showing sample ${def.label.toLowerCase()} near map center (demo preview).`);
        }
      } catch {
        const samples = buildDemoSamples(def.kind, def, center);
        if (active.has(def.kind)) renderItemsForEntry(entry, samples);
        if (typeof window.status === 'function') {
          window.status(`Showing sample ${def.label.toLowerCase()} (demo preview — offline database available in Android app).`);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    function refreshAll() {
      const m = window.routeWeatherMap || window.map;
      if (!m || !active.size) return;
      const bridge = window.AndroidRoute;
      const st = window.routeWeatherOffline?.getStatus?.();
      if (st?.hasSearch && bridge && typeof bridge.offlineFacilities === 'function') {
        const b = m.getBounds();
        const west = b.getWest(), south = b.getSouth(), east = b.getEast(), north = b.getNorth();
        for (const entry of active.values()) {
          try {
            const data = JSON.parse(bridge.offlineFacilities(entry.def.kind, west, south, east, north, 0) || '{}');
            renderItemsForEntry(entry, Array.isArray(data.items) ? data.items : []);
          } catch {}
        }
        return;
      }
      // Browser demo / no offline package installed: live OpenStreetMap Overpass preview (0 TomTom quota) with sample fallback
      clearTimeout(webFetchTimer);
      webFetchTimer = setTimeout(() => {
        for (const entry of active.values()) fetchWebPois(entry, m);
      }, 250);
    }

    window.routeWeatherRouteToPoi = (lat, lon, label) => {
      const endInput = el('end');
      if (endInput) endInput.value = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      const m = window.routeWeatherMap || window.map;
      if (m) m.closePopup();
      if (typeof window.openPlanner === 'function') window.openPlanner();
      if (typeof window.status === 'function') window.status('Destination set to ' + label + '. Tap Calculate route.');
    };

    let moveBound = false;
    for (const def of POI_LAYERS) {
      const btn = el(def.id);
      if (!btn) continue;
      btn.addEventListener('click', () => {
        const m = window.routeWeatherMap || window.map;
        if (!m || typeof L === 'undefined') return;
        if (!moveBound) {
          moveBound = true;
          m.on('moveend', refreshAll);
        }
        if (active.has(def.kind)) {
          const entry = active.get(def.kind);
          m.removeLayer(entry.group);
          active.delete(def.kind);
          btn.setAttribute('aria-pressed', 'false');
          btn.classList.remove('enabled');
        } else {
          const group = L.layerGroup().addTo(m);
          active.set(def.kind, { def, group, markers: new Map() });
          btn.setAttribute('aria-pressed', 'true');
          btn.classList.add('enabled');
          const st = window.routeWeatherOffline?.getStatus?.();
          if (!st?.hasSearch && typeof window.status === 'function') {
            window.status('Loading ' + def.label.toLowerCase() + ' preview…');
          }
          refreshAll();
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindUi);
  } else {
    bindUi();
  }
})();
