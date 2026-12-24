/* global Chart, Format */
(function () {
  'use strict';

  const boot = window.__PLANNING_BOOTSTRAP__ || {};
  if (!document.getElementById('planningLayout')) return;

  window.addEventListener('error', (e) => {
    const el = document.getElementById('intervalsLibrary');
    if (el) el.innerHTML = `<div class="alert alert-error" style="margin:10px;font-size:0.8rem;">JS Error: ${e.message}<br>${e.filename}:${e.lineno}</div>`;
  });

  const { fmtMinutes, fmtTime, parseDescriptionDurationMinutes } = Format;

  // ── Helpers ────────────────────────────────────────────────────
  const todayIso = () => new Date().toISOString().slice(0, 10);
  const addDaysIso = (iso, n) => {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const getMondayIso = (iso) => {
    const d = new Date(iso + 'T00:00:00Z');
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    return d.toISOString().slice(0, 10);
  };
  const fmtDateFR = (iso) => {
    const d = new Date(iso + 'T00:00:00Z');
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  };
  const fmtMonthFR = (year, month) => {
    const d = new Date(Date.UTC(year, month - 1, 1));
    return d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  };
  const escHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const DAYS_FR = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
  const SPORT_TYPE_MAP = { WeightTraining: 'Strength', TrailRun: 'Run', VirtualRide: 'Ride', GravelRide: 'Ride', MountainBikeRide: 'Ride', OpenWaterSwim: 'Swim' };
  const SPORT_ICONS = { Run: '🏃', Ride: '🚴', Swim: '🏊', Strength: '💪', Hike: '🥾', Walk: '🚶' };
  const sportIcon = (t) => SPORT_ICONS[SPORT_TYPE_MAP[t] || t] || '🎽';
  const CHART_HORIZON_WEEKS = 8; // horizon fixe du graphique charge/ACWR (plus de réglage utilisateur)

  /** Code couleur du % de complétion de charge (prévue vs réelle) : <80% sous-réalisée, 80-120% dans la cible, >120% sur-réalisée. */
  const completionColorClass = (pct) => {
    if (pct == null || !Number.isFinite(pct)) return '';
    if (pct < 80) return 'pct-low';
    if (pct <= 120) return 'pct-ok';
    return 'pct-high';
  };

  /** Vitesse en m/s (champ Intervals.icu `average_speed`) -> allure "min:ss/km". */
  const fmtPaceFromSpeed = (speedMs) => {
    if (!speedMs || !Number.isFinite(speedMs) || speedMs <= 0) return null;
    const secPerKm = Math.round(1000 / speedMs); // arrondi avant découpage : jamais « 4:60 »
    const min = Math.floor(secPerKm / 60);
    const sec = secPerKm % 60;
    return `${min}:${String(sec).padStart(2, '0')}/km`;
  };

  // ── State ──────────────────────────────────────────────────────
  let athleteId = boot.athleteId || '0';
  // Incrémenté à chaque changement d'athlète : toute réponse réseau reçue pour une génération
  // antérieure est ignorée (sinon une requête lente de l'athlète précédent écrasait les données
  // du nouvel athlète -> calendrier / graphique mélangeant deux personnes).
  let athleteGen = 0;
  let chronicData = boot.chronicData;
  // Graphique "Travail par zone" : minutes réalisées par zone et par semaine (serveur) et zones des
  // séances décrites en texte (en attente / modifiées), classées par le serveur et mises en cache.
  let zoneHistory = null; // { semaine: [EF, grise, sub-seuil, VO2] }
  let zoneHistoryBySport = {}; // { semaine: { Run: [4], Ride: [4] } } (réalisé, pour les bandeaux de semaine)
  let zoneHistoryFrom = null; // 1re semaine couverte par zoneHistoryBySport
  let zoneHistoryExtending = false;
  const zoneTextCache = new Map(); // `${athleteId}|${type}|${description}` -> { sport, minutes } | null
  const zoneTextInFlight = new Set(); // clés à envoyer au prochain lot
  const zoneTextSending = new Set(); // clés déjà parties dans un lot dont la réponse n'est pas revenue
  let zoneClassifyTimer = null;
  let zoneChart = null;
  let qualityLineHidden = localStorage.getItem('planning.qualityLineHidden') === '1';
  let calendarCache = {}; // "YYYY-MM" -> [sessions] | null (loading)
  const freshOnlyMonths = new Set(); // mois modifiés depuis cette page : jamais réaffichés depuis le cache du navigateur
  // Compte athlète : les séances peuvent seulement être déplacées (contrôlé aussi par le serveur).
  const readOnly = Boolean(boot.readOnly);
  let pendingSessions = [];
  let libraryTargetDate = null; // date en attente de sélection dans la modale bibliothèque
  // Mode « Planifier » : graphique de charge et de zones affiché. Par défaut, le calendrier seul ;
  // le mode reste actif le temps de la session de l'onglet (rechargement, changement de mois…).
  let chartHidden = sessionStorage.getItem('planning.planMode') !== '1';
  const _today = new Date();
  let currentYear = _today.getFullYear();
  let currentMonth = _today.getMonth() + 1;
  let intervalsWorkouts = [];
  let workoutFolders = [];
  let folderFilter = '';
  let searchQuery = '';
  let pmcChart = null;
  let editingPendingId = null;
  let editingRealId = null;
  let pendingEdits = {}; // eventId (string) -> { date, name, type, description, moving_time, rpe, qualityKind, qualityParams }
  let pendingDeletes = new Set(); // Set<eventId (string)>
  // Chaque changement part tout de suite vers Intervals.icu ; les trois variables ci-dessus l'affichent en
  // attendant la réponse (voir « Envoi automatique »). Clés : `add:<id>` ou `ev:<eventId>`.
  let sending = new Set(); // envois en cours
  let failed = new Map(); // clé -> message d'erreur : bandeau « Réessayer »
  let draftSession = null; // séance libre en cours de saisie, pas encore enregistrée
  const createdIds = new Map(); // séance ajoutée puis envoyée : id local -> id Intervals.icu (fenêtre ou glisser en cours)
  const findPending = (id) => (draftSession && draftSession.id === id ? draftSession : pendingSessions.find((s) => s.id === id));
  let editingType = null; // sport de la séance en cours d'édition (zones de la description)
  // Séance copiée (copier / coller dans le calendrier) : { name, type, description, moving_time, rpe }.
  // Reste disponible après un collage pour pouvoir la coller sur plusieurs jours.
  let copiedSession = null;
  let hoveredChip = null; // carte de séance survolée (raccourci ⌘C / Ctrl+C)
  let hoveredDate = null; // jour survolé (raccourci ⌘V / Ctrl+V)

  // Téléphone : le calendrier s'ouvre sur la liste de la semaine ; la grille du mois reste au choix.
  const phone = window.matchMedia('(max-width: 640px), (pointer: coarse) and (max-height: 500px)');
  // Écran tactile : déplacement par appui long (wireTouchDrag) au lieu du glisser-déposer natif.
  const touchScreen = window.matchMedia('(pointer: coarse)').matches;
  let phoneView = 'week';
  try { if (localStorage.getItem('planning.phoneView') === 'month') phoneView = 'month'; } catch (_) { /* ignore */ }
  let currentWeek = getMondayIso(todayIso()); // semaine affichée dans la vue semaine
  const weekView = () => phone.matches && phoneView === 'week';

  const monthKey = (y, m) => `${y}-${String(m).padStart(2, '0')}`;

  // Le boot ne couvre que today..+28 (fenêtre glissante côté serveur) : la partie AVANT aujourd'hui du
  // mois courant (séances passées) y manque. `bootSeededMonthKey` force fetchCalendarMonth à quand même
  // refaire un fetch complet une première fois pour ce mois, malgré le cache déjà "défini" par le boot.
  let bootSeededMonthKey = null;

  if (boot.calendar && boot.calendar.length) {
    // boot.calendar vient d'une fenêtre glissante de 28 jours côté serveur (pas alignée sur le mois) :
    // ne garder que les dates du mois courant, sinon un mois voisin ensuite chargé séparément
    // (ex. pour l'horizon du graphique) ferait apparaitre ses séances en double dans allRealSessionsInCache.
    const monthStr = String(currentMonth).padStart(2, '0');
    const mk = monthKey(currentYear, currentMonth);
    calendarCache[mk] = boot.calendar.filter((s) => s.date && s.date.slice(5, 7) === monthStr && s.date.slice(0, 4) === String(currentYear));
    bootSeededMonthKey = mk;
  }

  function getMonthWeeks(year, month) {
    const firstIso = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const lastIso = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const weeks = [];
    let cur = getMondayIso(firstIso);
    while (cur <= lastIso) { weeks.push(cur); cur = addDaysIso(cur, 7); }
    return weeks;
  }

  // ── DOM refs ───────────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);
  const el = {
    athleteSelect: $('athleteSelect'),
    intervalsLibrary: $('intervalsLibrary'),
    libSearch: $('librarySearch'),
    folderFilter: $('folderFilter'),
    libraryModal: $('libraryModal'),
    libraryCancel: $('libraryCancel'),
    librarySessionLibre: $('librarySessionLibre'),
    syncToast: $('syncToast'),
    pendingBanner: $('pendingBanner'),
    pendingCount: $('pendingCount'),
    clearPendingBtn: $('clearPendingBtn'),
    sendPendingBtn: $('sendPendingBtn'),
    prevMonth: $('prevMonth'),
    nextMonth: $('nextMonth'),
    todayBtn: $('todayBtn'),
    exportCsvBtn: $('exportCsvBtn'),
    monthLabel: $('monthLabel'),
    phoneViewToggle: $('phoneViewToggle'),
    editMoveDate: $('editMoveDate'),
    editDelete: $('editDelete'),
    editCopy: $('editCopy'),
    recapActions: $('recapActions'),
    recapMoveDate: $('recapMoveDate'),
    recapDelete: $('recapDelete'),
    recapCopy: $('recapCopy'),
    monthGrid: $('monthGrid'),
    cycleSummary: $('cycleSummary'),
    sendResult: $('sendResult'),
    editModal: $('editModal'),
    editName: $('editName'),
    editRpe: $('editRpe'),
    editDescription: $('editDescription'),
    editZoneBlock: $('editZoneBlock'),
    editComputedInfo: $('editComputedInfo'),
    editSave: $('editSave'),
    editCancel: $('editCancel'),
    chartCard: $('chartCard'),
    chartBody: $('chartBody'),
    planModeBtn: $('planModeBtn'),
    recapModal: $('recapModal'),
    recapTitle: $('recapTitle'),
    recapBody: $('recapBody'),
    recapClose: $('recapClose'),
    clipboardBar: $('clipboardBar'),
    clipboardLabel: $('clipboardLabel'),
    clipboardClear: $('clipboardClear'),
  };

  // ── Library ────────────────────────────────────────────────────
  function renderLibrary() {
    const q = searchQuery.toLowerCase();
    const filterFn = (s) => {
      if (folderFilter && s.folderPath !== folderFilter) return false;
      if (q && !s.name.toLowerCase().includes(q) && !(s.description || '').toLowerCase().includes(q)) return false;
      return true;
    };
    const list = intervalsWorkouts.filter(filterFn);
    if (!list.length) {
      el.intervalsLibrary.innerHTML = '<p class="caption" style="padding:10px 12px;">Aucun résultat.</p>';
      return;
    }
    // Regroupe par sous-dossier Intervals.icu (rangement de la bibliothèque), triés par chemin puis nom.
    const groups = new Map();
    list.forEach((s) => {
      const key = s.folderPath || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    });
    const sortedKeys = [...groups.keys()].sort((a, b) => (a || '\uffff').localeCompare(b || '\uffff'));
    el.intervalsLibrary.innerHTML = sortedKeys
      .map((key) => {
        const items = groups.get(key).sort((a, b) => a.name.localeCompare(b.name));
        const header = `<div class="lib-folder-header">${escHtml(key || 'Sans dossier')}</div>`;
        return header + items.map(workoutCardHtml).join('');
      })
      .join('');
    document.querySelectorAll('.workout-card').forEach((card) => {
      card.addEventListener('click', () => {
        const session = intervalsWorkouts.find((s) => s.id === card.dataset.id);
        if (session) {
          addPendingSession(libraryTargetDate, session);
          closeLibraryModal();
        }
      });
    });
  }

  function populateFolderFilter() {
    if (!el.folderFilter) return;
    const prev = folderFilter;
    el.folderFilter.innerHTML = '<option value="">Tous les dossiers</option>' +
      workoutFolders.map((f) => `<option value="${escHtml(f.path)}">${escHtml(f.path)}</option>`).join('');
    el.folderFilter.value = workoutFolders.some((f) => f.path === prev) ? prev : '';
    folderFilter = el.folderFilter.value;
  }

  function workoutCardHtml(s) {
    const dur = s.moving_time ? fmtMinutes(Math.round(s.moving_time / 60)) : '';
    return `<div class="workout-card" data-id="${escHtml(s.id)}" title="Cliquer pour ajouter cette séance au jour choisi">
      <div class="workout-card-header">
        <span class="workout-icon">${sportIcon(s.type)}</span>
        <span class="workout-name">${escHtml(s.name)}</span>
      </div>
      ${dur ? `<div class="workout-meta">${dur}${s.rpe ? ` · RPE ${s.rpe}` : ''}</div>` : ''}
    </div>`;
  }

  function openLibraryModal(date) {
    libraryTargetDate = date;
    el.libraryModal.style.display = 'flex';
  }

  function closeLibraryModal() {
    el.libraryModal.style.display = 'none';
    libraryTargetDate = null;
  }

  async function loadIntervalsWorkouts() {
    el.intervalsLibrary.innerHTML = '<div class="lib-loading"><div class="spinner"></div><span>Chargement…</span></div>';
    // La bibliothèque de séances appartient au compte principal, pas à l'athlète sélectionné
    // dans le sélecteur — pas de paramètre athleteId ici (voir getWorkoutLibrary côté serveur).
    // Dernière bibliothèque connue affichée tout de suite, puis la fraîche si elle a changé.
    try {
      await CapCache.swr('workouts', () => fetchJsonOrThrow('/api/planning/workouts'), applyWorkouts);
    } catch (e) {
      if (e.shownFromCache) return;
      el.intervalsLibrary.innerHTML = `<div class="alert alert-warning" style="margin:10px;">Bibliothèque Intervals.icu indisponible : ${escHtml(e.message)}</div>`;
    }
  }

  /** Lecture JSON ; une réponse en erreur devient une exception portant le message du serveur. */
  async function fetchJsonOrThrow(url) {
    const res = await fetch(url);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Erreur ${res.status}`);
    return body;
  }

  function applyWorkouts(body) {
    workoutFolders = body.folders || [];
    intervalsWorkouts = (body.workouts || []).map((w) => {
      const type = SPORT_TYPE_MAP[w.type] || w.type || 'Run';
      return {
        id: `intervals::${w.id}`,
        source: 'intervals',
        name: w.name || 'Sans nom',
        type,
        description: w.description || '',
        moving_time: w.moving_time || 0,
        rpe: null,
        intervals_id: w.id,
        folderPath: w.folderPath || '',
      };
    });
    populateFolderFilter();
    renderLibrary();
  }

  // Période par défaut (6 mois glissants) : même clé de cache d'un jour à l'autre.
  const customHistory = ['historyStart', 'historyEnd'].some((k) => new URLSearchParams(location.search).has(k));

  async function loadChronicData() {
    const gen = athleteGen;
    const params = new URLSearchParams({
      athleteId,
      historyStart: boot.historyStart || addDaysIso(todayIso(), -180),
      historyEnd: boot.historyEnd || todayIso(),
    });
    const key = `chronic:${athleteId}:${customHistory ? `${params.get('historyStart')}:${params.get('historyEnd')}` : 'defaut'}`;
    try {
      // Dernière charge chronique connue tout de suite, puis la fraîche si elle a changé.
      await CapCache.swr(key, () => fetchJsonOrThrow(`/api/planning/chronic?${params.toString()}`), (body) => {
        if (gen !== athleteGen) return; // réponse d'un athlète précédent
        chronicData = body.chronicData;
        // Bandeaux de semaine (charge / ACWR prévu) et graphique en dépendent.
        refreshAll();
      });
    } catch (e) {
      if (gen !== athleteGen || e.shownFromCache) return;
      chronicData = null;
      refreshAll();
    }
  }

  // ── Month calendar ────────────────────────────────────────────
  const monthSeq = {}; // "YYYY-MM" -> numéro de la dernière lecture lancée
  const nextMonthSeq = (mk) => (monthSeq[mk] = (monthSeq[mk] || 0) + 1);

  async function fetchCalendarMonth(year, month) {
    const mk = monthKey(year, month);
    if (calendarCache[mk] !== undefined && mk !== bootSeededMonthKey) return;
    bootSeededMonthKey = null; // ne contourne le dédoublonnage qu'une seule fois (premier fetch réel du mois du boot)
    calendarCache[mk] = null; // loading sentinel
    const seq = nextMonthSeq(mk);
    const gen = athleteGen;
    const mm = String(month).padStart(2, '0');
    const firstIso = `${year}-${mm}-01`;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const lastIso = `${year}-${mm}-${String(lastDay).padStart(2, '0')}`;
    // Dernier état connu du mois affiché tout de suite, puis l'état frais s'il a changé. Pas après une
    // modification envoyée depuis cette page : l'ancien état ferait réapparaître ce qui vient de changer.
    const useCache = !freshOnlyMonths.has(mk);
    // Le graphique dépend aussi du cache calendrier (charge déjà planifiée sur les semaines futures) :
    // le rafraîchir ici, pas seulement la grille, sinon il resterait figé sur les données du chargement initial.
    const apply = (body) => {
      // Réponse d'un athlète précédent, ou lue avant un changement envoyé depuis : ignorée.
      if (gen !== athleteGen || seq !== monthSeq[mk]) return;
      calendarCache[mk] = body.calendar || [];
      refreshAll();
    };
    try {
      await CapCache.swr(`cal:${athleteId}:${mk}`, () => fetchJsonOrThrow(`/api/planning/calendar?athleteId=${encodeURIComponent(athleteId)}&start=${firstIso}&end=${lastIso}`), apply, { useCache });
    } catch (e) {
      if (gen !== athleteGen || seq !== monthSeq[mk] || e.shownFromCache) return;
      calendarCache[mk] = [];
      refreshAll();
    }
  }

  function dayCellHtml(date, inMonth, todayStr) {
    const isToday = date === todayStr;
    const isPast = date < todayStr;
    const daySessions = realSessionsForDate(date);
    const dayPending = pendingSessions.filter((p) => p.date === date);
    const mk = monthKey(...date.split('-').slice(0, 2).map(Number));
    const loading = calendarCache[mk] === null;

    return `<div class="mcal-day${inMonth ? '' : ' outside'}${isToday ? ' today' : ''}${isPast ? ' past' : ''}" data-date="${date}">
      <div class="mcal-day-num${isToday ? ' today-badge' : ''}"><span class="mcal-dow">${DAYS_FR[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]}</span>${parseInt(date.slice(8), 10)}</div>
      <div class="mcal-sessions">
        ${loading ? '<div class="chip-loading">…</div>' : ''}
        ${daySessions.map((s) => sessionChipHtml(s, 'real')).join('')}
        ${dayPending.map((s) => sessionChipHtml(s, 'pending')).join('')}
        ${!isPast && !readOnly ? `<button class="plan-add-session" data-date="${date}">+<span class="plan-add-label"> Séance</span></button>` : ''}
        ${!isPast && copiedSession ? `<button class="plan-paste-session" data-date="${date}" title="Coller « ${escHtml(copiedSession.name)} »">📋<span class="plan-add-label"> Coller</span></button>` : ''}
      </div>
    </div>`;
  }

  /** Barre d'actions au-dessus d'une semaine du calendrier (charge/ACWR prévu), affichée pour la semaine
   * en cours et les semaines futures. */
  function weekActionsHtml(week) {
    const metrics = weekMetrics(week);
    const isCurrent = week === currentWeekIso();
    const today = isCurrent ? acwrToday() : null;
    const acwrText = `ACWR ${today != null ? `${window.AcwrGauge.fmt(today)} aujourd'hui, ` : ''}${window.AcwrGauge.fmt(metrics.acwr)} dimanche`;
    return `<div class="mcal-week-actions cycle-week-header" data-week="${week}">
      <div>
        <strong>Semaine du ${fmtDateFR(week)}${isCurrent ? ' (en cours)' : ''}</strong>
        <span class="caption">${Math.round(metrics.weeklyLoad)} Foster · <span title="${ACWR_HINT}">${acwrText}</span>${weekSportText(week)}</span>
      </div>
    </div>`;
  }

  // Une seule définition dans l'appli : 7 derniers jours ÷ moyenne hebdomadaire des 28 jours d'avant.
  // « dimanche » : en fin de semaine, si les séances qui restent sont faites comme prévu.
  const ACWR_HINT = "Charge des 7 derniers jours ÷ moyenne hebdomadaire des 28 jours d'avant. Dimanche : si le plan est suivi.";
  const acwrToday = () => (chronicData && Number.isFinite(chronicData.acwrToday) ? chronicData.acwrToday : null);

  /** ACWR réel d'une semaine passée, s'il figure dans l'historique de charge. */
  function pastWeekAcwr(week) {
    const hist = chronicData && Array.isArray(chronicData.weeklyHistory) ? chronicData.weeklyHistory : [];
    const found = hist.find((w) => w.week === week);
    return found && Number.isFinite(found.acwr) ? found.acwr : null;
  }

  /** Colonne « Semaine » du calendrier sur grand écran : charge, ACWR, heures (et qualité au survol) par sport.
   * Elle remplace le bandeau de semaine, gardé sur les écrans étroits (choix fait dans style.css). */
  function weekSummaryHtml(week, isPast) {
    const isCurrent = week === currentWeekIso();
    const metrics = isPast ? { weeklyLoad: pastWeekFoster(week), acwr: pastWeekAcwr(week) } : weekMetrics(week);
    const zone = window.AcwrGauge.zone(metrics.acwr);
    const stats = weekSportStats(week);
    const sports = [['Run', 'run', 'Course'], ['Ride', 'ride', 'Vélo']]
      .filter(([sport]) => stats[sport].min >= 1)
      .map(([sport, cls, label]) => {
        const { min, q, est } = stats[sport];
        const tilde = est ? '~' : '';
        const quality = q != null ? `<em title="Qualité pondérée : sub-seuil ×1 + VO2 ×2">Q ${tilde}${fmtMinutes(Math.round(q))}</em>` : '';
        return `<div class="mcal-sum-sport chip-${cls}" title="${label}"><i></i><span>${tilde}${fmtMinutes(Math.round(min))}</span>${quality}</div>`;
      }).join('');
    return `<div class="mcal-sum${isCurrent ? ' is-current' : ''}" data-week="${week}">
      <span class="mcal-sum-title">${isCurrent ? 'Cette semaine' : isPast ? 'Réalisé' : 'Prévu'}</span>
      <strong class="mcal-sum-load">${Math.round(metrics.weeklyLoad).toLocaleString('fr-FR')} <small>Foster</small></strong>
      ${isCurrent && acwrToday() != null ? `<div class="mcal-sum-acwr" title="${ACWR_HINT}"><i style="background:${window.AcwrGauge.zone(acwrToday()).color}"></i>ACWR auj. <b>${window.AcwrGauge.fmt(acwrToday())}</b></div>` : ''}
      ${zone ? `<div class="mcal-sum-acwr" title="${zone.label} : ${zone.hint}. ${ACWR_HINT}"><i style="background:${zone.color}"></i>ACWR${isPast ? '' : ' dim.'} <b>${window.AcwrGauge.fmt(metrics.acwr)}</b></div>` : ''}
      ${sports}
    </div>`;
  }

  function renderMonthCalendar() {
    const byWeek = weekView();
    const weeks = byWeek ? [currentWeek] : getMonthWeeks(currentYear, currentMonth);
    // Tous les mois visibles, y compris les jours des mois voisins en début et fin de grille : sans
    // eux, une séance du 1er janvier affichée sous décembre serait absente ou figée.
    new Set([weeks[0], monthKey(currentYear, currentMonth), addDaysIso(weeks[weeks.length - 1], 6)].map((d) => d.slice(0, 7))).forEach((mk) => {
      if (calendarCache[mk] === undefined) fetchCalendarMonth(...mk.split('-').map(Number));
    });
    const todayStr = todayIso();
    const monthStr = String(currentMonth).padStart(2, '0');

    el.monthLabel.textContent = byWeek ? fmtWeekFR(currentWeek) : fmtMonthFR(currentYear, currentMonth);
    el.monthGrid.classList.toggle('week-view', byWeek);
    const unit = byWeek ? 'Semaine' : 'Mois';
    el.prevMonth.setAttribute('aria-label', `${unit} précédent${byWeek ? 'e' : ''}`);
    el.nextMonth.setAttribute('aria-label', `${unit} suivant${byWeek ? 'e' : ''}`);
    if (el.phoneViewToggle) {
      el.phoneViewToggle.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.view === phoneView);
        b.setAttribute('aria-pressed', String(b.dataset.view === phoneView));
      });
    }

    let html = `<div class="mcal-header">${DAYS_FR.map((d) => `<div class="mcal-dayname">${d}</div>`).join('')}<div class="mcal-dayname mcal-sum-head">Semaine</div></div>`;

    for (const monIso of weeks) {
      const weekEnd = addDaysIso(monIso, 6);
      const daysHtml = Array.from({ length: 7 }, (_, i) => dayCellHtml(addDaysIso(monIso, i), byWeek || addDaysIso(monIso, i).slice(5, 7) === monthStr, todayStr)).join('');
      if (weekEnd >= todayStr) {
        html += `<div class="mcal-week-block">${weekActionsHtml(monIso)}<div class="mcal-week">${daysHtml}${weekSummaryHtml(monIso, weekEnd < todayStr)}</div></div>`;
      } else {
        // Semaine passée : bandeau d'information seul (charge réelle, heures et qualité par sport).
        html += `<div class="mcal-week-block"><div class="mcal-week-actions mcal-week-past"><div><strong>Semaine du ${fmtDateFR(monIso)}</strong>
          <span class="caption">${Math.round(pastWeekFoster(monIso))} Foster${weekSportText(monIso)}</span></div></div><div class="mcal-week">${daysHtml}${weekSummaryHtml(monIso, weekEnd < todayStr)}</div></div>`;
      }
    }

    el.monthGrid.innerHTML = html;
    if (zoneHistoryFrom && weeks[0] < zoneHistoryFrom) extendZoneHistory(weeks[0]);
  }

  /** « 21 – 27 déc. 2026 », « 28 déc. – 3 janv. 2027 ». */
  function fmtWeekFR(week) {
    const end = addDaysIso(week, 6);
    const start = week.slice(0, 7) === end.slice(0, 7) ? String(Number(week.slice(8))) : fmtDateFR(week);
    return `${start} – ${fmtDateFR(end)} ${end.slice(0, 4)}`;
  }

  /** Affiche la semaine `week` (vue semaine) ; le mois suit, pour la vue mois. */
  function setWeek(week) {
    currentWeek = week;
    const thursday = addDaysIso(week, 3);
    currentYear = Number(thursday.slice(0, 4));
    currentMonth = Number(thursday.slice(5, 7));
  }

  /** Période suivante (1) ou précédente (-1) : une semaine ou un mois selon la vue. */
  function shiftPeriod(dir) {
    if (weekView()) {
      setWeek(addDaysIso(currentWeek, 7 * dir));
    } else {
      currentMonth += dir;
      if (currentMonth < 1) { currentMonth = 12; currentYear--; }
      if (currentMonth > 12) { currentMonth = 1; currentYear++; }
    }
    renderMonthCalendar();
  }

  function setPhoneView(view) {
    if (view === phoneView) return;
    phoneView = view;
    try { localStorage.setItem('planning.phoneView', view); } catch (_) { /* ignore */ }
    if (view === 'week') {
      // Semaine en cours si le mois affiché la contient, sinon la première du mois.
      const weeks = getMonthWeeks(currentYear, currentMonth);
      if (!weeks.includes(currentWeek)) currentWeek = weeks.includes(currentWeekIso()) ? currentWeekIso() : weeks[0];
    }
    renderMonthCalendar();
  }

  /** Charge l'historique de zones réalisées par sport des semaines plus anciennes affichées dans le calendrier. */
  async function extendZoneHistory(fromWeek) {
    if (zoneHistoryExtending) return;
    zoneHistoryExtending = true;
    const gen = athleteGen;
    const until = addDaysIso(zoneHistoryFrom, -1);
    try {
      const qs = new URLSearchParams({ athleteId, start: fromWeek, end: until });
      const res = await fetch(`/api/planning/zone-history?${qs.toString()}`);
      const body = await res.json();
      if (gen !== athleteGen || !res.ok) return;
      zoneHistoryBySport = { ...(body.byWeekSport || {}), ...zoneHistoryBySport };
      zoneHistoryFrom = fromWeek;
    } catch (_) {
      return;
    } finally {
      if (gen === athleteGen) zoneHistoryExtending = false;
    }
    renderMonthCalendar();
  }

  /** Charge Foster = RPE × durée, comme pour les séances en attente. Pour les séances "hors plan"
   * (sans RPE prévu) ou en dernier recours, on retombe sur la charge réelle déjà calculée côté serveur. */
  function realSessionLoad(s, durMin) {
    if (s.rpe && durMin) return Math.round(s.rpe * durMin);
    if (Number.isFinite(s.realLoad)) return Math.round(s.realLoad);
    return Number.isFinite(s.trainingLoad) ? Math.round(s.trainingLoad) : null;
  }

  /** Couleur du sport d'une carte de séance (barre à gauche, sur grand écran). */
  function chipSportClass(type) {
    if (/trail/i.test(type)) return 'chip-trail';
    if (isRunType(type)) return 'chip-run';
    if (isBikeType(type)) return 'chip-ride';
    return type === 'WeightTraining' || type === 'Strength' ? 'chip-strength' : '';
  }

  function sessionChipHtml(s, mode) {
    const type = s.type || s.sport || '';
    const icon = sportIcon(type);
    const name = escHtml(s.name || s.seance || '');
    const durMin = s.moving_time ? Math.round(s.moving_time / 60) : (s.movingTime ? Math.round(s.movingTime / 60) : null);
    const dur = durMin ? fmtMinutes(durMin) : (s.temps || '');
    if (mode === 'pending') {
      const load = Math.round(pendingLoad(s));
      const zoneBar = chipZoneBarHtml(zoneSportSupported(s.type) ? zonesFromText(s.type, s.description) : null);
      return `<div class="session-chip pending ${chipSportClass(type)}" draggable="${!touchScreen}" data-movable="1" data-pending-id="${escHtml(s.id)}" title="${name} · Glisser pour déplacer · cliquer pour modifier">
        <span class="chip-icon">${icon}</span><span class="chip-name">${name}</span>
        ${s.qualityKind ? `<span class="chip-quality">${escHtml(s.qualityKind)}</span>` : ''}
        ${dur ? `<span class="chip-dur">${dur}</span>` : ''}
        <span class="chip-load">${load}</span>
        <button class="chip-copy" title="Copier (⌘C au survol)">⧉</button>
        <button class="chip-remove" title="Supprimer">✕</button>
        ${zoneBar}
      </div>`;
    }
    if (s.isRace) return raceChipHtml(s, name);
    const load = realSessionLoad(s, durMin);
    const isExtra = s.status === 'extra';
    const isPastRealized = s.status === 'done' || s.status === 'missed';
    // Fond du chip : réalisée (vert) / non réalisée (rouge) / hors plan (bleu) — reste constant,
    // seul le score de complétion (chip-pct) change de couleur selon le seuil (jaune <80%, vert
    // 80-120%, rouge >120%).
    const statusCls = isExtra ? ' status-extra' : (isPastRealized ? ` status-${s.status}` : '');
    const pct = isPastRealized && Number.isFinite(s.completionPct) ? s.completionPct : null;
    const pctCls = pct != null ? completionColorClass(pct) : '';
    const statusLabel = isExtra
      ? ' · Hors plan (réalisée)'
      : s.status === 'done' ? ` · Réalisée (${pct}% de la charge prévue)`
      : s.status === 'missed' ? ' · Non réalisée'
      : '';
    const cls = `session-chip real ${chipSportClass(s.realType || type)}${statusCls}${s.edited ? ' edited' : ''}${s.toDelete ? ' to-delete' : ''}`;
    const draggable = !isExtra && !s.toDelete;
    // Cliquer sur une séance passée (réalisée, manquée ou hors plan) ouvre le récap détaillé plutôt
    // que l'éditeur (qui n'a de sens que pour une séance à venir/du jour, ou une activité réelle éditable).
    const clickHint = isExtra || isPastRealized || readOnly ? 'cliquer pour voir le détail' : 'cliquer pour modifier';
    const dragHint = draggable ? 'Glisser pour déplacer · ' : '';
    const removeHint = isExtra || readOnly ? '' : ` · ✕ pour ${s.toDelete ? 'annuler la suppression' : 'supprimer'}`;
    const isPlannedAhead = s.status === 'upcoming' || s.status === 'today';
    const zoneBar = isPlannedAhead && !s.toDelete ? chipZoneBarHtml(plannedZonesForReal(s)) : '';
    const removeBtn = isExtra || readOnly ? '' : `<button class="chip-remove" title="${s.toDelete ? 'Annuler la suppression' : 'Supprimer'}">${s.toDelete ? '↺' : '✕'}</button>`;
    return `<div class="${cls}" draggable="${draggable && !touchScreen}"${draggable ? ' data-movable="1"' : ''} data-event-id="${escHtml(s.id)}" data-status="${s.status || ''}" title="${name}${statusLabel} · ${dragHint}${clickHint}${removeHint}">
      <span class="chip-icon">${icon}</span><span class="chip-name">${name}</span>
      ${dur ? `<span class="chip-dur">${dur}</span>` : ''}
      ${load != null ? `<span class="chip-load">${load}</span>` : ''}
      ${pct != null ? `<span class="chip-pct ${pctCls}">${pct}%</span>` : ''}
      ${isExtra || readOnly ? '' : '<button class="chip-copy" title="Copier (⌘C au survol)">⧉</button>'}
      ${removeBtn}
      ${zoneBar}
    </div>`;
  }

  /** Carte d'une course du calendrier : ouvre l'onglet Compétition, ou l'analyse une fois courue. */
  function raceChipHtml(s, name) {
    const done = s.status === 'done';
    const km = (done && s.realDistanceM) || s.distanceM;
    const info = [`Course ${escHtml(s.priority)}`, km ? `${(Math.round(km / 100) / 10).toLocaleString('fr-FR')} km` : '', s.dplusM && !done ? `${s.dplusM} m D+` : '', done && s.realMovingTime ? fmtTime(s.realMovingTime) : '']
      .filter(Boolean).join(' · ');
    return `<div class="session-chip real is-race" draggable="false" data-event-id="${escHtml(s.id)}" data-race="1" data-status="${s.status}" title="${name} · ${info} · cliquer pour ${done ? 'voir le détail' : "ouvrir l'onglet Compétition"}">
      <span class="chip-icon">🏁</span><span class="chip-name">${name}</span><span class="chip-dur">${info}</span>
    </div>`;
  }

  /** Mini-barre de répartition par zone en bas d'une carte de séance planifiée. */
  function chipZoneBarHtml(zones) {
    if (!zones || !zones.minutes || !zones.minutes.some((m) => m > 0)) return '';
    const parts = zoneParts(zones.minutes, zones.veryEasy);
    const label = parts.map((p) => (p.min >= 0.5 ? `${p.name} ${fmtZoneMin(p.min)}` : null)).filter(Boolean).join(' · ');
    return `<div class="chip-zonebar" title="${escHtml(label)}">${parts
      .map((p) => (p.min > 0 ? `<span style="flex:${p.min};background:${p.color}"></span>` : ''))
      .join('')}</div>`;
  }

  /** Toutes les séances réelles (Intervals.icu) actuellement en cache, tous mois confondus, dédupliquées par id (au cas où deux mois en cache se chevaucheraient). */
  function allRealSessionsInCache() {
    const byId = new Map();
    const withoutId = [];
    for (const s of Object.values(calendarCache).filter(Array.isArray).flat()) {
      if (s.id == null) { withoutId.push(s); continue; }
      if (!byId.has(s.id)) byId.set(s.id, s);
    }
    return [...byId.values(), ...withoutId];
  }

  /** Séances réelles pour une date, en appliquant les modifications/suppressions en attente (non encore envoyées). */
  function realSessionsForDate(date) {
    return allRealSessionsInCache()
      .map((s) => {
        if (s.id == null) return s;
        const key = String(s.id);
        if (pendingDeletes.has(key)) return { ...s, toDelete: true };
        const edit = pendingEdits[key];
        return edit ? { ...s, ...edit, trainingLoad: null, edited: true } : s;
      })
      .filter((s) => s.date === date);
  }

  function movePendingSession(id, date) {
    const p = pendingSessions.find((s) => s.id === id);
    if (!p && createdIds.has(id)) moveRealSession(createdIds.get(id), date);
    if (!p || !date || p.date === date) return;
    p.date = date;
    sync(`add:${p.id}`);
  }

  /** Déplace une séance déjà envoyée sur Intervals.icu vers une autre date. */
  function moveRealSession(id, date) {
    const key = String(id);
    if (pendingDeletes.has(key)) return;
    const original = findRealSessionById(key);
    if (!original) return;
    const current = pendingEdits[key] || {
      name: original.name,
      type: original.type,
      rpe: original.rpe,
      description: original.description,
      moving_time: original.moving_time || original.movingTime || 0,
      date: original.date,
    };
    if (current.date === date) return;
    pendingEdits[key] = { ...current, date };
    sync(`ev:${key}`);
  }

  /** Câble le glisser-déposer entre jours (séances en cours d'envoi et séances déjà sur Intervals.icu) vers les cellules de jour d'un conteneur. */
  function wireDragAndDrop(container, daySelector) {
    if (!container) return;
    container.addEventListener('dragstart', (e) => {
      const pendingChip = e.target.closest('.session-chip.pending');
      if (pendingChip) {
        e.dataTransfer.setData('text/plain', `pending:${pendingChip.dataset.pendingId}`);
        e.dataTransfer.effectAllowed = 'move';
        pendingChip.classList.add('dragging');
        return;
      }
      const realChip = e.target.closest('.session-chip.real[draggable="true"]');
      if (realChip && realChip.dataset.eventId) {
        e.dataTransfer.setData('text/plain', `real:${realChip.dataset.eventId}`);
        e.dataTransfer.effectAllowed = 'move';
        realChip.classList.add('dragging');
      }
    });
    container.addEventListener('dragend', (e) => {
      const chip = e.target.closest('.session-chip');
      if (chip) chip.classList.remove('dragging');
    });
    container.addEventListener('dragover', (e) => {
      const cell = e.target.closest(daySelector);
      if (!cell) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      cell.classList.add('drag-over');
    });
    container.addEventListener('dragleave', (e) => {
      const cell = e.target.closest(daySelector);
      if (cell) cell.classList.remove('drag-over');
    });
    container.addEventListener('drop', (e) => {
      const cell = e.target.closest(daySelector);
      if (!cell || !cell.dataset.date) return;
      e.preventDefault();
      cell.classList.remove('drag-over');
      const raw = e.dataTransfer.getData('text/plain');
      if (!raw) return;
      if (raw.startsWith('pending:')) {
        movePendingSession(raw.slice('pending:'.length), cell.dataset.date);
      } else if (raw.startsWith('real:')) {
        moveRealSession(raw.slice('real:'.length), cell.dataset.date);
      }
    });
  }

  /**
   * Écran tactile : appui long sur une séance, puis glisser vers un autre jour. La page défile toute
   * seule près des bords ; maintenir le doigt sur « précédent » / « suivant » (barre affichée pendant le
   * déplacement) change de semaine ou de mois sans lâcher la séance.
   */
  function wireTouchDrag(container) {
    const HOLD_MS = 350;
    const SLOP_PX = 10;
    const EDGE_PX = 70;
    const bar = document.createElement('div');
    bar.className = 'drag-nav';
    bar.innerHTML = '<span data-dir="-1"></span><span data-dir="1"></span>';
    document.body.appendChild(bar);
    let drag = null;

    const point = (e) => { const t = e.touches[0] || e.changedTouches[0]; return { x: t.clientX, y: t.clientY }; };
    const setOver = (cell) => {
      if (drag.date === (cell ? cell.dataset.date : null) && (!cell || cell.classList.contains('drag-over'))) return;
      container.querySelectorAll('.drag-over').forEach((c) => c.classList.remove('drag-over'));
      if (cell) cell.classList.add('drag-over');
      drag.date = cell ? cell.dataset.date : null;
    };

    function finish() {
      if (!drag) return;
      clearTimeout(drag.timer);
      clearTimeout(drag.navTimer);
      cancelAnimationFrame(drag.raf);
      drag.chip.removeEventListener('touchmove', onMove);
      drag.chip.removeEventListener('touchend', onEnd);
      drag.chip.removeEventListener('touchcancel', finish);
      if (drag.ghost) drag.ghost.remove();
      drag.chip.classList.remove('dragging');
      container.querySelectorAll('.drag-over').forEach((c) => c.classList.remove('drag-over'));
      bar.querySelectorAll('.on').forEach((b) => b.classList.remove('on'));
      bar.classList.remove('visible');
      drag = null;
    }

    function hoverNav(btn) {
      if (drag.nav === btn) return;
      clearTimeout(drag.navTimer);
      if (drag.nav) drag.nav.classList.remove('on');
      drag.nav = btn;
      if (!btn) return;
      btn.classList.add('on');
      const step = () => {
        if (!drag || drag.nav !== btn) return;
        shiftPeriod(Number(btn.dataset.dir));
        drag.navTimer = setTimeout(step, 900);
      };
      drag.navTimer = setTimeout(step, 450);
    }

    // Boucle active seulement pendant un déplacement.
    function tick() {
      if (!drag || !drag.active) return;
      const { x, y } = drag.pos;
      const under = document.elementFromPoint(x, y);
      const nav = under && under.closest('.drag-nav span');
      hoverNav(nav || null);
      setOver(under && !nav ? under.closest('.mcal-day') : null);
      if (!nav) {
        const top = bar.getBoundingClientRect().bottom;
        if (y < top + EDGE_PX) window.scrollBy(0, -8);
        else if (y > window.innerHeight - EDGE_PX - 50) window.scrollBy(0, 8);
      }
      drag.raf = requestAnimationFrame(tick);
    }

    function begin() {
      if (!drag) return;
      const box = drag.chip.getBoundingClientRect();
      drag.active = true;
      drag.ghost = drag.chip.cloneNode(true);
      drag.ghost.classList.add('drag-ghost');
      drag.ghost.style.width = `${box.width}px`;
      drag.offset = { x: drag.pos.x - box.left, y: drag.pos.y - box.top };
      const layer = document.createElement('div');
      layer.className = `drag-layer${container.classList.contains('week-view') ? ' week-view' : ''}`;
      const inner = document.createElement('div');
      inner.className = 'mcal-sessions';
      inner.appendChild(drag.ghost);
      layer.appendChild(inner);
      document.body.appendChild(layer);
      drag.ghost = layer;
      placeGhost();
      drag.chip.classList.add('dragging');
      const [prev, next] = bar.children;
      prev.textContent = weekView() ? '‹ Semaine précédente' : '‹ Mois précédent';
      next.textContent = weekView() ? 'Semaine suivante ›' : 'Mois suivant ›';
      bar.style.top = `${document.querySelector('.topbar').getBoundingClientRect().bottom}px`;
      bar.classList.add('visible');
      tick();
    }

    function placeGhost() {
      drag.ghost.style.transform = `translate(${drag.pos.x - drag.offset.x}px, ${drag.pos.y - drag.offset.y}px)`;
    }

    function onMove(e) {
      if (!drag) return;
      const p = point(e);
      if (!drag.active) {
        // Mouvement avant la fin de l'appui long : c'est un défilement.
        if (e.touches.length > 1 || Math.hypot(p.x - drag.pos.x, p.y - drag.pos.y) > SLOP_PX) finish();
        return;
      }
      e.preventDefault();
      drag.pos = p;
      placeGhost();
    }

    function onEnd(e) {
      if (!drag) return;
      const { active, date, key } = drag;
      if (active) e.preventDefault(); // pas de clic : la fenêtre de la séance ne doit pas s'ouvrir
      finish();
      if (!active || !date) return;
      if (key.pending) movePendingSession(key.pending, date);
      else moveRealSession(key.real, date);
    }

    container.addEventListener('touchstart', (e) => {
      if (drag) finish();
      const chip = e.target.closest('.session-chip[data-movable="1"]');
      if (!chip || e.touches.length > 1 || e.target.closest('button')) return;
      drag = { chip, pos: point(e), date: null, active: false, key: { pending: chip.dataset.pendingId, real: chip.dataset.eventId } };
      drag.timer = setTimeout(begin, HOLD_MS);
      // Écoutés sur la carte elle-même : elle continue de recevoir le geste si la grille est redessinée.
      chip.addEventListener('touchmove', onMove, { passive: false });
      chip.addEventListener('touchend', onEnd);
      chip.addEventListener('touchcancel', finish);
    }, { passive: true });
    container.addEventListener('contextmenu', (e) => { if (e.target.closest('.session-chip')) e.preventDefault(); });
  }

  function addPendingSession(date, session) {
    if (!date || !session) return;
    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingSessions.push({
      id,
      date,
      name: session.name,
      type: session.type,
      description: session.description || '',
      moving_time: session.moving_time || 0,
      rpe: session.rpe || 3,
    });
    sync(`add:${id}`);
  }

  // ── Copier / coller une séance ──
  /** Contenu prévu d'une carte du calendrier (séance en attente, ou séance Intervals.icu avec sa
   * modification en attente appliquée). Les séances réalisées sont copiées telles que prévues. */
  function sessionContentFromChip(chip) {
    if (chip.dataset.pendingId) {
      const p = findPending(chip.dataset.pendingId);
      return p ? { name: p.name, type: p.type, description: p.description, moving_time: p.moving_time, rpe: p.rpe } : null;
    }
    if (!chip.dataset.eventId) return null;
    const original = findRealSessionById(chip.dataset.eventId);
    if (!original || original.status === 'extra' || original.isRace) return null;
    const s = { ...original, ...(pendingEdits[String(original.id)] || {}) };
    return {
      name: s.name || 'Séance',
      type: s.type || 'Run',
      description: s.description || '',
      moving_time: s.moving_time || s.movingTime || 0,
      rpe: s.rpe || 3,
    };
  }

  function copySessionFromChip(chip) {
    const content = sessionContentFromChip(chip);
    if (!content) return;
    copiedSession = content;
    updateClipboardBar();
    renderMonthCalendar();
  }

  function pasteSession(date) {
    if (!copiedSession || !date || date < todayIso()) return;
    addPendingSession(date, copiedSession);
  }

  function clearCopiedSession() {
    copiedSession = null;
    updateClipboardBar();
    renderMonthCalendar();
  }

  function updateClipboardBar() {
    if (!el.clipboardBar) return;
    el.clipboardBar.style.display = copiedSession ? 'flex' : 'none';
    if (copiedSession) {
      el.clipboardLabel.textContent = `${sportIcon(copiedSession.type)} « ${copiedSession.name} » copiée — 📋 Coller sur un jour${touchScreen ? '' : ' (ou ⌘V au survol) · Échap pour vider'}`;
    }
  }

  function addManualPlanSession(date) {
    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Ajoutée au calendrier seulement à l'enregistrement : « Annuler » ne laisse rien.
    draftSession = { id, date, name: 'Séance libre', type: 'Run', description: '- Séance libre 45m', moving_time: 45 * 60, rpe: 3 };
    openEditModal(id);
  }

  // ── Édition d'une séance : titre / RPE / description uniquement — la durée (et donc la charge
  // Foster) est toujours dérivée automatiquement de la description, seule source de vérité. ──
  // ── Temps par zone (4 zones de l'athlète : EF / zone grise / sub-seuil / VO2) ──
  // Mêmes zones et couleurs que le graphique "Travail par zone" ; bornes calculées côté serveur à
  // partir de l'allure seuil (CAP) ou de la FTP (vélo) de l'athlète.
  const zoneSportSupported = (type) => ['Run', 'Ride'].includes(SPORT_TYPE_MAP[type] || type);
  const fmtZoneMin = (m) => (m >= 60 ? fmtMinutes(m) : `${Math.round(m)}min`);
  /** Distance estimée d'une étape / d'une zone (CAP, d'après l'allure visée). */
  const fmtEstKm = (km) => `~${km >= 10 ? km.toFixed(1) : km.toFixed(2)} km`;
  /** Infobulle d'une étape planifiée : zone · durée · cible demandée (allure ou watts) · distance estimée. */
  const stepTitle = (st, name) => [st.label, name, fmtZoneMin(st.min), st.target, st.km > 0 ? fmtEstKm(st.km) : null].filter(Boolean).join(' · ');

  /** Zones à afficher, de la plus facile à la plus dure. `veryEasy` : minutes à RPE 1 (séances au RPE),
   * sorties de l'EF pour avoir leur propre couleur ; null = pas de ligne « Très facile ». */
  function zoneParts(minutes, veryEasy = null) {
    const parts = ZONE_NAMES.map((name, i) => ({ zone: i, name, color: ZONE_COLORS[i], min: minutes[i] - (i === 0 ? veryEasy || 0 : 0) }));
    return veryEasy == null ? parts : [{ zone: VERY_EASY, name: VERY_EASY_NAME, color: VERY_EASY_COLOR, min: veryEasy }, ...parts];
  }

  /** Couleur, nom et hauteur (%) d'une étape dans les déroulés (zone null = sans allure ni puissance exploitable). */
  function stepLook(st) {
    if (st.veryEasy) return { color: VERY_EASY_COLOR, name: VERY_EASY_NAME, height: 28 };
    if (st.zone == null) return { color: 'var(--border)', name: 'Sans zone', height: 25 };
    return { color: ZONE_COLORS[st.zone], name: ZONE_NAMES[st.zone], height: 40 + st.zone * 20 };
  }

  /** Une barre par étape : largeur = durée, hauteur / couleur = zone. */
  const stepBarsHtml = (steps) => steps
    .map((st) => {
      const { color, name, height } = stepLook(st);
      return `<span style="flex:${st.min};height:${height}%;background:${color}" title="${escHtml(stepTitle(st, name))}"></span>`;
    })
    .join('');

  /** Barre 100 % empilée des minutes par zone. */
  function zoneStackHtml(minutes, veryEasy) {
    const total = minutes.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return '<div class="zone-stack empty"></div>';
    return `<div class="zone-stack">${zoneParts(minutes, veryEasy)
      .map((p) => (p.min > 0
        ? `<span style="flex:${p.min};background:${p.color}" title="${p.name} : ${fmtZoneMin(p.min)} (${Math.round((p.min / total) * 100)} %)"></span>`
        : ''))
      .join('')}</div>`;
  }

  /** Déroulé d'une séance planifiée : une barre par étape, largeur = durée, hauteur/couleur = zone. */
  function zoneProfileHtml(steps) {
    const total = steps.reduce((a, st) => a + st.min, 0);
    if (!(total > 0)) return '';
    return `<div class="zone-profile">${stepBarsHtml(steps)}</div>`;
  }

  /** Ligne dépliable "Fréquence cardiaque" sous le déroulé réalisé : même grille et même largeur que
   * les barres prévu / réalisé, remplie par loadRecapHr (un segment par intervalle). */
  function hrRowHtml(widthPct) {
    return `<details class="recap-hr" id="recapHr"><summary>Fréquence cardiaque</summary>
      <div class="zone-stack-row hr-row"><span class="zone-stack-label">FC</span>
        <div class="zone-timeline hr-timeline"><div class="zone-timeline-inner" id="hrInner" style="width:${widthPct}%"><p class="caption">Chargement…</p></div></div>
        <span class="zone-stack-total" id="hrRange"></span></div>
      <div class="hr-legend" id="hrLegend"></div></details>`;
  }

  /**
   * Bloc "Temps par zone". `planned` / `realized` : minutes [4] ou null. Avec les deux : barres
   * prévu/réalisé + écart par zone ; avec un seul : durée et % par zone.
   */
  /** Déroulé chronologique sur une échelle commune (`scaleMin`) pour comparer prévu et réalisé :
   * un segment par étape / intervalle (zone null = intervalle sans allure ni puissance exploitable). */
  function zoneTimelineHtml(steps, scaleMin) {
    const total = steps.reduce((a, st) => a + st.min, 0);
    if (!(total > 0)) return '<div class="zone-timeline"></div>';
    return `<div class="zone-timeline"><div class="zone-timeline-inner" style="width:${Math.min(100, (total / scaleMin) * 100)}%">${stepBarsHtml(steps)}</div></div>`;
  }

  /**
   * Bloc "Temps par zone". `planned` / `realized` : minutes [4] ou null. `plannedSteps` /
   * `realizedSteps` ([{ zone, min }]) : déroulé de la séance (étapes prévues, intervalles réalisés),
   * affiché à la place de la barre empilée correspondante quand il est connu. Séance au RPE à venir :
   * `veryEasy` (minutes à RPE 1) ajoute la ligne verte, `rpeTargets` remplace les bornes ; face au
   * réalisé (classé à l'allure), le vert ne se voit que dans le déroulé prévu.
   */
  function zoneBlockHtml({ planned, realized, steps, realizedSteps, bounds, targetBounds, rpeTargets, veryEasy, km, hrSlot = false }) {
    const both = planned && realized;
    const totalOf = (arr) => (arr ? arr.reduce((a, b) => a + b, 0) : 0);
    const main = realized || planned;
    const mainTotal = totalOf(main);
    const stackRow = (label, arr) => `<div class="zone-stack-row"><span class="zone-stack-label">${label}</span>${zoneStackHtml(arr, arr === planned ? veryEasy : null)}<span class="zone-stack-total">${fmtZoneMin(totalOf(arr))}</span></div>`;
    // Analyse d'une séance réalisée : déroulés prévu / réalisé alignés sur la même échelle de temps.
    const hasTimelines = realized && ((steps && steps.length) || (realizedSteps && realizedSteps.length));
    const stepsTotal = (arr) => (arr ? arr.reduce((a, st) => a + st.min, 0) : 0);
    const scale = Math.max(stepsTotal(steps), stepsTotal(realizedSteps), 1);
    const timelineRow = (label, st, arr) => (st && st.length
      ? `<div class="zone-stack-row"><span class="zone-stack-label">${label}</span>${zoneTimelineHtml(st, scale)}<span class="zone-stack-total">${fmtZoneMin(stepsTotal(st))}</span></div>`
      : stackRow(label, arr));

    // Distance estimée (CAP planifiée) : seulement dans le tableau d'une séance à venir.
    const withKm = !both && planned && Array.isArray(km) && km.some((k) => k > 0);
    const headers = both ? ['Zone', 'Bornes', 'Prévu', 'Réalisé', 'Écart'] : ['Zone', 'Bornes', 'Durée', '%', ...(withKm ? ['Distance'] : [])];
    // Bornes : celles demandées par la séance quand une allure ou une puissance précise est visée (la ligne garde la
    // couleur de la zone où tombe le milieu de la cible), sinon celles de la zone.
    const boundsCell = (i) => {
      const rpe = !both && rpeTargets && rpeTargets[i];
      const pace = targetBounds && targetBounds[i];
      if (rpe) return `<span title="RPE demandé">${escHtml([pace, rpe].filter(Boolean).join(' · '))}</span>`;
      if (i === VERY_EASY) return '<span class="caption">RPE 1</span>';
      const target = targetBounds && targetBounds[i];
      if (target) return `<span title="${escHtml(`Demandé par la séance${bounds && bounds[i] ? ` (zone : ${bounds[i]})` : ''}`)}">${escHtml(target)}</span>`;
      return bounds && bounds[i] ? `<span class="caption">${escHtml(bounds[i])}</span>` : '–';
    };
    const rows = zoneParts(main, both || !planned ? null : veryEasy).map(({ zone: i, name, color, min }) => {
      const cells = [
        `<span class="zone-dot" style="background:${color}"></span>${name}`,
        boundsCell(i),
      ];
      if (both) {
        const diff = Math.round(realized[i] - planned[i]);
        cells.push(fmtZoneMin(planned[i]), fmtZoneMin(realized[i]), diff === 0 ? '=' : `${diff > 0 ? '+' : '−'}${fmtZoneMin(Math.abs(diff))}`);
      } else {
        cells.push(fmtZoneMin(min), mainTotal > 0 ? `${Math.round((min / mainTotal) * 100)} %` : '–');
        if (withKm) cells.push(km[i] > 0 ? fmtEstKm(km[i]) : '–');
      }
      const empty = both ? planned[i] < 0.5 && realized[i] < 0.5 : min < 0.5;
      return `<tr${empty ? ' class="zone-row-empty"' : ''}>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
    }).join('');

    const totalKm = withKm ? km.reduce((a, b) => a + b, 0) : 0;
    const meta = totalKm > 0 ? `${fmtEstKm(totalKm)} estimés` : '';
    return `<div class="zone-block">
      <div class="zone-block-head"><h4>Temps par zone</h4>${meta ? `<span class="caption">${meta}</span>` : ''}</div>
      ${hasTimelines
        ? `${planned ? timelineRow('Prévu', steps, planned) : ''}${timelineRow('Réalisé', realizedSteps, realized)}${hrSlot && realizedSteps && realizedSteps.length ? hrRowHtml(Math.min(100, (stepsTotal(realizedSteps) / scale) * 100)) : ''}`
        : `${steps && steps.length ? zoneProfileHtml(steps) : ''}${planned ? stackRow('Prévu', planned) : ''}${realized ? stackRow('Réalisé', realized) : ''}`}
      <table class="zone-table"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>
    </div>`;
  }

  /** Zones prévues d'une séance réelle à venir (modification en attente appliquée) : celles du
   * workout_doc Intervals.icu si la description n'a pas changé, sinon déduites de la description. */
  function plannedZonesForReal(s) {
    if (!s.edited) return s.zones;
    const original = findRealSessionById(s.id);
    if (original && s.description === (original.description || '') && s.type === original.type) return original.zones;
    return zoneSportSupported(s.type) ? zonesFromText(s.type, s.description) : null;
  }

  /** Zones de la description en cours d'édition : undefined = calcul en cours, null = aucune. */
  function editZonesData() {
    const desc = el.editDescription.value;
    if (!zoneSportSupported(editingType)) return null;
    if (editingRealId) {
      const original = findRealSessionById(editingRealId);
      if (original && desc === (original.description || '') && editingType === original.type && original.zones) return original.zones;
    }
    return zonesFromText(editingType, desc);
  }

  function updateEditZones() {
    if (!el.editZoneBlock) return;
    const z = editZonesData();
    if (z === undefined) {
      return; // calcul en cours : le bloc apparaît dès que les zones arrivent
    }
    if (!z) {
      el.editZoneBlock.innerHTML = '';
      return;
    }
    el.editZoneBlock.innerHTML = zoneBlockHtml({
      planned: z.minutes,
      steps: z.steps,
      bounds: z.bounds,
      targetBounds: z.targetBounds,
      rpeTargets: z.rpeTargets,
      veryEasy: z.veryEasy,
      km: z.km,
    });
  }

  /** Affiche en direct la durée/charge estimées + le schéma d'intensité, à partir de la description + RPE saisis. */
  function updateEditComputedInfo() {
    const minutes = parseDescriptionDurationMinutes(el.editDescription.value);
    const rpe = Math.min(10, Math.max(1, parseInt(el.editRpe.value) || 3));
    el.editComputedInfo.textContent = `Charge Foster : ${minutes > 0 ? Math.round(minutes * rpe) : '–'}`;
    updateEditZones();
  }

  function fillEditForm(p) {
    el.editName.value = p.name;
    el.editRpe.value = p.rpe || 3;
    el.editDescription.value = p.description || '';
    updateEditComputedInfo();
  }

  function openEditModal(pendingId) {
    const p = findPending(pendingId);
    if (!p) return;
    editingPendingId = pendingId;
    editingRealId = null;
    editingType = p.type;
    if (el.editZoneBlock) el.editZoneBlock.innerHTML = '';
    fillEditForm(p);
    el.editMoveDate.value = p.date;
    if (el.editDelete) el.editDelete.textContent = 'Supprimer';

    el.editModal.style.display = 'flex';
  }

  /** Ouvre l'éditeur pour une séance déjà présente sur Intervals.icu. */
  function openEditModalForReal(id) {
    const original = findRealSessionById(id);
    if (!original) return;
    editingRealId = String(id);
    editingPendingId = null;
    const staged = pendingEdits[editingRealId];
    const base = {
      name: original.name,
      date: original.date,
      type: original.type || 'Run',
      moving_time: original.moving_time || original.movingTime || 0,
      rpe: original.rpe || 3,
      description: original.description || '',
    };
    editingType = (staged && staged.type) || base.type;
    if (el.editZoneBlock) el.editZoneBlock.innerHTML = '';
    fillEditForm(staged || base);
    el.editMoveDate.value = (staged || base).date;
    if (el.editDelete) el.editDelete.textContent = pendingDeletes.has(editingRealId) ? 'Annuler la suppression' : 'Supprimer';

    el.editModal.style.display = 'flex';
  }

  function closeEditModal() {
    draftSession = null;
    editingPendingId = null;
    editingRealId = null;
    el.editModal.style.display = 'none';
  }

  /** L'ajout a pu aboutir pendant que sa fenêtre était ouverte : on modifie alors la séance créée. */
  function followCreated() {
    if (!editingPendingId || findPending(editingPendingId) || !createdIds.has(editingPendingId)) return;
    editingRealId = createdIds.get(editingPendingId);
    editingPendingId = null;
  }

  function saveEditModal() {
    if (readOnly) {
      const id = editingRealId;
      const date = el.editMoveDate.value;
      closeEditModal();
      if (id && date) moveRealSession(id, date);
      return;
    }
    const description = el.editDescription.value;
    const parsedMin = parseDescriptionDurationMinutes(description);
    const name = el.editName.value.trim() || 'Séance';
    const rpe = Math.min(10, Math.max(1, parseInt(el.editRpe.value) || 3));
    let key = null;

    followCreated();
    if (editingPendingId) {
      const p = findPending(editingPendingId);
      if (!p) return closeEditModal();
      if (p === draftSession) pendingSessions.push(p);
      key = `add:${p.id}`;
      const fallbackMin = Math.round((p.moving_time || 0) / 60) || 45;
      Object.assign(p, {
        date: el.editMoveDate.value || p.date,
        name,
        rpe,
        description,
        moving_time: Math.round((parsedMin > 0 ? parsedMin : fallbackMin) * 60),
        qualityKind: null,
        qualityParams: null,
      });
    } else if (editingRealId) {
      const previous = pendingEdits[editingRealId] || findRealSessionById(editingRealId);
      if (!previous) return closeEditModal();
      const fallbackMin = Math.round((previous.moving_time || previous.movingTime || 0) / 60) || 45;
      const next = {
        name,
        rpe,
        description,
        moving_time: Math.round((parsedMin > 0 ? parsedMin : fallbackMin) * 60),
        date: el.editMoveDate.value || previous.date,
        type: previous.type,
      };
      // Rien de changé : rien à envoyer.
      const same = next.name === (previous.name || 'Séance') && next.rpe === Math.round(previous.rpe || 3)
        && next.description === (previous.description || '') && next.date === previous.date;
      if (!same) {
        pendingEdits[editingRealId] = next;
        key = `ev:${editingRealId}`;
      }
    }
    closeEditModal();
    if (key) sync(key);
  }

  /** Toutes les séances réelles (Intervals.icu) actuellement en cache, tous mois confondus. */
  function findRealSessionById(id) {
    return allRealSessionsInCache().find((s) => String(s.id) === String(id));
  }

  // ── Fenêtre d'une séance passée (réalisée, manquée ou hors plan) : métriques de base, puis
  // analyse avancée (temps par zone prévu / réalisé + détail par intervalle) chargée dans la foulée. ──
  let recapId = null;
  let recapGen = 0; // une analyse encore en chargement est ignorée si une autre séance a été ouverte

  function metricTile(label, value, sub) {
    if (value == null || value === '') return '';
    return `<div class="metric-tile"><span class="metric-label">${label}</span><span class="metric-value">${value}</span>${sub ? `<span class="metric-sub">${sub}</span>` : ''}</div>`;
  }

  function openRecapModal(id) {
    const s = findRealSessionById(id);
    if (!s || !el.recapModal) return;
    const isExtra = s.status === 'extra';
    const isMissed = s.status === 'missed';
    const sportKey = SPORT_TYPE_MAP[s.type] || s.type;
    const isBike = sportKey === 'Ride';

    el.recapTitle.textContent = `${sportIcon(s.type)} ${s.name || 'Séance'} — ${fmtDateFR(s.date)}`;

    let html = '';
    if (isExtra) {
      html += `<p class="pill pill-orange">Hors plan</p>`;
    } else if (isMissed) {
      html += `<p class="pill pill-red">Non réalisée</p>`;
    } else {
      // Le pill reste vert (réalisée) ; seul le % lui-même est coloré selon le seuil de complétion.
      const pctCls = completionColorClass(s.completionPct);
      const pctSpan = s.completionPct != null ? ` · <span class="chip-pct ${pctCls}">${s.completionPct}%</span>` : '';
      html += `<p class="pill pill-green">Réalisée${pctSpan}</p>`;
    }

    let tiles = '';
    if (isMissed) {
      tiles += metricTile('Charge prévue', s.plannedLoad);
      tiles += metricTile('RPE prévu', s.rpe);
    } else {
      tiles += metricTile('Temps', s.realMovingTime ? fmtTime(s.realMovingTime) : null);
      tiles += metricTile('Distance', s.realDistanceM ? `${(s.realDistanceM / 1000).toFixed(1)} km` : null);
      tiles += metricTile('D+', s.realElevationM ? `${Math.round(s.realElevationM)} m` : null);
      if (isBike) {
        tiles += metricTile('Puissance moy.', s.realAvgWatts != null ? `${s.realAvgWatts} W` : null);
        tiles += metricTile('Puissance norm.', s.realNormPower != null ? `${s.realNormPower} W` : null);
      } else {
        tiles += metricTile('Allure moy.', fmtPaceFromSpeed(s.realAvgSpeedMs));
        tiles += metricTile('Puissance moy.', s.realAvgWatts != null ? `${s.realAvgWatts} W` : null);
      }
      tiles += metricTile('FC moy.', s.realAvgHr != null ? `${s.realAvgHr} bpm` : null);
      // RPE et charge Foster (RPE × minutes) dans la même carte.
      tiles += metricTile(
        'RPE · Foster',
        `${s.realRpe ?? '–'} · ${s.realLoad ?? '–'}`,
        isExtra ? null : `prévu ${s.rpe ?? '–'} · ${s.plannedLoad ?? '–'}`
      );
    }
    html += `<div class="metric-grid">${tiles}</div>`;
    const hasNotes = !isMissed && s.activityId != null && s.noteAuthorId != null;
    if (hasNotes) html += `<div id="recapNotes"><p class="caption">Chargement de la note…</p></div>`;
    if (!isMissed && s.realNote) html += `<p class="recap-note">${escHtml(s.realNote)}</p>`;

    // Analyse avancée : vraie activité (pas une séance manquée) de course à pied/trail ou de vélo.
    const activityId = !isMissed && s.activityId != null ? s.activityId : null;
    const analysisSport = isBike ? 'Ride' : (sportKey === 'Run' ? 'Run' : null);
    if (activityId && analysisSport) html += `<div id="recapAnalysis"><p class="caption">Chargement de l'analyse…</p></div>`;

    el.recapBody.innerHTML = html;
    // Téléphone : déplacer, copier et supprimer se font ici (pas de petits boutons sur les cartes).
    recapId = String(s.id);
    if (el.recapActions) {
      const edit = pendingEdits[recapId];
      el.recapActions.style.display = isExtra || s.isRace ? 'none' : '';
      document.querySelectorAll('#recapModal .recap-edit').forEach((n) => { n.style.display = isExtra || s.isRace ? 'none' : ''; });
      if (el.recapClose) el.recapClose.textContent = 'Fermer';
      el.recapMoveDate.value = edit ? edit.date : s.date;
      el.recapMoveDate.disabled = pendingDeletes.has(recapId);
      if (el.recapDelete) el.recapDelete.textContent = pendingDeletes.has(recapId) ? 'Annuler la suppression' : 'Supprimer';
    }
    el.recapModal.style.display = 'flex';
    const gen = ++recapGen;
    if (hasNotes) loadRecapNotes(s.activityId, gen);
    if (activityId && analysisSport) loadRecapAnalysis(activityId, analysisSport, isExtra ? null : s.zones || null, gen);
  }

  /** Notes laissées par l'athlète sur Intervals.icu, sous les métriques de la séance. */
  async function loadRecapNotes(activityId, gen) {
    const target = () => (gen === recapGen ? document.getElementById('recapNotes') : null);
    try {
      const res = await fetch(`/api/planning/activity/${encodeURIComponent(activityId)}/notes?${new URLSearchParams({ athleteId })}`);
      const body = await res.json();
      if (!target()) return;
      if (!res.ok) throw new Error(body.error || 'Erreur de chargement.');
      target().innerHTML = body.notes.length
        ? `<div class="athlete-note"><h4>Note de l'athlète</h4>${body.notes.map((n) => `<p>${escHtml(n.text)}</p>`).join('')}</div>`
        : '';
    } catch (e) {
      if (target()) target().innerHTML = `<p class="caption">Note de l'athlète indisponible : ${escHtml(e.message)}</p>`;
    }
  }

  async function loadRecapAnalysis(activityId, sportKey, plannedZones, gen) {
    const target = () => (gen === recapGen ? document.getElementById('recapAnalysis') : null);
    const athleteAtStart = athleteGen;
    try {
      const params = { athleteId, sportKey };
      // Étapes de travail prévues : le serveur recalcule les tours si ceux de la montre n'y correspondent pas.
      const wt = plannedZones && Array.isArray(plannedZones.workTargets) ? plannedZones.workTargets : [];
      if (wt.length) params.targets = JSON.stringify(wt.map((t) => [t.secs, t.lo, t.hi, t.unit]));
      const qs = new URLSearchParams(params).toString();
      const res = await fetch(`/api/planning/activity/${encodeURIComponent(activityId)}/intervals?${qs}`);
      const body = await res.json();
      if (athleteAtStart !== athleteGen || !target()) return;
      if (!res.ok) throw new Error(body.error || 'Erreur de chargement.');
      const checks = checkIntervalTargets(body.intervals, plannedZones && plannedZones.workTargets, sportKey);
      target().innerHTML = realizedZoneBlockHtml(body.zones, plannedZones, body.intervals)
        + `<div class="recap-section${workOnly ? ' only-work' : ''}" id="recapIntervals"><div class="recap-section-head"><h4>Détail par intervalle</h4>${(body.intervals || []).some(isRestLap) ? `<label class="work-only-toggle"><input type="checkbox" id="workOnlyToggle"${workOnly ? ' checked' : ''}> Intervalles seulement</label>` : ''}</div>${targetSummaryHtml(checks, sportKey)}<div class="intervals-scroll">${intervalsTableHtml(body.intervals, sportKey, checks)}</div></div>`;
      const tog = document.getElementById('workOnlyToggle');
      if (tog) {
        tog.addEventListener('change', () => {
          workOnly = tog.checked;
          try { localStorage.setItem('cap.recapWorkOnly', workOnly ? '1' : '0'); } catch (e) { /* stockage indisponible */ }
          document.getElementById('recapIntervals').classList.toggle('only-work', workOnly);
        });
      }
      const det = document.getElementById('recapHr');
      if (det) det.addEventListener('toggle', () => det.open && loadRecapHr(activityId, body.intervals, gen), { once: false });
    } catch (e) {
      if (target()) target().innerHTML = `<p class="alert alert-error">${escHtml(e.message)}</p>`;
    }
  }

  // Tableau des intervalles : masquer échauffement, récups et retour au calme (choix mémorisé).
  let workOnly = (() => {
    try { return localStorage.getItem('cap.recapWorkOnly') === '1'; } catch (e) { return false; }
  })();
  const isRestLap = (r) => ['WARMUP', 'COOLDOWN', 'REST', 'RECOVERY'].includes(r.type);

  // Courbe de FC de la séance (section dépliable sous "Temps par zone"), chargée à la 1re ouverture.
  // Un segment par intervalle, de même largeur que son segment du déroulé réalisé : la courbe tombe
  // exactement sous chaque intervalle. Couleur = zone FC de l'athlète.
  const hexAlpha = (hex, a) => {
    const n = parseInt(String(hex).replace('#', ''), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  };
  const HR_ZONE_COLORS = ['#94a3b8', '#3b82f6', '#22c55e', '#eab308', '#f97316', '#ef4444', '#b91c1c'];
  async function loadRecapHr(activityId, intervals, gen) {
    const inner = () => (gen === recapGen ? document.getElementById('hrInner') : null);
    if (!inner() || inner().dataset.loaded) return;
    inner().dataset.loaded = '1';
    try {
      const res = await fetch(`/api/planning/activity/${encodeURIComponent(activityId)}/heartrate?${new URLSearchParams({ athleteId })}`);
      const body = await res.json();
      if (!inner()) return;
      if (!res.ok) throw new Error(body.error || 'Erreur de chargement.');
      const sr = body.series;
      if (!sr || !sr.hr.some((v) => v > 0)) {
        inner().innerHTML = '<p class="caption">Pas de fréquence cardiaque enregistrée.</p>';
        return;
      }
      const zones = Array.isArray(sr.zones) && sr.zones.length ? sr.zones : null;
      const zoneOf = (bpm) => {
        if (!zones) return 3;
        let z = 0;
        while (z < zones.length - 1 && bpm > zones[z]) z++;
        return Math.min(z, HR_ZONE_COLORS.length - 1);
      };
      const vals = sr.hr.filter((v) => v > 0);
      const lo = Math.floor(Math.min(...vals) / 5) * 5 - 5;
      const hi = Math.ceil(Math.max(...vals) / 5) * 5 + 5;
      const yOf = (v) => 100 - ((v - lo) / (hi - lo)) * 100;

      // Échantillons [a, b] (indices des flux) de chaque segment du déroulé réalisé.
      const steps = (intervals || []).filter((r) => r.movingTime > 0);
      const indexed = steps.length && steps.every((r) => r.startIndex != null && r.endIndex != null);
      const segments = indexed
        ? steps.map((r) => ({ a: r.startIndex, b: r.endIndex, min: r.movingTime / 60, zone: r.zone, label: `#${r.index}${r.typeLabel ? ' ' + r.typeLabel : ''}` }))
        : [{ a: 0, b: (sr.hr.length - 1) * sr.step, min: 1, label: '' }];

      const svgFor = (seg) => {
        const pts = [];
        for (let j = Math.ceil(seg.a / sr.step); j * sr.step <= seg.b && j < sr.hr.length; j++) if (sr.hr[j] > 0) pts.push(sr.hr[j]);
        if (!pts.length) return { svg: '', avg: null };
        const n = pts.length;
        const x = (k) => (n === 1 ? 50 : (k / (n - 1)) * 100);
        // Morceaux de courbe consécutifs de même zone, chacun dans sa couleur.
        let paths = '';
        let start = 0;
        for (let k = 1; k <= n; k++) {
          if (k === n || zoneOf(pts[k]) !== zoneOf(pts[start])) {
            const from = Math.max(0, start - 1 + (start === 0 ? 1 : 0));
            const d = [];
            for (let q = from; q < Math.min(n, k + 1); q++) d.push(`${x(q).toFixed(2)},${yOf(pts[q]).toFixed(2)}`);
            if (d.length === 1) d.push(d[0]);
            paths += `<polyline points="${d.join(' ')}" stroke="${HR_ZONE_COLORS[zoneOf(pts[start])]}" />`;
            start = k;
          }
        }
        const avg = Math.round(pts.reduce((s2, v) => s2 + v, 0) / n);
        return { svg: `<svg viewBox="0 0 100 100" preserveAspectRatio="none" class="hr-svg">${paths}</svg>`, avg };
      };
      inner().innerHTML = segments
        .map((seg) => {
          const { svg, avg } = svgFor(seg);
          const title = [seg.label, avg != null ? `FC moy ${avg} bpm` : ''].filter(Boolean).join(' · ');
          // Bande transparente de la zone de travail (allure) de l'intervalle, comme la barre "Réalisé".
          const band = seg.zone != null ? `background:${hexAlpha(ZONE_COLORS[seg.zone], 0.16)};` : '';
          return `<span style="flex:${seg.min};${band}" title="${escHtml([title, seg.zone != null ? ZONE_NAMES[seg.zone] : ''].filter(Boolean).join(' · '))}">${svg}</span>`;
        })
        .join('');
      const range = document.getElementById('hrRange');
      if (range) range.textContent = `${Math.min(...vals)}–${Math.max(...vals)}`;
      const legend = document.getElementById('hrLegend');
      if (legend && zones) {
        legend.innerHTML = zones.slice(0, HR_ZONE_COLORS.length).map((z, i) => {
          const from = i === 0 ? null : zones[i - 1];
          const txt = i === 0 ? `≤ ${z}` : i === zones.length - 1 || z >= 250 ? `> ${from}` : `${from + 1}–${z}`;
          return `<span><i style="background:${HR_ZONE_COLORS[i]}"></i>Z${i + 1} ${txt}</span>`;
        }).join('');
      }
    } catch (e) {
      if (inner()) inner().innerHTML = `<p class="caption">FC indisponible : ${escHtml(e.message)}</p>`;
    }
  }

  function closeRecapModal() {
    recapGen++;
    el.recapModal.style.display = 'none';
  }

  // Intervalle vallonné : zone fixée par la VAP ou la puissance plutôt que par l'allure.
  const ZONE_BASIS_TAG = {
    gap: ' <span class="caption" title="Intervalle vallonné : zone d\'après la VAP (allure ajustée à la pente)">VAP</span>',
    watts: ' <span class="caption" title="Intervalle vallonné : zone d\'après la puissance (% FTP course)">W</span>',
  };
  const INTERVAL_TYPE_CAPTION = (label) => (label ? `<span class="caption">(${escHtml(label)})</span>` : '');

  // Tolérance avant de déclarer un intervalle hors cible : ~5 s/km à 4:00/km, quelques watts.
  const TARGET_TOLERANCE = { speed: 0.02, watts: 0.03 };

  /** Vitesse (CAP, m/s) ou puissance (vélo, W) d'un intervalle réalisé, comparable à une cible. */
  function intervalTargetValue(r, unit) {
    if (unit === 'watts') return r.wattsEstimated ? null : r.avgWatts;
    return r.zoneBasis === 'gap' && r.gapMs ? r.gapMs : r.avgSpeedMs;
  }

  /** Ressemblance (0 à ~1,5) entre un intervalle réalisé et une étape prévue : durée proche
   * (×0,6 à ×1,6, sinon exclu) et intensité proche de la cible. 0 = appariement impossible. */
  function targetMatchScore(r, t) {
    const ratio = r.movingTime / t.secs;
    if (!(ratio >= 0.6 && ratio <= 1.6)) return 0;
    const dur = Math.min(ratio, 1 / ratio);
    const v = intervalTargetValue(r, t.unit);
    const mid = t.hi != null ? (t.lo + t.hi) / 2 : t.lo;
    const close = v > 0 && mid > 0 ? Math.exp(-Math.abs(v / mid - 1) / 0.06) : 0;
    return dur * (0.5 + close);
  }

  /**
   * Intervalles réalisés comparés aux étapes de travail prévues (workTargets, dans l'ordre).
   * Les tours de la montre ne correspondent pas un à un aux étapes (tours auto au km pendant
   * l'échauffement, récupérations…) : on cherche, en gardant l'ordre, l'appariement étape -> tour
   * qui maximise la ressemblance (durée et allure / puissance proches de la cible), chaque tour
   * servant au plus une fois. Échauffement, retour au calme et repos typés par Intervals.icu exclus.
   * Renvoie Map(index d'intervalle -> { status: 'ok' | 'high' | 'low' | 'rpe', label, approx, delta }).
   */
  function checkIntervalTargets(rows, targets, sportKey) {
    const out = new Map();
    if (!rows || !rows.length || !Array.isArray(targets) || !targets.length) return out;
    const laps = rows.filter((r) => r.movingTime > 0 && !['WARMUP', 'COOLDOWN', 'REST', 'RECOVERY'].includes(r.type));
    const n = targets.length;
    const m = laps.length;
    // best[i][j] : meilleur score avec les i premières étapes et les j premiers tours.
    const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        const sc = targetMatchScore(laps[j - 1], targets[i - 1]);
        best[i][j] = Math.max(best[i - 1][j], best[i][j - 1], sc > 0 ? best[i - 1][j - 1] + sc : 0);
      }
    }
    const pairs = [];
    for (let i = n, j = m; i > 0 && j > 0;) {
      if (best[i][j] === best[i - 1][j]) i--;
      else if (best[i][j] === best[i][j - 1]) j--;
      else {
        pairs.unshift([laps[j - 1], targets[i - 1]]);
        i--;
        j--;
      }
    }
    for (const [r, t] of pairs) {
      if (t.rpe) { // étape au RPE : aucune allure demandée, donc rien à juger
        out.set(r.index, { status: 'rpe', label: t.rpe });
        continue;
      }
      const v = intervalTargetValue(r, t.unit);
      if (!(v > 0)) continue;
      // Cible en plage : la plage fait déjà la tolérance, on n'ajoute que la moitié de la marge.
      // Cible en plage : aucune marge (choix de Nathan), comparée à la précision affichée (s/km
      // entières, watts entiers). Cible à valeur unique : marge TARGET_TOLERANCE.
      const isRange = t.hi != null && t.hi - t.lo > 1e-6;
      let status = 'ok';
      let delta = 0;
      if (isRange) {
        const q = t.unit === 'speed' ? (x) => -Math.round(1000 / x) : (x) => Math.round(x); // plus grand = plus intense
        if (q(v) > q(t.hi)) status = 'high';
        else if (q(v) < q(t.lo)) status = 'low';
      } else {
        const tol = TARGET_TOLERANCE[t.unit] || 0.02;
        if (t.hi != null && v > t.hi * (1 + tol)) status = 'high';
        else if (v < t.lo * (1 - tol)) status = 'low';
      }
      if (status === 'high') delta = v / (t.hi != null ? t.hi : t.lo) - 1;
      else if (status === 'low') delta = v / t.lo - 1;
      out.set(r.index, { status, label: t.label, approx: !!t.approx, delta });
    }
    return out;
  }

  const TARGET_WORDS = {
    speed: { high: 'trop rapide', low: 'trop lent' },
    watts: { high: 'trop fort', low: 'trop faible' },
  };

  /** Bandeau au-dessus du tableau : nombre d'intervalles dans la cible, trop hauts, trop bas. */
  function targetSummaryHtml(checks, sportKey) {
    if (!checks || !checks.size) return '';
    const words = TARGET_WORDS[sportKey === 'Ride' ? 'watts' : 'speed'];
    let ok = 0, high = 0, low = 0;
    checks.forEach((c) => (c.status === 'high' ? high++ : c.status === 'low' ? low++ : c.status === 'ok' ? ok++ : 0));
    if (!ok && !high && !low) return ''; // séance au RPE
    const parts = [`<span class="tgt-chip tgt-ok">${ok} dans la cible</span>`];
    if (high) parts.push(`<span class="tgt-chip tgt-high">▲ ${high} ${words.high}</span>`);
    if (low) parts.push(`<span class="tgt-chip tgt-low">▼ ${low} ${words.low}</span>`);
    return `<div class="tgt-summary">${parts.join('')}</div>`;
  }

  /** Cellule "Cible" d'un intervalle : badge seul (plage prévue et écart au survol). */
  function targetCellHtml(c, sportKey) {
    if (!c) return '–';
    if (c.status === 'rpe') return `<span title="RPE demandé : pas de cible d'allure">${escHtml(c.label)}</span>`;
    const words = TARGET_WORDS[sportKey === 'Ride' ? 'watts' : 'speed'];
    const target = `Cible ${c.label}${c.approx ? ' (bornes de la zone prévue)' : ''}`;
    if (c.status === 'ok') return `<span class="tgt-badge tgt-ok" title="${escHtml(target)}">✓ dans la cible</span>`;
    const pct = `${c.delta > 0 ? '+' : '−'}${Math.abs(Math.round(c.delta * 100))} %`;
    const arrow = c.status === 'high' ? '▲' : '▼';
    return `<span class="tgt-badge tgt-${c.status}" title="${escHtml(`${target} · ${words[c.status]} (${pct})`)}">${arrow} ${words[c.status]}</span>`;
  }

  /** Tableau HTML de l'analyse avancée par intervalle. `sportKey` = 'Ride' masque allure/VAM (sans objet à vélo).
   * Colonne VAP (allure ajustée à la pente) dès qu'un intervalle est vallonné : c'est alors elle (ou la
   * puissance) qui fixe sa zone, signalée à côté du nom de la zone. */
  function intervalsTableHtml(rows, sportKey, checks = new Map()) {
    if (!rows || !rows.length) return '<p class="caption">Aucun intervalle détecté pour cette activité.</p>';
    const isBike = sportKey === 'Ride';
    const withTarget = checks.size > 0;
    const withGap = !isBike && rows.some((r) => r.zoneBasis && r.zoneBasis !== 'pace' && r.gapMs);
    const headers = isBike
      ? ['#', 'Zone', ...(withTarget ? ['Cible'] : []), 'Distance', 'Temps', 'D+', 'D-', 'Watts moy.', 'FC moy.', 'FC max']
      : ['#', 'Zone', ...(withTarget ? ['Cible'] : []), 'Distance', 'Temps', 'D+', 'D-', 'Allure', ...(withGap ? ['VAP'] : []), 'VAM', 'Watts moy.', 'FC moy.', 'FC max'];
    const body = rows
      .map((r) => {
        const cells = [
          `${r.index} ${INTERVAL_TYPE_CAPTION(r.typeLabel)}`,
          r.zone != null
            ? `<span class="zone-dot" style="background:${ZONE_COLORS[r.zone]}"></span>${ZONE_NAMES[r.zone]}${ZONE_BASIS_TAG[r.zoneBasis] || ''}`
            : '–',
          ...(withTarget ? [targetCellHtml(checks.get(r.index), sportKey)] : []),
          r.distanceM ? `${(r.distanceM / 1000).toFixed(2)} km` : '–',
          r.movingTime ? fmtTime(r.movingTime) : '–',
          r.elevationGainM ? `${Math.round(r.elevationGainM)} m` : '–',
          r.elevationLossM ? `${Math.round(r.elevationLossM)} m` : '–',
        ];
        if (!isBike) {
          cells.push(fmtPaceFromSpeed(r.avgSpeedMs) || '–');
          if (withGap) cells.push(fmtPaceFromSpeed(r.gapMs) || '–');
          cells.push(r.vamMh != null ? `${r.vamMh} m/h` : '–');
        }
        cells.push(r.avgWatts != null ? `${r.wattsEstimated ? '~' : ''}${r.avgWatts} W` : '–');
        cells.push(r.avgHr != null ? `${r.avgHr} bpm` : '–');
        cells.push(r.maxHr != null ? `${r.maxHr} bpm` : '–');
        const c = checks.get(r.index);
        const cls = [c && c.status !== 'ok' && c.status !== 'rpe' ? `tgt-row-${c.status}` : '', isRestLap(r) ? 'lap-rest' : ''].filter(Boolean).join(' ');
        const rowCls = cls ? ` class="${cls}"` : '';
        return `<tr${rowCls}>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
      })
      .join('');
    return `<table class="intervals-table${withTarget ? ' has-target' : ''}"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>`;
  }

  /** Bloc "Temps par zone" de l'analyse avancée : réalisé (serveur) comparé au prévu de la séance. */
  function realizedZoneBlockHtml(zones, plannedZones, intervals) {
    const planned = plannedZones && plannedZones.minutes ? plannedZones.minutes : null;
    const plannedSteps = plannedZones && plannedZones.steps ? plannedZones.steps : null;
    // Déroulé réalisé : un segment par intervalle détecté par Intervals.icu, coloré par sa zone.
    const realizedSteps = (intervals || [])
      .filter((r) => r.movingTime > 0)
      .map((r) => ({ zone: r.zone, min: r.movingTime / 60, label: `#${r.index}${r.typeLabel ? ' ' + r.typeLabel : ''}` }));
    if (!zones || !zones.minutes) {
      return planned
        ? zoneBlockHtml({ planned, steps: plannedSteps, bounds: plannedZones.bounds, targetBounds: plannedZones.targetBounds, rpeTargets: plannedZones.rpeTargets, veryEasy: plannedZones.veryEasy, km: plannedZones.km })
        : '';
    }
    return zoneBlockHtml({ planned, realized: zones.minutes, steps: plannedSteps, realizedSteps, bounds: zones.bounds, targetBounds: plannedZones && plannedZones.targetBounds, hrSlot: true });
  }

  /** Supprime une séance du calendrier Intervals.icu (ou annule une suppression qui n'a pas pu partir). */
  function toggleRealDelete(id) {
    const key = String(id);
    if (pendingDeletes.has(key)) {
      if (sending.has(`ev:${key}`)) return;
      pendingDeletes.delete(key);
      failed.delete(`ev:${key}`);
      refreshAll();
      return;
    }
    const s = findRealSessionById(key);
    // Une séance passée ne peut pas être remise par « Annuler » : Intervals.icu refuse une date passée.
    if (s && s.date < todayIso() && !window.confirm(`Supprimer « ${s.name || 'cette séance'} » du calendrier ? Cette suppression est définitive.`)) return;
    delete pendingEdits[key];
    pendingDeletes.add(key);
    sync(`ev:${key}`);
  }

  /** Retire une séance ajoutée dont l'envoi est en cours ou a échoué. */
  function removePending(id) {
    const i = pendingSessions.findIndex((p) => p.id === id);
    if (i < 0) return;
    pendingSessions.splice(i, 1); // même tableau : un envoi en cours voit le retrait et supprime la séance créée
    failed.delete(`add:${id}`);
    refreshAll();
  }

  /** Intervals.icu refuse un événement daté dans le passé : minuit est déjà passé pour "aujourd'hui". */
  function eventStartDateTime(dateIso) {
    if (dateIso !== todayIso()) return `${dateIso}T00:00:00`;
    const now = new Date();
    now.setSeconds(0, 0);
    now.setMinutes(now.getMinutes() + 1);
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    return `${dateIso}T${hh}:${mm}:00`;
  }

  /** Bandeau affiché seulement quand un envoi a échoué. */
  function updatePendingBanner() {
    const n = failed.size;
    el.pendingBanner.style.display = n ? 'flex' : 'none';
    document.body.classList.toggle('has-pending', n > 0);
    if (n) el.pendingCount.textContent = `${n} changement${n > 1 ? 's' : ''} non envoyé${n > 1 ? 's' : ''} : ${[...new Set(failed.values())].join(' · ')}`;
  }

  function refreshAll() {
    updatePendingBanner();
    renderMonthCalendar();
    renderLoadChart();
  }

  // ── Envoi automatique vers Intervals.icu ───────────────────────
  let toastTimer = null;
  function hideToast() {
    clearTimeout(toastTimer);
    if (el.syncToast) el.syncToast.hidden = true;
  }
  /** Message bref en bas de l'écran ; `undo` ajoute un bouton « Annuler ». */
  function showToast(text, undo) {
    if (!el.syncToast) return;
    clearTimeout(toastTimer);
    el.syncToast.innerHTML = `<span>${escHtml(text)}</span>${undo ? '<button type="button" class="link-btn">Annuler</button>' : ''}`;
    if (undo) el.syncToast.querySelector('button').addEventListener('click', () => { hideToast(); undo(); });
    el.syncToast.hidden = false;
    toastTimer = setTimeout(hideToast, undo ? 8000 : 4000);
  }

  /** Écriture sur le serveur. `keepalive` : l'envoi se termine même si on quitte la page juste après. */
  async function postJson(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, confirmed: true }),
      keepalive: true,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `erreur ${res.status}`);
    return body.result;
  }

  /** Relit les mois touchés en gardant l'ancien affichage jusqu'à la réponse. */
  async function reloadMonths(athlete, gen, months) {
    await Promise.all([...months].map(async (mk) => {
      freshOnlyMonths.add(mk);
      CapCache.remove(`cal:${athlete}:${mk}`);
      if (gen !== athleteGen) return;
      const seq = nextMonthSeq(mk);
      const [y, m] = mk.split('-').map(Number);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      try {
        const body = await fetchJsonOrThrow(`/api/planning/calendar?${new URLSearchParams({ athleteId: athlete, start: `${mk}-01`, end: `${mk}-${String(last).padStart(2, '0')}` })}`);
        if (gen === athleteGen && seq === monthSeq[mk]) calendarCache[mk] = body.calendar || [];
      } catch (_) {
        if (gen === athleteGen && seq === monthSeq[mk]) delete calendarCache[mk]; // relu au prochain affichage
      }
    }));
  }

  /**
   * Envoie le changement `key` à Intervals.icu. Un seul envoi à la fois par séance : si elle change
   * encore pendant l'envoi, la boucle repart avec son dernier état. Les objets de l'athlète affiché au
   * départ sont gardés : changer d'athlète n'interrompt pas l'envoi.
   */
  async function sync(key) {
    const box = { sessions: pendingSessions, edits: pendingEdits, deletes: pendingDeletes, sending, failed };
    const athlete = athleteId;
    const gen = athleteGen;
    box.failed.delete(key);
    refreshAll();
    if (box.sending.has(key)) return;
    box.sending.add(key);
    const id = key.slice(key.indexOf(':') + 1);
    const months = new Set();
    try {
      const done = key.startsWith('add:') ? await sendAdd(box, athlete, id, months) : await sendEvent(box, athlete, id, months);
      await reloadMonths(athlete, gen, months);
      if (done) done.settle();
      box.sending.delete(key);
      if (gen !== athleteGen) return;
      // Changée pendant la relecture : on renvoie.
      if (box.edits[id] || box.deletes.has(id) || box.sessions.some((p) => p.id === id)) { sync(key); return; }
      if (done && done.text) showToast(done.text, done.undo);
    } catch (e) {
      box.sending.delete(key);
      hideToast();
      // « HTTP 503 — {"error":"…"} » : seul le début est lisible.
      const message = e instanceof TypeError ? 'connexion impossible' : String(e.message).split(' — {')[0];
      if (gen !== athleteGen) {
        showToast(`Un changement de l'athlète précédent n'a pas été envoyé : ${message}`);
        return;
      }
      box.failed.set(key, message);
    }
    refreshAll();
  }

  /** Ajout d'une séance. L'identifiant externe est stable : la renvoyer la met à jour sans la doubler. */
  async function sendAdd(box, athlete, id, months) {
    let created = null;
    let sent = null;
    let p = box.sessions.find((x) => x.id === id);
    while (p && JSON.stringify(p) !== sent) {
      sent = JSON.stringify(p);
      months.add(p.date.slice(0, 7));
      const result = await postJson('/api/planning/send-bulk', {
        athleteId: athlete,
        events: [{
          start_date_local: eventStartDateTime(p.date),
          category: 'WORKOUT',
          type: p.type,
          name: p.name,
          description: p.description,
          moving_time: Math.round(p.moving_time),
          icu_rpe: Math.round(p.rpe),
          external_id: `dashboard-${p.id}`,
        }],
      });
      created = Array.isArray(result) && result[0] && result[0].id != null ? String(result[0].id) : created;
      p = box.sessions.find((x) => x.id === id);
    }
    if (!p) {
      if (created) await postJson(`/api/planning/event/${encodeURIComponent(created)}/delete`, { athleteId: athlete });
      return null;
    }
    const { name, date } = p;
    return {
      settle: () => {
        const i = box.sessions.findIndex((x) => x.id === id && JSON.stringify(x) === sent);
        if (i < 0) return;
        box.sessions.splice(i, 1);
        if (created) createdIds.set(id, created);
      },
      text: `« ${name} » ajoutée le ${fmtDateFR(date)}`,
      undo: created ? () => toggleRealDelete(created) : null,
    };
  }

  /** Modification, déplacement ou suppression d'une séance déjà sur Intervals.icu. */
  async function sendEvent(box, athlete, id, months) {
    const original = findRealSessionById(id);
    if (original && original.date) months.add(original.date.slice(0, 7));
    let sent = null;
    while (!box.deletes.has(id) && box.edits[id] && box.edits[id] !== sent) {
      sent = box.edits[id];
      months.add(sent.date.slice(0, 7));
      await postJson(`/api/planning/event/${encodeURIComponent(id)}/update`, {
        athleteId: athlete,
        patch: readOnly ? { start_date_local: eventStartDateTime(sent.date) } : {
          start_date_local: eventStartDateTime(sent.date),
          type: sent.type,
          name: sent.name,
          description: sent.description,
          moving_time: Math.round(sent.moving_time),
          icu_rpe: Math.round(sent.rpe),
        },
      });
    }
    const before = original && {
      name: original.name || 'Séance',
      type: original.type || 'Run',
      rpe: original.rpe || 3,
      description: original.description || '',
      moving_time: original.moving_time || original.movingTime || 0,
      date: original.date,
    };
    if (box.deletes.has(id)) {
      await postJson(`/api/planning/event/${encodeURIComponent(id)}/delete`, { athleteId: athlete });
      return {
        settle: () => { box.deletes.delete(id); delete box.edits[id]; },
        text: `« ${before ? before.name : 'Séance'} » supprimée`,
        undo: before && before.date >= todayIso() ? () => addPendingSession(before.date, before) : null,
      };
    }
    if (!sent) return null;
    const moved = before && before.date !== sent.date;
    return {
      settle: () => { if (box.edits[id] === sent) delete box.edits[id]; },
      text: moved ? `« ${sent.name} » déplacée au ${fmtDateFR(sent.date)}` : `« ${sent.name} » enregistrée`,
      undo: before && (!moved || before.date >= todayIso()) ? () => { pendingEdits[id] = before; sync(`ev:${id}`); } : null,
    };
  }

  /** Abandonne les changements qui n'ont pas pu partir : le calendrier d'Intervals.icu fait foi. */
  function dropFailed() {
    for (const key of [...failed.keys()]) {
      const id = key.slice(key.indexOf(':') + 1);
      const i = pendingSessions.findIndex((p) => p.id === id);
      if (i >= 0) pendingSessions.splice(i, 1);
      delete pendingEdits[id];
      pendingDeletes.delete(id);
    }
    failed.clear();
    refreshAll();
  }

  // ── Charge & ACWR prévisionnels ─────────────────────────────────
  function pendingLoad(p) {
    return (p.rpe || 3) * Math.round((p.moving_time || 0) / 60);
  }

  function currentWeekIso() {
    return getMondayIso(todayIso());
  }

  function weeksBetween(aIso, bIso) {
    const a = new Date(aIso + 'T00:00:00Z').getTime();
    const b = new Date(bIso + 'T00:00:00Z').getTime();
    return Math.round((b - a) / (7 * 86400000));
  }

  function getPlanWeeks(nWeeks) {
    const first = currentWeekIso();
    return Array.from({ length: nWeeks }, (_, i) => addDaysIso(first, i * 7));
  }

  function getPendingInWeek(weekStart) {
    const weekEnd = addDaysIso(weekStart, 6);
    return pendingSessions.filter((p) => p.date >= weekStart && p.date <= weekEnd);
  }

  function weekPendingLoad(weekStart) {
    return getPendingInWeek(weekStart).reduce((s, p) => s + pendingLoad(p), 0);
  }

  /** Charge réelle (Intervals.icu) d'une semaine (WORKOUT/PLAN déjà envoyés), modifs/suppressions en attente appliquées. */
  function weekRealLoad(weekStart) {
    const weekEnd = addDaysIso(weekStart, 6);
    return allRealSessionsInCache()
      .map((s) => {
        if (s.id == null) return s;
        const key = String(s.id);
        if (pendingDeletes.has(key)) return null;
        const edit = pendingEdits[key];
        return edit ? { ...s, ...edit, trainingLoad: null } : s;
      })
      .filter((s) => s && s.date >= weekStart && s.date <= weekEnd)
      .reduce((sum, s) => {
        const durMin = s.moving_time ? Math.round(s.moving_time / 60) : (s.movingTime ? Math.round(s.movingTime / 60) : null);
        return sum + (realSessionLoad(s, durMin) || 0);
      }, 0);
  }

  /** Charge qui reste à faire cette semaine, à partir d'aujourd'hui : séances et courses pas encore
   * réalisées (même règle que le Dashboard). */
  function weekRemainingLoad(week) {
    const today = todayIso();
    const end = addDaysIso(week, 6);
    const counts = (date) => date >= today && date >= week && date <= end;
    let load = pendingSessions.filter((p) => counts(p.date)).reduce((t, p) => t + pendingLoad(p), 0);
    for (const s of allRealSessionsInCache()) {
      if (s.status === 'done' || s.status === 'extra' || pendingDeletes.has(String(s.id))) continue;
      const x = { ...s, ...(pendingEdits[String(s.id)] || {}) };
      if (counts(x.date)) load += ((x.rpe || 0) * (x.moving_time || x.movingTime || 0)) / 60;
    }
    return load;
  }

  /**
   * Charge totale d'une semaine pour l'ACWR. Semaine en cours : réalisé + ce qui reste à faire. Semaines
   * suivantes : tout ce qui est planifié. Les changements en cours d'envoi sont déjà comptés.
   */
  function weekTotalLoad(week) {
    if (week === currentWeekIso()) return pastWeekFoster(week) + weekRemainingLoad(week);
    return weekRealLoad(week) + weekPendingLoad(week);
  }

  /** Semaines réalisées : uniquement les 4 dernières (fenêtre de calcul de la charge chronique), pour ne pas surcharger le graphique. */
  function historicalWeeklyLoads() {
    const hist = chronicData && Array.isArray(chronicData.weeklyHistory) ? chronicData.weeklyHistory : [];
    return hist
      .filter((w) => Number.isFinite(Number(w.weekly_load)))
      .sort((a, b) => a.week.localeCompare(b.week))
      .slice(-4)
      .map((w) => ({ week: w.week, load: Number(w.weekly_load), acwr: w.acwr }));
  }

  function chronicBeforeWeek(weekStart) {
    const loads = historicalWeeklyLoads().map((w) => w.load);
    const span = Math.max(16, weeksBetween(currentWeekIso(), weekStart) + 1);
    for (const week of getPlanWeeks(span)) {
      if (week >= weekStart) break;
      loads.push(weekTotalLoad(week));
    }
    const windowVals = loads.slice(-4);
    if (windowVals.length >= 4) return windowVals.reduce((s, v) => s + v, 0) / windowVals.length;
    return chronicData ? chronicData.chronic : 0;
  }

  /** Charge/ACWR prévu d'une semaine quelconque — utilisé par la barre d'actions du calendrier. */
  function weekMetrics(week) {
    const chronic = chronicBeforeWeek(week);
    const weeklyLoad = weekTotalLoad(week);
    const acwr = chronic > 0 ? weeklyLoad / chronic : null;
    return { weeklyLoad, chronic, acwr };
  }

  function projectWeeklyAcwr(planWeeks) {
    const loads = historicalWeeklyLoads().map((w) => w.load);
    return planWeeks.map((week) => {
      const weeklyLoad = weekTotalLoad(week);
      const windowVals = loads.slice(-4);
      const chronic = windowVals.length >= 4 ? windowVals.reduce((s, v) => s + v, 0) / windowVals.length : 0;
      const acwr = chronic > 0 ? weeklyLoad / chronic : null;
      loads.push(weeklyLoad);
      return { week, weeklyLoad, chronic, acwr, isCurrentWeek: week === currentWeekIso() };
    });
  }

  /** Précharge (best-effort) les mois couverts par l'horizon du graphique, pour que la charge déjà envoyée sur les semaines futures apparaisse dans le graphique et les barres d'action du calendrier. */
  function prefetchHorizonMonths(planWeeks) {
    const keys = new Set();
    for (const week of planWeeks) {
      [week, addDaysIso(week, 6)].forEach((d) => keys.add(`${d.slice(0, 4)}-${d.slice(5, 7)}`));
    }
    keys.forEach((mk) => {
      if (calendarCache[mk] === undefined) {
        const [y, m] = mk.split('-').map(Number);
        fetchCalendarMonth(y, m);
      }
    });
  }

  /** Mode « Planifier » : affiche le graphique de charge et de zones au-dessus du calendrier, sinon
   * calendrier seul. Le graphique n'est (re)calculé que s'il est visible. */
  function applyChartVisibility() {
    const planning = !chartHidden && !readOnly;
    if (el.chartCard) el.chartCard.style.display = planning ? '' : 'none';
    document.body.classList.toggle('plan-mode', planning);
    if (el.planModeBtn) {
      el.planModeBtn.textContent = planning ? 'Terminer' : 'Planifier';
      el.planModeBtn.setAttribute('aria-pressed', String(planning));
    }
    renderLoadChart();
  }

  // Graphiques absents du compte athlète, et masqués sur téléphone (même règle que dans style.css).
  phone.addEventListener('change', () => { renderMonthCalendar(); renderLoadChart(); });

  async function renderLoadChart() {
    if (chartHidden || readOnly || phone.matches) {
      // Mois à venir chargés quand même : les bandeaux de semaine (charge, ACWR prévu) en dépendent.
      prefetchHorizonMonths(getPlanWeeks(CHART_HORIZON_WEEKS));
      return;
    }
    if (!window.Chart) {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js';
        s.onload = resolve; s.onerror = reject;
        document.head.appendChild(s);
      });
    }

    const nWeeks = CHART_HORIZON_WEEKS;
    const planWeeks = getPlanWeeks(nWeeks);
    prefetchHorizonMonths(planWeeks); // best-effort ; fetchCalendarMonth rafraîchira tout à réception
    // Semaines réalisées (4 dernières max) : point de départ "comme si rien n'était encore planifié".
    const realized = historicalWeeklyLoads();
    const nRealized = realized.length;
    const projection = projectWeeklyAcwr(planWeeks);

    const latestReal = realized[nRealized - 1];
    if (el.cycleSummary) {
      const parts = [];
      if (chronicData && chronicData.currentWeekActual) parts.push(`Semaine en cours (réel à date) : ${Math.round(chronicData.currentWeekActual.weekly_load)} Foster`);
    }

    const timelineWeeks = [...realized.map((w) => w.week), ...planWeeks];
    const labels = timelineWeeks.map((w) => fmtDateFR(w));

    // Barres empilées "réel" (réalisé + partiel semaine en cours) / "planifié" (séances en attente),
    // mises à jour en direct à chaque ajout/retrait de séance en attente.
    const realBars = timelineWeeks.map((week, i) => {
      if (i < nRealized) return Math.round(realized[i].load);
      if (week === currentWeekIso()) return Math.round(pastWeekFoster(week));
      return 0;
    });
    const plannedBars = timelineWeeks.map((week, i) => {
      if (i < nRealized) return 0;
      if (week === currentWeekIso()) return Math.round(weekRemainingLoad(week));
      return Math.round(weekTotalLoad(week));
    });

    const acwrReal = timelineWeeks.map((_, i) => (i < nRealized && realized[i].acwr != null ? parseFloat(realized[i].acwr.toFixed(2)) : null));
    const acwrForecast = timelineWeeks.map((_, i) => {
      if (i < nRealized) return null;
      const p = projection[i - nRealized];
      return p.acwr == null ? null : parseFloat(p.acwr.toFixed(2));
    });

    const maxStack = timelineWeeks.length ? Math.max(...timelineWeeks.map((_, i) => realBars[i] + plannedBars[i])) : 0;

    if (pmcChart) pmcChart.destroy();
    const ctx = $('pmc_chart').getContext('2d');
    pmcChart = new Chart(ctx, {
      data: {
        labels,
        datasets: [
          {
            type: 'bar',
            label: 'Charge réelle',
            data: realBars,
            backgroundColor: 'rgba(53,196,111,0.55)',
            stack: 'weeklyLoad',
            yAxisID: 'yLoad',
            order: -1,
          },
          {
            type: 'bar',
            label: 'Charge planifiée',
            data: plannedBars,
            backgroundColor: 'rgba(245,166,35,0.45)',
            stack: 'weeklyLoad',
            yAxisID: 'yLoad',
            order: -1,
          },
          {
            type: 'line',
            label: '',
            data: labels.map(() => 1.0),
            borderColor: '#666',
            borderDash: [4, 4],
            borderWidth: 1,
            pointRadius: 0,
            order: 10,
          },
          {
            type: 'line',
            label: 'Zone 1,0 – 1,3',
            data: labels.map(() => 1.3),
            borderColor: '#666',
            borderDash: [4, 4],
            borderWidth: 1,
            pointRadius: 0,
            backgroundColor: 'rgba(53,196,111,0.12)',
            fill: '-1',
            order: 10,
          },
          {
            type: 'line',
            label: 'ACWR',
            data: acwrReal,
            borderColor: '#4a90d9',
            borderWidth: 3,
            pointRadius: 3,
            spanGaps: true,
          },
          {
            type: 'line',
            label: 'ACWR prévisionnel',
            data: acwrForecast,
            borderColor: '#f5a623',
            borderDash: [6, 4],
            borderWidth: 2,
            pointStyle: 'circle',
            pointRadius: 4,
            pointBackgroundColor: 'transparent',
            spanGaps: true,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        onClick: (_, elements) => {
          if (!elements.length) return;
          const idx = elements[0].index;
          if (idx < nRealized) return;
          goToWeek(planWeeks[idx - nRealized]);
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            mode: 'index',
            callbacks: {
              label: (item) => {
                if (item.dataset.label === 'Charge réelle' || item.dataset.label === 'Charge planifiée') {
                  return `${item.dataset.label} : ${Math.round(item.raw || 0)}`;
                }
                return `${item.dataset.label} : ${item.raw != null ? item.raw.toFixed(2) : '—'}`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { color: '#9aa7c2' }, grid: { color: '#2a3348' } },
          y: {
            title: { display: true, text: 'ACWR', color: '#9aa7c2' },
            min: 0, max: 2,
            ticks: { color: '#9aa7c2' }, grid: { color: '#2a3348' },
          },
          yLoad: {
            stacked: true,
            position: 'right',
            beginAtZero: true,
            max: maxStack > 0 ? maxStack * 3 : undefined,
            title: { display: true, text: 'Charge Foster / semaine', color: '#9aa7c2' },
            ticks: { color: '#9aa7c2' },
            grid: { drawOnChartArea: false },
          },
        },
      },
    });

    renderZoneChart(timelineWeeks);
  }

  // ── Graphique "Travail par zone" (à côté de l'ACWR) ─────────────
  // Mêmes semaines que le graphique ACWR. Réalisé (serveur, mêmes calculs que le dashboard) + séances
  // planifiées restantes : déjà sur Intervals.icu (zones calculées depuis leur workout_doc) et en
  // attente / modifiées (zones déduites de la description), mises à jour en direct.
  const ZONE_NAMES = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
  const ZONE_COLORS = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444'];
  // Séances au RPE : RPE 1, sous l'EF (les autres RPE reprennent les 4 zones, voir src/stepRpe.js).
  const VERY_EASY = 4;
  const VERY_EASY_NAME = 'Très facile';
  const VERY_EASY_COLOR = '#22c55e';
  const ZONE_HISTORY_WEEKS = 9; // 4 semaines affichées + 4 pour la moyenne de la 1re + marge

  function zoneRgba(hex, alpha) {
    const n = parseInt(hex.replace('#', ''), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  async function loadZoneHistory() {
    const gen = athleteGen;
    const qs = new URLSearchParams({ athleteId, start: addDaysIso(currentWeekIso(), -7 * ZONE_HISTORY_WEEKS), end: todayIso() });
    try {
      // Dernier historique connu tout de suite, puis le frais s'il a changé.
      await CapCache.swr(`zones:${athleteId}`, () => fetchJsonOrThrow(`/api/planning/zone-history?${qs.toString()}`), (body) => {
        if (gen !== athleteGen) return;
        zoneHistory = body.byWeek || {};
        zoneHistoryBySport = { ...zoneHistoryBySport, ...(body.byWeekSport || {}) };
        if (!zoneHistoryFrom || qs.get('start') < zoneHistoryFrom) zoneHistoryFrom = qs.get('start');
        renderMonthCalendar();
        renderLoadChart();
      });
    } catch (e) {
      if (gen !== athleteGen || e.shownFromCache) return;
      zoneHistory = {};
      renderLoadChart();
    }
  }

  /** Zones d'une séance décrite en texte : cache, sinon demandée au serveur (par lot, en différé). */
  function zonesFromText(type, description) {
    const key = `${athleteId}|${type || ''}|${description || ''}`;
    if (zoneTextCache.has(key)) return zoneTextCache.get(key);
    if (!zoneTextInFlight.has(key) && !zoneTextSending.has(key)) {
      zoneTextInFlight.add(key);
      clearTimeout(zoneClassifyTimer);
      zoneClassifyTimer = setTimeout(flushZoneClassify, 250);
    }
    return undefined;
  }

  async function flushZoneClassify() {
    const keys = [...zoneTextInFlight].filter((k) => !zoneTextCache.has(k));
    zoneTextInFlight.clear();
    if (!keys.length) return;
    keys.forEach((k) => zoneTextSending.add(k));
    const gen = athleteGen;
    const sessions = keys.map((key) => {
      const [, type, ...rest] = key.split('|');
      return { key, type, description: rest.join('|') };
    });
    try {
      const res = await fetch('/api/planning/classify-zones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ athleteId, sessions }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      keys.forEach((k) => zoneTextCache.set(k, (body.zones && body.zones[k]) || null));
    } catch (_) {
      keys.forEach((k) => zoneTextCache.set(k, null));
    }
    keys.forEach((k) => zoneTextSending.delete(k));
    if (gen !== athleteGen) return;
    renderMonthCalendar(); // mini-barres de zones des cartes
    renderLoadChart();
    if (el.editModal.style.display === 'flex') updateEditZones();
  }

  /** Minutes par zone (4 zones + très facile, sorti de l'EF) des séances planifiées restantes, par semaine (modifs / suppressions / ajouts en attente appliqués). */
  function plannedZoneMinutesByWeek() {
    const byWeek = {};
    forEachPlannedZones((date, zones) => {
      const week = getMondayIso(date);
      const arr = byWeek[week] || (byWeek[week] = [0, 0, 0, 0, 0]);
      zones.minutes.forEach((m, i) => (arr[i] += m));
      arr[0] -= zones.veryEasy || 0;
      arr[VERY_EASY] += zones.veryEasy || 0;
    });
    return byWeek;
  }

  /** Chaque séance planifiée restante (modifs / suppressions / ajouts en attente appliqués) :
   * `cb(date, type, zones|null, movingSec)`. `zones` est null tant qu'elles sont en calcul ou sans structure. */
  function forEachRemainingPlanned(cb) {
    const add = (date, type, zones, movingSec) => {
      if (!date || date < todayIso()) return;
      cb(date, type, zones || null, Number(movingSec) || 0);
    };
    for (const s of allRealSessionsInCache()) {
      if (s.status !== 'upcoming' && s.status !== 'today') continue;
      const key = s.id != null ? String(s.id) : null;
      if (key && pendingDeletes.has(key)) continue;
      const edit = key ? pendingEdits[key] : null;
      const descChanged = edit && edit.description != null && (edit.description !== s.description || (edit.type && edit.type !== s.type));
      const type = (edit && edit.type) || s.type;
      const moving = edit && edit.moving_time != null ? edit.moving_time : s.movingTime;
      add(edit && edit.date ? edit.date : s.date, type, descChanged ? zonesFromText(type, edit.description) : s.zones, moving);
    }
    for (const p of pendingSessions) add(p.date, p.type, zonesFromText(p.type, p.description), p.moving_time);
  }

  /** Zones de chaque séance planifiée restante : `cb(date, zones, type)` (séances sans zones ignorées). */
  function forEachPlannedZones(cb) {
    forEachRemainingPlanned((date, type, zones) => {
      if (zones) cb(date, zones, type);
    });
  }

  const isRunType = (t) => (SPORT_TYPE_MAP[t] || t) === 'Run' || t === 'VirtualRun';
  const isBikeType = (t) => (SPORT_TYPE_MAP[t] || t) === 'Ride';

  /** Heures et minutes de qualité pondérée (sub-seuil ×1, VO2 ×2) CAP / vélo d'une semaine :
   * réalisé (séances réalisées et hors plan ; zones de l'historique) + planifié restant (durée prévue,
   * zones des étapes). `est` = une partie est estimée ; `q` = null si les zones réalisées ne sont pas connues. */
  function weekSportStats(week) {
    const end = addDaysIso(week, 6);
    const mk = () => ({ min: 0, zones: [0, 0, 0, 0], est: false });
    const st = { Run: mk(), Ride: mk() };
    const sportOf = (t) => (isRunType(t) ? 'Run' : isBikeType(t) ? 'Ride' : null);
    for (const s of allRealSessionsInCache()) {
      if (s.status !== 'done' && s.status !== 'extra') continue;
      if (!s.date || s.date < week || s.date > end) continue;
      const sport = sportOf(s.realType || s.type);
      if (sport && s.realMovingTime > 0) st[sport].min += s.realMovingTime / 60;
    }
    const histKnown = !!zoneHistoryFrom && week >= zoneHistoryFrom;
    const hist = zoneHistoryBySport[week] || {};
    for (const sport of ['Run', 'Ride']) (hist[sport] || []).forEach((m, i) => (st[sport].zones[i] += m || 0));
    forEachRemainingPlanned((date, type, zones, movingSec) => {
      if (date < week || date > end) return;
      const sport = sportOf(type);
      if (!sport) return;
      const min = movingSec > 0 ? movingSec / 60 : zones && zones.minutes ? zones.minutes.reduce((x, y) => x + y, 0) : 0;
      if (min > 0) { st[sport].min += min; st[sport].est = true; }
      if (zones && zones.minutes) zones.minutes.forEach((m, i) => (st[sport].zones[i] += m || 0));
    });
    const isPast = end < todayIso();
    for (const sport of ['Run', 'Ride']) {
      st[sport].q = histKnown || !isPast ? window.QualityCoherence.weightedQuality(st[sport].zones) : null;
    }
    return st;
  }

  /** « · 🏃 ~3h 05min (Q ~40min) · 🚴 ~1h 57min (Q ~15min) » : heures et qualité pondérée par sport. */
  function weekSportText(week) {
    const st = weekSportStats(week);
    const parts = [];
    for (const [sport, icon] of [['Run', '🏃'], ['Ride', '🚴']]) {
      const x = st[sport];
      if (x.min < 1) continue;
      const tilde = x.est ? '~' : '';
      const q = x.q != null ? ` (Q ${tilde}${fmtMinutes(Math.round(x.q))})` : '';
      parts.push(`<span title="Q = qualité pondérée : sub-seuil ×1 + VO2 ×2">${icon} ${tilde}${fmtMinutes(Math.round(x.min))}${q}</span>`);
    }
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  /** Charge Foster réelle d'une semaine passée (séances réalisées et hors plan du calendrier). */
  function pastWeekFoster(week) {
    const end = addDaysIso(week, 6);
    return allRealSessionsInCache()
      .filter((s) => (s.status === 'done' || s.status === 'extra') && s.date && s.date >= week && s.date <= end)
      .reduce((t, s) => t + (Number.isFinite(s.realLoad) ? s.realLoad : 0), 0);
  }

  function renderZoneChart(timelineWeeks) {
    const canvas = $('zone_chart');
    if (!canvas || !window.QualityCoherence) return;
    const QC = window.QualityCoherence;
    const current = currentWeekIso();
    const zero = () => [0, 0, 0, 0, 0];
    const realBy = zoneHistory || {};
    const plannedBy = plannedZoneMinutesByWeek();
    const real = (w) => (realBy[w] ? [...realBy[w], 0] : zero()); // réalisé classé à l'allure : jamais « très facile »
    const planned = (w) => (w >= current && plannedBy[w]) || zero();
    const total = (w) => real(w).map((v, i) => v + planned(w)[i]);
    const weekSum = (arr) => arr.reduce((t, v) => t + v, 0);

    const allWeeks = [...new Set([...Object.keys(realBy), ...timelineWeeks])].sort();
    const coherence = QC.computeQualityCoherence(allWeeks, total, timelineWeeks);
    const dotWeeks = new Set(timelineWeeks.filter((w) => w >= current && weekSum(planned(w)) > 0));

    const hours = (min) => Math.round((min / 60) * 10) / 10;
    const datasets = [];
    ZONE_NAMES.forEach((name, i) => {
      datasets.push({
        type: 'bar', label: name, zoneIndex: i, isPlanned: false, stack: 'zones', borderRadius: 3,
        backgroundColor: ZONE_COLORS[i],
        data: timelineWeeks.map((w) => ({ x: w, y: hours(real(w)[i]) })),
      });
    });
    zoneParts(zero(), 0).forEach(({ zone: i, name, color }) => {
      datasets.push({
        type: 'bar', label: `${name} (prévu)`, zoneIndex: i, isPlanned: true, stack: 'zones', borderRadius: 3,
        backgroundColor: zoneRgba(color, 0.28),
        borderColor: zoneRgba(color, 0.85),
        borderWidth: { top: 1, left: 1, right: 1, bottom: 0 },
        data: timelineWeeks.map((w) => ({ x: w, y: hours(planned(w)[i]) })),
      });
    });

    const firstPlannedIdx = timelineWeeks.findIndex((w) => dotWeeks.has(w));
    datasets.push(QC.qualityLineDataset(
      timelineWeeks.map((w) => ({ x: w, y: Math.round(QC.weightedQuality(total(w))) })),
      firstPlannedIdx >= 0 ? firstPlannedIdx : null,
      qualityLineHidden
    ));

    if (zoneChart) zoneChart.destroy();
    zoneChart = new Chart(canvas.getContext('2d'), {
      data: { labels: timelineWeeks, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        onClick: (_, elements) => {
          if (!elements.length) return;
          const week = timelineWeeks[elements[0].index];
          if (week >= current) goToWeek(week);
        },
        plugins: {
          // Légende réduite à la courbe de qualité pondérée : un clic la masque / l'affiche.
          legend: {
            labels: { color: '#9aa7c2', boxWidth: 12, filter: (item) => item.text === QC.QUALITY_LINE_LABEL },
            onClick: (e, item, legend) => {
              const chart = legend.chart;
              chart.setDatasetVisibility(item.datasetIndex, !chart.isDatasetVisible(item.datasetIndex));
              qualityLineHidden = !chart.isDatasetVisible(item.datasetIndex);
              localStorage.setItem('planning.qualityLineHidden', qualityLineHidden ? '1' : '0');
              chart.update();
            },
          },
          tooltip: {
            // Une ligne par zone (réalisé + prévu cumulés) : la barre réalisée si elle existe, sinon la prévue.
            filter: (ctx) => {
              const w = ctx.raw && ctx.raw.x;
              const i = ctx.dataset.zoneIndex;
              if (!w || !(total(w)[i] > 0)) return false;
              const hasReal = real(w)[i] > 0;
              return ctx.dataset.isPlanned ? !hasReal : hasReal;
            },
            itemSort: (a, b) => (b.dataset.zoneIndex % VERY_EASY) - (a.dataset.zoneIndex % VERY_EASY) || a.dataset.zoneIndex - b.dataset.zoneIndex, // très facile en dernier
            callbacks: {
              title: (items) => (items.length ? `Semaine du ${fmtDateFR(items[0].raw.x)}` : ''),
              label: (ctx) => `${ZONE_NAMES[ctx.dataset.zoneIndex] || VERY_EASY_NAME} : ${fmtMinutes(Math.round(total(ctx.raw.x)[ctx.dataset.zoneIndex]))}`,
              footer: (items) => {
                if (!items.length) return [];
                const w = items[0].raw.x;
                return [`Total : ${fmtMinutes(Math.round(weekSum(total(w))))} · qualité pondérée ${Math.round(QC.weightedQuality(total(w)))} min`, ...QC.coherenceFooterLines(coherence.get(w), dotWeeks.has(w)).filter(Boolean)];
              },
            },
          },
        },
        scales: {
          x: { stacked: true, ticks: { color: '#9aa7c2', callback: (_, idx) => fmtDateFR(timelineWeeks[idx]) }, grid: { color: '#2a3348' } },
          y: {
            stacked: true,
            beginAtZero: true,
            title: { display: true, text: 'Heures / semaine', color: '#9aa7c2' },
            ticks: { color: '#9aa7c2' },
            grid: { color: '#2a3348' },
          },
          yQuality: QC.qualityAxis('#9aa7c2'),
        },
      },
    });
  }

  /** Navigue le calendrier vers le mois d'une semaine donnée et met en évidence sa barre d'actions (utilisé par le clic sur le graphique). */
  function goToWeek(week) {
    const weekDate = new Date(week + 'T00:00:00Z');
    currentYear = weekDate.getUTCFullYear();
    currentMonth = weekDate.getUTCMonth() + 1;
    currentWeek = week;
    renderMonthCalendar();
    fetchCalendarMonth(currentYear, currentMonth);
    requestAnimationFrame(() => {
      // Bandeau de semaine, ou colonne « Semaine » sur grand écran : celui des deux qui est affiché
      const bar = [...el.monthGrid.querySelectorAll(`[data-week="${week}"]`)].find((b) => b.offsetHeight);
      if (!bar) return;
      bar.scrollIntoView({ behavior: 'smooth', block: 'start' });
      bar.classList.add('flash');
      setTimeout(() => bar.classList.remove('flash'), 1400);
    });
  }

  // ── Event wiring ──────────────────────────────────────────────

  if (el.athleteSelect) {
    el.athleteSelect.addEventListener('change', () => {
      athleteId = el.athleteSelect.value;
      athleteGen++;
      bootSeededMonthKey = null;
      chronicData = null;
      calendarCache = {};
      // Nouveaux objets : les envois en cours de l'athlète précédent se terminent sur les anciens.
      pendingSessions = [];
      pendingEdits = {};
      pendingDeletes = new Set();
      sending = new Set();
      failed = new Map();
      hideToast();
      loadChronicData();
      zoneHistory = null;
      zoneHistoryBySport = {};
      zoneHistoryFrom = null;
      loadZoneHistory();
      fetchCalendarMonth(currentYear, currentMonth);
      refreshAll();
    });
  }

  el.libSearch.addEventListener('input', () => { searchQuery = el.libSearch.value; renderLibrary(); });
  if (el.folderFilter) el.folderFilter.addEventListener('change', () => { folderFilter = el.folderFilter.value; renderLibrary(); });

  el.libraryCancel.addEventListener('click', closeLibraryModal);
  el.libraryModal.addEventListener('click', (e) => { if (e.target === el.libraryModal) closeLibraryModal(); });
  el.librarySessionLibre.addEventListener('click', () => {
    const date = libraryTargetDate;
    closeLibraryModal();
    if (date) addManualPlanSession(date);
  });

  el.clearPendingBtn.addEventListener('click', dropFailed);
  el.sendPendingBtn.addEventListener('click', () => [...failed.keys()].forEach((key) => sync(key)));
  // Un envoi a échoué, ou n'a pas encore abouti : prévenir avant de quitter la page.
  window.addEventListener('beforeunload', (e) => {
    if (!failed.size) return;
    e.preventDefault();
    e.returnValue = '';
  });

  el.prevMonth.addEventListener('click', () => shiftPeriod(-1));
  el.nextMonth.addEventListener('click', () => shiftPeriod(1));
  if (el.phoneViewToggle) {
    el.phoneViewToggle.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (btn) setPhoneView(btn.dataset.view);
    });
  }
  el.todayBtn.addEventListener('click', () => {
    currentWeek = currentWeekIso();
    const d = new Date(); currentYear = d.getFullYear(); currentMonth = d.getMonth() + 1;
    renderMonthCalendar(); fetchCalendarMonth(currentYear, currentMonth);
  });
  el.exportCsvBtn.addEventListener('click', () => {
    const qs = new URLSearchParams({ athleteId }).toString();
    window.location.href = `/api/planning/export-csv?${qs}`;
  });

  // Calendrier : séances (ajout/édition/suppression)
  el.monthGrid.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.chip-copy');
    if (copyBtn) {
      const chip = copyBtn.closest('.session-chip');
      if (chip) copySessionFromChip(chip);
      return;
    }

    const pasteBtn = e.target.closest('.plan-paste-session');
    if (pasteBtn) { pasteSession(pasteBtn.dataset.date); return; }

    const removeBtn = e.target.closest('.chip-remove');
    if (removeBtn) {
      const chip = removeBtn.closest('.session-chip');
      if (chip && chip.dataset.pendingId) {
        removePending(chip.dataset.pendingId);
      } else if (chip && chip.dataset.eventId) {
        toggleRealDelete(chip.dataset.eventId);
      }
      return;
    }

    const pendingChip = e.target.closest('.session-chip.pending');
    if (pendingChip && pendingChip.dataset.pendingId) { openEditModal(pendingChip.dataset.pendingId); return; }

    const realChip = e.target.closest('.session-chip.real');
    if (realChip && realChip.dataset.eventId) {
      const status = realChip.dataset.status;
      if (realChip.dataset.race && status !== 'done') {
        window.location.href = `/competition?athleteId=${encodeURIComponent(athleteId)}`;
        return;
      }
      if (status === 'done' || status === 'missed' || status === 'extra') {
        openRecapModal(realChip.dataset.eventId);
      } else {
        openEditModalForReal(realChip.dataset.eventId);
      }
      return;
    }

    const addBtn = e.target.closest('.plan-add-session');
    if (addBtn) { openLibraryModal(addBtn.dataset.date); return; }
  });

  el.editSave.addEventListener('click', saveEditModal);
  el.editCancel.addEventListener('click', closeEditModal);
  el.editModal.addEventListener('click', (e) => { if (e.target === el.editModal) closeEditModal(); });
  el.editDescription.addEventListener('input', updateEditComputedInfo);
  el.editRpe.addEventListener('input', updateEditComputedInfo);

  // Fenêtre d'une séance, sur téléphone : supprimer, copier, déplacer.
  const chipRef = () => { followCreated(); return { dataset: editingPendingId ? { pendingId: editingPendingId } : { eventId: editingRealId } }; };
  if (el.editDelete) {
    el.editDelete.addEventListener('click', () => {
      followCreated();
      const pendingId = editingPendingId;
      const realId = editingRealId;
      const isDraft = Boolean(draftSession);
      closeEditModal();
      if (realId) toggleRealDelete(realId);
      else if (!isDraft) removePending(pendingId);
    });
    el.editCopy.addEventListener('click', () => { copySessionFromChip(chipRef()); closeEditModal(); });
  }
  if (el.recapDelete) {
    el.recapDelete.addEventListener('click', () => { closeRecapModal(); toggleRealDelete(recapId); });
    el.recapCopy.addEventListener('click', () => { closeRecapModal(); copySessionFromChip({ dataset: { eventId: recapId } }); });
  }
  if (el.recapMoveDate) {
    // Le déplacement part au bouton, pas à chaque date parcourue dans le sélecteur de l'iPhone.
    const movedTo = () => {
      const s = findRealSessionById(recapId);
      const date = el.recapMoveDate.value;
      return s && date && date !== (pendingEdits[recapId] || s).date ? date : null;
    };
    el.recapMoveDate.addEventListener('change', () => { el.recapClose.textContent = movedTo() ? 'Déplacer' : 'Fermer'; });
    el.recapClose.addEventListener('click', () => { const date = movedTo(); if (date) moveRealSession(recapId, date); });
  }

  if (el.recapClose) el.recapClose.addEventListener('click', closeRecapModal);
  if (el.recapModal) el.recapModal.addEventListener('click', (e) => { if (e.target === el.recapModal) closeRecapModal(); });

  if (el.planModeBtn) {
    el.planModeBtn.addEventListener('click', () => {
      chartHidden = !chartHidden;
      sessionStorage.setItem('planning.planMode', chartHidden ? '0' : '1');
      applyChartVisibility();
    });
  }

  wireDragAndDrop(el.monthGrid, '.mcal-day');
  if (touchScreen) wireTouchDrag(el.monthGrid);

  // Copier / coller au clavier : ⌘C / Ctrl+C sur la carte survolée, ⌘V / Ctrl+V sur le jour survolé,
  // Échap pour vider. Ignoré pendant une saisie, une sélection de texte ou avec une fenêtre ouverte.
  el.monthGrid.addEventListener('mouseover', (e) => {
    hoveredChip = e.target.closest('.session-chip');
    const day = e.target.closest('.mcal-day');
    hoveredDate = day ? day.dataset.date : null;
  });
  el.monthGrid.addEventListener('mouseleave', () => { hoveredChip = null; hoveredDate = null; });
  if (el.clipboardClear) el.clipboardClear.addEventListener('click', clearCopiedSession);
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
    if ([...document.querySelectorAll('.modal-overlay')].some((m) => m.style.display === 'flex')) return;
    if (e.key === 'Escape' && copiedSession) { clearCopiedSession(); return; }
    if (readOnly || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'c' && hoveredChip && !String(window.getSelection() || '')) {
      if (!sessionContentFromChip(hoveredChip)) return;
      e.preventDefault();
      copySessionFromChip(hoveredChip);
    } else if (key === 'v' && copiedSession && hoveredDate && hoveredDate >= todayIso()) {
      e.preventDefault();
      pasteSession(hoveredDate);
    }
  });

  // ── Init ──────────────────────────────────────────────────────
  if (readOnly) {
    for (const field of [el.editName, el.editRpe, el.editDescription]) field.readOnly = true;
  } else {
    renderLibrary();
    loadIntervalsWorkouts();
  }
  renderMonthCalendar();
  fetchCalendarMonth(currentYear, currentMonth);
  // Charge chronique (6 mois d'historique) chargée en parallèle : le calendrier n'attend pas.
  if (!chronicData) loadChronicData();
  loadZoneHistory();
  applyChartVisibility();

})();
