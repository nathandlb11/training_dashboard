'use strict';

/**
 * Athlète sélectionné, partagé entre les pages Dashboard et Calendrier.
 *
 * Ordre de priorité : ?athleteId= dans l'URL, puis le cookie `athleteId` (posé par le sélecteur de
 * la barre de navigation), puis le compte principal ('0'). Le serveur rend ainsi directement la page
 * du bon athlète, au lieu de rendre l'athlète par défaut puis de basculer côté client après coup
 * (ce qui provoquait des affichages mélangeant deux personnes lors du passage d'une page à l'autre).
 */
const ATHLETE_COOKIE = 'athleteId';

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    if (pair.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function requestedAthleteId(req) {
  if (req.query.athleteId) return String(req.query.athleteId);
  return readCookie(req, ATHLETE_COOKIE) || '0';
}

/** Ramène l'id demandé à un athlète réellement accessible (sinon compte principal). */
function resolveAthleteId(req, athletes) {
  const id = requestedAthleteId(req);
  if (!Array.isArray(athletes) || !athletes.length) return id;
  return athletes.some((a) => String(a.id) === id) ? id : String(athletes[0].id);
}

module.exports = { ATHLETE_COOKIE, requestedAthleteId, resolveAthleteId };
