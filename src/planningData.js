'use strict';

const { orElse, fetchIntervalsEvents, fetchCalendarEvents, fetchWorkoutLibrary, fetchWorkoutFolders, fetchActivity, fetchActivityIntervals, fetchWatchLaps, fetchActivityStreams, fetchActivityMessages, fetchAthleteProfile } = require('./intervalsApi');
const { applyWatchLaps, sanitizeTargets, rebuildLaps, splitByKm, splitLongRestLaps } = require('./lapDetection');
const { prepareActivities, calculatePlanningTargets, effectiveRpeForPlanned } = require('./calculations');
const { dateOnly, addDaysIso, weekStartMonday, todayIso, compareIso } = require('./dateUtils');
const { fmtTime } = require('./format');
const sessionLoad = require('./sessionLoad.json');
const { classifyPlannedSessions, realizedActivityZones, buildDailyAcwr } = require('./dashboardData');
const { linkSameDay } = require('./sessionLink');
const { dplusOf } = require('./raceEvents');
const { distanceFromName } = require('./racePrediction');

const RACE_CATEGORIES = ['RACE_A', 'RACE_B', 'RACE_C'];

const NUM = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

/** Charge chronique actuelle (pour le planificateur de semaine). */
async function getChronicLoad(apiKey, athleteId, historyStart, historyEnd) {
  const rawEvents = await fetchIntervalsEvents(apiKey, historyStart, historyEnd, athleteId);
  const df = prepareActivities(rawEvents);
  if (!df.length) return null;

  const targets = calculatePlanningTargets(df);
  if (!targets) return null;

  // ACWR du jour, le même que celui du Dashboard.
  const today = todayIso();
  const daily = buildDailyAcwr(df, [], today, today).today;
  return { ...targets, acwrToday: daily ? daily.acwr : null };
}

/** Athlète dont lire les notes sur l'activité ; null si elle n'a aucun message (`icu_chat_id` absent). */
const noteAuthorId = (activity) => (activity.icu_chat_id != null ? activity.icu_athlete_id || null : null);

/**
 * Notes laissées par l'athlète sur une activité (messages Intervals.icu, sans ceux du coach ou
 * d'autres personnes), de la plus ancienne à la plus récente : [{ date, text }].
 */
async function getActivityNotes(apiKey, activityId, authorId) {
  const [messages, author] = await Promise.all([
    fetchActivityMessages(apiKey, activityId),
    authorId || fetchActivity(apiKey, activityId).then((a) => a.icu_athlete_id),
  ]);
  return messages
    .filter((m) => m && !m.deleted && m.athlete_id === author && String(m.content || '').trim())
    .sort((a, b) => String(a.created).localeCompare(String(b.created)))
    .map((m) => ({ date: m.created || null, text: String(m.content).trim() }));
}

/**
 * Séances planifiées existantes (catégories WORKOUT / PLAN) sur une période, enrichies du statut de
 * réalisation (`done`/`missed`/`today`/`upcoming`, via le lien `paired_activity_id` -> activité réelle,
 * même logique que dashboardData.js's buildCurrentWeekSessions) et du % de complétion de la charge
 * Foster prévue vs réellement effectuée — sert au code couleur des séances passées côté calendrier.
 * Inclut aussi les activités réelles non planifiées ("hors plan", `status: 'extra'`) de la période et,
 * avec `races`, les courses (RACE_A/B/C, `isRace`).
 */
