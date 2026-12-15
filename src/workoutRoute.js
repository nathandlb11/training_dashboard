/**
 * Séance planifiée posée sur un parcours : où tombe chaque intervalle, et comment décaler les
 * intervalles vers un type de terrain (montée, plat, vallonné, descente).
 * Module UMD (window.WorkoutRoute). `effort` : W à vélo, m/s équivalents à plat à pied.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./routeCalc'));
  else root.WorkoutRoute = factory(root.RouteCalc);
})(typeof self !== 'undefined' ? self : this, function (RouteCalc) {
  'use strict';

  const GRID_M = 25;
  const SMOOTH_M = 75; // lissage de la pente : le relief numérique est bruité à petite échelle
  const TERRAINS = { climb: 'Montée', flat: 'Plat', rolling: 'Vallonné', descent: 'Descente' };

  const isWork = (step) => step.zone > 0;
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  /** Parcours rééchantillonné à pas constant : altitude, pente lissée et sommes cumulées par terrain. */
  function makeGrid(coords) {
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + RouteCalc.metres(coords[i - 1], coords[i]));
    const dist = cum[cum.length - 1];
    const n = Math.max(2, Math.ceil(dist / GRID_M) + 1);
    const step = dist / (n - 1);
    const at = [];
    const ele = [];
    let j = 0;
    let lastEle = (coords.find((c) => Number.isFinite(c[2])) || [0, 0, 0])[2];
    for (let i = 0; i < n; i++) {
      const x = i * step;
      while (j < coords.length - 2 && cum[j + 1] < x) j++;
      const [a, b] = [coords[j], coords[j + 1]];
      const t = clamp01((x - cum[j]) / (cum[j + 1] - cum[j] || 1));
      at.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      if (Number.isFinite(a[2]) && Number.isFinite(b[2])) lastEle = a[2] + (b[2] - a[2]) * t;
      ele.push(lastEle);
    }
    const w = Math.max(1, Math.round(SMOOTH_M / step));
    const grade = ele.map((_, i) => {
      const lo = Math.max(0, i - w);
      const hi = Math.min(n - 1, i + w);
      return (ele[hi] - ele[lo]) / ((hi - lo) * step);
    });
    const prefix = (f) => {
      const out = new Float64Array(n + 1);
      grade.forEach((g, i) => { out[i + 1] = out[i] + f(g); });
      return out;
    };
    return {
      n, step, dist, at, ele, grade,
      climb: prefix((g) => clamp01((g - 0.005) / 0.035)),
      descent: prefix((g) => clamp01((-g - 0.005) / 0.035)),
      flat: prefix((g) => clamp01((0.025 - Math.abs(g)) / 0.015)),
      up: prefix((g) => (g > 0.015 ? 1 : 0)),
      down: prefix((g) => (g < -0.015 ? 1 : 0)),
    };
  }

  /** Part (0..1) d'une portion [a, b] (indices) conforme au terrain voulu. */
  function quality(grid, a, b, terrain) {
    const n = b - a + 1;
    const share = (p) => (p[b + 1] - p[a]) / n;
    if (terrain === 'rolling') return clamp01(Math.min(share(grid.up), share(grid.down)) / 0.3);
    return share(grid[terrain]);
  }

  /** Terrain dominant d'une portion. */
  function terrainOf(grid, a, b) {
    const best = ['climb', 'descent', 'flat'].map((t) => [t, quality(grid, a, b, t)]).sort((x, y) => y[1] - x[1])[0];
    return best[1] >= 0.6 ? best[0] : quality(grid, a, b, 'rolling') >= 0.6 ? 'rolling' : best[0];
  }

  /** Intensité moyenne de la séance (pondérée par la durée). */
  function averageEffort(steps) {
    const secs = steps.reduce((s, x) => s + x.secs, 0);
    return secs ? steps.reduce((s, x) => s + x.effort * x.secs, 0) / secs : 0;
  }

  /**
   * Horloge du parcours : temps cumulé (s) à chaque point de la grille pour une intensité donnée.
   * Les vitesses locales sont recalées pour redonner la durée du modèle global à l'intensité moyenne.
   */
  function makeClock(grid, model, ascent, average) {
    const raw = (effort) => {
      const out = new Float64Array(grid.n);
      for (let i = 1; i < grid.n; i++) {
        out[i] = out[i - 1] + grid.step / model.localSpeed((grid.grade[i - 1] + grid.grade[i]) / 2, effort);
      }
      return out;
    };
    const scale = model.duration(grid.dist, ascent, average) / raw(average)[grid.n - 1];
    const cache = new Map();
    return (effort) => {
      const key = Math.round(effort * 100);
      if (!cache.has(key)) cache.set(key, raw(effort).map((t) => t * scale));
      return cache.get(key);
    };
  }

  /** Position (indice fractionnaire) atteinte en partant de `from` après `secs` ; au-delà : fin du parcours. */
  function advance(times, from, secs) {
    const i0 = Math.floor(from);
    const base = times[i0] + ((times[i0 + 1] ?? times[i0]) - times[i0]) * (from - i0);
    const goal = base + secs;
    const last = times.length - 1;
    if (goal >= times[last]) return last;
    let lo = i0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= goal) lo = mid;
      else hi = mid;
    }
    return Math.max(from, lo + (goal - times[lo]) / (times[hi] - times[lo] || 1));
  }
  const between = (times, a, b) => {
    const val = (x) => {
      const i = Math.floor(x);
      return times[i] + ((times[i + 1] ?? times[i]) - times[i]) * (x - i);
    };
    return val(b) - val(a);
  };

  /** Déroule les étapes sur le parcours ; la dernière étape facile absorbe l'écart de longueur. */
  function layout(grid, clock, steps) {
    const segments = [];
    let pos = 0;
    steps.forEach((step, i) => {
      const last = i === steps.length - 1 && !isWork(step);
      const to = last ? grid.n - 1 : advance(clock(step.effort), pos, step.secs);
      const secs = last ? between(clock(step.effort), pos, to) : step.secs;
      segments.push({ step, index: i, from: pos, to, secs });
      pos = to;
    });
    // Séance finissant par un intervalle : le reste du parcours se fait en EF
    if (pos < grid.n - 1.5) {
      const easy = steps.reduce((m, s) => (s.effort < m.effort ? s : m), steps[0]);
      segments.push({ step: { ...easy, zone: 0, label: 'Fin de parcours', target: null, extra: true }, index: -1, from: pos, to: grid.n - 1, secs: between(clock(easy.effort), pos, grid.n - 1) });
    }
    return segments;
  }

  /** Blocs : repos[0], travail[0], repos[1], …, travail[n-1], repos[n]. Les étapes dures consécutives restent collées. */
  function toBlocks(steps) {
    const rests = [[]];
    const works = [];
    steps.forEach((s, i) => {
      const prevWork = i > 0 && isWork(steps[i - 1]);
      if (isWork(s)) {
        if (prevWork) works[works.length - 1].push(s);
        else works.push([s]);
      } else {
        if (prevWork) rests.push([]);
        rests[rests.length - 1].push(s);
      }
    });
    if (rests.length === works.length) rests.push([]);
    return { rests, works };
  }
  const sum = (list) => list.reduce((s, x) => s + x.secs, 0);

  /**
   * Décale les intervalles vers `terrain` en jouant seulement sur l'échauffement, les récupérations et
   * le retour au calme. Ordre, durée et intensité des intervalles ne changent jamais.
   * Programmation dynamique sur la position de départ de chaque bloc. Renvoie les étapes ajustées,
   * ou null si la séance ne tient pas sur le parcours.
   */
  function place(grid, clock, steps, terrain) {
    const { rests, works } = toBlocks(steps);
    const n = works.length;
    if (!n) return null;
    const N = grid.n;
    const restClock = rests.map((r) => (r.length ? clock(averageEffort(r)) : null));
    const limits = rests.map((r, i) => {
      const t = sum(r);
      if (i === 0) return [t * 0.75, t * 1.5 + 300];
      if (i === n) return [Math.min(300, t * 0.5), Infinity];
      return [Math.max(Math.min(t, 20), t * 0.8), Math.min(t * 2 + 30, t + 300)];
    });
    const restCost = (i, secs) => {
      const t = sum(rests[i]);
      if (!t) return 0;
      return (i === 0 || i === n ? 0.2 : 0.35) * Math.abs(Math.log(Math.max(secs, 1) / t));
    };
    /** Fin (indice entier) du bloc i démarré à l'indice a ; -1 s'il ne tient pas. */
    const endOf = (i, a) => {
      let p = a;
      for (const s of works[i]) {
        p = advance(clock(s.effort), p, s.secs);
        if (p >= N - 1) return -1;
      }
      return Math.min(N - 1, Math.round(p));
    };

    let reach = new Map([[0, { value: 0, prev: null }]]); // fin du bloc précédent -> meilleur total
    for (let i = 0; i < n; i++) {
      const starts = new Map();
      for (const [end, state] of reach) {
        const times = restClock[i];
        if (!times) {
          const cur = starts.get(end);
          if (!cur || state.value > cur.value) starts.set(end, { value: state.value, prev: state });
          continue;
        }
        for (let a = Math.ceil(advance(times, end, limits[i][0])); a < N - 1; a++) {
          const secs = times[a] - times[end];
          if (secs > limits[i][1]) break;
          const value = state.value - restCost(i, secs);
          const cur = starts.get(a);
          if (!cur || value > cur.value) starts.set(a, { value, prev: state });
        }
      }
      const next = new Map();
      for (const [a, s] of starts) {
        const e = endOf(i, a);
        if (e < 0) continue;
        const value = s.value + quality(grid, a, e, terrain);
        const cur = next.get(e);
        if (!cur || value > cur.value) next.set(e, { value, prev: s.prev, start: a, end: e });
      }
      reach = next;
      if (!reach.size) return null;
    }
    let best = null;
    for (const [end, state] of reach) {
      const left = restClock[n] ? restClock[n][N - 1] - restClock[n][end] : 0;
      if (left < limits[n][0]) continue;
      const value = state.value - restCost(n, left);
      if (!best || value > best.value) best = { value, state };
    }
    if (!best) return null;

    const chosen = [];
    for (let s = best.state; s && s.start != null; s = s.prev) chosen.unshift(s);
    const out = [];
    let pos = 0;
    chosen.forEach((c, i) => {
      const nominal = sum(rests[i]);
      const secs = restClock[i] ? between(restClock[i], pos, c.start) : 0;
      for (const r of rests[i]) out.push({ ...r, planned: r.secs, secs: Math.max(5, Math.round((r.secs * secs) / nominal / 5) * 5) });
      for (const w of works[i]) out.push({ ...w, planned: w.secs });
      pos = c.end;
    });
    const nominal = sum(rests[n]);
    const left = restClock[n] ? between(restClock[n], pos, N - 1) : 0;
    for (const r of rests[n]) out.push({ ...r, planned: r.secs, secs: Math.max(5, Math.round((r.secs * left) / nominal / 5) * 5) });
    return out;
  }

  /**
   * Pose une séance sur un parcours. `terrain` null : durées prévues ; sinon intervalles décalés.
   * Renvoie { grid, steps, segments, intervals, quality, adjusted } — intervals : un par étape dure,
   * avec km de début / fin, pente moyenne et terrain.
   */
  function plan(coords, ascent, steps, model, terrain = null) {
    const grid = makeGrid(coords);
    const clock = makeClock(grid, model, ascent, averageEffort(steps));
    const moved = terrain ? place(grid, clock, steps, terrain) : null;
    const used = moved || steps;
    const segments = layout(grid, clock, used);
    let no = 0;
    const intervals = segments.filter((s) => isWork(s.step)).map((s) => {
      const a = Math.round(s.from);
      const b = Math.max(a + 1, Math.min(grid.n - 1, Math.round(s.to)));
      const complete = s.to < grid.n - 1 || s.index === steps.length - 1;
      return {
        no: ++no, step: s.step, secs: s.secs, from: s.from * grid.step, to: s.to * grid.step, at: grid.at[Math.min(a, grid.n - 1)], end: grid.at[b] || grid.at[grid.n - 1],
        grade: a < b && grid.ele[b] != null ? (grid.ele[b] - grid.ele[a]) / ((b - a) * grid.step) : 0,
        terrain: a < b && b < grid.n ? terrainOf(grid, a, b) : null,
        quality: terrain && b < grid.n ? quality(grid, a, b, terrain) : null,
        complete,
      };
    });
    return {
      grid, steps: used, segments, intervals,
      quality: terrain && intervals.length ? intervals.reduce((s, x) => s + (x.complete ? x.quality : 0), 0) / intervals.length : null,
      adjusted: Boolean(moved),
      failed: Boolean(terrain && intervals.length && !moved),
    };
  }

  /** 150 -> "2m30s", 3900 -> "1h5m" (syntaxe Intervals.icu). */
  function stepDuration(secs) {
    const s = Math.round(secs);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s % 60 ? `${s % 60}s` : ''}` || '0s';
  }

  /** Description Intervals.icu d'une séance ajustée (étapes déroulées) ; les notes d'origine sont gardées. */
  function toDescription(steps, original = '') {
    const notes = original.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('-') && !/\d+\s*x$/i.test(l));
    const lines = [];
    steps.filter((s) => !s.extra).forEach((s, i) => {
      if (i && isWork(s) && !isWork(steps[i - 1])) lines.push('');
      const size = s.distance ? `${Math.round(s.distance) / 1000}km` : stepDuration(s.secs);
      lines.push(`- ${[s.label, size, s.target].filter(Boolean).join(' ')}`);
    });
    return [...notes, ...(notes.length ? [''] : []), ...lines].join('\n');
  }

  return { TERRAINS, isWork, makeGrid, makeClock, quality, averageEffort, plan, toDescription, stepDuration };
});
