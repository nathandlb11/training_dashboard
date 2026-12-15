/**
 * Générateur de parcours vélo en boucle (onglet Carte) : modèle puissance / durée, tracé de boucles
 * candidates, mesure et notation des itinéraires, export GPX.
 * Module UMD : require() côté serveur et tests, window.RouteCalc côté navigateur (/vendor/routeCalc.js).
 * Le calcul d'itinéraire lui-même (réseau routier) est fourni par l'appelant : voir `generate`.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RouteCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Puissance <-> durée ──────────────────────────────────────
  // Bilan d'énergie sur la sortie entière : puissance moyenne × temps = roulement + montée + air.
  // CLIMB_LOSS : part de l'énergie de montée perdue (le reste est récupéré en descente).
  // Le biais propre à l'athlète (vent, relances, position) est absorbé par `timeFactor`, calé sur
  // ses sorties avec capteur : ~3 % d'erreur moyenne sur la durée.
  const G = 9.81;
  const BIKE_KG = 9;
  const CLIMB_LOSS = 0.8;
  const CDA = 0.4;
  const HALF_RHO = 0.6;
  const EFFICIENCY = 0.97;
  const DEFAULT_TIME_FACTOR = 0.95;

  const BIKES = {
    lowtraffic: { profile: 'fastbike-lowtraffic', crr: 0.005 },
    road: { profile: 'fastbike', crr: 0.005 },
    gravel: { profile: 'gravel', crr: 0.009 },
    mtb: { profile: 'mtb', crr: 0.015 },
  };

  /** Puissance moyenne (W) pour parcourir `dist` m et `ascent` m de D+ en `seconds`. */
  function powerFor(dist, ascent, seconds, { weight = 75, crr = 0.005, timeFactor = DEFAULT_TIME_FACTOR } = {}) {
    const t = seconds / timeFactor;
    const v = dist / t;
    const mg = (weight + BIKE_KG) * G;
    return (crr * mg * dist + CLIMB_LOSS * mg * ascent + HALF_RHO * CDA * v * v * dist) / t / EFFICIENCY;
  }

  /** Durée (s) à puissance moyenne donnée : inverse de powerFor, strictement monotone. */
  function durationFor(dist, ascent, power, opts) {
    if (!(dist > 0)) return 0;
    let lo = dist / 25; // 90 km/h
    let hi = dist / 0.5;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (powerFor(dist, ascent, mid, opts) > power) lo = mid;
      else hi = mid;
    }
    return hi;
  }

  /** Distance (m) tenable pendant `seconds`, avec un D+ fixe ou proportionnel à la distance. */
  function distanceFor(seconds, power, { ascent = null, ascentPerKm = 15 }, opts) {
    let lo = 0;
    let hi = 500000;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      const up = ascent != null ? ascent : (mid / 1000) * ascentPerKm;
      if (durationFor(mid, up, power, opts) < seconds) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  const median = (values) => {
    const s = [...values].sort((a, b) => a - b);
    if (!s.length) return null;
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  /** Cale le modèle sur des sorties { dist, ascent, time, power, np, weight }. */
  function calibrate(rides) {
    const ok = rides.filter((r) => r.power > 60 && r.dist > 15000 && r.time > 1800);
    const factor = median(ok.map((r) => r.time / durationFor(r.dist, r.ascent || 0, r.power, { weight: r.weight || undefined, timeFactor: 1 })));
    return {
      rides: ok.length,
      timeFactor: ok.length >= 3 ? Math.min(1.4, Math.max(0.7, factor)) : DEFAULT_TIME_FACTOR,
      power: ok.length ? Math.round(median(ok.map((r) => r.power))) : null,
      npRatio: median(ok.filter((r) => r.np > 0).map((r) => r.np / r.power)) || 1.12,
    };
  }

  // ── Géométrie ────────────────────────────────────────────────
  const M_PER_DEG = 111320;
  const rad = (d) => (d * Math.PI) / 180;
  const metres = (a, b) => Math.hypot((b[1] - a[1]) * M_PER_DEG, (b[0] - a[0]) * M_PER_DEG * Math.cos(rad((a[1] + b[1]) / 2)));
  /** Point [lng, lat] à `dist` m dans la direction `bearing` (0 = nord, 90 = est). */
  const project = (p, bearing, dist) => [
    p[0] + (dist * Math.sin(rad(bearing))) / (M_PER_DEG * Math.cos(rad(p[1]))),
    p[1] + (dist * Math.cos(rad(bearing))) / M_PER_DEG,
  ];

  /** Index des routes déjà empruntées : cellule de ~35 m -> { n: nb de sorties, p: [lng, lat] }. */
  class KnownRoads {
    constructor(lat) {
      this.dy = 35 / M_PER_DEG;
      this.dx = 35 / (M_PER_DEG * Math.cos(rad(lat)));
      this.cells = new Map();
    }

    key(ix, iy) {
      return ix * 16777216 + iy;
    }

    cell(p) {
      return [Math.floor((p[0] + 180) / this.dx), Math.floor((p[1] + 90) / this.dy)];
    }

    /** Ajoute une sortie (liste de segments de points [lng, lat]) ; chaque cellule compte une fois. */
    add(segments) {
      const seen = new Set();
      for (const seg of segments) {
        for (let i = 1; i < seg.length; i++) {
          const [a, b] = [seg[i - 1], seg[i]];
          const steps = Math.max(1, Math.ceil(metres(a, b) / 20));
          for (let s = 0; s <= steps; s++) {
            const p = [a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps];
            const k = this.key(...this.cell(p));
            if (seen.has(k)) continue;
            seen.add(k);
            const c = this.cells.get(k);
            if (c) c.n++;
            else this.cells.set(k, { n: 1, p });
          }
        }
      }
    }

    /** Une sortie est-elle passée ici ? (tolère l'imprécision du GPS : cellules voisines comprises) */
    has(p) {
      const [x, y] = this.cell(p);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) if (this.cells.has(this.key(x + i, y + j))) return true;
      return false;
    }

    /** Meilleur point connu autour de `p` : fréquenté et proche. null si rien dans le rayon. */
    best(p, radius) {
      let best = null;
      let bestScore = -Infinity;
      for (const c of this.cells.values()) {
        const d = metres(p, c.p);
        if (d > radius) continue;
        const score = Math.min(c.n, 5) * 0.12 - d / radius;
        if (score > bestScore) {
          bestScore = score;
          best = c.p;
        }
      }
      return best;
    }
  }

  /** Points de passage d'une boucle circulaire partant de `start` vers `shape.bearing`. */
  function loopWaypoints(start, radius, shape, mode, known) {
    const center = project(start, shape.bearing, radius);
    const count = mode === 'known' ? 5 : 3;
    const points = [];
    for (let k = 1; k <= count; k++) {
      const angle = shape.bearing + 180 + (shape.clockwise ? 1 : -1) * ((360 / (count + 1)) * k);
      const ideal = project(center, angle, radius * (shape.stretch || 1));
      if (mode === 'known' && known) {
        const p = known.best(ideal, radius * 0.5);
        if (p && !points.some((q) => metres(p, q) < radius * 0.15)) points.push(p);
        else if (!p) points.push(ideal);
      } else if (mode === 'new' && known && known.has(ideal)) {
        // Décale le point vers une route inconnue proche
        const alt = [0, 60, 120, 180, 240, 300].map((b) => project(ideal, b, Math.min(1500, radius * 0.25))).find((p) => !known.has(p));
        points.push(alt || ideal);
      } else points.push(ideal);
    }
    return [start, ...points, start];
  }

  /** Retire les allers-retours : impasses où le point de passage oblige à revenir sur ses pas. */
  function removeSpurs(coords) {
    const same = (a, b) => a[0] === b[0] && a[1] === b[1];
    const out = [];
    for (const p of coords) {
      if (out.length && same(out[out.length - 1], p)) continue;
      if (out.length > 1 && same(out[out.length - 2], p)) out.pop();
      else out.push(p);
    }
    return out;
  }

  /** D+ filtré : les oscillations de moins de `threshold` m (bruit du relief numérique) sont ignorées. */
  function ascentOf(coords, threshold = 10) {
    let up = 0;
    let dir = 0;
    let min = null;
    let max = null;
    for (const c of coords) {
      const e = c[2];
      if (!Number.isFinite(e)) continue;
      if (min === null) { min = max = e; continue; }
      if (dir >= 0) {
        if (e > max) max = e;
        if (dir === 0 && max - min > threshold) dir = 1;
        if (dir === 1 && max - e > threshold) { up += max - min; dir = -1; min = e; }
        if (dir === 0 && max - e > threshold) { dir = -1; min = e; }
        if (dir === 0 && e < min) min = e;
      } else {
        if (e < min) min = e;
        if (e - min > threshold) { dir = 1; max = e; }
      }
    }
    return dir === 1 ? up + max - min : up;
  }

  /** Mesures d'un itinéraire : distance, D+, part de routes connues, part parcourue deux fois. */
  function measure(coords, known) {
    let dist = 0;
    let repeated = 0;
    let knownDist = 0;
    const edges = new Set();
    for (let i = 1; i < coords.length; i++) {
      const [a, b] = [coords[i - 1], coords[i]];
      const d = metres(a, b);
      dist += d;
      const ka = `${a[0]},${a[1]}`;
      const kb = `${b[0]},${b[1]}`;
      const k = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (edges.has(k)) repeated += d;
      edges.add(k);
      if (known) {
        const steps = Math.max(1, Math.ceil(d / 40));
        for (let s = 0; s < steps; s++) {
          const t = (s + 0.5) / steps;
          if (known.has([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])) knownDist += d / steps;
        }
      }
    }
    return { dist, ascent: ascentOf(coords), repeated: dist ? repeated / dist : 0, known: known && dist ? knownDist / dist : null };
  }

  const PAVED = /surface=(asphalt|paved|concrete|paving_stones|sett|cobblestone|chipseal)/;
  const UNPAVED = /surface=(unpaved|gravel|fine_gravel|dirt|ground|earth|grass|compacted|pebblestone|sand|mud|rock|wood)/;
  /** Part non revêtue (0..1) d'après les étiquettes OpenStreetMap renvoyées par BRouter. */
  function unpavedShare(messages) {
    if (!Array.isArray(messages) || messages.length < 2) return null;
    const iDist = messages[0].indexOf('Distance');
    const iTags = messages[0].indexOf('WayTags');
    if (iDist < 0 || iTags < 0) return null;
    let total = 0;
    let off = 0;
    for (const m of messages.slice(1)) {
      const d = Number(m[iDist]) || 0;
      const tags = m[iTags] || '';
      total += d;
      if (UNPAVED.test(tags) || (/highway=(track|path)/.test(tags) && !PAVED.test(tags))) off += d;
    }
    return total ? off / total : null;
  }

  // ── Génération ───────────────────────────────────────────────
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ROAD_FACTOR = 7.6; // longueur par la route / rayon de la boucle (valeur de départ, corrigée ensuite)
  const CONCURRENCY = 2; // BRouter est un service public gratuit : on reste léger

  /**
   * Cherche des boucles au départ de `start` ([lng, lat]).
   * request : { distance?, duration?, ascent?, power?, mode: 'known'|'any'|'new', bike, bearing? }
   *   (m, s, m, W). Distance + durée ensemble : la distance dimensionne, la puissance s'en déduit.
   * ctx : { route(points, profile) -> { coords, messages }, known, rider: { weight, timeFactor },
   *         onProgress(done, total), random }
   * Renvoie au plus 3 parcours distincts, du meilleur au moins bon.
   */
  async function generate(start, request, ctx) {
    const { distance, duration, ascent, mode = 'any', bearing = null } = request;
    if (!(distance > 0) && !(duration > 0)) throw new Error('Indique au moins une distance ou une durée.');
    const bike = BIKES[request.bike] || BIKES.lowtraffic;
    const opts = { weight: ctx.rider.weight || undefined, timeFactor: ctx.rider.timeFactor, crr: bike.crr };
    const power = request.power;
    const byTime = !(distance > 0);
    if (byTime && !(power > 0)) throw new Error('Indique une puissance moyenne pour viser une durée.');
    const random = ctx.random || Math.random;
    const size = byTime ? distanceFor(duration, power, { ascent: ascent > 0 ? ascent : null }, opts) : distance;
    if (size < 3000) throw new Error('Parcours trop court : vise au moins 3 km.');
    if (size > 300000) throw new Error('Parcours trop long : vise moins de 300 km.');

    const results = [];
    let lastError = null;
    let stopped = false; // service saturé : on s'arrête avec les parcours déjà trouvés
    let done = 0;
    let total = 0;

    /** Écart relatif signé entre le parcours et la cible de taille (durée ou distance). */
    const sizeError = (m) => (byTime ? m.duration / duration - 1 : m.dist / distance - 1);

    function score(m) {
      let s = Math.abs(sizeError(m)) * 3 + m.repeated * 1.5;
      if (ascent > 0) s += Math.min(1.5, Math.abs(m.ascent / ascent - 1)) * 1.5;
      if (mode === 'known' && m.known != null) s += (1 - m.known) * 1.6;
      if (mode === 'new' && m.known != null) s += m.known * 1.6;
      if ((request.bike === 'road' || request.bike === 'lowtraffic') && m.unpaved) s += m.unpaved * 2;
      return s;
    }

    async function evaluate({ shape, radius }) {
      try {
        const points = loopWaypoints(start, radius, shape, mode, ctx.known);
        const { coords: raw, messages } = await ctx.route(points, bike.profile);
        const coords = removeSpurs(raw);
        const m = measure(coords, ctx.known);
        if (m.dist < size * 0.2) return;
        m.duration = power > 0 ? durationFor(m.dist, m.ascent, power, opts) : null;
        if (!byTime && duration > 0) {
          m.duration = duration;
          m.power = powerFor(m.dist, m.ascent, duration, opts);
        } else m.power = power || null;
        m.unpaved = unpavedShare(messages);
        results.push({ ...m, coords, shape, radius, score: score(m) });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (e.fatal) stopped = true;
        lastError = e; // point hors réseau (mer, montagne…) : candidat ignoré
      } finally {
        done++;
        if (ctx.onProgress) ctx.onProgress(done, total);
      }
    }

    async function run(candidates) {
      total += candidates.length;
      const queue = [...candidates];
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        while (queue.length && !stopped) await evaluate(queue.shift());
      }));
      results.sort((a, b) => a.score - b.score);
    }

    /**
     * Même boucle, rayon corrigé de l'écart à la cible : interpolé entre un essai trop court et un
     * essai trop long s'ils existent, sinon mis à l'échelle (plus fort si ce rayon a déjà été essayé).
     */
    function resized(r) {
      const tries = results.filter((x) => x.shape === r.shape);
      const under = tries.filter((x) => sizeError(x) < 0).sort((a, b) => sizeError(b) - sizeError(a))[0];
      const over = tries.filter((x) => sizeError(x) >= 0).sort((a, b) => sizeError(a) - sizeError(b))[0];
      if (under && over) {
        const t = -sizeError(under) / (sizeError(over) - sizeError(under));
        return { shape: r.shape, radius: under.radius + (over.radius - under.radius) * clamp(t, 0.15, 0.85) };
      }
      const k = clamp(1 / (1 + sizeError(r)), 0.5, 1.8);
      let radius = r.radius * k;
      for (let i = 0; i < 3 && tries.some((x) => Math.abs(x.radius / radius - 1) < 0.02); i++) radius *= k;
      return { shape: r.shape, radius };
    }
    /** Meilleur résultat de chaque direction. */
    const bestByShape = () => {
      const seen = new Set();
      return results.filter((r) => !seen.has(r.shape) && seen.add(r.shape));
    };

    // 1. Exploration : plusieurs directions (tout autour, ou autour de la direction demandée).
    const offset = random() * 60;
    const bearings = bearing == null ? [0, 60, 120, 180, 240, 300].map((b) => b + offset) : [-40, -20, 0, 20, 40].map((b) => b + bearing);
    const radius = size / ROAD_FACTOR;
    await run(bearings.map((b) => ({ radius, shape: { bearing: b, clockwise: random() < 0.5 } })));
    if (!results.length) throw lastError || new Error('Aucun itinéraire trouvé depuis ce départ.');

    // 2. Mise à la bonne taille. Le D+ au km dépend surtout de la direction : on garde les meilleures.
    const potential = (r) => {
      const k = size / r.dist;
      return score({ ...r, dist: r.dist * k, ascent: r.ascent * k, duration: byTime ? duration : r.duration });
    };
    const explored = bestByShape().sort((a, b) => potential(a) - potential(b));
    await run(explored.slice(0, 4).map(resized));

    // 3. Variantes autour des deux meilleures (angle, forme), utiles surtout pour approcher le D+.
    const top = bestByShape().slice(0, 2);
    await run(top.flatMap((r) => [-1, 1].map((side) => ({
      radius: resized(r).radius,
      shape: { bearing: r.shape.bearing + side * (12 + random() * 10), clockwise: r.shape.clockwise, stretch: 0.85 + random() * 0.3 },
    }))));

    // 4. Dernières corrections de taille des meilleures encore à plus de 4 % de la cible.
    for (const n of [4, 3]) await run(bestByShape().slice(0, n).filter((r) => Math.abs(sizeError(r)) > 0.04).map(resized));

    // Trois propositions réellement différentes : moins de 60 % de tracé commun.
    const picked = [];
    for (const r of bestByShape()) {
      const grid = new KnownRoads(start[1]);
      grid.add([r.coords]);
      if (picked.every((p) => measure(p.coords, grid).known < 0.6)) picked.push(r);
      if (picked.length === 3) break;
    }
    return picked;
  }

  // ── Export ───────────────────────────────────────────────────
  const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

  function toGpx(name, coords) {
    const pts = coords
      .map(([lng, lat, ele]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}">${Number.isFinite(ele) ? `<ele>${ele.toFixed(1)}</ele>` : ''}</trkpt>`)
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Training Load Dashboard" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${xml(name)}</name>
    <copyright author="OpenStreetMap contributors"><license>https://www.openstreetmap.org/copyright</license></copyright>
  </metadata>
  <trk>
    <name>${xml(name)}</name>
    <type>cycling</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
  }

  return { BIKES, KnownRoads, powerFor, durationFor, distanceFor, calibrate, loopWaypoints, removeSpurs, ascentOf, measure, unpavedShare, generate, toGpx, metres, median };
});
