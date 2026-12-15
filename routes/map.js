'use strict';

const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { resolveAthleteId } = require('../src/athleteSelection');
const { getHeatmapActivities, getHeatmapTracks, getRideProfile } = require('../src/heatmapData');

const router = express.Router();

const MAX_IDS = 20;
const getApiKey = () => process.env.INTERVALS_API_KEY || '';

// Les traces révèlent le domicile : en ligne, la carte reste fermée tant qu'aucun login n'est configuré.
const isLocked = (res) => Boolean(process.env.VERCEL) && !res.locals.dashboardAuthEnabled;

router.get('/map', async (req, res) => {
  const apiKey = getApiKey();
  const view = { apiKeyMissing: !apiKey, locked: isLocked(res), athletes: [], athleteId: '0', error: null };
  if (apiKey) {
    try {
      view.athletes = await getAthleteOptions(apiKey);
      view.athleteId = resolveAthleteId(req, view.athletes);
    } catch (e) {
      view.error = e.message;
    }
  }
  res.render('map', view);
});

router.use('/api/map', (req, res, next) => {
  if (isLocked(res)) return res.status(403).json({ error: 'Carte désactivée : aucun identifiant de connexion configuré.' });
  if (!getApiKey()) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  next();
});

router.get('/api/map/activities', async (req, res) => {
  try {
    res.json({ activities: await getHeatmapActivities(getApiKey(), String(req.query.athleteId || '0')) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/map/tracks', async (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(',').filter(Boolean))];
  if (!ids.length || ids.length > MAX_IDS || ids.some((id) => !/^[A-Za-z0-9_-]{1,40}$/.test(id))) {
    return res.status(400).json({ error: "Liste d'activités invalide." });
  }
  try {
    const result = await getHeatmapTracks(getApiKey(), ids);
    // Une trace ne change pas : le navigateur garde les lots complets, sans rappeler le serveur.
    res.set('Cache-Control', result.failed.length ? 'no-store' : 'private, max-age=604800');
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Poids, FTP et modèle puissance / durée pour le générateur de parcours.
router.get('/api/map/ride-profile', async (req, res) => {
  try {
    res.json(await getRideProfile(getApiKey(), String(req.query.athleteId || '0')));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
