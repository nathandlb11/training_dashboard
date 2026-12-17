'use strict';

/**
 * API de l'appli pour Claude (skill skills/training-coach), montée sur /api/coach.
 * Authentification : « Authorization: Bearer <COACH_API_TOKEN> ». Réponses en texte compact.
 */
const crypto = require('crypto');
const express = require('express');
const data = require('../src/coachData');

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

router.use((req, res) => fail(res, 404, 'commande inconnue.'));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => fail(res, err.status || 500, 'requête illisible.'));

module.exports = router;
