/* global RouteTool, TrackMap */
// Onglet Carte sur téléphone : carte plein écran, et la section « Générateur de parcours » en panneau
// du bas. Une seule vue à la fois (accueil, création, bibliothèque, parcours, choix d'un point) et trois
// hauteurs (réduit, aperçu, déplié). Sur grand écran, le même panneau flotte à gauche : pas de hauteurs ni
// d'accueil, la création est la vue de départ. Entre les deux (tablette), la page reste en colonne.
(function () {
  'use strict';

  if (!window.RouteTool || !window.TrackMap) return;
  const $ = (id) => document.getElementById(id);
  const { map } = TrackMap;
  const phone = window.matchMedia('(max-width: 640px)');
  const wide = window.matchMedia('(min-width: 1000px)'); // même largeur que dans style.css et map.js
  const sheet = $('mapSheet');
  const head = $('sheetHead');
  const frame = document.querySelector('.map-frame');
  const page = document.querySelector('.map-page');

  // Hauteurs possibles de chaque vue, de la plus basse à la plus haute
  const STATES = { home: ['mini', 'peek'], create: ['mini', 'full'], library: ['mini', 'full'], route: ['mini', 'peek', 'full'], pick: ['peek'] };
  const FULL_GAP = 64; // reste de carte visible au-dessus du panneau déplié
  let view = 'home';
  let state = 'peek';
  let before = 'create'; // vue à retrouver après le choix d'un point

  // ── Hauteurs ─────────────────────────────────────────────────
  function heightOf(s) {
    const room = page.clientHeight;
    if (s === 'full') return room - FULL_GAP;
    if (s === 'mini') return head.offsetHeight + 8;
    // Aperçu : tout le contenu, ou jusqu'aux boutons d'action pour un parcours
    const last = view === 'route' ? $('sheetActions') : null;
    const base = sheet.getBoundingClientRect().top - sheet.scrollTop;
    let bottom = 0;
    if (last) bottom = last.getBoundingClientRect().bottom - base;
    else for (const el of sheet.children) if (el.offsetHeight) bottom = Math.max(bottom, el.getBoundingClientRect().bottom - base);
    return Math.min(Math.ceil(bottom) + 14, room - FULL_GAP);
  }

  /** Pose le panneau à sa hauteur ; la carte occupe la place restante (sauf sous un panneau déplié). */
  function layout() {
    if (!phone.matches) return;
    if (state !== 'full') sheet.scrollTop = 0;
    sheet.dataset.state = state;
    const h = heightOf(state);
    sheet.style.height = `${h}px`;
    if (state === 'full') return;
    const bottom = `${Math.max(0, h - 20)}px`; // la carte passe sous les coins arrondis
    if (frame.style.bottom === bottom) return;
    frame.style.bottom = bottom;
    map.invalidateSize({ animate: false });
  }

  function show(next, nextState) {
    view = wide.matches && next === 'home' ? 'create' : next;
    next = view;
    state = nextState || (STATES[next].includes('peek') ? 'peek' : 'full');
    sheet.dataset.view = view;
    page.dataset.view = view;
    if (view === 'library') $('routeLibrary').open = true;
    toggleOptions(false);
    sheet.scrollTop = 0;
    layout();
  }

  function setState(next) {
    if (!STATES[view].includes(next)) return;
    state = next;
    layout();
  }

  // ── Glisser le panneau ───────────────────────────────────────
  let drag = null;
  let muteClick = false;
  sheet.addEventListener('pointerdown', (e) => {
    muteClick = false;
    if (!phone.matches || view === 'pick' || !e.isPrimary) return;
    if (state === 'full' && !head.contains(e.target)) return; // déplié : le contenu défile
    drag = { x: e.clientX, y: e.clientY, h: sheet.offsetHeight, on: false };
  });
  sheet.addEventListener('pointermove', (e) => {
    if (!drag || !e.isPrimary) return;
    const dy = e.clientY - drag.y;
    if (!drag.on) {
      if (Math.abs(dy) < 8) return;
      if (Math.abs(e.clientX - drag.x) > Math.abs(dy)) { drag = null; return; } // geste horizontal : lecture du profil
      drag.on = true;
      sheet.setPointerCapture(e.pointerId);
      sheet.classList.add('dragging');
    }
    const list = STATES[view].map(heightOf);
    sheet.style.height = `${Math.max(list[0], Math.min(list[list.length - 1], drag.h - dy))}px`;
  });
  const drop = (e) => {
    if (!drag || !e.isPrimary) return;
    const { on, y } = drag;
    drag = null;
    if (!on) return;
    sheet.classList.remove('dragging');
    muteClick = true;
    setTimeout(() => { muteClick = false; }, 50);
    // Un geste franc passe à la hauteur suivante ; sinon, retour à la hauteur de départ
    const dy = e.clientY - y;
    const list = STATES[view];
    const i = list.indexOf(state) + (Math.abs(dy) < 40 ? 0 : dy < 0 ? 1 : -1);
    state = list[Math.max(0, Math.min(list.length - 1, i))];
    layout();
  };
  sheet.addEventListener('pointerup', drop);
  sheet.addEventListener('pointercancel', drop);
  sheet.addEventListener('click', (e) => {
    if (!muteClick) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  $('sheetGrip').addEventListener('click', () => {
    const list = STATES[view];
    const i = list.indexOf(state);
    setState(i < list.length - 1 ? list[i + 1] : list[i - 1] || state);
  });

  // ── Boutons sur la carte ─────────────────────────────────────
  function toggleOptions(open) {
    page.classList.toggle('options-open', open);
    $('mapFilterBtn').setAttribute('aria-expanded', String(open));
  }
  $('mapFilterBtn').addEventListener('click', () => toggleOptions(!page.classList.contains('options-open')));
  map.on('mousedown movestart', () => toggleOptions(false));
  $('mapShowAll').addEventListener('click', () => { toggleOptions(false); $('fitAll').click(); });
  $('mapLayerBtn').addEventListener('click', () => $('basemapSwitch').querySelector('button:not(.active)').click());
  $('mapCenterBtn').addEventListener('click', () => { if (RouteTool.routes().length) RouteTool.fit(); else $('fitMain').click(); });
  $('mapBack').addEventListener('click', () => show('home'));
  $('mapSlopes').addEventListener('click', () => RouteTool.setView($('mapSlopes').getAttribute('aria-pressed') === 'true' ? 'plain' : 'slope'));

  // ── Accueil ──────────────────────────────────────────────────
  $('sheetCreate').addEventListener('click', () => show('create'));
  $('sheetLibrary').addEventListener('click', () => show('library'));
  $('sheetLibraryWide').addEventListener('click', () => show('library'));
  $('routeMore').addEventListener('click', () => {
    const open = $('routeForm').classList.toggle('more-open');
    $('routeMore').textContent = open ? 'Moins de réglages' : 'Plus de réglages';
    $('routeMore').setAttribute('aria-expanded', String(open));
  });
  $('sheetImport').addEventListener('click', () => $('routeImport').click());
  $('sheetResume').addEventListener('click', () => show('route'));
  sheet.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => show('home')));

  // ── Parcours ─────────────────────────────────────────────────
  $('sheetExport').lastElementChild.textContent = RouteTool.canShare ? 'Partager le GPX' : 'Télécharger le GPX';
  $('sheetExport').addEventListener('click', () => RouteTool.exportSelected());
  $('sheetSave').addEventListener('click', () => RouteTool.saveSelected());
  $('sheetChoice').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (btn) RouteTool.select(Number(btn.dataset.i));
  });

  function renderRoute() {
    const list = RouteTool.routes();
    const n = list.length;
    $('sheetResume').style.display = n ? '' : 'none';
    $('sheetResume').textContent = n > 1 ? `Revoir les ${n} parcours` : 'Revoir le parcours';
    if (!n) return;
    const r = list[RouteTool.selected()];
    const { escHtml } = RouteTool;
    $('sheetRouteName').textContent = r.title;
    $('sheetRouteSub').textContent = r.sub;
    $('sheetTiles').innerHTML = [['Distance', r.dist], ['D+', r.ascent], ['Durée', r.duration]].map(([k, v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join('');
    $('sheetChoice').style.display = n > 1 ? '' : 'none';
    $('sheetChoice').innerHTML = list.map((x, i) => `<button type="button" data-i="${i}" aria-pressed="${i === RouteTool.selected()}" class="${i === RouteTool.selected() ? 'active' : ''}">${escHtml(x.title)}</button>`).join('');
    $('sheetSave').disabled = r.saved;
    $('sheetSave').classList.toggle('saved', r.saved);
    $('sheetSave').setAttribute('aria-label', r.saved ? 'Déjà dans la bibliothèque' : 'Enregistrer dans la bibliothèque');
    $('mapSlopes').style.display = r.slopes ? '' : 'none';
    $('mapSlopes').setAttribute('aria-pressed', String(r.view === 'slope'));
  }
  document.addEventListener('cap:routes', (e) => {
    renderRoute();
    if (!phone.matches && !wide.matches) return;
    if (!e.detail.count) {
      if (view === 'route') show('home');
      else layout();
      return;
    }
    if (e.detail.open) {
      if (view !== 'route') show('route');
      else layout();
      RouteTool.fit(); // la carte vient de changer de taille
    } else if (state !== 'full') layout();
  });

  // ── Choix d'un point sur la carte ────────────────────────────
  document.addEventListener('cap:picking', (e) => {
    if (!phone.matches) return;
    const { kind } = e.detail;
    if (kind) {
      if (view !== 'pick') before = view;
      $('sheetPick').textContent = kind === 'start' ? 'Touche la carte pour placer le départ.' : 'Touche la carte dans l’ordre du parcours. Touche un point pour le retirer.';
      $('sheetPickEnd').textContent = kind === 'start' ? 'Annuler' : 'Terminer';
      show('pick');
    } else if (view === 'pick') show(before);
  });
  $('sheetPickEnd').addEventListener('click', () => RouteTool.stopPicking());

  // ── Mise en place ────────────────────────────────────────────
  // Fenêtres sorties de la zone de carte (fixe), sinon les barres du haut et du bas passeraient dessus
  document.body.append($('librarySave'), $('routeConfirm'));
  // La carte commence juste sous la barre du haut
  const topbar = document.querySelector('.topbar');
  const placeTop = () => document.body.style.setProperty('--map-top', `${topbar.offsetHeight}px`);
  placeTop();
  new ResizeObserver(placeTop).observe(topbar);
  // Message, police chargée, barre de Safari, rotation : la hauteur du contenu ou de l'écran change
  const watcher = new ResizeObserver(() => { if (!drag) layout(); });
  // Grand écran : le message de recherche apparaît sous le formulaire, parfois sous le bas du panneau
  new ResizeObserver(() => {
    if (wide.matches && view === 'create') $('routeMessage').scrollIntoView({ block: 'nearest' });
  }).observe($('routeMessage'));
  [page, head, $('routeMessage'), $('sheetActions'), $('sheetTiles'), $('sheetChoice')].forEach((el) => watcher.observe(el));
  const apply = () => {
    if (phone.matches) return show(view === 'pick' ? 'home' : view);
    sheet.style.height = frame.style.bottom = '';
    toggleOptions(false);
    if (wide.matches) show(view === 'pick' ? 'create' : view);
    map.invalidateSize({ animate: false });
  };
  phone.addEventListener('change', apply);
  wide.addEventListener('change', apply);
  apply();
})();
