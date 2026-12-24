'use strict';

const { orElse, fetchIntervalsEvents, fetchCalendarEvents, fetchWellness, fetchAthleteProfile, fetchActivityStreams, fetchActivityIntervals, fetchWatchLaps } = require('./intervalsApi');
const lapDetection = require('./lapDetection');
const {
  prepareActivities,
  calculateLoadMetrics,
  calculateForecastAcwr,
  effectiveRpeForPlanned,
  FORECAST_RUN_TYPES,
  FORECAST_BIKE_TYPES,
  normalizeSportKey,
  normalizeZoneTimes,
} = require('./calculations');
const { dateOnly, addDaysIso, weekStartMonday, dateRangeIso, todayIso, compareIso } = require('./dateUtils');
const { fmtTime, parseDescriptionSteps } = require('./format');
const { RPE_BOUNDS, parseRpe, rpeBucket, rpeLabel } = require('./stepRpe');
const sessionLoad = require('./sessionLoad.json');
const zoneCache = require('./zoneCache');
const { linkSameDay } = require('./sessionLink');
const Calc = require('./athleteCalc');
const { buildFormSummary, pickRaceGoal, distanceFromName } = require('./racePrediction');

const NUM = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const NUM_OR_NULL = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const RUN_TRAIL = FORECAST_RUN_TYPES;
const BIKE_TYPES = FORECAST_BIKE_TYPES;
const DPLUS_SCALE = 100;

function groupSum(rows, keyFn, valFn) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    map.set(k, (map.get(k) || 0) + valFn(r));
  }
  return map;
}

/** Construit les données prévisionnelles (séances planifiées) à partir des événements calendrier. */
function buildForecast(rawFutureEvents) {
  const empty = {
    forecastDaily: [],
    totalPlannedDaily: [],
    raceEvents: [],
    planRunWeekly: new Map(),
    planBikeWeekly: new Map(),
    planBikeKjWeekly: new Map(),
    debugRaw: [],
  };
  if (!rawFutureEvents || !rawFutureEvents.length) return empty;

  const rows = rawFutureEvents.map((e) => ({
    ...e,
    date: dateOnly(e.start_date_local || e.start_date),
    moving_time: NUM(e.moving_time, 0),
    category: String(e.category || '').toUpperCase(),
  }));

  const debugRaw = rows.map((r) => ({
    start_date_local: r.start_date_local || r.start_date || '',
    name: r.name || '',
    category: r.category || '',
    type: r.type || '',
    moving_time: r.moving_time,
  }));

  // Toutes les séances planifiées (réalisées ou non) : sert à calculer la charge planifiée
  // totale d'une semaine, indépendamment de ce qui reste à faire.
  const allWorkouts = rows.filter((r) => r.date && ['WORKOUT', 'PLAN'].includes(r.category));
  const totalPlannedByDate = new Map();
  for (const w of allWorkouts) {
    const rpe = effectiveRpeForPlanned(w.type, w.name, w.icu_rpe);
    const load = (rpe * w.moving_time) / 60.0;
    totalPlannedByDate.set(w.date, (totalPlannedByDate.get(w.date) || 0) + load);
    w.week = weekStartMonday(w.date);
    w.sport_key = normalizeSportKey(w.type);
  }

  // Volume horaire planifié par sport/semaine : total de la semaine (réalisé ou non), pas seulement
  // ce qui reste à faire, sinon une semaine en cours partiellement réalisée s'affiche sous-comptée.
  const planRunWeekly = new Map();
  const planBikeWeekly = new Map();
  const runRows = allWorkouts.filter((w) => RUN_TRAIL.has(w.sport_key));
  const runByWeek = groupSum(runRows, (w) => w.week, (w) => w.moving_time);
  for (const [week, secs] of runByWeek) planRunWeekly.set(week, secs / 3600);

  const bikeRows = allWorkouts.filter((w) => BIKE_TYPES.has(w.sport_key));
  const bikeByWeek = groupSum(bikeRows, (w) => w.week, (w) => w.moving_time);
  for (const [week, secs] of bikeByWeek) planBikeWeekly.set(week, secs / 3600);
  // Énergie planifiée (kJ) : `joules` calculé par Intervals.icu sur la séance, sinon puissance
  // moyenne prévue du workout_doc × durée.
  const plannedKj = (w) => {
    if (NUM(w.joules, 0) > 0) return NUM(w.joules, 0) / 1000;
    const doc = w.workout_doc || {};
    return (NUM(doc.average_watts, 0) * NUM(doc.duration, w.moving_time)) / 1000;
  };
  const planBikeKjWeekly = groupSum(bikeRows, (w) => w.week, plannedKj);

  // Exclure les séances déjà liées à une activité réelle (paired_activity_id présent = réalisée ;
  // Intervals.icu n'expose PAS de champ `activity_id` sur les événements calendrier) : sert au
  // forecast journalier "restant à faire" (forecastByDate), utilisé ailleurs.
  const workouts = rows.filter((r) => r.date && ['WORKOUT', 'PLAN'].includes(r.category) && !r.paired_activity_id);
  let forecastByDate = new Map();

  if (workouts.length) {
    for (const w of workouts) {
      w.foster_load = (effectiveRpeForPlanned(w.type, w.name, w.icu_rpe) * w.moving_time) / 60.0;
    }

    forecastByDate = groupSum(workouts, (w) => w.date, (w) => w.foster_load);
  }

  const raceEvents = [];
  const planRaceWeekly = new Map(); // semaine -> [noms de courses]
  const races = rows.filter((r) => r.date && ['RACE_A', 'RACE_B', 'RACE_C'].includes(r.category));
  if (races.length) {
    const seenDates = new Set();
    for (const r of races) {
      r.foster_load = (sessionLoad.race.rpe * r.moving_time) / 60.0;
      r.week = weekStartMonday(r.date);
      r.sport_key = normalizeSportKey(r.type);
      if (!seenDates.has(r.date)) {
        seenDates.add(r.date);
        raceEvents.push({
          date: r.date,
          name: r.name || '',
          category: r.category,
          type: r.type || '',
          distanceM: NUM(r.distance, 0) || distanceFromName(r.name) || null,
          movingTime: r.moving_time || null,
        });
      }
      // Accumuler le nom de la course par semaine pour le tooltip
      const names = planRaceWeekly.get(r.week) || [];
      if (!names.includes(r.name || '')) names.push(r.name || '');
      planRaceWeekly.set(r.week, names);
    }
    const raceByDate = groupSum(races, (r) => r.date, (r) => r.foster_load);
    for (const [date, load] of raceByDate) {
      forecastByDate.set(date, (forecastByDate.get(date) || 0) + load);
      totalPlannedByDate.set(date, (totalPlannedByDate.get(date) || 0) + load);
    }
    // Ajouter les heures de course aux totaux planifiés par sport
    const raceRunRows = races.filter((r) => RUN_TRAIL.has(r.sport_key));
    const raceRunByWeek = groupSum(raceRunRows, (r) => r.week, (r) => r.moving_time);
    for (const [week, secs] of raceRunByWeek) planRunWeekly.set(week, (planRunWeekly.get(week) || 0) + secs / 3600);

    const raceBikeRows = races.filter((r) => BIKE_TYPES.has(r.sport_key));
    const raceBikeByWeek = groupSum(raceBikeRows, (r) => r.week, (r) => r.moving_time);
    for (const [week, secs] of raceBikeByWeek) planBikeWeekly.set(week, (planBikeWeekly.get(week) || 0) + secs / 3600);
  }

  const forecastDaily = [...forecastByDate.entries()]
    .map(([date, foster_load]) => ({ date, foster_load }))
    .sort((a, b) => compareIso(a.date, b.date));

  const totalPlannedDaily = [...totalPlannedByDate.entries()]
    .map(([date, foster_load]) => ({ date, foster_load }))
    .sort((a, b) => compareIso(a.date, b.date));

  return { forecastDaily, totalPlannedDaily, raceEvents, planRunWeekly, planBikeWeekly, planBikeKjWeekly, planRaceWeekly, debugRaw };
}

/**
 * Séances (planifiées et/ou réelles) de la semaine en cours (lundi -> dimanche), pour un widget
 * de suivi d'avancement. Une séance planifiée est "réalisée" si son événement calendrier porte un
 * `paired_activity_id` (lien Intervals.icu vers l'activité réelle) ; les activités réelles de la
 * semaine non liées à un événement planifié sont ajoutées à part (séances "hors plan").
 */
/** Séances de la semaine en cours. `zonesById` (optionnel, résultat de classifyPlannedSessions par id
 * d'événement) ajoute à chaque séance planifiée son déroulé par zone (`steps`, widget iOS). */
function buildCurrentWeekSessions(rawFutureEvents, df, zonesById = null) {
  const today = todayIso();
  const weekStart = weekStartMonday(today);
  const weekEnd = addDaysIso(weekStart, 6);

  const weekRows = (rawFutureEvents || [])
    .map((e) => ({ ...e, date: dateOnly(e.start_date_local || e.start_date), category: String(e.category || '').toUpperCase() }))
    .filter((e) => e.date && compareIso(e.date, weekStart) >= 0 && compareIso(e.date, weekEnd) <= 0);

  const plannedRows = weekRows.filter((e) => ['WORKOUT', 'PLAN', 'RACE_A', 'RACE_B', 'RACE_C'].includes(e.category));

  const dfById = new Map(df.filter((a) => a.id != null).map((a) => [String(a.id), a]));
  const linkedActivityIds = new Set(
    plannedRows.filter((e) => e.paired_activity_id != null).map((e) => String(e.paired_activity_id))
  );

  const plannedSessions = plannedRows.map((e) => {
    const isRace = e.category.startsWith('RACE');
    const movingTime = NUM(e.moving_time, 0);
    const rpe = isRace ? sessionLoad.race.rpe : effectiveRpeForPlanned(e.type, e.name, e.icu_rpe);
    const plannedLoad = (rpe * movingTime) / 60;
    const real = e.paired_activity_id != null ? dfById.get(String(e.paired_activity_id)) : null;
    const done = !!real;

    let status;
    if (done) status = 'done';
    else if (compareIso(e.date, today) < 0) status = 'missed';
    else if (e.date === today) status = 'today';
    else status = 'upcoming';

    return {
      date: e.date,
      name: e.name || '',
      type: e.type || '',
      isRace,
      planned: true,
      done,
      status,
      plannedLoad: Math.round(plannedLoad),
      plannedTime: fmtTime(movingTime),
      plannedSecs: movingTime,
      realLoad: real ? Math.round(real.foster_load) : null,
      realTime: real ? fmtTime(real.moving_time) : null,
      realSecs: real ? real.moving_time : null,
      ...(zonesById ? { steps: (e.id != null && zonesById[String(e.id)] && zonesById[String(e.id)].steps) || null } : {}),
    };
  });

  const extraSessions = df
    .filter(
      (a) =>
        a.date &&
        compareIso(a.date, weekStart) >= 0 &&
        compareIso(a.date, weekEnd) <= 0 &&
        !(a.id != null && linkedActivityIds.has(String(a.id)))
    )
    .map((a) => ({
      date: a.date,
      name: a.name || '',
      type: a.type || '',
      isRace: false,
      planned: false,
      done: true,
      status: 'extra',
      plannedLoad: null,
      plannedTime: null,
      plannedSecs: null,
      realLoad: Math.round(a.foster_load),
      realTime: fmtTime(a.moving_time),
      realSecs: a.moving_time,
    }));

  const sessions = [...plannedSessions, ...extraSessions].sort((a, b) => compareIso(a.date, b.date));

  const totals = {
    plannedLoad: Math.round(plannedSessions.reduce((s, x) => s + x.plannedLoad, 0)),
    realLoad: Math.round(sessions.reduce((s, x) => s + (x.realLoad || 0), 0)),
    plannedCount: plannedSessions.length,
    doneCount: sessions.filter((x) => x.done).length,
    plannedSecs: plannedSessions.reduce((s, x) => s + x.plannedSecs, 0),
    realSecs: sessions.reduce((s, x) => s + (x.realSecs || 0), 0),
  };

  return { weekStart, weekEnd, today, sessions, totals };
}

const ACUTE_DAYS = 7;
const CHRONIC_DAYS = 28;

/**
 * ACWR journalier glissant : charge des 7 derniers jours (J-6..J) / moyenne hebdomadaire des 28
 * jours précédents (J-34..J-7, fenêtre découplée comme l'ACWR hebdo). Deux séries :
 *  - réelle : activités enregistrées jusqu'à aujourd'hui inclus ;
 *  - projetée : réel + charge planifiée restante (aujourd'hui inclus) jusqu'à la dernière séance
 *    planifiée, pour anticiper précisément pics de charge et affûtages.
 */
function buildDailyAcwr(activities, futureDaily, today, displayStart) {
  const realByDate = groupSum(activities.filter((a) => a.date && compareIso(a.date, today) <= 0), (a) => a.date, (a) => a.foster_load);
  const planByDate = groupSum(futureDaily, (d) => d.date, (d) => d.foster_load);
  const empty = { dates: [], real: [], projected: [], load: [], plannedLoad: [], acute: [], chronic: [], today: null };
  if (!realByDate.size) return empty;

  const firstDate = [...realByDate.keys()].reduce((a, b) => (compareIso(a, b) < 0 ? a : b));
  const lastPlan = [...planByDate.keys()].reduce((a, b) => (compareIso(a, b) > 0 ? a : b), today);
  const days = dateRangeIso(firstDate, lastPlan).map((date) => ({
    date,
    real: realByDate.get(date) || 0,
    plan: planByDate.get(date) || 0,
  }));

  const windowSum = (arr, end, len) => {
    let s = 0;
    for (let j = Math.max(0, end - len + 1); j <= end; j++) s += arr[j];
    return s;
  };
  const realLoads = days.map((d) => d.real);
  const projLoads = days.map((d) => d.real + d.plan);
  const ratio = (loads, i) => {
    if (i < ACUTE_DAYS + CHRONIC_DAYS - 1) return { acute: windowSum(loads, i, ACUTE_DAYS), chronic: null, acwr: null };
    const acute = windowSum(loads, i, ACUTE_DAYS);
    const chronic = windowSum(loads, i - ACUTE_DAYS, CHRONIC_DAYS) / (CHRONIC_DAYS / 7);
    return { acute, chronic, acwr: chronic > 0 ? acute / chronic : null };
  };

  const out = empty;
  days.forEach((d, i) => {
    if (compareIso(d.date, displayStart) < 0) return;
    const cmp = compareIso(d.date, today);
    const r = cmp <= 0 ? ratio(realLoads, i) : null;
    const p = cmp >= 0 ? ratio(projLoads, i) : null;
    out.dates.push(d.date);
    out.real.push(r ? r.acwr : null);
    out.projected.push(p ? p.acwr : null);
    out.load.push(d.real);
    out.plannedLoad.push(d.plan);
    out.acute.push((p || r).acute);
    out.chronic.push((p || r).chronic);
    if (d.date === today) {
      out.today = { date: today, acwr: r.acwr, acute: r.acute, chronic: r.chronic, projectedAcwr: p.acwr, projectedAcute: p.acute };
    }
  });
  return out;
}

/** Jours qui ont déjà une activité réelle enregistrée (avec une charge). */
const datesWithLoad = (activities) => new Set(activities.filter((a) => a.date && a.foster_load > 0).map((a) => a.date));

/**
 * Charge planifiée restante, à partir d'aujourd'hui. buildForecast a déjà écarté les séances réalisées,
 * liées par Intervals.icu ou par linkSameDay ; une deuxième séance prévue aujourd'hui compte donc bien.
 */
function remainingPlanDaily(forecast, today) {
  return forecast.forecastDaily.filter((d) => compareIso(d.date, today) >= 0);
}

/** ACWR le matin de la course : charge réalisée puis planifiée jusqu'à la veille. */
function raceMorningAcwr(activities, futureDaily, today, raceDate) {
  const eve = addDaysIso(raceDate, -1);
  if (compareIso(eve, today) < 0) {
    const t = buildDailyAcwr(activities, futureDaily, today, today).today;
    return t ? t.acwr : null;
  }
  // La veille de la course est ajoutée (charge nulle) : le plan peut s'arrêter bien avant.
  const daily = buildDailyAcwr(activities, [...futureDaily, { date: eve, foster_load: 0 }], today, eve);
  const i = daily.dates.indexOf(eve);
  return i === -1 ? null : daily.projected[i];
}

/**
 * Onglet « Compétition » : ACWR du jour, ACWR prévu le matin de la course d'après le plan, et date de
 * la dernière séance planifiée avant elle (un plan incomplet fausse la prévision).
 */
