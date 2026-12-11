'use strict';

const axios = require('axios');

const INTERVALS_API_BASE = 'https://intervals.icu/api/v1';

/** Petit cache mémoire (ttl en ms) — équivalent de @st.cache_data(ttl=300). */
class TtlCache {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  key(parts) {
    return JSON.stringify(parts);
  }

  get(parts) {
    const k = this.key(parts);
    const hit = this.map.get(k);
    if (!hit) return undefined;
    if (Date.now() - hit.at > this.ttlMs) {
      this.map.delete(k);
      return undefined;
    }
    return hit.value;
  }

  set(parts, value) {
    this.map.set(this.key(parts), { value, at: Date.now() });
  }

  /** Vide tout le cache — appelé après une écriture pour éviter de resservir des données obsolètes. */
  clear() {
    this.map.clear();
  }
}

const cache = new TtlCache(5 * 60 * 1000); // 5 minutes, comme le dashboard Streamlit

const MAX_RATE_LIMIT_RETRIES = 4;

// Lectures identiques en cours (même chemin, mêmes paramètres, même clé) : une seule requête réseau,
// partagée. Évite de doubler les appels quand plusieurs calculs (ou plusieurs pages ouvertes en même
// temps) demandent la même donnée avant que la première réponse ne soit en cache.
const inFlightGets = new Map();

/** Appel authentifié à l'API Intervals.icu avec une clé API personnelle. */
function intervalsApiRequest(method, path, apiKey, opts = {}) {
  if (String(method).toUpperCase() !== 'GET') return rawIntervalsApiRequest(method, path, apiKey, opts);
  const key = JSON.stringify([apiKey, path, opts.params || null]);
  const pending = inFlightGets.get(key);
  if (pending) return pending;
  const p = rawIntervalsApiRequest(method, path, apiKey, opts).finally(() => inFlightGets.delete(key));
  inFlightGets.set(key, p);
  return p;
}

async function rawIntervalsApiRequest(method, path, apiKey, { params, data, timeout = 30000 } = {}) {
  if (!apiKey) {
    throw new Error('Clé API Intervals.icu manquante.');
  }

  const url = `${INTERVALS_API_BASE}${path}`;

  try {
    let response;
    // Limite de débit Intervals.icu (HTTP 429) : on réessaie les lectures (GET, sans effet de bord)
    // après une courte attente (Retry-After si fourni), au lieu d'échouer immédiatement.
    for (let attempt = 0; ; attempt++) {
      response = await axios.request({
        method,
        url,
        params,
        data,
        timeout,
        auth: { username: 'API_KEY', password: apiKey },
        validateStatus: () => true,
      });
      if (response.status !== 429 || String(method).toUpperCase() !== 'GET' || attempt >= MAX_RATE_LIMIT_RETRIES) break;
      const retryAfterS = Number(response.headers && response.headers['retry-after']);
      const waitMs = Number.isFinite(retryAfterS) && retryAfterS > 0 ? Math.min(retryAfterS * 1000, 10000) : 700 * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    if (response.status >= 400) {
      const detail =
        typeof response.data === 'string'
          ? response.data.slice(0, 1000)
          : JSON.stringify(response.data).slice(0, 1000);
      throw new Error(`HTTP ${response.status} — ${detail}`);
    }

    return response.data ?? null;
  } catch (err) {
    if (err.response) {
      throw new Error(`HTTP ${err.response.status} — ${JSON.stringify(err.response.data).slice(0, 1000)}`);
    }
    throw err;
  }
}

/** Récupère la liste des athlètes accessibles (soi-même + athlètes coachés). */
async function fetchAthleteSummary(apiKey) {
  const cacheKey = ['athlete-summary', apiKey];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', '/athlete/0/athlete-summary.json', apiKey);
  cache.set(cacheKey, result);
  return result;
}

/** Récupère les activités réalisées sur une période. */
async function fetchIntervalsEvents(apiKey, oldest, newest, athleteId = '0') {
  const cacheKey = ['activities', apiKey, oldest, newest, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/activities`, apiKey, {
    params: { oldest, newest },
  });
  cache.set(cacheKey, result);
  return result;
}

/** Récupère les événements du calendrier (planifié + réalisé) sur une période. */
async function fetchCalendarEvents(apiKey, oldest, newest, athleteId = '0') {
  const cacheKey = ['events', apiKey, oldest, newest, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/events`, apiKey, {
    params: { oldest, newest },
  });
  cache.set(cacheKey, result);
  return result;
}

/** Upsert d'un lot de séances planifiées dans Intervals.icu. */
async function createOrUpdateCalendarEvents(apiKey, events, athleteId = '0') {
  if (!events || !events.length) return [];
  const result = await intervalsApiRequest('POST', `/athlete/${athleteId}/events/bulk`, apiKey, {
    params: { upsert: 'true' },
    data: events,
  });
  cache.clear();
  return result;
}

/** Met à jour un événement du calendrier existant (par id Intervals.icu) — utilisé pour la modification d'une séance déjà envoyée. */
async function updateCalendarEvent(apiKey, athleteId, eventId, patch) {
  const result = await intervalsApiRequest('PUT', `/athlete/${athleteId}/events/${eventId}`, apiKey, {
    data: patch,
  });
  cache.clear();
  return result;
}

/** Supprime un événement du calendrier existant (par id Intervals.icu). */
async function deleteCalendarEvent(apiKey, athleteId, eventId) {
  const result = await intervalsApiRequest('DELETE', `/athlete/${athleteId}/events/${eventId}`, apiKey);
  cache.clear();
  return result;
}

/** Met à jour les réglages d'un sport de l'athlète (seuils, FC, zones). `settingsId` = id du réglage
 * (ou un type d'activité, ex. 'Run'). Vide le cache : profil et calculs de zones en dépendent. */
async function updateSportSettings(apiKey, athleteId, settingsId, patch) {
  const result = await intervalsApiRequest('PUT', `/athlete/${athleteId}/sport-settings/${encodeURIComponent(settingsId)}`, apiKey, {
    data: patch,
  });
  cache.clear();
  return result;
}

/**
 * Courbe de records d'un athlète sur une période (`curves` : '42d', '90d', '180d', '1y'…).
 * kind : 'pace' (temps par distance ; `gap` = allure ajustée à la pente), 'hr' (FC moyenne max par
 * durée) ou 'power' (puissance max par durée). Renvoie la réponse brute { list: [courbe], activities }.
 */
async function fetchAthleteCurve(apiKey, athleteId, kind, { type, curves = '90d', gap = false } = {}) {
  const cacheKey = ['curve', apiKey, athleteId, kind, type, curves, gap];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const params = { type, curves };
  if (kind === 'pace' && gap) params.gap = true;
  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/${kind}-curves.json`, apiKey, { params });
  cache.set(cacheKey, result);
  return result;
}

/** Récupère la bibliothèque de séances enregistrée dans Intervals.icu. */
async function fetchWorkoutLibrary(apiKey, athleteId = '0') {
  const cacheKey = ['workouts', apiKey, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/workouts`, apiKey);
  const workouts = Array.isArray(result) ? result : [];
  cache.set(cacheKey, workouts);
  return workouts;
}

