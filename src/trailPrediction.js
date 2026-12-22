'use strict';

/**
 * Prédiction de chrono en trail à partir d'un parcours (distance et D+, lus dans un GPX), calée sur
 * les trails déjà courus par l'athlète.
 *
 *  1. Trails passés : courses du calendrier Intervals.icu (RACE_A/B/C) des 3 dernières années, avec
 *     l'activité réalisée ce jour-là (course à pied ou trail), retenues par défaut. L'athlète peut en
 *     retirer et ajouter des activités parmi les plus intenses des 24 derniers mois (sélection dans
 *     l'onglet Compétition, ou paramètres inclure / exclure de l'API).
 *  2. Distance-effort = distance + coût × D+ (le même modèle que le générateur de parcours :
 *     4,5 m de plat par m de D+ jusqu'à 30 m/km, jusqu'à 10 en montagne).
 *  3. Chaque trail passé donne un chrono pour le parcours : T × (E cible / E passé)^k (loi de Riegel
 *     sur la distance-effort). k est calé sur l'athlète quand ses trails couvrent des distances
 *     assez différentes (borné entre 1,05 et 1,25), sinon 1,15 (valeur courante en trail / ultra).
 *  4. Pondération : ancienneté (demi-vie 12 mois) × proximité de distance-effort (un 20 km prédit
 *     mieux un 25 km qu'un 80 km). Médiane pondérée, fourchette = quartiles pondérés (±4 % au moins).
 *  5. Sans trail passé : estimation depuis l'allure seuil Intervals (VDOT sur la distance-effort,
 *     +10 % de technicité), signalée comme peu fiable.
 */
const { orElse, fetchIntervalsEvents, fetchCalendarEvents, fetchAthleteProfile } = require('./intervalsApi');
const { addDaysIso, compareIso, dateOnly } = require('./dateUtils');
const Calc = require('./athleteCalc');
const { climbCost } = require('./routeCalc');

const LOOKBACK_DAYS = 3 * 365;
const HALF_LIFE_DAYS = 365;
const DEFAULT_K = 1.15;
const K_MIN = 1.05;
const K_MAX = 1.25;
const RUN_TYPES = new Set(['Run', 'TrailRun', 'VirtualRun']);
const CANDIDATE_DAYS = 2 * 365;
const MAX_CANDIDATES = 12;
const MIN_SPREAD = 0.04;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** Distance-effort (m) : distance + coût × D+, le coût dépendant du relief (D+ par km). */
function effortDistance(distM, dplusM) {
  if (!(distM > 0)) return 0;
  return distM + climbCost(((dplusM || 0) / distM) * 1000) * (dplusM || 0);
}

/** Chrono d'une activité : temps écoulé (ravitos compris) s'il est cohérent, sinon temps en mouvement. */
function raceSeconds(a) {
  const moving = num(a.moving_time);
  const elapsed = num(a.elapsed_time);
  if (elapsed && moving && elapsed >= moving && elapsed <= moving * 1.5) return elapsed;
  return moving || elapsed;
}

function toEntry(a, kind, name, category) {
  const distM = num(a.distance);
  const dplus = num(a.total_elevation_gain) || 0;
  const secs = raceSeconds(a);
  if (!(distM > 3000) || !(secs > 900)) return null;
  return {
    date: dateOnly(a.start_date_local),
    name: name || a.name || '',
    category: category || null,
    kind, // 'course' (calendrier) ou 'activite' (activité proposée à la sélection)
    activityId: a.id,
    distM,
    dplus,
    secs,
    effortM: effortDistance(distM, dplus),
    rpe: num(a.icu_rpe),
  };
}

/** Intensité d'une activité : charge Intervals.icu par heure (repli : RPE). */
function intensityOf(a) {
  const load = num(a.icu_training_load);
  const hours = (num(a.moving_time) || 0) / 3600;
  if (load && hours > 0) return Math.round(load / hours);
  return num(a.icu_rpe) ? num(a.icu_rpe) * 10 : null;
}

/**
 * Trails passés proposés au calcul : les courses du calendrier (3 ans, retenues par défaut) et les
 * activités trail les plus intenses des 24 derniers mois (au moins 45 min, TrailRun ou ≥ 15 m de
 * D+ par km), à cocher.
 */
