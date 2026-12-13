// Widget iPhone « Semaine » — app Scriptable (scriptable.app)
//
// Séances de la semaine en cours (planifiées + réalisées), avancement de la charge et des séances.
// Tailles : petite (séance du jour en détail), moyenne (frise lundi → dimanche), grande (détail
// par jour). Petite et grande montrent le déroulé de chaque séance planifiée, comme le calendrier :
// une barre par étape, largeur = durée, hauteur / couleur = zone (EF, zone grise, sub-seuil, VO2).
// Mode clair / sombre automatique. Un appui ouvre la page Planification du dashboard.
//
// Installation :
//  1. Renseigne BASE_URL, ATHLETE_ID, TOKEN ci-dessous (TOKEN = WIDGET_TOKEN du serveur, ou vide).
//  2. Colle ce script dans un nouveau script Scriptable, nomme-le « Semaine ».
//  3. Écran d'accueil → appui long → « + » → Scriptable → choisis la taille
//     → Modifier le widget → Script = « Semaine ».
//
// Statut des séances (couleur des pastilles) :
//   vert = réalisée · bleu = hors plan · rouge = manquée · orange = aujourd'hui · gris = à venir

// =========================================================
// CONFIGURATION
// =========================================================
const BASE_URL = "https://training-dashboard-intervals-icu-ten.vercel.app/";
const ATHLETE_ID = "i661521";
const TOKEN = "azhTgjfP0gT";
const REFRESH_MINUTES = 30; // fréquence de rafraîchissement demandée à iOS
const PREVIEW_SIZE = "medium"; // aperçu dans l'app : small | medium | large

// =========================================================
// THÈME
// =========================================================
const C = {
  bg: Color.dynamic(new Color("#FFFFFF"), new Color("#12161F")),
  surface: Color.dynamic(new Color("#F1F4F9"), new Color("#1C2230")),
  text: Color.dynamic(new Color("#0F172A"), new Color("#F5F7FB")),
  text2: Color.dynamic(new Color("#64748B"), new Color("#94A3B8")),
  text3: Color.dynamic(new Color("#A9B4C4"), new Color("#4B5568")),
  green: new Color("#30C85E"),
  blue: new Color("#0A84FF"),
  red: new Color("#FF453A"),
  orange: new Color("#FF9F0A"),
  gray: new Color("#8E99AB"),
  track: new Color("#8E99AB", 0.22),
};

// Mêmes zones et couleurs que le calendrier du dashboard (EF, zone grise, sub-seuil, VO2).
const ZONE_COLORS = [new Color("#3B82F6"), new Color("#94A3B8"), new Color("#F59E0B"), new Color("#EF4444")];

const STATUS = {
  done: { color: C.green, solid: true },
  extra: { color: C.blue, solid: true },
  missed: { color: C.red, solid: false },
  today: { color: C.orange, solid: false },
  upcoming: { color: C.gray, solid: false },
};

const DAY_SHORT = ["LUN", "MAR", "MER", "JEU", "VEN", "SAM", "DIM"];
const DAY_LETTER = ["L", "M", "M", "J", "V", "S", "D"];
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

// =========================================================
// API
// =========================================================
async function fetchWeek() {
  const base = BASE_URL.replace(/\/+$/, "");
  const qs = `athleteId=${encodeURIComponent(ATHLETE_ID)}${TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : ""}`;
  const req = new Request(`${base}/api/widget-data?${qs}`);
  req.timeoutInterval = 20;
  const data = await req.loadJSON();
  if (data.error) throw new Error(data.error);
  return data.currentWeekSessions;
}

// =========================================================
// DATES
// =========================================================
function parseIso(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function toIso(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(iso, n) {
  const d = parseIso(iso);
  d.setDate(d.getDate() + n);
  return toIso(d);
}

function mondayOf(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() + (d.getDay() === 0 ? -6 : 1 - d.getDay()));
  return toIso(d);
}

const dayIndex = (iso) => (parseIso(iso).getDay() + 6) % 7; // lundi = 0

/** Numéro de semaine ISO 8601. */
function isoWeek(iso) {
  const d = parseIso(iso);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7)); // jeudi de la semaine
  const week1 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
}

function weekRange(startIso) {
  const a = parseIso(startIso);
  const b = parseIso(addDays(startIso, 6));
  return a.getMonth() === b.getMonth()
    ? `${a.getDate()} – ${b.getDate()} ${MONTHS[b.getMonth()]}`
    : `${a.getDate()} ${MONTHS[a.getMonth()]} – ${b.getDate()} ${MONTHS[b.getMonth()]}`;
}

