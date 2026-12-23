'use strict';

/**
 * Journal d'activité des coachés (connexions, séances déplacées), lu par le coach dans la page Comptes.
 * Même stockage que les comptes : liste Redis en ligne, data/activity.json en local.
 *
 * Ne lève jamais d'erreur à l'écriture : le journal ne doit pas empêcher un coaché d'utiliser l'appli.
 * À attendre (await) avant de répondre : sur Vercel, l'instance peut être figée dès la réponse envoyée.
 */
const fs = require('fs');
const path = require('path');
const cache = require('./sharedCache');

const FILE = path.join(process.env.ACCOUNTS_DIR || path.join(__dirname, '..', 'data'), 'activity.json');
const KEY = `${cache.PREFIX}activity`;
const MAX_ENTRIES = 500;
const WRITE_TIMEOUT_MS = 2000;
const READ_TIMEOUT_MS = 8000;

const available = () => cache.durable() || !process.env.VERCEL;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** Ajoute une ligne : type = login | visit | joined | password | move ; detail selon le type. */
async function record(account, type, detail = {}) {
  if (!available() || !account || account.role !== 'athlete') return;
  const entry = { at: Date.now(), athleteId: account.athleteId, user: account.user, type, ...detail };
  try {
    if (cache.durable()) {
      await cache.strictCommand(['LPUSH', KEY, JSON.stringify(entry)], WRITE_TIMEOUT_MS);
      await cache.strictCommand(['LTRIM', KEY, '0', String(MAX_ENTRIES - 1)], WRITE_TIMEOUT_MS);
    } else {
      const next = [entry, ...readFile()].slice(0, MAX_ENTRIES);
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(`${FILE}.tmp`, FILE);
    }
  } catch (e) {
    console.error('[activityLog]', e.message);
  }
}

// Une session dure 30 jours : sans cela, un coaché actif tous les jours n'apparaîtrait qu'une fois par
// mois. Une ouverture de l'appli est donc notée par jour, sauf si une connexion l'a déjà été.
const seen = new Map(); // athleteId -> dernier jour noté par cette instance

/** Vrai la première fois de la journée pour cet athlète, toutes instances confondues. */
async function firstToday(athleteId) {
  const day = today();
  if (seen.get(athleteId) === day) return false;
  let first = true;
  if (cache.durable()) {
    first = (await cache.strictCommand(['SET', `${cache.PREFIX}seen:${athleteId}:${day}`, '1', 'EX', '172800', 'NX'], WRITE_TIMEOUT_MS)) === 'OK';
  } else {
    first = !readFile().some((e) => e.athleteId === athleteId && e.type !== 'move'
      && new Date(e.at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' }) === day);
  }
  seen.set(athleteId, day);
  return first;
}

async function recordVisit(account) {
  if (!available() || !account || account.role !== 'athlete') return;
  try {
    if (await firstToday(account.athleteId)) await record(account, 'visit');
  } catch (e) {
    console.error('[activityLog]', e.message);
  }
}

/** Connexion (login | joined | password) : compte aussi comme l'ouverture du jour. */
async function recordLogin(account, type = 'login') {
  if (!available() || !account || account.role !== 'athlete') return;
  await firstToday(account.athleteId).catch(() => {});
  await record(account, type);
}

/** Lignes les plus récentes d'abord. Lève une erreur si la base ne répond pas. */
async function list() {
  if (!available()) return [];
  if (!cache.durable()) return readFile();
  return ((await cache.strictCommand(['LRANGE', KEY, '0', String(MAX_ENTRIES - 1)], READ_TIMEOUT_MS)) || []).map((s) => JSON.parse(s));
}

module.exports = { record, recordVisit, recordLogin, list, MAX_ENTRIES };
