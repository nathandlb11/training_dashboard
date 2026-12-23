'use strict';

/**
 * Prédiction de chrono et forme en fourchette, pour la carte « Objectif » du dashboard et l'API
 * de Claude (/api/coach/prediction).
 *
 * Prédiction (course sur route de distance connue) :
 *  La FC ne sert que si « J'ai un capteur cardio » est coché dans les paramètres de l'athlète
 *  (athletePrefs.js, décoché par défaut) : ajustement du seuil (1) et dérive cardiaque des tests (4).
 *  1. Base : allure seuil réglée dans Intervals.icu. Avec capteur, ajustée légèrement (quart de l'écart, ±2 % max)
 *     d'après les blocs proches du seuil des 8 dernières semaines (route, 5 min et plus), rapportés à
 *     la FC (allure × (FC seuil − FC repos) / (FC bloc − FC repos)). Pas assez de blocs : pas d'ajustement.
 *  2. Endurance spécifique (semi, marathon) : sortie longue et volume hebdo, réalisés et planifiés.
 *  3. Seuil → VDOT (Daniels, seuil = 88 % du VDOT) → temps sur la distance, fourchette ±1,5 %.
 *  4. Séances tests à l'allure cible (nom AS5, AS10, AS21, AS42) : allure tenue et dérive cardiaque ;
 *     poids croissant à l'approche de la course (70 % sur les 6 dernières semaines).
 *
 * Forme : (fitness − fatigue) / fitness, moyennes exponentielles 42 j / 7 j, avec deux mesures de
 * la charge : RPE × minutes (Foster) et charge Intervals.icu (calculée par Intervals.icu depuis
 * l'allure, la FC ou la puissance). L'écart entre les deux donne la fourchette.
 */
const { orElse, fetchIntervalsEvents, fetchCalendarEvents, fetchAthleteProfile, fetchActivityIntervals } = require('./intervalsApi');
const { addDaysIso, dateRangeIso, compareIso, dateOnly } = require('./dateUtils');
const Calc = require('./athleteCalc');
const { prefsId, getPrefs } = require('./athletePrefs');
const sessionLoad = require('./sessionLoad.json');
const { effectiveRpeForPlanned } = require('./calculations');

const WINDOW_DAYS = 56;
const MIN_BLOCK_S = 180;
// Blocs qui servent à estimer le seuil. Trails et footings en sont exclus : la fatigue, le terrain ou
// l'allure trop éloignée du seuil faussent le rapport allure ↔ FC. Avant 5 min, la FC n'a pas fini de
// monter et le seuil paraît trop rapide. Au-delà de 10 min, un bloc ne pèse pas plus.
const THRESHOLD_BLOCK = {
  minS: 290, // 5 min, à quelques secondes près (tour coupé à la main)
  maxWeightS: 600,
  hr: [0.88, 1.02], // × FC seuil
  speed: [0.85, 1.1], // × allure seuil réglée
  minBlocks: 3,
  minSessions: 2,
};
// Séance test : les blocs nettement plus lents que le plus rapide (échauffement, retour au calme) sont ignorés.
const TEST_BLOCK_MIN_SPEED = 0.9;
// Test couru en entier : distance d'une traite à 5 % près (le GPS mesure souvent un peu court).
const FULL_TEST_MIN_DISTANCE = 0.95;
const FULL_TEST_MAX_PAUSE_S = 30;
const MAX_QUALITY_SESSIONS = 25;
const RUN_TYPES = new Set(['Run', 'VirtualRun', 'TrailRun']);
const ROAD_TYPES = new Set(['Run', 'VirtualRun']);
const TEST_RE = /\bAS ?(5|10|21|42)\b/i;
const TEST_DISTANCES = { 5: 5000, 10: 10000, 21: 21097.5, 42: 42195 };

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// ── Course visée ────────────────────────────────────────────────────────────────────────────
const RACE_PRIORITY = { RACE_A: 0, RACE_B: 1, RACE_C: 2 };

/** Distance (m) lue dans le nom d'une course : « Marathon », « Semi », « 10 km », « Trail 42K »… */
function distanceFromName(name) {
  const n = String(name || '').toLowerCase();
  if (/semi|half/.test(n)) return 21097.5;
  if (/marathon/.test(n)) return 42195;
  const m = n.match(/(\d+(?:[.,]\d+)?)\s*(km|k)\b/);
  return m ? Math.round(Number(m[1].replace(',', '.')) * 1000) : null;
}

