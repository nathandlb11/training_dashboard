'use strict';

const express = require('express');
const { buildDashboardData, buildCompareData, buildWeekWidgetData } = require('../src/dashboardData');
const { getAthleteOptions } = require('../src/athletes');
const { addDaysIso, todayIso } = require('../src/dateUtils');
const { fetchIntervalsEvents } = require('../src/intervalsApi');
const { prepareActivities, collectZoneIds, normalizeZoneTimes } = require('../src/calculations');
const { rowsToCsv } = require('../src/csvExport');
const { resolveAthleteId } = require('../src/athleteSelection');
const { racePredictionReport } = require('../src/racePrediction');
const { stepsFor } = require('../src/access');

const router = express.Router();

function getApiKey(req) {
  return process.env.INTERVALS_API_KEY || '';
}

// Endpoints JSON lus par la page (session) ou par le widget iOS (?token=WIDGET_TOKEN). Sans
// WIDGET_TOKEN, ils restent ouverts seulement si aucun identifiant de connexion n'est configuré ;
// exception : /api/widget-data, pour ne pas couper un widget installé sans token.
function requireWidgetToken(req, res, next) {
  const expected = process.env.WIDGET_TOKEN;
  if (req.account) return next();
  if (!expected && (!res.locals.dashboardAuthEnabled || req.path === '/api/widget-data')) return next();
  if (!expected) return res.status(401).json({ error: 'Session expirée : recharge la page pour te reconnecter.' });
  if (req.query.token === expected) return next();
  return res.status(401).json({ error: 'Token invalide ou manquant.' });
}

/** Date de fin d'analyse demandée (option), sinon aujourd'hui ; jamais dans le futur. */
function parseHistoryEnd(req, today) {
  const end = String(req.query.historyEnd || '');
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(end) && !Number.isNaN(Date.parse(end));
  return valid && end < today ? end : today;
}

function parseQuery(req) {
  const today = todayIso();
  return {
    athleteId: req.query.athleteId || '0',
    historyStart: req.query.historyStart || addDaysIso(today, -180),
    historyEnd: parseHistoryEnd(req, today),
    today,
    types: req.query.types ? String(req.query.types).split(',').filter(Boolean) : undefined,
    // Pas de paramètre utilisateur : fenêtre large pour couvrir automatiquement toutes les
    // semaines déjà planifiées sur Intervals.icu (le calcul en aval s'arrête de toute façon à la
    // dernière semaine réellement planifiée, voir calculateForecastAcwr).
    forecastWeeks: req.query.forecastWeeks ? Number(req.query.forecastWeeks) : 52,
  };
}

router.get('/dashboard', async (req, res) => {
  const apiKey = getApiKey(req);

  if (!apiKey) {
    return res.render('dashboard', {
      apiKeyMissing: true,
      athletes: [],
      params: parseQuery(req),
      bootstrapData: null,
      error: null,
    });
  }

  const params = parseQuery(req);

  let athletes = [];
  let error = null;

  try {
    athletes = await getAthleteOptions(apiKey, req.account);
    // Athlète de l'URL, sinon celui mémorisé (cookie) : la page est rendue directement pour lui.
    params.athleteId = resolveAthleteId(req, athletes);
  } catch (e) {
    error = e.message;
  }

  // Page envoyée tout de suite, sans données : le navigateur affiche un état de chargement et les
  // demande ensuite (/api/dashboard-data, puis /api/dashboard/pace-zones pour la partie la plus lente).
  res.render('dashboard', {
    apiKeyMissing: false,
    athletes,
    params,
    bootstrapData: null,
    error,
    // Avec une session, le token est inutile : il donnerait accès aux autres athlètes.
    widgetToken: req.account ? '' : process.env.WIDGET_TOKEN || '',
  });
});