// =========================================================
// FORMATS
// =========================================================
function fmtDuration(secs) {
  const s = Number(secs) || 0;
  if (s <= 0) return "";
  const totalMin = Math.round(s / 60);
  if (totalMin < 60) return `${totalMin}'`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
}

const fmtNum = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

// =========================================================
// SPORTS (symboles SF, avec repli pour les iOS plus anciens)
// =========================================================
const SPORT_FAMILY = {
  Run: "run", TrailRun: "run", VirtualRun: "run",
  Ride: "ride", VirtualRide: "ride", GravelRide: "ride", MountainBikeRide: "ride", EBikeRide: "ride",
  Swim: "swim", OpenWaterSwim: "swim",
  WeightTraining: "strength", Workout: "strength", Crossfit: "strength",
  Hike: "hike", Walk: "walk", Yoga: "yoga", Rowing: "row",
  NordicSki: "ski", BackcountrySki: "ski", AlpineSki: "ski",
};

const SPORT_SYMBOLS = {
  run: ["figure.run", "hare.fill"],
  ride: ["figure.outdoor.cycle", "bicycle"],
  swim: ["figure.pool.swim", "drop.fill"],
  strength: ["dumbbell.fill", "bolt.fill"],
  hike: ["figure.hiking", "mountain.2.fill"],
  walk: ["figure.walk"],
  yoga: ["figure.yoga", "leaf.fill"],
  row: ["figure.rower", "water.waves"],
  ski: ["figure.skiing.crosscountry", "snowflake"],
  race: ["flag.checkered", "flag.fill"],
  other: ["figure.mixed.cardio", "heart.fill"],
};

const sportFamily = (type) => SPORT_FAMILY[type] || "other";

function symbol(names, size) {
  for (const name of names) {
    const s = SFSymbol.named(name);
    if (!s) continue;
    s.applyFont(Font.systemFont(size));
    s.applySemiboldWeight();
    return s.image;
  }
  return null;
}

const sessionSymbol = (s, size) => symbol(SPORT_SYMBOLS[s.isRace ? "race" : sportFamily(s.type)], size);

// =========================================================
// DONNÉES : appariement planifié / réalisé
// =========================================================
// Le serveur apparie les séances liées dans Intervals.icu. Ici, une séance planifiée non liée
// (manquée ou du jour) absorbe une activité « hors plan » du même jour : même nom, sinon même
// sport, sinon seule activité de la journée.
function pairSessions(sessions) {
  const extras = sessions.filter((s) => s.status === "extra");
  const used = new Set();
  const out = [];
  for (const s of sessions) {
    if (s.status === "extra") continue;
    if (s.planned && !s.done && (s.status === "missed" || s.status === "today")) {
      const sameDay = extras.filter((c) => c.date === s.date && !used.has(c));
      const match =
        sameDay.find((c) => c.name && c.name === s.name) ||
        sameDay.find((c) => sportFamily(c.type) === sportFamily(s.type)) ||
        (sameDay.length === 1 ? sameDay[0] : null);
      if (match) {
        used.add(match);
        out.push({ ...s, done: true, status: "done", realLoad: match.realLoad, realSecs: match.realSecs });
        continue;
      }
    }
    out.push(s);
  }
  extras.forEach((c) => !used.has(c) && out.push(c));
  return out;
}

function prepare(cw) {
  const today = toIso(new Date());
  const weekStart = mondayOf(new Date());
  const sessions = pairSessions(cw.sessions || []);
  const planned = sessions.filter((s) => s.planned);
  const plannedLoad = planned.reduce((a, s) => a + (s.plannedLoad || 0), 0);
  const realLoad = sessions.reduce((a, s) => a + (s.realLoad || 0), 0);
  const plannedToDate = planned.filter((s) => s.date <= today).reduce((a, s) => a + (s.plannedLoad || 0), 0);

  const days = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(weekStart, i);
    return { date, idx: i, isToday: date === today, sessions: sessions.filter((s) => s.date === date) };
  });

  return {
    today,
    weekStart,
    days,
    sessions,
    plannedCount: planned.length,
    doneCount: planned.filter((s) => s.done).length,
    plannedLoad,
    realLoad,
    plannedToDate,
    gap: realLoad - plannedToDate,
    progress: plannedLoad > 0 ? realLoad / plannedLoad : 0,
    markerProgress: plannedLoad > 0 ? plannedToDate / plannedLoad : 0,
    plannedSecs: planned.reduce((a, s) => a + (s.plannedSecs || 0), 0),
    realSecs: sessions.reduce((a, s) => a + (s.realSecs || 0), 0),
  };
}