/** Course visée : la prochaine course A (sinon B, sinon C) à venir, avec le compte à rebours. */
function pickRaceGoal(raceEvents, today) {
  const upcoming = raceEvents.filter((r) => compareIso(r.date, today) >= 0);
  if (!upcoming.length) return null;
  const best = Math.min(...upcoming.map((r) => RACE_PRIORITY[r.category] ?? 3));
  const race = upcoming.filter((r) => (RACE_PRIORITY[r.category] ?? 3) === best).sort((a, b) => compareIso(a.date, b.date))[0];
  return { ...race, daysToGo: daysBetween(today, race.date) };
}



/** Courses à venir (RACE_A/B/C) d'une liste d'événements Intervals.icu. */
function raceEventsOf(events) {
  return (events || []).filter((e) => /^RACE_[ABC]$/.test(String(e.category || '').toUpperCase())).map((e) => ({
    date: dateOnly(e.start_date_local || e.start_date),
    name: e.name || '',
    category: String(e.category).toUpperCase(),
    type: e.type || '',
    distanceM: num(e.distance) || distanceFromName(e.name) || null,
    movingTime: num(e.moving_time),
  }));
}

// ── Forme (fitness / fatigue) ───────────────────────────────────────────────────────────────
const K_CTL = 1 - Math.exp(-1 / 42);
const K_ATL = 1 - Math.exp(-1 / 7);

/**
 * Charges quotidiennes, réalisé jusqu'à aujourd'hui puis planifié, selon les deux méthodes.
 * `activities` : activités réelles ; `planned` : séances planifiées (Intervals.icu) non encore faites.
 */
function dailyLoads(activities, planned, today) {
  const rpe = new Map();
  const icu = new Map();
  const add = (m, d, v) => m.set(d, (m.get(d) || 0) + (v || 0));
  const realDates = new Set();
  for (const a of activities) {
    const d = dateOnly(a.start_date_local || a.start_date || a.date);
    if (!d || compareIso(d, today) > 0) continue;
    const mt = num(a.moving_time) || 0;
    realDates.add(d);
    add(rpe, d, (num(a.icu_rpe) || 0) * mt / 60);
    add(icu, d, num(a.icu_training_load) || 0);
  }
  // Charge Intervals.icu des séances planifiées : celle prévue par Intervals.icu ; à défaut,
  // l'équivalent Foster au rapport charge Intervals / Foster des 6 dernières semaines réalisées.
  let sumR = 0;
  let sumI = 0;
  for (const [d, v] of rpe) if (compareIso(d, addDaysIso(today, -42)) > 0) { sumR += v; sumI += icu.get(d) || 0; }
  const ratio = sumR > 0 && sumI > 0 ? sumI / sumR : 0.15;
  for (const e of planned) {
    const d = dateOnly(e.start_date_local || e.start_date);
    if (!d || compareIso(d, today) < 0 || e.paired_activity_id || realDates.has(d)) continue;
    const cat = String(e.category || '').toUpperCase();
    const isRace = cat.startsWith('RACE');
    if (!isRace && !['WORKOUT', 'PLAN'].includes(cat)) continue;
    const mt = num(e.moving_time) || 0;
    const foster = ((isRace ? sessionLoad.race.rpe : effectiveRpeForPlanned(e.type, e.name, e.icu_rpe)) * mt) / 60;
    add(rpe, d, foster);
    add(icu, d, num(e.icu_training_load) || foster * ratio);
  }
  return { rpe, icu };
}

/** Fitness, fatigue et forme (%) de chaque jour, du premier jour connu à `toDate`. */
function formSeries(loads, toDate) {
  const dates = [...loads.keys()].sort(compareIso);
  if (!dates.length) return new Map();
  let ctl = 0;
  let atl = 0;
  const out = new Map();
  for (const d of dateRangeIso(dates[0], toDate)) {
    // Forme du matin : avant la charge du jour.
    out.set(d, { ctl, atl, form: ctl > 0 ? ((ctl - atl) / ctl) * 100 : null });
    const l = loads.get(d) || 0;
    ctl += (l - ctl) * K_CTL;
    atl += (l - atl) * K_ATL;
  }
  return out;
}

const range = (a, b) => {
  const vals = [a, b].filter((v) => v != null && Number.isFinite(v));
  if (!vals.length) return null;
  return { min: Math.round(Math.min(...vals)), max: Math.round(Math.max(...vals)), rpe: a == null ? null : Math.round(a), allures: b == null ? null : Math.round(b) };
};

/**
 * Zones de forme d'Intervals.icu (forme = (fitness − fatigue) / fitness, en %) : > +20 trop frais,
 * +5 à +20 frais, −10 à +5 zone grise, −30 à −10 optimal (charge productive), < −30 surcharge.
 */
