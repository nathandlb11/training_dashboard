'use strict';

/**
 * Tours enregistrés par la montre, lus dans le fichier FIT d'origine d'une activité.
 *
 * Intervals.icu recalcule durée et distance de chaque tour sur son flux à la seconde, avec des bords
 * décalés d'une seconde environ : sur 45 s, l'allure change de plusieurs s/km par rapport à la montre
 * (et à Strava, qui reprend les tours du fichier). Ce lecteur ne décode que les messages « lap » du
 * FIT ; les autres messages sont sautés. Format : https://developer.garmin.com/fit/protocol/
 */
const zlib = require('zlib');

const LAP_MESSAGE = 19;
const FIT_EPOCH_S = 631065600; // 31/12/1989 UTC, en secondes Unix

// Champs du message « lap » : numéro -> [nom, diviseur].
const LAP_FIELDS = {
  2: ['start', 1],
  7: ['elapsedS', 1000],
  8: ['timerS', 1000],
  9: ['distanceM', 100],
};

/** Entier non signé d'un champ de 4 octets, ou null si absent ou invalide (0xFFFFFFFF). */
function readUint32(buf, pos, size, little) {
  if (size !== 4) return null;
  const v = little ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos);
  return v === 0xffffffff ? null : v;
}

/**
 * Tours d'un fichier FIT (Buffer, compressé en gzip ou non), dans l'ordre :
 * [{ start (s Unix), elapsedS, timerS, distanceM }]. [] si ce n'est pas un FIT lisible.
 */
function parseFitLaps(input) {
  try {
    let buf = Buffer.from(input);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    if (buf.length < 14 || buf.toString('latin1', 8, 12) !== '.FIT') return [];
    const end = Math.min(buf.length, buf[0] + buf.readUInt32LE(4));
    const defs = {};
    const laps = [];
    let pos = buf[0];
    while (pos < end) {
      const header = buf[pos++];
      const compressed = (header & 0x80) !== 0; // en-tête à horodatage compressé
      const local = compressed ? (header >> 5) & 0x03 : header & 0x0f;
      if (!compressed && header & 0x40) {
        const little = buf[pos + 1] === 0;
        const global = little ? buf.readUInt16LE(pos + 2) : buf.readUInt16BE(pos + 2);
        const count = buf[pos + 4];
        pos += 5;
        const fields = [];
        let size = 0;
        for (let i = 0; i < count; i++, pos += 3) {
          fields.push({ num: buf[pos], offset: size, size: buf[pos + 1] });
          size += buf[pos + 1];
        }
        if (header & 0x20) { // champs développeur : seule leur taille compte
          const devCount = buf[pos++];
          for (let i = 0; i < devCount; i++, pos += 3) size += buf[pos + 1];
        }
        defs[local] = { global, little, fields, size };
        continue;
      }
      const def = defs[local];
      if (!def) return [];
      if (def.global === LAP_MESSAGE) {
        const lap = {};
        for (const f of def.fields) {
          const known = LAP_FIELDS[f.num];
          if (!known) continue;
          const v = readUint32(buf, pos + f.offset, f.size, def.little);
          if (v != null) lap[known[0]] = known[0] === 'start' ? v + FIT_EPOCH_S : v / known[1];
        }
        laps.push(lap);
      }
      pos += def.size;
    }
    return laps
      .filter((l) => l.start > 0 && l.timerS > 0 && l.distanceM >= 0)
      .sort((a, b) => a.start - b.start);
  } catch (e) {
    return []; // fichier tronqué ou autre format (GPX, TCX)
  }
}

module.exports = { parseFitLaps };
