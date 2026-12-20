/**
 * Calculs de paramétrage et de tests d'un athlète (allures, zones, seuils). Module UMD : utilisable
 * via require() côté serveur, ou en <script> classique côté navigateur (window.AthleteCalc).
 *
 * Unités : vitesses en m/s, allures en s/km, durées en secondes, distances en mètres.
 * Zones d'allure / puissance Intervals.icu : bornes HAUTES en % de la référence (vitesse seuil, FTP),
 * la dernière valant 999 (zone ouverte). Zones FC : bornes hautes en bpm, la dernière = FC max.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AthleteCalc = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Daniels & Gilbert (Oxygen Power, 1979) ────────────────────────────────
  /** Coût en O2 (ml/kg/min) d'une course à la vitesse v (m/min). */
  function vo2AtSpeed(vMmin) {
    return -4.6 + 0.182258 * vMmin + 0.000104 * vMmin * vMmin;
  }

  /** Fraction de VO2max soutenable pendant t minutes. */
  function fractionVo2maxAt(tMin) {
    return 0.8 + 0.1894393 * Math.exp(-0.012778 * tMin) + 0.2989558 * Math.exp(-0.1932605 * tMin);
  }

  /** Distances de course usuelles, pour les chronos prédits. */
  const STANDARD_RACES = [
    { label: '5 km', distanceM: 5000 },
    { label: '10 km', distanceM: 10000 },
    { label: 'Semi', distanceM: 21097.5 },
    { label: 'Marathon', distanceM: 42195 },
  ];

  /** Chronos prédits (s) sur les distances usuelles, ou sur `distances` (m), pour un VDOT donné. */
  function predictRaces(vdot, distances = STANDARD_RACES) {
    if (!(vdot > 0)) return [];
    return distances.map((r) => {
      const timeS = predictTimeS(vdot, r.distanceM);
      return { ...r, timeS, paceS: timeS ? timeS / (r.distanceM / 1000) : null };
    }).filter((r) => r.timeS);
  }

  /** VDOT d'une performance (distance en m, temps en s). Formule valable de ~3,5 min à ~4 h. */
  function vdotFromPerformance(distanceM, timeS) {
    if (!(distanceM > 0) || !(timeS > 0)) return null;
    const tMin = timeS / 60;
    return vo2AtSpeed(distanceM / tMin) / fractionVo2maxAt(tMin);
  }

  /** Vitesse (m/min) pour laquelle le coût en O2 vaut `vo2` (racine positive du polynôme). */
  function speedForVo2(vo2) {
    const a = 0.000104;
    const b = 0.182258;
    const c = -4.6 - vo2;
    return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
  }

  /** Vitesse seuil (m/s) : vitesse à 88 % du VDOT (méthode du calculateur adrun.be). */
  function thresholdSpeedFromVdot(vdot) {
    return vdot > 0 ? speedForVo2(0.88 * vdot) / 60 : null;
  }

  /** VMA (km/h) : vitesse dont le coût en O2 égale le VDOT (vVO2max de Daniels). */
  function vmaFromVdot(vdot) {
    return vdot > 0 ? (speedForVo2(vdot) * 60) / 1000 : null;
  }

  /** Temps (s) prédit sur `distanceM` pour un VDOT donné (recherche dichotomique). */
  function predictTimeS(vdot, distanceM) {
    if (!(vdot > 0) || !(distanceM > 0)) return null;
    let lo = 60;
    let hi = 6 * 3600;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      // Plus le temps est long, plus le VDOT de la performance est faible.
      if (vdotFromPerformance(distanceM, mid) > vdot) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  // ── Allures de répétition autour du seuil (méthode Bakken, via adrun.be) ──
  // Écart d'allure au seuil selon la durée de la répétition : négatif = plus rapide que le seuil.
  const BAKKEN_BANDS = [
    { label: '45 s – 1 min', minS: 45, maxS: 60, fromPct: -1, toPct: 1 },
    { label: '1 – 3 min', minS: 60, maxS: 180, fromPct: 1, toPct: 3 },
    { label: '3 – 5 min', minS: 180, maxS: 300, fromPct: 3, toPct: 6 },
    { label: '5 – 12 min', minS: 300, maxS: 720, fromPct: 6, toPct: 9 },
  ];

  /** Fourchettes d'allure (s/km) des répétitions pour une allure seuil donnée (s/km). */
  function bakkenRepPaces(thresholdPaceS) {
    return BAKKEN_BANDS.map((b) => ({
      ...b,
      fastPaceS: thresholdPaceS * (1 + b.fromPct / 100),
      slowPaceS: thresholdPaceS * (1 + b.toPct / 100),
    }));
  }

  // ── Zones prédéfinies ─────────────────────────────────────────────────────
  const PACE_ZONE_PRESETS = {
    intervals: {
      label: 'Intervals.icu (7 zones)',
      bounds: [77.5, 87.7, 94.3, 100, 103.4, 111.5, 999],
      names: ['Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5a', 'Zone 5b', 'Zone 5c'],
    },
    five: {
      label: '5 zones',
      bounds: [80, 90, 95, 100, 999],
      names: ['Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5'],
    },
    app: {
      label: "Modèle de l'appli (4 zones)",
      bounds: [75, 90, 101, 999],
      names: ['EF', 'Zone grise', 'Sub-seuil', 'VO2'],
    },
  };

  const POWER_ZONE_PRESETS = {
    coggan: {
      label: 'Coggan (7 zones)',
      bounds: [55, 75, 90, 105, 120, 150, 999],
      names: ['Active Recovery', 'Endurance', 'Tempo', 'Threshold', 'VO2 Max', 'Anaerobic', 'Neuromuscular'],
    },
    app: {
      label: "Modèle de l'appli (4 zones)",
      bounds: [75, 90, 100, 999],
      names: ['EF', 'Zone grise', 'Sub-seuil', 'VO2'],
    },
  };

  // Friel : bornes BASSES des zones 2..7 en % de la FC seuil (LTHR).
  const FRIEL_HR = {
    Run: [0.85, 0.9, 0.95, 1.0, 1.03, 1.06],
    Ride: [0.81, 0.9, 0.94, 1.0, 1.03, 1.06],
  };
  const FRIEL_HR_NAMES = ['Recovery', 'Aerobic', 'Tempo', 'SubThreshold', 'SuperThreshold', 'Aerobic Capacity', 'Anaerobic'];
  // % FC max : bornes HAUTES des zones 1..4 (la 5e va jusqu'à la FC max).
  const HRMAX_PCT = [0.6, 0.7, 0.8, 0.9];

  /** Zones FC de Friel (bornes hautes en bpm) à partir de la FC seuil et de la FC max. */
  function frielHrZones(lthr, maxHr, sport = 'Run') {
    if (!(lthr > 0)) return null;
    const lows = FRIEL_HR[sport === 'Ride' ? 'Ride' : 'Run'];
    const bounds = lows.map((p) => Math.round(lthr * p) - 1);
    const top = maxHr > bounds[bounds.length - 1] ? Math.round(maxHr) : Math.round(lthr * 1.1);
    return { bounds: [...bounds, top], names: FRIEL_HR_NAMES.slice() };
  }

  /** Zones FC en % de la FC max (5 zones). */
  function hrMaxZones(maxHr) {
    if (!(maxHr > 0)) return null;
    return {
      bounds: [...HRMAX_PCT.map((p) => Math.round(maxHr * p)), Math.round(maxHr)],
      names: ['Zone 1', 'Zone 2', 'Zone 3', 'Zone 4', 'Zone 5'],
    };
  }

  // ── Modèle à 4 zones utilisé par l'appli (graphiques, analyse des séances) ──
  // Bornes par défaut, utilisées seulement si l'athlète n'a pas de zones exploitables dans Intervals.icu.
  const APP_ZONES = {
    names: ['EF', 'Zone grise', 'Sub-seuil', 'VO2'],
    paceBounds: [75, 90, 101],
    powerBounds: [75, 90, 100],
  };

  /**
   * Bornes (% du seuil) des 4 zones de l'appli d'après les zones Intervals.icu de l'athlète
   * (`zones` : bornes hautes en %, la dernière ouverte à 999), calées sur le seuil :
   * Sub-seuil = la zone qui contient 100 %, Zone grise = celle juste en dessous, EF = toutes les
   * zones plus basses, VO2 = toutes les zones au-dessus. Ex. Coggan [55, 75, 90, 105, 120, 150, 999]
   * -> [75, 90, 105] ; modèle de l'appli [75, 90, 101, 999] -> [75, 90, 101].
   * Repli sur les bornes par défaut si les zones manquent ou ne permettent pas ce découpage.
   * Renvoie { bounds: [3], fromAthlete, groups: [[indices des zones Intervals.icu] × 4] | null }.
   */
  function appZoneBounds(zones, kind) {
    const fallback = kind === 'power' ? APP_ZONES.powerBounds : APP_ZONES.paceBounds;
    const z = Array.isArray(zones) ? zones.map(Number) : [];
    const ok = z.length >= 3 && z.every((b, i) => Number.isFinite(b) && (i === 0 || b > z[i - 1]));
    const t = ok ? z.findIndex((b) => b >= 100) : -1;
    if (t < 2 || z[t] >= 300) return { bounds: fallback.slice(), fromAthlete: false, groups: null };
    const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
    return {
      bounds: [z[t - 2], z[t - 1], z[t]],
      fromAthlete: true,
      groups: [range(0, t - 2), [t - 1], [t], range(t + 1, z.length - 1)],
    };
  }

  // ── Tests ─────────────────────────────────────────────────────────────────
  /** FTP (W) estimée d'un test de 20 min : 95 % de la puissance moyenne. */
  const ftpFrom20min = (avgW) => (avgW > 0 ? avgW * 0.95 : null);
  /** FTP (W) estimée d'un test rampe : 75 % de la puissance de la meilleure minute (dernier palier). */
  const ftpFromRamp = (best1minW) => (best1minW > 0 ? best1minW * 0.75 : null);
  /** FC seuil d'un test de 20 min à vélo (Friel) : 95 % de la FC moyenne. */
  const lthrFrom20minHr = (avgHr) => (avgHr > 0 ? avgHr * 0.95 : null);

  // ── Puissance critique (modèle à 2 paramètres de Monod & Scherrer) ────────
  // Travail total = CP × t + W' : CP (W) est tenable longtemps, W' (J) est la réserve au-dessus de CP.
  /** Domaine où le modèle est fiable (s) : trop optimiste en deçà, comme au-delà. */
  const CP_VALID_S = [120, 1800];
  /** CP et W' d'après deux efforts maximaux { t: s, p: W }. Renvoie { cp, wPrime } ou { error }. */
  function criticalPower(a, b) {
    const [short, long] = a.t <= b.t ? [a, b] : [b, a];
    if (!(short.t > 0 && short.p > 0 && long.p > 0)) return { error: 'missing' };
    if (long.t === short.t) return { error: 'same-duration' };
    if (short.p <= long.p) return { error: 'not-decreasing' };
    const cp = (long.p * long.t - short.p * short.t) / (long.t - short.t);
    if (!(cp > 0)) return { error: 'too-steep' };
    return { cp, wPrime: (short.p - cp) * short.t };
  }
  /** Puissance maximale (W) tenable pendant `secs`. */
  const powerForDuration = ({ cp, wPrime }, secs) => (secs > 0 ? cp + wPrime / secs : null);
  /** Durée maximale (s) à `watts` ; Infinity à CP ou en dessous (le modèle n'y prévoit pas de limite). */
  const durationForPower = ({ cp, wPrime }, watts) => (watts > cp ? wPrime / (watts - cp) : Infinity);
  /** FTP (W) estimée : environ 95 % de la puissance critique. */
  const ftpFromCp = (cp) => (cp > 0 ? cp * 0.95 : null);

  // ── Formats ───────────────────────────────────────────────────────────────
  /** "4:05" / "4'05" / "4.05" / "245" (secondes) -> secondes ; null si invalide. */
  function parseMmSs(text) {
    const t = String(text || '').trim().replace(/['’]/g, ':').replace(/\s/g, '');
    if (!t) return null;
    let m = t.match(/^(\d+):(\d{1,2})$/);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    m = t.match(/^(\d+)\.(\d{2})$/);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    m = t.match(/^\d+$/);
    return m ? Number(t) : null;
  }

  /** "1:23:45" / "45:30" / "2730" -> secondes ; null si invalide. */
  function parseHms(text) {
    const parts = String(text || '').trim().replace(/['’]/g, ':').split(':');
    if (!parts.length || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
    return parts.reduce((acc, p) => acc * 60 + Number(p), 0) || null;
  }

  /** Durée d'effort : "3:00", "1:02:00", ou un nombre seul en minutes ("12", "2,5") -> secondes ; null si invalide. */
  function parseEffortDuration(text) {
    const t = String(text || '').trim().replace(',', '.');
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) * 60 || null : parseHms(t);
  }

  function fmtPace(secPerKm) {
    if (!(secPerKm > 0) || !Number.isFinite(secPerKm)) return '–';
    const t = Math.round(secPerKm);
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  }

  function fmtHms(seconds) {
    if (!(seconds > 0)) return '–';
    const t = Math.round(seconds);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  const speedToPace = (ms) => (ms > 0 ? 1000 / ms : null);
  const paceToSpeed = (s) => (s > 0 ? 1000 / s : null);

  return {
    vo2AtSpeed,
    fractionVo2maxAt,
    vdotFromPerformance,
    speedForVo2,
    thresholdSpeedFromVdot,
    vmaFromVdot,
    predictTimeS,
    predictRaces,
    STANDARD_RACES,
    BAKKEN_BANDS,
    bakkenRepPaces,
    PACE_ZONE_PRESETS,
    POWER_ZONE_PRESETS,
    frielHrZones,
    hrMaxZones,
    APP_ZONES,
    appZoneBounds,
    ftpFrom20min,
    ftpFromRamp,
    lthrFrom20minHr,
    CP_VALID_S,
    criticalPower,
    powerForDuration,
    durationForPower,
    ftpFromCp,
    parseMmSs,
    parseHms,
    parseEffortDuration,
    fmtPace,
    fmtHms,
    speedToPace,
    paceToSpeed,
  };
});