/** Vert si la charge réalisée suit le plan à date (10 % de marge), orange sinon. */
const paceColor = (m) => (m.realLoad >= m.plannedToDate * 0.9 ? C.green : C.orange);

// =========================================================
// DESSIN
// =========================================================
const SCALE = 3; // dessin en 3x pour un rendu net

/** Anneau de progression (arc arrondi) avec un repère gris pour le « prévu à date ». */
function ringImage(progress, marker, color, diameter, lineWidth) {
  const D = diameter * SCALE;
  const lw = lineWidth * SCALE;
  const r = (D - lw) / 2;
  const c = D / 2;
  const ctx = new DrawContext();
  ctx.size = new Size(D, D);
  ctx.opaque = false;
  ctx.respectScreenScale = false;

  const pointAt = (p) => {
    const a = -Math.PI / 2 + 2 * Math.PI * p;
    return new Point(c + r * Math.cos(a), c + r * Math.sin(a));
  };
  const dot = (p, d, col) => {
    const pt = pointAt(p);
    ctx.setFillColor(col);
    ctx.fillEllipse(new Rect(pt.x - d / 2, pt.y - d / 2, d, d));
  };

  ctx.setStrokeColor(C.track);
  ctx.setLineWidth(lw);
  ctx.strokeEllipse(new Rect(lw / 2, lw / 2, D - lw, D - lw));

  const p = Math.max(0, Math.min(1, progress));
  if (p > 0) {
    const path = new Path();
    const steps = Math.max(2, Math.ceil(p * 180));
    path.move(pointAt(0));
    for (let i = 1; i <= steps; i++) path.addLine(pointAt((p * i) / steps));
    ctx.addPath(path);
    ctx.setStrokeColor(color);
    ctx.setLineWidth(lw);
    ctx.strokePath();
    dot(0, lw, color);
    dot(p, lw, color);
  }

  const mk = Math.max(0, Math.min(1, marker));
  if (mk > 0 && mk < 1) dot(mk, lw * 0.55, C.gray);

  return ctx.getImage();
}

/** Barre horizontale arrondie : réalisé + repère du prévu à date. */
function barImage(progress, marker, color, width, height) {
  const W = width * SCALE;
  const H = height * SCALE;
  const ctx = new DrawContext();
  ctx.size = new Size(W, H);
  ctx.opaque = false;
  ctx.respectScreenScale = false;
  const pill = (wd, col) => {
    const path = new Path();
    path.addRoundedRect(new Rect(0, 0, wd, H), H / 2, H / 2);
    ctx.addPath(path);
    ctx.setFillColor(col);
    ctx.fillPath();
  };
  pill(W, C.track);
  const p = Math.max(0, Math.min(1, progress));
  if (p > 0) pill(Math.max(H, W * p), color);
  const mk = Math.max(0, Math.min(1, marker));
  if (mk > 0 && mk < 1) {
    ctx.setFillColor(C.gray);
    ctx.fillRect(new Rect(W * mk - SCALE, 0, 2 * SCALE, H));
  }
  return ctx.getImage();
}

/** Déroulé d'une séance (steps : [{ zone, min }]) : une barre par étape, largeur = durée,
 * hauteur / couleur = zone — même rendu que le profil des séances du calendrier. */
function profileImage(steps, width, height) {
  const W = width * SCALE;
  const H = height * SCALE;
  const gap = SCALE; // 1 pt entre deux étapes
  const ctx = new DrawContext();
  ctx.size = new Size(W, H);
  ctx.opaque = false;
  ctx.respectScreenScale = false;
  const total = steps.reduce((a, st) => a + st.min, 0);
  const usable = W - gap * (steps.length - 1);
  const minW = 2 * SCALE;
  let x = 0;
  for (const st of steps) {
    const w = Math.max(minW, (usable * st.min) / total);
    const h = H * (0.4 + 0.2 * st.zone);
    const r = Math.min(2 * SCALE, w / 2);
    const path = new Path();
    path.addRoundedRect(new Rect(x, H - h, w, h), r, r);
    ctx.addPath(path);
    ctx.setFillColor(ZONE_COLORS[st.zone] || C.gray);
    ctx.fillPath();
    ctx.fillRect(new Rect(x, H - h / 2, w, h / 2)); // coins arrondis en haut seulement
    x += w + gap;
  }
  return ctx.getImage();
}

