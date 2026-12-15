'use strict';

/**
 * Bibliothèque de parcours, une par athlète (identifiant Intervals.icu). Contrairement au cache, ces
 * données sont permanentes et toute erreur d'écriture est remontée.
 *
 * Stockage : Redis s'il est configuré (voir sharedCache.js), sinon un fichier par athlète dans data/
 * (hors git). Sur Vercel le disque est éphémère : sans Redis, la bibliothèque est indisponible.
 * Les tracés sont séparés des fiches : la liste s'affiche sans les télécharger.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cache = require('./sharedCache');
const { fetchAthleteProfile } = require('./intervalsApi');
const { measure } = require('./routeCalc');

const DATA_DIR = path.join(__dirname, '..', 'data', 'routes');
const REDIS_TIMEOUT_MS = 8000;
const MAX_ROUTES = 200;
const MAX_POINTS = 10000;
const MAX_NAME = 120;
const SPORTS = ['ride', 'run', 'trail'];
const SOURCES = ['generated', 'import'];

const fail = (status, message) => Object.assign(new Error(message), { status });

// ── Stockage : mêmes opérations sur Redis ou sur fichier ─────────────────────────────────────
const redisStore = (athlete) => {
  const run = async (...args) => {
    try {
      return await cache.strictCommand(args, REDIS_TIMEOUT_MS);
    } catch (e) {
      console.error('[routeLibrary]', args[0], e.message);
      throw fail(502, 'La bibliothèque ne répond pas. Réessaie dans un moment.');
    }
  };
  const key = (kind) => `${cache.PREFIX}routes:${kind}:${athlete}`;
  return {
    async list() {
      return ((await run('HVALS', key('meta'))) || []).map((s) => JSON.parse(s));
    },
    async get(id) {
      const [meta, track] = await Promise.all([run('HGET', key('meta'), id), run('HGET', key('track'), id)]);
      return meta && track ? { meta: JSON.parse(meta), track } : null;
    },
    // Le tracé d'abord : jamais de fiche sans tracé.
    async add(meta, track) {
      await run('HSET', key('track'), meta.id, track);
      await run('HSET', key('meta'), meta.id, JSON.stringify(meta));
    },
    async remove(id) {
      const removed = await run('HDEL', key('meta'), id);
      await run('HDEL', key('track'), id);
      return removed > 0;
    },
  };
};

const fileStore = (athlete) => {
  const file = path.join(DATA_DIR, `${athlete}.json`);
  const read = () => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
    return JSON.parse(text); // fichier abîmé : erreur, plutôt que d'écraser la bibliothèque
  };
  const write = (all) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
    fs.renameSync(`${file}.tmp`, file);
  };
  return {
    list: async () => Object.values(read()).map((x) => x.meta),
    get: async (id) => read()[id] || null,
    add: async (meta, track) => write({ ...read(), [meta.id]: { meta, track } }),
    async remove(id) {
      const all = read();
      if (!all[id]) return false;
      delete all[id];
      write(all);
      return true;
    },
  };
};

/** Bibliothèque de l'athlète. La lecture de son profil vérifie aussi que le compte y a accès. */
async function storeFor(apiKey, athleteId) {
  if (!cache.enabled() && process.env.VERCEL) {
    throw fail(503, 'Bibliothèque indisponible : aucune base Redis configurée (voir README).');
  }
  const profile = await fetchAthleteProfile(apiKey, athleteId).catch((e) => {
    console.error('[routeLibrary]', e.message);
    throw fail(502, "Bibliothèque indisponible : le profil de l'athlète n'a pas pu être lu sur Intervals.icu.");
  });
  const id = String((profile && profile.id) || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw fail(502, 'Athlète introuvable sur Intervals.icu.');
  return cache.enabled() ? redisStore(id) : fileStore(id);
}

// ── Tracé compact : écarts entiers successifs (1e-6 degré, 0,1 m), compressés ────────────────
function packTrack(coords) {
  const out = [];
  let [x, y, z] = [0, 0, 0];
  for (const [lng, lat, ele] of coords) {
    const [nx, ny] = [Math.round(lng * 1e6), Math.round(lat * 1e6)];
    const known = Number.isFinite(ele);
    const nz = known ? Math.round(ele * 10) : z;
    out.push(nx - x, ny - y, known ? nz - z : null);
    [x, y, z] = [nx, ny, nz];
  }
  return cache.encode(out);
}
function unpackTrack(text) {
  const flat = cache.decode(text);
  if (!Array.isArray(flat)) throw fail(500, 'Tracé illisible.');
  const coords = [];
  let [x, y, z] = [0, 0, 0];
  for (let i = 0; i < flat.length; i += 3) {
    x += flat[i];
    y += flat[i + 1];
    z += flat[i + 2] || 0;
    coords.push(flat[i + 2] === null ? [x / 1e6, y / 1e6] : [x / 1e6, y / 1e6, z / 10]);
  }
  return coords;
}

const isPoint = (p) => Array.isArray(p)
  && Number.isFinite(p[0]) && Math.abs(p[0]) <= 180
  && Number.isFinite(p[1]) && Math.abs(p[1]) <= 90
  && (p[2] == null || (Number.isFinite(p[2]) && Math.abs(p[2]) < 10000));

async function listRoutes(apiKey, athleteId) {
  const list = await (await storeFor(apiKey, athleteId)).list();
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function saveRoute(apiKey, athleteId, { name, sport, source, coords } = {}) {
  const label = String(name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  if (!label) throw fail(400, 'Donne un nom au parcours.');
  if (!SPORTS.includes(sport)) throw fail(400, 'Sport inconnu.');
  if (!Array.isArray(coords) || coords.length < 2 || coords.length > MAX_POINTS || !coords.every(isPoint)) throw fail(400, 'Tracé invalide.');
  const store = await storeFor(apiKey, athleteId);
  if ((await store.list()).length >= MAX_ROUTES) throw fail(409, `Bibliothèque pleine (${MAX_ROUTES} parcours) : supprimes-en un.`);
  const { dist, ascent } = measure(coords);
  const meta = {
    id: crypto.randomUUID(),
    name: label,
    sport,
    source: SOURCES.includes(source) ? source : 'generated',
    createdAt: new Date().toISOString(),
    dist: Math.round(dist),
    ascent: coords.some((c) => Number.isFinite(c[2])) ? Math.round(ascent) : null,
  };
  await store.add(meta, packTrack(coords));
  return meta;
}

async function getRoute(apiKey, athleteId, id) {
  const found = await (await storeFor(apiKey, athleteId)).get(id);
  if (!found) throw fail(404, 'Parcours introuvable : il a peut-être été supprimé.');
  return { ...found.meta, coords: unpackTrack(found.track) };
}

async function deleteRoute(apiKey, athleteId, id) {
  if (!(await (await storeFor(apiKey, athleteId)).remove(id))) throw fail(404, 'Parcours introuvable : il a peut-être déjà été supprimé.');
}

module.exports = { listRoutes, saveRoute, getRoute, deleteRoute, packTrack, unpackTrack };
