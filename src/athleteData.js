'use strict';

const { orElse, fetchAthleteProfile, fetchAthleteCurve, updateSportSettings } = require('./intervalsApi');
const Calc = require('./athleteCalc');
const { prefsId, getPrefs, savePrefs } = require('./athletePrefs');

// Champs des réglages de sport Intervals.icu exposés (lecture) et modifiables (écriture) par l'onglet Athlète.
const EDITABLE_FIELDS = [
  'threshold_pace', // m/s
  'lthr',
  'max_hr',
  'ftp',
  'hr_zones',
  'hr_zone_names',
  'pace_zones',
  'pace_zone_names',
  'power_zones',
  'power_zone_names',
];

function sportSettings(profile, type) {
  const list = profile && Array.isArray(profile.sportSettings) ? profile.sportSettings : [];
  return list.find((s) => Array.isArray(s.types) && s.types.includes(type)) || null;
}

function pickSettings(s) {
  if (!s) return null;
  const out = { id: s.id, types: s.types };
  for (const k of EDITABLE_FIELDS) out[k] = s[k] ?? null;
  return out;
}

/** Réglages CAP et vélo de l'athlète, plus FC de repos et poids (lecture seule ici) et préférences CAP. */
async function getAthleteSettings(apiKey, athleteId) {
  const profile = await fetchAthleteProfile(apiKey, athleteId);
  // Préférences illisibles (null) : les réglages d'Intervals.icu s'affichent quand même.
  const prefs = await getPrefs(prefsId(profile, athleteId)).catch((e) => {
    console.error('[athletePrefs]', e.message);
    return null;
  });
  return {
    name: profile && profile.name ? profile.name : null,
    restingHr: profile && profile.icu_resting_hr > 0 ? profile.icu_resting_hr : null,
    weight: profile && profile.icu_weight > 0 ? profile.icu_weight : null,
    run: pickSettings(sportSettings(profile, 'Run')),
    ride: pickSettings(sportSettings(profile, 'Ride')),
    prefs,
  };
}

/** Coche ou décoche « J'ai un capteur cardio » (gardé par CAP, pas par Intervals.icu). */
async function saveHrSensor(apiKey, athleteId, hrSensor) {
  const profile = await fetchAthleteProfile(apiKey, athleteId);
  return savePrefs(prefsId(profile, athleteId), { hrSensor });
}

// ── Validation de l'écriture ─────────────────────────────────────────────────
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const ascending = (arr) => arr.every((v, i) => i === 0 || v > arr[i - 1]);

/** Contrôle un lot de modifications avant envoi à Intervals.icu ; renvoie le patch nettoyé ou lève une erreur. */
function validatePatch(patch) {
  const out = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!EDITABLE_FIELDS.includes(k)) throw new Error(`Champ non modifiable : ${k}`);
    if (k.endsWith('_names')) {
      if (!Array.isArray(v) || v.some((n) => typeof n !== 'string' || n.length > 40)) throw new Error(`Noms de zones invalides (${k}).`);
      out[k] = v.map((n) => n.trim() || 'Zone');
      continue;
    }
    if (k.endsWith('_zones')) {
      if (!Array.isArray(v) || v.length < 2 || v.length > 10 || !v.every(isNum) || !ascending(v)) {
        throw new Error(`Zones invalides (${k}) : de 2 à 10 bornes croissantes attendues.`);
      }
      out[k] = v;
      continue;
    }
    if (v === null) { out[k] = null; continue; }
    if (!isNum(v) || v <= 0) throw new Error(`Valeur invalide pour ${k}.`);
    if (k === 'threshold_pace' && (v < 1.5 || v > 8)) throw new Error('Allure seuil hors plage (entre 2:05 et 11:06 /km).');
    if ((k === 'lthr' || k === 'max_hr') && (v < 80 || v > 230)) throw new Error(`FC hors plage (${k}).`);
    if (k === 'ftp' && v > 700) throw new Error('FTP hors plage.');
    out[k] = v;
  }
  for (const [zones, names] of [['hr_zones', 'hr_zone_names'], ['pace_zones', 'pace_zone_names'], ['power_zones', 'power_zone_names']]) {
    if (out[zones] && out[names] && out[zones].length !== out[names].length) throw new Error(`Nombre de noms et de zones différent (${zones}).`);
  }
  return out;
}

