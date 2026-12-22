/* global Chart */
// Thème commun Chart.js (dashboard + calendrier) : typo, couleurs, légendes et infobulles.
// Mode clair / sombre : <html data-theme="light|dark"> (posé dans head.ejs avant l'affichage).
// Les graphiques sont écrits avec des couleurs neutres "sombres" ; en mode clair, elles sont
// remplacées à la création de chaque graphique (et à chaque bascule) par leur équivalent clair.
(function () {
  const DARK_TO_LIGHT = {
    '#8b8d98': '#5b5d68',
    'rgba(255,255,255,0.06)': 'rgba(0,0,0,0.07)',
    '#9aa7c2': '#55607a',
    '#2a3348': '#e3e6ed',
    '#d4d4d8': '#3f3f46',
    '#fafafa': '#18181b',
    'rgba(24,24,27,0.96)': 'rgba(255,255,255,0.97)',
    'rgba(255,255,255,0.1)': 'rgba(0,0,0,0.12)',
  };
  // Palette CAP (style « wearable ») : les couleurs historiques des graphiques, écrites en dur dans
  // dashboard.js / planning.js, sont remplacées à la création de chaque graphique.
  const PALETTE = {
    '#ff6b35': '#ff8a3d', // course à pied
    '#4a90d9': '#7c6cff', '#60a5fa': '#7c6cff', '#1f77b4': '#7c6cff', // vélo
    '#3b82f6': '#19b3ff', '#0ea5e9': '#19b3ff', // EF / zone 1-2, lignes principales
    '#35c46f': '#1fe074', '#f5a623': '#ffd23f', '#eab308': '#ffd23f', '#f59e0b': '#ffb020',
    '#ef5757': '#ff3b5c', '#ef4444': '#ff3b5c',
    '#94a3b8': '#7f8c96',
    'rgba(53,196,111,0.45)': 'rgba(31,224,116,0.45)', 'rgba(53,196,111,0.55)': 'rgba(31,224,116,0.55)',
    'rgba(53,196,111,0.12)': 'rgba(31,224,116,0.10)', 'rgba(74,144,217,0.5)': 'rgba(124,108,255,0.5)',
  };
  const LIGHT_TO_DARK = Object.fromEntries(Object.entries(DARK_TO_LIGHT).map(([k, v]) => [v, k]));

  const isLight = () => document.documentElement.getAttribute('data-theme') === 'light';
  /** Choisit une couleur selon le thème (pour les plugins qui dessinent eux-mêmes sur le canvas). */
  const pick = (dark, light) => (isLight() ? light : dark);

  /** Remplace récursivement les couleurs connues d'un objet d'options (fonctions et objets non "plats" ignorés). */
  function remap(obj, map, seen = new Set()) {
    if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
    seen.add(obj);
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'string') {
        const key = v.replace(/\s+/g, '').toLowerCase();
        if (map[key]) obj[k] = map[key];
      } else if (v && typeof v === 'object' && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
        remap(v, map, seen);
      }
    }
  }

  window.ChartTheme = { isLight, pick };

  if (!window.Chart) return;
  const d = Chart.defaults;
  d.font.family = '"Barlow", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const DISPLAY_FONT = '"Barlow Condensed", "Inter", sans-serif';
  d.font.size = 12;
  d.color = '#8b8d98';
  d.borderColor = 'rgba(255,255,255,0.06)';
  d.plugins.legend.display = false;
  d.plugins.legend.labels.usePointStyle = true;
  d.plugins.legend.labels.pointStyle = 'circle';
  d.plugins.legend.labels.boxWidth = 7;
  d.plugins.legend.labels.boxHeight = 7;
  d.plugins.legend.labels.padding = 14;
  Object.assign(d.plugins.tooltip, {
    backgroundColor: 'rgba(24,24,27,0.96)',
    borderColor: 'rgba(255,255,255,0.1)',
    borderWidth: 1,
    titleColor: '#fafafa',
    bodyColor: '#d4d4d8',
    footerColor: '#fafafa',
    padding: 10,
    cornerRadius: 8,
    boxPadding: 4,
    usePointStyle: true,
    titleFont: { weight: '700', family: DISPLAY_FONT, size: 14 },
  });
  // Axes de dates en français (l'adaptateur date-fns n'embarque que l'anglais) : « 28 juin »,
  // avec l'année sur la première graduation de chaque nouvelle année.
  const dayFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
  const yearOf = (t) => new Date(t.value).getFullYear();
  d.scales.time.ticks.callback = (value, i, ticks) => {
    const newYear = i > 0 && ticks[i - 1] && yearOf(ticks[i]) !== yearOf(ticks[i - 1]);
    return dayFmt.format(new Date(value)) + (newYear ? ` ${yearOf(ticks[i])}` : '');
  };
  d.elements.bar.borderRadius = 3;
  d.elements.line.borderWidth = 2;

  // Petit écran : légendes et graduations compactes, titres d'axes masqués.
  const isMobile = () => window.matchMedia && window.matchMedia('(max-width: 600px)').matches;
  if (isMobile()) {
    // Téléphone : pas d'animation d'apparition et rendu plafonné à 2× (au lieu de 3× sur iPhone) :
    // dessin nettement plus rapide, sans différence visible à cette taille d'écran.
    d.animation = false;
    d.devicePixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    d.font.size = 10;
    Object.assign(d.plugins.legend.labels, { boxWidth: 6, boxHeight: 6, padding: 7, font: { size: 10 } });
    d.plugins.tooltip.padding = 7;
    d.plugins.tooltip.bodyFont = { size: 11 };
    d.plugins.tooltip.titleFont = { weight: '600', size: 11 };
  }
  function compactForMobile(options) {
    if (!options) return;
    const legend = options.plugins && options.plugins.legend;
    if (legend && legend.labels) {
      legend.labels.padding = Math.min(legend.labels.padding ?? 7, 7);
      legend.labels.boxWidth = Math.min(legend.labels.boxWidth ?? 6, 6);
      legend.labels.boxHeight = Math.min(legend.labels.boxHeight ?? 6, 6);
      legend.labels.font = Object.assign({}, legend.labels.font, { size: 10 });
    }
    Object.entries(options.scales || {}).forEach(([key, sc]) => {
      if (!sc || typeof sc !== 'object') return;
      if (sc.title) sc.title.display = false;
      sc.ticks = sc.ticks || {};
      sc.ticks.font = Object.assign({}, sc.ticks.font, { size: 10 });
      if (sc.ticks.maxTicksLimit == null) sc.ticks.maxTicksLimit = 6;
      sc.ticks.maxRotation = 0;
      // Axes verticaux : la largeur fixe de 70 px (alignement des graphiques sur ordinateur) écrasait la
      // zone de tracé sur iPhone. Largeur compacte : celle des graduations, entre 28 et 40 px.
      if (typeof sc.afterFit === 'function' && sc.axis !== 'x' && !/^x/.test(key)) {
        sc.afterFit = (scale) => { scale.width = Math.min(Math.max(scale.width, 28), 40); };
      }
      sc.ticks.padding = Math.min(sc.ticks.padding ?? 4, 4);
      // Graduations verticales compactes : 17 820 -> 17,8k, pour tenir dans l'axe étroit.
      if (!/^x/.test(key) && sc.type !== 'time' && sc.type !== 'category') {
        const orig = sc.ticks.callback;
        sc.ticks.callback = function (v, i, ticks) {
          const n = Number(v);
          if (Number.isFinite(n) && Math.abs(n) >= 1000) return `${Math.round(n / 100) / 10}k`.replace('.', ',');
          if (orig) return orig.call(this, v, i, ticks);
          return Number.isFinite(n) ? String(Math.round(n * 100) / 100).replace('.', ',') : v;
        };
      }
    });
    // Marges internes réduites : le graphique occupe toute la largeur de la carte.
    // La marge du haut reste quand un graphique la demande (numéros écrits au-dessus du tracé).
    const top = (options.layout && options.layout.padding && options.layout.padding.top) || 0;
    options.layout = Object.assign({}, options.layout, { padding: { top } });
  }

  function applyDefaults(map) {
    for (const k of ['color', 'borderColor']) {
      const key = String(d[k]).replace(/\s+/g, '').toLowerCase();
      if (map[key]) d[k] = map[key];
    }
    remap(d.plugins.tooltip, map);
  }
  if (isLight()) applyDefaults(DARK_TO_LIGHT);

  // Chaque nouveau graphique prend les couleurs du thème courant.
  Chart.register({
    id: 'themeColors',
    beforeInit(chart) {
      // Aucune légende sur les graphiques : couleurs et infobulles suffisent.
      const opts = chart.config.options || (chart.config.options = {});
      opts.plugins = opts.plugins || {};
      opts.plugins.legend = Object.assign({}, opts.plugins.legend, { display: false });
      remap(chart.config.data, PALETTE);
      remap(opts, PALETTE);
      // Titres d'axes en capitales condensées, comme le reste de l'appli.
      Object.values(opts.scales || {}).forEach((sc) => {
        if (sc && sc.title) sc.title.font = Object.assign({ family: DISPLAY_FONT, weight: '600', size: 13 }, sc.title.font);
      });
      if (isMobile()) compactForMobile(opts);
      if (isLight()) remap(chart.config.options, DARK_TO_LIGHT);
    },
  });

  /** Bascule clair / sombre : mémorise le choix et recolore les graphiques déjà affichés. */
  window.ChartTheme.setTheme = function (theme) {
    const light = theme === 'light';
    if (light === isLight()) return;
    document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark');
    try { localStorage.setItem('theme', light ? 'light' : 'dark'); } catch (e) { /* ignore */ }
    const map = light ? DARK_TO_LIGHT : LIGHT_TO_DARK;
    applyDefaults(map);
    Object.values(Chart.instances || {}).forEach((chart) => {
      remap(chart.config.options, map);
      chart.update('none');
    });
  };
})();
