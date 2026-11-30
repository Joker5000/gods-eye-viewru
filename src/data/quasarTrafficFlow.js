/**
 * Convert Quasar's traffic-aware distance matrix into the flow levels used by
 * the traffic animation. Quasar exposes matrix times rather than per-car GPS
 * positions; these levels are estimates for sampled road segments.
 *
 * @module data/quasarTrafficFlow
 */

export const MAX_QUASAR_FLOW_SEGMENTS = 25;
const EARTH_RADIUS_M = 6_371_000;
const MIN_SAMPLE_LENGTH_M = 20;

/** Haversine distance for an OSM [longitude, latitude] coordinate pair. */
function distanceMeters(a, b) {
  const toRad = (degrees) => (degrees * Math.PI) / 180;
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const dLat = lat2 - lat1;
  const dLon = toRad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Select one representative, longest segment from a parsed road. */
function representativeSegment(road) {
  const coords = road?.coords;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  let best = null;
  let bestLength = MIN_SAMPLE_LENGTH_M;
  for (let i = 0; i < coords.length - 1; i++) {
    const start = coords[i];
    const end = coords[i + 1];
    if (
      !Array.isArray(start) ||
      !Array.isArray(end) ||
      start.length < 2 ||
      end.length < 2 ||
      ![start[0], start[1], end[0], end[1]].every(Number.isFinite)
    )
      continue;
    const length = distanceMeters(start, end);
    if (length > bestLength) {
      bestLength = length;
      best = {
        start: { lat: start[1], lon: start[0] },
        end: { lat: end[1], lon: end[0] },
      };
    }
  }
  return best;
}

/**
 * Build a bounded, deterministic sample of road segments for Quasar's matrix
 * API. The provider allows at most 50 points per matrix request, so 25
 * start/end pairs is the hard ceiling.
 *
 * @param {Array<object>} roads Parsed traffic roads.
 * @param {number} [limit=25] Maximum number of sampled roads.
 */
export function sampleQuasarTrafficSegments(
  roads,
  limit = MAX_QUASAR_FLOW_SEGMENTS,
) {
  if (!Array.isArray(roads) || roads.length === 0) return [];
  const count = Number.isFinite(limit)
    ? Math.max(0, Math.min(MAX_QUASAR_FLOW_SEGMENTS, Math.floor(limit)))
    : MAX_QUASAR_FLOW_SEGMENTS;
  if (!count) return [];

  const candidates = [];
  const seen = new Set();
  for (const road of roads) {
    const segment = representativeSegment(road);
    if (!segment) continue;
    const directed =
      road.oneway === -1
        ? { start: segment.end, end: segment.start }
        : segment;
    // Quasar's live-jam coverage is focused on Russia and nearby territories.
    // Keep requests inside the documented regional footprint instead of
    // spending matrix quota on unrelated countries.
    const centerLat = (directed.start.lat + directed.end.lat) / 2;
    const centerLon = (directed.start.lon + directed.end.lon) / 2;
    if (centerLat < 41 || centerLat > 82 || centerLon < 19 || centerLon > 180)
      continue;
    const roadKey =
      typeof road.key === 'string' && road.key
        ? road.key
        : [directed.start.lon, directed.start.lat, directed.end.lon, directed.end.lat]
            .map((value) => value.toFixed(5))
            .join(',');
    if (seen.has(roadKey)) continue;
    seen.add(roadKey);
    candidates.push({ roadKey, ...directed });
  }
  if (candidates.length <= count) return candidates;

  // Evenly spread the sample over the current viewport instead of repeatedly
  // measuring only the first roads in the parser's priority order.
  const selected = [];
  for (let i = 0; i < count; i++) {
    const index = Math.floor((i * candidates.length) / count);
    selected.push(candidates[index]);
  }
  return selected;
}

/**
 * Convert a traffic-aware matrix cell and its traffic-free counterpart into
 * current/free-flow speed ratio. Null means the provider returned no usable
 * measurement; it must not be interpreted as free-flow.
 */
export function quasarTrafficLevel(live, baseline) {
  const liveDistance = Number(live?.distance);
  const liveTime = Number(live?.time);
  const baseDistance = Number(baseline?.distance);
  const baseTime = Number(baseline?.time);
  if (
    ![liveDistance, liveTime, baseDistance, baseTime].every(Number.isFinite) ||
    liveDistance <= 0 ||
    liveTime <= 0 ||
    baseDistance <= 0 ||
    baseTime <= 0
  )
    return null;
  const liveSpeed = liveDistance / liveTime;
  const baseSpeed = baseDistance / baseTime;
  if (!(liveSpeed > 0) || !(baseSpeed > 0)) return null;
  return Math.max(0.05, Math.min(1, liveSpeed / baseSpeed));
}

function matrixCell(matrix, index) {
  const rows = matrix?.sources_to_targets;
  const row = Array.isArray(rows) ? rows[index] : null;
  const cell = Array.isArray(row) ? row[index] : null;
  if (!cell || typeof cell !== 'object') return null;
  if (Number.isInteger(cell.from_index) && cell.from_index !== index)
    return null;
  if (Number.isInteger(cell.to_index) && cell.to_index !== index)
    return null;
  return cell;
}

/**
 * Match the diagonal cells of two Quasar matrices to the requested road order.
 * Invalid/missing cells remain null so the caller can keep those roads
 * simulated instead of fabricating a traffic state.
 */
export function quasarTrafficLevels(liveMatrix, baselineMatrix, count) {
  if (!Number.isInteger(count) || count < 0 || count > MAX_QUASAR_FLOW_SEGMENTS)
    throw new RangeError('Invalid Quasar traffic matrix sample count');
  return Array.from({ length: count }, (_, index) =>
    quasarTrafficLevel(
      matrixCell(liveMatrix, index),
      matrixCell(baselineMatrix, index),
    ),
  );
}


/**
 * Turn sampled OSM road segments and paired Quasar matrix cells into
 * direct road-key matches for the animated traffic layer.
 *
 * @param {Array<{roadKey:string,start:{lat:number,lon:number},end:{lat:number,lon:number}}>} sampled
 * @param {{live:Array,baseline:Array}} matrices
 * @returns {Array<{roadKey:string,level:number,closure:boolean}>}
 */
export function quasarFlowSegments(sampled, matrices) {
  if (!Array.isArray(sampled) || sampled.length === 0) return [];
  return sampled.flatMap((segment, index) => {
    const level = quasarTrafficLevel(
      matrices?.live?.[index],
      matrices?.baseline?.[index],
    );
    if (!Number.isFinite(level)) return [];
    return [{
      roadKey: segment.roadKey,
      level,
      closure: false,
    }];
  });
}