/** Enregistre des réglages de sport sur Intervals.icu (après validation). */
async function saveSportSettings(apiKey, athleteId, settingsId, patch) {
  const clean = validatePatch(patch);
  if (!Object.keys(clean).length) throw new Error('Aucune modification à enregistrer.');
  const result = await updateSportSettings(apiKey, athleteId, settingsId, clean);
  return pickSettings(result);
}

// ── Analyse des données terrain ───────────────────────────────────────────────
const PERIODS = ['42d', '90d', '180d', '1y'];
const RUN_DISTANCES = [
  { m: 1000, label: '1 km' },
  { m: 3000, label: '3 km' },
  { m: 5000, label: '5 km' },
  { m: 10000, label: '10 km' },
  { m: 21097.5, label: 'Semi' },
  { m: 42195, label: 'Marathon' },
];
const VDOT_MIN_DISTANCE_M = 3000; // en dessous, part anaérobie trop importante pour le modèle de Daniels
const HR_DURATIONS = [
  { s: 5, label: 'Pic (5 s)' },
  { s: 30, label: 'Max (30 s)' },
  { s: 1200, label: '20 min' },
  { s: 1800, label: '30 min' },
  { s: 3600, label: '60 min' },
];
const POWER_DURATIONS = [
  { s: 60, label: '1 min' },
  { s: 300, label: '5 min' },
  { s: 1200, label: '20 min' },
  { s: 3600, label: '60 min' },
];

function activityInfo(resp, id) {
  const a = resp && resp.activities ? resp.activities[id] : null;
  return id ? { id, name: a ? a.name : null, date: a && a.start_date_local ? a.start_date_local.slice(0, 10) : null, race: !!(a && a.race) } : null;
}

/** Valeur d'une courbe en un point exact de son axe (distance ou durée), avec l'activité d'origine. */
function curvePoint(resp, axis, x) {
  const c = resp && Array.isArray(resp.list) ? resp.list[0] : null;
  if (!c || !Array.isArray(c[axis])) return null;
  const i = c[axis].findIndex((v) => Math.abs(v - x) < 0.01);
  if (i < 0 || c.values[i] == null) return null;
  return { value: c.values[i], activity: activityInfo(resp, c.activity_id ? c.activity_id[i] : null) };
}

// ── Valeurs aberrantes ──────────────────────────────────────────────────────
// Les courbes de records reprennent tels quels les artefacts des capteurs : pic de FC optique, trace
// GPS qui « saute », pic de puissance. Ces points sont marqués `outlier` (avec la raison), affichés
// barrés et exclus de toutes les estimations.
const HR_MIN = 90;
const HR_MAX = 225;
const HR_SPIKE_BPM = 5; // un pic sur 5 s ne peut pas dépasser de plus de 5 bpm la FC tenue 30 s
const RUN_MAX_SPEED = 6.5; // m/s (2:34/km) : au-delà sur 1 km ou plus, trace GPS erronée
// VDOT > 110 % du MEILLEUR des autres records : incohérent. (Pas la médiane : en trail, les records longs
// en allure brute ont un VDOT bas sans être aberrants, ce ne sont simplement pas des efforts maximaux.)
const VDOT_OUTLIER_RATIO = 1.1;
const MODEL_OUTLIER_RATIO = 0.12; // eFTP à plus de 12 % de la médiane des estimations
const POWER_SPIKE_RATIO = 3; // 1 min > 3 × la puissance 20 min : pic de capteur
const MAX_WKG_1MIN = 12;

function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const flag = (item, reason) => Object.assign(item, { outlier: true, reason });

