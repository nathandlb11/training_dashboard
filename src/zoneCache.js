'use strict';

/**
 * Cache persistant (fichier JSON dans le dossier temporaire du système) des temps par zone calculés
 * pour chaque activité à partir de ses flux. Ces résultats ne changent pas tant que la référence
 * (seuil, FTP) reste la même — elle fait partie de la clé —, mais coûtent 1 à 2 appels Intervals.icu
 * par activité : sans ce cache, chaque redémarrage du serveur refaisait ~200 appels (≈ 13 s).
 * La clé API n'est jamais écrite sur le disque : seule une empreinte (SHA-256 tronqué) l'est.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(os.tmpdir(), 'training-dashboard-zone-cache.json');
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 5000;
const SAVE_DELAY_MS = 2000;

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

/** Clé de cache : empreinte de la clé API + éléments décrivant le calcul. */
function cacheKey(apiKey, ...parts) {
  return [keyHash(apiKey), ...parts].join('|');
}

function get(key) {
  const e = load()[key];
  if (!e || Date.now() - e.at >= TTL_MS) return undefined;
  return e.value;
}

function set(key, value) {
  load()[key] = { at: Date.now(), value };
  scheduleSave();
}

module.exports = { cacheKey, get, set };