const hasSteps = (s) => Array.isArray(s.steps) && s.steps.some((st) => st.min > 0);

/** Profil de séance dans un cadre arrondi (fond « surface »), à la taille donnée. */
function addProfile(parent, s, width, height) {
  const pad = height >= 24 ? 4 : 2;
  const box = parent.addStack();
  box.size = new Size(width, height);
  box.cornerRadius = height >= 24 ? 8 : 5;
  if (!hasSteps(s)) return box; // espace réservé : garde les colonnes alignées
  box.backgroundColor = C.surface;
  box.setPadding(pad, pad, pad, pad);
  box.bottomAlignContent();
  const img = box.addImage(profileImage(s.steps, width - 2 * pad, height - 2 * pad));
  img.imageSize = new Size(width - 2 * pad, height - 2 * pad);
  return box;
}

// =========================================================
// COMPOSANTS
// =========================================================
function addText(stack, str, font, color, opts = {}) {
  const t = stack.addText(str);
  t.font = font;
  t.textColor = color;
  t.lineLimit = opts.lines ?? 1;
  if (opts.scale) t.minimumScaleFactor = opts.scale;
  return t;
}

/** Contenu centré horizontalement dans `parent`. */
function centered(parent) {
  const row = parent.addStack();
  row.addSpacer();
  const inner = row.addStack();
  row.addSpacer();
  return inner;
}

/** Anneau avec le pourcentage au centre (texte en couleur dynamique clair / sombre). */
function addRing(parent, m, diameter, lineWidth, fontSize) {
  const ring = parent.addStack();
  ring.size = new Size(diameter, diameter);
  ring.backgroundImage = ringImage(m.progress, m.markerProgress, paceColor(m), diameter, lineWidth);
  ring.centerAlignContent();
  if (fontSize) addText(ring, `${Math.round(m.progress * 100)}%`, Font.boldRoundedSystemFont(fontSize), C.text, { scale: 0.6 });
  return ring;
}

/** Tuile du sport, colorée selon le statut : pleine si réalisée, teintée sinon. */
function addSportTile(parent, s, size) {
  const st = STATUS[s.status] || STATUS.upcoming;
  const tile = parent.addStack();
  tile.size = new Size(size, size);
  tile.cornerRadius = size * 0.3;
  tile.backgroundColor = st.solid ? st.color : new Color(st.color.hex, 0.18);
  tile.centerAlignContent();
  const img = sessionSymbol(s, size * 0.55);
  if (img) {
    const wi = tile.addImage(img);
    wi.imageSize = new Size(size * 0.62, size * 0.62);
    wi.tintColor = st.solid ? Color.white() : st.color;
  }
  return tile;
}

function addChip(parent, str, color) {
  const chip = parent.addStack();
  chip.setPadding(3, 7, 3, 7);
  chip.cornerRadius = 8;
  chip.backgroundColor = new Color(color.hex, 0.16);
  addText(chip, str, Font.semiboldRoundedSystemFont(11), color);
  return chip;
}

function gapLabel(m) {
  const g = Math.round(m.gap);
  return g >= 0 ? `+${fmtNum(g)}` : `−${fmtNum(-g)}`;
}

/** En-tête des tailles moyenne et grande : anneau, semaine, compteurs, écart au plan. */
function addHeader(w, m) {
  const row = w.addStack();
  row.centerAlignContent();
  addRing(row, m, 44, 5, 12);
  row.addSpacer(10);

  const col = row.addStack();
  col.layoutVertically();
  addText(col, `SEMAINE ${isoWeek(m.weekStart)}`, Font.semiboldSystemFont(10), C.text2);
  addText(col, weekRange(m.weekStart), Font.boldRoundedSystemFont(16), C.text, { scale: 0.8 });
  const parts = [`${m.doneCount}/${m.plannedCount} séances`];
  if (m.plannedSecs) parts.push(`${fmtDuration(m.realSecs) || "0'"} / ${fmtDuration(m.plannedSecs)}`);
  else if (m.realSecs) parts.push(fmtDuration(m.realSecs));
  addText(col, parts.join("  ·  "), Font.mediumSystemFont(11), C.text2, { scale: 0.8 });

  row.addSpacer();
  const right = row.addStack();
  right.layoutVertically();
  addChip(right, gapLabel(m), paceColor(m));
  right.addSpacer(2);
  const cap = centered(right);
  addText(cap, "vs prévu", Font.mediumSystemFont(9), C.text3);
}

