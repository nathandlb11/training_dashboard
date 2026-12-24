'use strict';

const axios = require('axios');

const INTERVALS_API_BASE = 'https://intervals.icu/api/v1';

const sharedCache = require('./sharedCache');
const { parseFitLaps } = require('./fitLaps');

/** Petit cache mémoire, durée de vie par entrée (ms). Premier niveau, propre à l'instance. */
class TtlCache {
  constructor() {
    this.map = new Map();
  }

  key(parts) {
    return JSON.stringify(parts);
  }

  get(parts) {
    const k = this.key(parts);
    const hit = this.map.get(k);
    if (!hit) return undefined;
    if (Date.now() > hit.expires) {
      this.map.delete(k);
      return undefined;
    }
    return hit.value;
  }

  set(parts, value, ttlMs) {
    this.map.set(this.key(parts), { value, expires: Date.now() + ttlMs });
  }

  /** Vide tout le cache — appelé après une écriture pour éviter de resservir des données obsolètes. */
  clear() {
    this.map.clear();
  }
}

const cache = new TtlCache();

// Durées de vie (secondes) par type de donnée, dans le cache partagé (Redis). Une écriture faite
// depuis l'appli (séance envoyée / modifiée / supprimée, réglages) invalide tout immédiatement.
const MIN = 60;
const HOUR = 60 * MIN;
const TTL = {
  athleteSummary: 6 * HOUR,
  activities: 10 * MIN,
  events: 10 * MIN,
  wellness: 1 * HOUR,
  profile: 6 * HOUR,
  curve: 6 * HOUR,
  workouts: 1 * HOUR,
  folders: 1 * HOUR,
  activity: 1 * HOUR,
  activityIntervals: 1 * HOUR,
  watchLaps: 30 * 24 * HOUR, // le fichier d'origine ne change pas
  activityMessages: 10 * MIN, // une note peut être ajoutée ou corrigée après coup
};
// Avec Redis, le cache mémoire reste court : une écriture faite sur une autre instance n'invalide
// que Redis, et la mémoire locale ne doit pas resservir longtemps une donnée périmée.
const L1_MAX_MS_WITH_SHARED = 2 * MIN * 1000;

const inFlightReads = new Map();

/**
 * Lecture mise en cache à deux niveaux : mémoire de l'instance, puis Redis partagé, puis l'API.
 * `parts` identifie la donnée (la clé API y figure toujours en premier élément après le type).
 */
function cachedRead(apiKey, parts, ttlSec, loader) {
  const hit = cache.get(parts);
  if (hit !== undefined) return Promise.resolve(hit);
  const k = JSON.stringify(parts);
  const pending = inFlightReads.get(k);
  if (pending) return pending;

  const l1Ms = sharedCache.enabled() ? Math.min(ttlSec * 1000, L1_MAX_MS_WITH_SHARED) : ttlSec * 1000;
  const sharedParts = parts.filter((p) => p !== apiKey); // la clé API n'est jamais envoyée à Redis
  const p = (async () => {
    const shared = await sharedCache.getVersioned(apiKey, sharedParts);
    if (shared.hit) {
      cache.set(parts, shared.value, l1Ms);
      return shared.value;
    }
    const value = await loader();
    cache.set(parts, value, l1Ms);
    sharedCache.setVersioned(apiKey, sharedParts, shared.version, value, ttlSec).catch(() => {});
    return value;
  })().finally(() => inFlightReads.delete(k));
  inFlightReads.set(k, p);
  return p;
}

/** Après une écriture : vide le cache local et invalide le cache partagé du compte. */
async function invalidateAll(apiKey) {
  cache.clear();
  await sharedCache.bumpVersion(apiKey);
}

const MAX_RATE_LIMIT_RETRIES = 4;
const MAX_RATE_LIMIT_WAIT_S = 10; // au-delà, inutile de faire patienter : le quota est épuisé
const QUOTA_PROBE_MS = 60 * 1000; // quota épuisé : une nouvelle tentative par minute au plus

