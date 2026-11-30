import { createApplicationTraffic } from '../app/layers/traffic.js';
import { createSourceSlot } from '../sources/sourceSlot.js';
import { createTrafficSource } from '../layers/traffic/source.js';
import {
  quasarFlowSegments,
  sampleQuasarTrafficSegments,
} from './quasarTrafficFlow.js';

const sourceSlot = createSourceSlot(
  createTrafficSource(),
  ['requestRoads', 'getStatus', 'fetchFlowForBounds'],
  'Traffic source',
  {
    getFlowSessionStats: () => ({ tilesFetched: 0 }),
    resetFlowTileCache: () => {},
    // Quasar's raster and matrix feeds are optional. The API key stays on
    // the local server; the browser only submits bounded road samples.
    getRussiaTrafficFlow: async (roads, { signal } = {}) => {
      const sampled = sampleQuasarTrafficSegments(roads);
      if (!sampled.length) return [];
      const response = await fetch('/api/quasar-traffic/flow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segments: sampled.map(({ start, end }) => ({ start, end })),
        }),
        signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(
          body?.error || `Quasar flow HTTP ${response.status}`,
        );
        error.status = response.status;
        error.code =
          body?.error === 'upstream_unavailable'
            ? 'QUASAR_UPSTREAM_UNAVAILABLE'
            : body?.error === 'no_key'
              ? 'QUASAR_NO_KEY'
              : body?.error || null;
        throw error;
      }
      return quasarFlowSegments(sampled, body);
    },
    getRussiaTrafficStatus: async ({ signal } = {}) => {
      const response = await fetch('/api/quasar-traffic/status', { signal });
      const body = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(body?.error || `Quasar status HTTP ${response.status}`);
      return body;
    },
    // The layer reads stale cached tiles through this; a source without it
    // answers with fresh segments only.
    fetchFlowDetail: async (...args) => ({
      segments: await sourceSlot.source.fetchFlowForBounds(...args),
      stale: false,
      oldestTileAt: null,
    }),
  },
);
export const configureTrafficSource = sourceSlot.configure;
/** The source the traffic layer reads, as configured. */
export const trafficSource = sourceSlot.source;
const layer = createApplicationTraffic({
  source: sourceSlot.source,
});
export const getTrafficTimingDiagnostics = layer.getTrafficTimingDiagnostics;
export const deriveTrafficFlowError = layer.deriveTrafficFlowError;
export const trafficFeedPresentation = layer.trafficFeedPresentation;
export default layer;
