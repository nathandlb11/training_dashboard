'use strict';

/**
 * Lien entre une séance prévue et l'activité réalisée. Intervals.icu le donne en général
 * (`paired_activity_id`), mais pas toujours : la séance s'affichait alors « manquée », avec l'activité à
 * côté en « hors plan ». À défaut de lien, on rapproche ici la séance et l'activité du même jour et du
 * même sport. Rien n'est écrit sur Intervals.icu.
 */
const { dateOnly } = require('./dateUtils');
const { normalizeSportKey, FORECAST_RUN_TYPES, FORECAST_BIKE_TYPES } = require('./calculations');

const CATEGORIES = new Set(['WORKOUT', 'PLAN', 'RACE_A', 'RACE_B', 'RACE_C']);
// Une activité bien plus courte que la séance (trajet, échauffement à part) n'est pas la séance.
const MIN_DURATION_RATIO = 1 / 3;

function sportFamily(type) {
  const key = normalizeSportKey(type);
  if (FORECAST_RUN_TYPES.has(key)) return 'run';
  if (FORECAST_BIKE_TYPES.has(key)) return 'ride';
  if (key === 'openwaterswim') return 'swim';
  return key;
}

const secs = (x) => Number(x.moving_time) || 0;

/** Copie des événements, `paired_activity_id` complété pour les séances non liées par Intervals.icu. */
function linkSameDay(events, activities) {
  if (!Array.isArray(events) || !events.length || !Array.isArray(activities) || !activities.length) return events || [];
  const taken = new Set(events.filter((e) => e && e.paired_activity_id != null).map((e) => String(e.paired_activity_id)));
  const free = new Map();
  for (const a of activities) {
    if (!a || a.id == null || taken.has(String(a.id)) || !(secs(a) > 0)) continue;
    const key = `${dateOnly(a.start_date_local || a.start_date)}|${sportFamily(a.type)}`;
    if (!free.has(key)) free.set(key, []);
    free.get(key).push(a);
  }

  const pairs = [];
  for (const e of events) {
    if (!e || e.paired_activity_id != null || !e.type || !CATEGORIES.has(String(e.category || '').toUpperCase())) continue;
    for (const a of free.get(`${dateOnly(e.start_date_local || e.start_date)}|${sportFamily(e.type)}`) || []) {
      const planned = secs(e);
      if (planned > 0 && secs(a) < planned * MIN_DURATION_RATIO) continue;
      pairs.push({ e, a, gap: planned > 0 ? Math.abs(secs(a) - planned) : 0 });
    }
  }
  // Plusieurs séances le même jour : la durée la plus proche d'abord, une activité par séance.
  pairs.sort((x, y) => x.gap - y.gap);
  const linked = new Map();
  for (const { e, a } of pairs) {
    if (linked.has(e) || taken.has(String(a.id))) continue;
    linked.set(e, a.id);
    taken.add(String(a.id));
  }
  return linked.size ? events.map((e) => (linked.has(e) ? { ...e, paired_activity_id: linked.get(e) } : e)) : events;
}

module.exports = { linkSameDay };
