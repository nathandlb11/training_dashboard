'use strict';

/**
 * Onglet « Compétition » : course visée (ACWR prévu le jour J, chrono prédit et détail du calcul), courses
 * à venir et prédiction de chrono en trail à partir d'un GPX.
 */
const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { resolveAthleteId } = require('../src/athleteSelection');
const { todayIso } = require('../src/dateUtils');
const { racePredictionReport } = require('../src/racePrediction');
const { buildRaceAcwr } = require('../src/dashboardData');
const { trailPredictionReport } = require('../src/trailPrediction');
const { addRace, updateRace, listRaces } = require('../src/raceEvents');
const { addDaysIso } = require('../src/dateUtils');
const { orElse } = require('../src/intervalsApi');
const { stepsFor } = require('../src/access');

const router = express.Router();
const getApiKey = () => process.env.INTERVALS_API_KEY || '';

router.get('/competition', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.render('competition', { apiKeyMissing: true, athletes: [], athleteId: '0', error: null });
  let athletes = [];
  let athleteId = '0';
  let error = null;
  try {
    athletes = await getAthleteOptions(apiKey, req.account);
    athleteId = resolveAthleteId(req, athletes);
  } catch (e) {
    error = e.message;
  }
  res.render('competition', { apiKeyMissing: false, athletes, athleteId, error });
});

// Course visée, ACWR prévu le matin de la course, chrono prédit, détail du calcul et courses à venir.
router.get('/api/competition/data', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  try {
    const athleteId = String(req.query.athleteId || '0');
    const today = todayIso();
    const [r, races] = await Promise.all([
      racePredictionReport(apiKey, athleteId, today),
      listRaces(apiKey, athleteId, today, addDaysIso(today, 365)),
    ]);
    // L'ACWR ne doit jamais empêcher d'afficher la course et son chrono.
    const acwr = r.goal ? await buildRaceAcwr(apiKey, athleteId, today, r.goal.date).catch(orElse(null)) : null;
    const days = (d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    res.json({
      goal: r.goal,
      acwr,
      fitnessGain: (r.form && r.form.fitnessGain) || null,
      trail: r.trail || false,
      prediction: r.prediction || null,
      steps: stepsFor(req, r.steps),
      upcoming: races.map((x) => ({ ...x, daysToGo: days(x.date) })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const idList = (v) => String(v || '').split(',').map((x) => x.trim()).filter((x) => /^[\w-]{1,40}$/.test(x)).slice(0, 50);

// Prédiction trail : distance (m) et D+ (m) du parcours, lus dans le GPX côté navigateur, et sélection
// des trails passés (ids d'activité à inclure / exclure). Sans distance : liste des trails proposés.
router.get('/api/competition/trail-prediction', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  const hasRoute = req.query.distanceM != null && req.query.distanceM !== '';
  const distanceM = Number(req.query.distanceM);
  const dplusM = Number(req.query.dplusM) || 0;
  if (hasRoute && (!(distanceM > 1000 && distanceM < 400000) || dplusM < 0 || dplusM > 30000)) {
    return res.status(400).json({ error: 'Parcours invalide (distance entre 1 et 400 km, D+ positif).' });
  }
  try {
    const route = hasRoute ? { distanceM, dplusM, name: String(req.query.name || '').slice(0, 120) || null } : null;
    const selection = { include: idList(req.query.include), exclude: idList(req.query.exclude) };
    const r = await trailPredictionReport(apiKey, String(req.query.athleteId || '0'), route, todayIso(), selection);
    res.json({ ...r, steps: stepsFor(req, r.steps) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Ajout d'une course (objectif ou passée) au calendrier Intervals.icu.
router.post('/api/competition/races', express.json({ limit: '16kb' }), async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  const { athleteId = '0', ...race } = req.body || {};
  try {
    res.json({ event: await addRace(apiKey, String(athleteId), race) });
  } catch (e) {
    res.status(/^(Nom|Date|Priorité|Type|Distance|D\+)/.test(e.message) ? 400 : 500).json({ error: e.message });
  }
});

// Modification d'une course du calendrier (nom, date, priorité, type, distance, D+).
router.put('/api/competition/races/:id', express.json({ limit: '16kb' }), async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  const { athleteId = '0', ...race } = req.body || {};
  try {
    res.json({ event: await updateRace(apiKey, String(athleteId), req.params.id, race) });
  } catch (e) {
    res.status(/^(Nom|Date|Priorité|Type|Distance|D\+|Course|Cet)/.test(e.message) ? 400 : 500).json({ error: e.message });
  }
});

module.exports = router;
