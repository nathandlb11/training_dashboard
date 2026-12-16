'use strict';

/**
 * Données de l'onglet Carte : liste des sorties extérieures avec GPS, et traces simplifiées.
 *
 * Une trace coûte un appel Intervals.icu. Elle est donc simplifiée, encodée (format « polyline »,
 * ~2 Ko par sortie) et conservée dans le cache persistant de zoneCache.js (fichier + Redis).
 */
const { fetchGpsActivities, fetchActivityTrack } = require('./intervalsApi');
const zoneCache = require('./zoneCache');

// Les sorties virtuelles (home trainer) sont absentes : leurs coordonnées sont celles d'un parcours fictif.
const SPORT_BY_TYPE = {
  Ride: 'ride', GravelRide: 'ride', MountainBikeRide: 'ride', EBikeRide: 'ride', EMountainBikeRide: 'ride',
  Run: 'run',
  TrailRun: 'trail',
};

const TRACK_VERSION = 'v1'; // à incrémenter si la simplification ou l'encodage change
const TOLERANCE_M = 4;
const GAP_M = 500; // au-delà, coupure de signal : on ne relie pas les deux points
const CONCURRENCY = 2; // l'API Intervals.icu limite le débit (HTTP 429)
const M_PER_DEG = 111320;

async function getHeatmapActivities(apiKey, athleteId) {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const list = await fetchGpsActivities(apiKey, '2000-01-01', tomorrow, athleteId);
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && SPORT_BY_TYPE[a.type] && !a.trainer && (a.stream_types || []).includes('latlng'))
    .map((a) => ({
      id: String(a.id),
      sport: SPORT_BY_TYPE[a.type],
      name: a.name || '',
      date: String(a.start_date_local || '').slice(0, 10),
      km: Math.round((a.distance || 0) / 100) / 10,
      up: Number.isFinite(a.total_elevation_gain) ? Math.round(a.total_elevation_gain) : null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** Douglas-Peucker itératif sur des points [lat, lng] (tolérance en mètres). */
function simplify(points, tolerance = TOLERANCE_M) {
  if (points.length < 3) return points;
  const kx = M_PER_DEG * Math.cos((points[0][0] * Math.PI) / 180);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = points[a][1] * kx;
    const ay = points[a][0] * M_PER_DEG;
    const dx = points[b][1] * kx - ax;
    const dy = points[b][0] * M_PER_DEG - ay;
    const len2 = dx * dx + dy * dy;
    let max = tolerance;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][1] * kx - ax;
      const py = points[i][0] * M_PER_DEG - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > max) { max = d; at = i; }
    }
    if (at > 0) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Flux bruts -> segments continus de points [lat, lng] valides. */
function toSegments(lat, lng) {
  const segments = [];
  let current = [];
  for (let i = 0; i < Math.min(lat.length, lng.length); i++) {
    const la = lat[i];
    const lo = lng[i];
    if (!Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) continue;
    const prev = current[current.length - 1];
    if (prev) {
      const d = Math.hypot((la - prev[0]) * M_PER_DEG, (lo - prev[1]) * M_PER_DEG * Math.cos((la * Math.PI) / 180));
      if (d > GAP_M) {
        segments.push(current);
        current = [];
      }
    }
    current.push([la, lo]);
  }
  segments.push(current);
  return segments.filter((s) => s.length > 1);
}

/** Encodage « polyline » de Google, précision 1e-5 (~1 m). */
function encodePolyline(points) {
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  const put = (delta) => {
    let v = delta < 0 ? ~(delta << 1) : delta << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [la, lo] of points) {
    const a = Math.round(la * 1e5);
    const b = Math.round(lo * 1e5);
    put(a - prevLat);
    put(b - prevLng);
    prevLat = a;
    prevLng = b;
  }
  return out;
}

/** Trace -> chaîne : un polyline par segment, séparés par une espace (absente de l'alphabet polyline). */
const encodeTrack = ({ lat, lng }) => toSegments(lat, lng).map((s) => encodePolyline(simplify(s))).join(' ');

/** Tracé d'une sortie avec altitude, un point tous les 10 m au moins : [[lng, lat, altitude?], ...]. */
async function getActivityRoute(apiKey, id) {
  const { lat, lng, ele } = await fetchActivityTrack(apiKey, id, { altitude: true });
  const coords = [];
  for (let i = 0; i < Math.min(lat.length, lng.length); i++) {
    const [la, lo] = [lat[i], lng[i]];
    if (!Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) continue;
    const prev = coords[coords.length - 1];
    if (prev && Math.hypot((la - prev[1]) * M_PER_DEG, (lo - prev[0]) * M_PER_DEG * Math.cos((la * Math.PI) / 180)) < 10) continue;
    coords.push(Number.isFinite(ele[i]) ? [lo, la, ele[i]] : [lo, la]);
  }
  return coords;
}

/** Traces encodées de plusieurs activités : { tracks: { id: chaîne }, failed: [ids] }. */
async function getHeatmapTracks(apiKey, ids) {
  const keyOf = (id) => zoneCache.cacheKey(apiKey, 'track', TRACK_VERSION, id);
  await zoneCache.prefetch(apiKey, ids.map(keyOf));
  const tracks = {};
  const failed = [];
  const queue = [];
  for (const id of ids) {
    const hit = zoneCache.get(keyOf(id));
    if (hit !== undefined) tracks[id] = hit;
    else queue.push(id);
  }
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      try {
        tracks[id] = encodeTrack(await fetchActivityTrack(apiKey, id));
        zoneCache.set(apiKey, keyOf(id), tracks[id]);
      } catch (e) {
        console.warn('[carte]', id, e.message);
        failed.push(id);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await zoneCache.flush(apiKey);
  return { tracks, failed };
}

module.exports = {
  getHeatmapActivities,
  getActivityRoute,
  getHeatmapTracks,
  simplify,
  toSegments,
  encodeTrack,
};
