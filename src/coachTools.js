'use strict';

/**
 * Données de l'appli mises à disposition de Claude (onglet Claude) : état actuel joint à la première
 * question, puis outils de lecture. Aucun outil n'écrit : `proposer_seances` prépare des séances que
 * l'utilisateur ajoute lui-même au calendrier depuis l'interface.
 */
const { buildDashboardData, classifyPlannedSessions } = require('./dashboardData');
const { getPlannedCalendar, getWorkoutLibrary, getActivityIntervals } = require('./planningData');
const { getAthleteSettings, getFieldData, PERIODS } = require('./athleteData');
const { fetchCalendarEvents, fetchWellness, fetchAthleteProfile } = require('./intervalsApi');
const { parseDescriptionDurationMinutes } = require('./format');
const { addDaysIso, compareIso, dateOnly, todayIso, weekStartMonday } = require('./dateUtils');

const ZONES = ['EF', 'zone grise', 'sub-seuil', 'VO2'];
const SNAPSHOT_HISTORY_DAYS = 90;
const SNAPSHOT_WEEKS = 5;
const MAX_LIST_DAYS = 60;
const MAX_DETAILED_LIST_DAYS = 14; // au-delà, sans les étapes des séances
const MAX_INTERVALS = 50;
const NOTE_CHARS = 200;
const MAX_ANALYSIS_DAYS = 400;
const ACWR_WARMUP_DAYS = 35; // 4 semaines de charge chronique avant la première semaine demandée

const round = (v, digits = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : null);
/** Retire les valeurs vides : moins de texte à lire pour Claude. */
const compact = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== ''));

/**
 * Texte compact lu par Claude : les listes deviennent des tableaux « | » dont les noms de colonnes ne
 * sont écrits qu'une fois (environ deux fois moins de texte que du JSON).
 */
function toText(data) {
  const cell = (v) => (v == null ? '' : Array.isArray(v) ? v.join('/') : String(v).trim().replace(/\s*\|\s*/g, ' ').replace(/[ \t]*\r?\n/g, '⏎'));
  return Object.entries(data).map(([key, value]) => {
    if (value == null || (Array.isArray(value) && !value.length)) return null;
    if (Array.isArray(value) && typeof value[0] === 'object') {
      const columns = [...new Set(value.flatMap(Object.keys))];
      return [`# ${key}`, columns.join('|'), ...value.map((row) => columns.map((c) => cell(row[c])).join('|'))].join('\n');
    }
    return `${key} : ${typeof value === 'object' ? JSON.stringify(value) : value}`;
  }).filter(Boolean).join('\n');
}