async function buildRaceAcwr(apiKey, athleteId, today, raceDate) {
  // Mêmes fenêtres que racePredictionReport : les réponses sont déjà en cache.
  const [events, acts] = await Promise.all([
    fetchCalendarEvents(apiKey, addDaysIso(today, -56), addDaysIso(today, 365), athleteId),
    fetchIntervalsEvents(apiKey, addDaysIso(today, -180), today, athleteId),
  ]);
  const df = prepareActivities(acts);
  const futureDaily = remainingPlanDaily(buildForecast(linkSameDay(events, df)), today);
  const daily = buildDailyAcwr(df, futureDaily, today, today).today;
  const sessions = (events || [])
    .filter((e) => ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase()) && NUM(e.moving_time, 0) > 0)
    .map((e) => dateOnly(e.start_date_local || e.start_date))
    .filter((d) => d && compareIso(d, today) >= 0 && compareIso(d, raceDate) < 0)
    .sort(compareIso);
  const lastPlanned = sessions.length ? sessions[sessions.length - 1] : null;
  return {
    today: daily ? daily.acwr : null,
    race: raceMorningAcwr(df, futureDaily, today, raceDate),
    lastPlanned,
    // Semaine d'avant-course sans aucune séance : le plan n'est pas encore écrit jusqu'au bout.
    planIncomplete: compareIso(lastPlanned || today, addDaysIso(raceDate, -8)) < 0,
  };
}

function weeklySportAgg(rows, periodStart, periodEnd) {
  const inPeriod = rows.filter((r) => r.date && compareIso(r.date, periodStart) >= 0 && compareIso(r.date, periodEnd) <= 0);
  const byWeek = new Map();
  for (const r of inPeriod) {
    const week = weekStartMonday(r.date);
    if (!byWeek.has(week)) byWeek.set(week, { week, km: 0, dplus: 0, heuresSecs: 0, kj: 0 });
    const acc = byWeek.get(week);
    acc.km += NUM(r.distance, 0) / 1000;
    acc.dplus += NUM(r.total_elevation_gain, 0);
    acc.heuresSecs += NUM(r.moving_time, 0);
    acc.kj += r.kj || 0;
  }
  return [...byWeek.values()]
    .sort((a, b) => compareIso(a.week, b.week))
    .map((w) => ({ week: w.week, km: w.km, dplus: w.dplus, heures: w.heuresSecs / 3600, kj: w.kj }));
}

function groupMean(rows, keyFn, valFn) {
  const sums = new Map();
  const counts = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const v = valFn(r);
    if (v == null || !Number.isFinite(v)) continue;
    sums.set(k, (sums.get(k) || 0) + v);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const out = new Map();
  for (const [k, s] of sums) out.set(k, s / counts.get(k));
  return out;
}

function mean(arr) {
  const vals = (arr || []).filter((v) => v != null && Number.isFinite(v));
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
}

/** Libellé de sport affiché (regroupe les variantes course/vélo, comme le graphique Foster par sport). */
function sportLabelFor(type) {
  const key = normalizeSportKey(type);
  if (RUN_TRAIL.has(key)) return 'Run / Trail';
  if (BIKE_TYPES.has(key)) return 'Ride';
  return type || 'Autre';
}

// ------------------------------------------------------------
// TRIMP hebdomadaire (2e mesure de charge, en complément du Foster/sRPE) + estimation planifiée
// ------------------------------------------------------------
function buildTrimpChart(realActivities, weeks, plannedTrimpByWeek) {
  const rows = realActivities.filter((a) => a.date && a.trimp != null);
  const byWeek = new Map();
  for (const r of rows) {
    const week = weekStartMonday(r.date);
    byWeek.set(week, (byWeek.get(week) || 0) + r.trimp);
  }
  return {
    weeks,
    trimp: weeks.map((w) => Math.round(byWeek.get(w) || 0)),
    plannedTrimp: weeks.map((w) => (plannedTrimpByWeek.has(w) ? Math.round(plannedTrimpByWeek.get(w)) : null)),
  };
}

function intensityBucket(pct) {
  if (pct == null || !Number.isFinite(pct)) return null;
  if (pct < 75) return 'easy';
  if (pct < 90) return 'moderate';
  return 'hard';
}

/** Intensité moyenne (pondérée par la durée) des étapes d'une description planifiée, en % LTHR/FTP —
 * mélange volontairement les deux échelles (toutes deux des % d'un seuil propre au sport) pour
 * classer l'intensité en paliers simples (utilisé seulement pour choisir quelle moyenne historique
 * comparer, pas comme valeur physiologique exacte). `null` si la description n'a aucune étape avec
 * un pourcentage de zone (ex: renfo, description libre). */
function plannedIntensityPct(description) {
  const steps = parseDescriptionSteps(description).filter((s) => s.lowPct != null && s.highPct != null && s.durationMin > 0);
  if (!steps.length) return null;
  const totalMin = steps.reduce((s, st) => s + st.durationMin, 0);
  if (!(totalMin > 0)) return null;
  const weighted = steps.reduce((s, st) => s + ((st.lowPct + st.highPct) / 2) * st.durationMin, 0);
  return weighted / totalMin;
}

/** Palier d'intensité d'une séance planifiée : % des étapes, sinon RPE moyen des étapes (séance au RPE). */
function plannedIntensityBucket(description) {
  const byPct = intensityBucket(plannedIntensityPct(description));
  if (byPct) return byPct;
  const steps = stepsFromDescription(description, false).filter(({ step }) => step.rpe);
  const secs = steps.reduce((t, s) => t + s.secs, 0);
  if (!(secs > 0)) return null;
  const rpe = steps.reduce((t, s) => t + ((s.step.rpe.lo + s.step.rpe.hi) / 2) * s.secs, 0) / secs;
  return rpe < 4 ? 'easy' : rpe < 6 ? 'moderate' : 'hard';
}

/** Moyenne de TRIMP/minute des séances réelles, par sport et par palier d'intensité (icu_intensity),
 * avec repli sur la moyenne du sport seul puis sur la moyenne globale. Sert de base à l'estimation
 * du TRIMP d'une séance planifiée (pas de FC prévisionnelle réelle disponible pour la calculer). */
function buildTrimpPerMinuteLookup(activities) {
  const bySportBucket = new Map();
  const bySport = new Map();
  let globalSum = 0;
  let globalCount = 0;
  for (const a of activities) {
    if (a.trimp == null || !(a.moving_time > 0)) continue;
    const perMin = a.trimp / (a.moving_time / 60);
    if (!Number.isFinite(perMin)) continue;
    const sport = sportLabelFor(a.type);
    const bucket = intensityBucket(NUM_OR_NULL(a.icu_intensity));
    if (bucket) {
      const key = `${sport}\u0000${bucket}`;
      const acc = bySportBucket.get(key) || { sum: 0, count: 0 };
      acc.sum += perMin;
      acc.count += 1;
      bySportBucket.set(key, acc);
    }
    const sAcc = bySport.get(sport) || { sum: 0, count: 0 };
    sAcc.sum += perMin;
    sAcc.count += 1;
    bySport.set(sport, sAcc);
    globalSum += perMin;
    globalCount += 1;
  }
  return (sport, bucket) => {
    if (bucket) {
      const acc = bySportBucket.get(`${sport}\u0000${bucket}`);
      if (acc && acc.count) return acc.sum / acc.count;
    }
    const sAcc = bySport.get(sport);
    if (sAcc && sAcc.count) return sAcc.sum / sAcc.count;
    return globalCount ? globalSum / globalCount : null;
  };
}

/** Estimation du TRIMP hebdomadaire des séances planifiées (aujourd'hui + futur, non déjà
 * réalisées) : à défaut de FC prévisionnelle réelle, on estime un "TRIMP/minute" à partir des
 * séances réelles similaires — même sport ET même palier d'intensité déduit des zones %LTHR/FTP de
 * la description quand elles existent, sinon juste le même sport (ex: renfo, sans zone dans sa
 * description libre). */
function buildPlannedTrimpByWeek(rawFutureEvents, realActivities, realActivityDates, today) {
  const lookup = buildTrimpPerMinuteLookup(realActivities);
  const rows = (rawFutureEvents || [])
    .map((e) => ({
      ...e,
      date: dateOnly(e.start_date_local || e.start_date),
      category: String(e.category || '').toUpperCase(),
      moving_time: NUM(e.moving_time, 0),
    }))
    .filter(
      (e) =>
        e.date &&
        ['WORKOUT', 'PLAN', 'RACE_A', 'RACE_B', 'RACE_C'].includes(e.category) &&
        compareIso(e.date, today) >= 0 &&
        !realActivityDates.has(e.date) &&
        e.moving_time > 0
    );

  const byWeek = new Map();
  for (const e of rows) {
    const sport = sportLabelFor(e.type);
    const bucket = plannedIntensityBucket(e.description);
    const perMin = lookup(sport, bucket);
    if (perMin == null) continue;
    const week = weekStartMonday(e.date);
    byWeek.set(week, (byWeek.get(week) || 0) + perMin * (e.moving_time / 60));
  }
  return byWeek;
}

// ------------------------------------------------------------
// Temps hebdomadaire dans les zones FC, ventilé par sport (filtrable côté client)
// Modèle simplifié à 4 paliers (regroupement des 7 zones Intervals.icu par numéro de zone) :
// Z1 · Z2+Z3 (zone grise) · Z4 · Z5/6/7 — plus lisible qu'un empilement à 7 zones.
// ------------------------------------------------------------
const HR_ZONE_GROUP_IDS = ['Z1', 'Z2-Z3', 'Z4', 'Z5-Z7'];

function zoneNumber(id) {
  return parseInt(String(id).replace(/\D/g, ''), 10);
}

function hrZoneGroupIndex(id) {
  const n = zoneNumber(id);
  if (n === 1) return 0;
  if (n === 2 || n === 3) return 1;
  if (n === 4) return 2;
  if (n >= 5) return 3;
  return null; // ids non numériques (ex: 'SS') hors modèle FC
}

/** Repli puissance (pas de %FTP configuré) : numéro de zone Coggan -> 4 paliers
 * EF (Z1-Z2) / zone grise (Z3) / seuil (Z4) / VO2 (Z5+). */
function powerFallbackIndex(id) {
  const n = zoneNumber(id);
  if (n === 1 || n === 2) return 0;
  if (n === 3) return 1;
  if (n === 4) return 2;
  if (n >= 5) return 3;
  return null;
}

function buildHrZoneChart(f, canonicalWeeks, plannedCtx, profile) {
  const planned = plannedCtx ? buildPlannedHrRows(plannedCtx.futureRaw, profile, plannedCtx.today, plannedCtx.realActivityDates) : null;
  const zoneField = 'icu_hr_zone_times';
  const rows = f.filter((a) => a.date && Array.isArray(a[zoneField]) && a[zoneField].length);
  if (!rows.length) {
    return planned && planned.rows.length
      ? { weeks: canonicalWeeks, zoneIds: HR_ZONE_GROUP_IDS, zoneBounds: null, sports: [], rows: [], planned }
      : { weeks: canonicalWeeks, zoneIds: [], zoneBounds: null, sports: [], rows: [], planned };
  }

  const byKey = new Map(); // `${week}\u0000${sport}` -> minutes[4] (Z1 / Z2-Z3 / Z4 / Z5-Z7)
  const sportsSeen = new Set();
  for (const a of rows) {
    const week = weekStartMonday(a.date);
    const sport = sportLabelFor(a.type);
    sportsSeen.add(sport);
    const key = `${week}\u0000${sport}`;
    const arr = byKey.get(key) || [0, 0, 0, 0];
    for (const z of normalizeZoneTimes(a[zoneField])) {
      const gi = hrZoneGroupIndex(z.id);
      if (gi != null) arr[gi] += z.secs / 60;
    }
    byKey.set(key, arr);
  }

  // Bornes (bpm) des 4 paliers : haut de Z1, haut de Z3, haut de Z4, haut de Z7 — depuis l'activité
  // la plus récente qui expose ses 7 zones FC.
  let zoneBounds = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const b = rows[i].icu_hr_zones;
    if (Array.isArray(b) && b.length >= 7) {
      zoneBounds = [b[0], b[2], b[3], b[6]];
      break;
    }
  }

  const outRows = [];
  for (const [key, minutes] of byKey) {
    const [week, sport] = key.split('\u0000');
    outRows.push({ week, sport, minutes: minutes.map((m) => Math.round(m)) });
  }

  return {
    weeks: canonicalWeeks,
    zoneIds: HR_ZONE_GROUP_IDS,
    zoneBounds,
    sports: [...sportsSeen].sort(),
    rows: outRows,
    planned, // projection des séances planifiées (tous sports)
  };
}

// ------------------------------------------------------------
// Temps hebdomadaire dans les zones de puissance — Vélo OU CAP (route + trail), icu_zone_times mesuré.
// Modèle à 4 paliers en %FTP, mêmes noms que les zones d'allure CAP (pour le graphique combiné) :
// EF < 75% · Zone grise 75-90% · Sub-seuil 90-100% · VO2 > 100%. La FTP utilisée est celle figée
// sur chaque activité (FTP vélo pour le vélo, FTP course pour la CAP).
// ------------------------------------------------------------
const POWER_ZONE_GROUP_IDS = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
const POWER_BUCKET_BOUNDS = Calc.APP_ZONES.powerBounds; // défaut, sans zones de puissance chez l'athlète

/** Bornes %FTP de nos 4 paliers d'après les zones de puissance Intervals.icu de l'athlète
 * (voir Calc.appZoneBounds : calées sur la zone qui contient le seuil). */
function powerBoundsFor(settings) {
  return Calc.appZoneBounds(settings && settings.power_zones, 'power').bounds;
}

/** Répartit les secondes d'une zone [lowPct, highPct[ (en % d'une référence : FTP, vitesse seuil…)
 * entre des paliers délimités par `bounds` (ex: [75, 100] -> 3 paliers), au prorata du recouvrement —
 * approximation qui suppose le temps réparti uniformément dans la zone d'origine (on n'a que le total
 * par zone, pas la série brute). Une borne haute "ouverte" (999 côté Intervals.icu) est ramenée à
 * lowPct + 50 pour ne pas diluer artificiellement le temps. */
function splitSecsByBuckets(lowPct, highPct, secs, bounds) {
  const out = new Array(bounds.length + 1).fill(0);
  if (!(secs > 0)) return out;
  const hi = highPct >= 300 ? Math.max(lowPct + 50, (bounds[bounds.length - 1] || 0) + 1) : highPct;
  const span = hi - lowPct;
  if (!(span > 0)) return out;
  const edges = [-Infinity, ...bounds, Infinity];
  for (let b = 0; b < out.length; b++) {
    const ov = Math.max(0, Math.min(hi, edges[b + 1]) - Math.max(lowPct, edges[b]));
    out[b] = (secs * ov) / span;
  }
  return out;
}

/** Réglages de sport Intervals.icu applicables à un type d'activité (ex: 'TrailRun' -> réglage Run). */
function sportSettingsFor(profile, type) {
  const list = profile && Array.isArray(profile.sportSettings) ? profile.sportSettings : [];
  return list.find((s) => Array.isArray(s.types) && s.types.includes(type)) || null;
}

/** Libellé de sous-sport pour les filtres CAP : Route / Trail. */
function runSubSportLabel(type) {
  const key = normalizeSportKey(type);
  return key.includes('trail') ? 'Trail' : 'Route';
}

function aggregateWeeklyBuckets(rows, nBuckets, labelFn, secsFn) {
  const byKey = new Map(); // `${week}\u0000${sport}` -> minutes[n]
  const sportsSeen = new Set();
  for (const a of rows) {
    const buckets = secsFn(a);
    if (!buckets) continue;
    const week = weekStartMonday(a.date);
    const sport = labelFn(a.type);
    sportsSeen.add(sport);
    const key = `${week}\u0000${sport}`;
    const arr = byKey.get(key) || new Array(nBuckets).fill(0);
    buckets.forEach((s, i) => (arr[i] += s / 60));
    byKey.set(key, arr);
  }
  const outRows = [];
  for (const [key, minutes] of byKey) {
    const [week, sport] = key.split('\u0000');
    outRows.push({ week, sport, minutes: minutes.map((m) => Math.round(m)) });
  }
  return { sports: [...sportsSeen].sort(), rows: outRows };
}

/**
 * Chronologie des valeurs de référence (FTP, allure seuil…) réellement utilisées, activité par
 * activité : liste des valeurs distinctes par semaine (pour l'infobulle) et dates de changement
 * (pour les repères verticaux). `refFn` renvoie la valeur déjà arrondie (ex: W entiers, s/km entières).
 */
