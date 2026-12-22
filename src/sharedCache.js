'use strict';

/**
 * Cache partagé entre toutes les instances du serveur (Redis).
 *
 * Sur Vercel, chaque instance serverless a sa propre mémoire et son propre /tmp, perdus à chaque
 * démarrage à froid : sans cache partagé, chaque instance refait tous les appels Intervals.icu
 * (dont ~1 à 2 appels de flux par sortie CAP), ce qui fait exploser le quota journalier.
 *
 * Variables d'environnement (créées automatiquement par l'intégration choisie sur Vercel) :
 *   REDIS_URL                                           base « Redis », connexion directe
 *   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN   base « Upstash », API REST (prioritaire)
 *   (ou KV_REST_API_URL / KV_REST_API_TOKEN, avec ou sans le préfixe UPSTASH_)
 * Absentes : toutes les fonctions deviennent des no-op (le cache mémoire local reste seul actif).
 *
 * Toute erreur Redis est silencieuse : le cache n'est qu'une optimisation, on retombe sur l'API.
 * La clé API Intervals.icu n'est jamais envoyée à Redis : seule une empreinte (SHA-256 tronqué) l'est.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const axios = require('axios');

const URL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_KV_REST_API_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_KV_REST_API_TOKEN || '';
const TCP_URL = process.env.REDIS_URL || '';
const PREFIX = 'td:';
const TIMEOUT_MS = 2500;
const DOWN_MS = 15000; // base injoignable : le cache s'en passe pendant ce délai, au lieu d'attendre à chaque lecture

const useRest = Boolean(URL && TOKEN);
const enabled = () => useRest || Boolean(TCP_URL);
/** Base qui écrit sur disque : Upstash. La base « Redis » gratuite perd tout en cas de panne. */
const durable = () => useRest;

const keyHash = (apiKey) => crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);

// ── Connexion directe (REDIS_URL) : une par instance, gardée d'une requête à l'autre ─────────────
let connecting = null; // promesse du client connecté

function drop(promise, client) {
  if (connecting === promise) connecting = null;
  try { client.destroy(); } catch (e) { /* déjà fermé */ }
}

function connect() {
  if (connecting) return connecting;
  const { createClient } = require('@redis/client');
  const client = createClient({ url: TCP_URL, socket: { connectTimeout: TIMEOUT_MS, reconnectStrategy: false } });
  const promise = client.connect().then(() => client);
  connecting = promise;
  // Connexion perdue (instance mise en veille par Vercel…) : la commande suivante en ouvre une autre.
  client.on('error', () => drop(promise, client));
  client.on('end', () => drop(promise, client));
  promise.catch(() => drop(promise, client));
  return promise;
}

async function tcpCommand(args, timeout) {
  const { ErrorReply } = require('@redis/client');
  for (let attempt = 0; ; attempt++) {
    const reused = Boolean(connecting);
    const promise = connect();
    let timer;
    try {
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('délai dépassé')), timeout); });
      return await Promise.race([promise.then((client) => client.sendCommand(args.map(String))), late]);
    } catch (e) {
      if (e instanceof ErrorReply) throw Object.assign(e, { fromRedis: true }); // la connexion est bonne
      promise.then((client) => drop(promise, client), () => {});
      if (connecting === promise) connecting = null;
      if (!reused || attempt) throw e; // connexion gardée devenue muette : un second essai, sur une neuve
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Une commande Redis (ex. ['GET', 'k']) ; lève une erreur en cas d'échec (données à ne pas perdre). */
async function strictCommand(args, timeout = TIMEOUT_MS) {
  if (!useRest) return tcpCommand(args, timeout);
  const res = await axios.post(URL, args, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout,
    validateStatus: () => true,
  });
  if (res.status >= 400 || !res.data || res.data.error) throw new Error(`${res.status} ${(res.data && res.data.error) || ''}`.trim());
  return res.data.result;
}

/** Même commande pour le cache : undefined en cas d'erreur / si désactivé. */
let downUntil = 0;
async function command(args) {
  if (!enabled() || Date.now() < downUntil) return undefined;
  try {
    return await strictCommand(args);
  } catch (e) {
    if (!useRest && !e.fromRedis) downUntil = Date.now() + DOWN_MS;
    console.warn('[sharedCache]', args[0], e.message);
    return undefined;
  }
}