function pace(speedMs) {
  if (!(speedMs > 0)) return null;
  const s = Math.round(1000 / speedMs);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}/km`;
}

/** Part de qualité pondérée (sub-seuil × 1 + VO2 × 2), comme les pastilles du calendrier. */
function qualityPct(minutes) {
  const total = minutes.reduce((t, v) => t + v, 0);
  return total > 0 ? round(((minutes[2] + minutes[3] * 2) / total) * 100) : null;
}

function isoDate(value, label) {
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) && !Number.isNaN(Date.parse(value)) && addDaysIso(value, 0) === value;
  if (!ok) throw new Error(`${label} invalide : format AAAA-MM-JJ attendu.`);
  return value;
}

function period({ debut, fin }, maxDays) {
  isoDate(debut, 'Date de début');
  isoDate(fin, 'Date de fin');
  if (compareIso(fin, debut) < 0) throw new Error('La date de fin précède la date de début.');
  if (compareIso(addDaysIso(debut, maxDays), fin) < 0) throw new Error(`Période trop longue : ${maxDays} jours au maximum.`);
}

// ── Synthèse hebdomadaire ────────────────────────────────────────────────────

/** Minutes par zone et par semaine (allure CAP + puissance vélo), réelles ou planifiées. */
function zonesByWeek(data, planned) {
  const out = new Map();
  const paceChart = data.paceZoneChart;
  const bike = data.powerZoneChart && data.powerZoneChart.bike;
  const sources = planned
    ? [paceChart && paceChart.planned, bike && bike.planned]
    : [paceChart && paceChart.pace, bike];
  for (const row of sources.flatMap((s) => (s && s.rows) || [])) {
    const acc = out.get(row.week) || [0, 0, 0, 0];
    row.minutes.forEach((m, i) => { acc[i] += m || 0; });
    out.set(row.week, acc);
  }
  return out;
}

function weeklyRows(data) {
  const { acwrChart: a, capChart: cap, bikeChart: bike, trimpChart: trimp, efficiencyChart: ef } = data;
  const load = a.weeklyLoad;
  const real = zonesByWeek(data, false);
  const plan = zonesByWeek(data, true);
  const at = (weeks, values, week, digits) => {
    const i = weeks.indexOf(week);
    return i < 0 || !values ? null : round(values[i], digits);
  };
  return load.weeks.map((week, i) => {
    const current = week === load.currentWeek;
    const future = load.currentWeek && week > load.currentWeek;
    const zones = future ? plan.get(week) : real.get(week);
    const rest = current ? plan.get(week) : null;
    return compact({
      semaine: week,
      statut: current ? 'en cours (incomplète)' : future ? 'planifiée' : null,
      charge: future ? round(load.planned[i]) : round(load.real[i]),
      charge_restant_a_faire: current ? round(load.planned[i]) : null,
      acwr: future ? at(a.forecast.weeks, a.forecast.acwr, week, 2) : at(a.weeks, a.acwr, week, 2),
      acwr_si_plan_suivi: current ? at(a.forecast.weeks, a.forecast.acwr, week, 2) : null,
      course_h: future ? at(cap.plannedWeeks, cap.plannedHeures, week, 1) : at(cap.weeks, cap.heures, week, 1),
      course_km: at(cap.weeks, cap.km, week),
      course_dplus: at(cap.weeks, cap.dplus, week),
      velo_h: future ? at(bike.plannedWeeks, bike.plannedHeures, week, 1) : at(bike.weeks, bike.heures, week, 1),
      velo_km: at(bike.weeks, bike.km, week),
      trimp: future ? null : at(trimp.weeks, trimp.trimp, week),
      min_par_zone: zones ? zones.map((m) => round(m)) : null,
      qualite_pct: zones ? qualityPct(zones) : null,
      min_par_zone_restant: rest ? rest.map((m) => round(m)) : null,
      ef_course: at(ef.weeks, ef.run, week, 4),
      ef_velo: at(ef.weeks, ef.bike, week, 2),
    });
  });
}

/** Courses, notes de cycle et vacances du calendrier (la date de fin d'Intervals.icu est exclue). */
async function calendarMarkers(apiKey, athleteId, start, end) {
  const events = (await fetchCalendarEvents(apiKey, start, end, athleteId)) || [];
  const rows = events
    .map((e) => ({ ...e, category: String(e.category || '').toUpperCase(), date: dateOnly(e.start_date_local || e.start_date) }))
    .filter((e) => e.date)
    .sort((a, b) => compareIso(a.date, b.date));
  return {
    courses: rows.filter((e) => e.category.startsWith('RACE_')).map((e) => compact({
      date: e.date,
      nom: e.name,
      priorite: e.category.slice(-1),
      type: e.type,
      distance_km: e.distance > 0 ? round(e.distance / 1000, 1) : null,
      duree_min: e.moving_time > 0 ? round(e.moving_time / 60) : null,
      notes: e.description ? String(e.description).slice(0, NOTE_CHARS) : null,
    })),
    cycles_et_notes: rows.filter((e) => ['NOTE', 'HOLIDAY', 'INJURED', 'SICK'].includes(e.category)).map((e) => {
      const until = e.end_date_local ? addDaysIso(dateOnly(e.end_date_local), -1) : null;
      return compact({
        debut: e.date,
        fin: until && until > e.date ? until : null,
        nom: e.name,
        type: e.category === 'NOTE' ? null : e.category,
        notes: e.description ? String(e.description).slice(0, NOTE_CHARS) : null,
      });
    }),
  };
}

function settingsSummary(s) {
  const sport = (x) => (x ? compact({
    allure_seuil: pace(x.threshold_pace),
    fc_seuil: x.lthr,
    fc_max: x.max_hr,
    ftp_w: x.ftp,
    bornes_hautes_zones_fc: x.hr_zones,
    bornes_hautes_zones_allure_pct: x.pace_zones,
    bornes_hautes_zones_puissance_pct: x.power_zones,
  }) : null);
  return compact({ poids_kg: s.weight, fc_repos: s.restingHr, course: sport(s.run), velo: sport(s.ride) });
}

/** État actuel joint à la première question d'une conversation (sans nom ni identité). */
async function buildSnapshot(apiKey, athleteId) {
  const today = todayIso();
  const [data, settings, markers] = await Promise.all([
    buildDashboardData({ apiKey, athleteId, historyStart: addDaysIso(today, -SNAPSHOT_HISTORY_DAYS), historyEnd: today }),
    getAthleteSettings(apiKey, athleteId).then(settingsSummary).catch(() => null),
    calendarMarkers(apiKey, athleteId, addDaysIso(today, -30), addDaysIso(today, 365)).catch(() => null),
  ]);
  // Courses sur un an, mais seulement les cycles des prochains mois.
  if (markers) markers.cycles_et_notes = markers.cycles_et_notes.filter((c) => compareIso(c.debut, addDaysIso(today, 90)) <= 0);
  const base = compact({ reglages: settings, ...(markers || {}) });
  if (data.empty) return { ...base, remarque: `Aucune activité sur les ${SNAPSHOT_HISTORY_DAYS} derniers jours.` };
  const from = addDaysIso(weekStartMonday(today), -7 * SNAPSHOT_WEEKS);
  const d = data.dailyAcwrChart.today;
  const w = data.wellnessChart;
  const last = w.dates.length - 1;
  return {
    ...base,
    charge_chronique: round(data.acwrChart.currentChronicLoad),
    acwr_glissant_7j_28j: d ? round(d.acwr, 2) : null,
    bien_etre: last >= 0 ? compact({
      date: w.dates[last],
      hrv_moy_7j: round(w.hrvRoll7[last]),
      fc_repos_moy_7j: round(w.rhrRoll7[last]),
      tendance: w.trend && w.trend.message,
    }) : null,
    semaines: weeklyRows(data).filter((r) => r.semaine >= from),
  };
}

// ── Outils ───────────────────────────────────────────────────────────────────

const tool = (name, description, properties) => ({
  name,
  description,
  strict: true,
  input_schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});
const date = (description) => ({ type: 'string', description: `${description} (AAAA-MM-JJ)` });

const TOOLS = [
  tool('analyser_periode', `Synthèse hebdomadaire d'une période passée (${MAX_ANALYSIS_DAYS} jours max) : charge, ACWR, volumes, TRIMP, zones, qualité. Seulement au-delà des ${SNAPSHOT_WEEKS} semaines déjà fournies.`, {
    debut: date('Premier jour'),
    fin: date('Dernier jour'),
  }),
  tool('lister_seances', `Séances prévues et réalisées (${MAX_LIST_DAYS} jours max, passé ou futur), avec leurs identifiants. Étapes des séances à venir fournies jusqu'à ${MAX_DETAILED_LIST_DAYS} jours. Demande la période la plus courte utile.`, {
    debut: date('Premier jour'),
    fin: date('Dernier jour'),
  }),
  tool('detail_seance', "Intervalles d'une séance réalisée, pour juger son exécution.", {
    activity_id: { type: 'string', description: 'activity_id renvoyé par lister_seances' },
  }),
  tool('bien_etre', `Relevés quotidiens (${MAX_LIST_DAYS} jours max) : HRV, FC de repos, sommeil, ressentis, poids.`, {
    debut: date('Premier jour'),
    fin: date('Dernier jour'),
  }),
  tool('records', 'Meilleures performances et seuils estimés.', {
    sport: { type: 'string', enum: ['Run', 'Ride'] },
    periode: { type: 'string', enum: PERIODS },
  }),
  tool('bibliotheque', 'Séances types enregistrées, avec leur description. À consulter avant de proposer des séances.', {}),
  tool('proposer_seances', "Affiche des séances que l'utilisateur ajoutera lui-même au calendrier, et renvoie le bilan des semaines concernées. N'écrit rien.", {
    seances: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          date: date('Jour de la séance, aujourd’hui ou plus tard'),
          type: { type: 'string', enum: ['Run', 'TrailRun', 'Ride', 'WeightTraining'] },
          nom: { type: 'string', description: 'Nom de la séance de la bibliothèque si elle en vient' },
          duree_min: { type: 'integer', description: 'Durée totale en minutes' },
          rpe: { type: 'integer', description: 'Effort attendu, de 1 à 10' },
          description: { type: 'string', description: 'Étapes au format Intervals.icu' },
          remplace_id: { type: ['integer', 'null'], description: 'event_id de la séance planifiée à remplacer, sinon null' },
        },
        required: ['date', 'type', 'nom', 'duree_min', 'rpe', 'description', 'remplace_id'],
        additionalProperties: false,
      },
    },
  }),
];