function referenceTimeline(rows, refFn) {
  const byWeek = {};
  const changes = [];
  let prev = null;
  const sorted = rows
    .map((a) => ({ date: a.date, ref: refFn(a) }))
    .filter((r) => r.date && r.ref != null)
    .sort((x, y) => compareIso(x.date, y.date));
  for (const r of sorted) {
    const week = weekStartMonday(r.date);
    const list = byWeek[week] || (byWeek[week] = []);
    if (!list.includes(r.ref)) list.push(r.ref);
    if (prev != null && r.ref !== prev) changes.push({ date: r.date, from: prev, to: r.ref });
    prev = r.ref;
  }
  return { byWeek, changes, current: prev };
}

/** Secondes par palier (EF / grise / sub-seuil / VO2) d'une activité d'après icu_zone_times
 * (7 zones Intervals.icu redistribuées au prorata dans nos 4 paliers %FTP). */
function powerBucketsFromZoneTimes(a, settings) {
  // Bornes %FTP propres à l'activité si Intervals.icu les expose, sinon celles du profil.
  const pctBounds = Array.isArray(a.icu_power_zones) && a.icu_power_zones.length
    ? a.icu_power_zones
    : settings && Array.isArray(settings.power_zones) ? settings.power_zones : null;
  const bucketBounds = powerBoundsFor(settings);
  const acc = [0, 0, 0, 0];
  normalizeZoneTimes(a.icu_zone_times).forEach((z, i) => {
    if (z.id === 'SS') return; // sweet-spot, hors modèle Coggan à 7 paliers, ignorée
    if (pctBounds && pctBounds[i] != null) {
      const lowPct = i === 0 ? 0 : pctBounds[i - 1];
      splitSecsByBuckets(lowPct, pctBounds[i], z.secs, bucketBounds).forEach((s, b) => (acc[b] += s));
    } else {
      // Pas de %FTP configuré côté athlète : repli grossier par numéro de zone Coggan.
      const gi = powerFallbackIndex(z.id);
      if (gi != null) acc[gi] += z.secs;
    }
  });
  return acc;
}

function buildPowerZoneChartFor(f, canonicalWeeks, profile, typesSet, refType, labelFn) {
  const zoneField = 'icu_zone_times';
  const rows = f.filter((a) => a.date && typesSet.has(normalizeSportKey(a.type)) && Array.isArray(a[zoneField]) && a[zoneField].length);
  const refSettings = sportSettingsFor(profile, refType);
  if (!rows.length) return { weeks: canonicalWeeks, zoneIds: [], sports: [], rows: [], refs: null };

  const agg = aggregateWeeklyBuckets(rows, 4, labelFn, (a) =>
    powerBucketsFromZoneTimes(a, sportSettingsFor(profile, a.type) || refSettings)
  );

  // FTP figée par Intervals.icu sur chaque activité au moment de son analyse (icu_ftp) : c'est elle
  // qui a servi au calcul de icu_zone_times, donc les semaines avant un test restent sur l'ancienne
  // FTP. Repli sur la FTP du réglage de sport si l'activité ne l'expose pas.
  const refs = referenceTimeline(rows, (a) => {
    if (a.icu_ftp > 0) return Math.round(a.icu_ftp);
    const settings = sportSettingsFor(profile, a.type) || refSettings;
    return settings && settings.ftp > 0 ? Math.round(settings.ftp) : null;
  });

  return {
    weeks: canonicalWeeks,
    zoneIds: POWER_ZONE_GROUP_IDS,
    pctBounds: powerBoundsFor(refSettings),
    sports: agg.sports,
    rows: agg.rows,
    refs, // { byWeek: {semaine: [W…]}, changes: [{date, from, to}], current }
  };
}

function buildPowerZoneChart(f, canonicalWeeks, profile, plannedCtx) {
  const bike = buildPowerZoneChartFor(f, canonicalWeeks, profile, BIKE_TYPES, 'Ride', sportLabelFor);
  if (plannedCtx) {
    bike.planned = buildPlannedPowerRows(plannedCtx.futureRaw, profile, plannedCtx.today, plannedCtx.realActivityDates);
    if (!bike.zoneIds.length && bike.planned.rows.length) {
      bike.zoneIds = POWER_ZONE_GROUP_IDS; // pas d'historique mais du planifié
      bike.pctBounds = powerBoundsFor(sportSettingsFor(profile, 'Ride'));
    }
  }
  return {
    bike,
    run: buildPowerZoneChartFor(f, canonicalWeeks, profile, RUN_TRAIL, 'Run', runSubSportLabel),
  };
}

// ------------------------------------------------------------
// Temps hebdomadaire dans les zones d'allure — CAP uniquement (route + trail).
// 4 zones en % de la vitesse au seuil (threshold_pace Intervals.icu, en m/s) :
//   EF ≤ 75% · Zone grise 75-90% · Sub-seuil 90-101% (101% inclus) · VO2 > 101%.
// Bornes hautes INCLUSES (une cible à 101% reste au seuil) : voir les comparaisons strictes "> borne".
// ------------------------------------------------------------
const PACE_ZONE_GROUP_IDS = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
const PACE_BUCKET_BOUNDS = Calc.APP_ZONES.paceBounds; // défaut, sans zones d'allure chez l'athlète

/** Bornes (% de la vitesse seuil) de nos 4 paliers d'après les zones d'allure Intervals.icu de
 * l'athlète (voir Calc.appZoneBounds). */
function paceBoundsFor(settings) {
  return Calc.appZoneBounds(settings && settings.pace_zones, 'pace').bounds;
}
const DEFAULT_PACE_ZONES = [77.5, 87.7, 94.3, 100, 103.4, 111.5, 999]; // défaut Intervals.icu

// Toutes les sorties sont classées PAR TOUR dans nos 4 zones (choix de Nathan, 2026-12) : chaque tour
// compte en entier dans la zone de son allure moyenne, pour que les pics d'allure (relances, GPS) ne
// tombent plus dans d'autres zones. Tour = intervalle Intervals.icu pour une séance d'intervalles (au
// moins 2 intervalles WORK), sinon chaque kilomètre (le reste en fin de sortie forme le dernier tour).
// Les pace_zone_times d'Intervals.icu (7 zones) ne servent qu'en secours (flux indisponible) : leurs
// bornes ne coïncident pas avec les nôtres.
// Référence : allure seuil figée par Intervals.icu sur l'activité ; à défaut (sortie antérieure au
// réglage), la PLUS ANCIENNE allure seuil connue (pas l'actuelle) : une progression ultérieure ne doit
// pas réécrire le passé.
const STREAM_FETCH_CONCURRENCY = 2; // l'API Intervals.icu limite le débit (HTTP 429)
// Sorties lues au plus par demande (2 appels chacune), les plus récentes d'abord. Les autres gardent
// les zones approchées d'Intervals.icu et sont calculées aux ouvertures suivantes : une page ne peut
// pas vider le quota journalier, même avec un cache vide.
const MAX_RUNS_PER_LOAD = 40;
const FLUSH_EVERY = 10; // sorties calculées entre deux écritures dans le cache partagé
const FAILURE_RETRY_MS = 60 * 60 * 1000;
const recentFailures = new Map(); // clé -> date : sortie illisible, pas redemandée avant une heure
// Sortie dont le D+ total reste sous ce seuil (m par km) : aucun intervalle ne peut y être vallonné
// au sens de isHillyInterval, on se passe donc de ses intervalles et de son flux de VAP.
const FLAT_ACTIVITY_GAIN_M_PER_KM = 5;
const MIN_MOVING_SPEED = 0.5; // m/s (1,8 km/h) : en dessous, on considère l'athlète à l'arrêt
const MAX_SAMPLE_GAP_S = 10; // trou d'enregistrement (pause auto) : non compté

/** Pente moyenne ou D+ par km (en %) à partir duquel un intervalle CAP n'est plus considéré comme
 * plat : l'allure y sous-estime (montée) ou surestime (descente) l'intensité réelle. */
const HILLY_GRADE_PCT = 2;

/** FTP course : figée sur l'activité, sinon celle du réglage CAP de l'athlète. */
function runFtp(a, settings) {
  if (a && a.icu_ftp > 0) return a.icu_ftp;
  return settings && settings.ftp > 0 ? settings.ftp : null;
}

/**
 * Grandeur utilisée sur les portions VALLONNÉES d'une sortie CAP (le plat reste à l'allure) :
 * puissance si elle est mesurée et qu'une FTP course est renseignée, sinon VAP (vitesse ajustée à la
 * pente, `ga_velocity` / `gap` d'Intervals.icu). Ne dépend pas du type d'activité (route / trail),
 * souvent mal renseigné : c'est la pente qui décide.
 */
function runHillBasis(a, settings) {
  const hasWatts = !a.icu_ignore_power && (!Array.isArray(a.stream_types) || a.stream_types.includes('watts'));
  return hasWatts && runFtp(a, settings) ? 'watts' : 'gap';
}

/** Intervalle (icu_intervals) vallonné : pente moyenne ou D+ par km au-delà de HILLY_GRADE_PCT. */
function isHillyInterval(iv) {
  const dist = Number(iv.distance) || 0;
  if (!(dist > 0)) return false;
  const gradePct = Math.abs(Number(iv.average_gradient) || 0) * 100;
  const gainPct = ((Number(iv.total_elevation_gain) || 0) / dist) * 100;
  return Math.max(gradePct, gainPct) >= HILLY_GRADE_PCT;
}

/** Plages d'échantillons [start_index, end_index] des intervalles vallonnés d'une activité. */
function hillyRanges(intervals) {
  return (Array.isArray(intervals) ? intervals : [])
    .filter((iv) => Number.isInteger(iv.start_index) && Number.isInteger(iv.end_index) && isHillyInterval(iv))
    .map((iv) => [iv.start_index, iv.end_index]);
}

const LAP_DISTANCE_M = 1000; // tour automatique hors séance d'intervalles
const MIN_WORK_INTERVALS = 2; // séance d'intervalles : au moins 2 intervalles WORK chez Intervals.icu

/** Séance d'intervalles : au moins MIN_WORK_INTERVALS intervalles WORK détectés par Intervals.icu. */
function isIntervalSession(intervals) {
  return (Array.isArray(intervals) ? intervals : []).filter((iv) => String(iv.type || '').toUpperCase() === 'WORK').length >= MIN_WORK_INTERVALS;
}

/** Distance cumulée (m) par échantillon : flux distance, sinon intégrale de velocity_smooth. */
function cumulativeDistance(st, n) {
  if (Array.isArray(st.distance) && st.distance.length >= n) return st.distance;
  const out = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const dt = st.time[i] - st.time[i - 1];
    const v = st.velocity_smooth[i];
    out[i] = out[i - 1] + (dt > 0 && dt <= MAX_SAMPLE_GAP_S && v > 0 ? v * dt : 0);
  }
  return out;
}

/**
 * Tours d'une sortie, en plages d'échantillons [début, fin] : les intervalles Intervals.icu pour une
 * séance d'intervalles (les trous entre eux découpés au km), sinon un tour par kilomètre.
 */
function lapRanges(st, intervals) {
  const n = Math.min(st.time.length, st.velocity_smooth.length);
  const dist = cumulativeDistance(st, n);
  const byKm = (from, to, out) => {
    if (to <= from) return out;
    let start = from;
    let next = (dist[from] || 0) + LAP_DISTANCE_M;
    for (let i = from + 1; i <= to; i++) {
      if ((dist[i] || 0) >= next) {
        out.push([start, i]);
        start = i;
        next += LAP_DISTANCE_M;
      }
    }
    if (start < to) out.push([start, to]);
    return out;
  };
  const ranges = [];
  if (isIntervalSession(intervals)) {
    const ivs = intervals
      .filter((iv) => Number.isInteger(iv.start_index) && Number.isInteger(iv.end_index) && iv.end_index > iv.start_index)
      .map((iv) => [Math.max(0, iv.start_index), Math.min(n - 1, iv.end_index)])
      .sort((x, y) => x[0] - y[0]);
    let cursor = 0;
    for (const [a, b] of ivs) {
      if (a < cursor) continue; // chevauchement : on garde le premier
      byKm(cursor, a, ranges);
      ranges.push([a, b]);
      cursor = b;
    }
    byKm(cursor, n - 1, ranges);
    return { mode: 'intervalles', ranges };
  }
  return { mode: 'km', ranges: byKm(0, n - 1, ranges) };
}

/**
 * Secondes par palier d'une sortie CAP, par tour (voir lapRanges) : chaque tour compte en entier dans
 * le palier de son allure moyenne (distance / temps en mouvement), ou de sa VAP moyenne (ga_velocity)
 * ou puissance moyenne (watts / FTP course) s'il est vallonné : plus de la moitié de son temps dans
 * les intervalles vallonnés `ranges` (voir isHillyInterval ; décision par intervalle car la pente tirée
 * d'une altitude GPS bruitée signale à tort une bonne partie d'une sortie plate). Échantillons à
 * l'arrêt ou après un trou d'enregistrement ignorés. Renvoie { secs: [4], hillySecs, laps, mode } ou null.
 */
function runSecsByZone(st, threshold, { hillBasis = 'gap', ftp = null, ranges = [], intervals = [], laps: fixedLaps = null, lapSpeeds = null, paceBounds = PACE_BUCKET_BOUNDS, powerBounds = POWER_BUCKET_BOUNDS } = {}) {
  const { time, velocity_smooth: speed } = st;
  if (!Array.isArray(time) || !Array.isArray(speed)) return null;
  const n = Math.min(time.length, speed.length);
  const hillValues = hillBasis === 'watts' ? st.watts : st.ga_velocity;
  const hilly = new Uint8Array(n);
  if (Array.isArray(hillValues)) {
    for (const [a, b] of ranges) for (let i = Math.max(0, a); i <= Math.min(n - 1, b); i++) hilly[i] = 1;
  }
  const dist = Array.isArray(st.distance) ? st.distance : null;
  const secs = [0, 0, 0, 0];
  let hillySecs = 0;
  // Tours imposés (recalculés d'après la séance prévue, voir lapDetection.js), sinon km / intervalles.
  const { mode, ranges: laps } = fixedLaps ? { mode: 'seance', ranges: fixedLaps } : lapRanges(st, intervals);
  for (let k = 0; k < laps.length; k++) {
    const [a, b] = laps[k];
    let moving = 0;
    let movingDist = 0;
    let hillyT = 0;
    let hillSum = 0;
    let hillT = 0;
    for (let i = a + 1; i <= b && i < n; i++) {
      const dt = time[i] - time[i - 1];
      const v = speed[i];
      if (!(dt > 0) || dt > MAX_SAMPLE_GAP_S || !(v >= MIN_MOVING_SPEED)) continue;
      moving += dt;
      movingDist += dist ? Math.max(0, (dist[i] || 0) - (dist[i - 1] || 0)) : v * dt;
      if (hilly[i]) hillyT += dt;
      const hv = Array.isArray(hillValues) ? hillValues[i] : null;
      if (Number.isFinite(hv)) {
        hillSum += hv * dt;
        hillT += dt;
      }
    }
    if (!(moving > 0)) continue;
    let bucket;
    if (hillyT > moving / 2 && hillT > 0) {
      const hv = hillSum / hillT;
      bucket = hillBasis === 'watts' ? bucketIndex((hv / ftp) * 100, powerBounds) : bucketIndex((hv / threshold) * 100, paceBounds, true);
      hillySecs += moving;
    } else {
      // Allure du tour fournie par l'appelant (celle de la montre), sinon celle du flux.
      const speed = lapSpeeds && lapSpeeds[k] > 0 ? lapSpeeds[k] : movingDist / moving;
      bucket = bucketIndex((speed / threshold) * 100, paceBounds, true); // borne haute incluse
    }
    secs[bucket] += moving;
  }
  return { secs, hillySecs, laps: laps.length, mode };
}

/** Clé de cache des temps par palier d'une sortie CAP (voir streamRunBuckets). Les bornes en font
 * partie : un changement de zones chez l'athlète recalcule ses sorties. */
function runBucketsKey(apiKey, activity, threshold, { hillBasis = 'gap', ftp = null, paceBounds = PACE_BUCKET_BOUNDS, powerBounds = POWER_BUCKET_BOUNDS, targets = null } = {}) {
  const tKey = targets && targets.length ? 'montre:' + targets.map((t) => `${t.secs}:${t.lo}:${t.hi}:${t.unit}`).join(',') : '';
  return zoneCache.cacheKey(apiKey, 'run8-tours', activity.id, threshold, hillBasis, ftp, paceBounds.join('/'), hillBasis === 'watts' ? powerBounds.join('/') : '', tKey);
}

