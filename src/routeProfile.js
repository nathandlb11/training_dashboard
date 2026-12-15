'use strict';

/**
 * Données de l'athlète pour le générateur de parcours (onglet Carte) :
 *  - intensités par sport, d'après ses réglages (poids, FTP, allure seuil, zones) ;
 *  - séances planifiées à venir, converties en étapes { secs, zone, effort, target }.
 * `effort` : puissance (W) à vélo, vitesse équivalente à plat (m/s) à pied.
 */
const { fetchAthleteProfile, fetchCalendarEvents } = require('./intervalsApi');
const { todayIso } = require('./dateUtils');
const D = require('./dashboardData');

const ZONE_NAMES = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
const BIKE_TYPES = new Set(['Ride', 'VirtualRide', 'GravelRide', 'MountainBikeRide', 'TrackRide', 'Cyclocross']);
const RUN_TYPES = new Set(['Run', 'VirtualRun', 'TrailRun']);
const SESSION_DAYS = 28;
const DEFAULT_FTP = 200;
const DEFAULT_THRESHOLD = 3.6; // m/s (4:38/km), si l'allure seuil n'est pas renseignée
const ENDURANCE_PCT = 0.65; // % de FTP d'une sortie d'endurance

const isoDay = (offset) => new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Intensités de l'athlète, tirées de ses seuls réglages (poids, FTP, allure seuil, zones) : le modèle
 * s'applique à n'importe quel athlète, même sans historique.
 */
async function getRouteProfile(apiKey, athleteId) {
  const profile = await fetchAthleteProfile(apiKey, athleteId);
  const ride = D.sportSettingsFor(profile, 'Ride');
  const run = D.sportSettingsFor(profile, 'Run');
  const ftp = ride && ride.ftp > 0 ? ride.ftp : null;
  const hasThreshold = Boolean(run && run.threshold_pace > 0);
  const threshold = hasThreshold ? run.threshold_pace : DEFAULT_THRESHOLD;
  return {
    bike: {
      weight: (profile && profile.icu_weight) || null,
      ftp,
      power: Math.round((ftp || DEFAULT_FTP) * ENDURANCE_PCT), // proposée par défaut
    },
    foot: { threshold, hasThreshold, zones: footZones(threshold, run) },
  };
}

/** Vitesse à plat (m/s) type de chaque zone, en % de la vitesse seuil : haut de l'EF, milieu des suivantes. */
function footZones(threshold, settings) {
  const b = D.paceBoundsFor(settings);
  const pcts = [b[0] - 2.5, (b[0] + b[1]) / 2, (b[1] + b[2]) / 2, b[2] + 5];
  return ZONE_NAMES.map((name, i) => ({ name, speed: (threshold * pcts[i]) / 100, max: i < 3 ? (threshold * b[i]) / 100 : null }));
}

// ── Séances planifiées ───────────────────────────────────────────────────────

/** Puissance (W) d'une étape vélo : sa cible de puissance, sinon le milieu de son palier. */
function bikeEffort(step, settings, bucket) {
  const ftp = settings && settings.ftp > 0 ? settings.ftp : DEFAULT_FTP;
  const p = step.power;
  const mid = p ? D.targetMid(p) : null;
  if (p && mid > 0) {
    if (p.units === '%ftp') return (mid * ftp) / 100;
    if (p.units === 'w') return mid;
  }
  const b = D.powerBoundsFor(settings);
  return (ftp * [b[0] - 12, (b[0] + b[1]) / 2, (b[1] + b[2]) / 2, b[2] + 8][bucket]) / 100;
}

