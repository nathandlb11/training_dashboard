'use strict';

/**
 * Données de l'appli pour l'API utilisée par Claude (routes/coachApi.js, skills/training-coach) :
 * état actuel, périodes, séances, récupération, records, bibliothèque, puis contrôle et ajout de
 * séances au calendrier.
 */
const crypto = require('crypto');
const { buildDashboardData, classifyPlannedSessions } = require('./dashboardData');
const { getPlannedCalendar, getWorkoutLibrary, getActivityIntervals, getActivityNotes } = require('./planningData');
const { getAthleteSettings, getFieldData, PERIODS } = require('./athleteData');
const { orElse, fetchCalendarEvents, fetchWellness, fetchAthleteProfile, createOrUpdateCalendarEvents, updateCalendarEvent, deleteCalendarEvent } = require('./intervalsApi');
const { parseDescriptionDurationMinutes } = require('./format');
const { addDaysIso, compareIso, dateOnly, todayIso, weekStartMonday } = require('./dateUtils');

const ZONES = ['EF', 'zone grise', 'sub-seuil', 'VO2'];
const SNAPSHOT_HISTORY_DAYS = 90;
const SNAPSHOT_WEEKS = 5;
const SESSION_TYPES = ['Run', 'TrailRun', 'Ride', 'WeightTraining'];
const MAX_LIST_DAYS = 60;
const MAX_DETAILED_LIST_DAYS = 14; // au-delà, sans les étapes des séances
const MAX_INTERVALS = 50;
const MAX_DELETIONS = 20;
const NOTE_CHARS = 200;
const ATHLETE_NOTE_CHARS = 600; // dans la liste ; texte entier dans le détail d'une séance
const NOTE_READS = 4; // lectures de notes simultanées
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
      event_id: e.id,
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

/** VFC et FC de repos du jour avec leur zone (norme personnelle des 60 jours précédents). */
function wellnessToday(l) {
  if (!l) return {};
  const one = (m, unit) => (m ? compact({
    date: m.date,
    valeur: round(m.value),
    unite: unit,
    norme_60j: m.baseline ? `${round(m.baseline.mean)} ± ${round(m.baseline.sd, 1)}` : null,
    zone: m.zone ? `${m.zone.label} (${m.zone.hint})` : null,
  }) : null);
  return compact({
    vfc_du_jour: one(l.hrv, 'ms'),
    fc_repos_du_jour: one(l.rhr, 'bpm'),
    zones_bien_etre: 'VFC : écart à la norme 60 j en écarts-types (< −1,5 très basse, −1,5 à −0,5 basse, −0,5 à +1,5 normale, > +1,5 haute). FC repos : écart en bpm (≤ +2,5 normale, jusqu\'à +5 élevée, au-delà très élevée).',
  });
}

/** Forme du jour (fourchette RPE / allures) avec sa zone Intervals.icu. */
function formToday(fs) {
  const f = fs && fs.today;
  if (!f) return null;
  return compact({
    fourchette_pct: `${f.min} à ${f.max}`,
    rpe_pct: f.rpe,
    allures_pct: f.allures,
    zone: f.zone ? `${f.zone.label} (${f.zone.hint})` : null,
    zones: '> +20 % trop frais, +5 à +20 % frais, −10 à +5 % zone grise, −30 à −10 % optimal, < −30 % surcharge (Intervals.icu).',
  });
}

/** État actuel, sans nom ni identité. */
async function buildSnapshot(apiKey, athleteId) {
  const today = todayIso();
  const [data, settings, markers] = await Promise.all([
    buildDashboardData({ apiKey, athleteId, historyStart: addDaysIso(today, -SNAPSHOT_HISTORY_DAYS), historyEnd: today }),
    getAthleteSettings(apiKey, athleteId).then(settingsSummary).catch(orElse(null)),
    calendarMarkers(apiKey, athleteId, addDaysIso(today, -30), addDaysIso(today, 365)).catch(orElse(null)),
  ]);
  // Courses sur un an, mais seulement les cycles des prochains mois.
  if (markers) markers.cycles_et_notes = markers.cycles_et_notes.filter((c) => compareIso(c.debut, addDaysIso(today, 90)) <= 0);
  const base = compact({ aujourdhui: today, reglages: settings, ...(markers || {}) });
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
      ...wellnessToday(w.latest),
      tendance: w.trend && w.trend.message,
    }) : null,
    forme_du_jour: formToday(data.formSummary),
    semaines: weeklyRows(data).filter((r) => r.semaine >= from),
  };
}