/** Temps par palier d'une sortie CAP depuis ses flux et ses intervalles (voir runSecsByZone), mis en
 * cache. `ftp` n'est utilisé que si `hillBasis` = 'watts' ; `prefetched` : l'appelant a déjà chargé
 * la clé depuis le cache partagé (zoneCache.prefetch). Les nouveaux résultats partent dans le
 * cache partagé au `zoneCache.flush(apiKey)` de l'appelant. */
async function streamRunBuckets(apiKey, activity, threshold, opts = {}) {
  const { hillBasis = 'gap', ftp = null, paceBounds = PACE_BUCKET_BOUNDS, powerBounds = POWER_BUCKET_BOUNDS } = opts;
  const key = runBucketsKey(apiKey, activity, threshold, opts);
  let hit = zoneCache.get(key);
  if (hit === undefined && !opts.prefetched) {
    await zoneCache.prefetch(apiKey, [key]);
    hit = zoneCache.get(key);
  }
  if (hit !== undefined) return hit;
  let value = null;
  try {
    const dist = Number(activity.distance) || 0;
    const flat = dist > 0 && ((Number(activity.total_elevation_gain) || 0) / dist) * 1000 < FLAT_ACTIVITY_GAIN_M_PER_KM;
    const hillField = hillBasis === 'watts' ? 'watts' : 'ga_velocity';
    const targets = Array.isArray(opts.targets) && opts.targets.length ? opts.targets : null;
    const types = ['time', 'velocity_smooth', 'distance'];
    if (!flat || targets) types.push(hillField);
    if (targets) types.push('ga_velocity', 'altitude', 'watts');
    // Intervalles toujours lus : ils disent si c'est une séance d'intervalles (tours = intervalles).
    const [st, iv, watchLaps] = await Promise.all([
      fetchActivityStreams(apiKey, activity.id, [...new Set(types)]),
      fetchActivityIntervals(apiKey, activity.id).catch(orElse(null)),
      targets ? fetchWatchLaps(apiKey, activity.id) : [],
    ]);
    let intervals = (iv && iv.icu_intervals) || [];
    // Séance planifiée avec tours auto de la montre, ou tours sans rapport avec les étapes prévues :
    // tours recalculés (échauffement, répétitions, récups, retour au calme), comme l'analyse de séance.
    let laps = null;
    let lapSpeeds = null;
    if (targets) {
      intervals = lapDetection.applyWatchLaps(intervals, watchLaps);
      const r = await lapDetection.rebuildLaps(intervals, targets, async () => st);
      // Échauffement, récups et retour au calme de plus de 1 km redécoupés au km, comme le tableau de
      // l'analyse de séance (choix de Nathan) : chaque km compte dans la zone de son allure moyenne.
      const split = r.laps ? lapDetection.splitLongRestLaps(st, r.laps) : null;
      if (split && split.every((l) => Number.isInteger(l.start_index) && Number.isInteger(l.end_index))) {
        intervals = split;
        laps = split.map((l) => [l.start_index, l.end_index]);
        lapSpeeds = split.map((l) => l.average_speed);
      }
    }
    // Sans répétitions prévues (ou séance non retrouvée) : un tour par km, comme le tableau de
    // l'analyse de séance, quels que soient les tours de la montre.
    value = runSecsByZone(st, threshold, { hillBasis, ftp, ranges: flat && !laps ? [] : hillyRanges(intervals), intervals: laps ? intervals : [], laps, lapSpeeds, paceBounds, powerBounds });
  } catch (e) {
    if (e.quota) throw e;
    recentFailures.set(key, Date.now());
    return null; // échec ponctuel : ne pas mettre en cache, on réessaiera plus tard
  }
  zoneCache.set(apiKey, key, value);
  return value;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Secours sans flux de vitesse : zones d'allure Intervals.icu (7 zones) redistribuées au prorata
 * dans nos 4 paliers. null si l'activité n'expose pas de temps par zone. */
function paceBucketsFromZoneTimes(a, field, settings) {
  const times = normalizeZoneTimes(a[field]);
  if (!times.length) return null;
  const pct = Array.isArray(a.pace_zones) && a.pace_zones.length
    ? a.pace_zones
    : settings && Array.isArray(settings.pace_zones) && settings.pace_zones.length ? settings.pace_zones : DEFAULT_PACE_ZONES;
  const bucketBounds = paceBoundsFor(settings);
  const acc = [0, 0, 0, 0];
  times.forEach((z, i) => {
    if (pct[i] == null) return;
    const lowPct = i === 0 ? 0 : pct[i - 1];
    splitSecsByBuckets(lowPct, pct[i], z.secs, bucketBounds).forEach((s, b) => (acc[b] += s));
  });
  return acc;
}

/** Secours sans flux : zones Intervals.icu redistribuées au prorata ; zones de VAP pour une sortie
 * vallonnée dans son ensemble (D+ par km au-delà de HILLY_GRADE_PCT), zones d'allure sinon. */
function runBucketsFromZoneTimes(a, settings) {
  const dist = Number(a.distance) || 0;
  const hilly = dist > 0 && ((Number(a.total_elevation_gain) || 0) / dist) * 100 >= HILLY_GRADE_PCT;
  if (hilly) {
    const g = paceBucketsFromZoneTimes(a, 'gap_zone_times', settings);
    if (g) return g;
  }
  return paceBucketsFromZoneTimes(a, 'pace_zone_times', settings);
}

/**
 * Étapes de travail prévues (cibles) de chaque activité réalisée liée à une séance planifiée
 * (paired_activity_id) : { [activityId]: [{ secs, lo, hi, unit }] }. Sert à recalculer les tours
 * quand ceux de la montre ne suivent pas la séance (tours auto).
 */
function workTargetsByActivity(events, profile) {
  const linked = (Array.isArray(events) ? events : []).filter(
    (e) => e && e.paired_activity_id != null && ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase())
  );
  if (!linked.length) return {};
  const zones = classifyPlannedSessions(
    profile,
    linked.map((e) => ({ key: String(e.paired_activity_id), type: e.type, description: e.description, workoutDoc: e.workout_doc }))
  );
  const out = {};
  for (const [id, z] of Object.entries(zones)) {
    const t = (z.workTargets || []).map((w) => ({ secs: w.secs, lo: w.lo, hi: w.hi, unit: w.unit }));
    if (t.length) out[id] = t;
  }
  return out;
}

async function buildPaceZoneChart(f, canonicalWeeks, profile, apiKey, plannedCtx, pairedEvents = null, budget = { runs: MAX_RUNS_PER_LOAD }) {
  const targetsFor = workTargetsByActivity(pairedEvents || (plannedCtx && plannedCtx.pairedEvents), profile);
  const runRows = f.filter((a) => a.date && RUN_TRAIL.has(normalizeSportKey(a.type)) && !a.ignore_pace);
  const refSettings = sportSettingsFor(profile, 'Run');
  const currentThreshold = refSettings && refSettings.threshold_pace > 0 ? refSettings.threshold_pace : null;

  // Référence de chaque sortie : allure seuil figée par Intervals.icu sur l'activité ; à défaut (sortie
  // antérieure au premier réglage), la plus ancienne valeur figée connue, sinon le réglage actuel.
  const snapshots = runRows.filter((a) => a.threshold_pace > 0).sort((x, y) => compareIso(x.date, y.date));
  const fallbackThreshold = snapshots.length ? snapshots[0].threshold_pace : currentThreshold;
  const thresholdFor = (a) => (a.threshold_pace > 0 ? a.threshold_pace : fallbackThreshold);

  // Toutes les sorties avec un flux de vitesse : classement par tour (km ou intervalles) depuis les flux.
  const fromStreams = new Map(); // activity.id -> secs[4]
  let pendingCount = 0; // sorties laissées pour une prochaine ouverture
  if (apiKey && fallbackThreshold) {
    const withStream = runRows.filter(
      (a) => a.id != null && thresholdFor(a) > 0 && (!Array.isArray(a.stream_types) || a.stream_types.includes('velocity_smooth'))
    );
    const optsFor = (a) => {
      const settings = sportSettingsFor(profile, a.type) || refSettings;
      return {
        hillBasis: runHillBasis(a, settings),
        ftp: runFtp(a, settings),
        paceBounds: paceBoundsFor(settings),
        powerBounds: powerBoundsFor(settings),
        targets: targetsFor[String(a.id)] || null,
      };
    };
    // Tout le lot en une lecture du cache partagé ; seules les sorties jamais calculées coûtent des
    // appels Intervals.icu, et leurs résultats repartent en une écriture.
    const keyFor = (a) => runBucketsKey(apiKey, a, thresholdFor(a), optsFor(a));
    await zoneCache.prefetch(apiKey, withStream.map(keyFor));
    const missing = [];
    for (const a of withStream) {
      const hit = zoneCache.get(keyFor(a));
      if (hit) fromStreams.set(a.id, hit.secs);
      else if (hit === undefined && !(Date.now() - recentFailures.get(keyFor(a)) < FAILURE_RETRY_MS)) missing.push(a);
    }
    missing.sort((x, y) => compareIso(y.date, x.date));
    const todo = missing.slice(0, budget.runs);
    budget.runs -= todo.length;
    pendingCount = missing.length - todo.length;
    // Écrits au fur et à mesure : un calcul interrompu ne repart pas de zéro.
    for (let i = 0; i < todo.length; i += FLUSH_EVERY) {
      const batch = todo.slice(i, i + FLUSH_EVERY);
      try {
        const computed = await mapWithConcurrency(batch, STREAM_FETCH_CONCURRENCY, (a) =>
          streamRunBuckets(apiKey, a, thresholdFor(a), { ...optsFor(a), prefetched: true })
        );
        batch.forEach((a, k) => computed[k] && fromStreams.set(a.id, computed[k].secs));
      } finally {
        await zoneCache.flush(apiKey);
      }
    }
  }

  function bucketsFor(field) {
    return (a) => {
      const s = fromStreams.get(a.id);
      if (s) return s;
      // Secours : zones Intervals.icu redistribuées au prorata dans nos 4 zones.
      return runBucketsFromZoneTimes(a, sportSettingsFor(profile, a.type) || refSettings);
    };
  }

  const make = (field) => {
    const rows = runRows.filter((a) => (Array.isArray(a[field]) && a[field].length) || fromStreams.has(a.id));
    const agg = aggregateWeeklyBuckets(rows, 4, runSubSportLabel, bucketsFor(field));
    // Références en s/km entières (allure au seuil) pour l'infobulle et les repères de changement.
    const refs = referenceTimeline(rows, (a) => {
      const v = thresholdFor(a);
      return v > 0 ? Math.round(1000 / v) : null;
    });
    return { sports: agg.sports, rows: agg.rows, refs };
  };

  const pace = make('pace_zone_times');
  return {
    weeks: canonicalWeeks,
    zoneIds: PACE_ZONE_GROUP_IDS,
    pctBounds: paceBoundsFor(refSettings),
    pace, // { sports, rows, refs: { byWeek: {semaine: [s/km…]}, changes, current } }
    // Sorties antérieures au réglage du seuil, recalculées avec la plus ancienne allure seuil connue.
    recomputedCount: runRows.filter((a) => !(a.threshold_pace > 0) && fromStreams.has(a.id)).length,
    // Sorties sans flux exploitable : zones Intervals.icu redistribuées au prorata (approximation).
    approxCount: runRows.filter((a) => !fromStreams.has(a.id) && normalizeZoneTimes(a.pace_zone_times).length).length,
    // Sorties encore approchées, à calculer aux prochaines ouvertures (voir MAX_RUNS_PER_LOAD).
    pendingCount,
    // Projection sur les séances planifiées, d'après les cibles d'allure des séances.
    planned: plannedCtx ? buildPlannedPaceRows(plannedCtx.futureRaw, profile, plannedCtx.today, plannedCtx.realActivityDates) : null,
  };
}

// ------------------------------------------------------------
// Projection des zones sur les séances PLANIFIÉES (allure CAP, puissance vélo)
// Source : workout_doc d'Intervals.icu (structure de la séance : étapes, durées, répétitions, cibles).
// Chaque étape est classée dans un palier d'après le milieu de sa cible, avec les références
// ACTUELLES (FTP, allure seuil, zones) puisqu'elles s'appliqueront aux séances à venir.
// ------------------------------------------------------------

/** Étapes dans l'ordre chronologique, répétitions déroulées (8x [2m, 1m] -> 16 étapes) : [{ step, secs }]. */
function unrollWorkoutSteps(steps, out = []) {
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s) continue;
    if (Array.isArray(s.steps) && s.steps.length) {
      const reps = s.reps > 0 ? Math.min(s.reps, 200) : 1;
      for (let r = 0; r < reps; r++) unrollWorkoutSteps(s.steps, out);
    } else if (s.duration > 0) out.push({ step: s, secs: s.duration });
  }
  return out;
}

/**
 * Étapes d'une séance planifiée : [{ step, secs }], depuis son workout_doc, à défaut sa description.
 * `step.rpe` ({ lo, hi }) sur les étapes au RPE, c'est-à-dire sans cible d'allure, de FC ni de puissance.
 */
function plannedSteps(doc, description, isBike) {
  const fromText = stepsFromDescription(description, isBike);
  const list = doc && Array.isArray(doc.steps) && doc.steps.length ? unrollWorkoutSteps(doc.steps) : null;
  if (!list) return fromText;
  const rpes = list.map(({ step }) => parseRpe(step.text));
  // Texte d'étape sans RPE alors que la description en a : repris de celle-ci si les étapes se correspondent.
  const useText = !rpes.some(Boolean) && fromText.length === list.length;
  return list.map(({ step, secs }, i) => {
    const rpe = useText ? fromText[i].step.rpe : rpes[i];
    return rpe && !hasTarget(step) ? { step: { ...step, rpe }, secs } : { step, secs };
  });
}

const hasTarget = (step) => Boolean(step.pace || step.hr || step.power);

/** Milieu d'une cible : { value } ou { start, end }. */
function targetMid(t) {
  if (!t) return null;
  if (t.value != null && Number.isFinite(Number(t.value))) return Number(t.value);
  const a = Number(t.start);
  const b = Number(t.end);
  if (Number.isFinite(a) && Number.isFinite(b)) return (a + b) / 2;
  if (Number.isFinite(a)) return a;
  if (Number.isFinite(b)) return b;
  return null;
}

/** Milieu (dans l'unité des bornes) d'une cible exprimée en numéros de zone, ex: "Z1-Z2".
 * `upper` = bornes hautes des zones (Z1 commence à 0 ; une borne "ouverte" ≥ 300 vaut bas + 10). */
function zoneTargetMid(t, upper) {
  if (!t || !Array.isArray(upper) || !upper.length) return null;
  const z1 = Math.round(Number(t.value != null ? t.value : t.start));
  const z2 = Math.round(Number(t.value != null ? t.value : t.end != null ? t.end : t.start));
  if (!(z1 >= 1) || !(z2 >= 1)) return null;
  const lo = Math.min(z1, z2);
  const hi = Math.min(Math.max(z1, z2), upper.length);
  const low = lo <= 1 ? 0 : upper[Math.min(lo, upper.length) - 2];
  let high = upper[hi - 1];
  if (!(high > 0) || high >= 300) high = low + 10;
  return (low + high) / 2;
}

/** Palier d'une valeur. `upperInclusive` : la borne appartient au palier inférieur (ex: 101% -> seuil). */
function bucketIndex(value, bounds, upperInclusive = false) {
  let b = 0;
  while (b < bounds.length && (upperInclusive ? value > bounds[b] : value >= bounds[b])) b++;
  return b;
}

/** Zone FC (1..7) d'une cible FC (%FCmax, %LTHR, zone FC ou bpm), ou null. */
function hrTargetZone(t, settings) {
  if (!t || !settings) return null;
  const zones = Array.isArray(settings.hr_zones) ? settings.hr_zones : null;
  if (!zones || !zones.length) return null;
  let bpm = null;
  if (t.units === 'hr_zone') bpm = zoneTargetMid(t, zones);
  else if (t.units === '%hr' && settings.max_hr > 0) bpm = (targetMid(t) * settings.max_hr) / 100;
  else if (t.units === '%lthr' && settings.lthr > 0) bpm = (targetMid(t) * settings.lthr) / 100;
  else if (t.units === 'bpm' || t.units === 'hr') bpm = targetMid(t);
  if (!(bpm > 0)) return null;
  const i = zones.findIndex((z) => bpm <= z);
  return i === -1 ? zones.length : i + 1;
}

