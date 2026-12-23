'use strict';

/**
 * Préférences propres à CAP, une fiche par athlète (Intervals.icu n'a pas de champ pour elles).
 * Même stockage que les comptes : table Redis durable en ligne, data/athlete-prefs.json en local.
 *
 *  - hrSensor : l'athlète a un capteur cardio fiable ; sa FC peut alors ajuster les chronos prédits.
 */
const fs = require('fs');
const path = require('path');
const cache = require('./sharedCache');

const FILE = path.join(process.env.ACCOUNTS_DIR || path.join(__dirname, '..', 'data'), 'athlete-prefs.json');
const KEY = `${cache.PREFIX}athlete-prefs`;
const TIMEOUT_MS = 5000;
const DEFAULTS = { hrSensor: false };

const available = () => cache.durable() || !process.env.VERCEL;

/** Identifiant Intervals.icu de la fiche : le compte principal ('0') a aussi un identifiant i123. */
const prefsId = (profile, athleteId) => String((profile && profile.id) || athleteId || '0');

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e; // fichier abîmé : erreur, plutôt que d'écraser les préférences
  }
}

async function getPrefs(id) {
  if (!available()) return { ...DEFAULTS };
  const saved = cache.durable()
    ? JSON.parse((await cache.strictCommand(['HGET', KEY, id], TIMEOUT_MS)) || '{}')
    : readFile()[id];
  return { ...DEFAULTS, ...saved };
}

async function savePrefs(id, patch) {
  if (!available()) throw new Error('Relie une base Upstash au projet Vercel pour garder cette préférence (voir README).');
  const next = { ...(await getPrefs(id)), ...patch };
  if (cache.durable()) await cache.strictCommand(['HSET', KEY, id, JSON.stringify(next)], TIMEOUT_MS);
  else {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify({ ...readFile(), [id]: next }, null, 2), { mode: 0o600 });
    fs.renameSync(`${FILE}.tmp`, FILE);
  }
  return next;
}

module.exports = { prefsId, getPrefs, savePrefs };