// ── Séances ──────────────────────────────────────────────────────────────────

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
    note_athlete: s.athleteNote,
    commentaire: s.realNote ? String(s.realNote).slice(0, 250) : null,
    prevu_min_par_zone: s.zones ? s.zones.minutes.map((m) => round(m)) : null,
    description: !done && s.description ? String(s.description).slice(0, 400) : null,
  });
}

const joinNotes = (notes) => notes.map((n) => n.text).join('\n') || null;

/** Ajoute `athleteNote` aux séances réalisées sur lesquelles l'athlète a laissé une note. */
async function withAthleteNotes(apiKey, sessions) {
  const queue = sessions.filter((s) => s.activityId != null && s.noteAuthorId != null);
  const texts = new Map();
  await Promise.all(Array.from({ length: NOTE_READS }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const text = await getActivityNotes(apiKey, s.activityId, s.noteAuthorId).then(joinNotes, () => '(note présente mais illisible)');
      texts.set(s, text && text.length > ATHLETE_NOTE_CHARS ? `${text.slice(0, ATHLETE_NOTE_CHARS)}…` : text);
    }
  }));
  return sessions.map((s) => ({ ...s, athleteNote: texts.get(s) || null }));
}

/** Contrôle et complète les séances proposées, puis calcule le bilan des semaines concernées. */
async function proposeSessions(apiKey, athleteId, { seances }) {
  if (!Array.isArray(seances) || !seances.length) throw new Error('Aucune séance à proposer.');
  if (seances.length > 40) throw new Error('40 séances au maximum par proposition.');
  const today = todayIso();
  for (const s of seances) {
    if (!s || typeof s !== 'object') throw new Error('Séance illisible.');
    isoDate(s.date, `Date de « ${s.nom} »`);
    if (compareIso(s.date, today) < 0) throw new Error(`« ${s.nom} » est dans le passé (${s.date}).`);
    if (typeof s.nom !== 'string' || !s.nom.trim()) throw new Error('Nom de séance manquant.');
    if (!SESSION_TYPES.includes(s.type)) throw new Error(`Type de « ${s.nom} » invalide : ${SESSION_TYPES.join(', ')}.`);
    if (![s.rpe, s.duree_min].every(Number.isInteger)) throw new Error(`RPE et durée de « ${s.nom} » : nombres entiers attendus.`);
    if (typeof s.description !== 'string' || s.description.length > 5000) throw new Error(`Description de « ${s.nom} » manquante ou trop longue.`);
    if (s.remplace_id != null && !/^\d{1,15}$/.test(String(s.remplace_id))) throw new Error(`remplace_id de « ${s.nom} » invalide.`);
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
    fetchAthleteProfile(apiKey, athleteId).catch(orElse(null)),
  ]);
  const replaceable = new Map(calendar.filter((e) => ['today', 'upcoming'].includes(e.status)).map((e) => [String(e.id), e]));
  if (seances.filter((s) => s.remplace_id != null).length > replacedIds.size) throw new Error('Une même séance ne peut être remplacée qu’une fois.');
  for (const id of replacedIds) {
    if (!replaceable.has(id)) throw new Error(`Aucune séance à venir ne porte l'identifiant ${id} : vérifie avec la commande seances.`);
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

/** Heure de départ : minuit, ou l'heure qui vient pour une séance du jour (même règle que le calendrier). */
function startTime(date) {
  const now = new Date(Date.now() + 60000).toLocaleString('sv-SE', { timeZone: 'Europe/Paris' });
  return date === now.slice(0, 10) ? `${date}T${now.slice(11, 16)}:00` : `${date}T00:00:00`;
}

/** Ajoute au calendrier des séances déjà contrôlées par proposeSessions. */
async function addSessions(apiKey, athleteId, input) {
  const { seances, bilan } = await proposeSessions(apiKey, athleteId, input);
  const toEvent = (s) => ({
    start_date_local: startTime(s.date),
    type: s.type,
    name: s.nom,
    description: s.description,
    moving_time: s.duree_min * 60,
    icu_rpe: s.rpe,
  });
  // Identifiant stable : la même demande envoyée deux fois met à jour la séance au lieu de la doubler.
  const externalId = (s) => `claude-${crypto.createHash('sha256').update(`${athleteId}|${s.date}|${s.type}|${s.nom}`).digest('hex').slice(0, 20)}`;
  const label = (s) => `${s.date} ${s.nom}`;
  const created = seances.filter((s) => !s.remplace);
  const ajoutees = [];
  const remplacees = [];
  try {
    if (created.length) {
      await createOrUpdateCalendarEvents(apiKey, created.map((s) => ({ ...toEvent(s), category: 'WORKOUT', external_id: externalId(s) })), athleteId);
      ajoutees.push(...created.map(label));
    }
    for (const s of seances.filter((x) => x.remplace)) {
      await updateCalendarEvent(apiKey, athleteId, s.remplace.event_id, toEvent(s));
      remplacees.push(`${label(s)} (à la place de ${s.remplace.date} ${s.remplace.nom})`);
    }
  } catch (e) {
    const done = [...ajoutees, ...remplacees];
    throw new Error(`Envoi interrompu : ${e.message}. Déjà enregistré : ${done.length ? done.join(' ; ') : 'rien'}.`);
  }
  return { ajoutees: ajoutees.join(' ; ') || null, remplacees: remplacees.join(' ; ') || null, bilan };
}

/**
 * Supprime des séances planifiées, du jour ou à venir (ni réalisées, ni courses, ni notes de cycle).
 * Sans `confirme`, renvoie seulement la liste de ce qui serait supprimé.
 */
async function deleteSessions(apiKey, athleteId, { ids, confirme }) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('Aucune séance à supprimer.');
  const wanted = [...new Set(ids.map(String))];
  if (wanted.length > MAX_DELETIONS) throw new Error(`${MAX_DELETIONS} suppressions au maximum à la fois.`);
  const today = todayIso();
  const calendar = await getPlannedCalendar(apiKey, athleteId, today, addDaysIso(today, 400));
  const deletable = new Map(calendar.filter((e) => ['today', 'upcoming'].includes(e.status)).map((e) => [String(e.id), e]));
  const unknown = wanted.filter((id) => !deletable.has(id));
  if (unknown.length) throw new Error(`Aucune séance à venir ne porte l'identifiant ${unknown.join(', ')} : rien n'a été supprimé. Vérifie avec la commande seances.`);
  const targets = wanted.map((id) => deletable.get(id)).sort((a, b) => compareIso(a.date, b.date));
  const label = (e) => `${e.date} ${e.name}`;
  if (confirme !== true) {
    return {
      a_supprimer: targets.map((e) => compact({ event_id: e.id, date: e.date, nom: e.name, type: e.type, duree_min: round(e.movingTime / 60), charge: e.plannedLoad })),
      statut: "Rien n'est supprimé : accord de l'utilisateur nécessaire.",
    };
  }
  const deleted = [];
  for (const e of targets) {
    try {
      await deleteCalendarEvent(apiKey, athleteId, e.id);
    } catch (err) {
      throw new Error(`Suppression interrompue à « ${label(e)} » : ${err.message}. Déjà supprimé : ${deleted.join(' ; ') || 'rien'}.`);
    }
    deleted.push(label(e));
  }
  return { supprimees: deleted.join(' ; ') };
}

