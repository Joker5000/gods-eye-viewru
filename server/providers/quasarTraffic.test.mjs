import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUASAR_FLOW_MAX_SEGMENTS,
  QUASAR_TRAFFIC_MAX_TILE_BYTES,
  QUASAR_TRAFFIC_TILE_TTL_MS,
  quasarTrafficProxy,
} from './quasarTraffic.js';

const ENV = process.env.QUASAR_API_KEY;
const RPS = process.env.QUASAR_REQUESTS_PER_SECOND;

afterEach(() => {
  if (ENV === undefined) delete process.env.QUASAR_API_KEY;
  else process.env.QUASAR_API_KEY = ENV;
  if (RPS === undefined) delete process.env.QUASAR_REQUESTS_PER_SECOND;
  else process.env.QUASAR_REQUESTS_PER_SECOND = RPS;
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

function request(url, { method = 'GET', origin = 'http://localhost:4173', body = null } = {}) {
  const req = {
    method,
    url,
    headers: {
      host: 'localhost:4173',
      origin,
      'sec-fetch-site': 'same-origin',
    },
    socket: { encrypted: false },
  };
  if (body !== null) {
    req[Symbol.asyncIterator] = async function* () {
      yield Buffer.from(JSON.stringify(body));
    };
  }
  return req;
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


test(
  'Quasar matrix proxy validates bounded road samples and returns live plus baseline diagonals',
  async () => {
  process.env.QUASAR_API_KEY = 'quasar-secret';
  process.env.QUASAR_REQUESTS_PER_SECOND = '50';
  const calls = [];
  const handler = middleware(
    quasarTrafficProxy({
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), options });
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'manual');
        assert.ok(options.signal instanceof AbortSignal);
        const traffic = new URL(String(url)).searchParams.get('traffic');
        const body = JSON.parse(options.body);
        assert.equal(body.sources.length, 1);
        assert.equal(body.targets.length, 1);
        return new Response(
          JSON.stringify({
            sources_to_targets: [[{
              distance: 1.25,
              time: traffic === '1' ? 100 : 50,
              from_index: 0,
              to_index: 0,
            }]],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      },
    }),
  );
  const res = response();
  await handler(request('/flow', {
    method: 'POST',
    body: {
      segments: [{
        start: { lat: 55.75, lon: 37.61 },
        end: { lat: 55.751, lon: 37.612 },
      }],
    },
  }), res);
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.deepEqual(payload.live, [{
    distance: 1.25, time: 100, from_index: 0, to_index: 0,
  }]);
  assert.deepEqual(payload.baseline, [{
    distance: 1.25, time: 50, from_index: 0, to_index: 0,
  }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).searchParams.get('traffic')).sort(),
    ['0', '1'],
  );
  assert.ok(calls.every(({ url }) => url.includes('key=quasar-secret')));
  assert.ok(calls.every(({ options }) => JSON.parse(options.body).sources[0].lat === 55.75));
  assert.doesNotMatch(res.body, /quasar-secret/);

  const cached = response();
  await handler(request('/flow', {
    method: 'POST',
    body: {
      segments: [{
        start: { lat: 55.75, lon: 37.61 },
        end: { lat: 55.751, lon: 37.612 },
      }],
    },
  }), cached);
  assert.equal(cached.status, 200);
  assert.deepEqual(JSON.parse(cached.body), payload);
  assert.equal(calls.length, 2, 'identical matrix samples use the five-minute cache');
});

test('Quasar matrix proxy rejects malformed, out-of-range and oversized road samples', async () => {
  process.env.QUASAR_API_KEY = 'quasar-secret';
  const handler = middleware(quasarTrafficProxy({ fetchImpl: async () => {
    throw new Error('must not call upstream');
  } }));
  const cases = [
    { segments: [] },
    { segments: [{ start: { lat: 91, lon: 0 }, end: { lat: 0, lon: 0 } }] },
    { segments: [{ start: { lat: 0, lon: 0 }, end: { lat: 0, lon: Infinity } }] },
    { segments: Array.from({ length: QUASAR_FLOW_MAX_SEGMENTS + 1 }, () => ({
      start: { lat: 55, lon: 37 }, end: { lat: 55.001, lon: 37.001 },
    })) },
  ];
  for (const body of cases) {
    const res = response();
    await handler(request('/flow', { method: 'POST', body }), res);
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid_segments' });
  }
});

test('Quasar matrix proxy enforces same-site requests and key presence', async () => {
  let calls = 0;
  const handler = middleware(quasarTrafficProxy({ fetchImpl: async () => {
    calls++;
    throw new Error('must not call upstream');
  } }));
  process.env.QUASAR_API_KEY = 'quasar-secret';
  const body = { segments: [{
    start: { lat: 55, lon: 37 }, end: { lat: 55.001, lon: 37.001 },
  }] };
  let res = response();
  await handler(
    request('/flow', { method: 'POST', origin: 'https://attacker.example', body }),
    res,
  );
  assert.equal(res.statusCode, 403);
  assert.equal(calls, 0);

  delete process.env.QUASAR_API_KEY;
  res = response();
  await handler(request('/flow', { method: 'POST', body }), res);
  assert.equal(res.status, 503);
  assert.deepEqual(JSON.parse(res.body), { error: 'no_key' });
  assert.equal(calls, 0);
});
