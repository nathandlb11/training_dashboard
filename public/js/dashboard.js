/* global Chart, Format */
(function () {
  'use strict';

  const boot = window.__BOOTSTRAP__ || { params: {}, data: null };
  const charts = {}; // registre des instances Chart.js pour destroy/recreate

  const els = {
    athlete: document.getElementById('athleteSelect'),
    historyStart: document.getElementById('historyStart'),
    content: document.getElementById('dashboard-content'),
    historyEnd: document.getElementById('historyEnd'),
    historyEndField: document.getElementById('historyEndField'),
    historyEndToggle: document.getElementById('historyEndToggle'),
    exportCsvBtn: document.getElementById('exportCsvBtn'),
  };

  if (!els.content) return; // page en erreur / clé API manquante

  if (els.exportCsvBtn) {
    els.exportCsvBtn.addEventListener('click', () => {
      if (!checkEndDate()) return;
      const qs = new URLSearchParams(currentParams()).toString();
      window.location.href = `/api/dashboard/export-csv?${qs}`;
    });
  }

  const HR_DEFAULT_SPORTS = ['Ride', 'Run / Trail']; // sports cochés par défaut dans le graphique zones FC
  const HR_ZONE_COLORS = ['#3b82f6', '#94a3b8', '#eab308', '#ef4444']; // FC : Z1 / Z2-Z3 zone grise / Z4 / Z5-Z7
  let hrZoneSelection = null; // Set<string> des sports cochés pour le graphique zones FC (null = pas encore initialisé)
  const PACE_ZONE_COLORS = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444']; // EF / zone grise / sub-seuil / VO2 (allure, puissance, combiné)

  const VERY_EASY_COLOR = '#22c55e'; // séances au RPE : RPE 1

  function debounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  /** Durée lisible pour les infobulles : "45 min" sous l'heure, sinon "3h30m" (ou "3h" pile). */
  function fmtHours(hours) {
    const total = Math.round((Number(hours) || 0) * 60);
    if (total < 60) return `${total} min`;
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`;
  }

  function currentParams() {
    const params = {
      athleteId: els.athlete ? els.athlete.value : boot.params.athleteId || '0',
      historyStart: els.historyStart.value,
    };
    if (els.historyEndToggle.checked) params.historyEnd = els.historyEnd.value;
    if (boot.widgetToken) params.token = boot.widgetToken;
    return params;
  }

  /** Date de fin (si activée) entre le début d'analyse et aujourd'hui ; sinon le navigateur l'indique. */
  function checkEndDate() {
    els.historyEnd.min = els.historyStart.value;
    return !els.historyEndToggle.checked || els.historyEnd.reportValidity();
  }

  async function getJson(url) {
    const res = await fetch(url);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Erreur inconnue' }));
      throw new Error(err.error || 'Erreur inconnue');
    }
    return res.json();
  }

  /** Dashboard sans les zones d'allure CAP (la partie lente), demandées ensuite par loadPaceZones. */
  function fetchData(params) {
    const qs = new URLSearchParams({ ...params, paceZones: '0' }).toString();
    return getJson(`/api/dashboard-data?${qs}`);
  }

  /** Complète `data` avec les zones d'allure, sauf si une autre sélection a été demandée entre-temps. */
  async function loadPaceZones(data, params, seq) {
    if (!data || data.empty || !data.paceZonePending) return;
    let pace = null;
    try {
      pace = (await getJson(`/api/dashboard/pace-zones?${new URLSearchParams(params).toString()}`)).paceZoneChart;
    } catch (e) {
      pace = null; // graphique alors limité au vélo, comme quand l'allure n'est pas disponible
    }
    if (seq !== requestSeq) return;
    data.paceZoneChart = pace;
    data.paceZonePending = false;
    if (combinedDrawn) renderCombinedZoneChart(data);
  }

  // ── Dernières données connues (cache du navigateur) ─────────────────────────────────────────
  // La période par défaut (6 mois glissants jusqu'à aujourd'hui) garde la même clé d'un jour à
  // l'autre : c'est justement à la première ouverture de la journée que le serveur est le plus lent.
  const defaultHistoryStart = boot.params.historyStart;
  function cacheKey(params) {
    const start = params.historyStart === defaultHistoryStart ? 'defaut' : params.historyStart;
    return `dash:${params.athleteId}:${start}:${params.historyEnd || ''}`;
  }

  /** Remplace les zones d'allure des données affichées et redessine leur graphique s'il est visible. */
  function applyPace(data, pace) {
    data.paceZoneChart = pace;
    data.paceZonePending = false;
    if (combinedDrawn) renderCombinedZoneChart(data);
  }

  /**
   * Charge le dashboard : dernières données connues tout de suite, puis données fraîches (redessinées
   * seulement si elles ont changé), puis zones d'allure CAP (la partie lente), même principe.
   */
  async function loadDashboard(params, seq) {
    const key = cacheKey(params);
    let shown = null; // données actuellement affichées
    let base = null;
    try {
      base = await CapCache.swr(`${key}:base`, () => fetchData(params), (data, fromCache) => {
        if (seq !== requestSeq) return;
        render(data, false);
        shown = data;
        els.content.classList.remove('is-loading');
        if (fromCache && data.paceZonePending) {
          CapCache.get(`${key}:pace`).then((text) => {
            if (text !== undefined && shown === data && data.paceZonePending && seq === requestSeq) applyPace(data, JSON.parse(text));
          });
        }
      });
    } catch (e) {
      if (seq !== requestSeq) return;
      if (!e.shownFromCache) els.content.innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
      return;
    } finally {
      if (seq === requestSeq) els.content.classList.remove('is-loading');
    }

    if (seq !== requestSeq || !shown || !base || base.empty || !base.paceZonePending) return;
    let pace;
    try {
      pace = (await getJson(`/api/dashboard/pace-zones?${new URLSearchParams(params).toString()}`)).paceZoneChart;
    } catch (e) {
      // Graphique alors limité au vélo, comme quand l'allure n'est pas disponible (sauf s'il en avait déjà).
      const known = shown.paceZonePending ? await CapCache.get(`${key}:pace`) : undefined;
      if (known === undefined) shown.paceZoneFailed = true;
      if (seq === requestSeq && shown.paceZonePending) applyPace(shown, known === undefined ? null : JSON.parse(known));
      CapCache.reportError(e, true);
      return;
    }
    if (seq !== requestSeq) return;
    CapCache.set(`${key}:pace`, JSON.stringify(pace));
    if (shown.paceZonePending || JSON.stringify(shown.paceZoneChart) !== JSON.stringify(pace)) applyPace(shown, pace);
  }

  /** Premier affichage : cartes grises animées et étape en cours, au lieu d'une page vide. */
  function renderSkeleton() {
    const card = '<div class="card"><div class="skeleton skeleton-title"></div><div class="skeleton skeleton-chart"></div></div>';
    els.content.innerHTML = `
      <div class="load-status" role="status"><span class="load-spinner"></span><span id="load-status-text">Récupération des activités Intervals.icu…</span></div>
      <div class="grid-2 dash-charts">${card.repeat(4)}</div>`;
    // Sans cache (1re ouverture de la journée), la lecture peut durer : on le dit plutôt que de laisser croire à un blocage.
    const steps = [
      [6000, 'Calcul de la charge, de l\'ACWR et des zones…'],
      [15000, 'Toujours en cours : la première ouverture de la journée peut prendre jusqu\'à une minute.'],
    ];
    steps.forEach(([ms, text]) =>
      setTimeout(() => {
        const node = document.getElementById('load-status-text');
        if (node) node.textContent = text;
      }, ms)
    );
  }

  // Numéro de la dernière requête lancée : une réponse plus ancienne (ex. athlète précédent, plus
  // lente à revenir) est ignorée pour ne jamais afficher les données d'une autre personne.
  let requestSeq = 0;
  let combinedDrawn = false; // graphique "Travail par zone" déjà dessiné pour les données affichées

  const runFilterChange = debounce(async () => {
    const seq = ++requestSeq;
    await loadDashboard(currentParams(), seq);
  }, 350);

  function onFilterChange() {
    if (!checkEndDate()) return;
    // Les graphiques affichés appartiennent à l'ancienne sélection : on les grise immédiatement.
    els.content.classList.add('is-loading');
    requestSeq++; // invalide toute requête déjà en vol
    runFilterChange();
  }

  [els.athlete, els.historyStart, els.historyEnd].filter(Boolean).forEach((el) => el.addEventListener('change', onFilterChange));

  els.historyEndToggle.addEventListener('change', () => {
    const on = els.historyEndToggle.checked;
    els.historyEndField.style.display = on ? '' : 'none';
    if (on && !els.historyEnd.value) els.historyEnd.value = els.historyEnd.max;
    // Fin = aujourd'hui : même analyse qu'avec l'option désactivée, rien à recharger.
    if (els.historyEnd.value !== els.historyEnd.max) onFilterChange();
  });

  function destroyChart(id) {
    if (charts[id]) {
      charts[id].destroy();
      delete charts[id];
    }
  }

  function baseTimeScale(extra) {
    return Object.assign(
      {
        type: 'time',
        time: { unit: 'day', tooltipFormat: 'dd/MM/yyyy' },
        ticks: { color: '#8b8d98', maxRotation: 0 },
        grid: { color: 'rgba(255,255,255,0.06)' },
      },
      extra || {}
    );
  }

  // ------------------------------------------------------------
  // KPIs
  // ------------------------------------------------------------
  /** Position de la valeur du jour par rapport à la norme personnelle sur 60 jours (moyenne ± écart-type). */
  function normBar(m) {
    if (!m || !m.baseline || !(m.baseline.sd > 0)) return '';
    const { mean, sd } = m.baseline;
    const left = Math.min(97, Math.max(3, ((m.value - (mean - 3 * sd)) / (6 * sd)) * 100));
    return `<div class="norm" aria-hidden="true"><i></i><b style="left:${left.toFixed(1)}%;background:${m.zone ? m.zone.color : 'var(--text)'}"></b></div>`;
  }

  /** KPI du jour : ACWR, VFC, FC de repos, heures sur 7 jours (tous sports), km et D+ à pied sur 7 jours. */
  function renderKpis(data) {
    const t = data.todayKpis;
    if (!t) return '';
    const l = t.last7;
    const p = t.prev7;
    const fr = (v, d = 1) => v.toFixed(d).replace('.', ',');
    const delta = (cur, prev, unit) => {
      if (!prev && !cur) return 'aucune séance';
      const d = cur - prev;
      return `${d >= 0 ? '+' : '−'}${fr(Math.abs(d))} ${unit} vs 7 j d'avant`;
    };
    const zone = AcwrGauge.zone(t.acwr);
    const projected = AcwrGauge.has(t.projectedAcwr) && AcwrGauge.has(t.acwr) && Math.abs(t.projectedAcwr - t.acwr) >= 0.005;
    const hero = `
      <div class="kpi kpi-acwr" title="Charge des 7 derniers jours ÷ moyenne hebdomadaire des 28 jours d'avant">
        <div class="kpi-acwr-head">
          <div><div class="label">ACWR ${data.meta.pastEnd ? `au ${formatFr(t.date)}` : 'du jour'}</div><div class="value">${AcwrGauge.fmt(t.acwr)}</div></div>
          <div class="kpi-acwr-zone">${zone ? `<strong><i style="background:${zone.color}"></i>${zone.label}</strong><span>${zone.hint}</span>` : "<span>pas assez d'historique</span>"}</div>
        </div>
        ${AcwrGauge.bar(t.acwr)}
        ${zone ? `<div class="sub">7 j : ${fmtInt(t.acute)} · chronique : ${fmtInt(t.chronic)}${projected ? ` · <b>${AcwrGauge.fmt(t.projectedAcwr)}</b> après la séance prévue` : ''}</div>` : ''}
      </div>`;
    // VFC et FC de repos : dernière valeur connue, située dans la norme personnelle.
    const w = t.wellness || {};
    const wellness = (m, label, unit) => {
      if (!m) return { label, value: '–', sub: 'pas de donnée' };
      const b = m.baseline;
      const stale = m.date && m.date !== t.date ? ` · ${formatFr(m.date).slice(0, 5)}` : '';
      return {
        label,
        value: `${Math.round(m.value)} <small>${unit}</small>`,
        extra: normBar(m),
        sub: `${b ? `${m.zone ? `${m.zone.label.toLowerCase()} · ` : ''}norme ${Math.round(b.mean - b.sd)} à ${Math.round(b.mean + b.sd)}` : 'norme en cours de calcul'}${stale}`,
        title: b ? `Norme 60 j : ${Math.round(b.mean)} ± ${b.sd} · moyenne 7 j : ${Math.round(m.avg7)}${m.zone ? ` · ${m.zone.hint}` : ''}` : '',
      };
    };
    const items = [
      wellness(w.hrv, 'VFC', 'ms'),
      wellness(w.rhr, 'FC repos', 'bpm'),
      { label: 'Entraînement · 7 j', value: fmtHours(l.hours), sub: delta(l.hours, p.hours, 'h') },
      {
        label: 'À pied · 7 j',
        value: `${Math.round(l.runKm)} <small>km</small> · ${fmtInt(l.runDplus)} <small>m D+</small>`,
        sub: delta(l.runKm, p.runKm, 'km'),
      },
    ];
    return `
      <div class="kpis kpis-today">
        ${hero}
        ${items.map((it) => `
          <div class="kpi"${it.title ? ` title="${it.title}"` : ''}>
            <div class="kpi-body">
              <div class="label">${it.label}</div>
              <div class="value">${it.value}</div>
              ${it.extra || ''}
              <div class="sub">${it.sub}</div>
            </div>
          </div>`).join('')}
      </div>`;
  }

  function formatFr(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  // ------------------------------------------------------------
  // Période affichée (6 semaines / 3 mois / 6 mois) : simple cadrage des graphiques, sans rechargement.
  // Les données chargées, elles, dépendent des dates d'analyse.
  // ------------------------------------------------------------
  const RANGES = { '6s': 42, '3m': 91, tout: null };
  const AHEAD_DAYS = { '6s': 41, '3m': 41, tout: 83 }; // planifié montré après la semaine en cours
  const isPhone = window.matchMedia('(max-width: 640px)').matches;
  let range = localStorage.getItem('dash.range');
  if (!(range in RANGES)) range = isPhone ? '3m' : 'tout';

  function mondayOf(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return addDays(iso, -((new Date(y, m - 1, d).getDay() + 6) % 7));
  }

  /** Dernier jour réalisé de l'analyse : aujourd'hui, ou la date de fin choisie. */
  const refDate = (data) => (data.todayKpis && data.todayKpis.date) || isoDate(new Date());

  /** Premier et dernier jour affichés, null = pas de limite. */
  function rangeBounds(data) {
    const days = RANGES[range];
    const ref = refDate(data);
    return {
      from: days ? mondayOf(addDays(ref, -days)) : null,
      to: data.meta.pastEnd ? null : addDays(mondayOf(ref), AHEAD_DAYS[range]),
    };
  }

  /**
   * Bornes de l'axe des dates. `weekly` : demi-semaine de marge de chaque côté pour ne pas couper les
   * barres, et fin à la dernière semaine planifiée plutôt que sur du vide.
   */
  function xLimits(data, weekly) {
    const { from, to } = rangeBounds(data);
    if (!weekly) return { min: from || undefined, max: from ? refDate(data) : undefined };
    const wl = data.acwrChart.weeklyLoad;
    const thisWeek = mondayOf(refDate(data));
    const last = to ? wl.weeks.filter((w, i) => w <= to && (wl.planned[i] || 0) > 0).pop() || thisWeek : thisWeek;
    return {
      min: addDays(from || mondayOf(els.historyStart.value || data.meta.minDate), -4),
      max: addDays(last > thisWeek ? last : thisWeek, 4),
    };
  }

  const inRange = (week, { from, to }) => (!from || week >= from) && (!to || week <= to);
  const weekTitle = (week) => `Semaine du ${new Date(`${week}T00:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`;

  /** Toutes les semaines (lundis) entre deux semaines, bornes comprises. */
  function weeksBetween(first, last) {
    const out = [];
    for (let w = first; w <= last; w = addDays(w, 7)) out.push(w);
    return out;
  }

  function segmented(id, label, options, active) {
    return `<div class="segmented seg-soft" id="${id}" role="group" aria-label="${label}">${options
      .map(([key, text]) => `<button type="button" data-key="${key}" class="${key === active ? 'active' : ''}" aria-pressed="${key === active}">${escapeHtml(text)}</button>`).join('')}</div>`;
  }
  function onSegment(id, fn) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      el.querySelectorAll('button').forEach((x) => {
        x.classList.toggle('active', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      });
      fn(b.dataset.key);
    });
  }

  const gridColor = 'rgba(255,255,255,0.06)';
  function weekScales(data, yTick) {
    return {
      x: baseTimeScale({ time: { unit: 'week', isoWeekday: 1, tooltipFormat: 'dd/MM/yyyy' }, offset: false, grid: { display: false }, ...xLimits(data, true) }),
      y: { beginAtZero: true, ticks: { color: '#8b8d98', maxTicksLimit: 5, ...(yTick ? { callback: yTick } : {}) }, grid: { color: gridColor }, border: { display: false } },
    };
  }
  /** Barre réalisée (pleine) et barre planifiée (contour) superposées sur la même semaine. */
  function realAndPlanned(real, planned, color, label) {
    const bar = { type: 'bar', grouped: false, maxBarThickness: 26, categoryPercentage: 0.86, barPercentage: 0.9, borderRadius: 3 };
    return [
      { ...bar, label, data: real, backgroundColor: color, order: 1 },
      { ...bar, label: `${label} planifié`, isPlanned: true, data: planned, backgroundColor: hexToRgba(color, 0.14), borderColor: hexToRgba(color, 0.8), borderWidth: 1.5, borderSkipped: false, order: 2 },
    ];
  }

  // ------------------------------------------------------------
  // Volume — course à pied et vélo : une donnée à la fois, réalisé et planifié sur la même échelle
  // ------------------------------------------------------------
  const VOLUME = {
    cap: {
      canvas: 'chart-cap', data: (d) => d.capChart, color: '#ff8a3d', planned: { heures: 'plannedHeures' },
      metrics: [['km', 'Km'], ['dplus', 'D+'], ['heures', 'Heures']],
    },
    bike: {
      canvas: 'chart-bike', data: (d) => d.bikeChart, color: '#7c6cff', planned: { heures: 'plannedHeures', kj: 'plannedKj' },
      metrics: [['km', 'Km'], ['dplus', 'D+'], ['heures', 'Heures'], ['kj', 'kJ']],
    },
  };
  const fmtInt = (v) => Math.round(v).toLocaleString('fr-FR');
  const VOLUME_FMT = {
    km: (v) => `${v.toFixed(v >= 100 ? 0 : 1).replace('.', ',')} km`,
    dplus: (v) => `${fmtInt(v)} m`,
    heures: (v) => fmtHours(v),
    kj: (v) => `${fmtInt(v)} kJ`,
  };
  function volumeMetric(sport) {
    const saved = localStorage.getItem(`dash.${sport}Metric`);
    return VOLUME[sport].metrics.some(([k]) => k === saved) ? saved : 'heures';
  }

  function volumeCard(sport, title, emptyText) {
    return `
      <div class="card">
        <div class="card-top"><h3 class="card-title">${title}</h3><span class="caption" id="${sport}-plan"></span></div>
        <div class="big-stat" id="${sport}-stat"></div>
        ${segmented(`${sport}-metric`, 'Donnée affichée', VOLUME[sport].metrics, volumeMetric(sport))}
        <div class="chart-wrap" id="${sport}-wrap"><canvas id="${VOLUME[sport].canvas}"></canvas></div>
        <p class="alert alert-info" id="${sport}-empty" style="display:none;">${emptyText}</p>
        <div class="chart-key" id="${sport}-key"></div>
      </div>`;
  }

  function renderVolumeChart(data, sport) {
    destroyChart(sport);
    const cfg = VOLUME[sport];
    const c = cfg.data(data);
    const metric = volumeMetric(sport);
    const plannedKey = data.meta.pastEnd ? null : cfg.planned[metric];
    const thisWeek = mondayOf(refDate(data));
    const realBy = new Map(c.weeks.map((w, i) => [w, c[metric][i] || 0]));
    // Plan des semaines terminées : sans intérêt ici, seul le réalisé y est montré.
    const planBy = new Map((plannedKey ? c.plannedWeeks : []).map((w, i) => [w, (c[plannedKey] || [])[i] || 0]).filter(([w, v]) => w >= thisWeek && v > 0));
    const raceBy = new Map(c.plannedWeeks.map((w, i) => [w, (c.plannedRaces || [])[i]]));
    const empty = ![...realBy.values()].some((v) => v > 0) && !planBy.size;
    setVisible(`${sport}-wrap`, !empty);
    setVisible(`${sport}-empty`, empty);
    ['stat', 'plan', 'key'].forEach((k) => { document.getElementById(`${sport}-${k}`).innerHTML = ''; });
    if (empty) return;

    const all = [...realBy.keys(), ...planBy.keys()].sort();
    const weeks = weeksBetween(all[0], all[all.length - 1]);
    const bounds = rangeBounds(data);
    // Moyenne des semaines terminées affichées, semaines sans séance comprises.
    const done = weeks.filter((w) => inRange(w, bounds) && (data.meta.pastEnd ? w <= thisWeek : w < thisWeek));
    const avg = done.length ? done.reduce((t, w) => t + (realBy.get(w) || 0), 0) / done.length : null;
    const fmt = VOLUME_FMT[metric];
    if (avg != null) document.getElementById(`${sport}-stat`).innerHTML = `${fmt(avg)} <small>par semaine en moyenne</small>`;
    if (planBy.has(thisWeek)) document.getElementById(`${sport}-plan`).textContent = `plan : ${fmt(planBy.get(thisWeek))} cette sem.`;

    const datasets = realAndPlanned(
      weeks.map((w) => ({ x: w, y: realBy.get(w) || null })),
      weeks.map((w) => ({ x: w, y: planBy.get(w) || null })),
      cfg.color, cfg.metrics.find(([k]) => k === metric)[1]);
    if (!planBy.size) datasets.pop();
    if (avg > 0) {
      datasets.push({
        type: 'line', label: 'Moyenne', data: [{ x: weeks[0], y: avg }, { x: weeks[weeks.length - 1], y: avg }],
        borderColor: '#d4d4d8', borderDash: [3, 4], borderWidth: 1.5, pointRadius: 0, pointHitRadius: 0, order: 0,
      });
    }
    document.getElementById(`${sport}-key`).innerHTML = `
      <span><i style="background:${cfg.color}"></i>Réalisé</span>
      ${planBy.size ? `<span><i class="outline" style="--c:${cfg.color}"></i>Planifié</span>` : ''}
      ${avg > 0 ? '<span><i class="dash"></i>Moyenne</span>' : ''}`;
    charts[sport] = new Chart(document.getElementById(cfg.canvas).getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'x', intersect: false },
        plugins: {
          tooltip: {
            filter: (ctx) => ctx.dataset.type === 'bar' && ctx.raw.y != null,
            callbacks: {
              title: (items) => (items.length ? weekTitle(items[0].raw.x) : ''),
              label: (ctx) => `${ctx.dataset.isPlanned ? 'Planifié' : 'Réalisé'} : ${fmt(ctx.raw.y)}`,
              footer: (items) => (items.length && raceBy.get(items[0].raw.x) ? `🏁 ${raceBy.get(items[0].raw.x)}` : ''),
            },
          },
        },
        scales: weekScales(data, metric === 'heures' ? (v) => `${String(v).replace('.', ',')}h` : null),
      },
    });
  }

  // ------------------------------------------------------------
  // Charge hebdomadaire : Foster (avec la zone ACWR 1,0 à 1,3 en charge) ou TRIMP
  // ------------------------------------------------------------
  const LOAD_COLOR = '#19b3ff';
  let loadMode = localStorage.getItem('dash.loadMode') === 'trimp' ? 'trimp' : 'foster';
  let selectedWeek = null; // semaine détaillée sous le graphique (null = semaine en cours)

  /** Une ligne par semaine : réalisé, total prévu, charge chronique et ACWR (Foster seulement). */
  function loadRows(data) {
    const current = data.meta.pastEnd ? null : mondayOf(refDate(data));
    const isFuture = (w) => current != null && w > current;
    const c = data.acwrChart;
    const wl = c.weeklyLoad;
    if (loadMode === 'trimp') {
      const t = data.trimpChart;
      const by = new Map(t.weeks.map((w, i) => [w, { real: t.trimp[i] || 0, rest: t.plannedTrimp[i] || 0 }]));
      return weeksBetween(t.weeks[0], t.weeks[t.weeks.length - 1]).map((week) => ({ week, real: 0, rest: 0, ...by.get(week), isFuture: isFuture(week), isCurrent: week === current }));
    }
    const load = new Map(wl.weeks.map((w, i) => [w, { real: wl.real[i] || 0, rest: wl.planned[i] || 0 }]));
    const past = new Map(c.weeks.map((w, i) => [w, { chronic: c.chronicLoad4w[i], acwr: c.acwr[i] }]));
    const next = new Map(c.forecast.weeks.map((w, i) => [w, { chronic: c.forecast.chronicLoad4w[i], acwr: c.forecast.acwr[i] }]));
    const races = new Map(c.raceMarkers.map((r) => [r.week, r.name]));
    return weeksBetween(wl.weeks[0], wl.weeks[wl.weeks.length - 1]).map((week) => {
      const row = { week, real: 0, rest: 0, ...load.get(week), ...(isFuture(week) ? next.get(week) : past.get(week)), race: races.get(week), isFuture: isFuture(week), isCurrent: week === current };
      if (row.isCurrent) {
        // Semaine en cours : réalisé + reste du plan, rapporté à la charge chronique du jour.
        row.chronic = c.currentChronicLoad;
        row.acwr = row.chronic > 0 ? (row.real + row.rest) / row.chronic : null;
      }
      return row;
    });
  }

  function renderWeekDetail(rows) {
    const el = document.getElementById('week-detail');
    const row = rows.find((r) => r.week === selectedWeek) || rows.find((r) => r.isCurrent) || rows[rows.length - 1];
    if (!el || !row) return row;
    const cell = (value, label) => `<div><strong>${value}</strong><span>${label}</span></div>`;
    const cells = [];
    if (!row.isFuture) cells.push(cell(fmtInt(row.real), 'réalisé'));
    if (row.isFuture || row.rest > 0) cells.push(cell(fmtInt(row.rest), row.isFuture ? 'prévu' : 'encore prévu'));
    if (loadMode === 'foster') {
      if (cells.length < 2) cells.push(cell(row.chronic > 0 ? fmtInt(row.chronic) : '–', 'chronique'));
      cells.push(cell(AcwrGauge.fmt(row.acwr), row.isFuture || row.isCurrent ? 'ACWR dimanche' : 'ACWR'));
    }
    el.innerHTML = `<div class="card-top"><h4 class="field-sub">${weekTitle(row.week)}</h4><span class="caption">${row.race ? `🏁 ${escapeHtml(row.race)}` : `${matchMedia('(hover: hover)').matches ? 'clique sur' : 'touche'} une barre pour changer`}</span></div><div class="week-cells">${cells.join('')}</div>`;
    return row;
  }

  function renderLoadChart(data) {
    destroyChart('load');
    const hasData = loadMode === 'trimp' ? data.trimpChart.weeks.length : data.acwrChart.weeklyLoad.weeks.length;
    if (!hasData) return;
    const rows = loadRows(data);
    const barColors = () => {
      const on = renderWeekDetail(rows);
      return rows.map((r) => (r === on ? LOAD_COLOR : hexToRgba(LOAD_COLOR, 0.72)));
    };
    const planned = rows.map((r) => ({ x: r.week, y: r.rest > 0 ? r.real + r.rest : null }));
    const datasets = realAndPlanned(rows.map((r) => ({ x: r.week, y: r.real || null })), planned, LOAD_COLOR, 'Charge');
    datasets[0].backgroundColor = barColors();
    if (!planned.some((p) => p.y != null)) datasets.pop();
    const hasBand = loadMode === 'foster' && rows.some((r) => r.chronic > 0);
    if (hasBand) {
      const edge = (factor) => rows.map((r) => ({ x: r.week, y: r.chronic > 0 ? r.chronic * factor : null }));
      const line = { type: 'line', borderWidth: 0, pointRadius: 0, pointHitRadius: 0, tension: 0.3, order: 5 };
      datasets.push({ ...line, label: '', data: edge(1.0) });
      datasets.push({ ...line, label: '', data: edge(1.3), backgroundColor: 'rgba(31,224,116,0.2)', fill: '-1' });
    }
    document.getElementById('load-key').innerHTML = `
      <span><i style="background:${LOAD_COLOR}"></i>Réalisé</span>
      ${datasets.some((d) => d.isPlanned) ? `<span><i class="outline" style="--c:${LOAD_COLOR}"></i>Planifié</span>` : ''}
      ${hasBand ? '<span><i style="background:rgba(31,224,116,0.35)"></i>Zone ACWR 1,0 à 1,3</span>' : ''}`;
    const chart = new Chart(document.getElementById('chart-load').getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'x', intersect: false },
        onClick: (e) => {
          const hit = chart.getElementsAtEventForMode(e, 'nearest', { axis: 'x', intersect: false }, true).find((h) => h.datasetIndex === 0 || chart.data.datasets[h.datasetIndex].isPlanned);
          if (!hit) return;
          selectedWeek = rows[hit.index].week;
          chart.data.datasets[0].backgroundColor = barColors();
          chart.update('none');
        },
        plugins: {
          tooltip: {
            enabled: window.matchMedia('(hover: hover)').matches, // au doigt, le détail est sous le graphique
            filter: (ctx) => ctx.dataset.type === 'bar' && ctx.raw.y != null,
            callbacks: {
              title: (items) => (items.length ? weekTitle(items[0].raw.x) : ''),
              label: (ctx) => (ctx.dataset.isPlanned ? `Réalisé + prévu : ${fmtInt(ctx.raw.y)}` : `Réalisé : ${fmtInt(ctx.raw.y)}`),
              footer: (items) => {
                const r = items.length && rows[items[0].dataIndex];
                return r && AcwrGauge.has(r.acwr) ? `ACWR ${AcwrGauge.fmt(r.acwr)}${r.race ? ` · 🏁 ${r.race}` : ''}` : '';
              },
            },
          },
        },
        scales: weekScales(data),
      },
    });
    charts.load = chart;
  }

  // ------------------------------------------------------------
  // Graphique — Temps hebdomadaire dans les zones FC (barres empilées, filtrable par sport)
  // ------------------------------------------------------------
  function zoneLabelsFor(zoneIds, bounds, unit) {
    if (!Array.isArray(bounds) || bounds.length !== zoneIds.length) return zoneIds;
    return zoneIds.map((id, i) => {
      const lo = i === 0 ? 0 : bounds[i - 1];
      const hi = bounds[i];
      return i === zoneIds.length - 1 ? `${id} (${lo}+ ${unit})` : `${id} (${lo}-${hi} ${unit})`;
    });
  }

  function renderHrZoneChart(data) {
    const c = data.hrZoneChart;
    const planned = c.planned;
    const sports = [...new Set([...c.sports, ...(planned ? planned.sports : [])])].sort();
    const filtersEl = document.getElementById('hrzone-filters');
    if (!sports.length) {
      destroyChart('hrZone');
      setVisible('hrzone-wrap', false);
      filtersEl.style.display = 'none';
      setVisible('hrzone-empty', true);
      return;
    }
    setVisible('hrzone-wrap', true);
    filtersEl.style.display = 'flex';
    setVisible('hrzone-empty', false);
    const cap = document.getElementById('hrzone-caption');
    if (cap) cap.textContent = plannedCaption(planned);
    const draw = () =>
      drawStackedZoneChart('hrZone', 'chart-hrzone', c.weeks, c.zoneIds, zoneLabelsFor(c.zoneIds, c.zoneBounds, 'bpm'), HR_ZONE_COLORS, c.rows, hrZoneSelection, null, null, planned, { xRange: xLimits(data, true) });
    if (!hrZoneSelection) {
      // Par défaut : vélo et CAP/trail uniquement (les autres sports restent cochables).
      const defaults = sports.filter((s) => HR_DEFAULT_SPORTS.includes(s));
      if (defaults.length) hrZoneSelection = new Set(defaults);
    }
    hrZoneSelection = renderSportFilters(filtersEl, sports, hrZoneSelection, (sel) => {
      hrZoneSelection = sel;
      draw();
    });
    draw();
  }

  // ------------------------------------------------------------
  // Barres empilées génériques "temps hebdo par zone" (puissance / allure), filtrables par sport
  // ------------------------------------------------------------
  // Repères verticaux pointillés aux dates de changement de la valeur de référence (FTP, seuil…).
  const refChangePlugin = {
    id: 'refChanges',
    afterDatasetsDraw(chart) {
      const cfg = chart.options.plugins.refChanges;
      if (!cfg || !cfg.changes || !cfg.changes.length) return;
      const { ctx, chartArea, scales } = chart;
      ctx.save();
      ctx.font = '600 10px Inter, sans-serif';
      ctx.textBaseline = 'top';
      const pick = (dark, light) => (window.ChartTheme ? window.ChartTheme.pick(dark, light) : dark);
      cfg.changes.forEach((c) => {
        const x = scales.x.getPixelForValue(new Date(c.date).getTime());
        if (!(x >= chartArea.left && x <= chartArea.right)) return;
        ctx.strokeStyle = pick('rgba(250,250,250,0.55)', 'rgba(24,24,27,0.45)');
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, chartArea.top);
        ctx.lineTo(x, chartArea.bottom);
        ctx.stroke();
        ctx.setLineDash([]);
        const label = c.label;
        const w = ctx.measureText(label).width + 10;
        const lx = Math.min(Math.max(x - w / 2, chartArea.left), chartArea.right - w);
        ctx.fillStyle = pick('rgba(24,24,27,0.92)', 'rgba(255,255,255,0.95)');
        ctx.strokeStyle = pick('rgba(255,255,255,0.18)', 'rgba(0,0,0,0.15)');
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(lx, chartArea.top + 2, w, 16, 4); else ctx.rect(lx, chartArea.top + 2, w, 16);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = pick('#fafafa', '#18181b');
        ctx.fillText(label, lx + 5, chartArea.top + 5);
      });
      ctx.restore();
    },
  };

  /**
   * `refs` (facultatif) : { byWeek: {semaine: [valeurs]}, changes: [{date, from, to}] } et `formatRef`
   * (valeur -> texte) : la référence utilisée chaque semaine s'affiche dans l'infobulle et chaque
   * changement est matérialisé par un repère vertical.
   */
  function hexToRgba(hex, alpha) {
    const h = String(hex).replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  const PLANNED_SUFFIX = ' (prévu)';


  /**
   * `planned` (facultatif) : { rows, weeks } — projection des séances planifiées, empilée en barres
   * claires au-dessus du réalisé (la semaine en cours cumule donc réalisé + reste à faire).
   */
  function drawStackedZoneChart(chartKey, canvasId, weeks, zoneIds, zoneLabels, colors, rows, selected, refs, formatRef, planned, opts) {
    const { extraFooter, afterLabel, compact, xRange } = typeof opts === 'function' ? { extraFooter: opts } : opts || {};
    destroyChart(chartKey);
    const el = document.getElementById(canvasId);
    if (!el) return;
    let plannedRows = planned && Array.isArray(planned.rows) ? planned.rows : [];
    // Séances au RPE : la part à RPE 1 sort de l'EF, en vert (seulement s'il y en a).
    const veryEasyIndex = compact && plannedRows.some((r) => selected.has(r.sport) && r.veryEasy > 0) ? zoneIds.length : -1;
    if (veryEasyIndex > 0) {
      zoneIds = [...zoneIds, 'Très facile'];
      zoneLabels = [...zoneLabels, 'Très facile (RPE 1)'];
      colors = [...colors.slice(0, veryEasyIndex), VERY_EASY_COLOR];
      plannedRows = plannedRows.map((r) => ({ ...r, minutes: [r.minutes[0] - (r.veryEasy || 0), ...r.minutes.slice(1), r.veryEasy || 0] }));
    }
    const rank = (i) => (i === veryEasyIndex ? -1 : i); // de la plus facile à la plus dure
    const byRank = zoneIds.map((_, i) => i).sort((a, b) => rank(a) - rank(b));
    const allWeeks = [...new Set([...weeks, ...plannedRows.map((r) => r.week)])].sort();
    const sumByWeek = (list) => {
      const map = new Map(allWeeks.map((w) => [w, zoneIds.map(() => 0)]));
      for (const r of list) {
        if (!selected.has(r.sport)) continue;
        const arr = map.get(r.week);
        if (!arr) continue;
        r.minutes.forEach((m, i) => { arr[i] += m; });
      }
      return map;
    };
    const realByWeek = sumByWeek(rows);
    const plannedByWeek = sumByWeek(plannedRows);
    const weekTotals = new Map(
      allWeeks.map((w) => [w, realByWeek.get(w).reduce((s, v) => s + v, 0) + plannedByWeek.get(w).reduce((s, v) => s + v, 0)])
    );
    const point = (map, w, i) => {
      const minutes = map.get(w)[i];
      const total = weekTotals.get(w);
      return { x: w, y: Math.round((minutes / 60) * 10) / 10, minutes, pct: total > 0 ? Math.round((minutes / total) * 100) : 0 };
    };
    const datasets = byRank.map((i) => ({
      type: 'bar',
      label: zoneLabels[i],
      data: allWeeks.map((w) => point(realByWeek, w, i)),
      zoneIndex: i,
      isPlanned: false,
      backgroundColor: colors[i % colors.length],
      borderRadius: 3,
      stack: 'zones',
    }));
    const hasPlanned = plannedRows.some((r) => selected.has(r.sport));
    if (hasPlanned) {
      byRank.forEach((i) => {
        datasets.push({
          type: 'bar',
          label: zoneLabels[i] + PLANNED_SUFFIX,
          data: allWeeks.map((w) => point(plannedByWeek, w, i)),
          zoneIndex: i,
          isPlanned: true,
          backgroundColor: hexToRgba(colors[i % colors.length], 0.28),
          borderColor: hexToRgba(colors[i % colors.length], 0.85),
          borderWidth: { top: 1, left: 1, right: 1, bottom: 0 },
          borderRadius: 3,
          stack: 'zones',
        });
      });
    }
    const plannedWeekSet = new Set(plannedRows.filter((r) => selected.has(r.sport)).map((r) => r.week));
    const refFooter = (items) => {
      if (!items.length) return '';
      const week = items[0].raw.x;
      const lines = [];
      if (refs && formatRef) {
        const list = refs.byWeek[week];
        if (list && list.length) lines.push(`Réf. : ${list.map(formatRef).join(' → ')}`);
        if (plannedWeekSet.has(week) && refs.current != null) lines.push(`Projection : réf. actuelle (${formatRef(refs.current)})`);
      }
      if (extraFooter) lines.push(...extraFooter(week, realByWeek, plannedByWeek));
      return lines;
    };
    // Infobulle compacte (Travail par zone) : une ligne par zone, réalisé + prévu cumulés, puis le total.
    const zoneMinutes = (w, i) => realByWeek.get(w)[i] + plannedByWeek.get(w)[i];
    const compactTooltip = {
      // Une seule ligne par zone : la barre réalisée si elle existe, sinon la barre prévue.
      filter: (ctx) => {
        const w = ctx.raw && ctx.raw.x;
        if (!w || !(zoneMinutes(w, ctx.dataset.zoneIndex) > 0)) return false;
        const hasReal = realByWeek.get(w)[ctx.dataset.zoneIndex] > 0;
        return ctx.dataset.isPlanned ? !hasReal : hasReal;
      },
      itemSort: (a, b) => rank(b.dataset.zoneIndex) - rank(a.dataset.zoneIndex), // VO2 en haut, comme la pile
      callbacks: {
        title: (items) => (items.length ? `Semaine du ${items[0].raw.x.slice(8, 10)}/${items[0].raw.x.slice(5, 7)}` : ''),
        label: (ctx) => `${zoneIds[ctx.dataset.zoneIndex]} : ${fmtHours(zoneMinutes(ctx.raw.x, ctx.dataset.zoneIndex) / 60)}`,
        footer: (items) => {
          if (!items.length) return [];
          const w = items[0].raw.x;
          return [`Total : ${fmtHours(weekTotals.get(w) / 60)}`];
        },
      },
    };
    charts[chartKey] = new Chart(el.getContext('2d'), {
      data: { datasets },
      plugins: refs && formatRef ? [refChangePlugin] : [], // pastilles de cohérence : seulement dans l'infobulle
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            labels: {
              color: '#d4d4d8',
              filter: (item) => !String(item.text).endsWith(PLANNED_SUFFIX), // une seule entrée par zone
            },
            // Masquer une zone masque aussi sa projection.
            onClick: (e, item, legend) => {
              const chart = legend.chart;
              const base = item.text;
              chart.data.datasets.forEach((ds, idx) => {
                if (ds.label === base || ds.label === base + PLANNED_SUFFIX) {
                  chart.setDatasetVisibility(idx, !chart.isDatasetVisible(idx));
                }
              });
              chart.update();
            },
          },
          tooltip: compact ? compactTooltip : {
            filter: (ctx) => ctx.raw && (ctx.raw.minutes != null ? ctx.raw.minutes > 0 : ctx.raw.y > 0),
            callbacks: {
              label: (ctx) => `${ctx.dataset.label} : ${fmtHours((ctx.raw.minutes != null ? ctx.raw.minutes : ctx.raw.y * 60) / 60)} (${ctx.raw.pct}%)`,
              afterLabel: (ctx) => (afterLabel ? afterLabel(ctx) : []),
              footer: refFooter,
            },
          },
          // Étiquettes précalculées : Chart.js appellerait lui-même une fonction placée dans ses options.
          refChanges: refs && formatRef ? { changes: refs.changes.map((c) => ({ date: c.date, label: `${formatRef(c.from)} → ${formatRef(c.to)}` })) } : null,
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', isoWeekday: 1, tooltipFormat: 'dd/MM/yyyy' }, offset: false, ...(xRange || {}) }),
          y: { stacked: true, title: { display: true, text: 'Heures / semaine', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
        },
      },
    });
  }

  /** Seule explication gardée sous les graphiques de zones (masquée sur téléphone). */
  function plannedCaption(planned) {
    return planned && planned.workouts ? 'Barres claires : séances planifiées.' : '';
  }

  /** Libellés "Zone (bornes %)" ; `upperInclusive` : bornes hautes incluses (≤). */
  function pctZoneLabels(zoneIds, pct, unit, upperInclusive) {
    const u = unit ? ` ${unit}` : '';
    return zoneIds.map((id, i) => {
      if (i === 0) return `${id} (${upperInclusive ? '≤' : '<'} ${pct[0]}%${u})`;
      if (i === zoneIds.length - 1) return `${id} (> ${pct[pct.length - 1]}%${u})`;
      return `${id} (${pct[i - 1]}-${pct[i]}%${u})`;
    });
  }

  /** Cases à cocher par sport ; renvoie la sélection (Set) conservée entre deux rendus. */
  function renderSportFilters(filtersEl, sports, previous, onChange) {
    let selection = previous ? new Set([...previous].filter((s) => sports.includes(s))) : null;
    if (!selection || !selection.size) selection = new Set(sports);
    filtersEl.innerHTML = sports
      .map((s) => `<label class="chip-check"><input type="checkbox" value="${escapeHtml(s)}" ${selection.has(s) ? 'checked' : ''}/><span>${escapeHtml(s)}</span></label>`)
      .join('');
    filtersEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const checked = [...filtersEl.querySelectorAll('input:checked')].map((x) => x.value);
        onChange(new Set(checked.length ? checked : sports));
      });
    });
    return selection;
  }

  function setVisible(id, visible, display) {
    const node = document.getElementById(id);
    if (node) node.style.display = visible ? display || 'block' : 'none';
  }

  // ------------------------------------------------------------
  // Graphique — Travail par zone : CAP (zones d'allure) + Vélo (zones de puissance)
  // Un seul sport coché -> comportement identique aux anciens graphiques dédiés (allure CAP avec
  // Route/Trail et repères d'allure seuil ; puissance vélo avec repères de FTP).
  // Deux sports cochés -> cumul ; infobulle en % global + détail par sport sur sub-seuil et VO2.
  // ------------------------------------------------------------
  function fmtSecPerKm(s) {
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return r === 60 ? `${m + 1}:00` : `${m}:${String(r).padStart(2, '0')}`;
  }

  function paceZoneLabels(c) {
    return pctZoneLabels(c.zoneIds, c.pctBounds || [75, 90, 101], '', true); // seuil jusqu'à 101 % inclus
  }

  const COMBINED_ZONE_IDS = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
  const DETAIL_ZONE_INDEXES = new Set([2, 3]); // jaune (sub-seuil) et rouge (VO2)
  let combinedSports = null; // Set de 'CAP' / 'Vélo'
  try {
    const saved = JSON.parse(localStorage.getItem('dash.combinedSports') || 'null');
    if (Array.isArray(saved) && saved.length) combinedSports = new Set(saved);
  } catch (e) { /* ignore */ }
  let runSubSelection = null; // Set de 'Route' / 'Trail'
  let bikeSubSelection = null;

  /** Sorties CAP pas encore lues tour par tour (le serveur en lit un nombre limité par ouverture). */
  function pendingRunsText(n) {
    if (!(n > 0)) return '';
    return n === 1 ? '1 sortie CAP encore estimée, calculée à la prochaine ouverture.' : `${n} sorties CAP encore estimées, calculées aux prochaines ouvertures.`;
  }

  function renderCombinedZoneChart(data) {
    const pace = data.paceZoneChart;
    const bike = data.powerZoneChart && data.powerZoneChart.bike;
    const filtersEl = document.getElementById('combined-filters');
    const subFiltersEl = document.getElementById('combined-subfilters');
    const emptyEl = document.getElementById('combined-empty');
    const caption = document.getElementById('combined-caption');
    if (!filtersEl) return;

    // Zones d'allure CAP encore en calcul (requête à part, la plus lente) : carte en attente.
    if (data.paceZonePending) {
      destroyChart('combinedZone');
      setVisible('combined-wrap', false);
      filtersEl.style.display = 'none';
      subFiltersEl.style.display = 'none';
      emptyEl.style.display = 'none';
      caption.innerHTML = '<span class="zone-pending"><span class="load-spinner"></span>Calcul des zones d\'allure (lecture de chaque sortie CAP)…</span>';
      return;
    }
    caption.textContent = ''; // complété plus bas (sinon le texte s'ajouterait à chaque nouveau rendu)

    const paceSrc = pace ? pace.pace : null;
    const runSports = [...new Set([...((paceSrc && paceSrc.sports) || []), ...((pace && pace.planned && pace.planned.sports) || [])])].sort();
    const bikeSports = [...new Set([...((bike && bike.sports) || []), ...((bike && bike.planned && bike.planned.sports) || [])])].sort();
    const available = [runSports.length ? 'CAP' : null, bikeSports.length ? 'Vélo' : null].filter(Boolean);

    if (!available.length) {
      destroyChart('combinedZone');
      setVisible('combined-wrap', false);
      filtersEl.style.display = 'none';
      subFiltersEl.style.display = 'none';
      emptyEl.textContent = data.paceZoneFailed
        ? "Les zones d'allure n'ont pas pu être chargées. Recharge la page dans un moment."
        : "Aucune donnée d'allure CAP ni de puissance vélo sur la période sélectionnée.";
      emptyEl.style.display = 'block';
      caption.textContent = '';
      return;
    }
    setVisible('combined-wrap', true);
    emptyEl.style.display = 'none';
    filtersEl.style.display = available.length > 1 ? 'flex' : 'none';

    combinedSports = renderSportFilters(filtersEl, available, combinedSports, (sel) => {
      combinedSports = sel;
      localStorage.setItem('dash.combinedSports', JSON.stringify([...sel]));
      renderCombinedZoneChart(data);
    });
    const withRun = combinedSports.has('CAP');
    const withBike = combinedSports.has('Vélo');

    // Sous-filtres : Route / Trail (CAP) et variantes vélo s'il y en a plusieurs.
    const subGroups = [];
    if (withRun && runSports.length > 1) subGroups.push({ kind: 'run', sports: runSports });
    if (withBike && bikeSports.length > 1) subGroups.push({ kind: 'bike', sports: bikeSports });
    subFiltersEl.innerHTML = subGroups.map((g) => `<div class="checkbox-group" data-kind="${g.kind}"></div>`).join('');
    subFiltersEl.style.display = subGroups.length ? 'flex' : 'none';
    runSubSelection = runSubSelection ? new Set([...runSubSelection].filter((s) => runSports.includes(s))) : null;
    if (!runSubSelection || !runSubSelection.size) runSubSelection = new Set(runSports);
    bikeSubSelection = bikeSubSelection ? new Set([...bikeSubSelection].filter((s) => bikeSports.includes(s))) : null;
    if (!bikeSubSelection || !bikeSubSelection.size) bikeSubSelection = new Set(bikeSports);
    let draw = () => {};
    subGroups.forEach((g) => {
      const elG = subFiltersEl.querySelector(`[data-kind="${g.kind}"]`);
      const prev = g.kind === 'run' ? runSubSelection : bikeSubSelection;
      const sel = renderSportFilters(elG, g.sports, prev, (next) => {
        if (g.kind === 'run') runSubSelection = next; else bikeSubSelection = next;
        draw();
      });
      if (g.kind === 'run') runSubSelection = sel; else bikeSubSelection = sel;
    });


    if (withRun && !withBike) {
      // --- CAP seule : ancien graphique "zones d'allure"
      draw = () =>
        drawStackedZoneChart('combinedZone', 'chart-combined', pace.weeks, pace.zoneIds, paceZoneLabels(pace), PACE_ZONE_COLORS,
          paceSrc.rows, runSubSelection, paceSrc.refs, (sec) => `seuil ${fmtSecPerKm(sec)}/km`, pace.planned, { compact: true, xRange: xLimits(data, true) });
    } else if (withBike && !withRun) {
      // --- Vélo seul : ancien graphique "zones de puissance — Vélo"
      draw = () =>
        drawStackedZoneChart('combinedZone', 'chart-combined', bike.weeks, bike.zoneIds, pctZoneLabels(bike.zoneIds, bike.pctBounds || [75, 90, 100], 'FTP'), PACE_ZONE_COLORS,
          bike.rows, bikeSubSelection, bike.refs, (w) => `FTP ${w} W`, bike.planned, { compact: true, xRange: xLimits(data, true) });
    } else {
      // --- CAP + Vélo cumulés
      const tag = (list, sport, sub) => (list || []).filter((r) => sub.has(r.sport)).map((r) => ({ ...r, sport }));
      const rows = [...tag(paceSrc && paceSrc.rows, 'CAP', runSubSelection), ...tag(bike && bike.rows, 'Vélo', bikeSubSelection)];
      const plannedRows = [
        ...tag(pace && pace.planned && pace.planned.rows, 'CAP', runSubSelection),
        ...tag(bike && bike.planned && bike.planned.rows, 'Vélo', bikeSubSelection),
      ];
      const weeks = [...new Set([...((pace && pace.weeks) || []), ...((bike && bike.weeks) || [])])].sort();
      // Détail CAP / Vélo pour les zones jaune et rouge uniquement.
      const afterLabel = (ctx) => {
        const ds = ctx.dataset;
        if (!DETAIL_ZONE_INDEXES.has(ds.zoneIndex) || !(ctx.raw && ctx.raw.minutes > 0)) return [];
        const list = ds.isPlanned ? plannedRows : rows;
        return ['CAP', 'Vélo']
          .map((sp) => {
            const min = list.filter((r) => r.week === ctx.raw.x && r.sport === sp).reduce((t, r) => t + (r.minutes[ds.zoneIndex] || 0), 0);
            return min > 0 ? `    ${sp} : ${fmtHours(min / 60)}` : null;
          })
          .filter(Boolean);
      };
      draw = () =>
        drawStackedZoneChart('combinedZone', 'chart-combined', weeks, COMBINED_ZONE_IDS, COMBINED_ZONE_IDS, PACE_ZONE_COLORS,
          rows, new Set(['CAP', 'Vélo']), null, null, { rows: plannedRows }, { afterLabel, compact: true, xRange: xLimits(data, true) });
    }
    caption.textContent = [data.meta.pastEnd ? '' : 'Barres claires : séances planifiées.', withRun && pace ? pendingRunsText(pace.pendingCount) : ''].filter(Boolean).join(' ');
    draw();
  }

  // ------------------------------------------------------------
  // Graphiques — Efficiency Factor hebdomadaire (Vélo : puissance/FC, CAP : GAP/FC)
  // ------------------------------------------------------------
  /** Une unité à la fois : m/s par bpm en course à pied, W par bpm à vélo. */
  const EF = {
    run: { label: 'Course à pied', color: '#ff8a3d', digits: 4, unit: 'm/s/bpm' },
    bike: { label: 'Vélo', color: '#7c6cff', digits: 2, unit: 'W/bpm' },
  };
  let efSport = localStorage.getItem('dash.efSport') === 'bike' ? 'bike' : 'run';

  function renderEfficiencyChart(data) {
    destroyChart('ef');
    const c = data.efficiencyChart;
    const el = document.getElementById('chart-ef');
    if (!el) return;
    const available = Object.keys(EF).filter((k) => c[k].some((v) => v != null));
    const sport = available.includes(efSport) ? efSport : available[0];
    setVisible('ef-wrap', Boolean(sport));
    setVisible('ef-empty', !sport);
    const seg = document.getElementById('ef-sport');
    seg.style.display = available.length > 1 ? '' : 'none';
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.key === sport));
    if (!sport) return;
    const { label, color, digits, unit } = EF[sport];
    const fmt = (v) => Number(v).toFixed(digits).replace('.', ',');
    charts.ef = new Chart(el.getContext('2d'), {
      type: 'line',
      data: { datasets: [{ label, data: c.weeks.map((w, i) => ({ x: w, y: c[sport][i] })), borderColor: color, backgroundColor: color, borderWidth: 2.5, pointRadius: 3, spanGaps: true }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { tooltip: { callbacks: { title: (items) => (items.length ? weekTitle(items[0].raw.x) : ''), label: (ctx) => (ctx.raw.y == null ? null : `${label} : ${fmt(ctx.raw.y)} ${unit}`) } } },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', isoWeekday: 1, tooltipFormat: 'dd/MM/yyyy' }, ...xLimits(data, true) }),
          y: { ticks: { color: '#8b8d98', maxTicksLimit: 5, callback: fmt }, grid: { color: gridColor }, border: { display: false } },
        },
      },
    });
  }

  // ------------------------------------------------------------
  // Graphiques — VFC et FC de repos quotidiennes : un graphique chacun, avec la norme sur 60 jours
  // ------------------------------------------------------------
  const WELLNESS = {
    hrv: { canvas: 'chart-hrv', field: 'hrv', roll: 'hrvRoll7', label: 'VFC', unit: 'ms', color: '#7c6cff' },
    rhr: { canvas: 'chart-rhr', field: 'rhr', roll: 'rhrRoll7', label: 'FC repos', unit: 'bpm', color: '#ff3b5c' },
  };

  function wellnessTrendPill(trend) {
    if (!trend) return '';
    const cls = { hrvDown: 'pill-orange', rhrUp: 'pill-orange', both: 'pill-red', returning: 'pill-green', normal: 'pill-green' }[trend.status] || 'pill-orange';
    return `<span class="pill ${cls}">${escapeHtml(trend.message)}</span>`;
  }

  function wellnessCard(key, title) {
    return `
      <div class="card" id="${key}-card">
        <div class="card-top"><h3 class="card-title">${title}</h3><span class="caption" id="${key}-norm"></span></div>
        <div class="big-stat" id="${key}-stat"></div>
        <div class="chart-wrap chart-short"><canvas id="${WELLNESS[key].canvas}"></canvas></div>
        <div class="chart-key"><span><i class="dot" style="background:${WELLNESS[key].color}"></i>Jour</span><span><i class="line" style="background:${WELLNESS[key].color}"></i>Moyenne 7 j</span><span><i style="background:rgba(127,140,150,0.35)"></i>Norme 60 j</span></div>
      </div>`;
  }

  function renderWellnessChart(data, key) {
    destroyChart(key);
    const c = data.wellnessChart;
    const { canvas, field, roll, label, unit, color } = WELLNESS[key];
    const has = c.dates.length > 0 && c[field].some((v) => v != null);
    setVisible(`${key}-card`, has);
    if (!has) return;
    const latest = data.todayKpis && data.todayKpis.wellness && data.todayKpis.wellness[key];
    const base = latest && latest.baseline;
    if (latest) {
      document.getElementById(`${key}-stat`).innerHTML = `${Math.round(latest.value)} <small>${unit}${latest.zone ? ` · ${latest.zone.label.toLowerCase()}` : ''} · moyenne 7 j ${Math.round(latest.avg7)}</small>`;
    }
    if (base) document.getElementById(`${key}-norm`).textContent = `norme ${Math.round(base.mean - base.sd)} à ${Math.round(base.mean + base.sd)}`;
    const datasets = [
      { type: 'line', label, data: c.dates.map((d, i) => ({ x: d, y: c[field][i] })), backgroundColor: hexToRgba(color, 0.5), borderColor: hexToRgba(color, 0.5), pointRadius: 2, showLine: false, order: 2 },
      { type: 'line', label: `${label} (moy. 7 j)`, data: c.dates.map((d, i) => ({ x: d, y: c[roll][i] })), borderColor: color, borderWidth: 2.5, pointRadius: 0, spanGaps: true, order: 1 },
    ];
    if (base) {
      const ends = [c.dates[0], c.dates[c.dates.length - 1]];
      const edge = { type: 'line', label: '', borderWidth: 0, pointRadius: 0, pointHitRadius: 0, order: 5 };
      datasets.push({ ...edge, data: ends.map((x) => ({ x, y: base.mean - base.sd })) });
      datasets.push({ ...edge, data: ends.map((x) => ({ x, y: base.mean + base.sd })), backgroundColor: 'rgba(127,140,150,0.18)', fill: '-1' });
    }
    charts[key] = new Chart(document.getElementById(canvas).getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'x', intersect: false },
        plugins: {
          tooltip: {
            filter: (ctx) => ctx.dataset.label !== '' && ctx.raw.y != null,
            callbacks: { label: (ctx) => `${ctx.dataset.label} : ${Math.round(ctx.raw.y)} ${unit}` },
          },
        },
        scales: {
          x: baseTimeScale({ grid: { display: false }, ...xLimits(data, false) }),
          y: { ticks: { color: '#8b8d98', maxTicksLimit: 5 }, grid: { color: gridColor }, border: { display: false } },
        },
      },
    });
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ------------------------------------------------------------
  // Comparateur de périodes : les N dernières semaines face aux N précédentes, ou des dates libres
  // (2 à CMP_MAX_PERIODS). En barres, camemberts ou courbes. Volumes (km, D+, kJ, temps) : par sport.
  // Zones (FC, travail) : par palier. Évolution : chaque période par rapport à la précédente.
  // ------------------------------------------------------------
  const CMP_STORAGE_KEY = 'dash.compare';
  const CMP_MAX_PERIODS = 8;
  const CMP_PRESETS = [['4', '4 sem.'], ['8', '8 sem.'], ['12', '12 sem.'], ['dates', 'Dates…']];
  const CMP_MODES = [['bars', 'Barres'], ['pie', 'Camemberts'], ['line', 'Courbes']];
  const CMP_METRICS = [
    { key: 'hours', label: 'Temps', kind: 'sport', fmt: (v) => fmtHours(v) },
    { key: 'km', label: 'Distance', kind: 'sport', fmt: (v) => `${v.toFixed(v >= 100 ? 0 : 1).replace('.', ',')} km` },
    { key: 'dplus', label: 'D+', kind: 'sport', fmt: (v) => `${fmtInt(v)} m` },
    { key: 'kj', label: 'kJ', kind: 'sport', fmt: (v) => `${fmtInt(v)} kJ` },
    { key: 'hrZones', label: 'Temps en zone FC', short: 'FC', kind: 'zone', fmt: (v) => fmtHours(v / 60) },
    { key: 'workZones', label: 'Temps en zone de travail', short: '', kind: 'zone', fmt: (v) => fmtHours(v / 60) },
  ];
  const CMP_DEFAULT_METRICS = ['km', 'dplus', 'hours', 'hrZones'];
  const SPORT_COLORS = { 'Run / Trail': '#FF6B35', Ride: '#4A90D9' };
  const SPORT_NAMES = { 'Run / Trail': 'Course', Ride: 'Vélo', WeightTraining: 'Muscu', Swim: 'Natation', Walk: 'Marche', Hike: 'Rando', Workout: 'Autre séance', Elliptical: 'Elliptique', Rowing: 'Aviron', NordicSki: 'Ski de fond', BackcountrySki: 'Ski de rando', AlpineSki: 'Ski alpin', RockClimbing: 'Escalade', Soccer: 'Football' };
  /** Nom affiché d'un sport ; type Intervals.icu inconnu : mots séparés (« TableTennis » -> « Table Tennis »). */
  const sportName = (sp) => SPORT_NAMES[sp] || String(sp).replace(/([a-z])([A-Z])/g, '$1 $2');
  const EXTRA_SPORT_COLORS = ['#35c46f', '#a78bfa', '#eab308', '#ec4899', '#14b8a6', '#94a3b8', '#f97316', '#0ea5e9'];
  const PERIOD_COLORS = ['#7f8c96', '#ff8a3d', '#1fc46a', '#a78bfa', '#e0b020', '#ec4899', '#14b8a6'];
  const LAST_PERIOD_COLOR = '#19b3ff';

  let cmpData = null; // dernière réponse de /api/dashboard/compare
  let cmpSeq = 0;

  function isoDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function addDays(iso, days) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + days);
    return isoDate(dt);
  }
  function daysBetween(a, b) {
    const [y1, m1, d1] = a.split('-').map(Number);
    const [y2, m2, d2] = b.split('-').map(Number);
    return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
  }

  /** Les `n` semaines précédentes puis les `n` dernières, jusqu'à aujourd'hui compris. */
  function presetPeriods(n) {
    const today = isoDate(new Date());
    const len = Number(n) * 7;
    return [{ start: addDays(today, 1 - 2 * len), end: addDays(today, -len) }, { start: addDays(today, 1 - len), end: today }];
  }

  const cmpState = (() => {
    const def = { preset: '4', periods: presetPeriods(4), metrics: CMP_DEFAULT_METRICS, sport: null, mode: 'bars' };
    try {
      const saved = JSON.parse(localStorage.getItem(CMP_STORAGE_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        const out = { ...def, metrics: Array.isArray(saved.metrics) && saved.metrics.length ? saved.metrics : def.metrics };
        // Réglages d'avant les raccourcis (sans `preset`) : dates figées, remplacées par le raccourci par défaut.
        if (!CMP_PRESETS.some(([k]) => k === saved.preset)) return out;
        out.preset = saved.preset;
        out.sport = saved.sport || null;
        if (CMP_MODES.some(([k]) => k === saved.mode)) out.mode = saved.mode;
        if (out.preset !== 'dates') out.periods = presetPeriods(out.preset);
        else if (Array.isArray(saved.periods) && saved.periods.length >= 2) {
          out.periods = saved.periods.slice(0, CMP_MAX_PERIODS).map((p) => ({ start: p.start || '', end: p.end || '' }));
        }
        return out;
      }
    } catch (e) { /* ignore */ }
    return def;
  })();

  function saveCmpState() {
    const { preset, periods, metrics, sport, mode } = cmpState;
    localStorage.setItem(CMP_STORAGE_KEY, JSON.stringify({ preset, periods, metrics, sport, mode }));
  }

  // La période la plus récente garde toujours la même couleur.
  const periodColor = (i, n = cmpState.periods.length) => (i === n - 1 ? LAST_PERIOD_COLOR : PERIOD_COLORS[i % PERIOD_COLORS.length]);
  const periodTag = (i) => `<span class="cmp-tag" style="--tag-color:${periodColor(i)}">P${i + 1}</span>`;
  function periodText(p) {
    const f = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
    return p.start && p.end ? `${f(p.start)} au ${f(p.end)}` : 'dates à compléter';
  }

  function renderCompareCard() {
    return `
      <div class="cmp" id="compare-card">
        ${segmented('cmp-preset', 'Périodes comparées', CMP_PRESETS, cmpState.preset)}
        <div class="card cmp-list" id="cmp-list"></div>
        <div class="card" id="cmp-dates">
          <div class="cmp-periods" id="cmp-periods"></div>
          <div class="cmp-actions">
            <button type="button" class="btn-ghost" id="cmpAddBtn">+ Ajouter une période</button>
            <button type="button" id="cmpRunBtn">Comparer</button>
            <span class="caption" id="cmp-hint" style="display:none;">Dates modifiées : appuie sur « Comparer ».</span>
          </div>
        </div>
        <div id="cmp-sports"></div>
        <div id="cmp-results"></div>
        <details class="cmp-options">
          <summary>Données et affichage</summary>
          <div class="checkbox-group" id="cmp-metrics"></div>
          ${segmented('cmp-mode', 'Affichage', CMP_MODES, cmpState.mode)}
        </details>
      </div>`;
  }

  /** Relit les dates saisies dans l'état (avant ajout / suppression / calcul). */
  function readPeriodInputs() {
    if (cmpState.preset !== 'dates') return;
    cmpState.periods = cmpState.periods.map((p, i) => {
      const s = document.getElementById(`cmpStart${i}`);
      const e = document.getElementById(`cmpEnd${i}`);
      return { start: s ? s.value : p.start, end: e ? e.value : p.end };
    });
  }

  function renderPeriodInputs() {
    const el = document.getElementById('cmp-periods');
    if (!el) return;
    const custom = cmpState.preset === 'dates';
    setVisible('cmp-dates', custom);
    setVisible('cmp-list', !custom);
    const n = cmpState.preset;
    document.getElementById('cmp-list').innerHTML = custom ? '' : [1, 0].map((i) => `
      <div class="line-row"><i class="line-mark" style="background:${periodColor(i)}"></i>
        <div class="line-main"><strong>${periodText(cmpState.periods[i])}</strong><span>${i ? `${n} dernières semaines` : `${n} semaines d'avant`}</span></div></div>`).join('');
    const canRemove = cmpState.periods.length > 2;
    el.innerHTML = cmpState.periods
      .map(
        (p, i) => `
        <div class="cmp-period">
          ${periodTag(i)}
          <div class="field"><label for="cmpStart${i}">Début</label><input type="date" id="cmpStart${i}" value="${escapeHtml(p.start)}" /></div>
          <div class="field"><label for="cmpEnd${i}">Fin</label><input type="date" id="cmpEnd${i}" value="${escapeHtml(p.end)}" /></div>
          ${canRemove ? `<button type="button" class="btn-ghost cmp-remove" data-idx="${i}" title="Retirer cette période" aria-label="Retirer la période ${i + 1}">×</button>` : ''}
        </div>`
      )
      .join('');
    el.querySelectorAll('.cmp-remove').forEach((btn) => {
      btn.addEventListener('click', () => {
        readPeriodInputs();
        const idx = Number(btn.dataset.idx);
        // Le résultat déjà calculé reste valable sans elle, s'il correspond aux périodes affichées.
        if (cmpData && cmpData.periods.length === cmpState.periods.length) cmpData.periods.splice(idx, 1);
        cmpState.periods.splice(idx, 1);
        saveCmpState();
        renderPeriodInputs();
        renderCompareResults();
        updateCmpHint();
      });
    });
    const addBtn = document.getElementById('cmpAddBtn');
    if (addBtn) addBtn.disabled = cmpState.periods.length >= CMP_MAX_PERIODS;
  }

  /** Nouvelle période : même durée que la dernière, juste après elle (ou juste avant la première si
   * elle déborderait au-delà d'aujourd'hui). */
  function addPeriod() {
    readPeriodInputs();
    if (cmpState.periods.length >= CMP_MAX_PERIODS) return;
    const today = isoDate(new Date());
    const last = cmpState.periods[cmpState.periods.length - 1];
    const first = cmpState.periods[0];
    const len = last.start && last.end ? Math.max(0, daysBetween(last.start, last.end)) : 27;
    const after = last.end ? { start: addDays(last.end, 1), end: addDays(last.end, 1 + len) } : null;
    if (after && after.end <= today) {
      cmpState.periods.push(after);
    } else {
      const ref = first.start || today;
      cmpState.periods.unshift({ start: addDays(ref, -1 - len), end: addDays(ref, -1) });
    }
    saveCmpState();
    renderPeriodInputs();
    updateCmpHint();
  }

  function cmpSports(data) {
    const set = new Set();
    data.periods.forEach((p) => {
      Object.keys(p.bySport).forEach((sp) => set.add(sp));
      Object.keys(p.hrZones).forEach((sp) => set.add(sp));
      Object.keys(p.workZones).forEach((sp) => set.add(sp));
    });
    return [...set].sort();
  }

  function sportColorMap(sports) {
    const map = {};
    let i = 0;
    sports.forEach((sp) => {
      map[sp] = SPORT_COLORS[sp] || EXTRA_SPORT_COLORS[i++ % EXTRA_SPORT_COLORS.length];
    });
    return map;
  }

  /** Tranches { label, value, color } d'une période pour une donnée, sports filtrés. */
  function cmpSlices(period, metric, sports, colors, data) {
    if (metric.kind === 'sport') {
      return sports.map((sp) => ({ label: sp, value: (period.bySport[sp] && period.bySport[sp][metric.key]) || 0, color: colors[sp] }));
    }
    const ids = metric.key === 'hrZones' ? data.hrZoneIds : data.workZoneIds;
    // 5e palier "Autre (sans zone)" en gris neutre.
    const zoneColors = [...(metric.key === 'hrZones' ? HR_ZONE_COLORS : PACE_ZONE_COLORS), '#71717a'];
    const totals = ids.map(() => 0);
    sports.forEach((sp) => (period[metric.key][sp] || []).forEach((m, i) => (totals[i] += m)));
    return ids.map((id, i) => ({ label: id, value: totals[i], color: zoneColors[i % zoneColors.length] }));
  }

  function fmtDelta(prev, cur) {
    if (!(prev > 0)) return cur > 0 ? '<span class="pill pill-green">nouveau</span>' : '';
    const pct = Math.round(((cur - prev) / prev) * 100);
    const cls = pct > 0 ? 'pill-green' : pct < 0 ? 'pill-orange' : '';
    return `<span class="pill ${cls}">${pct > 0 ? '+' : ''}${pct} %</span>`;
  }

  const sharePct = (v, t) => (t > 0 ? Math.round((v / t) * 100) : 0);

  function renderCompareResults() {
    const out = document.getElementById('cmp-results');
    if (!out || !cmpData) return;
    Object.keys(charts).filter((k) => k.startsWith('cmp-')).forEach(destroyChart);

    const allSports = cmpSports(cmpData);
    const sportsEl = document.getElementById('cmp-sports');
    if (!allSports.length) {
      sportsEl.innerHTML = '';
      out.innerHTML = '<p class="alert alert-info">Aucune activité sur ces périodes.</p>';
      return;
    }
    const sport = allSports.includes(cmpState.sport) ? cmpState.sport : null;
    const order = Object.keys(SPORT_NAMES);
    const rank = (sp) => (order.includes(sp) ? order.indexOf(sp) : order.length);
    const choices = [...allSports].sort((a, b) => rank(a) - rank(b));
    sportsEl.innerHTML = allSports.length > 1 ? segmented('cmp-sport', 'Sport', [['', 'Tout'], ...choices.map((sp) => [sp, sportName(sp)])], sport || '') : '';
    onSegment('cmp-sport', (key) => {
      cmpState.sport = key || null;
      saveCmpState();
      renderCompareResults();
    });
    const sports = sport ? [sport] : allSports;
    const colors = sportColorMap(allSports);
    const metrics = CMP_METRICS.filter((m) => cmpState.metrics.includes(m.key));
    if (!metrics.length) {
      out.innerHTML = '<p class="caption">Sélectionne au moins une donnée à comparer.</p>';
      return;
    }

    const periods = cmpData.periods;
    const pendingRuns = pendingRunsText(periods.reduce((t, p) => t + (p.pendingCount || 0), 0));
    const pendingNote = pendingRuns ? `<p class="caption">${pendingRuns}</p>` : '';
    if (cmpState.mode === 'bars') {
      out.innerHTML = pendingNote + compareBars(metrics, periods, sports, colors);
      return;
    }
    const isLine = cmpState.mode === 'line';
    const periodTitle = (p) => `${formatFr(p.start)} → ${formatFr(p.end)}`;

    const blocks = metrics.map((m) => {
      const slicesByPeriod = periods.map((p) => cmpSlices(p, m, sports, colors, cmpData));
      const totals = slicesByPeriod.map((sl) => sl.reduce((t, x) => t + x.value, 0));
      // Lignes du tableau : une par sport / zone présent sur au moins une période.
      const rowIdx = slicesByPeriod[0].map((_, i) => i).filter((i) => slicesByPeriod.some((sl) => sl[i].value > 0));
      const cell = (v, t, prev) =>
        `<td>${m.fmt(v)} <span class="cmp-pct">${t > 0 ? `${sharePct(v, t)} %` : '—'}</span>${prev != null ? ` ${fmtDelta(prev, v)}` : ''}</td>`;
      const rows = rowIdx
        .map((i) => {
          const s0 = slicesByPeriod[0][i];
          return `<tr><td><span class="cmp-swatch" style="background:${s0.color}"></span>${escapeHtml(s0.label)}</td>${slicesByPeriod
            .map((sl, k) => cell(sl[i].value, totals[k], k > 0 ? slicesByPeriod[k - 1][i].value : null))
            .join('')}</tr>`;
        })
        .join('');
      const totalRow = `<tr class="cmp-total-row"><td>Total</td>${totals
        .map((t, k) => `<td>${m.fmt(t)}${k > 0 ? ` ${fmtDelta(totals[k - 1], t)}` : ''}</td>`)
        .join('')}</tr>`;
      const table = `<div class="cmp-table-wrap"><table class="cmp-table"><thead><tr><th></th>${periods
        .map((p, k) => `<th title="${periodTitle(p)}">P${k + 1}</th>`)
        .join('')}</tr></thead><tbody>${rows}${totalRow}</tbody></table></div>`;

      const visual = isLine
        ? `<div class="cmp-line-wrap"><canvas id="cmp-${m.key}-line"></canvas></div>`
        : `<div class="cmp-pies">${periods
            .map(
              (p, k) => `
              <div class="cmp-pie">
                <div class="cmp-pie-title">${periodTag(k)} ${periodTitle(p)}</div>
                <div class="cmp-pie-wrap">${totals[k] > 0 ? `<canvas id="cmp-${m.key}-${k}"></canvas>` : '<div class="cmp-empty">Aucune donnée</div>'}</div>
                <div class="cmp-total">${m.fmt(totals[k])} ${k > 0 ? fmtDelta(totals[k - 1], totals[k]) : ''}</div>
              </div>`
            )
            .join('')}</div>`;

      return {
        m, slicesByPeriod, totals,
        html: `
          <div class="cmp-block">
            <div class="cmp-block-head"><h4>${escapeHtml(m.label)}</h4></div>
            ${visual}
            ${rowIdx.length ? table : ''}
          </div>`,
      };
    });

    const legend = periods.map((p, k) => `<span class="cmp-legend-item">${periodTag(k)} ${periodTitle(p)}</span>`).join('');
    out.innerHTML = `${pendingNote}
      ${isLine ? `<div class="cmp-legend">${legend}</div>` : ''}
      <div class="cmp-grid ${!isLine && periods.length > 2 ? 'cmp-grid-wide' : ''}">${blocks.map((b) => b.html).join('')}</div>
      <p class="caption chart-note">Évolution : par rapport à la période précédente · % : part de la période.</p>`;

    blocks.forEach(({ m, slicesByPeriod, totals }) => (isLine ? drawCompareLine(m, slicesByPeriod, totals, periods) : drawComparePies(m, slicesByPeriod, totals)));
  }

  /** Une ligne par donnée (ou par zone) : une barre par période, à la même échelle, et l'évolution. */
  function compareBars(metrics, periods, sports, colors) {
    const row = (label, values, fmt) => {
      const max = Math.max(...values);
      if (!(max > 0)) return '';
      const prev = values[values.length - 2];
      const last = values[values.length - 1];
      const pct = prev > 0 ? Math.round(((last - prev) / prev) * 100) : null;
      return `<div class="cmp-row"><div class="cmp-row-head"><strong>${escapeHtml(label)}</strong><span class="cmp-delta">${pct == null ? 'nouveau' : `${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct)} %`}</span></div>
        ${values.map((v, k) => `<div class="cmp-bar" title="${periodText(periods[k])}"><span><i style="width:${((v / max) * 100).toFixed(1)}%;background:${periodColor(k, values.length)}"></i></span><b>${fmt(v)}</b></div>`).join('')}</div>`;
    };
    const html = metrics.map((m) => {
      const slices = periods.map((p) => cmpSlices(p, m, sports, colors, cmpData));
      if (m.kind === 'sport') return row(m.label, slices.map((sl) => sl.reduce((t, x) => t + x.value, 0)), m.fmt);
      return slices[0].map((s0, i) => row(`${m.short} ${s0.label}`.trim(), slices.map((sl) => sl[i].value), m.fmt)).join('');
    }).join('');
    return html ? `<div class="card cmp-rows">${html}</div>` : '<p class="alert alert-info">Aucune donnée pour ce sport sur ces périodes.</p>';
  }

  function drawComparePies(m, slicesByPeriod, totals) {
    slicesByPeriod.forEach((slices, k) => {
      const el = document.getElementById(`cmp-${m.key}-${k}`);
      if (!el) return;
      charts[`cmp-${m.key}-${k}`] = new Chart(el.getContext('2d'), {
        type: 'pie',
        data: {
          labels: slices.map((x) => x.label),
          datasets: [{ data: slices.map((x) => x.value), backgroundColor: slices.map((x) => x.color), borderWidth: 0 }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: { callbacks: { label: (ctx) => `${ctx.label} : ${m.fmt(ctx.raw)} (${sharePct(ctx.raw, totals[k])} %)` } },
          },
        },
      });
    });
  }

  /** Une courbe par sport / zone : valeur absolue sur chaque période, part de la période au survol. */
  function drawCompareLine(m, slicesByPeriod, totals, periods) {
    const el = document.getElementById(`cmp-${m.key}-line`);
    if (!el) return;
    const datasets = slicesByPeriod[0]
      .map((s0, i) => ({
        label: s0.label,
        data: slicesByPeriod.map((sl) => sl[i].value),
        borderColor: s0.color,
        backgroundColor: s0.color,
        borderWidth: 2.5,
        pointRadius: 4,
        pointHoverRadius: 6,
        tension: 0.2,
      }))
      .filter((ds) => ds.data.some((v) => v > 0));
    charts[`cmp-${m.key}-line`] = new Chart(el.getContext('2d'), {
      type: 'line',
      data: { labels: periods.map((_, k) => `P${k + 1}`), datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: '#d4d4d8' } },
          tooltip: {
            callbacks: {
              title: (items) => {
                const k = items.length ? items[0].dataIndex : 0;
                return `P${k + 1} · ${formatFr(periods[k].start)} → ${formatFr(periods[k].end)}`;
              },
              label: (ctx) => `${ctx.dataset.label} : ${m.fmt(ctx.raw)} (${sharePct(ctx.raw, totals[ctx.dataIndex])} % de P${ctx.dataIndex + 1})`,
            },
          },
        },
        scales: {
          x: { ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' } },
          y: {
            beginAtZero: true,
            ticks: { color: '#8b8d98', callback: (v) => m.fmt(Number(v)) },
            grid: { color: 'rgba(255,255,255,0.06)' },
          },
        },
      },
    });
  }

  function renderCompareMetricFilters() {
    const el = document.getElementById('cmp-metrics');
    if (!el) return;
    el.innerHTML = CMP_METRICS.map(
      (m) => `<label class="chip-check"><input type="checkbox" value="${m.key}" ${cmpState.metrics.includes(m.key) ? 'checked' : ''}/><span>${escapeHtml(m.label)}</span></label>`
    ).join('');
    el.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        cmpState.metrics = [...el.querySelectorAll('input:checked')].map((x) => x.value);
        saveCmpState();
        renderCompareResults();
      });
    });
  }

  async function runCompare() {
    const out = document.getElementById('cmp-results');
    if (!out) return;
    readPeriodInputs();
    saveCmpState();
    const invalid = cmpState.periods.findIndex((p) => !p.start || !p.end || p.start > p.end);
    if (invalid >= 0) {
      out.innerHTML = `<p class="alert alert-warning">Période ${invalid + 1} : la date de début doit être antérieure ou égale à la date de fin.</p>`;
      return;
    }
    const seq = ++cmpSeq;
    out.classList.add('is-loading');
    if (!cmpData) out.innerHTML = '<p class="caption">Calcul de la comparaison…</p>';
    const base = currentParams();
    const qs = new URLSearchParams({ athleteId: base.athleteId, periods: cmpState.periods.map((p) => `${p.start}_${p.end}`).join(',') });
    if (base.token) qs.set('token', base.token);
    try {
      // Dernier résultat connu tout de suite, puis le résultat frais s'il a changé.
      await CapCache.swr(`cmp:${base.athleteId}:${qs.get('periods')}`, () => getJson(`/api/dashboard/compare?${qs}`), (data) => {
        if (seq !== cmpSeq) return;
        cmpData = data;
        out.classList.remove('is-loading');
        renderCompareResults();
        updateCmpHint();
      });
    } catch (e) {
      if (seq !== cmpSeq || e.shownFromCache) return;
      out.innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
    } finally {
      if (seq === cmpSeq) out.classList.remove('is-loading');
    }
  }

  let cmpObserver = null;
  function setupCompare() {
    const btn = document.getElementById('cmpRunBtn');
    if (!btn) return;
    cmpData = null; // nouvel athlète / nouveau rendu : données recalculées
    cmpSeq++; // une réponse en route appartient à l'ancien rendu
    btn.addEventListener('click', runCompare);
    document.getElementById('cmpAddBtn').addEventListener('click', addPeriod);
    onSegment('cmp-mode', (mode) => {
      cmpState.mode = mode;
      saveCmpState();
      renderCompareResults();
    });
    onSegment('cmp-preset', (preset) => {
      cmpState.preset = preset;
      if (preset !== 'dates') cmpState.periods = presetPeriods(preset);
      saveCmpState();
      renderPeriodInputs();
      if (preset !== 'dates') runCompare();
    });
    renderPeriodInputs();
    renderCompareMetricFilters();
    document.getElementById('cmp-periods').addEventListener('change', updateCmpHint);
    // Calcul lancé seulement quand le comparateur est à l'écran (requêtes Intervals.icu coûteuses).
    if (cmpObserver) cmpObserver.disconnect();
    if (!('IntersectionObserver' in window)) return runCompare();
    cmpObserver = new IntersectionObserver((entries) => {
      if (!entries.some((x) => x.isIntersecting)) return;
      cmpObserver.disconnect();
      runCompare();
    });
    cmpObserver.observe(document.getElementById('compare-card'));
  }

  /** Signale que les dates affichées ne correspondent plus au dernier calcul. */
  function updateCmpHint() {
    const hint = document.getElementById('cmp-hint');
    if (!hint) return;
    readPeriodInputs();
    const shown = cmpData ? cmpData.periods.map((p) => `${p.start}_${p.end}`).join(',') : null;
    const wanted = cmpState.periods.map((p) => `${p.start}_${p.end}`).join(',');
    hint.style.display = shown && shown !== wanted ? '' : 'none';
  }

  // ------------------------------------------------------------
  // Rendu global
  // ------------------------------------------------------------
  const SECTIONS = [
    { key: 'charge', label: 'Charge' },
    { key: 'recup', label: 'Récup', title: 'Récupération' },
    { key: 'volume', label: 'Volume' },
    { key: 'intensite', label: 'Intensité' },
    { key: 'comparer', label: 'Comparer', title: 'Comparer des périodes' },
  ];
  let section = 'charge';
  try { section = sessionStorage.getItem('dash.section') || 'charge'; } catch (e) { /* ignore */ }
  const drawn = new Map(); // graphiques déjà dessinés, à redessiner quand la période affichée change

  /** « 6 mois », ou « Tout » quand d'autres dates d'analyse sont choisies. */
  function rangeAllLabel(data) {
    const months = Math.round(daysBetween(els.historyStart.value || data.meta.minDate, refDate(data)) / 30.4);
    return months >= 1 && months <= 24 ? `${months} mois` : 'Tout';
  }

  let lazyObserver = null;

  /** Exécute `fn` quand la carte qui contient `canvasId` arrive à moins d'un écran de la zone visible. */
  function lazyRender(canvasId, fn) {
    const canvas = document.getElementById(canvasId);
    const card = canvas && (canvas.closest('.card') || canvas);
    if (!card || !('IntersectionObserver' in window)) {
      fn();
      return;
    }
    if (!lazyObserver) {
      lazyObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            lazyObserver.unobserve(entry.target);
            const pending = entry.target.__lazyRender || [];
            entry.target.__lazyRender = null;
            pending.forEach((f) => f());
          });
        },
        { rootMargin: '100% 0px' }
      );
    }
    (card.__lazyRender = card.__lazyRender || []).push(fn);
    lazyObserver.observe(card);
  }

  function render(data, isInitial) {
    // Nouveau rendu : les graphiques et rendus différés de l'ancien contenu sont abandonnés.
    if (lazyObserver) {
      lazyObserver.disconnect();
      lazyObserver = null;
    }
    Object.keys(charts).forEach(destroyChart);
    if (data.empty) {
      els.content.innerHTML = `<div class="alert alert-warning">${data.message}</div>`;
      return;
    }

    if (!SECTIONS.some((x) => x.key === section)) section = SECTIONS[0].key;
    const chronic = data.acwrChart.currentChronicLoad;
    const dateLabel = document.getElementById('dashDate');
    if (dateLabel) {
      dateLabel.textContent = (data.meta.pastEnd ? "analyse arrêtée au " : '')
        + new Date(`${refDate(data)}T00:00:00`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    }
    const title = document.getElementById('dashTitle');
    if (title) title.textContent = data.meta.pastEnd ? "Vue d'ensemble" : "Aujourd'hui";
    const cards = {
      charge: () => `
        <div class="card card-wide">
          <div class="card-top"><h3 class="card-title">Charge hebdomadaire</h3>${chronic != null ? `<span class="badge-soft">Chronique ${fmtInt(chronic)}</span>` : ''}</div>
          ${segmented('load-mode', 'Mesure de la charge', [['foster', 'Foster'], ['trimp', 'TRIMP']], loadMode)}
          <div class="chart-wrap"><canvas id="chart-load"></canvas></div>
          <div class="chart-key" id="load-key"></div>
        </div>
        <div class="card card-wide" id="week-detail" aria-live="polite"></div>`,
      recup: () => `
        ${data.wellnessChart.dates.length ? `
          ${data.wellnessChart.trend ? `<p class="card-wide wellness-trend">${wellnessTrendPill(data.wellnessChart.trend)}</p>` : ''}
          ${wellnessCard('hrv', 'VFC')}${wellnessCard('rhr', 'FC de repos')}`
          : '<p class="alert alert-info card-wide">Aucune donnée VFC / FC de repos disponible sur la période sélectionnée (nécessite un capteur synchronisé sur Intervals.icu).</p>'}`,
      volume: () => `
        ${volumeCard('cap', 'Course à pied', 'Aucune activité CAP sur la période sélectionnée.')}
        ${volumeCard('bike', 'Vélo', 'Aucune activité vélo sur la période sélectionnée.')}`,
      intensite: () => `
        <div class="card">
          <h3 class="card-title">Temps hebdomadaire dans les zones FC</h3>
          <div class="checkbox-group" id="hrzone-filters"></div>
          <div class="chart-wrap" id="hrzone-wrap"><canvas id="chart-hrzone"></canvas></div>
          <p class="alert alert-info" id="hrzone-empty" style="display:none;">Aucune donnée de zones FC sur la période sélectionnée.</p>
          <p class="caption chart-note" id="hrzone-caption"></p>
        </div>
        <div class="card" id="combined-card">
          <div class="card-head">
            <h3 class="card-title">Travail par zone — CAP (allure) + Vélo (puissance)</h3>
          </div>
          <div class="checkbox-group" id="combined-filters"></div>
          <div class="subfilters" id="combined-subfilters"></div>
          <div class="chart-wrap" id="combined-wrap"><canvas id="chart-combined"></canvas></div>
          <p class="alert alert-info" id="combined-empty" style="display:none;"></p>
          <p class="caption chart-note" id="combined-caption"></p>
        </div>
        <div class="card card-wide">
          <div class="card-top"><h3 class="card-title">Efficiency Factor hebdomadaire</h3></div>
          ${segmented('ef-sport', 'Sport', Object.entries(EF).map(([k, v]) => [k, v.label]), efSport)}
          <div class="chart-wrap" id="ef-wrap"><canvas id="chart-ef"></canvas></div>
          <p class="alert alert-info" id="ef-empty" style="display:none;">Aucune donnée d'Efficiency Factor sur la période sélectionnée.</p>
        </div>`,
    };
    els.content.innerHTML = `
      ${renderKpis(data)}
      <div class="dash-nav" id="dash-nav" role="group" aria-label="Thèmes">
        ${SECTIONS.map((x) => `<button type="button" data-key="${x.key}">${x.label}</button>`).join('')}
      </div>
      <div class="dash-range">${segmented('dash-range', 'Période affichée', [['6s', '6 sem.'], ['3m', '3 mois'], ['tout', rangeAllLabel(data)], ['dates', 'Dates…']], range)}</div>
      ${SECTIONS.map((x) => `
        <section class="dash-sec" data-sec="${x.key}">
          <h2 class="dash-section">${x.title || x.label}</h2>
          ${x.key === 'comparer' ? renderCompareCard() : `<div class="grid-2 dash-charts">${cards[x.key]()}</div>`}
        </section>`).join('')}`;

    // Graphiques dessinés quand leur carte approche de l'écran (et non tous d'un coup) : sur
    // téléphone, seuls ceux du thème affiché sont calculés.
    drawn.clear();
    const lazy = (canvasId, fn) => lazyRender(canvasId, () => {
      drawn.set(canvasId, fn);
      fn();
    });
    lazy('chart-load', () => renderLoadChart(data));
    lazy('chart-ef', () => renderEfficiencyChart(data));
    if (data.wellnessChart.dates.length) {
      lazy('chart-hrv', () => renderWellnessChart(data, 'hrv'));
      lazy('chart-rhr', () => renderWellnessChart(data, 'rhr'));
    }
    lazy('chart-cap', () => renderVolumeChart(data, 'cap'));
    lazy('chart-bike', () => renderVolumeChart(data, 'bike'));
    lazy('chart-hrzone', () => renderHrZoneChart(data));
    combinedDrawn = false;
    lazy('chart-combined', () => {
      combinedDrawn = true;
      renderCombinedZoneChart(data);
    });

    const nav = document.getElementById('dash-nav');
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) showSection(b.dataset.key, true);
    });
    showSection(section, false);
    onSegment('dash-range', (key) => {
      if (key === 'dates') {
        openFilters(true);
        // « Dates… » ouvre les dates d'analyse ; le cadrage en cours reste sélectionné.
        document.querySelectorAll('#dash-range button').forEach((x) => {
          x.classList.toggle('active', x.dataset.key === range);
          x.setAttribute('aria-pressed', String(x.dataset.key === range));
        });
        return;
      }
      range = key;
      localStorage.setItem('dash.range', range);
      drawn.forEach((fn) => fn());
    });
    const choice = (id, storageKey, set, draw) => onSegment(id, (key) => {
      if (storageKey) localStorage.setItem(storageKey, key);
      if (set) set(key);
      draw();
    });
    choice('load-mode', 'dash.loadMode', (k) => { loadMode = k; }, () => renderLoadChart(data));
    choice('ef-sport', 'dash.efSport', (k) => { efSport = k; }, () => renderEfficiencyChart(data));
    choice('cap-metric', 'dash.capMetric', null, () => renderVolumeChart(data, 'cap'));
    choice('bike-metric', 'dash.bikeMetric', null, () => renderVolumeChart(data, 'bike'));
    setupCompare();
  }

  // ── Thèmes : raccourcis sur téléphone (un seul thème à la fois), tout à la suite sur ordinateur ──
  /** Affiche un thème ; `scroll` : ramène le début du thème sous la barre du haut. */
  function showSection(key, scroll) {
    section = key;
    try { sessionStorage.setItem('dash.section', key); } catch (e) { /* ignore */ }
    els.content.dataset.section = key;
    els.content.querySelectorAll('.dash-sec').forEach((x) => x.classList.toggle('on', x.dataset.sec === key));
    const nav = document.getElementById('dash-nav');
    nav.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.key === key);
      b.setAttribute('aria-pressed', String(b.dataset.key === key));
    });
    if (!scroll) return;
    const top = nav.nextElementSibling.getBoundingClientRect().top + window.scrollY - nav.offsetHeight - document.querySelector('.topbar').offsetHeight - 12;
    if (window.scrollY > top) window.scrollTo({ top });
  }

  /** Dates d'analyse et export : repliés sur téléphone derrière le bouton « … ». */
  function openFilters(open) {
    const btn = document.getElementById('dashMenuBtn');
    document.querySelector('.dash-header').classList.toggle('open', open);
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (open) window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  const menuBtn = document.getElementById('dashMenuBtn');
  if (menuBtn) menuBtn.addEventListener('click', () => openFilters(menuBtn.getAttribute('aria-expanded') !== 'true'));
  if (els.historyEndToggle.checked) openFilters(true);

  // Démarrage
  if (boot.data) {
    render(boot.data, true);
    loadPaceZones(boot.data, currentParams(), requestSeq);
  } else {
    renderSkeleton(); // remplacé dès que les dernières données connues sont lues (quelques ms)
    loadDashboard(currentParams(), ++requestSeq);
  }
})();