/** Récupère l'arborescence des dossiers de la bibliothèque de séances Intervals.icu. */
async function fetchWorkoutFolders(apiKey, athleteId = '0') {
  const cacheKey = ['workout-folders', apiKey, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/folders`, apiKey);
  const folders = Array.isArray(result) ? result : [];
  cache.set(cacheKey, folders);
  return folders;
}

/** Récupère le détail par intervalle (splits/laps calculés par Intervals.icu) d'une activité réelle. */
async function fetchActivityIntervals(apiKey, activityId) {
  const cacheKey = ['activity-intervals', apiKey, activityId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/activity/${activityId}/intervals`, apiKey);
  cache.set(cacheKey, result);
  return result;
}

/** Activité complète (zones, seuils figés, types de flux disponibles…). */
async function fetchActivity(apiKey, activityId) {
  const cacheKey = ['activity', apiKey, activityId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/activity/${activityId}`, apiKey);
  cache.set(cacheKey, result);
  return result;
}

/** Flux seconde par seconde d'une activité (ex: time, velocity_smooth, ga_velocity), indexés par type.
 * Non mis en cache ici (volumineux) : l'appelant met en cache ce qu'il en dérive. */
async function fetchActivityStreams(apiKey, activityId, types) {
  const result = await intervalsApiRequest('GET', `/activity/${activityId}/streams.json`, apiKey, {
    params: { types: types.join(',') },
  });
  const byType = {};
  for (const st of Array.isArray(result) ? result : []) {
    if (st && st.type && Array.isArray(st.data)) byType[st.type] = st.data;
  }
  return byType;
}

/** Récupère le profil de l'athlète (contient notamment `icu_weight`, en kg). */
async function fetchAthleteProfile(apiKey, athleteId = '0') {
  const cacheKey = ['athlete-profile', apiKey, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}`, apiKey);
  cache.set(cacheKey, result);
  return result;
}

/** Récupère les données de bien-être quotidiennes (HRV, FC repos, sommeil, poids...) sur une période. */
async function fetchWellness(apiKey, oldest, newest, athleteId = '0') {
  const cacheKey = ['wellness', apiKey, oldest, newest, athleteId];
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/wellness.json`, apiKey, {
    params: { oldest, newest },
  });
  const wellness = Array.isArray(result) ? result : [];
  cache.set(cacheKey, wellness);
  return wellness;
}

module.exports = {
  intervalsApiRequest,
  fetchAthleteSummary,
  fetchIntervalsEvents,
  fetchCalendarEvents,
  createOrUpdateCalendarEvents,
  updateCalendarEvent,
  deleteCalendarEvent,
  fetchWorkoutFolders,
  fetchWorkoutLibrary,
  fetchActivity,
  fetchAthleteCurve,
  updateSportSettings,
  fetchActivityIntervals,
  fetchActivityStreams,
  fetchAthleteProfile,
  fetchWellness,
};