async function trailCandidates(apiKey, athleteId, today) {
  const from = addDaysIso(today, -LOOKBACK_DAYS);
  const yesterday = addDaysIso(today, -1);
  const [events, acts] = await Promise.all([
    fetchCalendarEvents(apiKey, from, yesterday, athleteId).catch(orElse([])),
    fetchIntervalsEvents(apiKey, from, yesterday, athleteId).catch(orElse([])),
  ]);
  const runs = (acts || []).filter((a) => RUN_TYPES.has(a.type));
  const byId = new Map(runs.map((a) => [String(a.id), a]));
  const used = new Set();
  const out = [];
  const races = (events || []).filter((e) => /^RACE_[ABC]$/.test(String(e.category || '')));
  for (const e of races) {
    const date = dateOnly(e.start_date_local);
    let a = e.paired_activity_id ? byId.get(String(e.paired_activity_id)) : null;
    if (!a) {
      a = runs
        .filter((x) => dateOnly(x.start_date_local) === date && !used.has(String(x.id)))
        .sort((x, y) => (num(y.distance) || 0) - (num(x.distance) || 0))[0];
    }
    if (!a) continue;
    const entry = toEntry(a, 'course', e.name, e.category);
    if (!entry) continue;
    // Trail : au moins 15 m de D+ par km ou activité typée TrailRun.
    if (a.type !== 'TrailRun' && entry.dplus / (entry.distM / 1000) < 15) continue;
    used.add(String(a.id));
    out.push({ ...entry, intensity: intensityOf(a), defaultSelected: true });
  }
  const since = addDaysIso(today, -CANDIDATE_DAYS);
  const intense = runs
    .filter((a) => !used.has(String(a.id)) && compareIso(dateOnly(a.start_date_local), since) >= 0)
    .filter((a) => (num(a.moving_time) || 0) >= 2700)
    .filter((a) => a.type === 'TrailRun' || ((num(a.total_elevation_gain) || 0) / Math.max(1, (num(a.distance) || 0) / 1000)) >= 15)
    .map((a) => ({ a, intensity: intensityOf(a) }))
    .filter((x) => x.intensity != null)
    .sort((x, y) => y.intensity - x.intensity)
    .slice(0, MAX_CANDIDATES);
  for (const { a, intensity } of intense) {
    const entry = toEntry(a, 'activite');
    if (entry) out.push({ ...entry, intensity, defaultSelected: false });
  }
  return out.sort((x, y) => compareIso(y.date, x.date));
}

/** Applique la sélection de l'athlète (ids à inclure / exclure) aux candidats. */
function applySelection(candidates, { include = [], exclude = [] } = {}) {
  const inc = new Set(include.map(String));
  const exc = new Set(exclude.map(String));
  return candidates.map((c) => ({
    ...c,
    selected: exc.has(String(c.activityId)) ? false : inc.has(String(c.activityId)) ? true : c.defaultSelected,
  }));
}

/** Quantile pondéré de [{ v, w }]. */
function wQuantile(items, q) {
  const s = items.filter((x) => Number.isFinite(x.v) && x.w > 0).sort((a, b) => a.v - b.v);
  const total = s.reduce((t, x) => t + x.w, 0);
  if (!total) return null;
  let acc = 0;
  for (const x of s) {
    acc += x.w;
    if (acc >= q * total) return x.v;
  }
  return s[s.length - 1].v;
}

/** Exposant k (Riegel) calé sur les trails passés : régression pondérée de ln T sur ln E. */
function fitExponent(races) {
  if (races.length < 2) return null;
  const lnE = races.map((r) => Math.log(r.effortM));
  if (Math.max(...lnE) - Math.min(...lnE) < Math.log(1.5)) return null; // distances trop proches
  const w = races.map((r) => r.wAge);
  const sw = w.reduce((a, b) => a + b, 0);
  const mx = lnE.reduce((t, x, i) => t + x * w[i], 0) / sw;
  const lnT = races.map((r) => Math.log(r.secs));
  const my = lnT.reduce((t, y, i) => t + y * w[i], 0) / sw;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < races.length; i++) {
    sxy += w[i] * (lnE[i] - mx) * (lnT[i] - my);
    sxx += w[i] * (lnE[i] - mx) ** 2;
  }
  return sxx > 0 ? sxy / sxx : null;
}

