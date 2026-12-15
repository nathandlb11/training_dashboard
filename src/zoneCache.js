'use strict';

/**
 * Cache persistant (fichier JSON dans le dossier temporaire du système) des temps par zone calculés
 * pour chaque activité à partir de ses flux. Ces résultats ne changent pas tant que la référence
 * (seuil, FTP) reste la même — elle fait partie de la clé —, mais coûtent 1 à 2 appels Intervals.icu
 * par activité : sans ce cache, chaque redémarrage du serveur refaisait ~200 appels (≈ 13 s).
 * Sert aussi aux traces GPS simplifiées de l'onglet Carte (heatmapData.js).
 * La clé API n'est jamais écrite sur le disque : seule une empreinte (SHA-256 tronqué) l'est.
 *
 * Deux niveaux : ce fichier (propre à l'instance, perdu sur Vercel à chaque démarrage à froid) et le
 * cache partagé Redis (voir sharedCache.js), lu et écrit par lots : `prefetch` avant de calculer un lot
 * d'activités, `flush` après — une seule commande Redis par lot, quel que soit le nombre d'activités.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharedCache = require('./sharedCache');

const FILE = path.join(os.tmpdir(), 'training-dashboard-zone-cache.json');
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 5000;
const SAVE_DELAY_MS = 2000;
const SHARED_HASH = 'zones';
const SHARED_TTL_SEC = 90 * 24 * 60 * 60; // repoussé à chaque écriture : expire après 90 j sans usage

let store = null; // { [clé]: { at, value } }
let saveTimer = null;

function load() {
  if (store) return store;
  try {
    store = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch (e) {
    store = {};
  }
  return store;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const now = Date.now();
    const entries = Object.entries(store)
      .filter(([, e]) => e && now - e.at < TTL_MS)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_ENTRIES);
    store = Object.fromEntries(entries);
    fs.writeFile(FILE, JSON.stringify(store), () => {}); // échec d'écriture sans gravité : simple cache
  }, SAVE_DELAY_MS);
  if (saveTimer.unref) saveTimer.unref();
}

const keyHash = (apiKey) => crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);

const pendingShared = new Map(); // empreinte de clé API -> { clé: valeur } à écrire dans Redis

/** Clé de cache : empreinte de la clé API + éléments décrivant le calcul. */
function cacheKey(apiKey, ...parts) {
  return [keyHash(apiKey), ...parts].join('|');
}

function get(key) {
  const e = load()[key];
  if (!e || Date.now() - e.at >= TTL_MS) return undefined;
  return e.value;
}

/** Enregistre une valeur localement ; elle part dans Redis au prochain `flush(apiKey)`. */
function set(apiKey, key, value) {
  load()[key] = { at: Date.now(), value };
  scheduleSave();
  if (!sharedCache.enabled()) return;
  const h = keyHash(apiKey);
  const pending = pendingShared.get(h) || {};
  pending[key] = value;
  pendingShared.set(h, pending);
}

/** Charge depuis Redis (une commande) les clés absentes du cache local. */
async function prefetch(apiKey, keys) {
  if (!sharedCache.enabled()) return;
  const missing = [...new Set(keys)].filter((k) => get(k) === undefined);
  if (!missing.length) return;
  const values = await sharedCache.hashGetMany(apiKey, SHARED_HASH, missing);
  const now = Date.now();
  missing.forEach((k, i) => {
    if (values[i] !== undefined) load()[k] = { at: now, value: values[i] };
  });
}

/** Écrit dans Redis (une commande) les valeurs calculées depuis le dernier flush. */
async function flush(apiKey) {
  const h = keyHash(apiKey);
  const pending = pendingShared.get(h);
  if (!pending) return;
  pendingShared.delete(h);
  await sharedCache.hashSetMany(apiKey, SHARED_HASH, pending, SHARED_TTL_SEC);
}

module.exports = { cacheKey, get, set, prefetch, flush };