const FORM_ZONES = [
  { key: 'trop-frais', label: 'Trop frais', min: 20, color: '#f5a524', hint: 'perte de fitness si ça dure' },
  { key: 'frais', label: 'Frais', min: 5, color: '#19b3ff', hint: 'prêt à courir' },
  { key: 'zone-grise', label: 'Zone grise', min: -10, color: '#8b8d98', hint: 'charge peu productive' },
  { key: 'optimal', label: 'Optimal', min: -30, color: '#22c55e', hint: 'charge productive' },
  { key: 'surcharge', label: 'Surcharge', min: -Infinity, color: '#ef4444', hint: 'risque de fatigue excessive' },
];
function formZone(pct) {
  if (pct == null || !Number.isFinite(pct)) return null;
  const z = FORM_ZONES.find((x) => pct > x.min) || FORM_ZONES[FORM_ZONES.length - 1];
  return { key: z.key, label: z.label, color: z.color, hint: z.hint };
}
/** Ajoute la zone (sur le milieu de la fourchette) à une fourchette de forme. */
const withZone = (r) => (r ? { ...r, zone: formZone((r.min + r.max) / 2) } : r);

/**
 * Forme du jour, à J+7, pic sur les 28 prochains jours et le matin d'une course, en fourchette
 * (méthode RPE et méthode charge Intervals.icu « allures »).
 */
function buildFormSummary(activities, planned, today, raceDate = null) {
  const { rpe, icu } = dailyLoads(activities, planned, today);
  const end = [addDaysIso(today, 28), raceDate].filter(Boolean).sort(compareIso).pop();
  const sR = formSeries(rpe, end);
  const sI = formSeries(icu, end);
  const at = (d) => withZone(range(sR.get(d) && sR.get(d).form, sI.get(d) && sI.get(d).form));
  let peak = null;
  for (const d of dateRangeIso(addDaysIso(today, 1), addDaysIso(today, 28))) {
    const r = at(d);
    if (r && (!peak || (r.min + r.max) / 2 > (peak.min + peak.max) / 2)) peak = { ...r, date: d };
  }
  const fitness = (d) => ({ rpe: sR.get(d) ? Math.round(sR.get(d).ctl) : null, allures: sI.get(d) ? Math.round(sI.get(d).ctl) : null });
  const out = { today: at(today), j7: at(addDaysIso(today, 7)), peak28: peak, fitnessToday: fitness(today) };
  if (raceDate) {
    out.race = at(raceDate);
    out.fitnessRace = fitness(raceDate);
    const gain = (k) => (out.fitnessToday[k] > 0 && out.fitnessRace[k] != null ? ((out.fitnessRace[k] - out.fitnessToday[k]) / out.fitnessToday[k]) * 100 : null);
    out.fitnessGain = range(gain('rpe'), gain('allures'));
  }
  return out;
}

