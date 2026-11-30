import {
  readResponseBytesCapped,
  readResponseTextCapped,
} from './common/http.js';
import { admitSameSite } from './common/same-site.js';

export const QUASAR_TRAFFIC_TILE_TTL_MS = 5 * 60_000;
export const QUASAR_TRAFFIC_MAX_TILE_BYTES = 1024 * 1024;
export const QUASAR_TRAFFIC_MAX_CACHE_BYTES = 24 * 1024 * 1024;
export const QUASAR_FLOW_MAX_SEGMENTS = 25;
export const QUASAR_FLOW_MAX_BODY_BYTES = 32 * 1024;
export const QUASAR_FLOW_MAX_RESPONSE_BYTES = 256 * 1024;

function validTile(z, x, y) {
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 17) return false;
  const edge = 2 ** z;
  return x >= 0 && y >= 0 && x < edge && y < edge;
}

function validCoordinate(point) {
  return (
    point &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    point.lat >= -89 &&
    point.lat <= 89 &&
    point.lon >= -180 &&
    point.lon <= 180
  );
}

function validateFlowSegments(value) {
  if (
    !value ||
    !Array.isArray(value.segments) ||
    value.segments.length < 1 ||
    value.segments.length > QUASAR_FLOW_MAX_SEGMENTS
  )
    return null;
  const segments = [];
  for (const segment of value.segments) {
    if (!validCoordinate(segment?.start) || !validCoordinate(segment?.end))
      return null;
    segments.push({
      start: { lat: segment.start.lat, lon: segment.start.lon },
      end: { lat: segment.end.lat, lon: segment.end.lon },
    });
  }
  return segments;
}

async function readRequestJson(req) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > QUASAR_FLOW_MAX_BODY_BYTES)
    return { tooLarge: true, value: null };
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > QUASAR_FLOW_MAX_BODY_BYTES)
      return { tooLarge: true, value: null };
    chunks.push(bytes);
  }
  try {
    return {
      tooLarge: false,
      value: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
  } catch {
    return { tooLarge: false, value: null };
  }
}

/**
 * Quasar (1Traffic) Russia congestion proxy.
 *
 * The API key remains server-side. Both raster tiles and matrix requests share
 * one upstream queue so the configured provider RPS limit is respected.
 */