async function hrFieldData(apiKey, athleteId, type, curves) {
  const resp = await fetchAthleteCurve(apiKey, athleteId, 'hr', { type, curves }).catch(orElse(null));
  const points = HR_DURATIONS.map((d) => ({ ...d, ...(curvePoint(resp, 'secs', d.s) || {}) })).filter((p) => p.value > 0);
  for (const p of points) {
    if (p.value < HR_MIN || p.value > HR_MAX) flag(p, `Hors plage physiologique (${HR_MIN}–${HR_MAX} bpm)`);
  }
  const valid = (s) => points.find((p) => p.s === s && !p.outlier);
  const p5 = valid(5);
  const p30 = valid(30);
  if (p5 && p30 && p5.value - p30.value > HR_SPIKE_BPM) flag(p5, `Pic isolé : +${Math.round(p5.value - p30.value)} bpm sur la FC tenue 30 s (artefact du capteur)`);
  // Une FC moyenne sur une durée longue ne peut pas dépasser celle d'une durée plus courte.
  const maxRef = valid(30) || valid(5);
  for (const p of points) {
    if (!p.outlier && maxRef && p.s > maxRef.s && p.value > maxRef.value) flag(p, 'Supérieure à la FC max observée');
  }
  const at = (s) => (valid(s) || {}).value || null;
  // FC seuil : FC moyenne de la meilleure heure (≈ course d'une heure, Friel) si cette heure était
  // un vrai effort soutenu, c.-à-d. proche de la meilleure FC sur 20 min ; sinon (simple sortie longue,
  // FC basse) règle du test de 20 min de Friel : 95 % de la meilleure FC moyenne sur 20 min.
  let lthr = null;
  const h20 = at(1200);
  const h60 = at(3600);
  if (h60 && (!h20 || h60 >= h20 * 0.96)) lthr = { value: Math.round(h60), method: 'Meilleure FC moyenne sur 60 min (effort soutenu)' };
  else if (h20) lthr = { value: Math.round(h20 * 0.95), method: '95 % de la meilleure FC moyenne sur 20 min (Friel)' };
  return {
    points,
    maxHr: at(5)
      ? { value: Math.round(at(5)), method: 'FC la plus haute tenue 5 s' }
      : at(30) ? { value: Math.round(at(30)), method: 'FC la plus haute tenue 30 s (pic sur 5 s écarté)' } : null,
    lthr,
  };
}

async function runFieldData(apiKey, athleteId, curves, gap) {
  const [resp, hr] = await Promise.all([
    fetchAthleteCurve(apiKey, athleteId, 'pace', { type: 'Run', curves, gap }),
    hrFieldData(apiKey, athleteId, 'Run', curves),
  ]);
  const records = RUN_DISTANCES.map((d) => {
    const p = curvePoint(resp, 'distance', d.m);
    if (!p) return null;
    const timeS = p.value;
    const vdot = d.m >= VDOT_MIN_DISTANCE_M ? Calc.vdotFromPerformance(d.m, timeS) : null;
    const rec = { distanceM: d.m, label: d.label, timeS, paceS: timeS / (d.m / 1000), vdot: vdot ? Math.round(vdot * 10) / 10 : null, activity: p.activity };
    if (d.m / timeS > RUN_MAX_SPEED) flag(rec, 'Vitesse impossible sur cette distance (trace GPS erronée)');
    return rec;
  }).filter(Boolean);
  // VDOT très au-dessus de tous les autres records : trace GPS raccourcie ou activité mal typée (vélo…).
  for (const r of records) {
    if (r.outlier || !r.vdot) continue;
    const others = records.filter((o) => o !== r && !o.outlier && o.vdot).map((o) => o.vdot);
    const ref = others.length ? Math.max(...others) : null;
    if (ref && r.vdot > ref * VDOT_OUTLIER_RATIO) flag(r, `VDOT ${r.vdot} très au-dessus des autres records (meilleur : ${ref})`);
  }

  const best = records.filter((r) => r.vdot && !r.outlier).sort((a, b) => b.vdot - a.vdot)[0] || null;
  const c = resp && resp.list && resp.list[0];
  let csModel = c && Array.isArray(c.paceModels) ? c.paceModels.find((m) => m.type === 'CS' && m.criticalSpeed > 0) : null;
  // Modèle de vitesse critique mal ajusté (points incohérents) ou hors de toute plausibilité.
  if (csModel && ((csModel.r2 != null && csModel.r2 < 0.9) || csModel.criticalSpeed > RUN_MAX_SPEED * 0.85)) csModel = null;

  return {
    records,
    vdot: best
      ? {
          value: best.vdot,
          from: best.label,
          thresholdSpeed: Calc.thresholdSpeedFromVdot(best.vdot),
          vmaKmh: Calc.vmaFromVdot(best.vdot),
        }
      : null,
    criticalSpeed: csModel ? { speed: csModel.criticalSpeed, dPrime: csModel.dPrime, r2: csModel.r2 } : null,
    hr,
  };
}

