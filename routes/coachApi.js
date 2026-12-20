'use strict';

/**
 * API de l'appli pour Claude (skill skills/training-coach), montée sur /api/coach.
 * Authentification : « Authorization: Bearer <COACH_API_TOKEN> ». Réponses en texte compact.
 */
const crypto = require('crypto');
const express = require('express');
const data = require('../src/coachData');
const { racePredictionReport, reportToText } = require('../src/racePrediction');
const { trailPredictionReport, trailReportToText } = require('../src/trailPrediction');
const { toRaceEvent, addRace, updateRace, listRaces } = require('../src/raceEvents');
const { addDaysIso } = require('../src/dateUtils');
const { todayIso } = require('../src/dateUtils');

const router = express.Router();
const MIN_TOKEN_CHARS = 32;

const digest = (value) => crypto.createHash('sha256').update(value).digest();
const fail = (res, status, message) => res.status(status).type('text/plain').send(`Erreur : ${message}\n`);

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const expected = process.env.COACH_API_TOKEN || '';
  if (expected.length < MIN_TOKEN_CHARS) return fail(res, 503, `API désactivée : définis COACH_API_TOKEN (${MIN_TOKEN_CHARS} caractères au minimum) sur le serveur.`);
  const [, given = ''] = /^Bearer (\S+)$/i.exec(req.get('authorization') || '') || [];
  if (!crypto.timingSafeEqual(digest(given), digest(expected))) return fail(res, 401, 'jeton absent ou incorrect.');

  req.intervalsKey = process.env.INTERVALS_API_KEY || '';
  if (!req.intervalsKey) return fail(res, 503, 'clé API Intervals.icu manquante sur le serveur.');
  req.athlete = String(req.query.athlete || '0');
  if (!/^(0|i\d+)$/.test(req.athlete)) return fail(res, 400, 'athlète invalide (0 ou i123456).');
  next();
});

/** Réponse texte ; toute erreur de saisie ou d'Intervals.icu est renvoyée en clair à Claude. */
const reply = (read) => async (req, res) => {
  try {
    res.type('text/plain').send(`${data.toText(await read(req)) || 'Aucune donnée.'}\n`);
  } catch (e) {
    fail(res, 400, e.message);
  }
};
const dates = (req) => ({ debut: req.query.debut, fin: req.query.fin });

