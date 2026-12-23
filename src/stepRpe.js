'use strict';

/**
 * Étapes pilotées au RPE (« Course RPE 2-3 25m »). Intervals.icu n'a pas de cible RPE : elle n'existe que
 * dans le texte de l'étape. Paliers choisis par Nathan, mêmes couleurs que les zones habituelles :
 * RPE 1 vert (« Très facile », part de l'EF), 2-3 EF, 4-5 zone grise, 6-7 sub-seuil, 8-10 VO2.
 */

const RPE_BOUNDS = ['RPE 2–3', 'RPE 4–5', 'RPE 6–7', 'RPE 8–10'];

// La 2e borne ne doit pas avaler la durée qui suit : « RPE 5 - 10m » = RPE 5 pendant 10 min.
const NOT_A_DURATION = '(?!\\d|[.,]\\d|\\s*(?:h\\d*|m\\d*s?|min|mn|mins|s|sec|km)\\b|\\s*[%:])';
const RPE_RE = new RegExp(`\\bRPE\\s*:?\\s*(\\d+(?:[.,]\\d+)?)(?:\\s*(?:-|–|—|à)\\s*(\\d+(?:[.,]\\d+)?)${NOT_A_DURATION})?`, 'i');

/** « … RPE 2-3 … » -> { lo: 2, hi: 3 } ; null sans RPE lisible entre 1 et 10. */
function parseRpe(text) {
  const m = RPE_RE.exec(String(text || ''));
  if (!m) return null;
  const a = Number(m[1].replace(',', '.'));
  const b = m[2] != null ? Number(m[2].replace(',', '.')) : a;
  if (![a, b].every((v) => v >= 1 && v <= 10)) return null;
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

/** Palier d'après le milieu de la plage ; à cheval sur deux couleurs (1-2, 3-4…), la plus facile. */
function rpeBucket({ lo, hi }) {
  const mid = (lo + hi) / 2;
  if (mid < 2) return { bucket: 0, veryEasy: true };
  return { bucket: mid < 4 ? 0 : mid < 6 ? 1 : mid < 8 ? 2 : 3, veryEasy: false };
}

function rpeLabel({ lo, hi }) {
  const f = (v) => String(v).replace('.', ',');
  return lo === hi ? `RPE ${f(lo)}` : `RPE ${f(lo)}–${f(hi)}`;
}

module.exports = { RPE_BOUNDS, parseRpe, rpeBucket, rpeLabel };
