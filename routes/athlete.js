'use strict';

const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { resolveAthleteId } = require('../src/athleteSelection');
const { getAthleteSettings, saveSportSettings, saveHrSensor, getFieldData } = require('../src/athleteData');

const { roadPredictions } = require('../src/racePrediction');
const { todayIso } = require('../src/dateUtils');

const router = express.Router();

const getApiKey = () => process.env.INTERVALS_API_KEY || '';

// Onglet "Athlète" : paramétrage des allures / seuils / zones et tests (terrain + protocoles).
router.get('/athlete', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.render('athlete', { apiKeyMissing: true, athletes: [], athleteId: '0', error: null });
  let athletes = [];
  let athleteId = '0';
  let error = null;
  try {
    athletes = await getAthleteOptions(apiKey, req.account);
    athleteId = resolveAthleteId(req, athletes);
  } catch (e) {
    error = e.message;
  }
  res.render('athlete', { apiKeyMissing: false, athletes, athleteId, error });
});

router.get('/api/athlete/settings', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  try {
    res.json(await getAthleteSettings(apiKey, req.query.athleteId || '0'));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Écriture des réglages d'un sport sur Intervals.icu : appelée seulement après confirmation dans l'interface.
router.put('/api/athlete/settings', express.json({ limit: '64kb' }), async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  const { athleteId = '0', settingsId, patch } = req.body || {};
  if (!settingsId) return res.status(400).json({ error: 'Réglage de sport manquant.' });
  try {
    res.json({ settings: await saveSportSettings(apiKey, athleteId, settingsId, patch) });
  } catch (e) {
    res.status(/^(Champ|Valeur|Zones|Noms|Nombre|Allure|FC|FTP|Aucune)/.test(e.message) ? 400 : 500).json({ error: e.message });
  }
});

// Préférences propres à CAP : rien n'est écrit sur Intervals.icu.
router.put('/api/athlete/prefs', express.json({ limit: '4kb' }), async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  const { athleteId = '0', hrSensor } = req.body || {};
  if (typeof hrSensor !== 'boolean') return res.status(400).json({ error: 'Préférence invalide.' });
  try {
    res.json({ prefs: await saveHrSensor(apiKey, String(athleteId), hrSensor) });
  } catch (e) {
    console.error('[athletePrefs]', e.message);
    res.status(500).json({ error: "La préférence n'a pas pu être enregistrée. Réessaie." });
  }
});

router.get('/api/athlete/field-data', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  try {
    const { athleteId = '0', sport = 'Run', period = '90d', gap } = req.query;
    res.json(await getFieldData(apiKey, athleteId, { sport, period, gap: gap === '1' || gap === 'true' }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Chronos prédits sur route (5 km à marathon), même calcul que l'onglet Compétition.
router.get('/api/athlete/predictions', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  try {
    res.json(await roadPredictions(apiKey, String(req.query.athleteId || '0'), todayIso()));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
