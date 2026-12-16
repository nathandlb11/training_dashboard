/**
 * Générateur de parcours en boucle, vélo, course et trail (onglet Carte) : modèles d'effort, boucles
 * candidates, mesure et notation des itinéraires, export GPX.
 * Module UMD : require() côté serveur et tests, window.RouteCalc côté navigateur (/vendor/routeCalc.js).
 * Le calcul d'itinéraire lui-même (réseau routier) est fourni par l'appelant : voir `generate`.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RouteCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Modèles d'effort ─────────────────────────────────────────
  // Formules générales, valables pour tout athlète : seuls le poids, la puissance et l'allure seuil
  // sont individuels. Aucun calage sur les sorties passées.
  //
  // Vélo : puissance × temps × rendement = roulement + montée + air (sans vent, position mains aux cocottes).
  // CLIMB_LOSS : part de l'énergie de montée non récupérée en descente (freinage, air).
  const G = 9.81;
  const BIKE_KG = 9; // vélo + équipement
  const CLIMB_LOSS = 0.8;
  const CDA = 0.35;
  const HALF_RHO = 0.6;
  const EFFICIENCY = 0.97;
  const DEFAULT_WEIGHT = 75;

  // Types de routes : profil BRouter (et ses réglages), coefficient de roulement, vitesse max en descente.
  // pavedOnly : revêtement garanti, aucun autre critère ne peut y déroger (profil public/brouter/road-paved.brf).
  const BIKES = {
    lowtraffic: { profile: 'road-paved', crr: 0.005, maxSpeed: 14, pavedOnly: true },
    road: { profile: 'road-paved', params: { consider_traffic: 0.1 }, crr: 0.005, maxSpeed: 14, pavedOnly: true },
    gravel: { profile: 'gravel', crr: 0.009, maxSpeed: 11 },
    mtb: { profile: 'mtb', crr: 0.015, maxSpeed: 9 },
  };
  // À pied : distance-effort = distance + coût × D+, parcourue à l'allure « à plat » de la zone.
  const FOOT = {
    run: { profile: 'hiking-mountain', params: { Offroad_factor: -2, SAC_scale_limit: 1, hiking_routes_preference: 0 }, paved: true },
    trail: { profile: 'hiking-mountain', params: { Offroad_factor: 1, SAC_scale_limit: 2 }, offroad: true },
  };
  /** Puissance moyenne (W) pour parcourir `dist` m et `ascent` m de D+ en `seconds`. */
  function powerFor(dist, ascent, seconds, { weight = DEFAULT_WEIGHT, crr = 0.005 } = {}) {
    const v = dist / seconds;
    const mg = (weight + BIKE_KG) * G;
    return (crr * mg * dist + CLIMB_LOSS * mg * ascent + HALF_RHO * CDA * v * v * dist) / seconds / EFFICIENCY;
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

  /**
   * Modèle d'effort vélo. `effort` = puissance (W).
   *   duration(dist, ascent, effort) : durée (s) ; effortFor(dist, ascent, secs) : inverse ;
   *   localSpeed(grade, effort) : vitesse instantanée (m/s) sur une pente, pour situer les intervalles.
   */
  function bikeModel({ weight, bike = 'lowtraffic', effort }) {
    const type = BIKES[bike] || BIKES.lowtraffic;
    const opts = { weight: weight || undefined, crr: type.crr };
    const mg = ((weight || DEFAULT_WEIGHT) + BIKE_KG) * G;
    return {
      type,
      effort,
      ascentPerKm: 15,
      duration: (dist, ascent, w = effort) => durationFor(dist, ascent, w, opts),
      effortFor: (dist, ascent, secs) => powerFor(dist, ascent, secs, opts),
      localSpeed(grade, w) {
        let lo = 0.8;
        let hi = type.maxSpeed;
        for (let i = 0; i < 24; i++) {
          const v = (lo + hi) / 2;
          if ((mg * (type.crr + grade) + HALF_RHO * CDA * v * v) * v < w * EFFICIENCY) lo = v;
          else hi = v;
        }
        return lo;
      },
    };
  }

  /**
   * Coût d'un mètre de D+ (en m de plat) selon le relief du parcours (D+ en m par km) : 4,5 sur
   * parcours courant (équation ACSM de la course, 0,9 / 0,2), puis progressif jusqu'à 10 en montagne,
   * où l'on marche (« km-effort » : 100 m de D+ = 1 km).
   */
  const climbCost = (ascentPerKm) => Math.min(10, Math.max(4.5, 4.5 + (ascentPerKm - 30) * 0.1));
  const effortDistance = (dist, ascent) => (dist > 0 ? dist + climbCost((ascent / dist) * 1000) * ascent : 0);

  /** Modèle d'effort à pied. `effort` = vitesse équivalente à plat (m/s). */
  function footModel({ sport = 'run', effort }) {
    const type = FOOT[sport];
    return {
      type,
      effort,
      ascentPerKm: sport === 'trail' ? 35 : 12,
      duration: (dist, ascent, v = effort) => effortDistance(dist, ascent) / v,
      effortFor: (dist, ascent, secs) => effortDistance(dist, ascent) / secs,
      localSpeed(grade, v) {
        // Descente : neutre jusqu'à 15 %, puis ralentie (freinage, technicité).
        const g = Math.max(-0.4, Math.min(0.45, grade));
        // Montée : sur une boucle, une pente g donne environ g / 2 de D+ par m.
        return v / (g >= 0 ? 1 + climbCost(g * 500) * g : 1 + 4 * Math.max(0, -g - 0.15));
      },
    };
  }

  /** Distance (m) couverte en `seconds`, avec un D+ fixe ou proportionnel à la distance. */
  function distanceFor(model, seconds, ascent = null) {
    let lo = 0;
    let hi = 500000;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      const up = ascent != null ? ascent : (mid / 1000) * model.ascentPerKm;
      if (model.duration(mid, up) < seconds) lo = mid;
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

  /**
   * Boucle passant par les points demandés (`vias`, dans l'ordre). Pour atteindre la distance visée,
   * l'étape `shape.leg` est déportée de `offset` m sur le côté `shape.side`.
   */
  function viaWaypoints(start, vias, offset, shape, mode, known) {
    const anchors = [start, ...vias, start];
    if (!(offset > 0)) return anchors;
    const a = anchors[shape.leg];
    const b = anchors[shape.leg + 1];
    const along = (Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]) * 180) / Math.PI;
    const width = Math.max(metres(a, b) / 2, offset * 0.8);
    const mid = project([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], along + 90 * shape.side, offset);
    const extra = [-0.5, 0.5].map((t) => {
      const p = project(mid, along, width * (t + (shape.skew || 0)));
      return (mode === 'known' && known && known.best(p, offset * 0.5)) || p;
    });
    return [...anchors.slice(0, shape.leg + 1), ...extra, ...anchors.slice(shape.leg + 1)];
  }

  /**
   * Retire les allers-retours : impasses où un point de passage calculé oblige à revenir sur ses pas.
   * `keep` : points demandés par l'utilisateur, conservés même au bout d'une impasse (un sommet).
   */
  function removeSpurs(coords, keep = []) {
    const same = (a, b) => a[0] === b[0] && a[1] === b[1];
    const tips = new Set(keep.map((k) => {
      let best = null;
      let min = Infinity;
      for (const c of coords) {
        const d = metres(k, c);
        if (d < min) { min = d; best = c; }
      }
      return best && `${best[0]},${best[1]}`;
    }));
    const out = [];
    for (const p of coords) {
      if (out.length && same(out[out.length - 1], p)) continue;
      const tip = out[out.length - 1];
      if (out.length > 1 && same(out[out.length - 2], p) && !tips.has(`${tip[0]},${tip[1]}`)) out.pop();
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
      if (UNPAVED.test(tags) || (/highway=(track|path|bridleway)/.test(tags) && !PAVED.test(tags))) off += d;
    }
    return total ? off / total : null;
  }

  // ── Génération ───────────────────────────────────────────────
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ROAD_FACTOR = 7.6; // longueur par la route / rayon de la boucle (valeur de départ, corrigée ensuite)
  const DETOUR_FACTOR = 2.7; // longueur ajoutée par la route / déport d'un détour
  const CONCURRENCY = 2; // BRouter est un service public gratuit : on reste léger

  /**
   * Suites de 3 ou 4 points, pris sur les itinéraires déjà explorés (donc d'altitude connue), dont le
   * dénivelé cumulé et la longueur estimés approchent les cibles. Renvoie les 4 meilleures suites.
   */
  function reliefLoops(start, results, size, ascent, random) {
    const samples = [];
    for (const r of results) {
      let since = Infinity;
      for (let i = 1; i < r.coords.length; i++) {
        since += metres(r.coords[i - 1], r.coords[i]);
        if (since < size / 60 || !Number.isFinite(r.coords[i][2])) continue;
        since = 0;
        if (metres(start, r.coords[i]) < size * 0.35) samples.push(r.coords[i]);
      }
    }
    if (samples.length < 4) return [];
    // Rapports constatés : longueur par la route / vol d'oiseau, et D+ réel / D+ entre points repères
    const ROUTE = 1.35;
    const UNDULATION = 1.2;
    const base = [...start, results[0].coords[0][2] || 0];
    const tries = [];
    for (let t = 0; t < 6000; t++) {
      const pts = Array.from({ length: 3 + (t % 2) }, () => samples[Math.floor(random() * samples.length)]);
      const path = [base, ...pts, base];
      let length = 0;
      let up = 0;
      let shortest = Infinity;
      for (let i = 1; i < path.length; i++) {
        const d = metres(path[i - 1], path[i]);
        shortest = Math.min(shortest, d);
        length += d;
        up += Math.max(0, path[i][2] - path[i - 1][2]);
      }
      if (shortest < size * 0.06) continue;
      tries.push({ pts, cost: Math.abs((length * ROUTE) / size - 1) + Math.abs((up * UNDULATION) / ascent - 1) });
    }
    tries.sort((a, b) => a.cost - b.cost);
    const picked = [];
    for (const { pts } of tries) {
      if (picked.every((q) => pts.filter((p) => q.some((x) => metres(p, x) < size * 0.04)).length < 2)) picked.push(pts);
      if (picked.length === 4) break;
    }
    return picked.map((pts) => pts.map((p) => [p[0], p[1]]));
  }

  /**
   * Cherche des boucles au départ de `start` ([lng, lat]).
   * request : { distance?, duration?, ascent?, mode: 'known'|'any'|'new', bearing?, vias? } (m, s, m).
   *   Distance + durée ensemble : la distance dimensionne, l'effort nécessaire s'en déduit.
   * ctx : { route(points, type) -> { coords, messages }, model (bikeModel / footModel), known,
   *         extraScore(coords, mesures) (ex. qualité du placement des intervalles),
   *         onProgress(done, total), random }
   * Renvoie au plus 3 parcours distincts, du meilleur au moins bon.
   */
  async function generate(start, request, ctx) {
    const { distance, duration, ascent, mode = 'any', bearing = null } = request;
    const { model } = ctx;
    const vias = request.vias || [];
    if (!(distance > 0) && !(duration > 0)) throw new Error('Indique au moins une distance ou une durée.');
    const byTime = !(distance > 0);
    if (byTime && !(model.effort > 0)) throw new Error("Indique une intensité pour viser une durée.");
    const random = ctx.random || Math.random;
    const size = byTime ? distanceFor(model, duration, ascent > 0 ? ascent : null) : distance;
    if (size < 1500) throw new Error('Parcours trop court : vise au moins 1,5 km.');
    if (size > 300000) throw new Error('Parcours trop long : vise moins de 300 km.');

    const results = [];
    let lastError = null;
    let stopped = false; // service saturé : on s'arrête avec les parcours déjà trouvés
    let done = 0;
    let total = 0;

    /** Écart relatif signé entre le parcours et la cible de taille (durée ou distance). */
    const sizeError = (m) => (byTime ? m.duration / duration - 1 : m.dist / distance - 1);

    function score(m) {
      // La durée ou la distance prime : au-delà de 8 % d'écart, la pénalité triple.
      const gap = Math.abs(sizeError(m));
      let s = gap * 3 + Math.max(0, gap - 0.08) * 6 + m.repeated * 1.5 + (m.extra || 0);
      if (ascent > 0) s += Math.min(1.5, Math.abs(m.ascent / ascent - 1)) * 1.5;
      if (mode === 'known' && m.known != null) s += (1 - m.known) * 1.6;
      if (mode === 'new' && m.known != null) s += m.known * 1.6;
      if (model.type.paved && m.unpaved) s += m.unpaved * 2;
      if (model.type.offroad && m.unpaved != null) s += (1 - m.unpaved) * 0.8;
      return s;
    }

    async function evaluate({ shape, radius }) {
      try {
        const points = shape.points
          ? [start, ...shape.points.map((p) => [start[0] + (p[0] - start[0]) * radius, start[1] + (p[1] - start[1]) * radius]), start]
          : vias.length
          ? viaWaypoints(start, vias, radius, shape, mode, ctx.known)
          : loopWaypoints(start, radius, shape, mode, ctx.known);
        const { coords: raw, messages } = await ctx.route(points, model.type);
        const unpaved = unpavedShare(messages);
        if (model.type.pavedOnly && unpaved !== 0) throw new Error('Aucun parcours entièrement revêtu trouvé avec ces critères.');
        const coords = removeSpurs(raw, vias);
        const m = measure(coords, ctx.known);
        if (m.dist < size * 0.2 && !vias.length) return;
        m.effort = model.effort || null;
        m.duration = m.effort ? model.duration(m.dist, m.ascent) : null;
        if (!byTime && duration > 0) {
          m.duration = duration;
          m.effort = model.effortFor(m.dist, m.ascent, duration);
        }
        m.unpaved = unpaved;
        if (ctx.extraScore) m.extra = ctx.extraScore(coords, m);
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
      // Avec des points imposés, seul le détour s'ajuste : correction additive et non proportionnelle.
      const next = (radius) => (vias.length ? Math.max(radius * 0.3, radius + (r.dist * (k - 1)) / DETOUR_FACTOR) : radius * k);
      let radius = next(r.radius);
      for (let i = 0; i < 3 && tries.some((x) => Math.abs(x.radius / radius - 1) < 0.02); i++) radius = next(radius);
      return { shape: r.shape, radius };
    }
    /** Meilleur résultat de chaque forme. */
    const bestByShape = () => {
      const seen = new Set();
      return results.filter((r) => !seen.has(r.shape) && seen.add(r.shape));
    };

    // 1. Exploration : plusieurs directions, ou plusieurs détours si des points sont imposés.
    if (vias.length) {
      await run([{ radius: 0, shape: {} }]);
      if (!results.length) throw lastError || new Error('Aucun itinéraire trouvé par ces points de passage.');
      const base = results[0];
      if (sizeError(base) > -0.05) return [base]; // les points imposés suffisent (ou dépassent la cible)
      results.length = 0;
      const missing = base.dist * (1 / (1 + sizeError(base)) - 1);
      const anchors = [start, ...vias, start];
      const legs = anchors.slice(1).map((p, i) => ({ leg: i, length: metres(anchors[i], p) })).sort((a, b) => b.length - a.length).slice(0, 3);
      await run(legs.flatMap(({ leg }) => [1, -1].map((side) => ({ radius: Math.max(200, missing / DETOUR_FACTOR), shape: { leg, side } }))));
      if (!results.length) return [base];
    } else {
      const offset = random() * 60;
      const bearings = bearing == null ? [0, 60, 120, 180, 240, 300].map((b) => b + offset) : [-40, -20, 0, 20, 40].map((b) => b + bearing);
      await run(bearings.map((b) => ({ radius: size / ROAD_FACTOR, shape: { bearing: b, clockwise: random() < 0.5 } })));
      if (!results.length) throw lastError || new Error('Aucun itinéraire trouvé depuis ce départ.');
    }

    // 2. Mise à la bonne taille. Le D+ au km dépend surtout de la direction : on garde les meilleures.
    const potential = (r) => {
      const k = 1 / (1 + sizeError(r));
      return score({ ...r, dist: r.dist * k, ascent: r.ascent * k, duration: byTime ? duration : r.duration });
    };
    const explored = bestByShape().sort((a, b) => potential(a) - potential(b));
    await run(explored.slice(0, 3).map(resized));

    // 3. Variantes. D+ encore loin de la cible : boucles reliant des points hauts et bas repérés pendant
    //    l'exploration ; sinon, variations d'angle et de forme autour des deux meilleures.
    const best = bestByShape()[0];
    const relief = ascent > 0 && !vias.length && Math.abs(best.ascent / ascent - 1) > 0.1
      ? reliefLoops(start, results, size, ascent, random)
      : [];
    if (relief.length) {
      const before = new Set(results);
      await run(relief.map((points) => ({ radius: 1, shape: { points } })));
      const fresh = results.filter((r) => !before.has(r)).sort((x, y) => potential(x) - potential(y));
      await run(fresh.slice(0, 2).map(resized));
    } else {
      const variant = (shape, side) => (vias.length
        ? { ...shape, skew: side * (0.2 + random() * 0.2) }
        : { bearing: shape.bearing + side * (12 + random() * 10), clockwise: shape.clockwise, stretch: 0.85 + random() * 0.3 });
      const top = bestByShape().slice(0, 2);
      await run(top.flatMap((r) => [-1, 1].map((side) => ({ radius: resized(r).radius, shape: variant(r.shape, side) }))));
    }

    // 4. Dernières corrections de taille des meilleures encore à plus de 4 % de la cible.
    for (const n of [3, 2]) await run(bestByShape().slice(0, n).filter((r) => Math.abs(sizeError(r)) > 0.04).map(resized));

    // Trois propositions réellement différentes (les points imposés créent forcément du tracé commun).
    const maxShared = vias.length ? 0.85 : 0.6;
    const picked = [];
    for (const r of bestByShape()) {
      const grid = new KnownRoads(start[1]);
      grid.add([r.coords]);
      if (picked.every((p) => measure(p.coords, grid).known < maxShared)) picked.push(r);
      if (picked.length === 3) break;
    }
    return picked;
  }

  // ── Export ───────────────────────────────────────────────────
  const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

  /** `marks` : repères facultatifs [{ at: [lng, lat], name }] (débuts et fins d'intervalles). */
  function toGpx(name, coords, { type = 'cycling', marks = [] } = {}) {
    const pts = coords
      .map(([lng, lat, ele]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}">${Number.isFinite(ele) ? `<ele>${ele.toFixed(1)}</ele>` : ''}</trkpt>`)
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Training Load Dashboard" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${xml(name)}</name>
    <copyright author="OpenStreetMap contributors"><license>https://www.openstreetmap.org/copyright</license></copyright>
  </metadata>${marks.map((m) => `\n  <wpt lat="${m.at[1].toFixed(6)}" lon="${m.at[0].toFixed(6)}"><name>${xml(m.name)}</name></wpt>`).join('')}
  <trk>
    <name>${xml(name)}</name>
    <type>${type}</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
  }

  return { BIKES, FOOT, KnownRoads, powerFor, durationFor, distanceFor, bikeModel, footModel, climbCost, loopWaypoints, viaWaypoints, removeSpurs, ascentOf, measure, unpavedShare, generate, toGpx, metres, median };
});
