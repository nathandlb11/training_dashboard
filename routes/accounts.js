'use strict';

const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { fetchAthleteProfile } = require('../src/intervalsApi');
const store = require('../src/accountStore');
const activityLog = require('../src/activityLog');
const { requestedAthleteId } = require('../src/athleteSelection');

const router = express.Router();
const getApiKey = () => process.env.INTERVALS_API_KEY || '';

// Page et API réservées au compte principal connecté (sans connexion configurée, il n'y a pas de comptes).
const isCoach = (req) => Boolean(req.account && req.account.role === 'coach');

/** Athlètes suivis sur Intervals.icu, sans le coach lui-même. */
async function coachedAthletes() {
  const apiKey = getApiKey();
  const [options, own] = await Promise.all([
    getAthleteOptions(apiKey),
    fetchAthleteProfile(apiKey, '0').then((p) => String((p && p.id) || ''), () => ''),
  ]);
  return options.filter((o) => /^i\d+$/.test(o.id) && o.id !== own);
}

const inviteUrl = (req, token) => `${req.protocol}://${req.get('host')}/invitation/${token}`;

function publicAccount(a) {
  const pending = a.invite && Date.now() < a.invite.exp ? a.invite.exp : null;
  return {
    athleteId: a.athleteId,
    name: a.name,
    user: a.user,
    status: a.suspended ? 'suspended' : a.hash ? 'active' : pending ? 'invited' : 'expired',
    inviteExp: pending,
  };
}

router.get('/comptes', (req, res) => {
  if (res.locals.dashboardAuthEnabled && !isCoach(req)) return res.redirect('/planning');
  // athleteId : les onglets gardent l'athlète sélectionné.
  res.render('accounts', { athleteId: requestedAthleteId(req), canManage: isCoach(req), hasStore: store.available(), inviteDays: store.INVITE_DAYS });
});

router.use('/api/accounts', (req, res, next) => {
  if (!isCoach(req)) return res.status(403).json({ error: 'Réservé au compte principal.' });
  res.set('Cache-Control', 'no-store');
  next();
}, express.json({ limit: '10kb' }));

const handle = (action) => async (req, res) => {
  try {
    res.json(await action(req));
  } catch (e) {
    if (!e.status) console.error('[accounts]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : "L'action a échoué. Réessaie." });
  }
};

router.get('/api/accounts', handle(async () => {
  const [athletes, accounts] = await Promise.all([coachedAthletes(), store.list({ fresh: true })]);
  const byId = new Map(accounts.map((a) => [a.athleteId, publicAccount(a)]));
  const rows = athletes.map((o) => ({ athleteId: o.id, status: 'none', ...byId.get(o.id), name: o.label }));
  // Compte d'un athlète absent de la liste (retiré d'Intervals.icu, ou liste illisible) : reste gérable.
  for (const [id, a] of byId) if (!athletes.some((o) => o.id === id)) rows.push({ ...a, unlisted: true });
  return { rows };
}));

// Journal : `who` = nom Intervals.icu enregistré avec le compte, sinon l'identifiant.
router.get('/api/accounts/activity', handle(async () => {
  try {
    const [entries, accounts] = await Promise.all([activityLog.list(), store.list()]);
    const names = new Map(accounts.map((a) => [a.athleteId, a.name]));
    return { entries: entries.map((e) => ({ ...e, who: names.get(e.athleteId) || e.user })) };
  } catch (e) {
    console.error('[accounts]', e.message);
    throw Object.assign(new Error("L'activité ne peut pas être lue pour le moment. Recharge la page."), { status: 503 });
  }
}));

router.post('/api/accounts', handle(async (req) => {
  const { athleteId, user } = req.body || {};
  const athlete = (await coachedAthletes()).find((o) => o.id === athleteId);
  if (!athlete) throw Object.assign(new Error("Cet athlète n'est pas dans ta liste Intervals.icu."), { status: 400 });
  return { url: inviteUrl(req, await store.create({ athleteId, name: athlete.label, user })) };
}));

router.post('/api/accounts/:id/invite', handle(async (req) => ({ url: inviteUrl(req, await store.renewInvite(req.params.id)) })));

router.post('/api/accounts/:id/suspend', handle(async (req) => {
  await store.setSuspended(req.params.id, Boolean(req.body && req.body.suspended));
  return { ok: true };
}));

router.delete('/api/accounts/:id', handle(async (req) => {
  await store.remove(req.params.id);
  return { ok: true };
}));

module.exports = router;