/** Séances planifiées à venir non encore réalisées (même règle que la projection de charge :
 * pas de séance liée, pas d'activité réelle déjà enregistrée ce jour-là). */
function upcomingWorkouts(futureRaw, typesSet, today, realActivityDates) {
  return (Array.isArray(futureRaw) ? futureRaw : [])
    .filter((e) => String(e.category || '').toUpperCase() === 'WORKOUT' && e.workout_doc && (!typesSet || typesSet.has(normalizeSportKey(e.type))))
    .map((e) => ({ ...e, date: dateOnly(e.start_date_local || e.start_date) }))
    .filter((e) => e.date && compareIso(e.date, today) >= 0 && !e.paired_activity_id && !(realActivityDates && realActivityDates.has(e.date)));
}

/**
 * Agrège des séances planifiées en minutes hebdomadaires par palier. `classify(step)` renvoie
 * { bucket, estimated, veryEasy } (estimated = palier déduit d'une cible FC ou RPE, faute de cible
 * allure/puissance ; veryEasy = RPE 1).
 */
function buildPlannedZoneRows(workouts, nBuckets, labelFn, classify) {
  let totalSecs = 0;
  let estimatedSecs = 0;
  // Un palier de plus en interne : part « très facile » (RPE 1), déjà comptée dans le premier palier.
  const agg = aggregateWeeklyBuckets(workouts, nBuckets + 1, labelFn, (e) => {
    const acc = new Array(nBuckets + 1).fill(0);
    for (const { step, secs } of plannedSteps(e.workout_doc, e.description, BIKE_TYPES.has(normalizeSportKey(e.type)))) {
      const { bucket, estimated, veryEasy } = classify(step, e);
      acc[bucket] += secs;
      if (veryEasy) acc[nBuckets] += secs;
      totalSecs += secs;
      if (estimated) estimatedSecs += secs;
    }
    return acc.some((v) => v > 0) ? acc : null;
  });
  return {
    sports: agg.sports,
    rows: agg.rows.map(({ minutes, ...r }) => ({ ...r, minutes: minutes.slice(0, nBuckets), veryEasy: minutes[nBuckets] })),
    weeks: [...new Set(agg.rows.map((r) => r.week))].sort(compareIso),
    workouts: workouts.length,
    hrEstimatedPct: totalSecs > 0 ? Math.round((estimatedSecs / totalSecs) * 100) : 0,
  };
}

/** Palier de puissance (0-3) d'une étape d'après sa cible de puissance, ou null si pas de cible. */
function powerTargetBucket(step, settings) {
  const p = step.power;
  if (!p) return null;
  const ftp = settings && settings.ftp > 0 ? settings.ftp : null;
  let pct = null;
  if (p.units === '%ftp') pct = targetMid(p);
  else if (p.units === 'w' && ftp) pct = (targetMid(p) / ftp) * 100;
  else if (p.units === 'power_zone') pct = zoneTargetMid(p, settings && settings.power_zones);
  return pct != null ? bucketIndex(pct, powerBoundsFor(settings)) : null;
}

/** Palier d'allure (0-3) d'une étape d'après sa cible d'allure, ou null si pas de cible. */
function paceTargetBucket(step, settings) {
  const t = step.pace;
  if (!t) return null;
  const threshold = settings && settings.threshold_pace > 0 ? settings.threshold_pace : null;
  const paceZones = settings && Array.isArray(settings.pace_zones) && settings.pace_zones.length ? settings.pace_zones : DEFAULT_PACE_ZONES;
  let pct = null;
  if (t.units === '%pace') pct = targetMid(t);
  else if (t.units === 'pace_zone') pct = zoneTargetMid(t, paceZones);
  else if (t.units === 'secs' && threshold) {
    const secPerKm = targetMid(t);
    if (secPerKm > 0) pct = (1000 / secPerKm / threshold) * 100;
  }
  return pct != null ? bucketIndex(pct, paceBoundsFor(settings), true) : null;
}

/** Projection puissance vélo : cible %FTP / watts / zone de puissance, sinon FC
 * (Z1-Z2 -> EF, Z3 -> zone grise, Z4 -> seuil, Z5+ -> VO2). */
function classifyBikeStep(step, settings) {
  const pb = powerTargetBucket(step, settings);
  if (pb != null) return { bucket: pb, estimated: false };
  const hz = hrTargetZone(step.hr, settings);
  if (hz != null) return { bucket: hz <= 2 ? 0 : hz === 3 ? 1 : hz === 4 ? 2 : 3, estimated: true };
  if (step.rpe) return { ...rpeBucket(step.rpe), estimated: true };
  return { bucket: 0, estimated: false }; // étape sans cible (échauffement libre…) : endurance
}

function buildPlannedPowerRows(futureRaw, profile, today, realActivityDates) {
  const workouts = upcomingWorkouts(futureRaw, BIKE_TYPES, today, realActivityDates);
  return buildPlannedZoneRows(workouts, 4, sportLabelFor, (step, e) =>
    classifyBikeStep(step, sportSettingsFor(profile, e.type) || sportSettingsFor(profile, 'Ride'))
  );
}

/** Projection allure CAP : cible %allure seuil / zone d'allure / allure absolue, sinon FC (modèle FC
 * à 4 zones : Z1 -> EF, Z2-Z3 -> zone grise, Z4 -> sub-seuil, Z5+ -> VO2). */
function classifyRunStep(step, settings) {
  const pb = paceTargetBucket(step, settings);
  if (pb != null) return { bucket: pb, estimated: false };
  const hz = hrTargetZone(step.hr, settings);
  if (hz != null) return { bucket: hz === 1 ? 0 : hz <= 3 ? 1 : hz === 4 ? 2 : 3, estimated: true };
  if (step.rpe) return { ...rpeBucket(step.rpe), estimated: true };
  return { bucket: 0, estimated: false };
}

function buildPlannedPaceRows(futureRaw, profile, today, realActivityDates) {
  const workouts = upcomingWorkouts(futureRaw, RUN_TRAIL, today, realActivityDates);
  return buildPlannedZoneRows(workouts, 4, runSubSportLabel, (step, e) =>
    classifyRunStep(step, sportSettingsFor(profile, e.type) || sportSettingsFor(profile, 'Run'))
  );
}

// ------------------------------------------------------------
// Calendrier (page Planification) : zones des séances planifiées, y compris celles pas encore
// envoyées à Intervals.icu (on n'a alors que leur description texte, pas de workout_doc).
// ------------------------------------------------------------

/** Cible d'une étape à partir du texte qui suit sa durée dans une description Intervals.icu
 * ("90-92% Pace", "80%-85% FTP", "Z1-Z2 Pace", "65-75% HR", "94-98% LTHR", "250w", "4:00/km Pace"…),
 * au format des étapes de workout_doc ({ pace | hr | power: { start, end, units } }). */
function parseStepTarget(text, isBike) {
  const t = String(text || '').trim();
  if (!t) return {};
  const word = (rest) => {
    const w = String(rest || '').trim().toLowerCase();
    if (w.startsWith('lthr')) return 'lthr';
    if (w.startsWith('hr')) return 'hr';
    if (w.startsWith('pace')) return 'pace';
    if (w.startsWith('ftp') || w.startsWith('power')) return 'power';
    return isBike ? 'power' : 'pace'; // pas d'unité : cible par défaut du sport
  };
  let m = t.match(/^(\d+(?:\.\d+)?)\s*(%?)\s*(?:-\s*(\d+(?:\.\d+)?)\s*%)?\s*(.*)$/);
  if (m && (m[2] || m[3]) && !/^\d+:\d/.test(t)) {
    const range = { start: Number(m[1]), end: Number(m[3] != null ? m[3] : m[1]) };
    const w = word(m[4]);
    if (w === 'lthr') return { hr: { ...range, units: '%lthr' } };
    if (w === 'hr') return { hr: { ...range, units: '%hr' } };
    if (w === 'power') return { power: { ...range, units: '%ftp' } };
    return { pace: { ...range, units: '%pace' } };
  }
  m = t.match(/^Z(\d)(?:\s*-\s*Z(\d))?\s*(.*)$/i);
  if (m) {
    const range = { start: Number(m[1]), end: Number(m[2] || m[1]) };
    const w = word(m[3]);
    if (w === 'hr' || w === 'lthr') return { hr: { ...range, units: 'hr_zone' } };
    if (w === 'power') return { power: { ...range, units: 'power_zone' } };
    return { pace: { ...range, units: 'pace_zone' } };
  }
  m = t.match(/^(\d+)(?:\s*-\s*(\d+))?\s*w\b/i);
  if (m) return { power: { start: Number(m[1]), end: Number(m[2] || m[1]), units: 'w' } };
  m = t.match(/^(\d+):(\d{2})(?:\s*-\s*(\d+):(\d{2}))?\s*(?:\/\s*km\b|pace\b|$)/i); // allure absolue (min:s par km)
  if (m) {
    const a = Number(m[1]) * 60 + Number(m[2]);
    const b = m[3] != null ? Number(m[3]) * 60 + Number(m[4]) : a;
    return { pace: { start: a, end: b, units: 'secs' } };
  }
  m = t.match(/^(\d+)(?:\s*-\s*(\d+))?\s*bpm\b/i);
  if (m) return { hr: { start: Number(m[1]), end: Number(m[2] || m[1]), units: 'bpm' } };
  return {};
}

/** Étapes (format workout_doc aplati : [{ step, secs }]) d'une description Intervals.icu. */
function stepsFromDescription(description, isBike) {
  return parseDescriptionSteps(description)
    .filter((s) => s.durationMin > 0)
    .map((s) => {
      const targetText = s.lowPct != null ? `${s.lowPct}-${s.highPct}% ${s.zone || ''}` : s.zone;
      const step = parseStepTarget(targetText, isBike);
      const rpe = hasTarget(step) ? null : parseRpe(s.label) || parseRpe(s.zone);
      return { step: rpe ? { ...step, rpe } : step, secs: s.durationMin * 60 };
    });
}

/**
 * CAP : vitesse moyenne estimée (m/s) d'une étape planifiée et libellé de sa cible d'allure quand elle
 * est précise (min/km ou % de l'allure seuil). Cible précise -> milieu de la cible ; sinon (zone
 * d'allure, cible FC, étape libre) -> allure au milieu de son palier. `speed` null sans allure seuil.
 */
function runStepEstimate(step, settings, bucket) {
  const threshold = settings && settings.threshold_pace > 0 ? settings.threshold_pace : null;
  const t = step && step.pace;
  const secsLabel = (a, b) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return lo === hi ? `${fmtPaceSecs(lo)}/km` : `${fmtPaceSecs(lo)}–${fmtPaceSecs(hi)}/km`;
  };
  if (t && t.units === 'secs') {
    const a = Number(t.start != null ? t.start : t.value);
    const b = Number(t.end != null ? t.end : a);
    if (a > 0 && b > 0) return { speed: 1000 / ((a + b) / 2), target: secsLabel(a, b) };
  }
  if (t && t.units === '%pace') {
    const a = Number(t.start != null ? t.start : t.value);
    const b = Number(t.end != null ? t.end : a);
    if (a > 0 && b > 0) {
      if (!threshold) return { speed: null, target: a === b ? `${a} % allure seuil` : `${Math.min(a, b)}–${Math.max(a, b)} % allure seuil` };
      // % de la vitesse seuil : le % le plus haut donne l'allure la plus rapide (moins de s/km).
      return { speed: (threshold * (a + b)) / 200, target: secsLabel(1000 / ((threshold * a) / 100), 1000 / ((threshold * b) / 100)) };
    }
  }
  if (!threshold) return { speed: null, target: null };
  if (t && t.units === 'pace_zone') {
    // Milieu des zones d'allure demandées ; Z1 démarre à "haut de Z1 − 15 pts" (et non à 0 %, qui
    // donnerait une allure de marche), une zone ouverte s'arrête à "bas + 10 pts".
    const upper = settings && Array.isArray(settings.pace_zones) && settings.pace_zones.length ? settings.pace_zones : DEFAULT_PACE_ZONES;
    const z1 = Math.round(Number(t.value != null ? t.value : t.start));
    const z2 = Math.round(Number(t.value != null ? t.value : t.end != null ? t.end : t.start));
    if (z1 >= 1 && z2 >= 1) {
      const lo = Math.min(Math.min(z1, z2), upper.length);
      const hi = Math.min(Math.max(z1, z2), upper.length);
      const low = lo <= 1 ? upper[0] - 15 : upper[lo - 2];
      let high = upper[hi - 1];
      if (!(high > 0) || high >= 300) high = low + 10;
      return { speed: (threshold * (low + high)) / 200, target: null };
    }
  }
  // Milieu du palier (% de la vitesse seuil) ; paliers extrêmes bornés arbitrairement (EF dès
  // borne basse − 15 pts, VO2 jusqu'à borne haute + 10 pts).
  const b = paceBoundsFor(settings);
  const mids = [b[0] - 7.5, (b[0] + b[1]) / 2, (b[1] + b[2]) / 2, b[2] + 5];
  return { speed: (threshold * mids[bucket]) / 100, target: null };
}

/**
 * Plage cible d'une étape planifiée, pour juger les intervalles réalisés (analyse de séance) :
 * CAP en vitesse (m/s), vélo en watts. Cible précise (min/km, % allure seuil, %FTP, watts) ou zone
 * Intervals.icu ; à défaut (cible FC, étape libre), bornes du palier de l'étape (`approx`).
 * { lo, hi, unit: 'speed' | 'watts', label, approx } ou null (pas de référence).
 */
function stepTargetRange(step, settings, isBike, bucket) {
  const range = (a, b) => [Math.min(a, b), Math.max(a, b)];
  const zoneRange = (t, upper) => {
    if (!t || !Array.isArray(upper) || !upper.length) return null;
    const z1 = Math.round(Number(t.value != null ? t.value : t.start));
    const z2 = Math.round(Number(t.value != null ? t.value : t.end != null ? t.end : t.start));
    if (!(z1 >= 1) || !(z2 >= 1)) return null;
    const lo = Math.min(Math.min(z1, z2), upper.length);
    const hi = Math.min(Math.max(z1, z2), upper.length);
    const low = lo <= 1 ? 0 : upper[lo - 2];
    const high = upper[hi - 1] > 0 && upper[hi - 1] < 300 ? upper[hi - 1] : Infinity;
    return { low, high, name: z1 === z2 ? `Z${z1}` : `Z${Math.min(z1, z2)}-Z${Math.max(z1, z2)}` };
  };
  if (isBike) {
    const ftp = settings && settings.ftp > 0 ? settings.ftp : null;
    const p = step && step.power;
    const a = p ? Number(p.start != null ? p.start : p.value) : NaN;
    const b = p ? Number(p.end != null ? p.end : a) : NaN;
    let lo = null;
    let hi = null;
    let approx = false;
    if (p && p.units === 'w' && a > 0 && b > 0) [lo, hi] = range(a, b);
    else if (p && p.units === '%ftp' && a > 0 && b > 0 && ftp) [lo, hi] = range((ftp * a) / 100, (ftp * b) / 100);
    else if (p && p.units === 'power_zone' && ftp) {
      const z = zoneRange(p, settings && settings.power_zones);
      if (z) [lo, hi] = [(ftp * z.low) / 100, (ftp * z.high) / 100];
    }
    if (lo == null && ftp) {
      const bb = powerBoundsFor(settings);
      [lo, hi] = [bucket === 0 ? 0 : (ftp * bb[bucket - 1]) / 100, bucket >= bb.length ? Infinity : (ftp * bb[bucket]) / 100];
      approx = true;
    }
    if (lo == null) return null;
    const w = (v) => Math.round(v);
    const label = hi === Infinity ? `> ${w(lo)} W` : lo <= 0 ? `< ${w(hi)} W` : w(lo) === w(hi) ? `${w(lo)} W` : `${w(lo)}–${w(hi)} W`;
    return { lo, hi, unit: 'watts', label, approx };
  }
  const threshold = settings && settings.threshold_pace > 0 ? settings.threshold_pace : null;
  const t = step && step.pace;
  const a = t ? Number(t.start != null ? t.start : t.value) : NaN;
  const b = t ? Number(t.end != null ? t.end : a) : NaN;
  let lo = null;
  let hi = null;
  let approx = false;
  if (t && t.units === 'secs' && a > 0 && b > 0) [lo, hi] = range(1000 / a, 1000 / b);
  else if (t && t.units === '%pace' && a > 0 && b > 0 && threshold) [lo, hi] = range((threshold * a) / 100, (threshold * b) / 100);
  else if (t && t.units === 'pace_zone' && threshold) {
    const upper = settings && Array.isArray(settings.pace_zones) && settings.pace_zones.length ? settings.pace_zones : DEFAULT_PACE_ZONES;
    const z = zoneRange(t, upper);
    if (z) [lo, hi] = [(threshold * z.low) / 100, (threshold * z.high) / 100];
  }
  if (lo == null && threshold) {
    const bb = paceBoundsFor(settings);
    [lo, hi] = [bucket === 0 ? 0 : (threshold * bb[bucket - 1]) / 100, bucket >= bb.length ? Infinity : (threshold * bb[bucket]) / 100];
    approx = true;
  }
  if (lo == null) return null;
  const pace = (v) => fmtPaceSecs(1000 / v);
  const label = hi === Infinity ? `< ${pace(lo)}/km` : lo <= 0 ? `> ${pace(hi)}/km` : pace(lo) === pace(hi) ? `${pace(lo)}/km` : `${pace(hi)}–${pace(lo)}/km`;
  return { lo, hi, unit: 'speed', label, approx };
}

