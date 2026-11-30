import { RUSSIA_TRAFFIC_CREDIT } from '../../data/dataCredits.js';

export const RUSSIA_TRAFFIC_TILE_URL =
  '/api/quasar-traffic/jams/{z}/{x}/{y}.png';

/**
 * Create the optional Russia congestion overlay on the renderer's globe.
 * Quasar tiles are transparent PNGs in Web Mercator; the provider refreshes
 * the underlying congestion map every five minutes.
 */
export function createRussiaTrafficOverlay(globe) {
  if (typeof globe?.imagery?.add !== 'function') return null;
  const layer = globe.imagery.add({
    kind: 'xyz',
    url: RUSSIA_TRAFFIC_TILE_URL,
    tiling: 'webMercator',
    minLevel: 4,
    maxLevel: 17,
    maxConcurrentRequests: 1,
    credit: {
      text: 'Traffic congestion: Quasar (1Traffic)',
      href: 'https://1traffic.ru/',
      linkText: 'Quasar (1Traffic)',
    },
    shows: 'russia-traffic',
  });
  layer.alpha = 0.82;
  layer.drapeOn = 'all';
  layer.lit = false;
  layer.show = false;
  return layer;
}

export function setRussiaTrafficOverlayVisible(layer, visible) {
  if (!layer) return false;
  layer.show = Boolean(visible);
  return true;
}

export function removeRussiaTrafficOverlay(layer) {
  if (!layer) return false;
  layer.remove?.();
  return true;
}

export { RUSSIA_TRAFFIC_CREDIT };