// ── Quota épuisé (2500 requêtes par 15 min, 8000 par jour) ───────────────────────────────────────
let quotaBlock = null; // { until, error } : lectures refusées d'office jusque-là

function quotaError(retryAfterS) {
  const at = new Date(Date.now() + retryAfterS * 1000);
  const time = at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
  return Object.assign(new Error(`Quota Intervals.icu atteint : les données reviennent vers ${time}.`), { quota: true });
}

/** Pour `.catch(orElse(valeur))` : valeur de repli, sauf si le quota est épuisé. Des données
 * incomplètes remplaceraient alors les dernières données connues, gardées par le navigateur. */
const orElse = (value) => (e) => {
  if (e && e.quota) throw e;
  return value;
};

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

async function rawIntervalsApiRequest(method, path, apiKey, { params, data, timeout = 30000, responseType } = {}) {
  if (!apiKey) {
    throw new Error('Clé API Intervals.icu manquante.');
  }

  const url = `${INTERVALS_API_BASE}${path}`;
  const isRead = String(method).toUpperCase() === 'GET';
  if (isRead && quotaBlock && Date.now() < quotaBlock.until) throw quotaBlock.error;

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
        ...(responseType ? { responseType } : {}),
        auth: { username: 'API_KEY', password: apiKey },
        validateStatus: () => true,
      });
      if (response.status !== 429) break;
      const retryAfterS = Number((response.headers && response.headers['retry-after']) || (response.data && response.data.retry_after_seconds)) || 0;
      if (retryAfterS > MAX_RATE_LIMIT_WAIT_S) {
        const error = quotaError(retryAfterS);
        quotaBlock = { until: Date.now() + Math.min(retryAfterS * 1000, QUOTA_PROBE_MS), error };
        throw error;
      }
      if (!isRead || attempt >= MAX_RATE_LIMIT_RETRIES) break;
      const waitMs = retryAfterS > 0 ? retryAfterS * 1000 : 700 * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    if (response.status >= 400) {
      const detail =
        typeof response.data === 'string'
          ? response.data.slice(0, 1000)
          : JSON.stringify(response.data).slice(0, 1000);
      throw Object.assign(new Error(`HTTP ${response.status} — ${detail}`), { status: response.status });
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
function fetchAthleteSummary(apiKey) {
  return cachedRead(apiKey, ['athlete-summary', apiKey], TTL.athleteSummary, async () => {
    const summary = await intervalsApiRequest('GET', '/athlete/0/athlete-summary.json', apiKey);
    sharedCache.setLast(apiKey, 'athletes', summary).catch(() => {});
    return summary;
  }).catch(async (e) => {
    // API injoignable ou quota épuisé : dernière liste connue, pour garder l'athlète sélectionné.
    const last = await sharedCache.getLast(apiKey, 'athletes');
    if (last === undefined) throw e;
    return last;
  });
}

/** Récupère les activités réalisées sur une période. */
function fetchIntervalsEvents(apiKey, oldest, newest, athleteId = '0') {
  return cachedRead(apiKey, ['activities', apiKey, oldest, newest, athleteId], TTL.activities, () =>
    intervalsApiRequest('GET', `/athlete/${athleteId}/activities`, apiKey, { params: { oldest, newest } })
  );
}

/** Récupère les événements du calendrier (planifié + réalisé) sur une période. */
function fetchCalendarEvents(apiKey, oldest, newest, athleteId = '0') {
  return cachedRead(apiKey, ['events', apiKey, oldest, newest, athleteId], TTL.events, () =>
    intervalsApiRequest('GET', `/athlete/${athleteId}/events`, apiKey, { params: { oldest, newest } })
  );
}

/** Upsert d'un lot de séances planifiées dans Intervals.icu. */
async function createOrUpdateCalendarEvents(apiKey, events, athleteId = '0') {
  if (!events || !events.length) return [];
  const result = await intervalsApiRequest('POST', `/athlete/${athleteId}/events/bulk`, apiKey, {
    params: { upsert: 'true' },
    data: events,
  });
  await invalidateAll(apiKey);
  return result;
}

/** Met à jour un événement du calendrier existant (par id Intervals.icu) — utilisé pour la modification d'une séance déjà envoyée. */
async function updateCalendarEvent(apiKey, athleteId, eventId, patch) {
  const result = await intervalsApiRequest('PUT', `/athlete/${athleteId}/events/${eventId}`, apiKey, {
    data: patch,
  });
  await invalidateAll(apiKey);
  return result;
}

/** Lit un événement du calendrier (par id Intervals.icu), sans cache. */
function fetchCalendarEvent(apiKey, athleteId, eventId) {
  return intervalsApiRequest('GET', `/athlete/${athleteId}/events/${encodeURIComponent(eventId)}`, apiKey);
}

/** Supprime un événement du calendrier existant (par id Intervals.icu). */
async function deleteCalendarEvent(apiKey, athleteId, eventId) {
  const result = await intervalsApiRequest('DELETE', `/athlete/${athleteId}/events/${eventId}`, apiKey);
  await invalidateAll(apiKey);
  return result;
}

/** Met à jour les réglages d'un sport de l'athlète (seuils, FC, zones). `settingsId` = id du réglage
 * (ou un type d'activité, ex. 'Run'). Vide le cache : profil et calculs de zones en dépendent. */
async function updateSportSettings(apiKey, athleteId, settingsId, patch) {
  const result = await intervalsApiRequest('PUT', `/athlete/${athleteId}/sport-settings/${encodeURIComponent(settingsId)}`, apiKey, {
    data: patch,
  });
  await invalidateAll(apiKey);
  return result;
}

/**
 * Courbe de records d'un athlète sur une période (`curves` : '42d', '90d', '180d', '1y'…).
 * kind : 'pace' (temps par distance ; `gap` = allure ajustée à la pente), 'hr' (FC moyenne max par
 * durée) ou 'power' (puissance max par durée). Renvoie la réponse brute { list: [courbe], activities }.
 */
function fetchAthleteCurve(apiKey, athleteId, kind, { type, curves = '90d', gap = false } = {}) {
  const params = { type, curves };
  if (kind === 'pace' && gap) params.gap = true;
  return cachedRead(apiKey, ['curve', apiKey, athleteId, kind, type, curves, gap], TTL.curve, () =>
    intervalsApiRequest('GET', `/athlete/${athleteId}/${kind}-curves.json`, apiKey, { params })
  );
}

/** Récupère la bibliothèque de séances enregistrée dans Intervals.icu. */
function fetchWorkoutLibrary(apiKey, athleteId = '0') {
  return cachedRead(apiKey, ['workouts', apiKey, athleteId], TTL.workouts, async () => {
    const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/workouts`, apiKey);
    return Array.isArray(result) ? result : [];
  });
}

/** Récupère l'arborescence des dossiers de la bibliothèque de séances Intervals.icu. */
function fetchWorkoutFolders(apiKey, athleteId = '0') {
  return cachedRead(apiKey, ['workout-folders', apiKey, athleteId], TTL.folders, async () => {
    const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/folders`, apiKey);
    return Array.isArray(result) ? result : [];
  });
}