// =========================================================
// TAILLES
// =========================================================
/** Petite taille : séance(s) du jour en détail — ou la prochaine séance les jours de repos. */
function buildSmall(w, m) {
  const CONTENT_W = 130;

  // Bandeau compact : anneau, séances réalisées / planifiées, % de charge, semaine.
  const top = w.addStack();
  top.centerAlignContent();
  addRing(top, m, 22, 3, 0);
  top.addSpacer(7);
  addText(top, `${m.doneCount}/${m.plannedCount}`, Font.boldRoundedSystemFont(15), C.text);
  top.addSpacer(5);
  addText(top, `${Math.round(m.progress * 100)}%`, Font.semiboldRoundedSystemFont(11), paceColor(m));
  top.addSpacer();
  addText(top, `S${isoWeek(m.weekStart)}`, Font.semiboldSystemFont(10), C.text2);

  w.addSpacer();
  const todayDay = m.days.find((d) => d.isToday);
  let list = todayDay ? todayDay.sessions.slice(0, 2) : [];
  let label = "AUJOURD'HUI";
  if (!list.length) {
    const next = m.sessions.find((s) => s.date > m.today && !s.done);
    if (!next) {
      const rest = w.addStack();
      rest.centerAlignContent();
      const img = symbol(["moon.zzz.fill", "moon.fill"], 13);
      if (img) {
        const wi = rest.addImage(img);
        wi.imageSize = new Size(15, 15);
        wi.tintColor = C.text2;
        rest.addSpacer(5);
      }
      addText(rest, "Repos", Font.semiboldRoundedSystemFont(14), C.text);
      w.addSpacer();
      return;
    }
    list = [next];
    label = `ENSUITE · ${DAY_SHORT[dayIndex(next.date)]} ${parseIso(next.date).getDate()}`;
  }

  addText(w, label, Font.semiboldSystemFont(9), C.text3);
  w.addSpacer(4);
  const compact = list.length > 1;
  list.forEach((s, i) => {
    if (i) w.addSpacer(6);
    const secs = s.done ? s.realSecs : s.plannedSecs;
    const load = s.done ? s.realLoad : s.plannedLoad;
    const row = w.addStack();
    row.centerAlignContent();
    addSportTile(row, s, compact ? 18 : 22);
    row.addSpacer(6);
    if (compact) {
      addText(row, s.name || s.type || "Séance", Font.semiboldSystemFont(11), C.text, { scale: 0.75 });
      row.addSpacer(4);
      addText(row, fmtDuration(secs), Font.mediumRoundedSystemFont(10), C.text2);
    } else {
      const c = row.addStack();
      c.layoutVertically();
      addText(c, s.name || s.type || "Séance", Font.semiboldSystemFont(12), C.text, { scale: 0.75 });
      addText(c, [fmtDuration(secs), load != null ? `${load}` : null].filter(Boolean).join(" · "), Font.mediumSystemFont(10), C.text2);
    }
    if (hasSteps(s)) {
      w.addSpacer(compact ? 3 : 5);
      addProfile(w, s, CONTENT_W, compact ? 16 : 34);
    }
  });
  w.addSpacer();
}

function buildMedium(w, m) {
  addHeader(w, m);
  w.addSpacer();

  const strip = w.addStack();
  strip.spacing = 5;
  strip.topAlignContent();

  m.days.forEach((d) => {
    const col = strip.addStack();
    col.layoutVertically();
    col.size = new Size(38, 0);
    col.setPadding(5, 0, 6, 0);
    col.cornerRadius = 10;
    col.backgroundColor = d.isToday ? new Color(C.orange.hex, 0.16) : C.surface;

    const accent = d.isToday ? C.orange : null;
    addText(centered(col), DAY_LETTER[d.idx], Font.semiboldSystemFont(9), accent || C.text2);
    addText(centered(col), `${parseIso(d.date).getDate()}`, Font.boldRoundedSystemFont(13), accent || C.text);
    col.addSpacer(4);

    if (!d.sessions.length) addText(centered(col), "–", Font.mediumSystemFont(12), C.text3);
    d.sessions.slice(0, 2).forEach((s, i) => {
      if (i) col.addSpacer(3);
      addSportTile(centered(col), s, 20);
    });
    if (d.sessions.length > 2) {
      col.addSpacer(2);
      addText(centered(col), `+${d.sessions.length - 2}`, Font.semiboldSystemFont(9), C.text2);
    }
  });
}

