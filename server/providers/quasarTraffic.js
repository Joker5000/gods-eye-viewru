import { readResponseBytesCapped } from './common/http.js';
import { admitSameSite } from './common/same-site.js';

export const QUASAR_TRAFFIC_TILE_TTL_MS = 5 * 60_000;
export const QUASAR_TRAFFIC_MAX_TILE_BYTES = 1024 * 1024;
export const QUASAR_TRAFFIC_MAX_CACHE_BYTES = 24 * 1024 * 1024;

function validTile(z, x, y) {
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 17) return false;
  const edge = 2 ** z;
  return x >= 0 && y >= 0 && x < edge && y < edge;
}

/**
 * Quasar (1Traffic) Russia congestion raster-tile proxy.
 *
 * The provider refreshes congestion tiles every five minutes. Its API key is
 * kept server-side; the browser only requests same-origin PNG tiles.
 * Demo credentials are intended for development (1 request/second); obtain
 * a provider-issued key for normal use.
 */
export function quasarTrafficProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  const maxEntries = 192;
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

  // The public demo credential is limited to 1 request/second. Provider-issued
  // keys may allow 50; an operator can raise the limit explicitly in .env.
  function fetchTile(z, x, y) {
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
      return fetchUpstreamTile(z, x, y);
    });
    requestQueue = run.catch(() => {});
    return run;
  }

  const install = (server) => {
    server.middlewares.use('/api/quasar-traffic', async (req, res) => {
      if (admitSameSiteKeyless(req, res)) return;
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      const path = String(req.url || '').split('?')[0];
      if (path === '/status') {
        sendJson(res, 200, {
          hasKey: Boolean(String(process.env.QUASAR_API_KEY || '').trim()),
          refreshIntervalMs: QUASAR_TRAFFIC_TILE_TTL_MS,
        });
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

      const key = `${z}/${x}/${y}`;
      const now = Date.now();
      const cached = cache.get(key);
      if (cached && now - cached.at < QUASAR_TRAFFIC_TILE_TTL_MS) {
        cacheSet(key, cached);
        sendTile(res, cached, 'HIT');
        return;
      }
      if (!inflight.has(key)) {
        inflight.set(
          key,
          fetchTile(z, x, y)
            .then((entry) => {
              cacheSet(key, entry);
              return entry;
            })
            .catch((error) => {
              console.warn(
                `[quasar-traffic] ${key} refresh failed (${error?.message || error})`,
              );
              return null;
            })
            .finally(() => inflight.delete(key)),
        );
      }
      const fresh = await inflight.get(key);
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