/** Valeur JSON -> chaîne compacte (gzip + base64) : les listes d'activités font plusieurs centaines de Ko. */
function encode(value) {
  return zlib.gzipSync(Buffer.from(JSON.stringify(value))).toString('base64');
}

function decode(str) {
  if (typeof str !== 'string') return undefined;
  try {
    return JSON.parse(zlib.gunzipSync(Buffer.from(str, 'base64')).toString('utf8'));
  } catch (e) {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Données versionnées (réponses de l'API) : une écriture (séance envoyée, réglages modifiés)
// incrémente la version du compte, ce qui invalide d'un coup ses entrées sur toutes les instances.
// ---------------------------------------------------------------------------------------------

const versionKey = (apiKey) => `${PREFIX}ver:${keyHash(apiKey)}`;
const dataKey = (apiKey, parts) =>
  `${PREFIX}d:${keyHash(apiKey)}:${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`;

/**
 * Lecture d'une donnée versionnée : une seule commande (MGET version + donnée).
 * Renvoie { hit: true, value } ou { hit: false, version } (version à repasser à setVersioned).
 */
async function getVersioned(apiKey, parts) {
  const r = await command(['MGET', versionKey(apiKey), dataKey(apiKey, parts)]);
  if (!Array.isArray(r)) return { hit: false, version: null };
  const version = Number(r[0]) || 0;
  const entry = decode(r[1]);
  if (entry && entry.v === version) return { hit: true, value: entry.d };
  return { hit: false, version };
}

/** Écrit une donnée versionnée (ttlSec en secondes). Sans version connue (Redis injoignable), n'écrit rien. */
async function setVersioned(apiKey, parts, version, value, ttlSec) {
  if (version == null) return;
  await command(['SET', dataKey(apiKey, parts), encode({ v: version, d: value }), 'EX', String(ttlSec)]);
}

/** Invalide toutes les données versionnées du compte (sur toutes les instances). */
async function bumpVersion(apiKey) {
  await command(['INCR', versionKey(apiKey)]);
}

/** Dernière valeur connue, gardée 30 jours et jamais invalidée : secours quand l'API ne répond pas. */
const lastKey = (apiKey, name) => `${PREFIX}last:${name}:${keyHash(apiKey)}`;
const setLast = (apiKey, name, value) => command(['SET', lastKey(apiKey, name), encode(value), 'EX', String(30 * 24 * 60 * 60)]);
const getLast = async (apiKey, name) => decode(await command(['GET', lastKey(apiKey, name)]));

// ---------------------------------------------------------------------------------------------
// Résultats de calcul immuables (temps par zone d'une activité) : un hash par compte, lu et écrit
// par lots (HMGET / HSET = une commande quel que soit le nombre d'activités).
// ---------------------------------------------------------------------------------------------

const hashKey = (apiKey, name) => `${PREFIX}h:${name}:${keyHash(apiKey)}`;

/** Lit plusieurs champs d'un hash. Renvoie un tableau aligné sur `fields` (undefined = absent). */
async function hashGetMany(apiKey, name, fields) {
  if (!fields.length) return [];
  const r = await command(['HMGET', hashKey(apiKey, name), ...fields]);
  if (!Array.isArray(r)) return fields.map(() => undefined);
  return r.map((s) => {
    if (typeof s !== 'string') return undefined;
    try {
      return JSON.parse(s);
    } catch (e) {
      return undefined;
    }
  });
}

/** Écrit plusieurs champs d'un hash ({ champ: valeur }) et repousse son expiration. */
async function hashSetMany(apiKey, name, entries, ttlSec) {
  const flat = [];
  for (const [field, value] of Object.entries(entries)) flat.push(field, JSON.stringify(value));
  if (!flat.length) return;
  const key = hashKey(apiKey, name);
  await command(['HSET', key, ...flat]);
  await command(['EXPIRE', key, String(ttlSec)]);
}

module.exports = { enabled, durable, PREFIX, strictCommand, encode, decode, keyHash, getVersioned, setVersioned, bumpVersion, setLast, getLast, hashGetMany, hashSetMany };
