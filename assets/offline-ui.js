(() => {
  const MANIFEST_URL_KEY = 'route-weather-offline-manifest-url';
  const DEFAULT_MANIFEST_URL = 'https://pub-4389a2be46a544d1a2a9390b67835338.r2.dev/offline-maps/manifest.json';

  let catalog = null;
  const activeProgress = new Map();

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

    if (installedEl) {
      const pkgs = Array.isArray(st.packages) ? st.packages : [];
      if (!pkgs.length) {
        installedEl.innerHTML = st.hasTiles || st.hasRouting || st.hasSearch
          ? '<p class="help">Sideloaded offline map files detected on device storage and ready to use.</p>'
          : '<p class="help">No downloadable packages installed yet. Download a region below or sideload the Northern California test package via USB.</p>';
      } else {
        installedEl.innerHTML = pkgs.map(pkg => `
          <div class="offline-pkg-row">
            <div>
              <strong>${escHtml(pkg.name || pkg.id)}</strong><br>
              <small>v${escHtml(pkg.version || '1')} · ${formatBytes(pkg.installedBytes || 0)}</small>
            </div>
            <button type="button" data-offline-delete="${escHtml(pkg.id)}">Delete</button>
          </div>
        `).join('');
        installedEl.querySelectorAll('[data-offline-delete]').forEach(btn => {
          btn.onclick = () => {
            const id = btn.getAttribute('data-offline-delete');
            if (!id) return;
            offline.deletePackage(id);
            renderDialog();
          };
        });
      }
    }

    if (catalogEl) {
      const pkgs = catalog?.packages || [];
      if (!pkgs.length) {
        catalogEl.innerHTML = '<p class="help">Tap <strong>Check catalog</strong> to fetch available state and Lower 48 packages from Cloudflare R2 once your bucket is live.</p>';
      } else {
        catalogEl.innerHTML = pkgs.map(pkg => {
          const prog = activeProgress.get(pkg.id);
          const pct = prog && prog.totalBytes > 0
            ? Math.min(100, Math.round((prog.downloadedBytes / prog.totalBytes) * 100))
            : 0;
          const isDownloading = prog && (prog.state === 'downloading' || prog.state === 'verifying');
          return `
            <div class="offline-pkg-row">
              <div style="flex:1;min-width:0">
                <strong>${escHtml(pkg.name || pkg.id)}</strong><br>
                <small>${formatBytes(pkg.downloadSizeBytes || pkg.installedSizeBytes || 0)} · v${escHtml(pkg.version || '')}</small>
                ${prog ? `<div class="offline-prog-msg">${escHtml(prog.message || prog.state)}${prog.totalBytes > 0 ? ` (${pct}%)` : ''}</div>` : ''}
                ${isDownloading ? `<progress max="100" value="${pct}" style="width:100%"></progress>` : ''}
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0">
                ${isDownloading
                  ? `<button type="button" data-offline-pause="${escHtml(pkg.id)}">Pause</button>`
                  : `<button type="button" class="primary" data-offline-download="${escHtml(pkg.id)}">Download</button>`}
              </div>
            </div>
          `;
        }).join('');

        catalogEl.querySelectorAll('[data-offline-download]').forEach(btn => {
          btn.onclick = () => {
            const id = btn.getAttribute('data-offline-download');
            const pkg = pkgs.find(p => p.id === id);
            if (!pkg) return;
            try {
              offline.downloadPackage(pkg);
            } catch (err) {
              activeProgress.set(id, { state: 'error', downloadedBytes: 0, totalBytes: 0, message: err.message });
              renderDialog();
            }
          };
        });
        catalogEl.querySelectorAll('[data-offline-pause]').forEach(btn => {
          btn.onclick = () => offline.pauseDownload(btn.getAttribute('data-offline-pause'));
        });
      }
    }
  }

  async function refreshCatalog() {
    const statusEl = el('offlineCatalogStatus');
    const urlInput = el('offlineManifestUrl');
    const url = (urlInput?.value || getManifestUrl()).trim();
    if (!/^https:\/\//i.test(url)) {
      if (statusEl) statusEl.textContent = 'Manifest URL must start with https://';
      return;
    }
    try { localStorage.setItem(MANIFEST_URL_KEY, url); } catch {}
    if (statusEl) statusEl.textContent = 'Checking offline map catalog…';
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw Error('Catalog server returned HTTP ' + res.status);
      catalog = await res.json();
      if (statusEl) statusEl.textContent = `Loaded ${(catalog.packages || []).length} package(s) · release ${catalog.releaseVersion || ''}`;
    } catch (err) {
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

    bindOfflinePoiLayers();

    window.routeWeatherOffline?.onEvent(ev => {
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