const fmtKm = (m) => `${(Math.round(m / 100) / 10).toString().replace('.', ',')} km`;

/**
 * Chrono prédit sur un parcours { distanceM, dplusM } d'après les trails passés `races`.
 * `thresholdSpeed` (m/s, allure seuil Intervals) sert de repli sans trail passé.
 */
function predictTrail(route, races, today, thresholdSpeed = null) {
  const distM = num(route.distanceM);
  const dplus = num(route.dplusM) || 0;
  if (!(distM > 1000)) return { error: 'Parcours sans distance.' };
  const effortM = effortDistance(distM, dplus);
  const steps = [
    `Parcours : ${fmtKm(distM)}, ${Math.round(dplus)} m D+ (${Math.round(dplus / (distM / 1000))} m/km) → distance-effort ${fmtKm(effortM)} `
      + `(${climbCost((dplus / distM) * 1000).toFixed(1).replace('.', ',')} m de plat par m de D+).`,
  ];

  const list = races.map((r) => ({ ...r, ageDays: daysBetween(r.date, today) }))
    .filter((r) => r.ageDays >= 0)
    .map((r) => ({ ...r, wAge: 0.5 ** (r.ageDays / HALF_LIFE_DAYS) }));

  if (!list.length) {
    if (!(thresholdSpeed > 0)) return { effortM, steps: [...steps, 'Aucun trail passé ni allure seuil : chrono non calculable.'], prediction: null };
    // VDOT dont l'allure seuil vaut thresholdSpeed, puis temps sur la distance-effort, +10 % de technicité.
    let lo = 20;
    let hi = 90;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (Calc.thresholdSpeedFromVdot(mid) < thresholdSpeed) lo = mid;
      else hi = mid;
    }
    const mid = Calc.predictTimeS((lo + hi) / 2, effortM) * 1.1;
    steps.push(`Aucun trail passé : estimation depuis l'allure seuil Intervals (VDOT ${((lo + hi) / 2).toFixed(1)}) sur la distance-effort, +10 % de technicité. Peu fiable.`);
    return {
      effortM, steps,
      prediction: { mid: Math.round(mid), fast: Math.round(mid * 0.92), slow: Math.round(mid * 1.1), confidence: 'faible', races: 0, k: null },
    };
  }

  const fitted = fitExponent(list);
  const k = fitted != null ? clamp(fitted, K_MIN, K_MAX) : DEFAULT_K;
  steps.push(fitted != null
    ? `Exposant d'endurance calé sur tes trails : ${fitted.toFixed(2).replace('.', ',')}${k !== fitted ? ` (borné à ${k.toFixed(2).replace('.', ',')})` : ''} (plus il est haut, plus tu ralentis quand la course s'allonge).`
    : `Exposant d'endurance : ${DEFAULT_K.toString().replace('.', ',')} par défaut (trails passés de distances trop proches pour le caler).`);

  const items = list.map((r) => {
    const t = r.secs * (effortM / r.effortM) ** k;
    const wSim = 1 / (1 + 2 * Math.abs(Math.log(effortM / r.effortM)));
    return { ...r, predicted: t, w: r.wAge * wSim, wSim };
  });
  const totalW = items.reduce((t, x) => t + x.w, 0);
  for (const it of items.sort((a, b) => b.w - a.w)) {
    steps.push(`${it.date} « ${it.name} »${it.kind === 'activite' ? ' (activité choisie)' : ''} : ${fmtKm(it.distM)}, ${Math.round(it.dplus)} m D+, `
      + `${Calc.fmtHms(it.secs)} (distance-effort ${fmtKm(it.effortM)}) → ${Calc.fmtHms(it.predicted)} ; poids ${Math.round((it.w / totalW) * 100)} % `
      + `(ancienneté ${Math.round(it.ageDays / 30.4)} mois, proximité ${Math.round(it.wSim * 100)} %).`);
  }
  const pts = items.map((x) => ({ v: x.predicted, w: x.w }));
  const mid = wQuantile(pts, 0.5);
  const fast = Math.min(wQuantile(pts, 0.25), mid * (1 - MIN_SPREAD));
  const slow = Math.max(wQuantile(pts, 0.75), mid * (1 + MIN_SPREAD));
  const closest = Math.min(...items.map((x) => Math.abs(Math.log(effortM / x.effortM))));
  const recent = Math.min(...items.map((x) => x.ageDays));
  const courses = items.length;
  const confidence = courses >= 2 && closest < Math.log(1.5) && recent < 365 ? 'bonne' : courses >= 1 && closest < Math.log(2.5) ? 'moyenne' : 'faible';
  steps.push(`Médiane pondérée ${Calc.fmtHms(mid)}, fourchette ${Calc.fmtHms(fast)} – ${Calc.fmtHms(slow)} (quartiles pondérés, ±${MIN_SPREAD * 100} % au moins). `
    + 'Non pris en compte : forme du jour, météo, nuit, technicité du terrain, ravitaillements.');
  return {
    effortM,
    steps,
    prediction: {
      mid: Math.round(mid),
      fast: Math.round(fast),
      slow: Math.round(slow),
      paceMid: mid / (distM / 1000),
      confidence,
      races: courses,
      k: Math.round(k * 100) / 100,
    },
  };
}