/**
 * Renomme des séances à venir (ex. séances tests en « AS42 — … », reconnues par la prédiction de chrono).
 * Sans `confirme: true`, simple aperçu.
 */
async function renameSessions(apiKey, athleteId, { renommages, confirme }) {
  if (!Array.isArray(renommages) || !renommages.length) throw new Error('Aucun renommage demandé.');
  if (renommages.length > MAX_DELETIONS) throw new Error(`${MAX_DELETIONS} renommages au maximum à la fois.`);
  const today = todayIso();
  const calendar = await getPlannedCalendar(apiKey, athleteId, today, addDaysIso(today, 400));
  const upcoming = new Map(calendar.filter((e) => ['today', 'upcoming'].includes(e.status)).map((e) => [String(e.id), e]));
  const targets = renommages.map((r) => {
    const e = upcoming.get(String(r.id));
    const nom = String(r.nom || '').trim();
    if (!e) throw new Error(`Aucune séance à venir ne porte l'identifiant ${r.id} : rien n'a été renommé.`);
    if (!nom || nom.length > 120) throw new Error(`Nouveau nom invalide pour la séance ${r.id}.`);
    return { e, nom };
  });
  if (confirme !== true) {
    return {
      a_renommer: targets.map(({ e, nom }) => ({ event_id: e.id, date: e.date, nom_actuel: e.name, nouveau_nom: nom })),
      statut: "Rien n'est renommé : accord de l'utilisateur nécessaire.",
    };
  }
  const done = [];
  for (const { e, nom } of targets) {
    try {
      await updateCalendarEvent(apiKey, athleteId, e.id, { name: nom });
    } catch (err) {
      throw new Error(`Renommage interrompu à « ${e.date} ${e.name} » : ${err.message}. Déjà renommé : ${done.join(' ; ') || 'rien'}.`);
    }
    done.push(`${e.date} « ${e.name} » → « ${nom} »`);
  }
  return { renommees: done.join(' ; ') };
}