/** Cible d'une étape dans la syntaxe des descriptions Intervals.icu ; null si non reproductible. */
function targetText(step) {
  const range = (t, fmt = String) => {
    const a = t.value != null ? t.value : t.start;
    const b = t.value != null ? t.value : t.end != null ? t.end : t.start;
    return a === b ? fmt(a) : `${fmt(a)}-${fmt(b)}`;
  };
  const zone = (z) => `Z${z}`;
  const pace = (s) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`;
  const parts = [];
  const { power, hr, pace: pc } = step;
  if (power) {
    if (power.units === '%ftp') parts.push(`${range(power)}% FTP`);
    else if (power.units === 'w') parts.push(`${range(power)}w`);
    else if (power.units === 'power_zone') parts.push(`${range(power, zone)} Power`);
    else return null;
  }
  if (hr) {
    if (hr.units === '%hr') parts.push(`${range(hr)}% HR`);
    else if (hr.units === '%lthr') parts.push(`${range(hr)}% LTHR`);
    else if (hr.units === 'hr_zone') parts.push(`${range(hr, zone)} HR`);
    else return null;
  }
  if (pc) {
    if (pc.units === '%pace') parts.push(`${range(pc)}% Pace`);
    else if (pc.units === 'pace_zone') parts.push(`${range(pc, zone)} Pace`);
    else if (pc.units === 'secs') parts.push(`${range(pc, pace)}/km Pace`);
    else return null;
  }
  return parts.length > 1 ? null : parts[0] || '';
}

const KNOWN_STEP_KEYS = new Set(['duration', 'distance', 'text', 'power', 'hr', 'pace', 'reps', 'steps']);
/** Toutes les étapes sont-elles réécrivables sans perte (pas de rampe, cadence, effort libre…) ? */
function isRewritable(steps) {
  return (steps || []).every((s) => s && Object.keys(s).every((k) => KNOWN_STEP_KEYS.has(k))
    && (Array.isArray(s.steps) && s.steps.length ? isRewritable(s.steps) : s.duration > 0 && targetText(s) != null));
}

function convertSession(event, profile) {
  const isBike = BIKE_TYPES.has(event.type);
  const settings = D.sportSettingsFor(profile, event.type) || D.sportSettingsFor(profile, isBike ? 'Ride' : 'Run');
  const doc = event.workout_doc;
  const hasDoc = Boolean(doc && Array.isArray(doc.steps) && doc.steps.length);
  const raw = hasDoc ? D.unrollWorkoutSteps(doc.steps) : D.stepsFromDescription(event.description, isBike);
  const steps = raw.map(({ step, secs }) => {
    const { bucket } = isBike ? D.classifyBikeStep(step, settings) : D.classifyRunStep(step, settings);
    const out = { secs: Math.round(secs), zone: bucket, label: step.text || '', target: targetText(step) };
    if (step.distance > 0) out.distance = step.distance;
    if (isBike) out.effort = bikeEffort(step, settings, bucket);
    else {
      const est = D.runStepEstimate(step, settings, bucket);
      const zones = footZones(settings && settings.threshold_pace > 0 ? settings.threshold_pace : DEFAULT_THRESHOLD, settings);
      // Cible d'allure : sa vitesse ; cible FC ou étape libre : milieu de la zone.
      out.effort = step.distance > 0 ? step.distance / secs : (step.pace && est.speed) || zones[bucket].speed;
    }
    return out;
  });
  if (!steps.length) return null;
  return {
    id: String(event.id),
    date: String(event.start_date_local || '').slice(0, 10),
    name: event.name || 'Séance',
    sport: isBike ? 'ride' : event.type === 'TrailRun' ? 'trail' : 'run',
    duration: steps.reduce((s, x) => s + x.secs, 0),
    load: event.icu_training_load ?? null,
    description: event.description || '',
    rewritable: hasDoc && isRewritable(doc.steps),
    steps,
  };
}

/** Séances vélo / CAP des prochaines semaines, pas encore réalisées. */
async function getRouteSessions(apiKey, athleteId) {
  const today = todayIso();
  const [profile, events] = await Promise.all([
    fetchAthleteProfile(apiKey, athleteId),
    fetchCalendarEvents(apiKey, today, isoDay(SESSION_DAYS), athleteId),
  ]);
  return (Array.isArray(events) ? events : [])
    .filter((e) => e && e.category === 'WORKOUT' && !e.paired_activity_id && (BIKE_TYPES.has(e.type) || RUN_TYPES.has(e.type)))
    .map((e) => convertSession(e, profile))
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { getRouteProfile, getRouteSessions, convertSession, targetText };
