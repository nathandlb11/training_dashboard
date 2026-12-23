'use strict';

/**
 * Comptes de connexion et droits.
 *  - compte principal (DASHBOARD_USER / DASHBOARD_PASS) : accès complet, tous les athlètes ;
 *  - comptes des coachés, créés dans l'onglet Comptes (accountStore.js) : leurs seules données, en
 *    lecture, plus le déplacement de leurs séances et leur bibliothèque de parcours ;
 *  - ancien compte athlète (ATHLETE_USER / ATHLETE_PASS / ATHLETE_ID), facultatif : mêmes droits.
 * Les droits sont appliqués ici, côté serveur ; l'interface ne fait que masquer ce qui est refusé.
 */
const crypto = require('crypto');
const express = require('express');
const { fetchActivity } = require('./intervalsApi');
const { getHeatmapActivities } = require('./heatmapData');
const accountStore = require('./accountStore');

/** Empreinte du mot de passe, incluse dans la session athlète : le changer ferme ses sessions. */
const fingerprint = (pass) => crypto.createHash('sha256').update(`session:${pass}`).digest('base64url').slice(0, 16);

/** Comptes définis par les variables d'environnement. */
function accounts() {
  const { DASHBOARD_USER, DASHBOARD_PASS, ATHLETE_USER, ATHLETE_PASS, ATHLETE_ID } = process.env;
  if (!DASHBOARD_USER || !DASHBOARD_PASS) return []; // pas d'authentification
  const list = [{ user: DASHBOARD_USER, pass: DASHBOARD_PASS, role: 'coach' }];
  // Identifiant explicite obligatoire ('0' désignerait le compte principal).
  if (ATHLETE_USER && ATHLETE_PASS && /^i\d+$/.test(ATHLETE_ID || '') && ATHLETE_USER !== DASHBOARD_USER) {
    list.push({ user: ATHLETE_USER, pass: ATHLETE_PASS, role: 'athlete', athleteId: ATHLETE_ID, key: fingerprint(ATHLETE_PASS) });
  }
  return list;
}

if ((process.env.ATHLETE_USER || process.env.ATHLETE_PASS) && !accounts().some((a) => a.role === 'athlete')) {
  console.warn('[access] Compte athlète ignoré : il faut DASHBOARD_USER et DASHBOARD_PASS, puis ATHLETE_USER (différent), ATHLETE_PASS et ATHLETE_ID (ex. i123456).');
}

const sessionFor = (account) => ({ u: account.user, ...(account.key ? { k: account.key } : {}) });
const fromStore = (a) => ({ user: a.user, role: 'athlete', athleteId: a.athleteId, key: a.key });

/** Compte d'une session. Lève une erreur si la base des comptes ne répond pas. */
async function accountOf(session) {
  if (!session || !accounts().length) return null;
  const own = accounts().find((a) => a.user === session.u && (a.key || undefined) === session.k);
  if (own) return own;
  if (!session.k) return null;
  const found = (await accountStore.list()).find((a) => a.user === session.u && a.key === session.k && !a.suspended);
  return found ? fromStore(found) : null;
}

const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

/** Connexion : { account } ou { error }. Le compte principal ne dépend jamais de la base. */
async function login(user, pass) {
  const refused = { error: 'Identifiants invalides.' };
  if (typeof user !== 'string' || typeof pass !== 'string' || !user || !pass) return refused;
  const own = accounts().find((a) => same(user, a.user) && same(pass, a.pass));
  if (own) return { account: own };
  const found = await accountStore.verify(user, pass);
  if (!found) return refused;
  return found.suspended ? { error: 'Ton compte est suspendu. Contacte ton coach.' } : { account: fromStore(found) };
}

// ── Compte athlète : tout ce qui n'est pas listé est refusé ──────────────────────────────────
const MOVE = /^\/planning\/event\/[\w-]+\/update$/;
const ACTIVITY = /^\/(?:planning\/activity\/([\w-]+)\/(?:intervals|notes|heartrate)|map\/activity\/([\w-]+)\/route)$/;
const READ = [
  /^\/dashboard-data$/,
  /^\/dashboard\/(compare|export-csv|pace-zones|race-prediction)$/,
  /^\/widget-data$/,
  /^\/athletes$/,
  /^\/planning\/(calendar|chronic|zone-history|export-csv)$/,
  ACTIVITY,
  /^\/athlete\/(settings|field-data)$/,
  /^\/competition\/(data|trail-prediction)$/,
  /^\/map\/(activities|tracks|route-profile|route-sessions|routes)$/,
  /^\/map\/routes\/[a-f0-9-]+$/,
];
const WRITE = {
  POST: [/^\/planning\/classify-zones$/, MOVE, /^\/map\/routes$/],
  DELETE: [/^\/map\/routes\/[a-f0-9-]+$/],
};

const deny = (res, message) => res.status(403).json({ error: message });
const parseJson = express.json({ limit: '1mb' });

/** Déplacement : la date est la seule modification acceptée. */
const isMove = (patch) => Boolean(patch) && typeof patch === 'object'
  && Object.keys(patch).length === 1
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(patch.start_date_local);

/** Les identifiants d'activité ne passent pas par l'athlète : vérifie qu'elles sont bien à lui. */
async function ownsActivities(path, req, athleteId) {
  const apiKey = process.env.INTERVALS_API_KEY || '';
  const activity = path.match(ACTIVITY);
  if (activity) return (await fetchActivity(apiKey, activity[1] || activity[2])).icu_athlete_id === athleteId;
  if (path === '/map/tracks') {
    const own = new Set((await getHeatmapActivities(apiKey, athleteId)).map((a) => a.id));
    return String(req.query.ids || '').split(',').filter(Boolean).every((id) => own.has(id));
  }
  return true;
}

/** À monter sur /api, après l'identification du compte. */
function athleteGuard(req, res, next) {
  if (!req.account || req.account.role !== 'athlete') return next();
  const { athleteId } = req.account;
  const path = req.path.replace(/\/+$/, '');
  const allowed = req.method === 'GET' || req.method === 'HEAD' ? READ : WRITE[req.method] || [];
  if (!allowed.some((re) => re.test(path))) return deny(res, "Ton compte ne permet pas cette action.");
  parseJson(req, res, async (err) => {
    if (err) return res.status(400).json({ error: 'Requête invalide.' });
    if (req.body && typeof req.body === 'object') req.body.athleteId = athleteId;
    if (MOVE.test(path) && !isMove(req.body && req.body.patch)) return deny(res, 'Ton compte permet seulement de déplacer les séances.');
    try {
      if (!(await ownsActivities(path, req, athleteId))) return deny(res, "Cette activité n'est pas accessible avec ton compte.");
    } catch (e) {
      return res.status(502).json({ error: e.message });
    }
    next();
  });
}

/** Détail du calcul des chronos : réservé au compte principal (ou à tous sans authentification). */
const stepsFor = (req, steps) => (req.account && req.account.role === 'athlete' ? [] : steps || []);

module.exports = { stepsFor, accounts, sessionFor, accountOf, fromStore, login, athleteGuard };
