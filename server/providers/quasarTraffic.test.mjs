import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUASAR_TRAFFIC_MAX_TILE_BYTES,
  QUASAR_TRAFFIC_TILE_TTL_MS,
  quasarTrafficProxy,
} from './quasarTraffic.js';

const ENV = process.env.QUASAR_API_KEY;

afterEach(() => {
  if (ENV === undefined) delete process.env.QUASAR_API_KEY;
  else process.env.QUASAR_API_KEY = ENV;
});

function middleware(proxy) {
  let handler;
  proxy.configureServer({
    middlewares: {
      use(path, callback) {
        assert.equal(path, '/api/quasar-traffic');
        handler = callback;
      },
    },
  });
  return handler;
}

function request(url, { method = 'GET', origin = 'http://localhost:4173' } = {}) {
  return {
    method,
    url,
    headers: {
      host: 'localhost:4173',
      origin,
      'sec-fetch-site': 'same-origin',
    },
    socket: { encrypted: false },
  };
}

function response() {
  return {
    headers: {},
    statusCode: undefined,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

test('Quasar status reports only whether a server-side key is configured', async () => {
  delete process.env.QUASAR_API_KEY;
  const handler = middleware(quasarTrafficProxy());
  let res = response();
  await handler(request('/status'), res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    hasKey: false,
    refreshIntervalMs: QUASAR_TRAFFIC_TILE_TTL_MS,
  });

  process.env.QUASAR_API_KEY = 'quasar-secret';
  res = response();
  await handler(request('/status'), res);
  assert.deepEqual(JSON.parse(res.body), {
    hasKey: true,
    refreshIntervalMs: QUASAR_TRAFFIC_TILE_TTL_MS,
  });
  assert.doesNotMatch(res.body, /quasar-secret/);
});

test('Quasar tiles require a key and reject invalid XYZ coordinates', async () => {
  delete process.env.QUASAR_API_KEY;
  const handler = middleware(quasarTrafficProxy());
  let res = response();
  await handler(request('/jams/8/154/80.png'), res);
  assert.equal(res.status, 503);
  assert.deepEqual(JSON.parse(res.body), { error: 'no_key' });

  process.env.QUASAR_API_KEY = 'quasar-secret';
  for (const path of ['/jams/18/0/0.png', '/jams/8/256/0.png', '/jams/8/0/256.png']) {
    res = response();
    await handler(request(path), res);
    assert.equal(res.status, 400, path);
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid_tile' });
  }
});

test('Quasar tile proxy keeps the key server-side and caches PNG tiles', async () => {
  process.env.QUASAR_API_KEY = 'quasar-secret';
  let calls = 0;
  let upstreamUrl = '';
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const handler = middleware(
    quasarTrafficProxy({
      fetchImpl: async (url, options) => {
        calls += 1;
        upstreamUrl = String(url);
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'manual');
        assert.ok(options.signal instanceof AbortSignal);
        return new Response(png, {
          headers: { 'Content-Type': 'image/png' },
        });
      },
    }),
  );

  const first = response();
  await handler(request('/jams/8/154/80.png'), first);
  assert.equal(first.status, 200);
  assert.equal(first.headers['Content-Type'], 'image/png');
  assert.equal(first.headers['x-quasar-cache'], 'MISS');
  assert.deepEqual(first.body, png);
  assert.match(upstreamUrl, /api\.1traffic\.ru\/v2\/tiles\/jams\/8\/154\/80\.png/);
  assert.match(upstreamUrl, /key=quasar-secret/);

  const second = response();
  await handler(request('/jams/8/154/80.png'), second);
  assert.equal(second.status, 200);
  assert.equal(second.headers['x-quasar-cache'], 'HIT');
  assert.deepEqual(second.body, png);
  assert.equal(calls, 1, 'a fresh tile is served from the five-minute cache');
});

test('Quasar proxy refuses cross-site browser tile requests before upstream fetch', async () => {
  process.env.QUASAR_API_KEY = 'quasar-secret';
  let calls = 0;
  const handler = middleware(
    quasarTrafficProxy({
      fetchImpl: async () => {
        calls += 1;
        return new Response(new Uint8Array([1]), {
          headers: { 'Content-Type': 'image/png' },
        });
      },
    }),
  );
  const res = response();
  await handler(
    request('/jams/8/154/80.png', { origin: 'https://attacker.example' }),
    res,
  );
  assert.equal(res.statusCode, 403);
  assert.equal(calls, 0);
});

test('Quasar proxy rejects non-PNG and oversized upstream tiles', async () => {
  process.env.QUASAR_API_KEY = 'quasar-secret';
  for (const upstream of [
    new Response('not an image', {
      headers: { 'Content-Type': 'text/html' },
    }),
    new Response(new Uint8Array(QUASAR_TRAFFIC_MAX_TILE_BYTES + 1), {
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(QUASAR_TRAFFIC_MAX_TILE_BYTES + 1),
      },
    }),
  ]) {
    const handler = middleware(
      quasarTrafficProxy({ fetchImpl: async () => upstream }),
    );
    const res = response();
    await handler(request('/jams/8/154/80.png'), res);
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.body), { error: 'upstream_unavailable' });
  }
});
