'use strict';

/**
 * Cache partagé entre toutes les instances du serveur (Upstash Redis, API REST — aucune dépendance).
 *
 * Sur Vercel, chaque instance serverless a sa propre mémoire et son propre /tmp, perdus à chaque
 * démarrage à froid : sans cache partagé, chaque instance refait tous les appels Intervals.icu
 * (dont ~1 à 2 appels de flux par sortie CAP), ce qui fait exploser le quota journalier.
 *
 * Variables d'environnement (créées automatiquement par l'intégration Upstash de Vercel) :
 *   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN  (ou KV_REST_API_URL / KV_REST_API_TOKEN)
 * Absentes : toutes les fonctions deviennent des no-op (le cache mémoire local reste seul actif).
 *
 * Toute erreur Redis est silencieuse : le cache n'est qu'une optimisation, on retombe sur l'API.
 * La clé API Intervals.icu n'est jamais envoyée à Redis : seule une empreinte (SHA-256 tronqué) l'est.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const axios = require('axios');

const URL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const PREFIX = 'td:';
const TIMEOUT_MS = 2500;

const enabled = () => Boolean(URL && TOKEN);

const keyHash = (apiKey) => crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);

/** Une commande Redis (ex. ['GET', 'k']) ; lève une erreur en cas d'échec (données à ne pas perdre). */
async function strictCommand(args, timeout = TIMEOUT_MS) {
  const res = await axios.post(URL, args, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout,
    validateStatus: () => true,
  });
  if (res.status >= 400 || !res.data || res.data.error) throw new Error(`${res.status} ${(res.data && res.data.error) || ''}`.trim());
  return res.data.result;
}

/** Même commande pour le cache : undefined en cas d'erreur / si désactivé. */
async function command(args) {
  if (!enabled()) return undefined;
  try {
    return await strictCommand(args);
  } catch (e) {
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

module.exports = { enabled, PREFIX, strictCommand, encode, decode, keyHash, getVersioned, setVersioned, bumpVersion, hashGetMany, hashSetMany };