export function quasarTrafficProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  const maxEntries = 192;
  const flowCache = new Map();
  const flowInflight = new Map();
  const flowMaxEntries = 48;
  let cacheBytes = 0;
  const timeoutMs = 12_000;
  let requestQueue = Promise.resolve();
  let lastUpstreamRequestAt = 0;

  const sendJson = (res, status, payload) => {
    if (res.headersSent) return;
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  };

  const sendTile = (res, entry, cacheState) => {
    if (res.headersSent) return;
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'no-store',
      'x-quasar-cache': cacheState,
      'x-quasar-fetched-at': String(Math.round(entry.at)),
    });
    res.end(entry.bytes);
  };

  function cacheSet(key, entry) {
    const previous = cache.get(key);
    if (previous) cacheBytes -= previous.bytes.byteLength;
    cache.delete(key);
    cache.set(key, entry);
    cacheBytes += entry.bytes.byteLength;
    while (
      cache.size > maxEntries ||
      cacheBytes > QUASAR_TRAFFIC_MAX_CACHE_BYTES
    ) {
      const oldest = cache.keys().next().value;
      const removed = cache.get(oldest);
      cache.delete(oldest);
      cacheBytes -= removed?.bytes?.byteLength || 0;
    }
  }

  async function runUpstream(task) {
    const run = requestQueue.then(async () => {
      const configured = Number(process.env.QUASAR_REQUESTS_PER_SECOND || 1);
      const requestsPerSecond = Number.isFinite(configured)
        ? Math.max(1, Math.min(50, configured))
        : 1;
      const intervalMs = 1000 / requestsPerSecond;
      const waitMs = Math.max(
        0,
        lastUpstreamRequestAt + intervalMs - Date.now(),
      );
      if (waitMs > 0)
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      lastUpstreamRequestAt = Date.now();
      return task();
    });
    requestQueue = run.catch(() => {});
    return run;
  }

  async function fetchUpstreamTile(z, x, y) {
    const key = String(process.env.QUASAR_API_KEY || '').trim();
    const url =
      `https://api.1traffic.ru/v2/tiles/jams/${z}/${x}/${y}.png?key=${encodeURIComponent(key)}`;
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('redirect_refused');
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`upstream_http_${response.status}`);
    }
    const type = response.headers?.get?.('content-type') || '';
    if (!/^image\/png(?:\s*;|$)/i.test(type)) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('unexpected_content_type');
    }
    const bytes = await readResponseBytesCapped(
      response,
      QUASAR_TRAFFIC_MAX_TILE_BYTES,
      signal,
    );
    if (!bytes.byteLength) throw new Error('empty_tile');
    return { at: Date.now(), bytes: Buffer.from(bytes) };
  }

  function fetchTile(z, x, y) {
    return runUpstream(() => fetchUpstreamTile(z, x, y));
  }

  async function fetchMatrix(segments, traffic) {
    const key = String(process.env.QUASAR_API_KEY || '').trim();
    const url = `https://api.1traffic.ru/v2/matrix?key=${encodeURIComponent(key)}&traffic=${traffic ? '1' : '0'}`;
    return runUpstream(async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sources: segments.map(({ start }) => start),
          targets: segments.map(({ end }) => end),
        }),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('redirect_refused');
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`upstream_http_${response.status}`);
      }
      const type = response.headers?.get?.('content-type') || '';
      if (!/^(application\/json|application\/javascript|text\/javascript|text\/plain)(?:\s*;|$)/i.test(type)) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('unexpected_content_type');
      }
      const text = await readResponseTextCapped(
        response,
        QUASAR_FLOW_MAX_RESPONSE_BYTES,
        signal,
      );
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('invalid_json');
      }
      const rows = payload?.sources_to_targets;
      if (!Array.isArray(rows) || rows.length !== segments.length)
        throw new Error('invalid_matrix');
      return rows.map((row, index) => {
        const cell = Array.isArray(row) ? row[index] : null;
        if (
          !cell ||
          !Number.isFinite(Number(cell.distance)) ||
          !Number.isFinite(Number(cell.time)) ||
          Number(cell.distance) <= 0 ||
          Number(cell.time) <= 0
        )
          return null;
        return {
          distance: Number(cell.distance),
          time: Number(cell.time),
          from_index: index,
          to_index: index,
        };
      });
    });
  }

  async function fetchFlow(segments) {
    // The provider matrix contract allows at most 50 points in total. Each
    // sampled road contributes one source and one target, hence 25 roads.
    const [live, baseline] = await Promise.all([
      fetchMatrix(segments, true),
      fetchMatrix(segments, false),
    ]);
    return { live, baseline, fetchedAt: Date.now() };
  }

  const install = (server) => {
    server.middlewares.use('/api/quasar-traffic', async (req, res) => {
      if (admitSameSite(req, res)) return;
      const path = String(req.url || '').split('?')[0];
      if (path === '/status') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method_not_allowed' });
          return;
        }
        sendJson(res, 200, {
          hasKey: Boolean(String(process.env.QUASAR_API_KEY || '').trim()),
          refreshIntervalMs: QUASAR_TRAFFIC_TILE_TTL_MS,
          flowAvailable: true,
        });
        return;
      }
      if (path === '/flow') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method_not_allowed' });
          return;
        }
        if (!String(process.env.QUASAR_API_KEY || '').trim()) {
          sendJson(res, 503, { error: 'no_key' });
          return;
        }
        const parsed = await readRequestJson(req);
        if (parsed.tooLarge) {
          sendJson(res, 413, { error: 'request_too_large' });
          return;
        }
        const segments = validateFlowSegments(parsed.value);
        if (!segments) {
          sendJson(res, 400, { error: 'invalid_segments' });
          return;
        }
        const flowKey = JSON.stringify(segments);
        const cachedFlow = flowCache.get(flowKey);
        if (cachedFlow && Date.now() - cachedFlow.at < QUASAR_TRAFFIC_TILE_TTL_MS) {
          flowCache.delete(flowKey);
          flowCache.set(flowKey, cachedFlow);
          sendJson(res, 200, cachedFlow.value);
          return;
        }
        if (!flowInflight.has(flowKey)) {
          flowInflight.set(
            flowKey,
            fetchFlow(segments)
              .then((value) => {
                flowCache.delete(flowKey);
                flowCache.set(flowKey, { at: Date.now(), value });
                while (flowCache.size > flowMaxEntries)
                  flowCache.delete(flowCache.keys().next().value);
                return value;
              })
              .finally(() => flowInflight.delete(flowKey)),
          );
        }
        try {
          const result = await flowInflight.get(flowKey);
          sendJson(res, 200, result);
        } catch (error) {
          console.warn(
            `[quasar-traffic] matrix request failed (${error?.message || error})`,
          );
          sendJson(res, 502, { error: 'upstream_unavailable' });
        }
        return;
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      const match = path.match(/^\/jams\/(\d+)\/(\d+)\/(\d+)\.png$/);
      if (!match) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      const z = Number(match[1]);
      const x = Number(match[2]);
      const y = Number(match[3]);
      if (!validTile(z, x, y)) {
        sendJson(res, 400, { error: 'invalid_tile' });
        return;
      }
      if (!String(process.env.QUASAR_API_KEY || '').trim()) {
        sendJson(res, 503, { error: 'no_key' });
        return;
      }

      const cacheKey = `${z}/${x}/${y}`;
      const now = Date.now();
      const cached = cache.get(cacheKey);
      if (cached && now - cached.at < QUASAR_TRAFFIC_TILE_TTL_MS) {
        cacheSet(cacheKey, cached);
        sendTile(res, cached, 'HIT');
        return;
      }
      if (!inflight.has(cacheKey)) {
        inflight.set(
          cacheKey,
          fetchTile(z, x, y)
            .then((entry) => {
              cacheSet(cacheKey, entry);
              return entry;
            })
            .catch((error) => {
              console.warn(
                `[quasar-traffic] ${cacheKey} refresh failed (${error?.message || error})`,
              );
              return null;
            })
            .finally(() => inflight.delete(cacheKey)),
        );
      }
      const fresh = await inflight.get(cacheKey);
      if (fresh) sendTile(res, fresh, 'MISS');
      else if (cached) sendTile(res, cached, 'STALE-ERROR');
      else sendJson(res, 502, { error: 'upstream_unavailable' });
    });
  };

  return {
    name: 'quasar-traffic-proxy',
    configureServer: install,
    configurePreviewServer: install,
  };
}
