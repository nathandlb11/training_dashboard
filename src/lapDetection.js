'use strict';

/**
 * Tours recalculés depuis les flux d'une activité, indépendamment des tours de la montre.
 *
 * Les tours envoyés par Intervals.icu suivent souvent les tours auto de la montre (1 km pendant
 * l'échauffement, tour de récup coupé en deux…) et ne tombent pas en face des étapes prévues. Quand
 * c'est le cas, on redécoupe la sortie à partir du flux d'allure (VAP si disponible) ou de puissance :
 * chaque étape de travail prévue est cherchée comme un bloc continu au-dessus d'un seuil tiré de sa
 * cible ; les portions entre deux blocs deviennent échauffement, récupérations et retour au calme.
 * Les tours produits ont le format des icu_intervals d'Intervals.icu (même suite de traitements).
 */

const MIN_MOVING_SPEED = 0.5; // m/s : en dessous, arrêt
const MAX_SAMPLE_GAP_S = 10; // trou d'enregistrement (pause auto) : non compté
const SMOOTH_S = 15; // lissage (moyenne glissante centrée, en échantillons ~ secondes)
const MERGE_GAP_S = 20; // deux blocs séparés de moins de 20 s ne font qu'un (GPS bruité)
const THRESHOLD_FACTOR = { speed: 0.93, watts: 0.9 }; // seuil de détection : × borne basse de la cible
const HILLY_GAIN_M_PER_KM = 15; // sortie vallonnée : détection sur la VAP plutôt que l'allure

/** Cibles valides envoyées par le client : [{ secs, lo, hi, unit }]. */
function sanitizeTargets(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch (e) {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 60)
    .map((t) => (Array.isArray(t) ? { secs: t[0], lo: t[1], hi: t[2], unit: t[3] } : t))
    .filter((t) => t && Number(t.secs) > 0 && Number(t.lo) > 0 && (t.unit === 'speed' || t.unit === 'watts'))
    .map((t) => ({ secs: Number(t.secs), lo: Number(t.lo), hi: Number(t.hi) > 0 ? Number(t.hi) : null, unit: t.unit }));
}

const targetMid = (t) => (t.hi != null ? (t.lo + t.hi) / 2 : t.lo);

/**
 * Les tours d'Intervals.icu tombent-ils en face des étapes prévues ? Oui si chaque étape trouve,
 * dans l'ordre, un tour de durée proche (±15 %) et d'intensité proche de sa cible (±10 %).
 */
