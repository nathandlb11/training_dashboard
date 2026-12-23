'use strict';

/**
 * Comptes des coachés, créés par le coach dans l'onglet Comptes : un par athlète Intervals.icu.
 *
 * Le coach choisit l'identifiant et transmet un lien d'invitation (7 jours, une seule utilisation) ;
 * le coaché choisit son mot de passe. Ni le mot de passe ni le lien ne sont enregistrés : seules
 * leurs empreintes le sont.
 *
 * Stockage : base Redis qui écrit sur disque (Upstash, voir sharedCache.js), sinon data/accounts.json
 * en local. La base « Redis » gratuite (REDIS_URL) ne garde rien après une panne : elle est refusée.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const cache = require('./sharedCache');

const scrypt = promisify(crypto.scrypt);

const FILE = path.join(process.env.ACCOUNTS_DIR || path.join(__dirname, '..', 'data'), 'accounts.json');
const KEY = `${cache.PREFIX}accounts`;
const REDIS_TIMEOUT_MS = 8000;
const FRESH_MS = 15000; // une suspension est donc effective partout en 15 s au plus
const INVITE_DAYS = 7;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const USER_RE = /^[\p{L}\p{N}._@+-]{2,60}$/u;

const fail = (status, message) => Object.assign(new Error(message), { status });
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('base64url');
const sameUser = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

const onVercel = () => Boolean(process.env.VERCEL);
/** Une base durable est disponible (toujours vrai en local : fichier). */
const available = () => cache.durable() || !onVercel();

// ── Stockage ─────────────────────────────────────────────────────────────────────────────────
async function redis(...args) {
  try {
    return await cache.strictCommand(args, REDIS_TIMEOUT_MS);
  } catch (e) {
    console.error('[accountStore]', args[0], e.message);
    throw fail(503, 'La base des comptes ne répond pas. Réessaie dans un moment.');
  }
}

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e; // fichier abîmé : erreur, plutôt que d'écraser les comptes
  }
}
function writeFile(all) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
  fs.renameSync(`${FILE}.tmp`, FILE);
}

let known = null; // { at, list } : évite une lecture de la base à chaque requête

async function list({ fresh = false } = {}) {
  if (!available()) return [];
  if (!fresh && known && Date.now() - known.at < FRESH_MS) return known.list;
  const all = cache.durable()
    ? ((await redis('HVALS', KEY)) || []).map((s) => JSON.parse(s))
    : Object.values(readFile());
  known = { at: Date.now(), list: all };
  return all;
}

async function save(account) {
  if (cache.durable()) await redis('HSET', KEY, account.athleteId, JSON.stringify(account));
  else writeFile({ ...readFile(), [account.athleteId]: account });
  known = null;
}

async function remove(athleteId) {
  if (cache.durable()) await redis('HDEL', KEY, athleteId);
  else {
    const all = readFile();
    delete all[athleteId];
    writeFile(all);
  }
  known = null;
}

async function find(athleteId) {
  const account = (await list({ fresh: true })).find((a) => a.athleteId === athleteId);
  if (!account) throw fail(404, "Ce compte n'existe plus. Recharge la page.");
  return account;
}

// ── Actions du coach ─────────────────────────────────────────────────────────────────────────
function newInvite() {
  const token = crypto.randomBytes(24).toString('base64url');
  return { token, invite: { hash: sha256(token), exp: Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000 } };
}

/** Crée le compte (sans mot de passe) et renvoie le jeton de son lien d'invitation. */
async function create({ athleteId, name, user }) {
  if (!available()) throw fail(503, 'Relie une base Upstash au projet Vercel pour créer des comptes (voir README).');
  const login = String(user || '').trim();
  if (!USER_RE.test(login)) throw fail(400, "Identifiant : 2 à 60 caractères, sans espace (lettres, chiffres, . _ - + @).");
  const all = await list({ fresh: true });
  if (all.some((a) => a.athleteId === athleteId)) throw fail(409, 'Cet athlète a déjà un compte. Recharge la page.');
  if (sameUser(login, process.env.DASHBOARD_USER || '') || all.some((a) => sameUser(a.user, login))) {
    throw fail(409, 'Cet identifiant est déjà pris.');
  }
  const { token, invite } = newInvite();
  await save({ athleteId, name: String(name || login), user: login, createdAt: new Date().toISOString(), suspended: false, invite });
  return token;
}

/** Nouveau lien : remplace le précédent. L'ancien mot de passe marche jusqu'à ce que le lien serve. */
async function renewInvite(athleteId) {
  const account = await find(athleteId);
  if (account.suspended) throw fail(409, "Réactive d'abord ce compte.");
  const { token, invite } = newInvite();
  await save({ ...account, invite });
  return token;
}

async function setSuspended(athleteId, suspended) {
  await save({ ...(await find(athleteId)), suspended: Boolean(suspended) });
}

// ── Actions du coaché ────────────────────────────────────────────────────────────────────────
const hashPassword = async (password, salt) => (await scrypt(String(password).normalize('NFC'), salt, 32)).toString('base64url');

/** Compte visé par un lien encore valable, sinon null. */
async function byInvite(token) {
  const hash = sha256(token || '');
  const account = (await list({ fresh: true })).find((a) => a.invite && a.invite.hash === hash);
  return account && !account.suspended && Date.now() < account.invite.exp ? account : null;
}

/** Enregistre le mot de passe choisi, use le lien et ferme les sessions ouvertes avec l'ancien (`renewed` : il y en avait un). */
async function acceptInvite(token, password) {
  const account = await byInvite(token);
  if (!account) throw fail(410, "Ce lien n'est plus valable.");
  const text = String(password || '');
  if (text.length < MIN_PASSWORD) throw fail(400, `Choisis un mot de passe d'au moins ${MIN_PASSWORD} caractères.`);
  if (text.length > MAX_PASSWORD) throw fail(400, 'Ce mot de passe est trop long.');
  const salt = crypto.randomBytes(16).toString('base64url');
  const { invite, ...rest } = account;
  const next = { ...rest, salt, hash: await hashPassword(text, salt), key: crypto.randomBytes(12).toString('base64url') };
  await save(next);
  return { ...next, renewed: Boolean(account.hash) };
}

/** Compte correspondant à l'identifiant et au mot de passe (même suspendu), sinon null. */
async function verify(user, password) {
  if (String(password).length > MAX_PASSWORD) return null;
  const account = (await list({ fresh: true })).find((a) => sameUser(a.user, user));
  if (!account || !account.hash) return null;
  const given = Buffer.from(await hashPassword(password, account.salt));
  const expected = Buffer.from(account.hash);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? account : null;
}

module.exports = { available, list, create, renewInvite, setSuspended, remove, byInvite, acceptInvite, verify, INVITE_DAYS, MIN_PASSWORD };