const HANDLERS = {
  async periode(apiKey, athleteId, input) {
    period(input, MAX_ANALYSIS_DAYS);
    const today = todayIso();
    const start = weekStartMonday(input.debut);
    const end = compareIso(input.fin, today) > 0 ? today : input.fin;
    if (compareIso(end, start) < 0) throw new Error('Cette période est à venir : utilise la commande seances.');
    const data = await buildDashboardData({ apiKey, athleteId, historyStart: addDaysIso(start, -ACWR_WARMUP_DAYS), historyEnd: end, periodStart: start });
    if (data.empty) return { remarque: data.message };
    const { totalLoad, totalTime, totalDplus, sessions } = data.kpis;
    return {
      total: { charge: round(totalLoad), heures: round(totalTime / 3600, 1), dplus: round(totalDplus), seances: sessions },
      semaines: weeklyRows(data).filter((r) => r.semaine >= start && r.semaine <= end),
    };
  },
  async seances(apiKey, athleteId, input) {
    period(input, MAX_LIST_DAYS);
    const [calendar, markers] = await Promise.all([
      getPlannedCalendar(apiKey, athleteId, input.debut, input.fin),
      calendarMarkers(apiKey, athleteId, input.debut, input.fin),
    ]);
    const detailed = compareIso(addDaysIso(input.debut, MAX_DETAILED_LIST_DAYS), input.fin) >= 0;
    const sessions = await withAthleteNotes(apiKey, calendar);
    return { seances: sessions.map((s) => ({ ...sessionRow(s), ...(detailed ? {} : { description: undefined }) })).map(compact), ...markers };
  },
  async seance(apiKey, athleteId, { activity_id: id }) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(id))) throw new Error('Identifiant de séance invalide.');
    const [{ intervals, zones }, note] = await Promise.all([
      getActivityIntervals(apiKey, id, { athleteId }),
      getActivityNotes(apiKey, id).then(joinNotes, () => '(note illisible)'),
    ]);
    return {
      note_athlete: note && note.replace(/\s*\n\s*/g, '⏎'),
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
  async bienEtre(apiKey, athleteId, input) {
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
};

module.exports = { PERIODS, buildSnapshot, proposeSessions, addSessions, deleteSessions, renameSessions, toText, ...HANDLERS };