router.get('/api/dashboard-data', requireWidgetToken, async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  try {
    const params = parseQuery(req);
    const withPaceZones = req.query.paceZones !== '0';
    const data = await buildDashboardData({ apiKey, ...params, withPaceZones });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Zones d'allure CAP seules (mêmes paramètres que /api/dashboard-data) : demandées après le reste du
// dashboard, car elles lisent le flux de chaque sortie (lent tant qu'il n'est pas en cache). Les
// lectures Intervals.icu de la requête précédente sont en cache : seul le calcul est refait.
// Prédiction de chrono pour la course visée (la plus lente à calculer : intervalles des séances de
// qualité), demandée par la carte « Objectif » après l'affichage du dashboard.
router.get('/api/dashboard/race-prediction', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  try {
    const r = await racePredictionReport(apiKey, String(req.query.athleteId || '0'), todayIso());
    res.json({ trail: r.trail, prediction: r.prediction, steps: stepsFor(req, r.steps), goalDate: r.goal ? r.goal.date : null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/dashboard/pace-zones', requireWidgetToken, async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  try {
    const data = await buildDashboardData({ apiKey, ...parseQuery(req) });
    res.json({ paceZoneChart: data.empty ? null : data.paceZoneChart });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Widget iOS "Semaine" (Scriptable) : séances de la semaine en cours uniquement — 2 lectures légères
// (calendrier + activités sur 7 jours), mises en cache, au lieu de tout le dashboard.
router.get('/api/widget-data', requireWidgetToken, async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  try {
    res.json(await buildWeekWidgetData({ apiKey, athleteId: req.query.athleteId || '0' }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Comparateur de périodes : ?periods=AAAA-MM-JJ_AAAA-MM-JJ,AAAA-MM-JJ_AAAA-MM-JJ,... (2 à 8 périodes).
const COMPARE_MAX_PERIODS = 8;
router.get('/api/dashboard/compare', requireWidgetToken, async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const periods = String(req.query.periods || '')
    .split(',')
    .filter(Boolean)
    .map((p) => {
      const [start, end] = p.split('_');
      return { start, end };
    });
  if (periods.length < 2 || periods.length > COMPARE_MAX_PERIODS) {
    return res.status(400).json({ error: `Il faut entre 2 et ${COMPARE_MAX_PERIODS} périodes à comparer.` });
  }
  if (periods.some((p) => !iso.test(p.start || '') || !iso.test(p.end || '') || p.start > p.end)) {
    return res.status(400).json({ error: 'Périodes invalides : chaque période doit avoir un début antérieur ou égal à sa fin.' });
  }

  try {
    res.json(await buildCompareData({ apiKey, athleteId: req.query.athleteId || '0', periods }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function zoneMinutes(activity, field, id) {
  const z = normalizeZoneTimes(activity[field]).find((zz) => zz.id === id);
  return z ? Math.round(z.secs / 60) : '';
}

function zoneColumns(activities, field, label) {
  return collectZoneIds(activities, field).map((id) => ({
    header: `Temps zone ${label} ${id} (min)`,
    value: (a) => zoneMinutes(a, field, id),
  }));
}

// icu_hr_zones/pace/... exposent une vitesse en m/s sous le nom "pace" (et "gap" pour l'allure
// ajustée au dénivelé) : converties ici en minutes/km, plus lisibles pour une analyse.
function paceMinPerKm(speedMs) {
  const s = Number(speedMs);
  if (!(s > 0)) return '';
  return (1000 / (s * 60)).toFixed(2);
}

router.get('/api/dashboard/export-csv', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  try {
    const athleteId = req.query.athleteId || '0';
    const historyStart = req.query.historyStart || addDaysIso(todayIso(), -180);
    const historyEnd = parseHistoryEnd(req, todayIso());

    const raw = await fetchIntervalsEvents(apiKey, historyStart, historyEnd, athleteId);
    const activities = prepareActivities(raw);

    const baseColumns = [
      { header: 'Date', key: 'date' },
      { header: 'Nom', key: 'name' },
      { header: 'Type', key: 'type' },
      { header: 'Durée (min)', value: (a) => Math.round((a.moving_time || 0) / 60) },
      { header: 'Durée totale (min)', value: (a) => Math.round((a.elapsed_time || 0) / 60) },
      { header: 'Temps arrêté (min)', value: (a) => Math.round(((a.elapsed_time || 0) - (a.moving_time || 0)) / 60) },
      { header: 'Distance (km)', value: (a) => (a.distance ? (a.distance / 1000).toFixed(2) : '') },
      { header: 'Dénivelé + (m)', key: 'total_elevation_gain' },
      { header: 'Dénivelé - (m)', value: (a) => Math.round(a.total_elevation_loss || 0) },
      { header: 'Vitesse moyenne (km/h)', value: (a) => (a.average_speed ? (a.average_speed * 3.6).toFixed(2) : '') },
      { header: 'Allure moyenne (min/km)', value: (a) => paceMinPerKm(a.average_speed) },
      { header: 'Allure GAP (min/km)', value: (a) => paceMinPerKm(a.gap) },
      { header: 'Cadence moyenne', value: (a) => (a.average_cadence ? Math.round(a.average_cadence) : '') },
      { header: 'RPE', key: 'icu_rpe' },
      { header: 'Ressenti (feel)', key: 'feel' },
      { header: 'Charge Foster', value: (a) => Math.round(a.foster_load || 0) },
      { header: 'Charge Intervals.icu', key: 'icu_training_load' },
      { header: 'Charge FC', key: 'hr_load' },
      { header: 'Charge Allure', key: 'pace_load' },
      { header: 'Charge Puissance', key: 'power_load' },
      { header: 'CTL (forme)', value: (a) => (a.icu_ctl != null ? a.icu_ctl.toFixed(1) : '') },
      { header: 'ATL (fatigue)', value: (a) => (a.icu_atl != null ? a.icu_atl.toFixed(1) : '') },
      { header: 'FC moyenne', key: 'average_heartrate' },
      { header: 'FC max', key: 'max_heartrate' },
      { header: 'FC repos', key: 'icu_resting_hr' },
      { header: 'FC seuil (LTHR)', key: 'lthr' },
      { header: 'Puissance moyenne (W)', key: 'icu_average_watts' },
      { header: 'Puissance normalisée (W)', key: 'icu_weighted_avg_watts' },
      { header: 'Intensité (%)', key: 'icu_intensity' },
      { header: "Facteur d'efficacité", value: (a) => (a.icu_efficiency_factor != null ? a.icu_efficiency_factor.toFixed(2) : '') },
      { header: 'Indice de variabilité', value: (a) => (a.icu_variability_index != null ? a.icu_variability_index.toFixed(2) : '') },
      { header: 'Découplage (%)', value: (a) => (a.decoupling != null ? a.decoupling.toFixed(1) : '') },
      { header: 'Calories', key: 'calories' },
      { header: 'Résumé intervalles', value: (a) => (Array.isArray(a.interval_summary) ? a.interval_summary.join(' ; ') : '') },
    ];

    const columns = [
      ...baseColumns,
      ...zoneColumns(activities, 'icu_hr_zone_times', 'FC'),
      ...zoneColumns(activities, 'icu_zone_times', 'Puissance'),
      ...zoneColumns(activities, 'pace_zone_times', 'Allure'),
    ];

    const csv = rowsToCsv(columns, activities);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="activites_${historyStart}_${historyEnd}.csv"`);
    res.send(`\uFEFF${csv}`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/athletes', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });

  try {
    const athletes = await getAthleteOptions(apiKey, req.account);
    res.json({ athletes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