const TOOL_LABELS = {
  analyser_periode: 'Analyse de la période',
  lister_seances: 'Lecture du calendrier',
  detail_seance: 'Détail de la séance',
  bien_etre: 'Récupération (HRV, sommeil)',
  records: 'Records et seuils',
  bibliotheque: 'Bibliothèque de séances',
  proposer_seances: 'Préparation des séances',
};

const STATUS = { done: 'réalisée', missed: 'manquée', today: 'prévue aujourd’hui', upcoming: 'à venir', extra: 'hors plan' };

function sessionRow(s) {
  const done = s.realMovingTime != null;
  const type = s.realType || s.type;
  return compact({
    date: s.date,
    nom: s.name,
    type,
    statut: STATUS[s.status] || s.status,
    event_id: s.status === 'extra' ? null : s.id,
    activity_id: s.activityId,
    prevu_min: s.status === 'extra' ? null : round(s.movingTime / 60),
    prevu_charge: s.plannedLoad,
    prevu_rpe: s.status === 'extra' ? null : s.rpe,
    reel_min: done ? round(s.realMovingTime / 60) : null,
    reel_charge: s.realLoad,
    reel_rpe: s.realRpe,
    km: done && s.realDistanceM > 0 ? round(s.realDistanceM / 1000, 1) : null,
    dplus: done && s.realElevationM > 0 ? round(s.realElevationM) : null,
    allure: done && /run/i.test(type) ? pace(s.realAvgSpeedMs) : null,
    watts_norm: s.realNormPower,
    commentaire: s.realNote ? String(s.realNote).slice(0, 250) : null,
    prevu_min_par_zone: s.zones ? s.zones.minutes.map((m) => round(m)) : null,
    description: !done && s.description ? String(s.description).slice(0, 400) : null,
  });
}