/** Rapport complet : trails proposés (avec la sélection) et prédiction sur le parcours. */
async function trailPredictionReport(apiKey, athleteId, route, today, selection = {}) {
  const [all, profile] = await Promise.all([
    trailCandidates(apiKey, athleteId, today),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const candidates = applySelection(all, selection);
  const run = profile && Array.isArray(profile.sportSettings)
    ? profile.sportSettings.find((s) => Array.isArray(s.types) && s.types.includes('Run'))
    : null;
  const thr = run && run.threshold_pace > 0 ? run.threshold_pace : null;
  const result = route ? predictTrail(route, candidates.filter((c) => c.selected), today, thr) : { steps: [], prediction: null };
  return {
    route: route ? { name: route.name || null, distanceM: route.distanceM, dplusM: route.dplusM, effortM: result.effortM } : null,
    candidates: candidates.map((r) => ({
      date: r.date, name: r.name, kind: r.kind, category: r.category, activityId: r.activityId, distanceM: r.distM,
      dplusM: r.dplus, secs: r.secs, effortM: Math.round(r.effortM), intensity: r.intensity, rpe: r.rpe,
      selected: r.selected, defaultSelected: r.defaultSelected,
    })),
    prediction: result.prediction || null,
    steps: result.steps,
    error: result.error || null,
  };
}

/** Version texte (API coach, pour Claude). */
function trailReportToText(r) {
  if (r.error) return r.error;
  const p = r.prediction;
  if (!r.route) {
    return ['Trails proposés (✓ = retenu) :', ...r.candidates.map((c) => `${c.selected ? '✓' : '·'} ${c.date} ${c.activityId} « ${c.name} » ${fmtKm(c.distanceM)}, ${Math.round(c.dplusM)} m D+, ${Calc.fmtHms(c.secs)}`)].join('\n');
  }
  const lines = [
    `Parcours ${r.route.name ? `« ${r.route.name} » ` : ''}: ${fmtKm(r.route.distanceM)}, ${Math.round(r.route.dplusM || 0)} m D+.`,
    p ? `Chrono prédit : ${Calc.fmtHms(p.fast)} – ${Calc.fmtHms(p.slow)} (≈ ${Calc.fmtHms(p.mid)}), confiance ${p.confidence} (${p.races} trails retenus).` : 'Chrono prédit : non calculable.',
    '',
    'Méthode : distance-effort (distance + coût × D+), loi de Riegel sur la distance-effort à partir des trails passés, pondérés par ancienneté (demi-vie 12 mois) et proximité de distance.',
    '',
    'Détail du calcul :',
    ...r.steps.map((x) => `- ${x}`),
    '',
    'Trails proposés (✓ = retenu ; par défaut les courses du calendrier ; paramètres inclure / exclure = ids d\'activité) :',
    ...r.candidates.map((c) => `${c.selected ? '✓' : '·'} ${c.date} ${c.activityId} « ${c.name} » ${fmtKm(c.distanceM)}, ${Math.round(c.dplusM)} m D+, ${Calc.fmtHms(c.secs)}, intensité ${c.intensity ?? '–'}${c.kind === 'course' ? ' (course du calendrier)' : ''}`),
  ];
  return lines.join('\n');
}

module.exports = { effortDistance, trailCandidates, applySelection, predictTrail, trailPredictionReport, trailReportToText };
