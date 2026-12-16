'use strict';

const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { resolveAthleteId } = require('../src/athleteSelection');
const { getHeatmapActivities, getHeatmapTracks, getActivityRoute } = require('../src/heatmapData');
const { getRouteProfile, getRouteSessions } = require('../src/routeProfile');
const library = require('../src/routeLibrary');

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
      view.athletes = await getAthleteOptions(apiKey, req.account);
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

// Tracé complet d'une sortie passée (générateur : « Parcours connu »).
router.get('/api/map/activity/:id/route', async (req, res) => {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(req.params.id)) return res.status(400).json({ error: 'Activité invalide.' });
  try {
    const coords = await getActivityRoute(getApiKey(), req.params.id);
    res.set('Cache-Control', 'private, max-age=604800');
    res.json({ coords });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Générateur de parcours : intensités de l'athlète par sport, et séances planifiées à venir.
router.get('/api/map/route-profile', async (req, res) => {
  try {
    res.json(await getRouteProfile(getApiKey(), String(req.query.athleteId || '0')));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/map/route-sessions', async (req, res) => {
  try {
    res.json({ sessions: await getRouteSessions(getApiKey(), String(req.query.athleteId || '0')) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bibliothèque de parcours de l'athlète.
const libraryHandler = (run) => async (req, res) => {
  if (req.params.id && !/^[a-f0-9-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Parcours invalide.' });
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await run(req, String(req.query.athleteId || '0')));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
};
router.get('/api/map/routes', libraryHandler(async (req, athleteId) => ({ routes: await library.listRoutes(getApiKey(), athleteId) })));
router.post('/api/map/routes', express.json({ limit: '1mb' }), libraryHandler((req, athleteId) => library.saveRoute(getApiKey(), athleteId, req.body)));
router.get('/api/map/routes/:id', libraryHandler((req, athleteId) => library.getRoute(getApiKey(), athleteId, req.params.id)));
router.delete('/api/map/routes/:id', libraryHandler(async (req, athleteId) => {
  await library.deleteRoute(getApiKey(), athleteId, req.params.id);
  return { ok: true };
}));

module.exports = router;