router.get('/etat', reply((req) => data.buildSnapshot(req.intervalsKey, req.athlete)));
router.get('/periode', reply((req) => data.periode(req.intervalsKey, req.athlete, dates(req))));
router.get('/seances', reply((req) => data.seances(req.intervalsKey, req.athlete, dates(req))));
router.get('/seances/:id', reply((req) => data.seance(req.intervalsKey, req.athlete, { activity_id: req.params.id })));
router.get('/bien-etre', reply((req) => data.bienEtre(req.intervalsKey, req.athlete, dates(req))));
// Course visée : forme en fourchette, chrono prédit et détail complet du calcul.
router.get('/prediction', async (req, res) => {
  try {
    res.type('text/plain').send(`${reportToText(await racePredictionReport(req.intervalsKey, req.athlete, todayIso()))}\n`);
  } catch (e) {
    fail(res, 400, e.message);
  }
});
// Trail : chrono prédit sur un parcours (distance_km, dplus en m), calé sur les trails passés.
router.get('/prediction-trail', async (req, res) => {
  const km = Number(String(req.query.distance_km || '').replace(',', '.'));
  const dplus = Number(req.query.dplus || 0);
  if (!(km > 1 && km < 400) || !(dplus >= 0 && dplus < 30000)) return fail(res, 400, 'parcours invalide : distance_km entre 1 et 400, dplus en m.');
  try {
    const route = { distanceM: km * 1000, dplusM: dplus, name: String(req.query.nom || '').slice(0, 120) || null };
    const ids = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 50);
    const selection = { include: ids(req.query.inclure), exclude: ids(req.query.exclure) };
    res.type('text/plain').send(`${trailReportToText(await trailPredictionReport(req.intervalsKey, req.athlete, route, todayIso(), selection))}\n`);
  } catch (e) {
    fail(res, 400, e.message);
  }
});
// Courses du calendrier (objectifs et passées), avec leur id pour les modifier.
router.get('/courses', reply(async (req) => {
  const today = todayIso();
  const debut = /^\d{4}-\d{2}-\d{2}$/.test(req.query.debut || '') ? req.query.debut : addDaysIso(today, -365);
  const fin = /^\d{4}-\d{2}-\d{2}$/.test(req.query.fin || '') ? req.query.fin : addDaysIso(today, 365);
  const races = await listRaces(req.intervalsKey, req.athlete, debut, fin);
  return {
    aujourdhui: today,
    courses: races.map((r) => ({
      event_id: r.id, date: r.date, nom: r.name, priorite: r.priority, type: r.trail ? 'trail' : 'route',
      distance_km: r.distanceM ? Math.round(r.distanceM / 100) / 10 : null, dplus: r.dplusM, passee: r.date < today,
    })),
  };
}));
// Modification d'une course (mêmes champs que l'ajout) : aperçu sans « confirme: true ».
router.post('/course/:id', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.confirme) {
      const e = toRaceEvent(body);
      return res.type('text/plain').send(`Aperçu (rien n'est écrit) : la course ${req.params.id} deviendra ${e.category} « ${e.name} » le ${e.start_date_local.slice(0, 10)}, ${e.type}, ${e.distance / 1000} km. Ajoute confirme: true après l'accord de l'utilisateur.\n`);
    }
    const e = await updateRace(req.intervalsKey, req.athlete, req.params.id, body);
    res.type('text/plain').send(`Course modifiée : ${e.category} « ${e.name} » le ${e.start_date_local.slice(0, 10)}.\n`);
  } catch (e) {
    fail(res, 400, e.message);
  }
});
// Ajout d'une course au calendrier (objectif ou passée) : aperçu sans « confirme: true ».
router.post('/course', express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.confirme) {
      const e = toRaceEvent(body);
      return res.type('text/plain').send(`Aperçu (rien n'est écrit) : ${e.category} « ${e.name} » le ${e.start_date_local.slice(0, 10)}, ${e.type}, ${e.distance / 1000} km. Ajoute confirme: true après l'accord de l'utilisateur.\n`);
    }
    const e = await addRace(req.intervalsKey, req.athlete, body);
    res.type('text/plain').send(`Course ajoutée : ${e.category} « ${e.name} » le ${e.start_date_local.slice(0, 10)}.\n`);
  } catch (e) {
    fail(res, 400, e.message);
  }
});
router.get('/bibliotheque', reply((req) => data.bibliotheque(req.intervalsKey)));
router.get('/records', reply((req) => {
  const { sport = 'Run', periode = '90d' } = req.query;
  if (!['Run', 'Ride'].includes(sport)) throw new Error('sport invalide : Run ou Ride.');
  if (!data.PERIODS.includes(periode)) throw new Error(`période invalide : ${data.PERIODS.join(', ')}.`);
  return data.records(req.intervalsKey, req.athlete, { sport, periode });
}));

const json = express.json({ limit: '200kb' });

// Contrôle et bilan d'une proposition : n'écrit rien.
router.post('/proposition', json, reply(async (req) => {
  const { seances, bilan } = await data.proposeSessions(req.intervalsKey, req.athlete, req.body || {});
  return {
    seances: seances.map(({ description, remplace, ...s }) => ({ ...s, remplace: remplace ? `${remplace.date} ${remplace.nom}` : null })),
    bilan,
    statut: "Proposition contrôlée, rien n'est enregistré.",
  };
}));

// Ajout au calendrier, sur demande explicite seulement.
router.post('/calendrier', json, reply((req) => {
  if (!req.body || req.body.confirme !== true) throw new Error("confirmation requise : rien n'a été enregistré.");
  return data.addSessions(req.intervalsKey, req.athlete, req.body);
}));

// Suppression de séances à venir ; sans `confirme: true`, simple aperçu.
router.post('/suppression', json, reply((req) => data.deleteSessions(req.intervalsKey, req.athlete, req.body || {})));

// Renommage de séances à venir (séances tests AS…) ; sans `confirme: true`, simple aperçu.
router.post('/renommage', json, reply((req) => data.renameSessions(req.intervalsKey, req.athlete, req.body || {})));

router.use((req, res) => fail(res, 404, 'commande inconnue.'));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => fail(res, err.status || 500, 'requête illisible.'));

module.exports = router;
