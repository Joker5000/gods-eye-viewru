import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RUSSIA_TRAFFIC_TILE_URL,
  createRussiaTrafficOverlay,
  removeRussiaTrafficOverlay,
  setRussiaTrafficOverlayVisible,
} from './russiaTraffic.js';

test('Russia traffic overlay uses Quasar PNG tiles and keeps the key server-side', () => {
  let spec;
  const handle = { show: false, remove() { this.removed = true; } };
  const globe = {
    imagery: {
      add(value) {
        spec = value;
        return handle;
      },
    },
  };
  const layer = createRussiaTrafficOverlay(globe);
  assert.equal(layer, handle);
  assert.equal(spec.kind, 'xyz');
  assert.equal(spec.url, RUSSIA_TRAFFIC_TILE_URL);
  assert.equal(spec.tiling, 'webMercator');
  assert.equal(spec.minLevel, 4);
  assert.equal(spec.maxLevel, 17);
  assert.equal(spec.maxConcurrentRequests, 1);
  assert.equal(spec.url.includes('key='), false);
  assert.equal(layer.alpha, 0.82);
  assert.equal(layer.drapeOn, 'all');
  assert.equal(layer.lit, false);
  assert.equal(layer.show, false);
});

test('Russia traffic overlay visibility and teardown are explicit', () => {
  const handle = { show: false, remove() { this.removed = true; } };
  assert.equal(setRussiaTrafficOverlayVisible(handle, true), true);
  assert.equal(handle.show, true);
  assert.equal(setRussiaTrafficOverlayVisible(handle, false), true);
  assert.equal(handle.show, false);
  assert.equal(removeRussiaTrafficOverlay(handle), true);
  assert.equal(handle.removed, true);
  assert.equal(setRussiaTrafficOverlayVisible(null, true), false);
  assert.equal(removeRussiaTrafficOverlay(null), false);
});

test('the overlay can be skipped by a renderer without imagery support', () => {
  assert.equal(createRussiaTrafficOverlay(null), null);
  assert.equal(createRussiaTrafficOverlay({ imagery: {} }), null);
});
