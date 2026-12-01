import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_QUASAR_FLOW_SEGMENTS,
  quasarFlowSegments,
  quasarTrafficLevel,
  quasarTrafficLevels,
  sampleQuasarTrafficSegments,
} from './quasarTrafficFlow.js';

test('samples one representative segment per road and ignores malformed geometry', () => {
  const sampled = sampleQuasarTrafficSegments([
    { key: 'road-a', coords: [[37, 55], [37.0005, 55], [37.002, 55]] },
    { key: 'bad', coords: [[37, 55], [NaN, 55]] },
    { key: 'short', coords: [[37, 55], [37.00001, 55]] },
  ]);
  assert.equal(sampled.length, 1);
  assert.equal(sampled[0].roadKey, 'road-a');
  assert.deepEqual(sampled[0].start, { lat: 55, lon: 37.0005 });
  assert.deepEqual(sampled[0].end, { lat: 55, lon: 37.002 });
});

test('sample limit is bounded by the provider 50-point matrix contract', () => {
  const roads = Array.from({ length: 60 }, (_, i) => ({
    key: \`road-\${i}\`,
    coords: [[37 + i * 0.001, 55], [37.001 + i * 0.001, 55]],
  }));
  assert.equal(MAX_QUASAR_FLOW_SEGMENTS, 25);
  assert.equal(sampleQuasarTrafficSegments(roads, 100).length, 25);
  assert.equal(sampleQuasarTrafficSegments(roads, 7).length, 7);
  assert.equal(sampleQuasarTrafficSegments(roads, 0).length, 0);
});

test('sampling is deterministic and spreads across the viewport', () => {
  const roads = Array.from({ length: 10 }, (_, i) => ({
    key: \`road-\${i}\`,
    coords: [[37 + i * 0.001, 55], [37.001 + i * 0.001, 55]],
  }));
  const sampled = sampleQuasarTrafficSegments(roads, 3);
  assert.deepEqual(sampled.map((road) => road.roadKey), [
    'road-0',
    'road-3',
    'road-6',
  ]);
});

test('traffic level is the bounded live/free-flow speed ratio', () => {
  assert.equal(
    quasarTrafficLevel(
      { distance: 1, time: 120 },
      { distance: 1, time: 60 },
    ),
    0.5,
  );
  assert.equal(
    quasarTrafficLevel(
      { distance: 1, time: 1 },
      { distance: 1, time: 60 },
    ),
    1,
  );
  assert.equal(
    quasarTrafficLevel(
      { distance: 1, time: 600 },
      { distance: 1, time: 60 },
    ),
    0.05,
  );
});

test('invalid matrix values remain unknown instead of becoming free-flow', () => {
  assert.equal(quasarTrafficLevel(null, { distance: 1, time: 60 }), null);
  assert.equal(
    quasarTrafficLevel(
      { distance: 1, time: 0 },
      { distance: 1, time: 60 },
    ),
    null,
  );
});

test('matrix levels use matching diagonal cells and preserve missing samples', () => {
  const live = {
    sources_to_targets: [
      [
        { distance: 1, time: 120, from_index: 0, to_index: 0 },
        { distance: 3, time: 90, from_index: 0, to_index: 1 },
      ],
      [
        { distance: 3, time: 90, from_index: 1, to_index: 0 },
        { distance: 1, time: 180, from_index: 1, to_index: 1 },
      ],
    ],
  };
  const baseline = {
    sources_to_targets: [
      [
        { distance: 1, time: 60, from_index: 0, to_index: 0 },
        { distance: 3, time: 90, from_index: 0, to_index: 1 },
      ],
      [
        { distance: 3, time: 90, from_index: 1, to_index: 0 },
        { distance: 1, time: 60, from_index: 1, to_index: 1 },
      ],
    ],
  };
  assert.deepEqual(quasarTrafficLevels(live, baseline, 3), [0.5, 1 / 3, null]);
});

test('matrix sample count is validated', () => {
  assert.throws(() => quasarTrafficLevels({}, {}, 26), RangeError);
});


test('Quasar matrix snapshots become direct road-key flow matches', () => {
  const sampled = [{
    roadKey: 'road-1',
    start: { lat: 55, lon: 37 },
    end: { lat: 55.001, lon: 37.002 },
  }, {
    roadKey: 'road-2',
    start: { lat: 56, lon: 38 },
    end: { lat: 56.001, lon: 38.002 },
  }];
  const flows = quasarFlowSegments(sampled, {
    live: [
      { distance: 1, time: 120 },
      { distance: 2, time: 80 },
    ],
    baseline: [
      { distance: 1, time: 60 },
      { distance: 2, time: 40 },
    ],
  });
  assert.equal(flows.length, 2);
  assert.equal(flows[0].roadKey, 'road-1');
  assert.equal(flows[0].level, 0.5);
  assert.equal(flows[0].closure, false);
  assert.equal(flows[1].level, 0.5);
});

test('Quasar flow conversion omits samples with missing matrix cells', () => {
  const sampled = [{
    roadKey: 'road-1',
    start: { lat: 55, lon: 37 },
    end: { lat: 55.001, lon: 37.002 },
  }];
  assert.deepEqual(quasarFlowSegments(sampled, { live: [], baseline: [] }), []);
});


test('Quasar sampling excludes roads outside its Russian regional coverage window', () => {
  const roads = [
    { key: 'moscow', coords: [[37.61, 55.75], [37.62, 55.76]] },
    { key: 'amsterdam', coords: [[4.89, 52.37], [4.90, 52.38]] },
    { key: 'vladivostok', coords: [[131.88, 43.11], [131.89, 43.12]] },
  ];
  const sampled = sampleQuasarTrafficSegments(roads);
  assert.deepEqual(sampled.map(({ roadKey }) => roadKey), ['moscow', 'vladivostok']);
});


test('reverse one-way roads are sampled in their legal travel direction', () => {
  const [sampled] = sampleQuasarTrafficSegments([{
    key: 'reverse-oneway',
    oneway: -1,
    coords: [[37.61, 55.75], [37.62, 55.76]],
  }]);
  assert.deepEqual(sampled.start, { lat: 55.76, lon: 37.62 });
  assert.deepEqual(sampled.end, { lat: 55.75, lon: 37.61 });
});
