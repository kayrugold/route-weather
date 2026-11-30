(() => {
  const areas = ['North America', 'Europe', 'Asia', 'Middle East', 'Australia & Oceania', 'South America', 'Africa'];
  const legacyCountries = {
    canada: ['Canada', 'CA'],
    mexico: ['Mexico', 'MX'],
    usa: ['United States', 'US'],
  };

  function location(pkg) {
    if (pkg.area) return {area: pkg.area, country: pkg.country, countryCode: pkg.countryCode,
      countryCodes: pkg.countryCodes, subregion: pkg.subregion};
    const [area, country] = String(pkg.region || '').split('/');
    if (area !== 'north-america') return {area: 'Other maps'};
    if (pkg.id === 'north-america-all') return {area: 'North America'};
    const [name, code] = legacyCountries[pkg.id] || legacyCountries[country] || legacyCountries.usa;
    return {area: 'North America', country: name, countryCode: code};
  }

  function comparable(value) {
    return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();
  }

  function availablePackages(manifest) {
    return (Array.isArray(manifest?.packages) ? manifest.packages : []).filter(pkg =>
      pkg?.id && pkg.available !== false && Array.isArray(pkg.files) && pkg.files.length &&
      pkg.files.every(file => file && typeof file.url === 'string' && /^https:\/\//i.test(file.url)));
  }

  function packageBytes(pkg) {
    const measured = pkg.files?.reduce((sum, file) => sum + (Number.isFinite(file?.sizeBytes) ? file.sizeBytes : 0), 0);
    return measured || pkg.downloadSizeBytes || pkg.installedSizeBytes || 0;
  }

  function flag(code) {
    return /^[A-Z]{2}$/.test(code ?? '') ? String.fromCodePoint(...Array.from(code, ch => ch.charCodeAt(0) + 127397)) : '';
  }

  function group(packages, search, includeEmptyAreas = false) {
    const tokens = comparable(search).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const root = new Map();
    function add(map, key, data = {}) {
      if (!map.has(key)) map.set(key, {name: key, packages: [], children: new Map(), ...data});
      return map.get(key);
    }
    if (includeEmptyAreas && !tokens.length) for (const area of areas) add(root, area);
    for (const pkg of packages) {
      const loc = location(pkg);
      const text = comparable([pkg.name, pkg.id, loc.area, loc.country, loc.countryCode,
        ...(Array.isArray(loc.countryCodes) ? loc.countryCodes : []), loc.subregion].join(' '));
      if (!tokens.every(token => text.includes(token))) continue;
      let groupNode = add(root, loc.area);
      if (loc.country) groupNode = add(groupNode.children, loc.country, {
        flag: (Array.isArray(loc.countryCodes) ? loc.countryCodes : [loc.countryCode]).map(flag).filter(Boolean).join(' '),
      });
      if (loc.subregion) groupNode = add(groupNode.children, loc.subregion);
      groupNode.packages.push(pkg);
    }
    return [...root.values()].sort((a, b) => {
      const sortKey = entry => areas.includes(entry.name) ? areas.indexOf(entry.name) : areas.length;
      return sortKey(a) - sortKey(b) || a.name.localeCompare(b.name);
    });
  }

  // Clip a line segment against the package bounding box, including legs with
  // both endpoints outside it. Longitudes are unwrapped across the date line.
  function crosses(a, b, [west, south, east, north]) {
    const lon = b[0] + (b[0] - a[0] > 180 ? -360 : a[0] - b[0] > 180 ? 360 : 0);
    const width = east < west ? east + 360 - west : east - west;
    for (const shift of [-360, 0, 360]) {
      let entry = 0, exit = 1;
      const min = [west + shift, south], max = [west + shift + width, north];
      for (const [i, end] of [lon, b[1]].entries()) {
        const delta = end - a[i];
        if (delta === 0) {
          if (a[i] < min[i] || a[i] > max[i]) exit = -1;
          continue;
        }
        const from = (min[i] - a[i]) / delta, to = (max[i] - a[i]) / delta;
        entry = Math.max(entry, Math.min(from, to));
        exit = Math.min(exit, Math.max(from, to));
      }
      if (entry <= exit) return true;
    }
    return false;
  }

  function alongRoute(packages, installed, coordinates) {
    return packages.filter(pkg => !installed.has(pkg.id) && location(pkg).country &&
      pkg.bbox?.length === 4 && pkg.bbox.every(Number.isFinite) &&
      coordinates.some((end, index) => index > 0 && crosses(coordinates[index - 1], end, pkg.bbox)));
  }

  function coverageAt(packages, coordinates) {
    const [lon, lat] = coordinates ?? [];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    return packages.find(pkg => pkg.bbox?.length === 4 && pkg.bbox.every(Number.isFinite) &&
      crosses([lon, lat], [lon, lat], pkg.bbox)) ?? null;
  }

  function mapUnits(packages, coordinates, locale) {
    const units = coverageAt(packages.filter(pkg => pkg.units), coordinates)?.units;
    if (units) return units;
    try {
      const region = new Intl.Locale(locale).maximize().region;
      if (region && !['US', 'CA', 'MX', 'GB'].includes(region)) return 'metric';
    } catch {}
    return 'imperial';
  }

  globalThis.routeWeatherMapCatalog = {availablePackages, packageBytes, group, alongRoute, coverageAt, mapUnits};
})();
