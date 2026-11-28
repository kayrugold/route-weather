const headers = {'Cache-Control': 'no-store'};
const json = (body, status = 200) => Response.json(body, {status, headers});
const error = (message, status) => json({error: message}, status);
const coordinates = point => [point.longitude, point.latitude];
const workerReferrer = 'https://route-weather.andy-596.workers.dev/';

function coordinate(value, max) {
  if (!value?.trim() || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > max) {
    throw new Error('Invalid coordinates.');
  }
  return Number(value);
}

function meters(a, b) {
  const rad = Math.PI / 180;
  const x = Math.sin((b[1] - a[1]) * rad / 2);
  const y = Math.sin((b[0] - a[0]) * rad / 2);
  const h = x*x + y*y*Math.cos(a[1]*rad)*Math.cos(b[1]*rad);
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function normalizeRoute(source) {
  const route = source.routes?.[0];
  if (!route?.legs?.length) return null;
  const geometry = [];
  const waypoints = [];
  let offset = 0;
  const legs = route.legs.map((leg, index) => {
    const points = leg.points.map(coordinates);
    if (!points.length || !points.every(point => point.every(Number.isFinite))) throw Error('Invalid route geometry.');
    if (!index) waypoints.push({location: points[0]});
    waypoints.push({location: points.at(-1)});
    const segmentTimes = points.slice(1).map((point, i) => meters(points[i], point));
    if (index && meters(geometry.at(-1), points[0]) > 0.01) {
      geometry.push(points[0]);
      segmentTimes.unshift(0);
    }
    geometry.push(...(index ? points.slice(1) : points));
    const length = segmentTimes.reduce((sum, value) => sum + value, 0);
    const duration = leg.summary.travelTimeInSeconds;
    const distance = leg.summary.lengthInMeters;
    const instructions = route.guidance?.instructions ?? [];
    const steps = instructions.flatMap((step, i) => {
      if (step.routeOffsetInMeters < offset || (index < route.legs.length - 1 && step.routeOffsetInMeters >= offset + distance)) return [];
      const next = instructions[i + 1]?.routeOffsetInMeters ?? offset + distance;
      return [{
        instruction: step.message,
        offset: step.routeOffsetInMeters,
        name: step.street ?? '',
        distance: Math.max(0, Math.min(next, offset + distance) - step.routeOffsetInMeters),
        maneuver: {type: step.maneuver ?? 'continue', location: step.point ? coordinates(step.point) : points[0]},
      }];
    });
    offset += distance;
    return {distance, duration, steps, annotation: {duration: segmentTimes.map(x => length ? Math.round(x / length * duration * 1000)/1000 : 0)}};
  });
  if (geometry.length < 2) return null;
  return {code: 'Ok', waypoints, routes: [{
    distance: route.summary.lengthInMeters,
    duration: route.summary.travelTimeInSeconds,
    geometry: {type: 'LineString', coordinates: geometry},
    legs,
  }]};
}

function upstreamRequest(path, params) {
  const upstream = new URL('https://api.tomtom.com');
  if (path === '/search') {
    const mode = params.get('mode');
    if (mode === 'facilities') {
      const kind = params.get('kind');
      if (!['truck-stops', 'weigh-stations'].includes(kind)) throw Error('Invalid facility type.');
      const parts = (params.get('bbox') || '').split(',');
      if (parts.length !== 4) throw Error('Invalid map bounds.');
      const [west, south, east, north] = parts.map((part, i) => coordinate(part, i % 2 ? 90 : 180));
      const offset = Number(params.get('offset') || 0);
      if (west >= east || south >= north || !Number.isInteger(offset) || offset < 0 || offset > 900 || offset % 100) {
        throw Error('Invalid map bounds or page.');
      }
      upstream.pathname = '/search/2/categorySearch/.json';
      upstream.search = new URLSearchParams({countrySet: 'US', limit: '100', ofs: String(offset),
        categorySet: kind === 'truck-stops' ? '7358' : '7359',
        topLeft: north + ',' + west, btmRight: south + ',' + east});
      return ['places', upstream];
    }
    if (mode === 'truck-stops') {
      upstream.pathname = '/search/2/nearbySearch/.json';
      upstream.search = new URLSearchParams({
        countrySet: 'US', limit: '10', categoryset: '7358', radius: '50000',
        lat: coordinate(params.get('lat'), 90), lon: coordinate(params.get('lon'), 180),
      });
      return ['places', upstream];
    }
    const query = (params.get('q') || '').trim();
    if (query.length < 2 || query.length > 250) throw Error('Enter a valid address, town, or business.');
    const business = mode === 'places';
    upstream.pathname = '/search/2/' + (business ? 'search/' : 'geocode/') + encodeURIComponent(query) + '.json';
    upstream.search = new URLSearchParams({countrySet: 'US', limit: '5', typeahead: 'false'});
    if (business && (params.has('lat') || params.has('lon'))) {
      upstream.searchParams.set('lat', coordinate(params.get('lat'), 90));
      upstream.searchParams.set('lon', coordinate(params.get('lon'), 180));
    }
    return [business ? 'places' : 'search', upstream];
  }
  if (path === '/route') {
    const input = (params.get('coords') || '').split(';');
    if (input.length < 2 || input.length > 10) throw Error('A route supports two endpoints and up to eight waypoints.');
    const points = input.map(pair => {
      const [lon, lat, ...extra] = pair.split(',');
      if (extra.length) throw Error('Invalid coordinates.');
      return [coordinate(lat, 90), coordinate(lon, 180)].join(',');
    });
    upstream.pathname = '/routing/1/calculateRoute/' + points.join(':') + '/json';
    upstream.search = new URLSearchParams({
      travelMode: 'car', traffic: 'false', routeRepresentation: 'polyline', instructionsType: 'text',
    });
    return ['routing', upstream];
  }
  if (path === '/nearest-road') {
    const lat = coordinate(params.get('lat'), 90);
    const lon = coordinate(params.get('lon'), 180);
    const radius = coordinate(params.get('radius') ?? '100', 350);
    if (radius < 30) throw Error('Invalid search radius.');
    upstream.pathname = '/search/2/reverseGeocode/' + lat + ',' + lon + '.json';
    upstream.search = new URLSearchParams({radius: String(radius), returnRoadUse: 'true'});
    return ['reverse', upstream, {lat, lon, radius}];
  }
  if (path === '/incidents') {
    const parts = (params.get('bbox') || '').split(',');
    if (parts.length !== 4) throw Error('Invalid incident bounds.');
    const [west, south, east, north] = parts.map((part, i) => coordinate(part, i % 2 ? 90 : 180));
    if (west >= east || south >= north || (east - west) > 2.5 || (north - south) > 2.5) {
      throw Error('Invalid incident bounds span.');
    }
    upstream.pathname = '/traffic/services/5/incidentDetails';
    upstream.search = new URLSearchParams({
      bbox: [west, south, east, north].map(v => v.toFixed(4)).join(','),
      fields: '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code},from,to,roadNumbers,delay,startTime,endTime}}}',
      language: 'en-US',
      timeValidityFilter: 'present',
    });
    return ['incidents', upstream];
  }
  const tile = /^\/traffic\/([0-9]{1,2})\/([0-9]{1,5})\/([0-9]{1,5})$/.exec(path);
  if (tile) {
    const [z, x, y] = tile.slice(1).map(Number);
    if (z < 8 || z > 16 || x >= 2**z || y >= 2**z) throw Error('Invalid traffic tile.');
    upstream.pathname = '/maps/orbis/traffic/flow/raster/tile/' + [z, x, y].join('/');
    upstream.search = new URLSearchParams({apiVersion: '2', style: 'light'});
    return ['traffic', upstream];
  }
  return null;
}

export function isTomTomEndpoint(path) {
  return ['/search', '/route', '/nearest-road', '/incidents', '/provider-status'].includes(path) || path.startsWith('/traffic/');
}

export async function handleTomTom(request, path, env, client, fetchUpstream = globalThis.fetch.bind(globalThis)) {
  if (request.method !== 'GET') return error('Method not allowed.', 405);
  const traffic = env.STUDIO_TRAFFIC === 'on';
  if (path === '/provider-status') return json({studioTraffic: Boolean(traffic && env.TOMTOM_API_KEY), placesSearch: Boolean(env.TOMTOM_API_KEY && env.QUOTA)});
  let operation;
  try { operation = upstreamRequest(path, new URL(request.url).searchParams); }
  catch (e) { return error(e.message, 400); }
  if (!operation) return error('Unknown endpoint.', 404);
  const [bucket, upstream, near] = operation;
  if (bucket === 'traffic' && !traffic) return error('Studio traffic is unavailable.', 404);
  if (!env.TOMTOM_API_KEY || !env.QUOTA) return error('Trip services are not configured yet.', 503);
  let phase = 'rate limiter';
  try {
    if (env.CLIENT_RATE && !(await env.CLIENT_RATE.limit({
      key: client + ':' + (bucket === 'traffic' ? 'traffic:' : '') + (request.headers.get('CF-Connecting-IP') ?? 'unknown'),
    })).success) return bucket === 'traffic'
      ? json({error: 'Too many traffic requests.', retryAfterSeconds: 60}, 429)
      : error('Too many requests. Please wait and try again.', 429);
    phase = 'shared quota';
    const allowance = await env.QUOTA.getByName('tomtom').fetch('https://quota.internal/', {
      method: 'POST', body: JSON.stringify({bucket, client}),
    });
    if (allowance.status === 429) return bucket === 'traffic'
      ? json({error: 'This month’s traffic allowance has been used.', monthlyLimit: true}, 429)
      : error('This service has reached its usage limit. Try again later.', 429);
    if (!allowance.ok) return error('Trip services are temporarily unavailable.', 503);
    phase = 'TomTom connection';
    const upstreamHeaders = {Referer: workerReferrer};
    if (bucket === 'traffic') {
      upstreamHeaders['TomTom-Api-Key'] = env.TOMTOM_API_KEY;
      upstreamHeaders.Accept = 'image/png';
    }
    else upstream.searchParams.set('key', env.TOMTOM_API_KEY);
    const response = await fetchUpstream(upstream.href, {
      headers: upstreamHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    if (response.status === 429) {
      if (bucket !== 'traffic') return error('TomTom is at its usage limit. Try again later.', 429);
      const value = response.headers.get('Retry-After');
      const seconds = value && Number.isFinite(Number(value)) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
      return json({
        error: 'TomTom is throttling traffic requests.',
        retryAfterSeconds: Number.isFinite(seconds) ? Math.max(2, Math.ceil(seconds)) : 5,
      }, 429);
    }
    if (response.status === 401 || response.status === 403) {
      console.error('TomTom authorization failed', {bucket, status: response.status});
      return error('TomTom denied access to this service.', 502);
    }
    if (bucket === 'routing' && response.status === 400) return error('No road route found. Try different route points.', 404);
    if (!response.ok) return error('TomTom service is temporarily unavailable.', 502);
    if (bucket === 'traffic') {
      if (!response.headers.get('Content-Type')?.startsWith('image/png')) return error('Invalid traffic tile.', 502);
      return new Response(response.body, {headers: {...headers, 'Content-Type': 'image/png'}});
    }
    phase = 'TomTom response';
    const data = await response.json();
    if (bucket === 'places' && new URL(request.url).searchParams.get('mode') === 'facilities') {
      const items = (data.results || []).flatMap(item => {
        if (!Number.isFinite(item.position?.lat) || !Number.isFinite(item.position?.lon)) return [];
        return [{id: item.id, lat: item.position.lat, lon: item.position.lon,
          name: item.poi?.name || 'Unnamed facility', brand: item.poi?.brands?.map(brand => brand.name).join(' ') || '',
          address: item.address?.freeformAddress || ''}];
      });
      return json({items, total: data.summary?.totalResults ?? items.length,
        offset: data.summary?.offset ?? Number(upstream.searchParams.get('ofs'))});
    }
    if (bucket === 'search' || bucket === 'places') {
      return json(data.results.flatMap(item => {
        const address = item.address?.freeformAddress;
        const label = item.poi?.name ? [item.poi.name, address].filter(Boolean).join(', ') : address;
        if (!label || !Number.isFinite(item.position?.lat) || !Number.isFinite(item.position?.lon)) return [];
        return [{lat: item.position.lat, lon: item.position.lon, display_name: label, type: item.type, ...(Number.isFinite(item.dist) ? {distance: item.dist} : {})}];
      }));
    }
    if (bucket === 'incidents') {
      const catNames = {
        1: 'Collision',
        2: 'Fog hazard',
        3: 'Road obstruction / debris',
        4: 'Heavy rain',
        5: 'Ice on road',
        6: 'Major traffic jam',
        7: 'Lane closure',
        8: 'Road closure',
        9: 'Road work',
        10: 'High wind hazard',
        11: 'Flooding',
        14: 'Stopped / broken down vehicle',
      };
      const items = (data.incidents || []).flatMap(inc => {
        const props = inc?.properties || {};
        const cat = Number(props.iconCategory || 0);
        // Skip minor routine traffic jams so map stays focused on real obstacles/hazards
        if (cat === 6 && Number(props.magnitudeOfDelay || 0) < 3) return [];
        const geom = inc?.geometry;
        let pt = null, endPt = null;
        if (geom?.type === 'Point' && Array.isArray(geom.coordinates)) {
          pt = geom.coordinates;
        } else if (geom?.type === 'LineString' && Array.isArray(geom.coordinates) && geom.coordinates.length) {
          pt = geom.coordinates[0];
          endPt = geom.coordinates[geom.coordinates.length - 1];
        }
        if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return [];
        const eventDesc = (props.events || []).map(e => e?.description).filter(Boolean).join('; ');
        const title = eventDesc || catNames[cat] || 'Road hazard';
        const roads = Array.isArray(props.roadNumbers) && props.roadNumbers.length ? props.roadNumbers.join('/') : '';
        const span = [props.from, props.to].filter(Boolean).join(' to ');
        const place = [roads, span].filter(Boolean).join(' · ');
        return [{
          lon: Number(pt[0]),
          lat: Number(pt[1]),
          ...(endPt && Number.isFinite(endPt[0]) && Number.isFinite(endPt[1]) ? {endLon: Number(endPt[0]), endLat: Number(endPt[1])} : {}),
          title,
          description: catNames[cat] && eventDesc && !eventDesc.toLowerCase().includes(catNames[cat].toLowerCase()) ? catNames[cat] : '',
          place,
          source: 'TomTom Live',
          type: cat === 8 ? 'closure' : 'incident',
          iconCategory: cat,
          updated: Date.now(),
        }];
      });
      return json({items});
    }
    if (bucket === 'reverse') {
      const result = data.addresses?.[0];
      const [lat, lon] = (result?.position || '').split(',').filter(x => x.trim()).map(Number);
      if (![lat, lon].every(Number.isFinite) || meters([near.lon, near.lat], [lon, lat]) > near.radius) {
        return error('No drivable road close to this tap. Zoom in and tap again.', 404);
      }
      return json({lat, lon, label: result.address?.streetName || 'Road waypoint'});
    }
    const route = normalizeRoute(data);
    return route ? json(route) : error('No road route found. Try different route points.', 404);
  } catch (cause) {
    console.error('Route Weather provider error', {phase, bucket, name: cause?.name,
      ...(phase === 'shared quota' || phase === 'rate limiter' ? {detail: cause?.message} : {})});
    if (phase === 'shared quota' || phase === 'rate limiter') {
      return error('Trip usage checks are temporarily unavailable. Please try again.', 503);
    }
    return error('The trip service did not respond. Please try again.', 502);
  }
}