async function getPlannedCalendar(apiKey, athleteId, start, end, { races = false } = {}) {
  // Trois lectures indépendantes, lancées ensemble : le calendrier n'attend que la plus lente.
  const [raw, rawActivities, profile] = await Promise.all([
    fetchCalendarEvents(apiKey, start, end, athleteId),
    fetchIntervalsEvents(apiKey, start, end, athleteId),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const df = prepareActivities(rawActivities);
  const dfById = new Map(df.filter((a) => a.id != null).map((a) => [String(a.id), a]));
  const today = todayIso();

  // Séances faites mais non liées par Intervals.icu : rapprochées ici (même jour, même sport).
  const events = linkSameDay(raw, df);
  const isRaceEvent = (e) => RACE_CATEGORIES.includes(String(e.category || '').toUpperCase());
  const plannedRaw = events.filter((e) => ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase()));
  // Minutes par zone (EF / grise / sub-seuil / VO2) de chaque séance, d'après son workout_doc :
  // alimente le graphique "Travail par zone" du calendrier.
  const zonesById = classifyPlannedSessions(
    profile,
    plannedRaw.filter((e) => e.id != null).map((e) => ({ key: String(e.id), type: e.type, description: e.description, workoutDoc: e.workout_doc }))
  );

  const linkedActivityIds = new Set(
    [...plannedRaw, ...(races ? events.filter(isRaceEvent) : [])].filter((e) => e.paired_activity_id != null).map((e) => String(e.paired_activity_id))
  );

  const planned = [...plannedRaw, ...(races ? events.filter(isRaceEvent) : [])].map((e) => {
    const isRace = isRaceEvent(e);
    const date = dateOnly(e.start_date_local || e.start_date);
    const movingTime = e.moving_time || 0;
    // rpe effectif (icu_rpe réel s'il existe, sinon heuristique par nom/sport) : même logique que le
    // dashboard/aide-planif pour que la charge Foster affichée soit cohérente partout.
    const rpe = isRace ? sessionLoad.race.rpe : effectiveRpeForPlanned(e.type, e.name, e.icu_rpe);
    const plannedLoad = Math.round((rpe * movingTime) / 60);
    // Intervals.icu ne renvoie PAS `activity_id` sur les événements calendrier réalisés : le lien
    // vers l'activité réelle se fait via `paired_activity_id` (id de l'activité, ex. "i123456").
    const real = e.paired_activity_id != null ? dfById.get(String(e.paired_activity_id)) : null;
    const done = !!real;

    let status;
    if (done) status = 'done';
    else if (compareIso(date, today) < 0) status = isRace ? 'past' : 'missed';
    else if (date === today) status = 'today';
    else status = 'upcoming';

    const realLoad = real ? Math.round(real.foster_load) : null;
    const completionPct = plannedLoad > 0 && !isRace ? Math.round(((realLoad || 0) / plannedLoad) * 100) : null;

    return {
      id: e.id ?? null,
      date,
      name: e.name || '',
      type: e.type || '',
      description: e.description || '',
      temps: movingTime ? fmtTime(movingTime) : '',
      movingTime,
      rpe,
      trainingLoad: e.icu_training_load ?? null,
      externalId: e.external_id ?? '',
      activityId: e.paired_activity_id ?? null,
      status,
      plannedLoad,
      realLoad,
      completionPct,
      realRpe: real ? real.icu_rpe : null,
      realMovingTime: real ? real.moving_time : null,
      realDistanceM: real ? real.distance : null,
      realType: real ? real.type || null : null, // sport réellement pratiqué (peut différer du prévu)
      realElevationM: real ? real.total_elevation_gain : null,
      realAvgSpeedMs: real && Number.isFinite(real.average_speed) ? real.average_speed : null,
      realAvgWatts: real && Number.isFinite(real.icu_average_watts) ? Math.round(real.icu_average_watts) : null,
      realAvgHr: real && Number.isFinite(real.average_heartrate) ? Math.round(real.average_heartrate) : null,
      realNormPower: real && Number.isFinite(real.icu_weighted_avg_watts) ? Math.round(real.icu_weighted_avg_watts) : null,
      realNote: real ? real.description || '' : '',
      noteAuthorId: real ? noteAuthorId(real) : null,
      zones: e.id != null ? zonesById[String(e.id)] || null : null,
      ...(isRace ? {
        isRace: true,
        priority: String(e.category).slice(-1).toUpperCase(),
        distanceM: NUM(e.distance, 0) || distanceFromName(e.name) || null,
        dplusM: dplusOf(e.description),
      } : {}),
    };
  });

  // Activités réelles jamais liées à un événement planifié (catégorie de sport réel, jamais
  // WORKOUT/PLAN puisque prepareActivities les exclut déjà) — affichées à part comme "hors plan".
  const extra = df
    .filter((a) => a.id != null && !linkedActivityIds.has(String(a.id)))
    .map((a) => ({
      id: `activity-${a.id}`,
      date: a.date,
      name: a.name || '',
      type: a.type || '',
      description: a.description || '',
      temps: a.moving_time ? fmtTime(a.moving_time) : '',
      movingTime: a.moving_time || 0,
      rpe: null,
      trainingLoad: null,
      externalId: '',
      activityId: a.id,
      status: 'extra',
      plannedLoad: null,
      realLoad: Math.round(a.foster_load || 0),
      completionPct: null,
      realRpe: a.icu_rpe ?? null,
      realMovingTime: a.moving_time || null,
      realDistanceM: a.distance ?? null,
      realElevationM: a.total_elevation_gain ?? null,
      realAvgSpeedMs: Number.isFinite(a.average_speed) ? a.average_speed : null,
      realAvgWatts: Number.isFinite(a.icu_average_watts) ? Math.round(a.icu_average_watts) : null,
      realAvgHr: Number.isFinite(a.average_heartrate) ? Math.round(a.average_heartrate) : null,
      realNormPower: Number.isFinite(a.icu_weighted_avg_watts) ? Math.round(a.icu_weighted_avg_watts) : null,
      realNote: a.description || '',
      noteAuthorId: noteAuthorId(a),
    }));

  return [...planned, ...extra].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

/** Séances planifiées et courses d'une période, sans les activités réalisées : export CSV du planning. */
async function getPlannedCalendarWithRaces(apiKey, athleteId, start, end) {
  const raw = await fetchCalendarEvents(apiKey, start, end, athleteId);
  if (!raw || !raw.length) return [];

  return raw
    .filter((e) => ['WORKOUT', 'PLAN', ...RACE_CATEGORIES].includes(String(e.category || '').toUpperCase()))
    .map((e) => {
      const category = String(e.category || '').toUpperCase();
      const isRace = RACE_CATEGORIES.includes(category);
      return {
        id: e.id ?? null,
        date: dateOnly(e.start_date_local || e.start_date),
        name: e.name || '',
        type: e.type || '',
        category,
        description: e.description || '',
        temps: e.moving_time ? fmtTime(e.moving_time) : '',
        movingTime: e.moving_time || 0,
        rpe: isRace ? sessionLoad.race.rpe : effectiveRpeForPlanned(e.type, e.name, e.icu_rpe),
        trainingLoad: e.icu_training_load ?? null,
        externalId: e.external_id ?? '',
      };
    })
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

/**
 * Aplati récursivement l'arborescence de dossiers Intervals.icu en une liste de dossiers
 * {id, name, path} et un Map<workoutId, folderPath> pour ranger les séances de la bibliothèque.
 */
function flattenWorkoutFolders(nodes, parentPath = []) {
  const folders = [];
  const workoutFolderPath = new Map();
  for (const node of nodes || []) {
    if (String(node.type).toUpperCase() === 'FOLDER') {
      const path = [...parentPath, node.name || 'Sans nom'];
      folders.push({ id: node.id, name: node.name || 'Sans nom', path: path.join(' / ') });
      const nested = flattenWorkoutFolders(node.children, path);
      folders.push(...nested.folders);
      for (const [wid, wpath] of nested.workoutFolderPath) workoutFolderPath.set(wid, wpath);
    } else if (node && node.id != null) {
      workoutFolderPath.set(node.id, parentPath.join(' / '));
    }
  }
  return { folders, workoutFolderPath };
}

/**
 * Bibliothèque de séances Intervals.icu, TOUJOURS lue sur le compte principal (athlete "0") :
 * la bibliothèque appartient au coach, pas à l'athlète actuellement sélectionné dans le sélecteur
 * (un athlète coaché n'a le plus souvent aucune séance dans sa propre bibliothèque), donc changer
 * d'athlète ne doit jamais la vider. Chaque séance est annotée avec son dossier/sous-dossier
 * Intervals.icu (folderPath) pour permettre de les ranger dans l'UI.
 */
async function getWorkoutLibrary(apiKey) {
  const [workouts, folderTree] = await Promise.all([fetchWorkoutLibrary(apiKey, '0'), fetchWorkoutFolders(apiKey, '0')]);
  const { folders, workoutFolderPath } = flattenWorkoutFolders(folderTree);

  return {
    folders,
    workouts: workouts.map((w) => ({ ...w, folderPath: workoutFolderPath.get(w.id) || '' })),
  };
}

// WORK/RECOVERY volontairement omis (pas de traduction) : ne jamais retomber sur `iv.type` brut en
// dessous, sinon ces valeurs Intervals.icu non traduites ("WORK"/"RECOVERY") refont surface telles quelles.
const INTERVAL_TYPE_LABELS = { WARMUP: 'Échauffement', COOLDOWN: 'Retour au calme', REST: 'Repos' };

const G = 9.81; // accélération de la pesanteur (m/s²)
const BIKE_MASS_KG = 8; // masse vélo approximative, ajoutée au poids du cycliste pour la physique
const RUN_COST_PER_M = 1.0; // J/kg/m : coût mécanique approximatif de la course à plat (~1/4 du coût métabolique ~1 kcal/kg/km)
const RIDE_CRR = 0.005; // coefficient de résistance au roulement (route)
const RIDE_CDA = 0.3; // aire frontale x Cx approximative (position cocottes)
const AIR_DENSITY = 1.225; // kg/m³, niveau de la mer

/**
 * Quand Intervals.icu n'a pas mesuré de puissance sur l'intervalle (pas de capteur), estimation
 * physique grossière à partir du poids de l'athlète, du D+, du temps et de la distance : puissance
 * d'ascension (poids × g × D+ / temps) + puissance horizontale (coût de la course pour la CAP,
 * frottements de roulement + traînée aérodynamique pour le vélo, avec des constantes fixes — pas de
 * vent/position/Crr réels). Approximation à ne jamais présenter comme une mesure exacte.
 */
function estimateAvgWatts({ sportKey, weightKg, distanceM, elevationGainM, movingTimeS }) {
  if (!(weightKg > 0) || movingTimeS <= 0) return null;
  const speedMs = distanceM > 0 ? distanceM / movingTimeS : 0;
  const gain = elevationGainM || 0;

  if (sportKey === 'Ride') {
    const mass = weightKg + BIKE_MASS_KG;
    const climbW = (mass * G * gain) / movingTimeS;
    const rollW = RIDE_CRR * mass * G * speedMs;
    const aeroW = 0.5 * AIR_DENSITY * RIDE_CDA * speedMs ** 3;
    return Math.round(climbW + rollW + aeroW);
  }
  if (sportKey === 'Run') {
    const climbW = (weightKg * G * gain) / movingTimeS;
    const flatW = weightKg * RUN_COST_PER_M * speedMs;
    return Math.round(climbW + flatW);
  }
  return null;
}

/**
 * Détail par intervalle (splits/laps calculés par Intervals.icu) d'une activité réelle, pour
 * l'analyse avancée d'une séance. Intervals.icu ne fournit pas la perte d'altitude par intervalle
 * (seulement le gain net) : `elevationLossM` est donc une approximation à partir de la pente
 * moyenne quand elle est négative (descente nette sur l'intervalle).
 */
async function getActivityIntervals(apiKey, activityId, { athleteId = '0', sportKey, targets: rawTargets } = {}) {
  const [raw, profile, activity] = await Promise.all([
    fetchActivityIntervals(apiKey, activityId),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
    fetchActivity(apiKey, activityId).catch(orElse(null)),
  ]);
  let list = (raw && Array.isArray(raw.icu_intervals) ? raw.icu_intervals : []).filter(
    (iv) => NUM(iv.distance, 0) > 0 || NUM(iv.moving_time, 0) > 0
  );
  // Tours recalculés indépendamment de la montre (tours auto…), voir lapDetection.js :
  //  - séance avec répétitions prévues : répétitions retrouvées, échauffement / récups / retour au
  //    calme redécoupés au km quand ils dépassent 1 km ;
  //  - course sans répétition prévue : un tour par km.
  let lapsSource = 'intervals';
  const targets = sanitizeTargets(rawTargets);
  const isRun = sportKey === 'Run';
  // Durée, distance et allure de chaque tour telles que la montre les a enregistrées. Inutile pour une
  // course sans répétition prévue (un tour par km, calculé plus bas).
  const runActivity = isRun || (!sportKey && /run/i.test((activity && activity.type) || ''));
  if (runActivity && (targets.length || !sportKey)) {
    list = applyWatchLaps(list, await fetchWatchLaps(apiKey, activityId).catch(orElse([])));
  }
  let streams;
  const getStreams = async () => {
    if (streams === undefined) {
      streams = await fetchActivityStreams(apiKey, activityId, ['time', 'velocity_smooth', 'ga_velocity', 'distance', 'altitude', 'heartrate', 'watts']);
    }
    return streams;
  };
  if (targets.length) {
    const r = await rebuildLaps(list, targets, getStreams);
    lapsSource = r.source;
    if (r.laps) {
      list = r.laps;
      try {
        list = splitLongRestLaps(await getStreams(), list);
      } catch (e) {
        // flux indisponible : portions gardées en un seul tour
      }
    }
  }
  if (lapsSource !== 'recalcules' && isRun) {
    // Pas de répétitions prévues, ou répétitions non retrouvées : un tour par km.
    try {
      const st = await getStreams();
      const n = Array.isArray(st.time) ? st.time.length : 0;
      const km = n > 1 && Array.isArray(st.velocity_smooth) ? splitByKm(st, 0, n - 1, null) : [];
      if (km.length) {
        list = km;
        lapsSource = 'km';
      }
    } catch (e) {
      // flux indisponible : tours d'Intervals.icu
    }
  }
  const weightKg = profile && Number.isFinite(profile.icu_weight) ? profile.icu_weight : null;
  // Temps par zone de l'activité + palier de chaque intervalle (non bloquant : le tableau reste
  // affiché si le calcul échoue).
  const zones = await realizedActivityZones(apiKey, activity, profile, list, { targets: targets.length ? targets : null }).catch(orElse(null));
  const intervalZones = zones ? zones.intervalZones : [];
  const intervalBases = zones ? zones.intervalBases : [];
  if (zones) {
    delete zones.intervalZones;
    delete zones.intervalBases;
  }

  const intervals = list.map((iv, i) => {
    const distanceM = NUM(iv.distance, 0);
    const movingTime = NUM(iv.moving_time, 0);
    const elevationGainM = NUM(iv.total_elevation_gain, 0);
    const elevationLossM = iv.average_gradient < 0 ? Math.round(Math.abs(iv.average_gradient * distanceM)) : 0;
    const vamMh = elevationGainM > 0 && movingTime > 0 ? Math.round((elevationGainM / movingTime) * 3600) : null;
    const measuredWatts = Number.isFinite(iv.average_watts) ? Math.round(iv.average_watts) : null;
    const avgWatts =
      measuredWatts ??
      estimateAvgWatts({ sportKey, weightKg, distanceM, elevationGainM, movingTimeS: movingTime });

    return {
      index: i + 1,
      typeLabel: INTERVAL_TYPE_LABELS[iv.type] || '',
      type: iv.type || null,
      startIndex: Number.isInteger(iv.start_index) ? iv.start_index : null,
      endIndex: Number.isInteger(iv.end_index) ? iv.end_index : null,
      distanceM,
      movingTime,
      elevationGainM,
      elevationLossM,
      vamMh,
      avgSpeedMs: Number.isFinite(iv.average_speed) ? iv.average_speed : null,
      gapMs: Number.isFinite(iv.gap) && iv.gap > 0 ? iv.gap : null,
      avgWatts,
      wattsEstimated: measuredWatts == null && avgWatts != null,
      avgHr: Number.isFinite(iv.average_heartrate) ? Math.round(iv.average_heartrate) : null,
      maxHr: Number.isFinite(iv.max_heartrate) ? Math.round(iv.max_heartrate) : null,
      zone: intervalZones[i] ?? null,
      zoneBasis: intervalBases[i] ?? null, // CAP : pace (plat) | gap | watts (intervalle vallonné)
    };
  });
  return { intervals, zones, lapsSource };
}

/**
 * Courbe de FC d'une activité pour l'analyse de séance, réduite à ~400 points : le point j
 * correspond à l'échantillon j × step des flux (mêmes indices que start_index / end_index des tours).
 * { step, time: [s], hr: [bpm], zones: [bornes hautes bpm] | null } ou null sans flux de FC.
 */
async function getActivityHeartRate(apiKey, activityId, athleteId = '0') {
  const [st, activity, profile] = await Promise.all([
    fetchActivityStreams(apiKey, activityId, ['time', 'heartrate']),
    fetchActivity(apiKey, activityId).catch(orElse(null)),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  // Zones FC (bornes hautes en bpm) : figées sur l'activité, sinon réglage du sport de l'athlète.
  let zones = activity && Array.isArray(activity.icu_hr_zones) && activity.icu_hr_zones.length ? activity.icu_hr_zones : null;
  if (!zones && profile && Array.isArray(profile.sportSettings)) {
    const type = (activity && activity.type) || 'Run';
    const set = profile.sportSettings.find((x) => Array.isArray(x.types) && x.types.includes(type))
      || profile.sportSettings.find((x) => Array.isArray(x.types) && x.types.includes('Run'));
    if (set && Array.isArray(set.hr_zones) && set.hr_zones.length) zones = set.hr_zones;
  }
  const time = Array.isArray(st.time) ? st.time : null;
  const hr = Array.isArray(st.heartrate) ? st.heartrate : null;
  if (!time || !hr || !hr.some((v) => v > 0)) return null;
  const n = Math.min(time.length, hr.length);
  const step = Math.max(1, Math.ceil(n / 400));
  const out = { step, time: [], hr: [], zones: zones ? zones.map(Number).filter((z) => z > 0) : null };
  for (let i = 0; i < n; i += step) {
    let sum = 0;
    let cnt = 0;
    for (let k = i; k < Math.min(n, i + step); k++) if (hr[k] > 0) { sum += hr[k]; cnt++; }
    out.time.push(time[i]);
    out.hr.push(cnt ? Math.round(sum / cnt) : null);
  }
  return out;
}

module.exports = {
  getActivityHeartRate,
  getChronicLoad,
  getPlannedCalendar,
  getPlannedCalendarWithRaces,
  getWorkoutLibrary,
  getActivityIntervals,
  getActivityNotes,
  estimateAvgWatts,
};