/** Récupère le détail par intervalle (splits/laps calculés par Intervals.icu) d'une activité réelle. */
function fetchActivityIntervals(apiKey, activityId) {
  return cachedRead(apiKey, ['activity-intervals', apiKey, activityId], TTL.activityIntervals, () =>
    intervalsApiRequest('GET', `/activity/${activityId}/intervals`, apiKey)
  );
}

/** Tours enregistrés par la montre, lus dans le fichier FIT d'origine (voir fitLaps.js). [] sans
 * fichier d'origine (activité importée de Strava, saisie à la main) ou s'il n'est pas au format FIT. */
function fetchWatchLaps(apiKey, activityId) {
  return cachedRead(apiKey, ['watch-laps', apiKey, activityId], TTL.watchLaps, async () => {
    try {
      return parseFitLaps(await intervalsApiRequest('GET', `/activity/${encodeURIComponent(activityId)}/file`, apiKey, { responseType: 'arraybuffer' }));
    } catch (e) {
      if (!e.quota && e.status >= 400 && e.status < 500 && e.status !== 429) return [];
      throw e;
    }
  });
}

/** Activité complète (zones, seuils figés, types de flux disponibles…). */
function fetchActivity(apiKey, activityId) {
  return cachedRead(apiKey, ['activity', apiKey, activityId], TTL.activity, () =>
    intervalsApiRequest('GET', `/activity/${activityId}`, apiKey)
  );
}