async function rideFieldData(apiKey, athleteId, curves) {
  const [resp, hr, profile] = await Promise.all([
    fetchAthleteCurve(apiKey, athleteId, 'power', { type: 'Ride', curves }),
    hrFieldData(apiKey, athleteId, 'Ride', curves),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const weight = profile && profile.icu_weight > 0 ? profile.icu_weight : null;
  const records = POWER_DURATIONS.map((d) => {
    const p = curvePoint(resp, 'secs', d.s);
    return p ? { ...d, watts: p.value, activity: p.activity } : null;
  }).filter(Boolean);
  const at = (s) => records.find((r) => r.s === s);
  const r1 = at(60);
  const r20 = at(1200);
  if (r1 && weight && r1.watts / weight > MAX_WKG_1MIN) flag(r1, `${Math.round((r1.watts / weight) * 10) / 10} W/kg sur 1 min : pic de capteur`);
  else if (r1 && r20 && r1.watts > r20.watts * POWER_SPIKE_RATIO) flag(r1, 'Plus de 3 fois la puissance 20 min : pic de capteur');
  // Pic sur 20 min (capteur mal calibré, home-trainer en ERG décroché) : incohérent avec le 5 min.
  const r5 = at(300);
  if (r20 && r5 && !r5.outlier && r20.watts > r5.watts) flag(r20, 'Supérieure à la puissance 5 min');

  const c = resp && resp.list && resp.list[0];
  const MODEL_LABELS = { MORTON_3P: 'Modèle Morton 3 paramètres', MS_2P: 'Modèle 2 paramètres', FFT_CURVES: 'Courbes FFT', ECP: 'Modèle ECP' };
  const estimates = (c && Array.isArray(c.powerModels) ? c.powerModels : [])
    .filter((m) => m.ftp > 0)
    .map((m) => ({ label: `eFTP Intervals.icu — ${MODEL_LABELS[m.type] || m.type}`, ftp: Math.round(m.ftp) }));
  if (r20 && !r20.outlier) estimates.push({ label: '95 % du meilleur 20 min', ftp: Math.round(Calc.ftpFrom20min(r20.watts)) });
  // Estimation qui s'écarte nettement des autres (modèle mal ajusté sur peu de points) : écartée.
  const ref = median(estimates.map((e) => e.ftp));
  for (const e of estimates) {
    if (ref && Math.abs(e.ftp - ref) / ref > MODEL_OUTLIER_RATIO) flag(e, `À plus de ${Math.round(MODEL_OUTLIER_RATIO * 100)} % de la médiane des estimations (${Math.round(ref)} W)`);
  }
  return { records, estimates, hr };
}

/** Estimations des paramètres d'un athlète à partir de ses records sur une période. */
async function getFieldData(apiKey, athleteId, { sport = 'Run', period = '90d', gap = false } = {}) {
  const curves = PERIODS.includes(period) ? period : '90d';
  return sport === 'Ride'
    ? { sport, period: curves, ...(await rideFieldData(apiKey, athleteId, curves)) }
    : { sport: 'Run', period: curves, gap: !!gap, ...(await runFieldData(apiKey, athleteId, curves, !!gap)) };
}

module.exports = { getAthleteSettings, saveSportSettings, saveHrSensor, getFieldData, validatePatch, EDITABLE_FIELDS, PERIODS };