// ── Prédiction ──────────────────────────────────────────────────────────────────────────────
/** VDOT dont l'allure seuil (88 %) vaut `speed` (m/s). */
function vdotFromThresholdSpeed(speed) {
  if (!(speed > 0)) return null;
  let lo = 20;
  let hi = 90;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (Calc.thresholdSpeedFromVdot(mid) < speed) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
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

const workBlocks = (raw) => (raw && Array.isArray(raw.icu_intervals) ? raw.icu_intervals : [])
  .filter((iv) => iv.type === 'WORK' && (num(iv.moving_time) || num(iv.elapsed_time) || 0) >= MIN_BLOCK_S)
  .map((iv) => ({
    secs: num(iv.moving_time) || num(iv.elapsed_time),
    speed: num(iv.gap) > 0 ? num(iv.gap) : num(iv.average_speed),
    hr: num(iv.average_heartrate),
  }))
  .filter((b) => b.speed > 0);

/** Bloc assez long et assez proche du seuil pour l'estimer (`setThr` en m/s, null si non réglé). */
function isThresholdBlock(b, lthr, setThr) {
  const within = (v, [lo, hi]) => v >= lo && v <= hi;
  return b.secs >= THRESHOLD_BLOCK.minS && within(b.hr / lthr, THRESHOLD_BLOCK.hr)
    && (!setThr || within(b.speed / setThr, THRESHOLD_BLOCK.speed));
}

/** Blocs courus à l'allure du test, sans l'échauffement ni le retour au calme. */
function testBlocks(blocks) {
  const fastest = Math.max(0, ...blocks.map((b) => b.speed));
  return blocks.filter((b) => b.speed >= fastest * TEST_BLOCK_MIN_SPEED);
}

/**
 * La distance du test a-t-elle été courue d'une traite ? On additionne les tours qui se suivent à l'allure
 * du test, quel que soit le découpage de la montre (un seul tour, un tour par km, dernier tour très court).
 * Une récupération, ou une pause de la montre, interrompt la suite : 5 × 1 km n'est pas un 5 km.
 */
function ranFullDistance(raw, blocks, distanceM) {
  const minSpeed = Math.max(0, ...blocks.map((b) => b.speed)) * TEST_BLOCK_MIN_SPEED;
  let metres = 0;
  for (const iv of (raw && Array.isArray(raw.icu_intervals) ? raw.icu_intervals : [])) {
    const moving = num(iv.moving_time) || num(iv.elapsed_time) || 0;
    if (moving <= 1) continue; // tour vide laissé par un appui sur la montre
    const speed = num(iv.gap) > 0 ? num(iv.gap) : num(iv.average_speed) || 0;
    const paused = (num(iv.elapsed_time) || moving) - moving > FULL_TEST_MAX_PAUSE_S;
    if (!(minSpeed > 0) || speed < minSpeed || paused) {
      metres = 0;
      continue;
    }
    metres += num(iv.distance) || (num(iv.average_speed) || speed) * moving;
    if (metres >= distanceM * FULL_TEST_MIN_DISTANCE) return true;
  }
  return false;
}

/** Pénalité d'endurance (fraction de vitesse) pour le semi et le marathon. */
function endurancePenalty(distanceM, longestKm, weeklyKm) {
  const req = distanceM >= 40000 ? { long: 30, weekly: 60, pLong: 0.06, pWeek: 0.05 }
    : distanceM >= 20000 ? { long: 18, weekly: 40, pLong: 0.03, pWeek: 0.025 } : null;
  if (!req) return { value: 0, text: null };
  const pl = longestKm < req.long ? clamp(((req.long - longestKm) / req.long) * req.pLong * 1.5, 0, req.pLong) : 0;
  const pw = weeklyKm < req.weekly ? clamp(((req.weekly - weeklyKm) / req.weekly) * req.pWeek * 1.5, 0, req.pWeek) : 0;
  return {
    value: pl + pw,
    text: `sortie longue ${Math.round(longestKm)} km (repère ${req.long} km), ${Math.round(weeklyKm)} km/semaine (repère ${req.weekly}) : `
      + (pl + pw > 0 ? `−${((pl + pw) * 100).toFixed(1)} % de vitesse` : 'aucune pénalité'),
  };
}

/**
 * Prédiction pour `goal` ({ date, name, type, distanceM }). `form` : résultat de buildFormSummary
 * (progression de fitness et forme le jour J). Renvoie null si rien n'est calculable.
 */
async function predictRace(apiKey, athleteId, goal, today, form) {
  if (!goal || !(goal.distanceM > 0)) return null;
  const trail = !ROAD_TYPES.has(goal.type || 'Run');
  const from = addDaysIso(today, -WINDOW_DAYS);
  const [acts, events, profile] = await Promise.all([
    fetchIntervalsEvents(apiKey, from, today, athleteId),
    fetchCalendarEvents(apiKey, from, goal.date, athleteId).catch(orElse([])),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const settings = (profile && Array.isArray(profile.sportSettings) ? profile.sportSettings : []).find((s) => (s.types || []).includes('Run')) || {};
  const lthr = num(settings.lthr);
  const setThr = num(settings.threshold_pace) > 0 ? num(settings.threshold_pace) : null;
  const restHr = num(profile && profile.icu_resting_hr) || 50;
  const runs = (acts || []).filter((a) => RUN_TYPES.has(a.type) && num(a.moving_time) > 0);
  const eventByActivity = new Map((events || []).filter((e) => e.paired_activity_id).map((e) => [String(e.paired_activity_id), e]));
  const nameOf = (a) => `${a.name || ''} ${(eventByActivity.get(String(a.id)) || {}).name || ''}`;
  const steps = [];
  // Préférence illisible : calcul par défaut, sans la FC.
  const { hrSensor } = await getPrefs(prefsId(profile, athleteId)).catch((e) => {
    console.error('[athletePrefs]', e.message);
    return { hrSensor: false };
  });

  // 1. Séances tests et, avec capteur cardio, activités sur route liées à une séance planifiée.
  const quality = runs
    .filter((a) => (hrSensor && ROAD_TYPES.has(a.type) && eventByActivity.has(String(a.id))) || TEST_RE.test(nameOf(a)))
    .sort((a, b) => compareIso(b.start_date_local, a.start_date_local))
    .slice(0, MAX_QUALITY_SESSIONS);
  const withBlocks = [];
  for (let i = 0; i < quality.length; i += 4) {
    const chunk = quality.slice(i, i + 4);
    const res = await Promise.all(chunk.map((a) => fetchActivityIntervals(apiKey, a.id).catch(orElse(null))));
    chunk.forEach((a, k) => withBlocks.push({ a, raw: res[k], blocks: workBlocks(res[k]) }));
  }

  const estimates = []; // blocs proches du seuil
  const roughEstimates = []; // tous les blocs sur route, si aucune allure seuil n'est réglée
  for (const { a, blocks } of withBlocks) {
    if (TEST_RE.test(nameOf(a))) continue; // tests traités à part
    const age = daysBetween(dateOnly(a.start_date_local), today);
    for (const b of blocks) {
      if (!(lthr > restHr) || !(b.hr > restHr) || b.hr < lthr * 0.75 || b.hr > lthr * 1.02) continue;
      const thr = b.speed * ((lthr - restHr) / (b.hr - restHr));
      const estimate = { v: thr, w: Math.min(b.secs, THRESHOLD_BLOCK.maxWeightS) * (1 - age / (WINDOW_DAYS * 1.5)), activityId: a.id };
      roughEstimates.push(estimate);
      if (isThresholdBlock(b, lthr, setThr)) estimates.push(estimate);
    }
  }
  // 1. Base : allure seuil réglée dans Intervals.icu. Ajustement léger (±2 % max, quart de l'écart)
  //    d'après les blocs proches du seuil des séances récentes (allure tenue pour la FC mesurée).
  const enough = estimates.length >= THRESHOLD_BLOCK.minBlocks
    && new Set(estimates.map((x) => x.activityId)).size >= THRESHOLD_BLOCK.minSessions;
  const used = enough ? estimates : setThr ? [] : roughEstimates;
  const blockCount = used.length;
  const usedSessions = new Set(used.map((x) => x.activityId)).size;
  const hrThr = wQuantile(used, 0.5);
  let base = setThr || hrThr;
  let nudge = 0;
  if (setThr) {
    steps.push(`Base : allure seuil réglée dans Intervals.icu, ${Calc.fmtPace(1000 / setThr)}/km.`);
    if (!hrSensor) {
      steps.push('FC non utilisée : « J\'ai un capteur cardio » n\'est pas coché dans les paramètres de l\'athlète.');
    } else if (hrThr) {
      const gap = hrThr / setThr - 1;
      nudge = clamp(gap * 0.25, -0.02, 0.02);
      steps.push(`Séances récentes : ${blockCount} blocs proches du seuil sur ${usedSessions} séances (${WINDOW_DAYS / 7} semaines) ; rapportée à la FC (seuil ${lthr}, repos ${restHr}), leur allure correspond à un seuil de ${Calc.fmtPace(1000 / hrThr)}/km `
        + `→ ajustement ${nudge >= 0 ? '+' : ''}${(nudge * 100).toFixed(1)} % (quart de l'écart, 2 % au plus).`);
    } else {
      steps.push(`Séances récentes : ${estimates.length} bloc${estimates.length > 1 ? 's' : ''} fiable${estimates.length > 1 ? 's' : ''} pour vérifier ce seuil, allure gardée telle quelle `
        + `(il en faut ${THRESHOLD_BLOCK.minBlocks}, sur ${THRESHOLD_BLOCK.minSessions} séances : sur route, 5 min et plus, FC proche du seuil).`);
    }
  } else if (hrThr) {
    steps.push(`Base : pas d'allure seuil dans Intervals.icu ; seuil estimé d'après ${blockCount} blocs récents, ${Calc.fmtPace(1000 / hrThr)}/km.`);
  } else {
    steps.push("Pas d'allure seuil réglée dans Intervals.icu : renseigne-la dans les paramètres de l'athlète.");
  }

  // 2. Endurance (semi, marathon) : sortie longue et volume (4 dernières semaines + planifié jusqu'à J-7).
  const runKm = (x) => (num(x.distance) || 0) / 1000 || ((num(x.moving_time) || 0) / 60) / 5.5;
  const plannedRuns = (events || []).filter((e) => RUN_TYPES.has(e.type) && !e.paired_activity_id && ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase())
    && compareIso(dateOnly(e.start_date_local), today) >= 0 && compareIso(dateOnly(e.start_date_local), addDaysIso(goal.date, -7)) <= 0);
  const longestKm = Math.max(0, ...runs.map(runKm), ...plannedRuns.map(runKm));
  const recentKm = runs.filter((a) => compareIso(dateOnly(a.start_date_local), addDaysIso(today, -28)) > 0).reduce((t, a) => t + runKm(a), 0);
  const planWeeks = Math.max(0, (daysBetween(today, goal.date) - 7) / 7);
  const weeklyKm = (recentKm + plannedRuns.reduce((t, e) => t + runKm(e), 0)) / (4 + planWeeks);
  const pen = endurancePenalty(goal.distanceM, longestKm, weeklyKm);
  if (pen.text) steps.push(`Endurance : ${pen.text}.`);

  // 3. Modèle : seuil ajusté → VDOT de Daniels → temps ; fourchette ±1,5 % de vitesse.
  const timeFromThr = (adj) => {
    const vdot = base ? vdotFromThresholdSpeed(base * (1 + adj)) : null;
    return vdot ? Calc.predictTimeS(vdot, goal.distanceM) : null;
  };
  const adj = nudge - pen.value;
  const spread = 0.015 + Math.abs(nudge) / 2;
  const model = base ? { mid: timeFromThr(adj), fast: timeFromThr(adj + spread), slow: timeFromThr(adj - spread) } : null;
  if (model) steps.push(`Modèle (seuil → VDOT de Daniels → ${Math.round(goal.distanceM / 100) / 10} km, ±${(spread * 100).toFixed(1)} %) : ${Calc.fmtHms(model.fast)} – ${Calc.fmtHms(model.slow)} (≈ ${Calc.fmtHms(model.mid)}).`);

  // 4. Séances tests (AS5 / AS10 / AS21 / AS42) : allure tenue et dérive cardiaque.
  const tests = [];
  for (const { a, raw, blocks: allBlocks } of withBlocks) {
    const m = nameOf(a).match(TEST_RE);
    const blocks = testBlocks(allBlocks);
    if (!m || !blocks.length) continue;
    const secs = blocks.reduce((t, b) => t + b.secs, 0);
    const speed = blocks.reduce((t, b) => t + b.speed * b.secs, 0) / secs;
    let drift = null;
    const hrBlocks = blocks.filter((b) => b.hr > 0);
    if (!hrSensor) {
      drift = null;
    } else if (hrBlocks.length >= 2) {
      const first = hrBlocks[0];
      const last = hrBlocks[hrBlocks.length - 1];
      drift = ((last.hr / last.speed) / (first.hr / first.speed) - 1) * 100;
    } else if (num(a.decoupling) != null) {
      drift = num(a.decoupling);
    }
    const testDist = TEST_DISTANCES[m[1]];
    // Distance courue en entier : l'allure est celle d'une vraie course, la FC monte forcément.
    const full = ranFullDistance(raw, blocks, testDist);
    const penalty = !full && drift != null && drift > 5 ? (drift - 5) / 100 : 0;
    // Allure tenue = allure de course sur la distance du test, ramenée à la distance visée (VDOT).
    const vdot = Calc.vdotFromPerformance(testDist, testDist / (speed * (1 - penalty)));
    const time = vdot ? Calc.predictTimeS(vdot, goal.distanceM) * (testDist === goal.distanceM ? 1 : 1 + pen.value) : null;
    if (!time) continue;
    const date = dateOnly(a.start_date_local);
    tests.push({ date, label: `AS${m[1]}`, time, drift, secs });
    steps.push(`Test ${date} « ${(a.name || '').trim()} » : ${Math.round(secs / 60)} min à ${Calc.fmtPace(1000 / speed)}/km`
      + `${!hrSensor ? '' : `, dérive cardiaque ${drift == null ? 'inconnue' : `${drift.toFixed(1)} %`}${penalty ? ` (au-delà de 5 % : −${(penalty * 100).toFixed(1)} %)` : full && drift > 5 ? ' (distance courue en entier : pas de pénalité)' : ' (allure validée)'}`} → ${Calc.fmtHms(time)}.`);
  }

  if (!model && !tests.length) return { trail, steps, prediction: null };

  // Combinaison : poids des tests croissant à l'approche (70 % sur les 6 dernières semaines).
  const daysToGo = daysBetween(today, goal.date);
  const wTests = tests.length ? (model ? (daysToGo <= 42 ? 0.7 : 0.4) : 1) : 0;
  const testMid = tests.length ? tests.reduce((t, x) => t + x.time, 0) / tests.length : null;
  const testSpread = tests.length ? Math.max(...tests.map((x) => x.time)) - Math.min(...tests.map((x) => x.time)) : 0;
  const mix = (m, t) => (model ? m * (1 - wTests) : 0) + (t != null ? t * wTests : 0);
  const mid = mix(model && model.mid, testMid);
  const fast = mix(model && model.fast, testMid != null ? testMid - Math.max(testSpread / 2, testMid * 0.01) : null);
  const slow = mix(model && model.slow, testMid != null ? testMid + Math.max(testSpread / 2, testMid * 0.015) : null);
  if (tests.length && model) steps.push(`Pondération : tests ${Math.round(wTests * 100)} %, modèle ${Math.round((1 - wTests) * 100)} % (course dans ${daysToGo} j).`);

  const confidence = tests.length >= 2 || (tests.length && setThr) ? 'bonne' : setThr ? 'moyenne' : 'faible';
  return {
    trail,
    steps,
    prediction: {
      mid: Math.round(mid),
      fast: Math.round(Math.min(fast, mid)),
      slow: Math.round(Math.max(slow, mid)),
      paceMid: mid / (goal.distanceM / 1000),
      confidence,
      blocks: blockCount,
      sessions: usedSessions,
      tests: tests.length,
    },
  };
}

/** Séances planifiées qui ressemblent à des tests d'allure cible, sans nom AS (à renommer). */
function testCandidates(events, goal) {
  const target = goal && goal.distanceM ? (goal.distanceM >= 40000 ? 42 : goal.distanceM >= 20000 ? 21 : goal.distanceM >= 9000 ? 10 : 5) : null;
  return (events || [])
    .filter((e) => RUN_TYPES.has(e.type) && ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase()) && !TEST_RE.test(e.name || ''))
    .map((e) => {
      const text = `${e.name || ''} ${e.description || ''}`.toLowerCase();
      const m = text.match(/allure\s*(?:cible|course|spé(?:cifique)?|marathon|semi|10\s*k(?:m)?|5\s*k(?:m)?)|\b(?:amp|asm|as\s*m|race\s*pace)\b/);
      if (!m) return null;
      let dist = target;
      if (/marathon/.test(text) && !/semi/.test(text)) dist = 42;
      else if (/semi/.test(text)) dist = 21;
      else if (/10\s*k/.test(text)) dist = 10;
      else if (/5\s*k/.test(text)) dist = 5;
      return dist ? { id: e.id, date: dateOnly(e.start_date_local), name: e.name || '', proposed: `AS${dist} — ${e.name || 'Test allure cible'}`, reason: m[0] } : null;
    })
    .filter(Boolean);
}

/**
 * Rapport complet pour la course visée : course, forme en fourchette, prédiction et détail du calcul.
 * Utilisé par le dashboard (/api/dashboard/race-prediction) et par Claude (/api/coach/prediction).
 */
async function racePredictionReport(apiKey, athleteId, today) {
  const [events, acts] = await Promise.all([
    fetchCalendarEvents(apiKey, addDaysIso(today, -WINDOW_DAYS), addDaysIso(today, 365), athleteId),
    fetchIntervalsEvents(apiKey, addDaysIso(today, -180), today, athleteId),
  ]);
  const upcoming = raceEventsOf(events).filter((r) => compareIso(r.date, today) >= 0)
    .sort((a, b) => compareIso(a.date, b.date))
    .map((r) => ({ ...r, daysToGo: daysBetween(today, r.date), trail: !ROAD_TYPES.has(r.type || 'Run') }));
  const goal = pickRaceGoal(raceEventsOf(events), today);
  if (!goal) return { goal: null, upcoming };
  const form = buildFormSummary(acts || [], events || [], today, goal.date);
  const result = goal.distanceM ? await predictRace(apiKey, athleteId, goal, today, form) : null;
  return {
    goal,
    form,
    trail: result ? result.trail : !ROAD_TYPES.has(goal.type || 'Run'),
    prediction: result ? result.prediction : null,
    steps: result ? result.steps : ['Distance de la course inconnue : renseigne-la dans Intervals.icu ou dans son nom (« 10 km », « Semi », « Marathon »).'],
    candidates: testCandidates(events, goal),
    upcoming,
  };
}

const ROAD_DISTANCES = [
  { label: '5 km', distanceM: 5000 },
  { label: '10 km', distanceM: 10000 },
  { label: 'Semi', distanceM: 21097.5 },
  { label: 'Marathon', distanceM: 42195 },
];

/**
 * Chronos sur route de l'onglet Athlète : même calcul que l'onglet Compétition, au jour de la course
 * visée (sinon aujourd'hui), pour qu'une même distance donne le même chrono partout.
 */
async function roadPredictions(apiKey, athleteId, today) {
  const events = await fetchCalendarEvents(apiKey, addDaysIso(today, -WINDOW_DAYS), addDaysIso(today, 365), athleteId).catch(orElse([]));
  const goal = pickRaceGoal(raceEventsOf(events), today);
  const date = goal ? goal.date : today;
  const out = [];
  // L'une après l'autre : la première met en cache les séances que les suivantes relisent.
  for (const d of ROAD_DISTANCES) {
    const r = await predictRace(apiKey, athleteId, { date, name: d.label, type: 'Run', distanceM: d.distanceM }, today);
    if (r && r.prediction) out.push({ ...d, ...r.prediction });
  }
  const profile = await fetchAthleteProfile(apiKey, athleteId).catch(orElse(null));
  const run = (profile && Array.isArray(profile.sportSettings) ? profile.sportSettings : []).find((s) => (s.types || []).includes('Run')) || {};
  return { goal: goal ? { name: goal.name, date: goal.date } : null, thresholdPace: num(run.threshold_pace) > 0 ? num(run.threshold_pace) : null, predictions: out };
}

/** Version texte du rapport, pour Claude. */
function reportToText(r) {
  if (!r.goal) return 'Aucune course (RACE_A/B/C) planifiée sur Intervals.icu dans les 12 prochains mois.';
  const g = r.goal;
  const f = r.form || {};
  const rg = (x) => (x ? `${x.min} à ${x.max} % (RPE ${x.rpe ?? '–'} %, allures ${x.allures ?? '–'} %)${x.zone ? ` — zone ${x.zone.label}` : ''}` : 'inconnue');
  const lines = [
    `Course visée : ${g.name} (${g.category}), ${g.date}, dans ${g.daysToGo} j, ${g.distanceM ? `${Math.round(g.distanceM / 100) / 10} km` : 'distance inconnue'}, type ${g.type || '?'}.`,
    '',
    'Forme = (fitness − fatigue) / fitness ; fitness = moyenne exponentielle 42 j de la charge, fatigue = 7 j.',
    'Deux charges : RPE × minutes (Foster) et charge Intervals.icu (allure, FC ou puissance) ; réalisé puis planifié.',
    'Zones de forme (Intervals.icu) : > +20 % trop frais, +5 à +20 % frais, −10 à +5 % zone grise, −30 à −10 % optimal, < −30 % surcharge.',
    `Forme aujourd'hui : ${rg(f.today)}`,
    `Forme à J+7 : ${rg(f.j7)}`,
    `Pic de forme sur 28 j : ${f.peak28 ? `${rg(f.peak28)} le ${f.peak28.date}` : 'inconnu'}`,
    `Forme le matin de la course : ${rg(f.race)} (zone visée +5 à +25 %)`,
    `Fitness aujourd'hui : RPE ${f.fitnessToday ? f.fitnessToday.rpe : '–'}, allures ${f.fitnessToday ? f.fitnessToday.allures : '–'} ; jour J : RPE ${f.fitnessRace ? f.fitnessRace.rpe : '–'}, allures ${f.fitnessRace ? f.fitnessRace.allures : '–'} ; évolution ${rg(f.fitnessGain)}.`,
    '',
  ];
  if (r.trail) lines.push('Course de trail : pas de chrono prédit (modèle valable sur route) ; les éléments ci-dessous donnent un niveau sur plat.');
  const p = r.prediction;
  lines.push(p ? `Chrono prédit : ${Calc.fmtHms(p.fast)} – ${Calc.fmtHms(p.slow)} (≈ ${Calc.fmtHms(p.mid)}, ${Calc.fmtPace(p.paceMid)}/km), confiance ${p.confidence} (${p.blocks} blocs retenus sur ${p.sessions} séances, ${p.tests} tests AS).` : 'Chrono prédit : non calculable.');
  lines.push('', 'Détail du calcul :', ...r.steps.map((x) => `- ${x}`));
  if (r.candidates && r.candidates.length) {
    lines.push('', 'Séances planifiées qui ressemblent à des tests d\'allure cible sans nom AS (à renommer après accord) :');
    r.candidates.forEach((c) => lines.push(`- ${c.date} #${c.id} « ${c.name} » → « ${c.proposed} »`));
  }
  return lines.join('\n');
}

module.exports = {
  buildFormSummary, formZone, FORM_ZONES, predictRace, testCandidates, vdotFromThresholdSpeed, pickRaceGoal, distanceFromName,
  raceEventsOf, racePredictionReport, roadPredictions, reportToText, TEST_RE,
};