/** Messages postés sur une activité (« notes » de l'athlète, réponses du coach). */
function fetchActivityMessages(apiKey, activityId) {
  return cachedRead(apiKey, ['activity-messages', apiKey, activityId], TTL.activityMessages, async () => {
    const result = await intervalsApiRequest('GET', `/activity/${encodeURIComponent(activityId)}/messages`, apiKey);
    return Array.isArray(result) ? result : [];
  });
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

/** Trace GPS d'une activité. Flux particulier : latitudes dans `data`, longitudes dans `data2`.
 * Non mise en cache ici : voir heatmapData.js, qui garde la version simplifiée. */
async function fetchActivityTrack(apiKey, activityId, { altitude = false } = {}) {
  const result = await intervalsApiRequest('GET', `/activity/${activityId}/streams.json`, apiKey, {
    params: { types: altitude ? 'latlng,altitude,fixed_altitude' : 'latlng' },
  });
  const stream = (type) => (Array.isArray(result) ? result : []).find((s) => s && s.type === type) || {};
  const st = stream('latlng');
  return { lat: st.data || [], lng: st.data2 || [], ...(altitude ? { ele: stream('fixed_altitude').data || stream('altitude').data || [] } : {}) };
}

/** Liste allégée des activités (quelques champs au lieu de ~185) : permet de lire tout l'historique. */
function fetchGpsActivities(apiKey, oldest, newest, athleteId = '0') {
  return cachedRead(apiKey, ['gps-activities-2', apiKey, oldest, newest, athleteId], TTL.activities, () =>
    intervalsApiRequest('GET', `/athlete/${encodeURIComponent(athleteId)}/activities`, apiKey, {
      params: { oldest, newest, fields: 'id,type,name,start_date_local,distance,total_elevation_gain,stream_types,trainer' },
    })
  );
}

/** Récupère le profil de l'athlète (contient notamment `icu_weight`, en kg). */
function fetchAthleteProfile(apiKey, athleteId = '0') {
  return cachedRead(apiKey, ['athlete-profile', apiKey, athleteId], TTL.profile, () =>
    intervalsApiRequest('GET', `/athlete/${athleteId}`, apiKey)
  );
}

/** Récupère les données de bien-être quotidiennes (HRV, FC repos, sommeil, poids...) sur une période. */
function fetchWellness(apiKey, oldest, newest, athleteId = '0') {
  return cachedRead(apiKey, ['wellness', apiKey, oldest, newest, athleteId], TTL.wellness, async () => {
    const result = await intervalsApiRequest('GET', `/athlete/${athleteId}/wellness.json`, apiKey, { params: { oldest, newest } });
    return Array.isArray(result) ? result : [];
  });
}

module.exports = {
  orElse,
  intervalsApiRequest,
  fetchAthleteSummary,
  fetchIntervalsEvents,
  fetchCalendarEvents,
  createOrUpdateCalendarEvents,
  updateCalendarEvent,
  fetchCalendarEvent,
  deleteCalendarEvent,
  fetchWorkoutFolders,
  fetchWorkoutLibrary,
  fetchActivity,
  fetchAthleteCurve,
  updateSportSettings,
  fetchActivityIntervals,
  fetchWatchLaps,
  fetchActivityMessages,
  fetchActivityStreams,
  fetchActivityTrack,
  fetchGpsActivities,
  fetchAthleteProfile,
  fetchWellness,
};
