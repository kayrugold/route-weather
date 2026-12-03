import {normalizePublicChannel} from './geo.mjs';
export {RadioRoom} from './radio-room.mjs';
export {GroupDirectory} from './group-directory.mjs';

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(request))) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {status: 204, headers: corsHeaders(request)});
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health' || path === '/') {
      return withCors(
        Response.json({ok: true, service: 'atlas-radio', version: '1.1.0', echoSupported: true}),
        request
      );
    }

    // Private self-test echo WebSocket: /ws/echo (strictly isolated, never touches RadioRoom or other drivers)
    if (path === '/ws/echo') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return withCors(new Response('Expected WebSocket upgrade', {status: 426}), request);
      }
      const MAX_ECHO_FRAMES = 160; // ~12.8s @ 80ms/frame
      const MAX_ECHO_FRAME_BYTES = 8 * 1024;
      const MAX_ECHO_DURATION_MS = 20_000;
      const startedAt = Date.now();
      let echoedFrames = 0;

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.send(JSON.stringify({type: 'echo_ready', service: 'atlas-radio', maxFrames: MAX_ECHO_FRAMES, ts: startedAt}));
      server.addEventListener('message', async ev => {
        try {
          if (Date.now() - startedAt > MAX_ECHO_DURATION_MS) {
            server.send(JSON.stringify({type: 'echo_limit', reason: 'duration'}));
            server.close(1000, 'Echo test duration limit');
            return;
          }
          if (typeof ev.data === 'string') {
            const msg = JSON.parse(ev.data);
            if (msg && msg.type === 'ping') {
              server.send(JSON.stringify({type: 'pong', ts: Date.now(), clientTs: msg.ts || null}));
            } else if (msg && msg.type === 'echo_start') {
              server.send(JSON.stringify({type: 'echo_started', ts: Date.now()}));
            } else if (msg && msg.type === 'echo_end') {
              server.send(JSON.stringify({type: 'echo_ended', frames: echoedFrames, ts: Date.now()}));
            }
            return;
          }
          // Echo binary audio frame ONLY back to this originating socket (with frame-count & size caps)
          let bytes = null;
          if (ev.data instanceof ArrayBuffer) {
            bytes = new Uint8Array(ev.data);
          } else if (ArrayBuffer.isView(ev.data)) {
            bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
          } else if (ev.data && typeof ev.data.arrayBuffer === 'function') {
            bytes = new Uint8Array(await ev.data.arrayBuffer());
          }
          if (bytes) {
            if (bytes.byteLength < 5 || bytes.byteLength > MAX_ECHO_FRAME_BYTES) return;
            if (echoedFrames >= MAX_ECHO_FRAMES) {
              server.send(JSON.stringify({type: 'echo_limit', reason: 'frames'}));
              server.close(1000, 'Echo test frame limit');
              return;
            }
            echoedFrames++;
            server.send(bytes);
          }
        } catch {}
      });
      return new Response(null, {status: 101, webSocket: client});
    }

    const dirStub = () => env.GROUP_DIRECTORY.get(env.GROUP_DIRECTORY.idFromName('global'));

    // Private Group REST API
    if (path === '/api/groups/create' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/create', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/join' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/join', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/status' && request.method === 'GET') {
      const res = await dirStub().fetch(new Request(`https://dir/status${url.search}`));
      return withCors(res, request);
    }
    if (path === '/api/groups/pending' && request.method === 'GET') {
      const res = await dirStub().fetch(new Request(`https://dir/pending${url.search}`));
      return withCors(res, request);
    }
    if (path === '/api/groups/approve' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/approve', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/leave' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/leave', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/update-handle' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/update-handle', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/pin-visibility' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/pin-visibility', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }
    if (path === '/api/groups/set-role' && request.method === 'POST') {
      const res = await dirStub().fetch(new Request('https://dir/set-role', {method: 'POST', body: request.body}));
      return withCors(res, request);
    }

    // Public channel WebSocket: /ws/public/:channel
    const pubMatch = path.match(/^\/ws\/public\/([^/]+)$/);
    if (pubMatch) {
      const channelId = normalizePublicChannel(decodeURIComponent(pubMatch[1]));
      if (!channelId) {
        return withCors(Response.json({error: 'Invalid public channel'}, {status: 400}), request);
      }
      const roomStub = env.RADIO_ROOM.get(env.RADIO_ROOM.idFromName('pub:' + channelId));
      const fwdUrl = new URL(request.url);
      fwdUrl.searchParams.set('channelId', channelId);
      fwdUrl.searchParams.set('groupType', 'PUB');
      return roomStub.fetch(new Request(fwdUrl.toString(), request));
    }

    // Private group WebSocket: /ws/private/:groupId?token=...
    const privMatch = path.match(/^\/ws\/private\/([^/]+)$/);
    if (privMatch) {
      const groupId = decodeURIComponent(privMatch[1]);
      const token = url.searchParams.get('token') || '';
      const verifyRes = await dirStub().fetch(
        new Request(`https://dir/verify?groupId=${encodeURIComponent(groupId)}&token=${encodeURIComponent(token)}`)
      );
      if (!verifyRes.ok) {
        return withCors(Response.json({error: 'Unauthorized group member'}, {status: 403}), request);
      }
      const member = await verifyRes.json();
      const roomStub = env.RADIO_ROOM.get(env.RADIO_ROOM.idFromName('priv:' + groupId));
      const fwdUrl = new URL(request.url);
      fwdUrl.searchParams.set('channelId', groupId);
      fwdUrl.searchParams.set('groupType', member.type);
      fwdUrl.searchParams.set('clientId', member.userId);
      fwdUrl.searchParams.set('role', member.role || 'member');
      fwdUrl.searchParams.set('pinVisibility', member.pinVisibility || 'all');
      if (!fwdUrl.searchParams.get('handle')) {
        fwdUrl.searchParams.set('handle', member.handle);
      }
      return roomStub.fetch(new Request(fwdUrl.toString(), request));
    }

    return withCors(Response.json({error: 'Not found'}, {status: 404}), request);
  },
};