/**
 * Vélo : puissance demandée par une étape quand elle est précise (watts ou % de FTP) :
 * { label, lo, hi } en watts, { label } seul sans FTP connue ; null pour une zone, une cible FC ou une étape libre.
 */
function bikeStepTarget(step, settings, bucket) {
  const p = step && step.power;
  if (!p || (p.units !== 'w' && p.units !== '%ftp')) return null;
  const r = stepTargetRange(step, settings, true, bucket);
  if (r && !r.approx) return { label: r.label, lo: r.lo, hi: r.hi };
  const a = Number(p.start != null ? p.start : p.value);
  const b = Number(p.end != null ? p.end : a);
  if (!(a > 0) || !(b > 0)) return null;
  return { label: a === b ? `${a} % FTP` : `${Math.min(a, b)}–${Math.max(a, b)} % FTP` };
}

/** Puissances demandées dans un palier, en un libellé : la valeur unique, sinon l'étendue (ex. « 127–164 W »). */
function bikeTargetsLabel(targets) {
  const labels = [...new Set(targets.map((t) => t.label))];
  if (labels.length < 2) return labels[0] || null;
  if (targets.some((t) => t.lo == null)) return labels.join(' · ');
  return `${Math.round(Math.min(...targets.map((t) => t.lo)))}–${Math.round(Math.max(...targets.map((t) => t.hi)))} W`;
}

/**
 * Minutes par zone (EF / zone grise / sub-seuil / VO2) de séances planifiées, avec les mêmes règles
 * que la projection du dashboard. `sessions` : [{ key, type, description, workoutDoc? }] ; le
 * workout_doc d'Intervals.icu est privilégié quand il existe (séance déjà envoyée et non modifiée).
 * Étapes au RPE : `veryEasy` = minutes à RPE 1 (comprises dans l'EF), `rpeTargets` = RPE demandés par palier.
 * Renvoie { [key]: { sport: 'CAP' | 'Vélo', minutes: [4] } } (séances d'autres sports ou sans
 * étape reconnue : absentes).
 */
function classifyPlannedSessions(profile, sessions) {
  const out = {};
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const key = normalizeSportKey(s.type);
    const isRun = RUN_TRAIL.has(key);
    const isBike = BIKE_TYPES.has(key);
    if (!isRun && !isBike) continue;
    const settings = sportSettingsFor(profile, s.type) || sportSettingsFor(profile, isBike ? 'Ride' : 'Run');
    const steps = plannedSteps(s.workoutDoc, s.description, isBike);
    if (!steps.length) continue;
    const withRpe = steps.some(({ step }) => step.rpe);
    const rpeOnly = withRpe && !steps.some(({ step }) => hasTarget(step));
    const rpeTargets = [[], [], [], [], []]; // 4 paliers + très facile
    let veryEasyMin = 0;
    const minutes = [0, 0, 0, 0];
    const profileSteps = []; // déroulé de la séance, étapes consécutives de même palier fusionnées
    // CAP : bornes réelles des cibles d'allure précises (par palier) et distance estimée.
    const run = isRun ? { km: [0, 0, 0, 0], targets: [[], [], [], []], hasDistance: false } : null;
    const bikeTargets = [[], [], [], []]; // vélo : puissances précises demandées, par palier
    // Étapes de travail (au-dessus de l'EF), dans l'ordre, avec leur plage cible : servent à
    // repérer les intervalles réalisés hors cible dans l'analyse de séance.
    const workTargets = [];
    for (const { step, secs } of steps) {
      const { bucket, veryEasy = false } = isBike ? classifyBikeStep(step, settings) : classifyRunStep(step, settings);
      const rpe = step.rpe ? rpeLabel(step.rpe) : null;
      minutes[bucket] += secs / 60;
      if (veryEasy) veryEasyMin += secs / 60;
      if (rpe) {
        const list = rpeTargets[veryEasy ? 4 : bucket];
        if (!list.includes(rpe)) list.push(rpe);
      }
      if (bucket > 0) {
        const r = stepTargetRange(step, settings, isBike, bucket);
        if (r) workTargets.push({ secs: Math.round(secs), zone: bucket, ...r, hi: r.hi === Infinity ? null : r.hi, ...(rpe ? { rpe } : {}) });
      }
      let km = null;
      let target = rpe;
      if (isBike) {
        const t = bikeStepTarget(step, settings, bucket);
        if (t) {
          target = t.label;
          bikeTargets[bucket].push(t);
        }
      }
      // Au RPE, aucune allure n'est demandée : pas de distance estimée pour la séance.
      if (run && !withRpe) {
        const est = runStepEstimate(step, settings, bucket);
        target = est.target;
        if (target && !run.targets[bucket].includes(target)) run.targets[bucket].push(target);
        if (est.speed > 0) {
          km = (est.speed * secs) / 1000;
          run.km[bucket] += km;
          run.hasDistance = true;
        }
      }
      const last = profileSteps[profileSteps.length - 1];
      if (last && last.zone === bucket && last.veryEasy === veryEasy) {
        last.min += secs / 60;
        if (km != null) last.km = (last.km || 0) + km;
        if (target && !last.targets.includes(target)) last.targets.push(target);
      } else {
        profileSteps.push({ zone: bucket, veryEasy, min: secs / 60, km, targets: target ? [target] : [] });
      }
    }
    const round1 = (v) => Math.round(v * 10) / 10;
    out[s.key] = {
      sport: isBike ? 'Vélo' : 'CAP',
      minutes: minutes.map(round1),
      steps: profileSteps.map((p) => ({
        zone: p.zone,
        ...(p.veryEasy ? { veryEasy: true } : {}),
        min: round1(p.min),
        ...(p.km != null ? { km: Math.round(p.km * 100) / 100 } : {}),
        ...(p.targets.length ? { target: p.targets.join(' · ') } : {}),
      })),
      ...(rpeOnly ? { ref: null, bounds: RPE_BOUNDS } : zoneReference(isBike, settings)),
      ...(withRpe ? { veryEasy: round1(veryEasyMin), rpeTargets: rpeTargets.map((t) => (t.length ? t.join(' · ') : null)) } : {}),
      // Bornes demandées par la séance (CAP : min/km ou % de l'allure seuil ; vélo : watts ou % de FTP), par palier ;
      // null = palier sans cible précise (on garde alors les bornes de la zone).
      targetBounds: run ? run.targets.map((t) => (t.length ? t.join(' · ') : null)) : bikeTargets.map(bikeTargetsLabel),
      ...(run && run.hasDistance ? { km: run.km.map((k) => Math.round(k * 100) / 100) } : {}),
      workTargets: workTargets.map((w) => ({ ...w, lo: Math.round(w.lo * 1000) / 1000, hi: w.hi == null ? null : Math.round(w.hi * 1000) / 1000 })),
    };
  }
  return out;
}