/** Contrôle et complète les séances proposées, puis calcule le bilan des semaines concernées. */
async function proposeSessions(apiKey, athleteId, { seances }) {
  if (!Array.isArray(seances) || !seances.length) throw new Error('Aucune séance à proposer.');
  if (seances.length > 40) throw new Error('40 séances au maximum par proposition.');
  const today = todayIso();
  for (const s of seances) {
    isoDate(s.date, `Date de « ${s.nom} »`);
    if (compareIso(s.date, today) < 0) throw new Error(`« ${s.nom} » est dans le passé (${s.date}).`);
    if (!String(s.nom || '').trim()) throw new Error('Nom de séance manquant.');
    if (!(s.rpe >= 1 && s.rpe <= 10)) throw new Error(`RPE de « ${s.nom} » hors de 1-10.`);
    if (!(s.duree_min >= 5 && s.duree_min <= 1440)) throw new Error(`Durée de « ${s.nom} » invalide.`);
  }
  const dates = seances.map((s) => s.date).sort(compareIso);
  const firstWeek = weekStartMonday(dates[0]);
  const lastDay = addDaysIso(weekStartMonday(dates[dates.length - 1]), 6);
  if (compareIso(addDaysIso(firstWeek, MAX_LIST_DAYS), lastDay) < 0) throw new Error(`Proposition limitée à ${MAX_LIST_DAYS} jours.`);

  const replacedIds = new Set(seances.map((s) => s.remplace_id).filter((id) => id != null).map(String));
  // 4 semaines avant (charge chronique) et 3 mois après (séance déplacée depuis plus loin).
  const [calendar, markers, profile] = await Promise.all([
    getPlannedCalendar(apiKey, athleteId, addDaysIso(firstWeek, -28), addDaysIso(lastDay, 90)),
    calendarMarkers(apiKey, athleteId, firstWeek, lastDay),
    fetchAthleteProfile(apiKey, athleteId).catch(() => null),
  ]);
  const replaceable = new Map(calendar.filter((e) => ['today', 'upcoming'].includes(e.status)).map((e) => [String(e.id), e]));
  for (const id of replacedIds) {
    if (!replaceable.has(id)) throw new Error(`Aucune séance à venir ne porte l'identifiant ${id} : vérifie avec lister_seances.`);
  }

  const zones = classifyPlannedSessions(profile, seances.map((s, i) => ({ key: String(i), type: s.type, description: s.description })));
  const sessions = seances.map((s, i) => {
    // La durée écrite dans les étapes fait foi : c'est elle qu'Intervals.icu applique.
    const minutes = parseDescriptionDurationMinutes(s.description) || s.duree_min;
    const old = s.remplace_id != null ? replaceable.get(String(s.remplace_id)) : null;
    return {
      date: s.date,
      type: s.type,
      nom: String(s.nom).trim().slice(0, 120),
      duree_min: minutes,
      rpe: s.rpe,
      charge: round(minutes * s.rpe),
      description: String(s.description || ''),
      min_par_zone: zones[i] ? zones[i].minutes.map((m) => round(m)) : null,
      remplace: old ? { event_id: old.id, nom: old.name, date: old.date } : null,
    };
  });

  const kept = calendar.filter((e) => !replacedIds.has(String(e.id)));
  // Charge d'une semaine : réel pour les séances faites, prévu pour celles à venir, plus la proposition.
  const loadCache = new Map();
  const weekLoad = (week) => {
    if (!loadCache.has(week)) {
      const inWeek = (d) => weekStartMonday(d) === week;
      loadCache.set(week, kept.filter((e) => inWeek(e.date)).reduce((t, e) => t + ((['today', 'upcoming'].includes(e.status) ? e.plannedLoad : e.realLoad) || 0), 0)
        + sessions.filter((s) => inWeek(s.date)).reduce((t, s) => t + s.charge, 0));
    }
    return loadCache.get(week);
  };
  const bilan = [...new Set(sessions.map((s) => weekStartMonday(s.date)))].sort(compareIso).map((week) => {
    const inWeek = (d) => weekStartMonday(d) === week;
    const chronic = [1, 2, 3, 4].reduce((t, k) => t + weekLoad(addDaysIso(week, -7 * k)), 0) / 4;
    const minutes = [0, 0, 0, 0];
    const add = (m) => (m || []).forEach((v, i) => { minutes[i] += v; });
    kept.filter((e) => inWeek(e.date) && e.status !== 'missed' && e.zones).forEach((e) => add(e.zones.minutes));
    sessions.filter((s) => inWeek(s.date)).forEach((s) => add(s.min_par_zone));
    return compact({
      semaine: week,
      charge: round(weekLoad(week)),
      acwr: chronic > 0 ? round(weekLoad(week) / chronic, 2) : null,
      min_par_zone: minutes.map((m) => round(m)),
      qualite_pct: qualityPct(minutes),
      deja_au_calendrier: kept.filter((e) => inWeek(e.date) && e.status !== 'missed').map((e) => `${e.date} ${e.name}`),
      courses: markers.courses.filter((r) => inWeek(r.date)).map((r) => `${r.date} ${r.nom}`),
    });
  });
  return { seances: sessions, bilan };
}

