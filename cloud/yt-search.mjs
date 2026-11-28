export async function handleYtSearch(request) {
  if (request.method !== 'GET') {
    return Response.json({error: 'Method not allowed'}, {status: 405});
  }
  const url = new URL(request.url);
  const query = String(url.searchParams.get('q') || '').trim().slice(0, 120);
  if (!query) {
    return Response.json({query: '', results: []});
  }

  try {
    const ytUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`;
    const res = await fetch(ytUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'SOCS=CAI',
      },
    });
    if (!res.ok) {
      return Response.json({query, results: [], error: `YouTube returned ${res.status}`}, {status: 502});
    }
    const html = await res.text();
    const match = html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!match) {
      return Response.json({query, results: []});
    }
    const data = JSON.parse(match[1]);
    const results = [];
    const seen = new Set();

    const walk = node => {
      if (!node || typeof node !== 'object' || results.length >= 12) return;
      if (node.videoRenderer && node.videoRenderer.videoId) {
        const v = node.videoRenderer;
        const id = String(v.videoId);
        if (!seen.has(id) && /^[A-Za-z0-9_-]{11}$/.test(id)) {
          seen.add(id);
          const title = (v.title?.runs || []).map(r => r.text).join('').trim() || v.title?.simpleText || 'YouTube Video';
          const channel = (v.ownerText?.runs || v.longBylineText?.runs || []).map(r => r.text).join('').trim();
          const duration = v.lengthText?.simpleText || '';
          results.push({
            id,
            title,
            channel,
            duration,
            thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
          });
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      } else {
        for (const k of Object.keys(node)) walk(node[k]);
      }
    };
    walk(data);

    return new Response(JSON.stringify({query, results}), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  } catch (err) {
    return Response.json({query, results: [], error: String(err?.message || 'Search failed')}, {status: 502});
  }
}
