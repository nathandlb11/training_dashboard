/**
 * Relief d'un parcours : montées et descentes, classes de pente et répartition.
 * Module UMD (window.RouteClimbs). Travaille sur la grille à pas constant de WorkoutRoute.makeGrid.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RouteClimbs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BASE_GRADE = 0.02; // en dessous : plat
  /**
   * `tolerance` (m) : creux ou replat absorbé dans une même montée ; toujours inférieure à `minGain`,
   * ce qui garantit que montées et descentes ne se chevauchent pas. `classes` : bornes de pente (%).
   */
  const RULES = {
    bike: { tolerance: 15, minGain: 20, minLength: 300, classes: [2, 5, 8] },
    foot: { tolerance: 10, minGain: 15, minLength: 150, classes: [2, 8, 15] },
  };
  const rulesFor = (foot) => (foot ? RULES.foot : RULES.bike);

  /** Catégories usuelles (longueur en m × pente en %) : 8 000, 16 000, 32 000, 64 000, 80 000. */
  function categoryOf(length, grade) {
    const score = length * grade * 100;
    if (grade < 0.03 || score < 8000) return null;
    return score >= 80000 ? 'HC' : score >= 64000 ? '1' : score >= 32000 ? '2' : score >= 16000 ? '3' : '4';
  }

  /**
   * Portions où la pente dépasse durablement BASE_GRADE (sign = 1 : montées, -1 : descentes).
   * Sur le profil redressé e(x) - BASE_GRADE × x, une montée va d'un minimum à un maximum : les
   * approches plates sont ainsi exclues, et un creux ne coupe la montée que s'il dépasse la tolérance.
   */
  function runs(grid, sign, tolerance) {
    const y = grid.ele.map((e, i) => sign * e - BASE_GRADE * i * grid.step);
    const out = [];
    let lo = 0;
    let hi = 0;
    for (let i = 1; i < grid.n; i++) {
      if (y[i] > y[hi]) hi = i;
      if (y[hi] - y[i] > tolerance || y[i] < y[lo]) {
        if (hi > lo) out.push([lo, hi]);
        lo = hi = i;
      }
    }
    if (hi > lo) out.push([lo, hi]);
    return out;
  }

  /**
   * Montées et descentes dans l'ordre du parcours : { kind, no, a, b (indices), from, to, length, gain,
   * grade, maxGrade, category, secs }. `times` : temps cumulé (s) par point de la grille, facultatif.
   */
  function slopes(grid, { foot = false, times = null } = {}) {
    const rule = rulesFor(foot);
    const list = [];
    for (const [kind, sign] of [['climb', 1], ['descent', -1]]) {
      for (const [a, b] of runs(grid, sign, rule.tolerance)) {
        const length = (b - a) * grid.step;
        const gain = sign * (grid.ele[b] - grid.ele[a]);
        const grade = gain / length;
        if (gain < rule.minGain || length < rule.minLength || (grade < 0.03 && gain < 80)) continue;
        let maxGrade = 0;
        for (let i = a; i <= b; i++) maxGrade = Math.max(maxGrade, sign * grid.grade[i]);
        list.push({
          kind, a, b, length, gain, grade,
          maxGrade: Math.max(maxGrade, grade),
          from: a * grid.step,
          to: b * grid.step,
          category: kind === 'climb' && !foot ? categoryOf(length, grade) : null,
          secs: times ? times[b] - times[a] : null,
        });
      }
    }
    list.sort((x, y) => x.a - y.a);
    const count = { climb: 0, descent: 0 };
    for (const x of list) x.no = ++count[x.kind];
    return list;
  }

  /** Classe d'une pente : 0 = plat, 1 à 3 = montée, -1 à -3 = descente. */
  function classOf(grade, foot) {
    const g = Math.abs(grade) * 100;
    const level = rulesFor(foot).classes.filter((x) => g >= x).length;
    return grade < 0 ? -level || 0 : level;
  }

  /** Distance (m) par classe de pente, de -3 à 3. */
  function split(grid, foot) {
    const out = new Map([-3, -2, -1, 0, 1, 2, 3].map((k) => [k, 0]));
    for (let i = 1; i < grid.n; i++) {
      const k = classOf(grid.grade[i], foot);
      out.set(k, out.get(k) + grid.step);
    }
    return out;
  }

  /** Libellé d'une classe : "Plat", "5 à 8 %", "plus de 8 %". */
  function classLabel(k, foot) {
    const c = rulesFor(foot).classes;
    const level = Math.abs(k);
    if (!level) return `moins de ${c[0]} %`;
    return level === c.length ? `plus de ${c[level - 1]} %` : `${c[level - 1]} à ${c[level]} %`;
  }

  return { slopes, classOf, classLabel, split, categoryOf };
});