function intervalsFitTargets(intervals, targets) {
  const laps = (Array.isArray(intervals) ? intervals : []).filter((iv) => Number(iv.moving_time) > 0);
  let k = 0;
  for (const t of targets) {
    let found = false;
    while (k < laps.length) {
      const iv = laps[k++];
      const ratio = Number(iv.moving_time) / t.secs;
      const v = t.unit === 'watts' ? Number(iv.average_watts) : Number(iv.gap) > 0 ? Number(iv.gap) : Number(iv.average_speed);
      if (ratio >= 0.85 && ratio <= 1.15 && v > 0 && Math.abs(v / targetMid(t) - 1) <= 0.1) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

const WATCH_LAP_TOLERANCE_S = 3; // écart admis entre les bords d'un tour Intervals.icu et de la montre

/**
 * Durée, distance et allure des tours d'Intervals.icu remplacées par celles de la montre (voir
 * fitLaps.js) quand les deux tours ont les mêmes bords. Intervals.icu recalcule ses tours sur un flux
 * à la seconde, bords décalés : l'allure d'une répétition courte s'écarte de celle de la montre.
 * Un tour modifié dans Intervals.icu, sans équivalent sur la montre, reste tel quel.
 */
function applyWatchLaps(intervals, watchLaps) {
  if (!Array.isArray(watchLaps) || !watchLaps.length) return intervals;
  const t0 = watchLaps[0].start;
  const near = (a, b) => Math.abs(a - b) <= WATCH_LAP_TOLERANCE_S;
  return intervals.map((iv) => {
    if (!Number.isFinite(iv.start_time) || !Number.isFinite(iv.end_time)) return iv;
    const lap = watchLaps.find((l) => near(l.start - t0, iv.start_time) && near(l.start - t0 + (l.elapsedS || l.timerS), iv.end_time));
    if (!lap || !(lap.distanceM > 0)) return iv;
    return { ...iv, moving_time: lap.timerS, distance: lap.distanceM, average_speed: lap.distanceM / lap.timerS };
  });
}

/** Tours auto de la montre : au moins 2 tours d'un nombre rond de km (±1,5 %). */
function hasAutoLaps(intervals) {
  const round = (Array.isArray(intervals) ? intervals : []).filter((iv) => {
    const km = Number(iv.distance) / 1000;
    return km >= 0.9 && Math.abs(km - Math.round(km)) <= 0.015 * Math.round(km);
  });
  return round.length >= 2;
}

function smooth(values, n, half) {
  const out = new Float64Array(n);
  let sum = 0;
  let cnt = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < n; i++) {
    while (hi < Math.min(n - 1, i + half)) {
      hi++;
      const v = Number(values[hi]);
      if (Number.isFinite(v)) {
        sum += v;
        cnt++;
      }
    }
    while (lo < i - half) {
      const v = Number(values[lo]);
      if (Number.isFinite(v)) {
        sum -= v;
        cnt--;
      }
      lo++;
    }
    out[i] = cnt ? sum / cnt : 0;
  }
  return out;
}

/** Tour au format icu_intervals, calculé sur les échantillons [a, b] des flux. */
function lapFromStreams(st, a, b, type) {
  const { time, velocity_smooth: speed } = st;
  const dist = Array.isArray(st.distance) ? st.distance : null;
  const alt = Array.isArray(st.altitude) ? st.altitude : null;
  let moving = 0;
  let d = 0;
  let gain = 0;
  let gapSum = 0;
  let gapT = 0;
  let wSum = 0;
  let wT = 0;
  let hrSum = 0;
  let hrT = 0;
  let hrMax = null;
  for (let i = a + 1; i <= b; i++) {
    const dt = time[i] - time[i - 1];
    if (!(dt > 0) || dt > MAX_SAMPLE_GAP_S) continue;
    if (alt && Number.isFinite(alt[i]) && Number.isFinite(alt[i - 1]) && alt[i] > alt[i - 1]) gain += alt[i] - alt[i - 1];
    const hr = st.heartrate ? Number(st.heartrate[i]) : NaN;
    if (hr > 0) {
      hrSum += hr * dt;
      hrT += dt;
      hrMax = hrMax == null ? hr : Math.max(hrMax, hr);
    }
    if (!(Number(speed[i]) >= MIN_MOVING_SPEED) && !(st.watts && Number(st.watts[i]) > 0)) continue;
    moving += dt;
    d += dist ? Math.max(0, (dist[i] || 0) - (dist[i - 1] || 0)) : Number(speed[i]) * dt;
    const g = st.ga_velocity ? Number(st.ga_velocity[i]) : NaN;
    if (g > 0) {
      gapSum += g * dt;
      gapT += dt;
    }
    const w = st.watts ? Number(st.watts[i]) : NaN;
    if (Number.isFinite(w)) {
      wSum += w * dt;
      wT += dt;
    }
  }
  const netAlt = alt && Number.isFinite(alt[b]) && Number.isFinite(alt[a]) ? alt[b] - alt[a] : 0;
  return {
    type,
    start_index: a,
    end_index: b,
    moving_time: Math.round(moving),
    distance: d,
    average_speed: moving > 0 ? d / moving : null,
    gap: gapT > 0 ? gapSum / gapT : null,
    average_watts: wT > 0 ? wSum / wT : null,
    average_heartrate: hrT > 0 ? hrSum / hrT : null,
    max_heartrate: hrMax,
    total_elevation_gain: Math.round(gain),
    average_gradient: d > 0 ? netAlt / d : 0,
    recomputed: true,
  };
}

/**
 * Redécoupe une sortie en tours d'après les étapes de travail prévues (`targets`, dans l'ordre).
 * Renvoie une liste au format icu_intervals (WARMUP / WORK / REST / COOLDOWN) ou null si les
 * étapes n'ont pas toutes été retrouvées.
 */
function detectEffortLaps(st, targets) {
  if (!st || !Array.isArray(st.time) || !Array.isArray(st.velocity_smooth) || !targets.length) return null;
  const n = Math.min(st.time.length, st.velocity_smooth.length);
  const unit = targets[0].unit;
  // Allure réelle (celle des cibles) ; VAP seulement sur une sortie vallonnée dans son ensemble, où
  // l'allure brute ferait rater les répétitions en côte. Sur le plat, la VAP d'Intervals.icu peut
  // s'écarter de l'allure et faire passer un échauffement pour une répétition.
  let raw = st.velocity_smooth;
  if (unit === 'watts') raw = st.watts;
  else if (Array.isArray(st.ga_velocity) && st.ga_velocity.some((v) => v > 0) && gainPerKm(st, n) > HILLY_GAIN_M_PER_KM) raw = st.ga_velocity;
  if (!Array.isArray(raw)) return null;
  const sm = smooth(raw, n, Math.floor(SMOOTH_S / 2));
  const fine = smooth(raw, n, 2); // lissage léger (5 s) pour caler les bords des blocs

  const efforts = [];
  let from = 0;
  for (const t of targets) {
    const thr = t.lo * THRESHOLD_FACTOR[t.unit];
    // Premier bloc (après le précédent) au-dessus du seuil et d'au moins la moitié de la durée prévue.
    let found = null;
    let i = from;
    while (i < n && !found) {
      while (i < n && !(sm[i] >= thr)) i++;
      if (i >= n) break;
      const start = i;
      let end = i;
      let below = 0;
      for (let j = i + 1; j < n; j++) {
        if (sm[j] >= thr) {
          end = j;
          below = 0;
        } else if ((below += Math.max(0, st.time[j] - st.time[j - 1])) > MERGE_GAP_S) break;
      }
      const dur = st.time[end] - st.time[start];
      if (dur >= 0.5 * t.secs && dur <= 1.6 * t.secs) found = [start, end];
      else if (dur > 1.6 * t.secs) found = [start, Math.min(end, indexAfter(st.time, start, t.secs))]; // bloc continu plus long : on garde la durée prévue
      i = end + 1;
    }
    if (!found) return null;
    // Bords recalés sur le flux peu lissé : le lissage de 15 s rogne quelques secondes de chaque côté.
    let [a, b] = found;
    while (a > from && fine[a - 1] >= thr) a--;
    while (a < b && fine[a] < thr) a++;
    while (b < n - 1 && fine[b + 1] >= thr) b++;
    while (b > a && fine[b] < thr) b--;
    found = [a, b];
    efforts.push(found);
    from = found[1] + 1;
  }

  const laps = [];
  let cursor = 0;
  efforts.forEach(([a, b], k) => {
    if (a - cursor > 1) laps.push(lapFromStreams(st, cursor, a, k === 0 ? 'WARMUP' : 'REST'));
    laps.push(lapFromStreams(st, a, b, 'WORK'));
    cursor = b;
  });
  if (n - 1 - cursor > 1) laps.push(lapFromStreams(st, cursor, n - 1, 'COOLDOWN'));
  return laps.filter((l) => l.moving_time > 0);
}

/** D+ par km de la sortie (flux altitude et distance), 0 si inconnu. */
function gainPerKm(st, n) {
  const alt = st.altitude;
  const dist = st.distance;
  if (!Array.isArray(alt) || !Array.isArray(dist) || !(dist[n - 1] > 0)) return 0;
  let gain = 0;
  for (let i = 1; i < n; i++) if (Number.isFinite(alt[i]) && Number.isFinite(alt[i - 1]) && alt[i] > alt[i - 1]) gain += alt[i] - alt[i - 1];
  return gain / (dist[n - 1] / 1000);
}

/** Indice du premier échantillon `secs` secondes après `start`. */
function indexAfter(time, start, secs) {
  let j = start;
  while (j < time.length - 1 && time[j] - time[start] < secs) j++;
  return j;
}

/** Le tour `iv` d'Intervals.icu correspond-il à l'étape `t` : durée ±15 %, intensité ±10 % du milieu de
 * la cible. CAP : allure ou VAP, l'une des deux suffit (la VAP d'Intervals.icu est bruitée sur une
 * répétition courte, même à plat ; l'allure seule raterait une répétition en côte). */
function lapMatchesTarget(iv, t) {
  const ratio = Number(iv.moving_time) / t.secs;
  const values = t.unit === 'watts' ? [iv.average_watts] : [iv.average_speed, iv.gap];
  return ratio >= 0.85 && ratio <= 1.15 && values.some((v) => Number(v) > 0 && Math.abs(Number(v) / targetMid(t) - 1) <= 0.1);
}

/** Fusionne des tours Intervals.icu consécutifs en un seul (moyennes pondérées par le temps). */
function mergeLaps(group, type) {
  let moving = 0, dist = 0, gain = 0, slope = 0, sp = 0, gap = 0, gapT = 0, w = 0, wT = 0, hr = 0, hrT = 0, hrMax = null;
  for (const iv of group) {
    const t = Number(iv.moving_time) || 0;
    const d = Number(iv.distance) || 0;
    moving += t;
    dist += d;
    gain += Number(iv.total_elevation_gain) || 0;
    slope += (Number(iv.average_gradient) || 0) * d;
    if (Number(iv.gap) > 0) { gap += iv.gap * t; gapT += t; }
    if (Number.isFinite(Number(iv.average_watts)) && iv.average_watts != null) { w += iv.average_watts * t; wT += t; }
    if (Number(iv.average_heartrate) > 0) { hr += iv.average_heartrate * t; hrT += t; }
    if (Number(iv.max_heartrate) > 0) hrMax = hrMax == null ? iv.max_heartrate : Math.max(hrMax, iv.max_heartrate);
    sp += d;
  }
  const idx = group.map((iv) => [iv.start_index, iv.end_index]).filter(([a, b]) => Number.isInteger(a) && Number.isInteger(b));
  return {
    type,
    ...(idx.length ? { start_index: Math.min(...idx.map((x) => x[0])), end_index: Math.max(...idx.map((x) => x[1])) } : {}),
    moving_time: moving,
    distance: dist,
    average_speed: moving > 0 ? sp / moving : null,
    gap: gapT > 0 ? gap / gapT : null,
    average_watts: wT > 0 ? w / wT : null,
    average_heartrate: hrT > 0 ? hr / hrT : null,
    max_heartrate: hrMax,
    total_elevation_gain: gain,
    average_gradient: dist > 0 ? slope / dist : 0,
    recomputed: true,
  };
}

/**
 * Tours d'Intervals.icu regroupés autour des répétitions : chaque étape prévue est cherchée, dans
 * l'ordre, parmi les tours (lapMatchesTarget) ; ce qui précède la 1re devient un seul échauffement,
 * ce qui sépare deux répétitions une seule récup, ce qui suit la dernière un seul retour au calme
 * (tours auto au km fusionnés). null si une étape n'a pas de tour correspondant.
 */
function lapsAroundAnchors(intervals, targets) {
  const laps = (Array.isArray(intervals) ? intervals : []).filter((iv) => Number(iv.moving_time) > 0);
  const anchors = [];
  let k = 0;
  for (const t of targets) {
    while (k < laps.length && !lapMatchesTarget(laps[k], t)) k++;
    if (k >= laps.length) return null;
    anchors.push(k++);
  }
  const out = [];
  let prev = -1;
  anchors.forEach((a, i) => {
    const between = laps.slice(prev + 1, a);
    if (between.length) out.push(mergeLaps(between, i === 0 ? 'WARMUP' : 'REST'));
    out.push({ ...laps[a], type: 'WORK' });
    prev = a;
  });
  const after = laps.slice(prev + 1);
  if (after.length) out.push(mergeLaps(after, 'COOLDOWN'));
  return out;
}

/**
 * Tours d'une séance planifiée, indépendants du découpage de la montre : d'abord les tours
 * d'Intervals.icu regroupés autour des répétitions reconnues, sinon détection dans le flux.
 * `getStreams` : fonction async qui charge les flux (appelée seulement si besoin).
 * Renvoie { laps, source: 'recalcules' | 'echec-detection' | 'flux-indisponible' }.
 */
async function rebuildLaps(intervals, targets, getStreams) {
  const anchored = lapsAroundAnchors(intervals, targets);
  if (anchored) return { laps: anchored, source: 'recalcules' };
  let st;
  try {
    st = await getStreams();
  } catch (e) {
    return { laps: null, source: 'flux-indisponible' };
  }
  const detected = detectEffortLaps(st, targets);
  return detected && detected.length ? { laps: detected, source: 'recalcules' } : { laps: null, source: 'echec-detection' };
}

/**
 * Découpe les échantillons [a, b] en tours de 1 km (le reste forme le dernier tour), au format
 * icu_intervals. Une portion de 1 km ou moins reste un seul tour.
 */
function splitByKm(st, a, b, type) {
  const n = Math.min(st.time.length, st.velocity_smooth.length);
  b = Math.min(b, n - 1);
  if (!(b > a)) return [];
  const dist = Array.isArray(st.distance) ? st.distance : null;
  const cum = (i) => (dist ? Number(dist[i]) || 0 : null);
  // Distance cumulée faute de flux distance : intégrale de la vitesse.
  let acc = null;
  if (!dist) {
    acc = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const dt = st.time[i] - st.time[i - 1];
      const v = Number(st.velocity_smooth[i]);
      acc[i] = acc[i - 1] + (dt > 0 && dt <= MAX_SAMPLE_GAP_S && v > 0 ? v * dt : 0);
    }
  }
  const at = (i) => (dist ? cum(i) : acc[i]);
  const out = [];
  let start = a;
  let next = at(a) + 1000;
  for (let i = a + 1; i <= b; i++) {
    if (at(i) >= next && at(b) - at(i) > 200) { // reste de moins de 200 m : rattaché au dernier km
      out.push(lapFromStreams(st, start, i, type));
      start = i;
      next += 1000;
    }
  }
  out.push(lapFromStreams(st, start, b, type));
  return out.filter((l) => l.moving_time > 0);
}

/**
 * Tours affichés dans l'analyse de séance : les portions hors répétitions (échauffement, récups,
 * retour au calme) de plus de 1 km redécoupées au km (choix de Nathan). Sans indices de flux, la
 * portion reste un seul tour.
 */
function splitLongRestLaps(st, laps) {
  if (!st || !Array.isArray(st.time) || !Array.isArray(st.velocity_smooth)) return laps;
  const out = [];
  for (const l of laps) {
    const long = l.type !== 'WORK' && Number(l.distance) > 1000 && Number.isInteger(l.start_index) && Number.isInteger(l.end_index);
    if (long) out.push(...splitByKm(st, l.start_index, l.end_index, l.type));
    else out.push(l);
  }
  return out;
}

module.exports = { applyWatchLaps, sanitizeTargets, intervalsFitTargets, hasAutoLaps, detectEffortLaps, lapsAroundAnchors, rebuildLaps, splitByKm, splitLongRestLaps };