const fmtPaceSecs = (secs) => {
  const t = Math.round(secs);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/**
 * Référence de l'athlète et bornes de nos 4 zones traduites dans son unité, pour l'affichage :
 * CAP -> allures (min/km) depuis la vitesse au seuil (m/s), vélo -> watts depuis la FTP.
 * `thresholdSpeed` / `ftp` peuvent forcer la valeur figée sur une activité réalisée.
 * { ref: '4:05/km' | '250 W' | null, bounds: [4 libellés] | null }.
 */
function zoneReference(isBike, settings, { thresholdSpeed, ftp } = {}) {
  if (isBike) {
    const f = ftp > 0 ? ftp : settings && settings.ftp > 0 ? settings.ftp : null;
    if (!f) return { ref: null, bounds: null };
    const w = powerBoundsFor(settings).map((p) => Math.round((f * p) / 100));
    return { ref: `FTP ${Math.round(f)} W`, bounds: [`< ${w[0]} W`, `${w[0]}–${w[1]} W`, `${w[1]}–${w[2]} W`, `> ${w[2]} W`] };
  }
  const v = thresholdSpeed > 0 ? thresholdSpeed : settings && settings.threshold_pace > 0 ? settings.threshold_pace : null;
  if (!v) return { ref: null, bounds: null };
  const p = paceBoundsFor(settings).map((pct) => fmtPaceSecs(1000 / ((v * pct) / 100)));
  return {
    ref: `seuil ${fmtPaceSecs(1000 / v)}/km`,
    bounds: [`> ${p[0]}/km`, `${p[0]}–${p[1]}/km`, `${p[1]}–${p[2]}/km`, `< ${p[2]}/km`],
  };
}

/**
 * Temps par zone d'UNE activité réalisée (analyse avancée du calendrier), mêmes calculs que le
 * graphique "Travail par zone" : CAP par tour (km, ou intervalles pour une séance d'intervalles) depuis le flux de vitesse (secours :
 * pace_zone_times au prorata), vélo depuis icu_zone_times. `intervals` (icu_intervals bruts) reçoivent
 * chacun un palier d'après leur allure / puissance moyenne.
 * Renvoie { sport, minutes: [4], source: 'stream' | 'approx', ref, bounds, intervalZones: [palier|null] }
 * ou null (autre sport, pas de référence ni de temps par zone).
 */
async function realizedActivityZones(apiKey, activity, profile, intervals = [], { targets = null } = {}) {
  if (!activity) return null;
  const key = normalizeSportKey(activity.type);
  const isRun = RUN_TRAIL.has(key);
  const isBike = BIKE_TYPES.has(key);
  if (!isRun && !isBike) return null;
  const settings = sportSettingsFor(profile, activity.type) || sportSettingsFor(profile, isBike ? 'Ride' : 'Run');

  let secs = null;
  let source = 'stream';
  let basis = 'power'; // vélo : puissance ; CAP : grandeur des portions vallonnées (gap | watts)
  let hillyMin = 0; // CAP : minutes passées en côte / descente, classées à la VAP ou à la puissance
  let intervalZones = intervals.map(() => null);
  let intervalBases = intervals.map(() => null);
  let reference;

  if (isRun) {
    if (activity.ignore_pace) return null;
    // Seuil figé sur l'activité (celui en vigueur à la date de la sortie), sinon réglage actuel.
    const threshold = activity.threshold_pace > 0 ? activity.threshold_pace : settings && settings.threshold_pace > 0 ? settings.threshold_pace : null;
    basis = runHillBasis(activity, settings);
    const ftp = runFtp(activity, settings);
    const hasStream = !Array.isArray(activity.stream_types) || activity.stream_types.includes('velocity_smooth');
    if (threshold && hasStream && activity.id != null) {
      const r = await streamRunBuckets(apiKey, activity, threshold, { hillBasis: basis, ftp, paceBounds: paceBoundsFor(settings), powerBounds: powerBoundsFor(settings), targets });
      await zoneCache.flush(apiKey);
      if (r) {
        secs = r.secs;
        hillyMin = Math.round(r.hillySecs / 60);
      }
    }
    if (!secs) {
      secs = runBucketsFromZoneTimes(activity, settings);
      source = 'approx';
    }
    // Palier de chaque intervalle : allure sur le plat ; VAP (ou puissance moyenne) s'il est vallonné.
    intervalBases = intervals.map((iv) => {
      if (!isHillyInterval(iv)) return 'pace';
      if (basis === 'watts' && iv.average_watts > 0) return 'watts';
      return iv.gap > 0 ? 'gap' : 'pace';
    });
    intervalZones = intervals.map((iv, k) => {
      const b = intervalBases[k];
      if (b === 'watts') return bucketIndex((iv.average_watts / ftp) * 100, powerBoundsFor(settings));
      const speed = b === 'gap' ? iv.gap : iv.average_speed;
      return threshold && speed > 0 ? bucketIndex((speed / threshold) * 100, paceBoundsFor(settings), true) : null;
    });
    reference = zoneReference(false, settings, { thresholdSpeed: threshold });
    if (basis === 'watts' && ftp && reference.ref) reference.ref = `${reference.ref} · FTP CAP ${Math.round(ftp)} W`;
  } else {
    if (normalizeZoneTimes(activity.icu_zone_times).length) secs = powerBucketsFromZoneTimes(activity, settings);
    source = 'approx';
    const ftp = activity.icu_ftp > 0 ? activity.icu_ftp : settings && settings.ftp > 0 ? settings.ftp : null;
    if (ftp) {
      intervalZones = intervals.map((iv) =>
        iv.average_watts > 0 ? bucketIndex((iv.average_watts / ftp) * 100, powerBoundsFor(settings)) : null
      );
    }
    reference = zoneReference(true, settings, { ftp });
  }

  if (!secs || !secs.some((v) => v > 0)) {
    return intervalZones.some((z) => z != null) ? { sport: isBike ? 'Vélo' : 'CAP', minutes: null, source, basis, hillyMin, ...reference, intervalZones, intervalBases } : null;
  }
  return {
    sport: isBike ? 'Vélo' : 'CAP',
    minutes: secs.map((v) => Math.round((v / 60) * 10) / 10),
    source,
    basis,
    hillyMin,
    ...reference,
    intervalZones,
    intervalBases,
  };
}

/** Minutes réalisées par zone et par semaine (CAP : allure par tour ; vélo : puissance),
 * mêmes calculs que le graphique "Travail par zone" du dashboard. { byWeek: { semaine: [4] } }. */
async function buildRealizedZoneHistory(apiKey, athleteId, startIso, endIso) {
  const [rawEvents, profile, calendar] = await Promise.all([
    fetchIntervalsEvents(apiKey, startIso, endIso, athleteId),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
    fetchCalendarEvents(apiKey, startIso, endIso, athleteId).catch(orElse([])),
  ]);
  const f = prepareActivities(rawEvents);
  const pace = await buildPaceZoneChart(f, [], profile, apiKey, null, linkSameDay(calendar, f)).catch(orElse(null));
  const bike = buildPowerZoneChartFor(f, [], profile, BIKE_TYPES, 'Ride', sportLabelFor);
  const byWeek = {};
  const byWeekSport = {}; // { semaine: { Run: [4], Ride: [4] } }
  const add = (rows, sport) => {
    for (const r of rows || []) {
      const arr = byWeek[r.week] || (byWeek[r.week] = [0, 0, 0, 0]);
      const w = byWeekSport[r.week] || (byWeekSport[r.week] = {});
      const sArr = w[sport] || (w[sport] = [0, 0, 0, 0]);
      r.minutes.forEach((m, i) => {
        arr[i] += m;
        sArr[i] += m;
      });
    }
  };
  add(pace && pace.pace && pace.pace.rows, 'Run');
  add(bike.rows, 'Ride');
  return { byWeek, byWeekSport };
}

/** Projection FC, tous sports planifiés : cible FC -> zone FC (Z1 / Z2-Z3 / Z4 / Z5-Z7) ; à défaut,
 * cible d'allure (CAP) ou de puissance (vélo) convertie sur le même rang de zone
 * (EF -> Z1, zone grise -> Z2-Z3, seuil -> Z4, VO2 -> Z5-Z7) ; RPE : même rang ; sans cible -> Z1. */
function buildPlannedHrRows(futureRaw, profile, today, realActivityDates) {
  const workouts = upcomingWorkouts(futureRaw, null, today, realActivityDates);
  return buildPlannedZoneRows(workouts, 4, sportLabelFor, (step, e) => {
    const key = normalizeSportKey(e.type);
    const settings = sportSettingsFor(profile, e.type) || sportSettingsFor(profile, BIKE_TYPES.has(key) ? 'Ride' : 'Run');
    const hz = hrTargetZone(step.hr, settings);
    if (hz != null) return { bucket: hrZoneGroupIndex(`Z${hz}`), estimated: false };
    const alt = RUN_TRAIL.has(key) ? paceTargetBucket(step, settings) : BIKE_TYPES.has(key) ? powerTargetBucket(step, settings) : null;
    if (alt != null) return { bucket: alt, estimated: true };
    if (step.rpe) return { bucket: rpeBucket(step.rpe).bucket, estimated: true };
    return { bucket: 0, estimated: false };
  });
}

// ------------------------------------------------------------
// Efficiency Factor hebdomadaire — Vélo (puissance/FC) & CAP (GAP/FC)
// ------------------------------------------------------------
function buildEfficiencyChart(f, canonicalWeeks) {
  const bikeRows = f.filter(
    (a) => a.date && BIKE_TYPES.has(normalizeSportKey(a.type)) && a.icu_efficiency_factor != null && a.icu_efficiency_factor > 0
  );
  const runRows = f
    .filter((a) => a.date && RUN_TRAIL.has(normalizeSportKey(a.type)) && a.gap != null && a.gap > 0 && a.average_heartrate > 0)
    .map((a) => ({ date: a.date, ef: a.gap / a.average_heartrate }));

  const bikeByWeek = groupMean(bikeRows, (a) => weekStartMonday(a.date), (a) => a.icu_efficiency_factor);
  const runByWeek = groupMean(runRows, (r) => weekStartMonday(r.date), (r) => r.ef);

  return {
    weeks: canonicalWeeks,
    bike: canonicalWeeks.map((w) => (bikeByWeek.has(w) ? Math.round(bikeByWeek.get(w) * 100) / 100 : null)),
    run: canonicalWeeks.map((w) => (runByWeek.has(w) ? Math.round(runByWeek.get(w) * 1000) / 1000 : null)),
  };
}

// ------------------------------------------------------------
// HRV + FC de repos quotidiennes, moyenne mobile 7j + détection descriptive de tendance
// ------------------------------------------------------------
const WELLNESS_HRV_DROP_PCT = -5;
const WELLNESS_RHR_RISE_PCT = 5;

function rolling7(rows, field) {
  return rows.map((r, i) => {
    const start = Math.max(0, i - 6);
    return mean(rows.slice(start, i + 1).map((x) => x[field]));
  });
}

/** Delta (%) entre la moyenne des 7 derniers jours d'une fenêtre et la moyenne des 21 jours qui précèdent. */
function trendDeltaPct(rows, field) {
  const n = rows.length;
  if (n < 8) return null;
  const recent = mean(rows.slice(Math.max(0, n - 7)).map((r) => r[field]));
  const baseline = mean(rows.slice(Math.max(0, n - 28), Math.max(0, n - 7)).map((r) => r[field]));
  if (recent == null || !baseline) return null;
  return ((recent - baseline) / baseline) * 100;
}

/** Analyse de tendance simple et descriptive (pas de diagnostic) : détecte HRV en baisse, FC repos en
 * hausse, la combinaison des deux, ou un retour vers la baseline après un écart récent. */
function computeWellnessTrend(rows) {
  if (rows.length < 15) return null;

  const hrvDeltaPct = trendDeltaPct(rows, 'hrv');
  const rhrDeltaPct = trendDeltaPct(rows, 'rhr');
  if (hrvDeltaPct == null && rhrDeltaPct == null) return null;

  const hrvDown = hrvDeltaPct != null && hrvDeltaPct <= WELLNESS_HRV_DROP_PCT;
  const rhrUp = rhrDeltaPct != null && rhrDeltaPct >= WELLNESS_RHR_RISE_PCT;

  // Statut de tendance tel qu'il aurait été calculé il y a 7 jours, pour détecter un "retour vers la
  // baseline" (écart présent auparavant, résorbé aujourd'hui).
  let wasAbnormal = false;
  if (rows.length >= 35) {
    const prevRows = rows.slice(0, rows.length - 7);
    const prevHrvDelta = trendDeltaPct(prevRows, 'hrv');
    const prevRhrDelta = trendDeltaPct(prevRows, 'rhr');
    wasAbnormal =
      (prevHrvDelta != null && prevHrvDelta <= WELLNESS_HRV_DROP_PCT) || (prevRhrDelta != null && prevRhrDelta >= WELLNESS_RHR_RISE_PCT);
  }

  let status;
  let message;
  if (hrvDown && rhrUp) {
    status = 'both';
    message =
      "VFC en baisse et FC de repos en hausse par rapport à la tendance des dernières semaines — signe descriptif de fatigue accumulée, à replacer dans le contexte (charge récente, sommeil, stress).";
  } else if (hrvDown) {
    status = 'hrvDown';
    message = 'VFC en baisse par rapport à la tendance habituelle des dernières semaines.';
  } else if (rhrUp) {
    status = 'rhrUp';
    message = 'FC de repos en hausse par rapport à la tendance habituelle des dernières semaines.';
  } else if (wasAbnormal) {
    status = 'returning';
    message = 'Retour vers la tendance habituelle (VFC / FC de repos) après un écart récent.';
  } else {
    status = 'normal';
    message = 'VFC et FC de repos dans la tendance habituelle.';
  }

  return { status, message, hrvDeltaPct, rhrDeltaPct };
}

async function buildWellnessChart(apiKey, athleteId, historyStart, historyEnd, pStart, pEnd) {
  const empty = { dates: [], hrv: [], hrvRoll7: [], rhr: [], rhrRoll7: [], trend: null };
  let raw;
  try {
    raw = await fetchWellness(apiKey, historyStart, historyEnd, athleteId);
  } catch (e) {
    return empty;
  }
  if (!raw || !raw.length) return empty;

  const rows = raw
    .map((w) => ({ date: w.id, hrv: NUM_OR_NULL(w.hrv), rhr: NUM_OR_NULL(w.restingHR) }))
    .filter((r) => r.date && (r.hrv != null || r.rhr != null))
    .sort((a, b) => compareIso(a.date, b.date));
  if (!rows.length) return empty;

  const hrvRoll7 = rolling7(rows, 'hrv');
  const rhrRoll7 = rolling7(rows, 'rhr');
  const trend = computeWellnessTrend(rows);

  const display = [];
  for (let i = 0; i < rows.length; i++) {
    if (compareIso(rows[i].date, pStart) < 0 || compareIso(rows[i].date, pEnd) > 0) continue;
    display.push({ date: rows[i].date, hrv: rows[i].hrv, rhr: rows[i].rhr, hrvRoll7: hrvRoll7[i], rhrRoll7: rhrRoll7[i] });
  }

  return {
    dates: display.map((r) => r.date),
    hrv: display.map((r) => r.hrv),
    hrvRoll7: display.map((r) => r.hrvRoll7),
    rhr: display.map((r) => r.rhr),
    rhrRoll7: display.map((r) => r.rhrRoll7),
    trend,
    latest: latestWellness(rows, hrvRoll7, rhrRoll7, historyEnd && compareIso(historyEnd, todayIso()) < 0 ? historyEnd : todayIso()),
  };
}

/**
 * Zones VFC (HRV) et FC de repos du jour, par rapport à la norme personnelle des 60 jours précédents
 * (moyenne et écart-type) :
 *  - VFC : écart en écarts-types (z) ; < −1,5 très basse, −1,5 à −0,5 basse, −0,5 à +1,5 normale, > +1,5 haute ;
 *  - FC de repos : écart en bpm ; ≤ +2 normale, +3 à +5 élevée, > +5 très élevée.
 */
const WELLNESS_BASELINE_DAYS = 60;
const WELLNESS_ZONE_COLORS = { normale: '#22c55e', haute: '#19b3ff', basse: '#f5a524', elevee: '#f5a524', 'tres-basse': '#ef4444', 'tres-elevee': '#ef4444' };
const wellnessZoneOf = (key, label, hint) => ({ key, label, color: WELLNESS_ZONE_COLORS[key], hint });
function hrvZone(value, base) {
  if (!base || !(base.sd > 0)) return null;
  const z = (value - base.mean) / base.sd;
  if (z < -1.5) return { ...wellnessZoneOf('tres-basse', 'Très basse', 'récupération insuffisante'), z: Math.round(z * 10) / 10 };
  if (z < -0.5) return { ...wellnessZoneOf('basse', 'Basse', 'récupération incomplète'), z: Math.round(z * 10) / 10 };
  if (z <= 1.5) return { ...wellnessZoneOf('normale', 'Normale', 'bien récupéré'), z: Math.round(z * 10) / 10 };
  return { ...wellnessZoneOf('haute', 'Haute', 'inhabituellement haute'), z: Math.round(z * 10) / 10 };
}
function rhrZone(value, base) {
  if (!base) return null;
  const d = value - base.mean;
  if (d > 5) return { ...wellnessZoneOf('tres-elevee', 'Très élevée', 'fatigue, maladie ou stress'), ecartBpm: Math.round(d) };
  if (d > 2.5) return { ...wellnessZoneOf('elevee', 'Élevée', 'récupération incomplète'), ecartBpm: Math.round(d) };
  return { ...wellnessZoneOf('normale', 'Normale', 'bien récupéré'), ecartBpm: Math.round(d) };
}

/** Dernière VFC et FC de repos connues (au plus tard à `upTo`), moyenne 7 j, norme 60 j et zone. */
function latestWellness(rows, hrvRoll7, rhrRoll7, upTo) {
  const pick = (key, roll, zoneFn) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (compareIso(rows[i].date, upTo) > 0 || rows[i][key] == null) continue;
      const from = addDaysIso(rows[i].date, -WELLNESS_BASELINE_DAYS);
      const hist = rows.filter((r) => r[key] != null && compareIso(r.date, from) >= 0 && compareIso(r.date, rows[i].date) < 0).map((r) => r[key]);
      let base = null;
      if (hist.length >= 7) {
        const m = hist.reduce((a, b) => a + b, 0) / hist.length;
        const sd = Math.sqrt(hist.reduce((a, b) => a + (b - m) ** 2, 0) / (hist.length - 1));
        base = { mean: Math.round(m * 10) / 10, sd: Math.round(sd * 10) / 10, days: hist.length };
      }
      return { value: rows[i][key], avg7: roll[i], date: rows[i].date, baseline: base, zone: zoneFn(rows[i][key], base) };
    }
    return null;
  };
  return { hrv: pick('hrv', hrvRoll7, hrvZone), rhr: pick('rhr', rhrRoll7, rhrZone) };
}