const HANDLERS = {
  async analyser_periode(apiKey, athleteId, input) {
    period(input, MAX_ANALYSIS_DAYS);
    const today = todayIso();
    const start = weekStartMonday(input.debut);
    const end = compareIso(input.fin, today) > 0 ? today : input.fin;
    if (compareIso(end, start) < 0) throw new Error('Cette période est à venir : utilise lister_seances.');
    const data = await buildDashboardData({ apiKey, athleteId, historyStart: addDaysIso(start, -ACWR_WARMUP_DAYS), historyEnd: end, periodStart: start });
    if (data.empty) return { remarque: data.message };
    const { totalLoad, totalTime, totalDplus, sessions } = data.kpis;
    return {
      total: { charge: round(totalLoad), heures: round(totalTime / 3600, 1), dplus: round(totalDplus), seances: sessions },
      semaines: weeklyRows(data).filter((r) => r.semaine >= start && r.semaine <= end),
    };
  },
  async lister_seances(apiKey, athleteId, input) {
    period(input, MAX_LIST_DAYS);
    const [calendar, markers] = await Promise.all([
      getPlannedCalendar(apiKey, athleteId, input.debut, input.fin),
      calendarMarkers(apiKey, athleteId, input.debut, input.fin),
    ]);
    const detailed = compareIso(addDaysIso(input.debut, MAX_DETAILED_LIST_DAYS), input.fin) >= 0;
    return { seances: calendar.map((s) => ({ ...sessionRow(s), ...(detailed ? {} : { description: undefined }) })).map(compact), ...markers };
  },
  async detail_seance(apiKey, athleteId, { activity_id: id }) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(id))) throw new Error('Identifiant de séance invalide.');
    const { intervals, zones } = await getActivityIntervals(apiKey, id, { athleteId });
    return {
      min_par_zone: zones && Array.isArray(zones.minutes) ? zones.minutes.map((m) => round(m)) : null,
      intervalles: intervals.slice(0, MAX_INTERVALS).map((iv) => compact({
        n: iv.index,
        type: iv.typeLabel,
        duree_s: round(iv.movingTime),
        m: round(iv.distanceM),
        allure: pace(iv.avgSpeedMs),
        gap: pace(iv.gapMs),
        w: iv.avgWatts,
        fc_moy: iv.avgHr,
        fc_max: iv.maxHr,
        dplus: iv.elevationGainM > 0 ? round(iv.elevationGainM) : null,
        zone: ZONES[iv.zone] || null,
      })),
    };
  },
  async bien_etre(apiKey, athleteId, input) {
    period(input, MAX_LIST_DAYS);
    const rows = (await fetchWellness(apiKey, input.debut, input.fin, athleteId)) || [];
    const days = rows.map((w) => compact({
      date: w.id,
      hrv: w.hrv,
      fc_repos: w.restingHR,
      sommeil_h: w.sleepSecs > 0 ? round(w.sleepSecs / 3600, 1) : null,
      score_sommeil: w.sleepScore,
      courbatures: w.soreness,
      fatigue: w.fatigue,
      stress: w.stress,
      humeur: w.mood,
      blessure: w.injury,
      poids: w.weight,
      commentaire: w.comments ? String(w.comments).slice(0, NOTE_CHARS) : null,
    })).filter((d) => Object.keys(d).length > 1);
    return { echelle: 'Ressentis Intervals.icu : 1 = bien, 4 = mauvais', jours: days };
  },
  async records(apiKey, athleteId, { sport, periode }) {
    const d = await getFieldData(apiKey, athleteId, { sport, period: periode });
    const ok = (list) => (list || []).filter((r) => !r.outlier);
    return compact({
      records: ok(d.records).map((r) => compact({
        effort: r.label,
        temps_s: round(r.timeS),
        allure: r.distanceM ? pace(r.distanceM / r.timeS) : null,
        watts: r.watts,
        vdot: r.vdot,
        date: r.activity && r.activity.date,
        course: (r.activity && r.activity.race) || null,
      })),
      vdot: d.vdot ? { valeur: d.vdot.value, issu_de: d.vdot.from, allure_seuil_estimee: pace(d.vdot.thresholdSpeed), vma_kmh: round(d.vdot.vmaKmh, 1) } : null,
      vitesse_critique: d.criticalSpeed ? pace(d.criticalSpeed.speed) : null,
      ftp_estimees: d.estimates ? ok(d.estimates).map((e) => ({ methode: e.label, w: e.ftp })) : null,
      fc_seuil_estimee: d.hr && d.hr.lthr,
      fc_max_observee: d.hr && d.hr.maxHr,
    });
  },
  async bibliotheque(apiKey) {
    const { workouts } = await getWorkoutLibrary(apiKey);
    return {
      seances: workouts.map((w) => compact({
        nom: w.name,
        type: w.type,
        dossier: w.folderPath,
        duree_min: w.moving_time > 0 ? round(w.moving_time / 60) : null,
        rpe: w.icu_rpe,
        description: String(w.description || '').trim(),
      })),
    };
  },
  proposer_seances: proposeSessions,
};

async function runTool(name, apiKey, athleteId, input) {
  if (!Object.hasOwn(HANDLERS, name)) throw new Error(`Outil inconnu : ${name}`);
  return HANDLERS[name](apiKey, athleteId, input || {});
}

module.exports = { TOOLS, TOOL_LABELS, buildSnapshot, runTool, toText };
