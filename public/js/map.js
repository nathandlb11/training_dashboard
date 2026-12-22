/* global L */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const athleteId = (window.__MAP_BOOTSTRAP__ || {}).athleteId || '0';
  const escHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const BATCH = 20;
  const MAX_ATTEMPTS = 4;
  const PRIVACY_M = 300;
  const PASS_ALPHA = 0.2; // opacité d'un passage : elle s'accumule, puis est traduite en couleur
  const SPORTS = ['ride', 'run', 'trail']; // ordre de dessin (le dernier est au-dessus)
  const SPORT_LABEL = { ride: 'Vélo', run: 'Course', trail: 'Trail' };

  let activities = []; // { id, sport, name, date, km, track? }
  let shown = []; // activités filtrées

  // ── Décodage des traces ──────────────────────────────────────
  // Points en coordonnées Mercator normalisées (0..1) : la position à l'écran n'est plus qu'une
  // multiplication, quel que soit le zoom.
  function decodeSegment(str) {
    const pts = [];
    let i = 0;
    let lat = 0;
    let lng = 0;
    let dist = 0;
    let prev = null;
    const read = () => {
      let shift = 0;
      let v = 0;
      let b;
      do {
        b = str.charCodeAt(i++) - 63;
        v |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      return v & 1 ? ~(v >> 1) : v >> 1;
    };
    while (i < str.length) {
      lat += read();
      lng += read();
      const la = lat / 1e5;
      const lo = lng / 1e5;
      const rad = (la * Math.PI) / 180;
      if (prev) dist += Math.hypot((la - prev[0]) * 111320, (lo - prev[1]) * 111320 * Math.cos(rad));
      prev = [la, lo];
      pts.push({ x: lo / 360 + 0.5, y: 0.5 - Math.log(Math.tan(Math.PI / 4 + rad / 2)) / (2 * Math.PI), d: dist });
    }
    return pts;
  }

  /** Garde la partie d'un segment comprise entre les distances `from` et `to` (extrémités interpolées). */
  function cut(pts, from, to) {
    const out = [];
    const at = (a, b, d) => {
      const t = (d - a.d) / (b.d - a.d);
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, d };
    };
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const q = pts[i - 1];
      if (q && q.d < from && p.d > from) out.push(at(q, p, from));
      if (p.d >= from && p.d <= to) out.push(p);
      if (q && q.d < to && p.d > to) out.push(at(q, p, to));
    }
    return out.length > 1 ? out : [];
  }

  function pack(segments) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    const lines = segments.filter((s) => s.length > 1).map((s) => {
      const xy = new Float64Array(s.length * 2);
      s.forEach((p, i) => {
        xy[2 * i] = p.x;
        xy[2 * i + 1] = p.y;
        box[0] = Math.min(box[0], p.x);
        box[1] = Math.min(box[1], p.y);
        box[2] = Math.max(box[2], p.x);
        box[3] = Math.max(box[3], p.y);
      });
      return xy;
    });
    return { lines, box };
  }

  function decodeTrack(str) {
    const segs = str ? str.split(' ').map(decodeSegment) : [];
    const full = pack(segs);
    let offset = 0;
    const total = segs.reduce((sum, s) => sum + (s.length ? s[s.length - 1].d : 0), 0);
    const trimmed = segs.map((s) => {
      const r = cut(s, PRIVACY_M - offset, total - PRIVACY_M - offset);
      offset += s.length ? s[s.length - 1].d : 0;
      return r;
    });
    return { full, trimmed: pack(trimmed) };
  }

  // ── Couleurs : une teinte par sport, plus intense avec le nombre de passages ──
  // Sur l'imagerie satellite (sombre), les couleurs du thème sombre ressortent mieux, quel que soit le thème.
  const isLight = () => document.documentElement.getAttribute('data-theme') === 'light' && basemap === 'plan';
  const RAMPS = {
    dark: { ride: ['#7c6cff', '#e6e2ff'], run: ['#ff8a3d', '#ffe6d5'], trail: ['#199e70', '#cffbe8'] },
    light: { ride: ['#6a58f0', '#1f1466'], run: ['#e0661a', '#6b2a00'], trail: ['#1baf7a', '#003d28'] },
  };
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const luts = {};
  function lutFor(sport) {
    const theme = isLight() ? 'light' : 'dark';
    const key = theme + sport;
    if (luts[key]) return luts[key];
    const [from, to] = RAMPS[theme][sport].map(rgb);
    const lut = new Uint8ClampedArray(256 * 4);
    const one = PASS_ALPHA * 255;
    for (let a = 1; a < 256; a++) {
      const t = Math.max(0, (a - one) / (255 - one)); // 0 = un seul passage
      for (let c = 0; c < 3; c++) lut[a * 4 + c] = from[c] + (to[c] - from[c]) * t;
      lut[a * 4 + 3] = a < one ? (a / one) * 190 : 190 + 65 * Math.min(1, t * 2); // a < one : bord lissé du trait
    }
    return (luts[key] = new Uint32Array(lut.buffer));
  }

  // ── Calque heatmap ───────────────────────────────────────────
  const visibleTrack = (a) => (a.track ? ($('mapPrivacy').checked ? a.track.trimmed : a.track.full) : null);

  const HeatLayer = L.Layer.extend({
    onAdd(map) {
      this._map = map;
      this._canvas = L.DomUtil.create('canvas', 'leaflet-zoom-hide', map.getPanes().overlayPane);
      this._canvas.style.pointerEvents = 'none';
      this._buffer = document.createElement('canvas');
      map.on('moveend resize', this.draw, this);
      this.draw();
    },
    onRemove(map) {
      map.off('moveend resize', this.draw, this);
      this._canvas.remove();
    },
    /** Regroupe les demandes de dessin rapprochées (arrivée des traces par lots). */
    schedule() {
      if (this._timer) return;
      this._timer = setTimeout(() => { this._timer = null; this.draw(); }, 150);
    },
    draw() {
      const map = this._map;
      const view = map.getSize();
      if (!view.x || !view.y) return;
      const pad = view.multiplyBy(0.15).round(); // marge : pas de bord vide pendant un petit déplacement
      const size = view.add(pad.multiplyBy(2));
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(size.x * ratio);
      const h = Math.round(size.y * ratio);
      const topLeft = map.containerPointToLayerPoint(pad.multiplyBy(-1)).round();
      const origin = map.getPixelOrigin().add(topLeft);
      const zoom = map.getZoom();
      const scale = 256 * 2 ** zoom * ratio;
      const ox = origin.x * ratio;
      const oy = origin.y * ratio;

      for (const c of [this._canvas, this._buffer]) {
        c.width = w;
        c.height = h;
      }
      this._canvas.style.width = `${size.x}px`;
      this._canvas.style.height = `${size.y}px`;
      L.DomUtil.setPosition(this._canvas, topLeft);

      const out = this._canvas.getContext('2d');
      const ctx = this._buffer.getContext('2d', { willReadFrequently: true });
      ctx.lineWidth = Math.max(1.6, Math.min(4, 1.6 + (zoom - 9) * 0.35)) * ratio;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.strokeStyle = `rgba(0,0,0,${PASS_ALPHA})`;

      const tmp = document.createElement('canvas');
      tmp.width = w;
      tmp.height = h;
      for (const sport of SPORTS) {
        ctx.clearRect(0, 0, w, h);
        let any = false;
        for (const a of shown) {
          const t = a.sport === sport && visibleTrack(a);
          if (!t || !t.lines.length) continue;
          const b = t.box;
          if (b[2] * scale < ox || b[0] * scale > ox + w || b[3] * scale < oy || b[1] * scale > oy + h) continue;
          any = true;
          ctx.beginPath(); // un seul tracé par sortie : un aller-retour compte pour un passage
          for (const xy of t.lines) {
            let lx = xy[0] * scale - ox;
            let ly = xy[1] * scale - oy;
            ctx.moveTo(lx, ly);
            for (let i = 2; i < xy.length; i += 2) {
              const x = xy[i] * scale - ox;
              const y = xy[i + 1] * scale - oy;
              if (i < xy.length - 2 && Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) continue; // invisible à ce zoom
              ctx.lineTo(x, y);
              lx = x;
              ly = y;
            }
          }
          ctx.stroke();
        }
        if (!any) continue;
        const img = ctx.getImageData(0, 0, w, h);
        const px = new Uint32Array(img.data.buffer);
        const lut = lutFor(sport);
        for (let i = 0; i < px.length; i++) if (px[i]) px[i] = lut[px[i] >>> 24];
        tmp.getContext('2d').putImageData(img, 0, 0);
        out.drawImage(tmp, 0, 0);
      }
    },
  });

  // ── Carte ────────────────────────────────────────────────────
  const map = L.map('map', { minZoom: 3, maxZoom: 18 }).setView([46.6, 2.5], 6);
  // Plan : tuiles OpenStreetMap, atténuées / inversées en CSS selon le thème.
  // Satellite : imagerie Esri (monde entier) et noms de lieux par-dessus. Aucune clé nécessaire.
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const BASEMAPS = {
    plan: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }),
    satellite: L.layerGroup([
      L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, attribution: 'Imagerie &copy; Esri, Maxar, Earthstar Geographics' }),
      L.tileLayer(`${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, className: 'map-labels', opacity: 0.5 }),
    ]),
  };
  function setBasemap(name) {
    for (const [key, layer] of Object.entries(BASEMAPS)) {
      if (key === name) layer.addTo(map);
      else layer.remove();
    }
    document.querySelector('.map-page').classList.toggle('map-satellite', name === 'satellite');
    document.querySelectorAll('#basemapSwitch button').forEach((b) => {
      b.classList.toggle('active', b.dataset.base === name);
      b.setAttribute('aria-pressed', String(b.dataset.base === name));
    });
  }
  let basemap = 'plan';
  try { if (localStorage.getItem('mapBasemap') === 'satellite') basemap = 'satellite'; } catch (e) { /* stockage indisponible */ }
  setBasemap(basemap);
  const heat = new HeatLayer().addTo(map);
  new MutationObserver(() => heat.draw()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  $('basemapSwitch').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-base]');
    if (!btn || btn.dataset.base === basemap) return;
    basemap = btn.dataset.base;
    try { localStorage.setItem('mapBasemap', basemap); } catch (err) { /* idem */ }
    setBasemap(basemap);
    heat.draw();
  });

  // ── Cadrage ──────────────────────────────────────────────────
  let userMoved = false;
  for (const ev of ['mousedown', 'wheel', 'touchstart', 'keydown']) {
    map.getContainer().addEventListener(ev, () => { userMoved = true; }, { passive: true });
  }

  const unproject = (x, y) => [(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI, (x - 0.5) * 360];

  function fitTo(list) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const a of list) {
      const t = visibleTrack(a);
      if (!t || !t.lines.length) continue;
      b[0] = Math.min(b[0], t.box[0]);
      b[1] = Math.min(b[1], t.box[1]);
      b[2] = Math.max(b[2], t.box[2]);
      b[3] = Math.max(b[3], t.box[3]);
    }
    if (b[0] === Infinity) return;
    map.fitBounds([unproject(b[0], b[1]), unproject(b[2], b[3])], { ...framePadding([20, 20]), maxZoom: 15, animate: false });
  }

  /** Marges de cadrage : sur grand écran, le panneau et les boutons posés sur la carte ne cachent pas la zone cadrée. */
  function framePadding([x, y], top = y) {
    return window.matchMedia('(min-width: 1000px)').matches
      ? { paddingTopLeft: [412 + x, 64 + y], paddingBottomRight: [64 + x, 64 + y] }
      : { paddingTopLeft: [x, top], paddingBottomRight: [x, y] };
  }

  /** Sorties dont le centre tombe dans la zone (~30 km) la plus fréquentée. */
  function mainArea() {
    const CELL = 1 / 1024;
    const cells = new Map();
    for (const a of shown) {
      const t = visibleTrack(a);
      if (!t || !t.lines.length) continue;
      const key = `${Math.floor((t.box[0] + t.box[2]) / 2 / CELL)}:${Math.floor((t.box[1] + t.box[3]) / 2 / CELL)}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(a);
    }
    return [...cells.values()].sort((a, b) => b.length - a.length)[0] || [];
  }
  const button = (id, list) => $(id).addEventListener('click', () => { userMoved = true; fitTo(list()); });
  button('fitMain', mainArea);
  button('fitAll', () => shown);

  // ── Filtres ──────────────────────────────────────────────────
  let loading = true;
  let failedCount = 0;

  function applyFilters() {
    const sports = new Set([...document.querySelectorAll('#sportFilters input:checked')].map((i) => i.value));
    const period = $('mapPeriod').value;
    let match = () => true;
    if (/^y\d{4}$/.test(period)) match = (a) => a.date.startsWith(period.slice(1));
    else if (period !== 'all') {
      const d = new Date();
      d.setDate(d.getDate() - Number(period));
      const from = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      match = (a) => a.date >= from;
    }
    shown = activities.filter((a) => sports.has(a.sport) && match(a));
    map.closePopup();
    heat.schedule();
    renderStats();
  }

  function renderStats() {
    const km = Math.round(shown.reduce((s, a) => s + a.km, 0)).toLocaleString('fr-FR');
    const done = activities.filter((a) => a.track).length;
    const parts = [`${shown.length} sortie${shown.length > 1 ? 's' : ''}`, `${km} km`];
    if (loading) parts.push(`chargement des traces ${done} / ${activities.length}`);
    else if (failedCount) parts.push(`${failedCount} trace${failedCount > 1 ? 's' : ''} non chargée${failedCount > 1 ? 's' : ''} (recharge la page pour réessayer)`);
    $('mapStats').textContent = parts.join(' · ');
    $('sheetStats').textContent = loading || failedCount ? parts.join(' · ') : `${parts.join(' · ')} affichés`;
    $('mapProgress').style.display = loading ? '' : 'none';
    $('mapProgress').firstElementChild.style.width = `${activities.length ? (done / activities.length) * 100 : 0}%`;
  }

  const privacy = $('mapPrivacy');
  try { privacy.checked = localStorage.getItem('mapPrivacy') !== '0'; } catch (e) { /* stockage indisponible */ }
  privacy.addEventListener('change', () => {
    try { localStorage.setItem('mapPrivacy', privacy.checked ? '1' : '0'); } catch (e) { /* idem */ }
    map.closePopup();
    heat.draw();
  });
  $('sportFilters').addEventListener('change', applyFilters);
  $('mapPeriod').addEventListener('change', applyFilters);
  // nav.ejs a déjà mis à jour le cookie et l'URL : recharger suffit à afficher l'autre athlète.
  if ($('athleteSelect')) $('athleteSelect').addEventListener('change', () => window.location.reload());

  // ── Clic : sorties passant par ce point ──────────────────────
  map.on('click', (e) => {
    if (window.TrackMap.picking) return; // le clic place le départ d'un parcours
    const scale = 256 * 2 ** map.getZoom();
    const p = map.project(e.latlng);
    const R = 8;
    const near = shown.filter((a) => {
      const t = visibleTrack(a);
      if (!t || p.x < t.box[0] * scale - R || p.x > t.box[2] * scale + R || p.y < t.box[1] * scale - R || p.y > t.box[3] * scale + R) return false;
      return t.lines.some((xy) => {
        for (let i = 2; i < xy.length; i += 2) {
          const ax = xy[i - 2] * scale - p.x;
          const ay = xy[i - 1] * scale - p.y;
          const dx = xy[i] * scale - p.x - ax;
          const dy = xy[i + 1] * scale - p.y - ay;
          const len2 = dx * dx + dy * dy;
          const k = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
          if (Math.hypot(ax + k * dx, ay + k * dy) <= R) return true;
        }
        return false;
      });
    });
    if (!near.length) return;
    const rows = near.slice(-6).reverse().map((a) => {
      const date = new Date(`${a.date}T00:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      return `<li><strong>${escHtml(a.name || SPORT_LABEL[a.sport])}</strong><br>${SPORT_LABEL[a.sport]} · ${date} · ${a.km.toLocaleString('fr-FR')} km</li>`;
    });
    const title = near.length > 1 ? `${near.length} sorties passent ici${near.length > 6 ? ' (6 dernières)' : ''}` : '1 sortie passe ici';
    L.popup({ maxWidth: 280, autoPanPaddingTopLeft: window.matchMedia('(min-width: 1000px)').matches ? [420, 70] : [5, 5] }).setLatLng(e.latlng).setContent(`<p class="map-popup-title">${title}</p><ul class="map-popup">${rows.join('')}</ul>`).openOn(map);
  });

  // ── Chargement ───────────────────────────────────────────────
  async function getJson(url) {
    const res = await fetch(url);
    if (res.redirected && new URL(res.url).pathname === '/login') {
      window.location.reload(); // session expirée
      return new Promise(() => {});
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Erreur de chargement.');
    return body;
  }

  async function loadBatch(batch) {
    let ids = batch.map((a) => a.id);
    for (let attempt = 1; ids.length && attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) await wait(3000 * attempt);
      try {
        const { tracks, failed } = await getJson(`/api/map/tracks?ids=${ids.map(encodeURIComponent).join(',')}`);
        for (const a of batch) if (a.id in tracks) a.track = decodeTrack(tracks[a.id]);
        ids = failed;
      } catch (e) {
        if (attempt === MAX_ATTEMPTS) console.warn('[carte]', e.message);
      }
      heat.schedule();
      renderStats();
    }
    failedCount += ids.length;
  }

  async function init() {
    try {
      ({ activities } = await getJson(`/api/map/activities?athleteId=${encodeURIComponent(athleteId)}`));
    } catch (e) {
      $('mapError').textContent = e.message;
      $('mapError').style.display = '';
      $('mapStats').textContent = '';
      $('mapProgress').style.display = 'none';
      return;
    }
    for (const y of [...new Set(activities.map((a) => a.date.slice(0, 4)))].sort().reverse()) {
      $('mapPeriod').add(new Option(y, `y${y}`));
    }
    applyFilters();
    // Lots découpés depuis la plus ancienne sortie : leurs URL restent stables quand une sortie
    // s'ajoute, donc le cache du navigateur sert encore. Chargés du plus récent au plus ancien.
    const batches = [];
    for (let i = 0; i < activities.length; i += BATCH) batches.push(activities.slice(i, i + BATCH));
    let framed = false;
    for (const batch of batches.reverse()) {
      await loadBatch(batch);
      if (!framed && !userMoved) {
        fitTo(mainArea());
        framed = activities.some((a) => a.track);
      }
    }
    if (!userMoved) fitTo(mainArea());
    loading = false;
    renderStats();
  }
  // Utilisé par route-generator.js (générateur de parcours).
  window.TrackMap = {
    map,
    athleteId,
    getJson,
    picking: false,
    framePadding,
    activities: () => activities,
    toLngLat: (x, y) => unproject(x, y).reverse(),
    ready: init(), // résolu quand toutes les traces sont chargées
  };
})();