async function buildDashboardData({
  apiKey,
  athleteId = '0',
  historyStart,
  historyEnd,
  periodStart,
  periodEnd,
  types,
  forecastWeeks = 52,
  // false : zones d'allure CAP non calculées (les plus lentes : un flux par sortie à lire), à
  // demander ensuite à part (paceZonePending: true dans la réponse).
  withPaceZones = true,
}) {
  // Toutes les lectures indépendantes partent en même temps : les appels faits plus bas (calendrier,
  // profil, bien-être) retrouvent la requête déjà en cours ou sa réponse en cache.
  // Date de fin d'analyse passée : tout s'arrête à cette date, sans projection des séances planifiées.
  const pastEnd = compareIso(historyEnd, todayIso()) < 0;
  if (compareIso(historyEnd, historyStart) < 0) {
    return { empty: true, message: "La date de fin d'analyse doit être postérieure à la date de début." };
  }
  const forecastEnd = pastEnd ? historyEnd : addDaysIso(weekStartMonday(todayIso()), forecastWeeks * 7 - 1);
  const ignore = () => {};
  fetchCalendarEvents(apiKey, historyStart, forecastEnd, athleteId).catch(ignore);
  fetchAthleteProfile(apiKey, athleteId).catch(ignore);
  fetchWellness(apiKey, historyStart, historyEnd, athleteId).catch(ignore);

  const rawEvents = await fetchIntervalsEvents(apiKey, historyStart, historyEnd, athleteId);
  const df = prepareActivities(rawEvents);

  if (!df.length) {
    return { empty: true, message: 'Aucune activité réalisée trouvée sur la période sélectionnée.' };
  }

  const allTypes = [...new Set(df.map((a) => a.type).filter(Boolean))].sort();
  const dfDates = df.map((a) => a.date).filter(Boolean).sort(compareIso);
  const minDate = dfDates[0];
  const maxDate = dfDates[dfDates.length - 1];

  const pStart = periodStart || minDate;
  const pEnd = periodEnd || maxDate;
  const selectedTypes = types && types.length ? types : allTypes;

  const f = df.filter(
    (a) => a.date && compareIso(a.date, pStart) >= 0 && compareIso(a.date, pEnd) <= 0 && selectedTypes.includes(a.type)
  );

  const kpis = {
    totalLoad: f.reduce((s, a) => s + a.foster_load, 0),
    totalTime: f.reduce((s, a) => s + a.moving_time, 0),
    totalTimeFmt: fmtTime(f.reduce((s, a) => s + a.moving_time, 0)),
    totalDplus: f.reduce((s, a) => s + NUM(a.total_elevation_gain, 0), 0),
    sessions: f.length,
  };

  // ------------------------------------------------------------
  // Prévisionnel (séances planifiées + courses)
  // ------------------------------------------------------------
  let forecast = { forecastDaily: [], totalPlannedDaily: [], raceEvents: [], planRunWeekly: new Map(), planBikeWeekly: new Map(), planRaceWeekly: new Map(), debugRaw: [] };
  let forecastError = null;
  let futureRaw = [];
  try {
    // Aligné sur le lundi de la semaine en cours : sinon, quand "aujourd'hui" n'est pas un lundi,
    // la dernière semaine de projection est coupée en milieu de semaine et les séances planifiées
    // en fin de semaine (jeudi-dimanche) sont exclues du fetch -> semaine sous-estimée (km/D+/heures/ACWR).
    futureRaw = linkSameDay(await fetchCalendarEvents(apiKey, historyStart, forecastEnd, athleteId), df);
    forecast = buildForecast(futureRaw);
  } catch (e) {
    if (e.quota) throw e;
    forecastError = e.message;
  }

  const currentWeekSessions = buildCurrentWeekSessions(futureRaw, df);

  // Bornées à pEnd : une semaine affichée ne doit jamais inclure des jours au-delà
  // de la période visible ailleurs (sessions, graphiques), sinon l'ACWR "fuit" des
  // activités invisibles dans le reste du dashboard.
  const dfUntilPeriodEnd = df.filter((a) => a.date && compareIso(a.date, pEnd) <= 0);

  // Semaine en cours : réalisé + reste à faire, comme l'ACWR du jour et le calendrier.
  const forecastWeekly = pastEnd ? [] : calculateForecastAcwr(df, remainingPlanDaily(forecast, todayIso()));

  // ------------------------------------------------------------
  // CAP — km / D+ / heures hebdomadaires
  // ------------------------------------------------------------
  const runRows = df.filter((a) => RUN_TRAIL.has(normalizeSportKey(a.type)));
  const runWeekly = weeklySportAgg(runRows, pStart, pEnd);
  const capChart = {
    weeks: runWeekly.map((w) => w.week),
    km: runWeekly.map((w) => w.km),
    dplus: runWeekly.map((w) => w.dplus),
    dplusScaled: runWeekly.map((w) => w.dplus / DPLUS_SCALE),
    heures: runWeekly.map((w) => w.heures),
    plannedWeeks: [...forecast.planRunWeekly.keys()].sort(compareIso),
    plannedHeures: [...forecast.planRunWeekly.keys()].sort(compareIso).map((w) => forecast.planRunWeekly.get(w)),
    plannedRaces: [...forecast.planRunWeekly.keys()].sort(compareIso).map((w) => (forecast.planRaceWeekly.get(w) || []).join(', ')),
    dplusScale: DPLUS_SCALE,
  };

  // ------------------------------------------------------------
  // Vélo — km / D+ / heures / kJ hebdomadaires
  // ------------------------------------------------------------
  const bikeRowsRaw = df.filter((a) => BIKE_TYPES.has(normalizeSportKey(a.type)));
  const bikeRows = bikeRowsRaw.map((a) => {
    const kjCol = a.kilojoules ?? a.total_work ?? a.work_kj;
    let kj;
    if (kjCol != null) kj = NUM(kjCol, 0);
    else if (a.icu_average_watts != null || a.average_watts != null)
      kj = (NUM(a.icu_average_watts ?? a.average_watts, 0) * NUM(a.moving_time, 0)) / 1000;
    else kj = 0;
    return { ...a, kj };
  });
  let bikeWeekly = weeklySportAgg(bikeRows, pStart, pEnd);
  if (runWeekly.length) {
    const bikeByWeek = new Map(bikeWeekly.map((w) => [w.week, w]));
    bikeWeekly = runWeekly
      .map((r) => r.week)
      .concat([...bikeByWeek.keys()].filter((w) => !runWeekly.some((r) => r.week === w)))
      .filter((w, i, arr) => arr.indexOf(w) === i)
      .sort(compareIso)
      .map((week) => bikeByWeek.get(week) || { week, km: 0, dplus: 0, heures: 0, kj: 0 });
  }
  const bikeChart = {
    weeks: bikeWeekly.map((w) => w.week),
    km: bikeWeekly.map((w) => w.km),
    dplus: bikeWeekly.map((w) => w.dplus),
    dplusScaled: bikeWeekly.map((w) => w.dplus / DPLUS_SCALE),
    heures: bikeWeekly.map((w) => w.heures),
    kj: bikeWeekly.map((w) => w.kj),
    plannedWeeks: [...forecast.planBikeWeekly.keys()].sort(compareIso),
    plannedHeures: [...forecast.planBikeWeekly.keys()].sort(compareIso).map((w) => forecast.planBikeWeekly.get(w)),
    plannedRaces: [...forecast.planBikeWeekly.keys()].sort(compareIso).map((w) => (forecast.planRaceWeekly.get(w) || []).join(', ')),
    plannedKj: [...forecast.planBikeWeekly.keys()].sort(compareIso).map((w) => Math.round((forecast.planBikeKjWeekly && forecast.planBikeKjWeekly.get(w)) || 0)),
    dplusScale: DPLUS_SCALE,
  };

  // ------------------------------------------------------------
  // ACWR
  // ------------------------------------------------------------
  const loadMetrics = calculateLoadMetrics(dfUntilPeriodEnd);
  const metricsDisplay = loadMetrics.filter((m) => compareIso(m.week, pStart) >= 0 && compareIso(m.week, pEnd) <= 0);

  const forecastOnly = forecastWeekly.filter((w) => w.is_forecast);

  const acwrByWeek = new Map((pastEnd ? loadMetrics : forecastWeekly).map((w) => [w.week, w.acwr]));
  const raceMarkers = forecast.raceEvents
    .map((r) => ({ week: weekStartMonday(r.date), name: r.name }))
    .filter((r) => acwrByWeek.has(r.week) && acwrByWeek.get(r.week) != null)
    .map((r) => ({ week: r.week, name: r.name, acwr: acwrByWeek.get(r.week) }));

  // Barres de charge hebdo : réelle pour les semaines déjà vécues, planifiée pour les jours pas
  // encore vécus. Sur la semaine en cours les deux coexistent (déjà réalisé + reste planifié),
  // empilées pour visualiser la charge totale prévue de la semaine.
  const today = pastEnd ? historyEnd : todayIso();
  const realWeeklyMap = new Map(loadMetrics.map((m) => [m.week, m.weekly_load]));
  // Charge chronique "actuelle" indépendante de la période affichée : pEnd (donc metricsDisplay)
  // s'arrête à la dernière activité réelle, qui peut être ancienne si l'athlète (souvent un
  // coaché) n'a pas loggé récemment. On réutilise le chronic_load_4w déjà calculé pour la semaine
  // en cours dans forecastWeekly (même source que l'ACWR prévisionnel affiché), pour rester
  // cohérent avec celui-ci ; à défaut (aucune séance planifiée), on retombe sur le réel jusqu'à
  // aujourd'hui, comme dans l'onglet planification.
  const currentWeekEntry = forecastWeekly.find((w) => w.week === weekStartMonday(today));
  let currentChronicLoad = currentWeekEntry && currentWeekEntry.chronic_load_4w > 0 ? currentWeekEntry.chronic_load_4w : null;
  if (currentChronicLoad == null) {
    const loadMetricsToToday = calculateLoadMetrics(df.filter((a) => a.date && compareIso(a.date, today) <= 0));
    const validChronicToToday = loadMetricsToToday.filter((m) => m.chronic_load_4w != null && m.chronic_load_4w > 0);
    currentChronicLoad = validChronicToToday.length ? validChronicToToday.at(-1).chronic_load_4w : null;
  }
  const realActivityDates = datesWithLoad(df);
  const futureDaily = pastEnd ? [] : remainingPlanDaily(forecast, today);
  const plannedWeeklyMap = groupSum(futureDaily, (d) => weekStartMonday(d.date), (d) => d.foster_load);
  // Charge planifiée totale de la semaine (réalisée ou non), pour comparer en direct le
  // "reste à faire" à ce qui était prévu au départ.
  const plannedTotalWeeklyMap = groupSum(forecast.totalPlannedDaily, (d) => weekStartMonday(d.date), (d) => d.foster_load);
  const loadBarWeeks = [...new Set([...realWeeklyMap.keys(), ...plannedWeeklyMap.keys()])].sort(compareIso);

  // ACWR journalier : historique complet (pas borné à pEnd) pour que "aujourd'hui" soit toujours
  // calculé, même si la dernière activité loggée est ancienne.
  const dailyAcwrChart = buildDailyAcwr(df, futureDaily, today, pStart);
  // Forme (fitness − fatigue) en fourchette, méthodes RPE et charge Intervals.icu : aujourd'hui, J+7,
  // pic sur 28 jours et le matin de la course visée.
  const goalRace = pastEnd ? null : pickRaceGoal(forecast.raceEvents, today);
  const formSummary = pastEnd ? null : buildFormSummary(df, futureRaw, today, goalRace && goalRace.date);
  const raceGoal = goalRace ? { ...goalRace, form: formSummary } : null;

  // KPI du jour : ACWR et forme du jour, heures d'entraînement (tous sports) et km / D+ à pied sur
  // les 7 derniers jours (aujourd'hui compris), comparés aux 7 jours d'avant.
  const sumWindow = (rows, from, to, fn) =>
    rows.filter((a) => a.date && compareIso(a.date, from) >= 0 && compareIso(a.date, to) <= 0).reduce((acc, a) => acc + fn(a), 0);
  const w7Start = addDaysIso(today, -6);
  const p7End = addDaysIso(today, -7);
  const p7Start = addDaysIso(today, -13);
  const window7 = (from, to) => ({
    hours: sumWindow(df, from, to, (a) => NUM(a.moving_time, 0)) / 3600,
    runKm: sumWindow(runRows, from, to, (a) => NUM(a.distance, 0)) / 1000,
    runDplus: sumWindow(runRows, from, to, (a) => NUM(a.total_elevation_gain, 0)),
  });
  const todayKpis = {
    date: today,
    acwr: dailyAcwrChart.today ? dailyAcwrChart.today.acwr : null,
    // Avec les séances du jour encore prévues.
    projectedAcwr: dailyAcwrChart.today ? dailyAcwrChart.today.projectedAcwr : null,
    acute: dailyAcwrChart.today ? dailyAcwrChart.today.acute : null,
    chronic: dailyAcwrChart.today ? dailyAcwrChart.today.chronic : null,
    form: formSummary ? formSummary.today : null,
    last7: window7(w7Start, today),
    prev7: window7(p7Start, p7End),
  };

  const acwrChart = {
    weeks: metricsDisplay.map((m) => m.week),
    acwr: metricsDisplay.map((m) => m.acwr),
    chronicLoad4w: metricsDisplay.map((m) => m.chronic_load_4w),
    currentChronicLoad,
    weeklyLoad: {
      weeks: loadBarWeeks,
      real: loadBarWeeks.map((w) => realWeeklyMap.get(w) || 0),
      planned: loadBarWeeks.map((w) => plannedWeeklyMap.get(w) || 0),
      plannedTotal: loadBarWeeks.map((w) => plannedTotalWeeklyMap.get(w) || 0),
      currentWeek: pastEnd ? null : weekStartMonday(today),
    },
    forecast: {
      weeks: forecastOnly.map((w) => w.week),
      acwr: forecastOnly.map((w) => w.acwr),
      chronicLoad4w: forecastOnly.map((w) => w.chronic_load_4w),
    },
    raceMarkers,
  };

  // ------------------------------------------------------------
  // TRIMP (+ planifié) / zones FC / zones puissance / Efficiency Factor / HRV+RHR
  // ------------------------------------------------------------
  const canonicalWeeks = metricsDisplay.map((m) => m.week);
  const upcomingRaw = pastEnd ? [] : futureRaw;
  const plannedTrimpByWeek = buildPlannedTrimpByWeek(upcomingRaw, dfUntilPeriodEnd, realActivityDates, today);
  const trimpChart = buildTrimpChart(dfUntilPeriodEnd, loadBarWeeks, plannedTrimpByWeek);
  const efficiencyChart = buildEfficiencyChart(f, canonicalWeeks);

  let athleteProfile = null;
  let wellnessChart = { dates: [], hrv: [], hrvRoll7: [], rhr: [], rhrRoll7: [], trend: null };
  try {
    [athleteProfile, wellnessChart] = await Promise.all([
      fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
      buildWellnessChart(apiKey, athleteId, historyStart, historyEnd, pStart, pEnd),
    ]);
  } catch (e) {
    if (e.quota) throw e;
    // Défensif : ces métriques ne doivent jamais faire échouer tout le dashboard (ex: compte sans
    // accès au profil / au bien-être, ou API momentanément indisponible).
  }
  todayKpis.wellness = wellnessChart.latest || null;
  const plannedCtx = { futureRaw: upcomingRaw, today, realActivityDates, pairedEvents: futureRaw };
  const hrZoneChart = buildHrZoneChart(f, canonicalWeeks, plannedCtx, athleteProfile);
  const powerZoneChart = buildPowerZoneChart(f, canonicalWeeks, athleteProfile, plannedCtx);
  let paceZoneChart = null;
  if (withPaceZones) {
    try {
      paceZoneChart = await buildPaceZoneChart(f, canonicalWeeks, athleteProfile, apiKey, plannedCtx);
    } catch (e) {
      if (e.quota) throw e;
      paceZoneChart = null; // défensif : ne doit jamais faire échouer tout le dashboard
    }
  }

  return {
    empty: false,
    meta: { minDate, maxDate, allTypes, selectedTypes, periodStart: pStart, periodEnd: pEnd, pastEnd },
    kpis,
    todayKpis,
    dailyAcwrChart,
    capChart,
    bikeChart,
    acwrChart,
    trimpChart,
    hrZoneChart,
    powerZoneChart,
    paceZoneChart,
    paceZonePending: !withPaceZones,
    efficiencyChart,
    wellnessChart,
    currentWeekSessions,
    raceGoal,
    formSummary,
    forecastError,
  };
}

// ------------------------------------------------------------
// Objectif course : prochaine course planifiée, compte à rebours et forme estimée le jour J
// ------------------------------------------------------------
// ------------------------------------------------------------
// Comparateur de périodes : totaux par sport (km, D+, kJ, temps) et minutes par palier (zones FC,
// zones de travail : allure CAP / puissance vélo), pour 2 périodes libres.
// ------------------------------------------------------------
function activityKj(a) {
  const kjCol = a.kilojoules ?? a.total_work ?? a.work_kj;
  if (kjCol != null) return NUM(kjCol, 0);
  if (a.icu_average_watts != null || a.average_watts != null) {
    return (NUM(a.icu_average_watts ?? a.average_watts, 0) * NUM(a.moving_time, 0)) / 1000;
  }
  return 0;
}

/** Somme des lignes {sport, minutes[]} par sport (labelFn ramène le sport au libellé du comparateur). */
function sumZoneRowsBySport(rows, labelFn = (s) => s, out = {}) {
  for (const r of rows || []) {
    const sport = labelFn(r.sport);
    const acc = out[sport] || (out[sport] = [0, 0, 0, 0]);
    r.minutes.forEach((m, i) => (acc[i] += m));
  }
  return out;
}

async function buildComparePeriod(apiKey, athleteId, profile, start, end, budget) {
  const f = prepareActivities(await fetchIntervalsEvents(apiKey, start, end, athleteId)).filter(
    (a) => a.date && compareIso(a.date, start) >= 0 && compareIso(a.date, end) <= 0
  );
  const bySport = {};
  for (const a of f) {
    const sport = sportLabelFor(a.type);
    const acc = bySport[sport] || (bySport[sport] = { km: 0, dplus: 0, kj: 0, hours: 0, sessions: 0 });
    acc.km += NUM(a.distance, 0) / 1000;
    acc.dplus += NUM(a.total_elevation_gain, 0);
    acc.kj += activityKj(a);
    acc.hours += NUM(a.moving_time, 0) / 3600;
    acc.sessions += 1;
  }

  const hrZones = sumZoneRowsBySport(buildHrZoneChart(f, [], null, profile).rows);

  // Zones de travail : puissance pour le vélo, allure (flux de vitesse) pour la CAP — mêmes paliers
  // EF / zone grise / sub-seuil / VO2 que le graphique "Travail par zone".
  let pendingCount = 0;
  const workZones = sumZoneRowsBySport(buildPowerZoneChart(f, [], profile, null).bike.rows);
  try {
    const calendar = await fetchCalendarEvents(apiKey, start, end, athleteId).catch(orElse([]));
    const pace = await buildPaceZoneChart(f, [], profile, apiKey, null, linkSameDay(calendar, f), budget);
    pendingCount = pace.pendingCount;
    sumZoneRowsBySport(pace.pace.rows, () => 'Run / Trail', workZones);
  } catch (e) {
    if (e.quota) throw e;
    // défensif : les zones d'allure ne doivent pas faire échouer la comparaison
  }

  // Temps sans zone (séance sans FC, sport sans zone d'allure / de puissance, capteur absent…) :
  // reste du temps de déplacement, sport par sport, dans un 5e palier "Autre". Les écarts d'arrondi
  // (minutes arrondies par semaine) sous 1 % du temps du sport sont ignorés.
  for (const zones of [hrZones, workZones]) {
    for (const [sport, v] of Object.entries(bySport)) {
      const arr = zones[sport] || (zones[sport] = [0, 0, 0, 0]);
      const total = v.hours * 60;
      const rest = total - arr.reduce((t, m) => t + m, 0);
      arr.push(rest > Math.max(1, total * 0.01) ? Math.round(rest) : 0);
    }
  }

  return { start, end, sessions: f.length, bySport, hrZones, workZones, pendingCount };
}

const COMPARE_NO_ZONE_ID = 'Autre (sans zone)';

async function buildCompareData({ apiKey, athleteId = '0', periods }) {
  const profile = await fetchAthleteProfile(apiKey, athleteId).catch(orElse(null));
  const out = [];
  const budget = { runs: MAX_RUNS_PER_LOAD }; // commun aux périodes
  // Séquentiel : le calcul des zones d'allure lit des flux Intervals.icu (débit limité).
  for (const p of periods) out.push(await buildComparePeriod(apiKey, athleteId, profile, p.start, p.end, budget));
  return { periods: out, hrZoneIds: [...HR_ZONE_GROUP_IDS, COMPARE_NO_ZONE_ID], workZoneIds: [...POWER_ZONE_GROUP_IDS, COMPARE_NO_ZONE_ID] };
}

/** Données du widget iOS "Semaine" : uniquement la semaine en cours (calendrier + activités de lundi
 * à dimanche, profil pour les zones), au lieu de tout le dashboard. Chaque séance planifiée porte son
 * déroulé par zone (`steps` : [{ zone, min }]), comme le profil affiché dans le calendrier. */
async function buildWeekWidgetData({ apiKey, athleteId = '0' }) {
  const weekStart = weekStartMonday(todayIso());
  const weekEnd = addDaysIso(weekStart, 6);
  const [events, activities, profile] = await Promise.all([
    fetchCalendarEvents(apiKey, weekStart, weekEnd, athleteId),
    fetchIntervalsEvents(apiKey, weekStart, weekEnd, athleteId),
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const planned = (events || []).filter((e) => e.id != null && ['WORKOUT', 'PLAN'].includes(String(e.category || '').toUpperCase()));
  const zonesById = classifyPlannedSessions(
    profile,
    planned.map((e) => ({ key: String(e.id), type: e.type, description: e.description, workoutDoc: e.workout_doc }))
  );
  const df = prepareActivities(activities);
  return { currentWeekSessions: buildCurrentWeekSessions(linkSameDay(events, df), df, zonesById) };
}

module.exports = {
  buildDashboardData,
  buildDailyAcwr,
  buildRaceAcwr,
  buildCompareData,
  buildWeekWidgetData,
  classifyPlannedSessions,
  buildRealizedZoneHistory,
  pickRaceGoal,
  distanceFromName,
  realizedActivityZones,
  stepTargetRange,
  // Interprétation des étapes d'une séance (générateur de parcours, routeProfile.js)
  sportSettingsFor,
  powerBoundsFor,
  paceBoundsFor,
  plannedSteps,
  classifyBikeStep,
  classifyRunStep,
  runStepEstimate,
  targetMid,
};
