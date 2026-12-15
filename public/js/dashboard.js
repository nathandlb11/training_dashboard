/* global Chart, Format */
(function () {
  'use strict';

  const boot = window.__BOOTSTRAP__ || { params: {}, data: null };
  const charts = {}; // registre des instances Chart.js pour destroy/recreate
  let showNotes = false;
  let notesCount = 0;

  const els = {
    athlete: document.getElementById('athleteSelect'),
    historyStart: document.getElementById('historyStart'),
    content: document.getElementById('dashboard-content'),
    toggleNotesBtn: document.getElementById('toggleNotesBtn'),
    exportCsvBtn: document.getElementById('exportCsvBtn'),
  };

  if (!els.content) return; // page en erreur / clé API manquante

  if (els.exportCsvBtn) {
    els.exportCsvBtn.addEventListener('click', () => {
      const qs = new URLSearchParams(currentParams()).toString();
      window.location.href = `/api/dashboard/export-csv?${qs}`;
    });
  }

  if (els.toggleNotesBtn) {
    els.toggleNotesBtn.addEventListener('click', () => {
      showNotes = !showNotes;
      els.toggleNotesBtn.textContent = `${showNotes ? 'Masquer les notes' : 'Afficher les notes'} (${notesCount})`;
      Object.values(charts).forEach((c) => c.update('none'));
    });
  }

  const HR_DEFAULT_SPORTS = ['Ride', 'Run / Trail']; // sports cochés par défaut dans le graphique zones FC
  const HR_ZONE_COLORS = ['#3b82f6', '#94a3b8', '#eab308', '#ef4444']; // FC : Z1 / Z2-Z3 zone grise / Z4 / Z5-Z7
  let hrZoneSelection = null; // Set<string> des sports cochés pour le graphique zones FC (null = pas encore initialisé)
  const PACE_ZONE_COLORS = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444']; // EF / zone grise / sub-seuil / VO2 (allure, puissance, combiné)

  // Bandes horizontales colorées pour chaque note Intervals.icu (s'étend jusqu'à la note suivante)
  const NOTE_BAND_COLORS = [
    ['rgba(100,150,255,0.06)', 'rgba(100,150,255,0.30)'],
    ['rgba(255,170,80,0.06)', 'rgba(255,170,80,0.30)'],
    ['rgba(80,220,130,0.06)', 'rgba(80,220,130,0.30)'],
    ['rgba(220,80,80,0.06)', 'rgba(220,80,80,0.30)'],
    ['rgba(200,100,255,0.06)', 'rgba(200,100,255,0.30)'],
  ];
  const notePlugin = {
    id: 'noteLines',
    afterDraw(chart) {
      if (!showNotes) return;
      const notes = chart.options.plugins.noteLines?.notes;
      if (!notes || !notes.length) return;
      const { ctx, chartArea, scales } = chart;
      const xScale = scales.x;
      ctx.save();
      ctx.font = '10px sans-serif';
      notes.forEach((note, idx) => {
        const x1 = xScale.getPixelForValue(new Date(note.date).getTime());
        const next = notes[idx + 1];
        const x2 = next ? xScale.getPixelForValue(new Date(next.date).getTime()) : chartArea.right;
        if (x2 < chartArea.left || x1 > chartArea.right) return;
        const sx = Math.max(x1, chartArea.left);
        const ex = Math.min(x2, chartArea.right);
        const [fill, border] = NOTE_BAND_COLORS[idx % NOTE_BAND_COLORS.length];
        ctx.fillStyle = fill;
        ctx.fillRect(sx, chartArea.top, ex - sx, chartArea.bottom - chartArea.top);
        ctx.beginPath();
        ctx.moveTo(sx, chartArea.top);
        ctx.lineTo(sx, chartArea.bottom);
        ctx.strokeStyle = border;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        const bandWidth = ex - sx - 8;
        if (bandWidth > 10) {
          ctx.fillStyle = border;
          // Couper le texte en mots et empiler les lignes dans la largeur disponible
          const words = note.name.split(' ');
          let line = '';
          let lineY = chartArea.top + 12;
          for (const word of words) {
            const test = line ? `${line} ${word}` : word;
            if (ctx.measureText(test).width > bandWidth && line) {
              ctx.fillText(line, sx + 4, lineY);
              line = word;
              lineY += 13;
            } else {
              line = test;
            }
          }
          if (line) ctx.fillText(line, sx + 4, lineY);
        }
      });
      ctx.restore();
    },
  };
  Chart.register(notePlugin);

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
    if (boot.widgetToken) params.token = boot.widgetToken;
    return params;
  }

  async function fetchData(params) {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`/api/dashboard-data?${qs}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Erreur inconnue' }));
      throw new Error(err.error || 'Erreur inconnue');
    }
    return res.json();
  }

  // Numéro de la dernière requête lancée : une réponse plus ancienne (ex. athlète précédent, plus
  // lente à revenir) est ignorée pour ne jamais afficher les données d'une autre personne.
  let requestSeq = 0;

  const runFilterChange = debounce(async () => {
    const seq = ++requestSeq;
    try {
      const data = await fetchData(currentParams());
      if (seq !== requestSeq) return;
      render(data, false);
    } catch (e) {
      if (seq !== requestSeq) return;
      els.content.innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
    } finally {
      if (seq === requestSeq) els.content.classList.remove('is-loading');
    }
  }, 350);

  function onFilterChange() {
    // Les graphiques affichés appartiennent à l'ancienne sélection : on les grise immédiatement.
    els.content.classList.add('is-loading');
    requestSeq++; // invalide toute requête déjà en vol
    runFilterChange();
  }

  [els.athlete, els.historyStart].filter(Boolean).forEach((el) => el.addEventListener('change', onFilterChange));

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
  const KPI_ICON = {
    flame: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 17a2.5 2.5 0 0 0 2.5-2.5c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7.5 7.5 0 1 1-15 0c0-1.153.433-2.294 1-3 1.464-1.85 2.5-3.5 2.5-3.5"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
    mountain: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 3 4 8 5-5 5 15H2L8 3z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><path d="m9 15 2 2 4-4"/></svg>',
  };

  function renderKpis(data) {
    const k = data.kpis;
    const items = [
      { icon: 'flame', color: 'var(--accent)', label: 'Charge Foster', value: Math.round(k.totalLoad) },
      { icon: 'clock', color: 'var(--accent-2)', label: 'Temps', value: k.totalTimeFmt },
      { icon: 'mountain', color: 'var(--green)', label: 'D+', value: `${Math.round(k.totalDplus)} m` },
      { icon: 'check', color: 'var(--orange)', label: 'Séances', value: k.sessions },
    ];
    return `
      <div class="kpis">
        ${items
          .map(
            (it) => `
          <div class="kpi">
            <div class="kpi-icon" style="--kpi-color:${it.color}">${KPI_ICON[it.icon]}</div>
            <div>
              <div class="label">${it.label}</div>
              <div class="value">${it.value}</div>
            </div>
          </div>`
          )
          .join('')}
      </div>`;
  }

  // ------------------------------------------------------------
  // Graphique 1 — ACWR journalier (7j glissants / 28j précédents) + projection
  // ------------------------------------------------------------
  const PROJECTION_HORIZON_DAYS = 28;

  function acwrColor(v) {
    if (v == null) return 'var(--text-faint)';
    if (v < 0.8) return 'var(--accent-2)';
    if (v < 1.0) return 'var(--orange)';
    if (v <= 1.3) return 'var(--green)';
    if (v <= 1.5) return 'var(--orange)';
    return 'var(--red)';
  }

  function fmtAcwr(v) {
    return v == null ? '—' : v.toFixed(2);
  }

  /** Widget : ACWR du jour réel / projeté + J+7 et extrêmes projetés sur l'horizon (pics, affûtage). */
  function renderDailyAcwrWidget(data) {
    const c = data.dailyAcwrChart;
    const t = c.today;
    if (!t) return '';
    const idx = c.dates.indexOf(t.date);
    const upcoming = [];
    for (let i = idx + 1; i < c.dates.length && i <= idx + PROJECTION_HORIZON_DAYS; i++) {
      if (c.projected[i] != null) upcoming.push({ date: c.dates[i], acwr: c.projected[i] });
    }
    const j7 = idx >= 0 && c.projected[idx + 7] != null ? { date: c.dates[idx + 7], acwr: c.projected[idx + 7] } : null;
    const peak = upcoming.length ? upcoming.reduce((a, b) => (b.acwr > a.acwr ? b : a)) : null;
    const low = upcoming.length ? upcoming.reduce((a, b) => (b.acwr < a.acwr ? b : a)) : null;

    const tile = (label, v, sub) => `
      <div class="acwr-tile">
        <div class="label">${label}</div>
        <div class="value" style="color:${acwrColor(v)}">${fmtAcwr(v)}</div>
        <div class="sub">${sub}</div>
      </div>`;
    const chronicTxt = t.chronic != null ? ` / ${Math.round(t.chronic)}` : '';
    return `
      <div class="acwr-widget">
        ${tile('ACWR du jour', t.acwr, `7j : ${Math.round(t.acute)}${chronicTxt}`)}
        ${tile('Projeté du jour', t.projectedAcwr, t.projectedAcute !== t.acute ? `avec plan du jour : ${Math.round(t.projectedAcute)}` : 'aucune séance restante')}
        ${tile('Projeté J+7', j7 && j7.acwr, j7 ? formatFr(j7.date) : 'pas de plan')}
        ${tile(`Pic ${PROJECTION_HORIZON_DAYS}j`, peak && peak.acwr, peak ? formatFr(peak.date) : 'pas de plan')}
        ${tile(`Creux ${PROJECTION_HORIZON_DAYS}j`, low && low.acwr, low ? formatFr(low.date) : 'pas de plan')}
      </div>`;
  }

  function renderDailyAcwrChart(data) {
    destroyChart('dailyAcwr');
    const el = document.getElementById('chart-daily-acwr');
    const c = data.dailyAcwrChart;
    const empty = document.getElementById('daily-acwr-empty');
    if (!c.dates.length || !c.real.concat(c.projected).some((v) => v != null)) {
      el.parentElement.style.display = 'none';
      empty.style.display = 'block';
      return;
    }

    const band = (y) => c.dates.map((d) => ({ x: d, y }));
    const maxLoad = Math.max(0, ...c.load.map((v, i) => v + c.plannedLoad[i]));
    const datasets = [
      {
        type: 'bar',
        label: 'Charge réelle',
        data: c.dates.map((d, i) => ({ x: d, y: c.load[i] })),
        backgroundColor: 'rgba(53,196,111,0.45)',
        stack: 'dailyLoad',
        yAxisID: 'yLoad',
        order: -1,
      },
      {
        type: 'bar',
        label: 'Charge planifiée',
        data: c.dates.map((d, i) => ({ x: d, y: c.plannedLoad[i] })),
        backgroundColor: 'rgba(245,166,35,0.4)',
        stack: 'dailyLoad',
        yAxisID: 'yLoad',
        order: -1,
      },
      { type: 'line', label: '', data: band(1.0), borderColor: '#666', borderDash: [4, 4], borderWidth: 1, pointRadius: 0, order: 10 },
      {
        type: 'line',
        label: 'Zone 1,0 – 1,3',
        data: band(1.3),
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
        label: 'ACWR journalier',
        data: c.dates.map((d, i) => ({ x: d, y: c.real[i] })),
        borderColor: '#4a90d9',
        borderWidth: 2.5,
        pointRadius: 0,
        tension: 0.15,
      },
      {
        type: 'line',
        label: 'ACWR projeté',
        data: c.dates.map((d, i) => ({ x: d, y: c.projected[i] })),
        borderColor: '#f5a623',
        borderDash: [6, 4],
        borderWidth: 2,
        pointRadius: 0,
        tension: 0.15,
      },
    ];

    charts.dailyAcwr = new Chart(el.getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: '#d4d4d8', filter: (item) => item.text !== '' } },
          noteLines: { notes: data.notes || [] },
          tooltip: {
            filter: (item) => item.dataset.label !== '' && item.dataset.label !== 'Zone 1,0 – 1,3' && item.raw.y != null,
            callbacks: {
              label: (ctx) => {
                if (ctx.dataset.type === 'bar') return `${ctx.dataset.label} : ${Math.round(ctx.raw.y || 0)}`;
                return `${ctx.dataset.label} : ${ctx.raw.y.toFixed(2)}`;
              },
              afterBody: (items) => {
                const i = items[0] && items[0].dataIndex;
                if (i == null) return [];
                const lines = ['', `Charge 7j : ${Math.round(c.acute[i])}`];
                if (c.chronic[i] != null) lines.push(`Chronique (moy. hebdo 28j préc.) : ${Math.round(c.chronic[i])}`);
                return lines;
              },
            },
          },
        },
        scales: {
          x: baseTimeScale(),
          y: { title: { display: true, text: 'ACWR', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          yLoad: {
            stacked: true,
            position: 'right',
            beginAtZero: true,
            max: maxLoad > 0 ? maxLoad * 3 : undefined,
            title: { display: true, text: 'Charge Foster / jour', color: '#8b8d98' },
            ticks: { color: '#8b8d98' },
            grid: { drawOnChartArea: false },
            afterFit(s) { s.width = 70; },
          },
        },
      },
    });
  }

  function formatFr(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  // ------------------------------------------------------------
  // Séries masquables (graphiques CAP / Vélo) : cases à cocher au-dessus du graphique, choix mémorisé.
  // Chaque dataset porte `toggleGroups` : il est visible si aucun de ses groupes n'est masqué
  // (ex : "Heures planifiées" disparaît en masquant "Heures" ou "Planifié").
  // ------------------------------------------------------------
  function loadHiddenSet(storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
      return new Set(Array.isArray(saved) ? saved : []);
    } catch (e) {
      return new Set();
    }
  }

  function applySeriesVisibility(chart, hidden) {
    chart.data.datasets.forEach((ds, idx) => {
      const groups = ds.toggleGroups || [];
      chart.setDatasetVisibility(idx, !groups.some((g) => hidden.has(g)));
    });
    chart.update();
  }

  /** `groups` : [{ key, label }] ; ne propose que les groupes présents dans les datasets. */
  function setupSeriesToggles(chartKey, containerId, groups, storageKey) {
    const chart = charts[chartKey];
    const el = document.getElementById(containerId);
    if (!el) return;
    if (!chart) {
      el.innerHTML = '';
      return;
    }
    const present = new Set(chart.data.datasets.flatMap((ds) => ds.toggleGroups || []));
    const available = groups.filter((g) => present.has(g.key));
    const hidden = loadHiddenSet(storageKey);
    const save = () => localStorage.setItem(storageKey, JSON.stringify([...hidden]));
    el.innerHTML = available
      .map((g) => `<label class="chip-check"><input type="checkbox" value="${g.key}" ${hidden.has(g.key) ? '' : 'checked'}/><span>${escapeHtml(g.label)}</span></label>`)
      .join('');
    el.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) hidden.delete(cb.value); else hidden.add(cb.value);
        save();
        applySeriesVisibility(chart, hidden);
      });
    });
    // Un clic sur la légende agit comme la case à cocher du groupe principal de la série.
    chart.options.plugins.legend.onClick = (e, item) => {
      const ds = chart.data.datasets[item.datasetIndex];
      const key = ds && ds.toggleGroups && ds.toggleGroups[0];
      if (!key) return;
      if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
      save();
      const cb = el.querySelector(`input[value="${key}"]`);
      if (cb) cb.checked = !hidden.has(key);
      applySeriesVisibility(chart, hidden);
    };
    applySeriesVisibility(chart, hidden);
  }

  const CAP_TOGGLE_GROUPS = [
    { key: 'km', label: 'Km' },
    { key: 'dplus', label: 'D+' },
    { key: 'heures', label: 'Heures' },
    { key: 'planned', label: 'Planifié' },
  ];
  const BIKE_TOGGLE_GROUPS = [
    { key: 'km', label: 'Km' },
    { key: 'dplus', label: 'D+' },
    { key: 'heures', label: 'Heures' },
    { key: 'kj', label: 'kJ' },
    { key: 'planned', label: 'Planifié' },
  ];

  // ------------------------------------------------------------
  // Graphique 2 — CAP (km / D+ / heures)
  // ------------------------------------------------------------
  function renderCapChart(data) {
    destroyChart('cap');
    const el = document.getElementById('chart-cap');
    const empty = document.getElementById('cap-empty');
    const c = data.capChart;
    if (!c.weeks.length) {
      el.style.display = 'none';
      empty.style.display = 'block';
      setupSeriesToggles('cap', 'cap-toggles', [], 'dash.capHidden');
      return;
    }
    el.style.display = 'block';
    empty.style.display = 'none';

    const datasets = [
      {
        type: 'bar',
        label: 'Km',
        data: c.weeks.map((w, i) => ({ x: w, y: c.km[i] })),
        backgroundColor: '#FF6B35',
        stack: 'run',
        toggleGroups: ['km'],
        yAxisID: 'y',
      },
      {
        type: 'bar',
        label: 'D+ (m)',
        data: c.weeks.map((w, i) => ({ x: w, y: c.dplusScaled[i], dplus: c.dplus[i] })),
        backgroundColor: '#8B4513',
        stack: 'run',
        toggleGroups: ['dplus'],
        yAxisID: 'y',
      },
      {
        type: 'line',
        label: 'Heures',
        data: c.weeks.map((w, i) => ({ x: w, y: c.heures[i] })),
        borderColor: '#1F77B4',
        borderWidth: 3,
        pointRadius: 3,
        yAxisID: 'y2',
        toggleGroups: ['heures'],
      },
    ];

    if (c.plannedWeeks.length) {
      datasets.push({
        type: 'line',
        label: 'Heures planifiées',
        data: c.plannedWeeks.map((w, i) => ({ x: w, y: c.plannedHeures[i], race: (c.plannedRaces || [])[i] })),
        borderColor: '#1F77B4',
        borderDash: [6, 4],
        toggleGroups: ['planned', 'heures'],
        borderWidth: 2,
        pointStyle: 'circle',
        pointRadius: 4,
        pointBackgroundColor: 'transparent',
        yAxisID: 'y2',
      });
    }

    charts.cap = new Chart(el.getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'x', intersect: false },
        plugins: {
          legend: { labels: { color: '#d4d4d8' } },
          noteLines: { notes: data.notes || [] },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                if (ctx.dataset.label === 'D+ (m)') return `D+ : ${Math.round(ctx.raw.dplus || 0)} m`;
                if (ctx.dataset.label === 'Km') return `Km : ${ctx.raw.y.toFixed(1)}`;
                if (ctx.dataset.label === 'Heures planifiées' && ctx.raw.race) {
                  return [`Heures planifiées : ${fmtHours(ctx.raw.y)}`, `🏁 ${ctx.raw.race}`];
                }
                if (ctx.dataset.label === 'Heures' || ctx.dataset.label === 'Heures planifiées') return `${ctx.dataset.label} : ${fmtHours(ctx.raw.y)}`;
                return `${ctx.dataset.label} : ${ctx.raw.y.toFixed(2)}`;
              },
            },
          },
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          y: { stacked: true, position: 'left', title: { display: true, text: `Km / D+ (÷${c.dplusScale})`, color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          y2: { display: false, position: 'right', title: { display: false, text: 'Heures' } },
        },
      },
    });
    setupSeriesToggles('cap', 'cap-toggles', CAP_TOGGLE_GROUPS, 'dash.capHidden');
  }

  // ------------------------------------------------------------
  // Graphique 3 — Vélo (km / D+ / heures / kJ)
  // ------------------------------------------------------------
  function renderBikeChart(data) {
    destroyChart('bike');
    const el = document.getElementById('chart-bike');
    const empty = document.getElementById('bike-empty');
    const c = data.bikeChart;
    if (!c.weeks.length) {
      el.style.display = 'none';
      empty.style.display = 'block';
      setupSeriesToggles('bike', 'bike-toggles', [], 'dash.bikeHidden');
      return;
    }
    el.style.display = 'block';
    empty.style.display = 'none';

    const datasets = [
      {
        type: 'bar',
        label: 'Km',
        data: c.weeks.map((w, i) => ({ x: w, y: c.km[i] })),
        backgroundColor: '#4A90D9',
        stack: 'bike',
        toggleGroups: ['km'],
        yAxisID: 'y',
      },
      {
        type: 'bar',
        label: 'D+ (m)',
        data: c.weeks.map((w, i) => ({ x: w, y: c.dplusScaled[i], dplus: c.dplus[i] })),
        backgroundColor: '#2C5F8A',
        stack: 'bike',
        toggleGroups: ['dplus'],
        yAxisID: 'y',
      },
      {
        type: 'line',
        label: 'Heures',
        data: c.weeks.map((w, i) => ({ x: w, y: c.heures[i] })),
        borderColor: '#F5A623',
        borderWidth: 3,
        pointRadius: 3,
        yAxisID: 'y2',
        toggleGroups: ['heures'],
      },
      {
        type: 'line',
        label: 'kJ',
        data: c.weeks.map((w, i) => ({ x: w, y: c.kj[i] })),
        borderColor: '#7B2D8E',
        borderDash: [3, 3],
        toggleGroups: ['kj'],
        borderWidth: 3,
        pointRadius: 3,
        yAxisID: 'y3',
      },
    ];

    if (c.plannedWeeks.length) {
      datasets.push({
        type: 'line',
        label: 'Heures planifiées',
        data: c.plannedWeeks.map((w, i) => ({ x: w, y: c.plannedHeures[i], race: (c.plannedRaces || [])[i] })),
        borderColor: '#F5A623',
        borderDash: [6, 4],
        toggleGroups: ['planned', 'heures'],
        borderWidth: 2,
        pointStyle: 'circle',
        pointRadius: 4,
        pointBackgroundColor: 'transparent',
        yAxisID: 'y2',
      });
      if ((c.plannedKj || []).some((v) => v > 0)) {
        datasets.push({
          type: 'line',
          label: 'kJ planifiés',
          data: c.plannedWeeks.map((w, i) => ({ x: w, y: c.plannedKj[i] })),
          borderColor: '#7B2D8E',
          borderDash: [6, 4],
          toggleGroups: ['planned', 'kj'],
          borderWidth: 2,
          pointStyle: 'circle',
          pointRadius: 4,
          pointBackgroundColor: 'transparent',
          yAxisID: 'y3',
        });
      }
    }

    charts.bike = new Chart(el.getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'x', intersect: false },
        plugins: {
          legend: { labels: { color: '#d4d4d8' } },
          noteLines: { notes: data.notes || [] },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                if (ctx.dataset.label === 'D+ (m)') return `D+ : ${Math.round(ctx.raw.dplus || 0)} m`;
                if (ctx.dataset.label === 'Km') return `Km : ${ctx.raw.y.toFixed(1)}`;
                if (ctx.dataset.label === 'Heures planifiées' && ctx.raw.race) {
                  return [`Heures planifiées : ${fmtHours(ctx.raw.y)}`, `🏁 ${ctx.raw.race}`];
                }
                if (ctx.dataset.label === 'Heures' || ctx.dataset.label === 'Heures planifiées') return `${ctx.dataset.label} : ${fmtHours(ctx.raw.y)}`;
                if (ctx.dataset.label === 'kJ' || ctx.dataset.label === 'kJ planifiés') return `${ctx.dataset.label} : ${Math.round(ctx.raw.y)}`;
                return `${ctx.dataset.label} : ${ctx.raw.y.toFixed(1)}`;
              },
            },
          },
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          y: { stacked: true, position: 'left', title: { display: true, text: `Km / D+ (÷${c.dplusScale})`, color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          y2: { display: false, position: 'right', title: { display: false, text: 'Heures' } },
          y3: { display: false, position: 'right', title: { display: false, text: 'kJ' } },
        },
      },
    });
    setupSeriesToggles('bike', 'bike-toggles', BIKE_TOGGLE_GROUPS, 'dash.bikeHidden');
  }

  // ------------------------------------------------------------
  // Graphique — TRIMP hebdomadaire (2e mesure de charge, complément du Foster/sRPE) + planifié
  // ------------------------------------------------------------
  function renderTrimpChart(data) {
    destroyChart('trimp');
    const c = data.trimpChart;
    const el = document.getElementById('chart-trimp');
    const datasets = [
      {
        type: 'bar',
        label: 'TRIMP',
        data: c.weeks.map((w, i) => ({ x: w, y: c.trimp[i] })),
        backgroundColor: '#a78bfa',
      },
    ];
    if (c.plannedTrimp.some((v) => v != null)) {
      datasets.push({
        type: 'bar',
        label: 'TRIMP planifié (estimé)',
        data: c.weeks.map((w, i) => ({ x: w, y: c.plannedTrimp[i] })),
        backgroundColor: 'rgba(167,139,250,0.35)',
      });
    }
    charts.trimp = new Chart(el.getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: '#d4d4d8' } },
          tooltip: { callbacks: { label: (ctx) => (ctx.raw.y != null ? `${ctx.dataset.label} : ${Math.round(ctx.raw.y)}` : null) } },
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          y: { title: { display: true, text: 'TRIMP / semaine', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
        },
      },
    });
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
    if (cap) cap.textContent = plannedCaption(planned, '', 'de cibles d\u2019allure (CAP) ou de puissance (vélo)').trim();
    const draw = () =>
      drawStackedZoneChart('hrZone', 'chart-hrzone', c.weeks, c.zoneIds, zoneLabelsFor(c.zoneIds, c.zoneBounds, 'bpm'), HR_ZONE_COLORS, c.rows, hrZoneSelection, null, null, planned);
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

  // Cohérence de la charge de qualité (règles et pastilles) : public/js/quality-coherence.js
  const {
    QUALITY_MIN_PCT, QUALITY_MAX_PCT, QUALITY_MAX_JUMP_PTS, QUALITY_LOOKBACK_WEEKS,
    computeQualityCoherence, coherenceFooterLines,
    weightedQuality, qualityLineDataset, qualityAxis, QUALITY_LINE_LABEL,
  } = window.QualityCoherence;
  // Courbe "qualité pondérée" masquable (clic sur la légende), choix mémorisé.
  let qualityLineHidden = localStorage.getItem('dash.qualityLineHidden') === '1';

  /**
   * `planned` (facultatif) : { rows, weeks } — projection des séances planifiées, empilée en barres
   * claires au-dessus du réalisé (la semaine en cours cumule donc réalisé + reste à faire).
   */
  function drawStackedZoneChart(chartKey, canvasId, weeks, zoneIds, zoneLabels, colors, rows, selected, refs, formatRef, planned, opts) {
    const { extraFooter, afterLabel, coherence } = typeof opts === 'function' ? { extraFooter: opts } : opts || {};
    destroyChart(chartKey);
    const el = document.getElementById(canvasId);
    if (!el) return;
    const plannedRows = planned && Array.isArray(planned.rows) ? planned.rows : [];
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
    const datasets = zoneIds.map((id, i) => ({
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
      zoneIds.forEach((id, i) => {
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
    const coherenceByWeek = coherence
      ? computeQualityCoherence(allWeeks, (w) => realByWeek.get(w).map((v, i) => v + plannedByWeek.get(w)[i]), allWeeks)
      : new Map();
    const weekQuality = (w) => weightedQuality(realByWeek.get(w).map((v, i) => v + plannedByWeek.get(w)[i]));
    if (coherence) {
      const firstPlannedIdx = allWeeks.findIndex((w) => plannedWeekSet.has(w));
      datasets.push(qualityLineDataset(
        allWeeks.map((w) => ({ x: w, y: Math.round(weekQuality(w)) })),
        firstPlannedIdx >= 0 ? firstPlannedIdx : null,
        qualityLineHidden
      ));
    }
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
      lines.push(...coherenceFooterLines(coherenceByWeek.get(week), plannedWeekSet.has(week)));
      return lines;
    };
    // Infobulle compacte (Travail par zone) : une ligne par zone, réalisé + prévu cumulés, puis total et qualité.
    const zoneMinutes = (w, i) => realByWeek.get(w)[i] + plannedByWeek.get(w)[i];
    const compactTooltip = {
      // Une seule ligne par zone : la barre réalisée si elle existe, sinon la barre prévue.
      filter: (ctx) => {
        const w = ctx.raw && ctx.raw.x;
        if (!w || !(zoneMinutes(w, ctx.dataset.zoneIndex) > 0)) return false;
        const hasReal = realByWeek.get(w)[ctx.dataset.zoneIndex] > 0;
        return ctx.dataset.isPlanned ? !hasReal : hasReal;
      },
      itemSort: (a, b) => b.dataset.zoneIndex - a.dataset.zoneIndex, // VO2 en haut, comme la pile
      callbacks: {
        title: (items) => (items.length ? `Semaine du ${items[0].raw.x.slice(8, 10)}/${items[0].raw.x.slice(5, 7)}` : ''),
        label: (ctx) => `${zoneIds[ctx.dataset.zoneIndex]} : ${fmtHours(zoneMinutes(ctx.raw.x, ctx.dataset.zoneIndex) / 60)}`,
        footer: (items) => {
          if (!items.length) return [];
          const w = items[0].raw.x;
          return [
            `Total : ${fmtHours(weekTotals.get(w) / 60)} · qualité pondérée ${Math.round(weekQuality(w))} min`,
            ...coherenceFooterLines(coherenceByWeek.get(w), plannedWeekSet.has(w)).filter(Boolean),
          ];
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
                  if (ds.isQualityLine) {
                    qualityLineHidden = !chart.isDatasetVisible(idx);
                    localStorage.setItem('dash.qualityLineHidden', qualityLineHidden ? '1' : '0');
                  }
                }
              });
              chart.update();
            },
          },
          tooltip: coherence ? compactTooltip : {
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
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          y: { stacked: true, title: { display: true, text: 'Heures / semaine', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          ...(coherence ? { yQuality: qualityAxis('#8b8d98') } : {}),
        },
      },
    });
  }

  function plannedCaption(planned, label, estimatedFrom) {
    if (!planned || !planned.workouts) return '';
    return ` Barres claires = projection des ${planned.workouts} séance(s)${label ? ` ${label}` : ''} planifiée(s), d'après leurs cibles${
      planned.hrEstimatedPct ? ` (${planned.hrEstimatedPct} % du temps estimé à partir ${estimatedFrom || 'de cibles FC'})` : ''
    }.`;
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

  function renderCombinedZoneChart(data) {
    const pace = data.paceZoneChart;
    const bike = data.powerZoneChart && data.powerZoneChart.bike;
    const filtersEl = document.getElementById('combined-filters');
    const subFiltersEl = document.getElementById('combined-subfilters');
    const emptyEl = document.getElementById('combined-empty');
    const caption = document.getElementById('combined-caption');
    if (!filtersEl) return;

    const paceSrc = pace ? pace.pace : null;
    const runSports = [...new Set([...((paceSrc && paceSrc.sports) || []), ...((pace && pace.planned && pace.planned.sports) || [])])].sort();
    const bikeSports = [...new Set([...((bike && bike.sports) || []), ...((bike && bike.planned && bike.planned.sports) || [])])].sort();
    const available = [runSports.length ? 'CAP' : null, bikeSports.length ? 'Vélo' : null].filter(Boolean);

    if (!available.length) {
      destroyChart('combinedZone');
      setVisible('combined-wrap', false);
      filtersEl.style.display = 'none';
      subFiltersEl.style.display = 'none';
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

    const runCaption = () =>
      `Allure réelle — temps classé seconde par seconde en % de la vitesse au seuil en vigueur lors de chaque sortie${
        paceSrc && paceSrc.refs && paceSrc.refs.current ? ` (actuel : ${fmtSecPerKm(paceSrc.refs.current)}/km)` : ''
      }. Pointillés = changement d'allure seuil${
        pace && pace.recomputedCount ? `. ${pace.recomputedCount} sortie(s) antérieure(s) au réglage du seuil dans Intervals.icu calculée(s) avec la plus ancienne allure seuil connue` : ''
      }${
        pace && pace.approxCount ? `. ${pace.approxCount} sortie(s) sans flux de vitesse : répartition approchée depuis les zones Intervals.icu` : ''
      }.${plannedCaption(pace && pace.planned, 'CAP')}`;
    const bikeCaption = () =>
      `Paliers en % de la FTP vélo en vigueur lors de chaque sortie${
        bike && bike.refs && bike.refs.current ? ` (actuelle : ${bike.refs.current} W)` : ''
      } : les semaines avant un test restent sur l'ancienne FTP. Pointillés = changement de FTP.${plannedCaption(bike && bike.planned, 'vélo')}`;

    if (withRun && !withBike) {
      // --- CAP seule : ancien graphique "zones d'allure"
      caption.textContent = runCaption();
      draw = () =>
        drawStackedZoneChart('combinedZone', 'chart-combined', pace.weeks, pace.zoneIds, paceZoneLabels(pace), PACE_ZONE_COLORS,
          paceSrc.rows, runSubSelection, paceSrc.refs, (sec) => `seuil ${fmtSecPerKm(sec)}/km`, pace.planned, { coherence: true });
    } else if (withBike && !withRun) {
      // --- Vélo seul : ancien graphique "zones de puissance — Vélo"
      caption.textContent = bikeCaption();
      draw = () =>
        drawStackedZoneChart('combinedZone', 'chart-combined', bike.weeks, bike.zoneIds, pctZoneLabels(bike.zoneIds, bike.pctBounds || [75, 90, 100], 'FTP'), PACE_ZONE_COLORS,
          bike.rows, bikeSubSelection, bike.refs, (w) => `FTP ${w} W`, bike.planned, { coherence: true });
    } else {
      // --- CAP + Vélo cumulés
      const tag = (list, sport, sub) => (list || []).filter((r) => sub.has(r.sport)).map((r) => ({ ...r, sport }));
      const rows = [...tag(paceSrc && paceSrc.rows, 'CAP', runSubSelection), ...tag(bike && bike.rows, 'Vélo', bikeSubSelection)];
      const plannedRows = [
        ...tag(pace && pace.planned && pace.planned.rows, 'CAP', runSubSelection),
        ...tag(bike && bike.planned && bike.planned.rows, 'Vélo', bikeSubSelection),
      ];
      const weeks = [...new Set([...((pace && pace.weeks) || []), ...((bike && bike.weeks) || [])])].sort();
      caption.textContent = `CAP : zones d'allure de l'athlète (≤ ${((pace && pace.pctBounds) || [75, 90, 101]).join(' / ')} % de la vitesse seuil). Vélo : zones de puissance de l'athlète (${((bike && bike.pctBounds) || [75, 90, 100]).join(' / ')} % FTP). Références propres à chaque sortie. Barres claires = projection des séances planifiées.`;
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
          rows, new Set(['CAP', 'Vélo']), null, null, { rows: plannedRows }, { afterLabel, coherence: true });
    }
    caption.textContent += ` Pastille de l'infobulle = qualité pondérée (sub-seuil ×1, VO2 ×2) : verte si ${QUALITY_MIN_PCT}–${QUALITY_MAX_PCT} % du temps et ≤ +${QUALITY_MAX_JUMP_PTS} pt vs moy. ${QUALITY_LOOKBACK_WEEKS} sem.`;
    draw();
  }

  // ------------------------------------------------------------
  // Graphiques — Efficiency Factor hebdomadaire (Vélo : puissance/FC, CAP : GAP/FC)
  // ------------------------------------------------------------
  function renderEfficiencyChart(data) {
    destroyChart('ef');
    const c = data.efficiencyChart;
    const el = document.getElementById('chart-ef');
    if (!el) return;
    // Un seul graphique, deux axes : unités différentes (W/bpm pour le vélo, m/s/bpm pour la CAP).
    charts.ef = new Chart(el.getContext('2d'), {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'EF Vélo (puissance / FC)',
            data: c.weeks.map((w, i) => ({ x: w, y: c.bike[i] })),
            borderColor: '#60a5fa',
            backgroundColor: '#60a5fa',
            borderWidth: 2.5,
            pointRadius: 3,
            spanGaps: true,
            yAxisID: 'yBike',
          },
          {
            label: 'EF CAP (VAP / FC)',
            data: c.weeks.map((w, i) => ({ x: w, y: c.run[i] })),
            borderColor: '#ff6b35',
            backgroundColor: '#ff6b35',
            borderWidth: 2.5,
            pointRadius: 3,
            spanGaps: true,
            yAxisID: 'yRun',
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: '#d4d4d8' } },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                if (ctx.raw.y == null) return null;
                return ctx.dataset.yAxisID === 'yBike'
                  ? `${ctx.dataset.label} : ${ctx.raw.y.toFixed(2)} W/bpm`
                  : `${ctx.dataset.label} : ${ctx.raw.y.toFixed(3)} m/s/bpm`;
              },
            },
          },
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          yBike: {
            position: 'left',
            title: { display: true, text: 'Vélo — W / bpm', color: '#60a5fa' },
            ticks: { color: '#8b8d98' },
            grid: { color: 'rgba(255,255,255,0.06)' },
            afterFit(s) { s.width = 70; },
          },
          yRun: {
            position: 'right',
            title: { display: true, text: 'CAP — m/s / bpm', color: '#ff6b35' },
            ticks: { color: '#8b8d98', callback: (v) => Number(v).toFixed(3) },
            grid: { drawOnChartArea: false },
            afterFit(s) { s.width = 70; },
          },
        },
      },
    });
  }

  // ------------------------------------------------------------
  // Graphique — HRV + FC de repos quotidiennes, moyenne mobile 7j + analyse de tendance descriptive
  // ------------------------------------------------------------
  function wellnessTrendPill(trend) {
    if (!trend) return '';
    const cls = { hrvDown: 'pill-orange', rhrUp: 'pill-orange', both: 'pill-red', returning: 'pill-green', normal: 'pill-green' }[trend.status] || 'pill-orange';
    return `<span class="pill ${cls}">${escapeHtml(trend.message)}</span>`;
  }

  function renderWellnessChart(data) {
    destroyChart('wellness');
    const c = data.wellnessChart;
    const wrap = document.getElementById('wellness-wrap');
    const empty = document.getElementById('wellness-empty');
    const caption = document.getElementById('wellness-caption');

    if (!c.dates.length) {
      wrap.style.display = 'none';
      empty.style.display = 'block';
      caption.innerHTML = '';
      return;
    }
    wrap.style.display = 'block';
    empty.style.display = 'none';
    caption.innerHTML = wellnessTrendPill(c.trend);

    const datasets = [
      {
        type: 'line',
        label: 'HRV',
        data: c.dates.map((d, i) => ({ x: d, y: c.hrv[i] })),
        borderColor: 'rgba(74,144,217,0.5)',
        backgroundColor: 'rgba(74,144,217,0.5)',
        pointRadius: 2,
        borderWidth: 0,
        showLine: false,
        spanGaps: false,
        yAxisID: 'yHrv',
      },
      {
        type: 'line',
        label: 'HRV (moy. 7j)',
        data: c.dates.map((d, i) => ({ x: d, y: c.hrvRoll7[i] })),
        borderColor: '#4a90d9',
        borderWidth: 3,
        pointRadius: 0,
        spanGaps: true,
        yAxisID: 'yHrv',
      },
      {
        type: 'line',
        label: 'FC repos',
        data: c.dates.map((d, i) => ({ x: d, y: c.rhr[i] })),
        borderColor: 'rgba(239,87,87,0.5)',
        backgroundColor: 'rgba(239,87,87,0.5)',
        pointRadius: 2,
        borderWidth: 0,
        showLine: false,
        spanGaps: false,
        yAxisID: 'yRhr',
      },
      {
        type: 'line',
        label: 'FC repos (moy. 7j)',
        data: c.dates.map((d, i) => ({ x: d, y: c.rhrRoll7[i] })),
        borderColor: '#ef5757',
        borderWidth: 3,
        pointRadius: 0,
        spanGaps: true,
        yAxisID: 'yRhr',
      },
    ];

    charts.wellness = new Chart(document.getElementById('chart-wellness').getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: '#d4d4d8' } } },
        scales: {
          x: baseTimeScale(),
          yHrv: { position: 'left', title: { display: true, text: 'HRV (ms)', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          yRhr: { position: 'right', title: { display: true, text: 'FC repos (bpm)', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { drawOnChartArea: false }, afterFit(s) { s.width = 70; } },
        },
      },
    });
  }

  // ------------------------------------------------------------
  // Graphique 4 — ACWR
  // ------------------------------------------------------------
  function renderAcwrChart(data) {
    destroyChart('acwr');
    const el = document.getElementById('chart-acwr');
    const c = data.acwrChart;

    // Zone verte étendue à toutes les semaines (historique + prévisionnel)
    const allBandWeeks = [...new Set([...c.weeks, ...c.forecast.weeks])].sort();
    const bandBottom = allBandWeeks.length
      ? { type: 'line', label: '', data: allBandWeeks.map((w) => ({ x: w, y: 1.0 })), borderColor: '#666', borderDash: [4, 4], borderWidth: 1, pointRadius: 0, order: 10 }
      : null;
    const bandTop = allBandWeeks.length
      ? {
          type: 'line',
          label: 'Zone 1,0 – 1,3',
          data: allBandWeeks.map((w) => ({ x: w, y: 1.3 })),
          borderColor: '#666',
          borderDash: [4, 4],
          borderWidth: 1,
          pointRadius: 0,
          backgroundColor: 'rgba(53,196,111,0.12)',
          fill: '-1',
          order: 10,
        }
      : null;

    const datasets = [];

    const wl = c.weeklyLoad || { weeks: [], real: [], planned: [], plannedTotal: [], currentWeek: null };
    // Échelle des barres réduite (axe étiré) pour qu'elles restent en arrière-plan sans écraser la ligne ACWR.
    const maxStack = wl.weeks.length ? Math.max(...wl.weeks.map((w, i) => (wl.real[i] || 0) + (wl.planned[i] || 0))) : 0;
    if (wl.weeks.length) {
      datasets.push({
        type: 'bar',
        label: 'Charge réelle',
        data: wl.weeks.map((w, i) => ({ x: w, y: wl.real[i] })),
        backgroundColor: 'rgba(53,196,111,0.55)',
        stack: 'weeklyLoad',
        yAxisID: 'yLoad',
        order: -1,
      });
      datasets.push({
        type: 'bar',
        label: 'Charge planifiée',
        data: wl.weeks.map((w, i) => ({ x: w, y: wl.planned[i] })),
        backgroundColor: 'rgba(245,166,35,0.45)',
        stack: 'weeklyLoad',
        yAxisID: 'yLoad',
        order: -1,
      });
    }

    if (bandBottom) datasets.push(bandBottom);
    if (bandTop) datasets.push(bandTop);

    datasets.push({
      type: 'line',
      label: 'ACWR',
      data: c.weeks.map((w, i) => ({ x: w, y: c.acwr[i] })),
      borderColor: '#4a90d9',
      borderWidth: 3,
      pointRadius: 3,
      spanGaps: true,
      yAxisID: 'y',
    });

    if (c.forecast.weeks.length) {
      datasets.push({
        type: 'line',
        label: 'ACWR prévisionnel',
        data: c.forecast.weeks.map((w, i) => ({ x: w, y: c.forecast.acwr[i] })),
        borderColor: '#f5a623',
        borderDash: [6, 4],
        borderWidth: 2,
        pointStyle: 'circle',
        pointRadius: 5,
        pointBackgroundColor: 'transparent',
        spanGaps: true,
      });
    }

    if (c.raceMarkers.length) {
      datasets.push({
        type: 'scatter',
        label: 'Course',
        data: c.raceMarkers.map((r) => ({ x: r.week, y: r.acwr, name: r.name })),
        backgroundColor: '#ef5757',
        borderColor: '#ef5757',
        pointStyle: 'star',
        pointRadius: 9,
      });
    }

    charts.acwr = new Chart(el.getContext('2d'), {
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: '#d4d4d8', filter: (item) => item.text !== '' } },
          noteLines: { notes: data.notes || [] },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                if (ctx.dataset.label === 'Course') return `Course : ${ctx.raw.name} (ACWR ${ctx.raw.y.toFixed(2)})`;
                if (ctx.dataset.label === 'Charge réelle' || ctx.dataset.label === 'Charge planifiée') {
                  return `${ctx.dataset.label} : ${Math.round(ctx.raw.y || 0)}`;
                }
                return `${ctx.dataset.label} : ${ctx.raw.y != null ? ctx.raw.y.toFixed(2) : '—'}`;
              },
              // Sur la semaine en cours, détaille planifié total / restant / projeté pour suivre
              // en direct si la trajectoire réelle reste alignée avec ce qui était prévu.
              afterBody: (items) => {
                const it = items[0];
                if (!it || (it.dataset.label !== 'Charge réelle' && it.dataset.label !== 'Charge planifiée')) return [];
                const week = it.raw.x;
                if (!wl.currentWeek || week !== wl.currentWeek) return [];
                const idx = wl.weeks.indexOf(week);
                if (idx === -1) return [];
                const real = wl.real[idx] || 0;
                const remaining = wl.planned[idx] || 0;
                const total = (wl.plannedTotal && wl.plannedTotal[idx]) || 0;
                const projected = real + remaining;
                return [
                  '',
                  `Charge planifiée totale (semaine) : ${Math.round(total)}`,
                  `Charge planifiée restante : ${Math.round(remaining)}`,
                  `Charge projetée (restante + réelle) : ${Math.round(projected)}`,
                ];
              },
            },
          },
        },
        scales: {
          x: baseTimeScale({ time: { unit: 'week', tooltipFormat: 'dd/MM/yyyy' } }),
          y: { title: { display: true, text: 'ACWR', color: '#8b8d98' }, ticks: { color: '#8b8d98' }, grid: { color: 'rgba(255,255,255,0.06)' }, afterFit(s) { s.width = 70; } },
          yLoad: {
            stacked: true,
            position: 'right',
            beginAtZero: true,
            max: maxStack > 0 ? maxStack * 3 : undefined,
            title: { display: true, text: 'Charge Foster / semaine', color: '#8b8d98' },
            ticks: { color: '#8b8d98' },
            grid: { drawOnChartArea: false },
            afterFit(s) { s.width = 70; },
          },
        },
      },
    });
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function chronicLoadCaption(c) {
    if (c.currentChronicLoad == null) return '';
    return `<span class="pill pill-green">Charge chronique ${Math.round(c.currentChronicLoad)}</span>`;
  }

  // ------------------------------------------------------------
  // Comparateur de périodes (2 à CMP_MAX_PERIODS), filtrable par sport, en camemberts ou en courbes.
  // Volumes (km, D+, kJ, temps) : répartition par sport. Zones (FC, travail) : répartition par palier.
  // Évolution : chaque période par rapport à la précédente. % affiché : part dans la période.
  // ------------------------------------------------------------
  const CMP_STORAGE_KEY = 'dash.compare';
  const CMP_MAX_PERIODS = 8;
  const CMP_METRICS = [
    { key: 'km', label: 'Km', kind: 'sport', fmt: (v) => `${v.toFixed(v >= 100 ? 0 : 1)} km` },
    { key: 'dplus', label: 'D+', kind: 'sport', fmt: (v) => `${Math.round(v)} m` },
    { key: 'kj', label: 'kJ', kind: 'sport', fmt: (v) => `${Math.round(v)} kJ` },
    { key: 'hours', label: 'Temps', kind: 'sport', fmt: (v) => fmtHours(v) },
    { key: 'hrZones', label: 'Temps en zone FC', kind: 'zone', fmt: (v) => fmtHours(v / 60) },
    { key: 'workZones', label: 'Temps en zone de travail', kind: 'zone', fmt: (v) => fmtHours(v / 60) },
  ];
  const CMP_DEFAULT_METRICS = ['km', 'dplus', 'hours', 'hrZones'];
  const SPORT_COLORS = { 'Run / Trail': '#FF6B35', Ride: '#4A90D9' };
  const EXTRA_SPORT_COLORS = ['#35c46f', '#a78bfa', '#eab308', '#ec4899', '#14b8a6', '#94a3b8', '#f97316', '#0ea5e9'];
  const PERIOD_COLORS = ['#94a3b8', '#ff6b35', '#60a5fa', '#35c46f', '#a78bfa', '#eab308', '#ec4899', '#14b8a6'];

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

  const cmpState = (() => {
    const today = isoDate(new Date());
    // Par défaut : 28 jours précédents (P1) puis 28 derniers jours (P2).
    const def = {
      periods: [{ start: addDays(today, -55), end: addDays(today, -28) }, { start: addDays(today, -27), end: today }],
      metrics: CMP_DEFAULT_METRICS,
      sports: null,
      mode: 'pie',
    };
    try {
      const saved = JSON.parse(localStorage.getItem(CMP_STORAGE_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        // Ancien format à 2 périodes (aStart/aEnd/bStart/bEnd).
        if (!Array.isArray(saved.periods) && saved.aStart) {
          saved.periods = [{ start: saved.aStart, end: saved.aEnd }, { start: saved.bStart, end: saved.bEnd }];
        }
        const out = { ...def, ...saved };
        if (!Array.isArray(out.periods) || out.periods.length < 2) out.periods = def.periods;
        out.periods = out.periods.slice(0, CMP_MAX_PERIODS).map((p) => ({ start: p.start || '', end: p.end || '' }));
        return out;
      }
    } catch (e) { /* ignore */ }
    return def;
  })();

  function saveCmpState() {
    const { periods, metrics, sports, mode } = cmpState;
    localStorage.setItem(CMP_STORAGE_KEY, JSON.stringify({ periods, metrics, sports, mode }));
  }

  const periodColor = (i) => PERIOD_COLORS[i % PERIOD_COLORS.length];
  const periodTag = (i) => `<span class="cmp-tag" style="--tag-color:${periodColor(i)}">P${i + 1}</span>`;

  function renderCompareCard() {
    return `
      <div class="card" id="compare-card">
        <div class="cmp-head">
          <h3 class="card-title">Comparateur de périodes</h3>
          <button type="button" class="btn-ghost" id="cmpModeBtn"></button>
        </div>
        <div class="cmp-periods" id="cmp-periods"></div>
        <div class="cmp-actions">
          <button type="button" class="btn-ghost" id="cmpAddBtn">+ Ajouter une période</button>
          <button type="button" id="cmpRunBtn">Comparer</button>
          <span class="caption" id="cmp-hint" style="display:none;">Périodes modifiées : clique sur « Comparer » pour mettre à jour.</span>
        </div>
        <div class="cmp-filter-label">Données</div>
        <div class="checkbox-group" id="cmp-metrics"></div>
        <div class="cmp-filter-label">Sports</div>
        <div class="checkbox-group" id="cmp-sports"></div>
        <div id="cmp-results"></div>
      </div>`;
  }

  /** Relit les dates saisies dans l'état (avant ajout / suppression / calcul). */
  function readPeriodInputs() {
    cmpState.periods = cmpState.periods.map((p, i) => {
      const s = document.getElementById(`cmpStart${i}`);
      const e = document.getElementById(`cmpEnd${i}`);
      return { start: s ? s.value : p.start, end: e ? e.value : p.end };
    });
  }

  function renderPeriodInputs() {
    const el = document.getElementById('cmp-periods');
    if (!el) return;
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
        cmpState.periods.splice(idx, 1);
        if (cmpData) cmpData.periods.splice(idx, 1); // le résultat déjà calculé reste valable sans elle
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

  function updateModeButton() {
    const btn = document.getElementById('cmpModeBtn');
    if (btn) btn.textContent = cmpState.mode === 'line' ? 'Voir en camemberts' : 'Voir en courbes';
  }

  function renderCompareResults() {
    const out = document.getElementById('cmp-results');
    if (!out || !cmpData) return;
    Object.keys(charts).filter((k) => k.startsWith('cmp-')).forEach(destroyChart);
    updateModeButton();

    const allSports = cmpSports(cmpData);
    const sportsEl = document.getElementById('cmp-sports');
    if (!allSports.length) {
      sportsEl.innerHTML = '';
      out.innerHTML = '<p class="alert alert-info">Aucune activité sur ces périodes.</p>';
      return;
    }
    const prevSports = cmpState.sports ? new Set(cmpState.sports) : null;
    const selected = renderSportFilters(sportsEl, allSports, prevSports, (sel) => {
      cmpState.sports = [...sel];
      saveCmpState();
      renderCompareResults();
    });
    const sports = allSports.filter((sp) => selected.has(sp));
    const colors = sportColorMap(allSports);
    const metrics = CMP_METRICS.filter((m) => cmpState.metrics.includes(m.key));
    if (!metrics.length) {
      out.innerHTML = '<p class="caption">Sélectionne au moins une donnée à comparer.</p>';
      return;
    }

    const periods = cmpData.periods;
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
    out.innerHTML = `
      ${isLine ? `<div class="cmp-legend">${legend}</div>` : ''}
      <div class="cmp-grid ${!isLine && periods.length > 2 ? 'cmp-grid-wide' : ''}">${blocks.map((b) => b.html).join('')}</div>
      <p class="caption">Évolution = chaque période par rapport à la précédente ; % = part dans le total de la période. Temps en zone FC : zones FC Intervals.icu regroupées (Z1 / Z2-Z3 / Z4 / Z5-Z7). Temps en zone de travail : allure pour la CAP, puissance pour le vélo (mêmes paliers que « Travail par zone »). « Autre (sans zone) » = temps des séances sans FC, sans allure / puissance exploitable ou d'un sport sans zone de travail (muscu, rando…) : les totaux de temps sont ainsi identiques d'une donnée à l'autre.</p>`;

    blocks.forEach(({ m, slicesByPeriod, totals }) => (isLine ? drawCompareLine(m, slicesByPeriod, totals, periods) : drawComparePies(m, slicesByPeriod, totals)));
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
    try {
      const base = currentParams();
      const qs = new URLSearchParams({ athleteId: base.athleteId, periods: cmpState.periods.map((p) => `${p.start}_${p.end}`).join(',') });
      if (base.token) qs.set('token', base.token);
      const res = await fetch(`/api/dashboard/compare?${qs}`);
      const body = await res.json().catch(() => ({ error: 'Erreur inconnue' }));
      if (seq !== cmpSeq) return;
      if (!res.ok) throw new Error(body.error || 'Erreur inconnue');
      cmpData = body;
      renderCompareResults();
      updateCmpHint();
    } catch (e) {
      if (seq !== cmpSeq) return;
      out.innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
    } finally {
      if (seq === cmpSeq) out.classList.remove('is-loading');
    }
  }

  function setupCompare() {
    const btn = document.getElementById('cmpRunBtn');
    if (!btn) return;
    cmpData = null; // nouvel athlète / nouveau rendu : données recalculées
    btn.addEventListener('click', runCompare);
    document.getElementById('cmpAddBtn').addEventListener('click', addPeriod);
    document.getElementById('cmpModeBtn').addEventListener('click', () => {
      cmpState.mode = cmpState.mode === 'line' ? 'pie' : 'line';
      saveCmpState();
      updateModeButton();
      renderCompareResults();
    });
    updateModeButton();
    renderPeriodInputs();
    renderCompareMetricFilters();
    // Calcul lancé seulement au clic sur « Comparer » (requêtes Intervals.icu coûteuses).
    document.getElementById('cmp-results').innerHTML = '<p class="caption">Choisis les périodes puis clique sur « Comparer ».</p>';
    document.getElementById('cmp-periods').addEventListener('change', updateCmpHint);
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

    els.content.innerHTML = `
      ${renderKpis(data)}

      <div class="grid-2">
        <div class="card">
          <h3 class="card-title">ACWR — Acute:Chronic Workload Ratio</h3>
          <div class="chart-wrap"><canvas id="chart-acwr"></canvas></div>
          <p class="caption">${chronicLoadCaption(data.acwrChart)}</p>
        </div>
        <div class="card">
          <h3 class="card-title">ACWR journalier — 7 jours glissants / 28 jours précédents</h3>
          ${renderDailyAcwrWidget(data)}
          <div class="chart-wrap"><canvas id="chart-daily-acwr"></canvas></div>
          <p class="alert alert-info" id="daily-acwr-empty" style="display:none;">Pas assez d'historique : l'ACWR journalier nécessite 35 jours d'activités (7 + 28).</p>
          <p class="caption">Pointillés = projection à partir des séances planifiées restantes.</p>
        </div>
      </div>


      <div class="grid-2">
        <div class="card">
          <h3 class="card-title">TRIMP hebdomadaire</h3>
          <div class="chart-wrap"><canvas id="chart-trimp"></canvas></div>
          <p class="caption">2e mesure de charge, en complément du Foster/sRPE. Barres claires = TRIMP planifié estimé (pas de FC prévisionnelle réelle).</p>
        </div>
        <div class="card">
          <h3 class="card-title">HRV et FC de repos quotidiennes</h3>
          <div class="chart-wrap" id="wellness-wrap"><canvas id="chart-wellness"></canvas></div>
          <p class="alert alert-info" id="wellness-empty" style="display:none;">Aucune donnée HRV / FC de repos disponible sur la période sélectionnée (nécessite un capteur synchronisé sur Intervals.icu).</p>
          <p class="caption" id="wellness-caption"></p>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h3 class="card-title">CAP — Km, D+ et heures hebdomadaires</h3>
          <div class="checkbox-group" id="cap-toggles"></div>
          <div class="chart-wrap"><canvas id="chart-cap"></canvas></div>
          <p class="alert alert-info" id="cap-empty" style="display:none;">Aucune activité CAP sur la période sélectionnée.</p>
        </div>
        <div class="card">
          <h3 class="card-title">Vélo — Km, D+, heures et kJ hebdomadaires</h3>
          <div class="checkbox-group" id="bike-toggles"></div>
          <div class="chart-wrap"><canvas id="chart-bike"></canvas></div>
          <p class="alert alert-info" id="bike-empty" style="display:none;">Aucune activité vélo sur la période sélectionnée.</p>
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">Temps hebdomadaire dans les zones FC</h3>
        <div class="checkbox-group" id="hrzone-filters"></div>
        <div class="chart-wrap" id="hrzone-wrap"><canvas id="chart-hrzone"></canvas></div>
        <p class="alert alert-info" id="hrzone-empty" style="display:none;">Aucune donnée de zones FC sur la période sélectionnée.</p>
        <p class="caption" id="hrzone-caption"></p>
      </div>

      <div class="card" id="combined-card">
        <div class="card-head">
          <h3 class="card-title">Travail par zone — CAP (allure) + Vélo (puissance)</h3>
        </div>
        <div class="checkbox-group" id="combined-filters"></div>
        <div class="subfilters" id="combined-subfilters"></div>
        <div class="chart-wrap" id="combined-wrap"><canvas id="chart-combined"></canvas></div>
        <p class="alert alert-info" id="combined-empty" style="display:none;">Aucune donnée d'allure CAP ni de puissance vélo sur la période sélectionnée.</p>
        <p class="caption" id="combined-caption"></p>
      </div>

      <div class="card">
        <h3 class="card-title">Efficiency Factor hebdomadaire</h3>
        <div class="chart-wrap"><canvas id="chart-ef"></canvas></div>
        <p class="caption">Vélo : puissance normalisée / FC moyenne (axe gauche). CAP : VAP / FC moyenne (axe droit). Une hausse à intensité comparable traduit une meilleure efficacité aérobie.</p>
      </div>

      ${renderCompareCard()}

      <hr class="sep" />
      <p class="caption">Foster = icu_rpe × moving_time (minutes).</p>
    `;

    // Graphiques dessinés quand leur carte approche de l'écran (et non tous d'un coup) : sur
    // téléphone, seuls les premiers sont calculés au chargement.
    lazyRender('chart-acwr', () => renderAcwrChart(data));
    lazyRender('chart-daily-acwr', () => renderDailyAcwrChart(data));
    lazyRender('chart-trimp', () => renderTrimpChart(data));
    lazyRender('chart-wellness', () => renderWellnessChart(data));
    lazyRender('chart-cap', () => renderCapChart(data));
    lazyRender('chart-bike', () => renderBikeChart(data));
    lazyRender('chart-hrzone', () => renderHrZoneChart(data));
    lazyRender('chart-combined', () => renderCombinedZoneChart(data));
    lazyRender('chart-ef', () => renderEfficiencyChart(data));
    setupCompare();

    if (els.toggleNotesBtn) {
      notesCount = data.notes ? data.notes.length : 0;
      els.toggleNotesBtn.style.display = notesCount ? '' : 'none';
      if (!notesCount) showNotes = false;
      els.toggleNotesBtn.textContent = `${showNotes ? 'Masquer les notes' : 'Afficher les notes'} (${notesCount})`;
    }
  }

  // Démarrage
  if (boot.data) {
    render(boot.data, true);
  } else {
    els.content.innerHTML = '<div class="alert alert-info">Chargement…</div>';
    fetchData(currentParams())
      .then((d) => render(d, true))
      .catch((e) => (els.content.innerHTML = `<div class="alert alert-error">${e.message}</div>`));
  }
})();
