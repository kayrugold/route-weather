const CALTRANS_TRUCK_NETWORK_URL =
  'https://caltrans-gis.dot.ca.gov/arcgis/rest/services/CHhighway/Truck_Network/FeatureServer/0/query';

// California bounding box (skip querying Caltrans when viewport is entirely outside CA)
const CA_BOUNDS = { west: -124.55, south: 32.45, east: -114.05, north: 42.08 };

export async function handleTruckNetwork(request) {
  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }
  const url = new URL(request.url);
  const parts = String(url.searchParams.get('bbox') || '').split(',').map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) {
    return Response.json({ error: 'Invalid bbox' }, { status: 400 });
  }
  let [west, south, east, north] = parts;
  if (west >= east || south >= north) {
    return Response.json({ error: 'Invalid bbox order' }, { status: 400 });
  }

  // If viewport does not intersect California, return empty FeatureCollection cleanly
  if (east < CA_BOUNDS.west || west > CA_BOUNDS.east || north < CA_BOUNDS.south || south > CA_BOUNDS.north) {
    return new Response(JSON.stringify({ type: 'FeatureCollection', features: [], jurisdiction: 'none' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
    });
  }

  // Clamp query box to California & reasonable span
  west = Math.max(west, CA_BOUNDS.west);
  south = Math.max(south, CA_BOUNDS.south);
  east = Math.min(east, CA_BOUNDS.east);
  north = Math.min(north, CA_BOUNDS.north);

  const zoom = Number(url.searchParams.get('zoom') || 9);
  const offset = zoom >= 12 ? 0.00015 : zoom >= 10 ? 0.0005 : zoom >= 8 ? 0.0015 : 0.004;

  const params = new URLSearchParams({
    where: '1=1',
    geometry: `${west.toFixed(4)},${south.toFixed(4)},${east.toFixed(4)},${north.toFixed(4)}`,
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: 'OBJECTID,RT,DT,CNY,BEG_PM,END_PM,SP_RESTR,RESTR_TYPE,DESIG,KPRA,BEGIN_LOCA,END_LOCATI,COMMENT',
    returnGeometry: 'true',
    outSR: '4326',
    geometryPrecision: '4',
    maxAllowableOffset: String(offset),
    resultRecordCount: '600',
    f: 'geojson',
  });

  try {
    const upstream = await fetch(`${CALTRANS_TRUCK_NETWORK_URL}?${params.toString()}`, {
      headers: { Accept: 'application/geo+json, application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!upstream.ok) {
      return Response.json({ error: `Caltrans GIS returned ${upstream.status}` }, { status: 502 });
    }
    const geojson = await upstream.json();
    const features = Array.isArray(geojson?.features) ? geojson.features : [];
    return new Response(
      JSON.stringify({ type: 'FeatureCollection', jurisdiction: 'CA', source: 'Caltrans Truck Network', features }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      }
    );
  } catch (err) {
    return Response.json({ error: String(err?.message || 'Caltrans GIS unavailable') }, { status: 502 });
  }
}
