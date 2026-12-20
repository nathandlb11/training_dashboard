'use strict';

/**
 * Courses (objectifs ou passées) du calendrier Intervals.icu, depuis l'onglet Compétition ou l'API
 * coach : liste, ajout et modification d'événements RACE_A / RACE_B / RACE_C, sur route (Run) ou en
 * trail (TrailRun). Le D+ est noté dans la description (« Distance 32 km · D+ 1500 m »).
 */
const { createOrUpdateCalendarEvents, updateCalendarEvent, fetchCalendarEvents, intervalsApiRequest } = require('./intervalsApi');
const { dateOnly, compareIso } = require('./dateUtils');

const PRIORITIES = { A: 'RACE_A', B: 'RACE_B', C: 'RACE_C' };
const TYPES = { route: 'Run', trail: 'TrailRun', Run: 'Run', TrailRun: 'TrailRun' };

/** Contrôle et met en forme une course : { nom, date, priorite, type, distance_km, dplus }. */
function toRaceEvent(input = {}) {
  const name = String(input.nom || input.name || '').trim().slice(0, 120);
  const date = String(input.date || '');
  const category = PRIORITIES[String(input.priorite || input.priority || '').toUpperCase()];
  const type = TYPES[input.type];
  const km = Number(String(input.distance_km ?? input.distanceKm ?? '').replace(',', '.'));
  const dplus = input.dplus === '' || input.dplus == null ? null : Number(input.dplus);
  if (!name) throw new Error('Nom de la course manquant.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error('Date invalide (AAAA-MM-JJ).');
  if (!category) throw new Error('Priorité invalide : A, B ou C.');
  if (!type) throw new Error('Type invalide : route ou trail.');
  if (!(km > 0 && km <= 400)) throw new Error('Distance invalide (entre 0 et 400 km).');
  if (dplus != null && !(dplus >= 0 && dplus < 30000)) throw new Error('D+ invalide.');
  const slug = name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return {
    category,
    type,
    name,
    start_date_local: `${date}T00:00:00`,
    distance: Math.round(km * 1000),
    description: summaryLine(km, dplus),
    external_id: `cap-course-${date}-${slug}`,
  };
}

const SUMMARY_RE = /^Distance [\d.,]+ km( · D\+ \d+ m)?$/;
const summaryLine = (km, dplus) => (dplus != null ? `Distance ${km} km · D+ ${Math.round(dplus)} m` : `Distance ${km} km`);

/** D+ (m) noté dans la description d'une course, sinon null. */
function dplusOf(description) {
  const m = /D\+\s*:?\s*(\d+)\s*m/i.exec(String(description || ''));
  return m ? Number(m[1]) : null;
}

/** Courses du calendrier entre deux dates (incluses), les plus proches d'abord. */
async function listRaces(apiKey, athleteId, from, to) {
  const events = (await fetchCalendarEvents(apiKey, from, to, athleteId)) || [];
  return events
    .filter((e) => /^RACE_[ABC]$/.test(String(e.category || '').toUpperCase()))
    .map((e) => ({
      id: e.id,
      date: dateOnly(e.start_date_local || e.start_date),
      name: e.name || '',
      category: String(e.category).toUpperCase(),
      priority: String(e.category).slice(-1).toUpperCase(),
      type: e.type || '',
      trail: e.type === 'TrailRun',
      distanceM: Number(e.distance) > 0 ? Number(e.distance) : null,
      dplusM: dplusOf(e.description),
      description: e.description || '',
      done: Boolean(e.paired_activity_id),
    }))
    .filter((r) => r.date && compareIso(r.date, from) >= 0 && compareIso(r.date, to) <= 0)
    .sort((a, b) => compareIso(a.date, b.date));
}

/**
 * Modifie une course existante (même champs que l'ajout). La description garde le texte libre et met à
 * jour la ligne « Distance … · D+ … ».
 */
async function updateRace(apiKey, athleteId, eventId, input) {
  if (!/^\d+$/.test(String(eventId))) throw new Error('Course introuvable (id invalide).');
  const current = await intervalsApiRequest('GET', `/athlete/${athleteId}/events/${eventId}`, apiKey);
  if (!current || !/^RACE_[ABC]$/.test(String(current.category || '').toUpperCase())) throw new Error("Cet événement n'est pas une course (RACE A, B ou C).");
  const next = toRaceEvent(input);
  const rest = String(current.description || '').split('\n').filter((l) => !SUMMARY_RE.test(l.trim()));
  const patch = {
    category: next.category,
    type: next.type,
    name: next.name,
    start_date_local: next.start_date_local,
    distance: next.distance,
    description: [next.description, ...rest].join('\n').trim(),
  };
  await updateCalendarEvent(apiKey, athleteId, eventId, patch);
  return { id: Number(eventId), ...patch };
}

/** Ajoute (ou met à jour, même nom et même date) la course dans le calendrier. */
async function addRace(apiKey, athleteId, input) {
  const event = toRaceEvent(input);
  await createOrUpdateCalendarEvents(apiKey, [event], athleteId);
  return event;
}

module.exports = { toRaceEvent, addRace, updateRace, listRaces, dplusOf };
