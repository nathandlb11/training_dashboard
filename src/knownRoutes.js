/**
 * Recherche, parmi des parcours existants (bibliothèque, sorties passées), de ceux qui se rapprochent
 * le plus des critères du générateur, et raccord au point de départ voulu.
 * Module UMD (window.KnownRoutes). Coordonnées : [lng, lat] ou [lng, lat, altitude].
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./routeCalc'));
  else root.KnownRoutes = factory(root.RouteCalc);
})(typeof self !== 'undefined' ? self : this, function (R) {
  'use strict';

  const ROAD_RATIO = 1.35; // longueur par la route / vol d'oiseau, pour estimer un raccord
  const ON_ROUTE_M = 150; // départ considéré comme déjà sur le parcours
  const MAX_WAYPOINTS = 40;

  const lengthOf = (coords) => coords.reduce((sum, c, i) => (i ? sum + R.metres(coords[i - 1], c) : 0), 0);

  /** Point du tracé le plus proche de `p` : { d (m), i (début du segment), at (point interpolé) }. */
  function nearest(coords, p) {
    const kx = Math.cos((p[1] * Math.PI) / 180);
    let best = { d: Infinity };
    for (let i = 0; i < coords.length - 1; i++) {
      const [a, b] = [coords[i], coords[i + 1]];
      const [dx, dy] = [(b[0] - a[0]) * kx, b[1] - a[1]];
      const len = dx * dx + dy * dy;
      const t = len ? Math.min(1, Math.max(0, ((p[0] - a[0]) * kx * dx + (p[1] - a[1]) * dy) / len)) : 0;
      const at = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const d = R.metres(p, at);
      if (d < best.d) {
        if (Number.isFinite(a[2]) && Number.isFinite(b[2])) at.push(a[2] + (b[2] - a[2]) * t);
        best = { d, i, at };
      }
    }
    return best;
  }

  /**
   * Parcours vu depuis `start`. Boucle : tournée pour commencer et finir au point le plus proche du
   * départ. Aller simple : gardé tel quel, avec un raccord à chaque bout.
   * Renvoie { coords, loop, gaps: [m avant, m après] (vol d'oiseau, 0 = pas de raccord) }.
   */
  function fromStart(coords, start) {
    const [first, last] = [coords[0], coords[coords.length - 1]];
    const loop = R.metres(first, last) < Math.max(300, lengthOf(coords) * 0.03);
    const gapTo = (p) => {
      const d = R.metres(start, p);
      return d > ON_ROUTE_M ? d : 0;
    };
    if (!loop) return { coords, loop, gaps: [gapTo(first), gapTo(last)] };
    const { i, at } = nearest(coords, start);
    return { coords: [at, ...coords.slice(i + 1), ...coords.slice(0, i + 1), at], loop, gaps: [gapTo(at), gapTo(at)] };
  }

  const bearingTo = (a, b) => ((Math.atan2((b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]) * 180) / Math.PI + 360) % 360;

  /**
   * Écart aux critères (0 = parfait). route : { dist, ascent, added (m de raccord), coords, otherSport }.
   * request : { distance?, duration?, ascent?, bearing?, vias? } ; `model` : modèle d'effort.
   */
  function score(route, start, request, model) {
    const gap = Math.abs(sizeError(route, request, model));
    let s = gap * 3 + Math.max(0, gap - 0.08) * 6 + route.added / route.dist;
    if (request.ascent > 0) s += (route.ascent == null ? 0.5 : Math.min(1.5, Math.abs(route.ascent / request.ascent - 1))) * 1.5;
    if (request.bearing != null) {
      const n = route.coords.length;
      const center = [0, 1].map((k) => route.coords.reduce((sum, c) => sum + c[k], 0) / n);
      const turn = Math.abs(((bearingTo(start, center) - request.bearing + 540) % 360) - 180);
      s += (turn / 180) * 1.5;
    }
    for (const via of request.vias || []) s += Math.min(1, Math.max(0, nearest(route.coords, via).d - ON_ROUTE_M) / 3000);
    return s + (route.otherSport ? 0.3 : 0);
  }
  const sizeError = (route, { distance, duration }, model) => (distance > 0 ? route.dist / distance : model.duration(route.dist, route.ascent || 0) / duration) - 1;

  /**
   * Classe les candidats { coords, dist?, ascent?, otherSport?, ... } et écarte les doublons (même
   * boucle parcourue plusieurs fois). Renvoie au plus `limit` candidats, complétés de `laid` et `score`.
   */
  function rank(candidates, start, request, model, limit = 6) {
    const scored = [];
    for (const c of candidates) {
      if (c.coords.length < 2) continue;
      const laid = fromStart(c.coords, start);
      const own = lengthOf(c.coords);
      const added = (laid.gaps[0] + laid.gaps[1]) * ROAD_RATIO;
      if (own < 1000 || added > own) continue; // plus de trajet que de parcours
      const est = {
        coords: c.coords,
        dist: own + added,
        ascent: c.ascent == null ? null : c.ascent * (1 + added / own),
        added,
        otherSport: c.otherSport,
      };
      if (Math.abs(sizeError(est, request, model)) > 0.5) continue;
      scored.push({ ...c, laid, score: score(est, start, request, model) });
    }
    scored.sort((a, b) => a.score - b.score);
    const picked = [];
    for (const c of scored) {
      if (picked.every((p) => overlap(c.coords, p.coords) < 0.7)) picked.push(c);
      if (picked.length === limit) break;
    }
    return picked;
  }

  /** Part (0..1) de `a` qui suit le tracé `b`. */
  function overlap(a, b) {
    const grid = new R.KnownRoads(b[0][1]);
    grid.add([b]);
    return R.measure(a, grid).known;
  }

  /** Points de passage (40 au plus) qui font suivre ce tracé au calculateur d'itinéraires. */
  function waypoints({ coords, gaps }, start) {
    const gap = Math.max(800, lengthOf(coords) / (MAX_WAYPOINTS - 2));
    const out = [coords[0]];
    let run = 0;
    for (let i = 1; i < coords.length; i++) {
      const [a, b] = [coords[i - 1], coords[i]];
      const d = R.metres(a, b);
      let done = 0;
      while (run + (d - done) >= gap) {
        done += gap - run;
        run = 0;
        out.push([a[0] + ((b[0] - a[0]) * done) / d, a[1] + ((b[1] - a[1]) * done) / d]);
      }
      run += d - done;
    }
    if (run < gap / 2 && out.length > 1) out.pop();
    out.push(coords[coords.length - 1]);
    // Départ déjà sur le parcours : il remplace les extrémités.
    if (!gaps[0]) out.shift();
    if (!gaps[1]) out.pop();
    return [start, ...out, start].map((p) => [p[0], p[1]]);
  }

  /** Assemble raccord aller, parcours et raccord retour ; altitudes des raccords recalées sur le parcours. */
  function join(before, coords, after) {
    const shifted = (leg, joint, ref) => {
      const delta = Number.isFinite(joint[2]) && Number.isFinite(ref[2]) ? ref[2] - joint[2] : 0;
      return leg.map((c) => (Number.isFinite(c[2]) ? [c[0], c[1], c[2] + delta] : c));
    };
    return [
      ...(before ? shifted(before, before[before.length - 1], coords[0]) : []),
      ...coords,
      ...(after ? shifted(after, after[0], coords[coords.length - 1]) : []),
    ];
  }

  /** Longueur (m) des raccords dans le parcours final : du départ au tracé, puis du tracé au départ. */
  function addedLength(final, { coords, gaps }) {
    // Recherche limitée à 3 fois la distance à vol d'oiseau : une boucle repasse au même point à la fin.
    const reach = (list, p, gap) => {
      let run = 0;
      let best = { d: Infinity, run: 0 };
      for (let i = 0; i < list.length; i++) {
        if (i) run += R.metres(list[i - 1], list[i]);
        if (run > gap * 3 + 500) break;
        const d = R.metres(list[i], p);
        if (d < best.d) best = { d, run };
        if (best.d < 40 && d > 200) break;
      }
      return best.run;
    };
    return (gaps[0] ? reach(final, coords[0], gaps[0]) : 0) + (gaps[1] ? reach([...final].reverse(), coords[coords.length - 1], gaps[1]) : 0);
  }

  return { nearest, fromStart, score, rank, overlap, waypoints, join, addedLength, lengthOf, ON_ROUTE_M };
});