function buildLarge(w, m) {
  addHeader(w, m);
  w.addSpacer(8);

  // Au-delà de 9 séances dans la semaine, une seule ligne par jour (+n) pour que tout tienne.
  const maxPerDay = m.sessions.length > 9 ? 1 : 2;

  m.days.forEach((d, i) => {
    if (i) w.addSpacer(2);
    const row = w.addStack();
    row.setPadding(3, 6, 3, 6);
    row.cornerRadius = 10;
    if (d.isToday) row.backgroundColor = new Color(C.orange.hex, 0.14);
    row.centerAlignContent();

    const date = row.addStack();
    date.layoutVertically();
    date.size = new Size(30, 0);
    addText(date, DAY_SHORT[d.idx], Font.semiboldSystemFont(8), d.isToday ? C.orange : C.text2);
    addText(date, `${parseIso(d.date).getDate()}`, Font.boldRoundedSystemFont(14), d.isToday ? C.orange : C.text);
    row.addSpacer(8);

    const list = row.addStack();
    list.layoutVertically();
    list.size = new Size(256, 0); // largeur fixe : profils et durées alignés d'une ligne à l'autre
    if (!d.sessions.length) addText(list, "Repos", Font.mediumSystemFont(12), C.text3);
    d.sessions.slice(0, maxPerDay).forEach((s, k) => {
      if (k) list.addSpacer(2);
      const line = list.addStack();
      line.centerAlignContent();
      addSportTile(line, s, 18);
      line.addSpacer(7);
      addText(line, s.name || s.type || "Séance", Font.semiboldSystemFont(12), s.status === "missed" ? C.text2 : C.text, { scale: 0.75 });
      line.addSpacer();
      line.addSpacer(6);
      addProfile(line, s, 78, 18);
      line.addSpacer(6);
      const dur = line.addStack();
      dur.size = new Size(32, 0);
      dur.addSpacer();
      addText(dur, fmtDuration(s.done ? s.realSecs : s.plannedSecs), Font.mediumRoundedSystemFont(11), C.text2);
    });
    const more = d.sessions.length - maxPerDay;
    if (more > 0) {
      list.addSpacer(2);
      addText(list, `+${more} autre${more > 1 ? "s" : ""}`, Font.mediumSystemFont(10), C.text2);
    }
    row.addSpacer();
  });

  w.addSpacer();
  const caption = w.addStack();
  addText(caption, "Charge", Font.mediumSystemFont(10), C.text2);
  caption.addSpacer();
  addText(caption, `${fmtNum(m.realLoad)} / ${fmtNum(m.plannedLoad)}`, Font.semiboldRoundedSystemFont(10), C.text2);
  w.addSpacer(4);
  const bar = w.addImage(barImage(m.progress, m.markerProgress, paceColor(m), 300, 6));
  bar.imageSize = new Size(300, 6);
}

function buildError(w, message) {
  const row = w.addStack();
  row.centerAlignContent();
  const img = symbol(["wifi.exclamationmark", "exclamationmark.triangle.fill"], 14);
  if (img) {
    const wi = row.addImage(img);
    wi.imageSize = new Size(16, 16);
    wi.tintColor = C.orange;
    row.addSpacer(6);
  }
  addText(row, "Planning indisponible", Font.semiboldSystemFont(13), C.text);
  w.addSpacer(4);
  addText(w, message, Font.systemFont(10), C.text2, { lines: 3 });
}

// =========================================================
// CRÉATION DU WIDGET
// =========================================================
async function createWidget(family) {
  const w = new ListWidget();
  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 14, 14);
  w.url = `${BASE_URL.replace(/\/+$/, "")}/planning`;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60 * 1000);

  try {
    const m = prepare((await fetchWeek()) || {});
    if (family === "small") buildSmall(w, m);
    else if (family === "large" || family === "extraLarge") buildLarge(w, m);
    else buildMedium(w, m);
  } catch (e) {
    buildError(w, e.message);
  }
  return w;
}

const family = config.widgetFamily || PREVIEW_SIZE;
const widget = await createWidget(family);
if (config.runsInWidget) {
  Script.setWidget(widget);
} else if (family === "small") {
  await widget.presentSmall();
} else if (family === "large") {
  await widget.presentLarge();
} else {
  await widget.presentMedium();
}
Script.complete();
