/**
 * Onglet « Compétition » : course visée (chrono prédit, ACWR prévu le jour J), courses à venir, et une
 * page par trail (chrono calé sur les trails passés, GPX du parcours).
 */
(function () {
  'use strict';

  const boot = window.__COMPETITION_BOOTSTRAP__ || {};
  const athleteId = String(boot.athleteId || '0');
  const $ = (id) => document.getElementById(id);
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const RACE_LABEL = { RACE_A: 'Objectif A', RACE_B: 'Objectif B', RACE_C: 'Course C' };

  const escapeHtml = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtHms = (s) => (window.AthleteCalc ? AthleteCalc.fmtHms(s) : `${Math.round(s / 60)} min`);
  const fmtPace = (s) => (window.AthleteCalc ? AthleteCalc.fmtPace(s) : '');
  const fmtKm = (m) => `${(Math.round(m / 100) / 10).toLocaleString('fr-FR')} km`;
  const dateFr = (iso, opts = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(`${iso}T00:00:00`).toLocaleDateString('fr-FR', opts);
  const shortDate = (iso) => dateFr(iso, { day: 'numeric', month: 'short', year: 'numeric' });
  const priorityOf = (r) => r.priority || String(r.category || '').replace('RACE_', '');
  const countdown = (days) => (days === 0 ? "aujourd'hui" : days === 1 ? 'demain' : `J-${days}`);
  const dplusText = (m) => `${Math.round(m).toLocaleString('fr-FR')} m D+`;

  async function getJson(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Erreur ${res.status}`);
    return body;
  }

  // ── Chrono prédit : valeur, allure et fourchette ────────────────────────────
  /** Détail du calcul : coach seulement. `source` : sur quoi repose la prédiction (« 4 séances, 2 tests AS »). */
  function chronoHtml(p, source, steps, distanceM) {
    const pace = p.paceMid || (distanceM ? p.mid / (distanceM / 1000) : null);
    const span = p.slow - p.fast;
    // La fourchette occupe le milieu de la barre, le repère est le chrono le plus probable.
    const at = span > 0 ? 18 + ((p.mid - p.fast) / span) * 64 : 50;
    return `
      <div class="chrono"><strong>${fmtHms(p.mid)}</strong>${pace ? `<span>${fmtPace(pace)}/km</span>` : ''}</div>
      <div class="chrono-range" role="img" aria-label="Entre ${fmtHms(p.fast)} et ${fmtHms(p.slow)}"><div><i></i><b style="left:${at.toFixed(1)}%"></b></div><span style="left:18%">${fmtHms(p.fast)}</span><span style="left:82%">${fmtHms(p.slow)}</span></div>
      ${boot.readOnly ? `<p class="caption">Confiance ${p.confidence}</p>` : `<details class="race-steps"><summary><span>Confiance ${p.confidence} · ${source}</span><b>Calcul</b></summary><ul>${(steps || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></details>`}`;
  }
  const roadSource = (p) => (p.sessions || p.tests ? `${p.sessions} séance${p.sessions > 1 ? 's' : ''}, ${p.tests} test${p.tests > 1 ? 's' : ''} AS` : 'allure seuil seulement');
  const trailSource = (p) => (p.races ? `${p.races} trail${p.races > 1 ? 's' : ''} passé${p.races > 1 ? 's' : ''}` : 'allure seuil seulement');
  const trailQs = (distanceM, dplusM, name) => new URLSearchParams({ athleteId, distanceM: Math.round(distanceM), dplusM: Math.round(dplusM || 0), name: name || '', ...selectionQs() });

  // ── Course visée ────────────────────────────────────────────────────────────
  function renderGoal(d) {
    const node = $('raceGoal');
    const g = d.goal;
    if (!g) {
      node.innerHTML = '<div class="card"><p class="caption" style="margin:0;">Aucune course (RACE A, B ou C) planifiée sur Intervals.icu dans les 12 prochains mois.</p></div>';
      return;
    }
    const p = d.prediction;
    const race = (d.upcoming || []).find((r) => r.date === g.date && r.name === g.name);
    let chrono;
    if (d.trail) chrono = `<div id="goalChrono"><p class="caption">${race && race.distanceM ? 'Calcul du chrono…' : 'Ouvre la course pour ajouter son GPX.'}</p></div>`;
    else if (p) chrono = chronoHtml(p, roadSource(p), d.steps);
    else chrono = '<p class="caption">Pas assez de données pour prédire un chrono.</p>';
    node.innerHTML = `
      <section class="race-goal card${d.trail ? ' is-trail' : ''}">
        <div class="race-head">
          <div>
            <span class="race-tag">${RACE_LABEL[g.category] || 'Course'}</span>
            <h2 class="race-name">${escapeHtml(g.name || 'Course')}</h2>
            <span class="caption">${dateFr(g.date)}${g.distanceM ? ` · ${fmtKm(g.distanceM)}` : ''}${race && race.dplusM ? ` · ${dplusText(race.dplusM)}` : ''}</span>
          </div>
          <strong class="race-countdown">${countdown(g.daysToGo)}</strong>
        </div>
        <h3 class="field-sub">Chrono prédit</h3>
        ${chrono}
        ${d.trail && race ? '<button type="button" class="link-btn" id="goalOpen">Parcours et trails passés ›</button>' : ''}
      </section>
      ${acwrCard(d)}`;
    if (d.trail && race) {
      $('goalOpen').addEventListener('click', () => openTrail(race));
      if (race.distanceM) {
        getJson(`/api/competition/trail-prediction?${trailQs(race.distanceM, race.dplusM, race.name)}`).then((r) => {
          const slot = $('goalChrono');
          if (slot) slot.innerHTML = r.prediction ? chronoHtml(r.prediction, trailSource(r.prediction), r.steps, r.route.distanceM) : '<p class="caption">Chrono non calculable.</p>';
        }).catch((e) => {
          const slot = $('goalChrono');
          if (slot) slot.innerHTML = `<p class="caption">${escapeHtml(e.message)}</p>`;
        });
      }
    }
  }

  /** ACWR prévu le matin de la course, avec le plan actuel. */
  function acwrCard(d) {
    const a = d.acwr;
    if (!a) return '';
    const zone = AcwrGauge.zone(a.race);
    const gain = a.planIncomplete ? null : d.fitnessGain; // sans plan jusqu'au bout, il ne dit rien
    const signed = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}`;
    const gainText = !gain ? '' : gain.min === gain.max ? `${signed(gain.min)} %` : `${signed(gain.min)} à ${signed(gain.max)} %`;
    let note = 'Un affûtage fait normalement passer l\'ACWR sous 1,0.';
    if (a.planIncomplete) {
      const until = a.lastPlanned ? `Plan vide après le ${dateFr(a.lastPlanned, { day: 'numeric', month: 'short' })}` : 'Aucune séance planifiée';
      note = `<span class="tone-warn">⚠ ${until} : ${zone ? 'chiffre provisoire' : 'ACWR du jour J pas encore calculable'}</span>`;
    }
    return `
      <section class="card race-acwr" title="Charge des 7 jours avant la course ÷ moyenne hebdomadaire des 28 jours d'avant, séances planifiées comprises">
        <div class="card-top"><h3 class="card-title">ACWR le jour J</h3>${AcwrGauge.has(a.today) ? `<span class="caption">aujourd'hui ${AcwrGauge.fmt(a.today)}</span>` : ''}</div>
        <div class="race-acwr-head"><div class="big-stat">${AcwrGauge.fmt(a.race)} <small>${zone ? zone.label.toLowerCase() : ''}</small></div>${gainText ? `<span class="caption">Fitness d'ici là <b>${gainText}</b></span>` : ''}</div>
        ${AcwrGauge.bar(a.race)}
        <p class="caption">${note}</p>
      </section>`;
  }

  // ── Courses à venir : une ligne par course ──────────────────────────────────
  let upcoming = [];
  function renderUpcoming(d) {
    upcoming = d.upcoming || [];
    const node = $('upcomingRaces');
    const rows = upcoming.map((r, i) => {
      const info = [shortDate(r.date), priorityOf(r), r.distanceM ? fmtKm(r.distanceM) : null, r.dplusM ? dplusText(r.dplusM) : null].filter(Boolean).join(' · ');
      const inner = `<i class="line-mark" style="background:${r.trail ? 'var(--sport-trail)' : 'var(--sport-run)'}"></i>
        <div class="line-main"><strong>${escapeHtml(r.name)}</strong><span>${info}</span></div>
        <span class="line-value">${countdown(r.daysToGo)}</span>`;
      // Trail : page de la course. Route : rien à régler d'autre que la course elle-même.
      if (!r.trail && boot.readOnly) return `<div class="line-row">${inner}</div>`;
      return `<button type="button" class="line-row line-btn" data-i="${i}">${inner}<span class="line-chev" aria-hidden="true">›</span></button>`;
    }).join('');
    node.innerHTML = `${rows || '<p class="caption">Aucune course planifiée.</p>'}
      <button type="button" class="line-row line-btn" id="otherRoute"><i class="line-mark" style="background:var(--border-strong)"></i><div class="line-main"><strong>Autre parcours</strong><span>chrono trail d'après un GPX, sans course au calendrier</span></div><span class="line-chev" aria-hidden="true">›</span></button>`;
    node.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => {
      const race = upcoming[Number(b.dataset.i)];
      if (race.trail) openTrail(race);
      else openRaceForm(race);
    }));
    $('otherRoute').addEventListener('click', () => openTrail(null));
    // Page trail ouverte : la course a pu être modifiée.
    if (page && page.race) {
      const fresh = upcoming.find((r) => r.id === page.race.id);
      if (fresh && JSON.stringify(fresh) !== JSON.stringify(page.race)) showTrail(fresh);
    }
  }

  function loadGoal(useCache = true) {
    CapCache.swr(`comp:${athleteId}`, () => getJson(`/api/competition/data?athleteId=${encodeURIComponent(athleteId)}`), (d) => {
      renderGoal(d);
      renderUpcoming(d);
    }, { useCache }).catch((e) => {
      if (!e.shownFromCache) $('raceGoal').innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
    });
  }

  // ── Page d'un trail ─────────────────────────────────────────────────────────
  let page = null; // { race } : page ouverte (race null = autre parcours)
  const routes = new Map(); // GPX chargés, par course

  const routeKey = () => (page && page.race ? page.race.id : 'libre');

  function showPage(open) {
    $('compHome').hidden = open;
    $('trailPage').hidden = !open;
    window.scrollTo({ top: 0 });
  }

  function openTrail(race) {
    closeRaceForm();
    history.pushState({ trail: true }, '');
    showTrail(race);
    showPage(true);
  }

  function showTrail(race) {
    page = { race };
    $('trailTitle').textContent = race ? race.name : 'Autre parcours';
    $('trailMeta').textContent = race ? `${shortDate(race.date)} · ${countdown(race.daysToGo)} · ${RACE_LABEL[race.category] || 'Course'}` : 'Chrono trail sans course au calendrier';
    if ($('trailEdit')) $('trailEdit').hidden = !race;
    $('trailResult').innerHTML = '';
    showRoute();
    if (readRoute()) predict();
    else {
      $('trailInputs').open = true;
      $('trailResult').innerHTML = '<p class="caption">Ajoute le GPX du parcours, ou saisis la distance et le D+.</p>';
      if (!candidatesLoaded) loadCandidates();
    }
  }

  // Retour du téléphone ou du navigateur : revient à la liste des courses.
  window.addEventListener('popstate', () => {
    page = null;
    closeRaceForm();
    showPage(false);
  });

  /** Lit un GPX : trace (trkpt) ou, à défaut, itinéraire (rtept). */
  function parseGpx(text, fileName) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const all = (tag, root = doc) => [...root.getElementsByTagNameNS('*', tag)];
    if (all('parsererror').length || !all('gpx').length) throw new Error("Ce fichier n'est pas un GPX lisible.");
    const track = all('trkpt');
    const points = track.length ? track : all('rtept');
    const coords = [];
    for (const p of points) {
      const lat = parseFloat(p.getAttribute('lat'));
      const lng = parseFloat(p.getAttribute('lon'));
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) continue;
      const ele = parseFloat((all('ele', p)[0] || {}).textContent);
      coords.push(Number.isFinite(ele) ? [lng, lat, ele] : [lng, lat]);
    }
    if (coords.length < 2) throw new Error('Ce GPX ne contient pas de tracé.');
    const nameEl = all('name')[0];
    const name = ((nameEl && nameEl.textContent.trim()) || fileName.replace(/\.gpx$/i, '')).slice(0, 120);
    let dist = 0;
    const profile = [[0, coords[0][2]]];
    for (let i = 1; i < coords.length; i++) {
      dist += RouteCalc.metres(coords[i - 1], coords[i]);
      profile.push([dist, coords[i][2]]);
    }
    const hasEle = coords.some((c) => Number.isFinite(c[2]));
    return {
      name,
      distanceM: dist,
      dplusM: hasEle ? RouteCalc.ascentOf(coords) : null,
      dminusM: hasEle ? RouteCalc.ascentOf([...coords].reverse()) : null,
      profile: hasEle ? profile.filter((p) => Number.isFinite(p[1])) : null,
    };
  }

  /** Profil altimétrique en SVG (léger, sans graphique). */
  function profileSvg(profile) {
    if (!profile || profile.length < 2) return '';
    const step = Math.max(1, Math.floor(profile.length / 400));
    const pts = profile.filter((_, i) => i % step === 0 || i === profile.length - 1);
    const total = pts[pts.length - 1][0];
    const eles = pts.map((p) => p[1]);
    const lo = Math.min(...eles);
    const hi = Math.max(...eles);
    const W = 600;
    const H = 120;
    const x = (d) => ((d / total) * W).toFixed(1);
    const y = (e) => (H - 6 - ((e - lo) / Math.max(1, hi - lo)) * (H - 16)).toFixed(1);
    const line = pts.map((p) => `${x(p[0])},${y(p[1])}`).join(' ');
    return `<svg class="trail-profile" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Profil altimétrique">
      <polygon points="0,${H} ${line} ${W},${H}" fill="rgba(25,179,255,0.15)"></polygon>
      <polyline points="${line}" fill="none" stroke="#19b3ff" stroke-width="1.5" vector-effect="non-scaling-stroke"></polyline>
    </svg>
    <div class="trail-profile-scale caption"><span>${Math.round(lo)} m</span><span>${Math.round(hi)} m</span></div>`;
  }

  /** Parcours affiché : le GPX chargé, sinon la distance et le D+ de la course. */
  function showRoute() {
    const route = routes.get(routeKey());
    const race = page.race;
    const distanceM = route ? route.distanceM : race && race.distanceM;
    const dplusM = route && route.dplusM != null ? route.dplusM : race && race.dplusM;
    $('trailKm').value = distanceM ? Math.round(distanceM / 100) / 10 : '';
    $('trailDplus').value = dplusM != null ? Math.round(dplusM) : '';
    $('trailImport').textContent = route ? 'Changer le GPX' : 'Ajouter le GPX du parcours';
    $('trailRouteInfo').innerHTML = route
      ? `<strong>${escapeHtml(route.name)}</strong> · ${fmtKm(route.distanceM)}${route.dplusM != null ? ` · ${Math.round(route.dplusM)} m D+ · ${Math.round(route.dminusM)} m D−` : ' · pas d\'altitude dans le GPX : saisis le D+'}${profileSvg(route.profile)}`
      : '';
    $('trailInputs').open = Boolean(route && route.dplusM == null);
  }

  // Sélection des trails passés : courses du calendrier cochées par défaut, activités intenses à cocher.
  const SEL_KEY = `cap.trailSel.${athleteId}`;
  function loadSel() {
    try {
      const v = JSON.parse(localStorage.getItem(SEL_KEY) || '{}');
      return { include: Array.isArray(v.include) ? v.include : [], exclude: Array.isArray(v.exclude) ? v.exclude : [] };
    } catch (e) {
      return { include: [], exclude: [] };
    }
  }
  let sel = loadSel();
  function setSelected(c, on) {
    const id = String(c.activityId);
    sel.include = sel.include.filter((x) => x !== id);
    sel.exclude = sel.exclude.filter((x) => x !== id);
    if (on !== c.defaultSelected) (on ? sel.include : sel.exclude).push(id);
    try { localStorage.setItem(SEL_KEY, JSON.stringify(sel)); } catch (e) { /* navigation privée */ }
  }
  let candidates = [];

  let candidatesLoaded = false;
  let showAll = false; // tous les trails passés, ou les retenus et les plus récents
  const SHORT_LIST = 5;

  function setCandidates(list) {
    candidates = list || [];
    candidatesLoaded = true;
    renderCandidates();
  }

  function renderCandidates() {
    const node = $('trailCandidates');
    if (!candidates.length) {
      node.innerHTML = `<p class="caption">Aucun trail passé : ${boot.readOnly ? '' : 'ajoute tes courses passées (« + Course », date passée) ou '}fais quelques sorties trail.</p>`;
      return;
    }
    const n = candidates.filter((c) => c.selected).length;
    const order = candidates.map((c, i) => i);
    // Liste courte : les trails retenus d'abord, puis les plus récents.
    const shown = showAll ? order : order.sort((a, b) => candidates[b].selected - candidates[a].selected || a - b).slice(0, Math.max(SHORT_LIST, n));
    const more = candidates.length > shown.length || showAll;
    node.innerHTML = `
      <div class="card-top"><h3 class="card-title">${n ? `Calé sur ${n} trail${n > 1 ? 's' : ''} passé${n > 1 ? 's' : ''}` : 'Trails passés'}</h3>${more && candidates.length > SHORT_LIST ? `<button type="button" class="link-btn" id="trailAll">${showAll ? 'Réduire' : `Tout voir (${candidates.length})`}</button>` : ''}</div>
      <div class="card trail-list">${shown.map((i) => {
        const c = candidates[i];
        return `<label class="line-row"><input type="checkbox" class="line-check" data-i="${i}" ${c.selected ? 'checked' : ''}>
          <span class="line-main"><strong>${escapeHtml(c.name)}${c.kind === 'course' ? ` <em class="comp-chip">${(c.category || 'RACE').replace('RACE_', 'Course ')}</em>` : ''}</strong><span>${shortDate(c.date)} · ${fmtKm(c.distanceM)} · ${dplusText(c.dplusM)}</span></span>
          <span class="line-value">${fmtHms(c.secs)}</span></label>`;
      }).join('')}</div>
      <p class="caption">Tes courses sont cochées d'office. Les autres sont tes sorties trail les plus intenses des 24 derniers mois. Ton choix est gardé sur cet appareil.</p>`;
    if ($('trailAll')) $('trailAll').addEventListener('click', () => { showAll = !showAll; renderCandidates(); });
    node.querySelectorAll('input[type=checkbox]').forEach((box) => box.addEventListener('change', () => {
      const c = candidates[Number(box.dataset.i)];
      c.selected = box.checked;
      setSelected(c, box.checked);
      if (readRoute()) predict();
      else renderCandidates();
    }));
  }

  function selectionQs() {
    return { include: sel.include.join(','), exclude: sel.exclude.join(',') };
  }

  async function loadCandidates() {
    try {
      const r = await getJson(`/api/competition/trail-prediction?${new URLSearchParams({ athleteId, ...selectionQs() })}`);
      setCandidates(r.candidates);
    } catch (e) {
      $('trailCandidates').innerHTML = `<p class="alert alert-error">${escapeHtml(e.message)}</p>`;
    }
  }

  function readRoute() {
    const num = (id) => parseFloat(String($(id).value).replace(',', '.'));
    const km = num('trailKm');
    return km > 1 ? { km, dplus: num('trailDplus') || 0 } : null;
  }

  let predictSeq = 0;
  async function predict() {
    const r0 = readRoute();
    const out = $('trailResult');
    if (!r0) {
      out.innerHTML = '<p class="caption">Ajoute le GPX du parcours, ou saisis la distance et le D+.</p>';
      return;
    }
    const seq = ++predictSeq;
    out.classList.add('is-loading');
    if (!out.querySelector('.chrono')) out.innerHTML = '<p class="caption">Calcul du chrono…</p>';
    const route = routes.get(routeKey());
    const name = route ? route.name : page.race ? page.race.name : '';
    try {
      const r = await getJson(`/api/competition/trail-prediction?${trailQs(r0.km * 1000, r0.dplus, name)}`);
      if (seq !== predictSeq) return;
      const p = r.prediction;
      out.innerHTML = `
        ${p ? chronoHtml(p, trailSource(p), r.steps, r.route.distanceM) : '<p class="caption">Chrono non calculable.</p>'}
        <div class="trail-stats"><div><span>Distance</span><strong>${fmtKm(r.route.distanceM)}</strong></div><div><span>D+</span><strong>${Math.round(r.route.dplusM).toLocaleString('fr-FR')} m</strong></div><div title="Distance + coût du D+"><span>Effort</span><strong>${fmtKm(r.route.effortM)}</strong></div></div>`;
      setCandidates(r.candidates);
    } catch (e) {
      if (seq === predictSeq) out.innerHTML = `<p class="alert alert-error">${escapeHtml(e.message)}</p>`;
    } finally {
      if (seq === predictSeq) out.classList.remove('is-loading');
    }
  }

  // ── Ajout d'une course au calendrier Intervals.icu ──────────────────────────
  let editingId = null;
  /** Ouvre le formulaire : vide pour un ajout, prérempli pour modifier une course existante. */
  function openRaceForm(race) {
    const form = $('addRaceForm');
    if (!form) return;
    form.reset();
    editingId = race ? race.id : null;
    if (race) {
      form.nom.value = race.name;
      form.date.value = race.date;
      form.priorite.value = race.priority || race.category.replace('RACE_', '');
      form.type.value = race.trail ? 'trail' : 'route';
      form.distance_km.value = race.distanceM ? Math.round(race.distanceM / 100) / 10 : '';
      form.dplus.value = race.dplusM != null ? race.dplusM : '';
    }
    form.querySelector('button[type=submit]').textContent = race ? 'Enregistrer' : 'Ajouter au calendrier';
    $('addRaceMsg').textContent = race
      ? `Modification de « ${race.name} » dans ton calendrier Intervals.icu.`
      : 'La course est créée dans ton calendrier Intervals.icu. Une date passée sert à enregistrer une ancienne course pour la prédiction trail.';
    form.hidden = false;
    form.scrollIntoView({ block: 'center', behavior: 'smooth' });
    form.nom.focus();
  }

  function closeRaceForm() {
    const form = $('addRaceForm');
    if (!form) return;
    form.hidden = true;
    editingId = null;
  }

  function setupAddRace() {
    const form = $('addRaceForm');
    if (!form) return;
    $('addRaceBtn').addEventListener('click', () => {
      if (!form.hidden && !editingId) closeRaceForm();
      else openRaceForm(null);
    });
    $('addRaceCancel').addEventListener('click', closeRaceForm);
    $('trailEdit').addEventListener('click', () => openRaceForm(page.race));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const msg = $('addRaceMsg');
      const body = Object.fromEntries(new FormData(form).entries());
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      msg.textContent = 'Enregistrement dans Intervals.icu…';
      try {
        const res = await fetch(editingId ? `/api/competition/races/${encodeURIComponent(editingId)}` : '/api/competition/races', {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ ...body, athleteId }),
        });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(r.error || `Erreur ${res.status}`);
        const past = body.date < new Date().toISOString().slice(0, 10);
        msg.innerHTML = `<span style="color:#22c55e">« ${escapeHtml(r.event.name)} » ${editingId ? 'modifiée' : 'ajoutée au calendrier'}${past ? ' (course passée : elle compte dans la prédiction trail si une activité existe ce jour-là)' : ''}.</span>`;
        form.reset();
        editingId = null;
        form.querySelector('button[type=submit]').textContent = 'Ajouter au calendrier';
        CapCache.remove(`comp:${athleteId}`);
        loadGoal(false);
        if (past) candidatesLoaded = false;
      } catch (err) {
        msg.innerHTML = `<span style="color:#ef4444">${escapeHtml(err.message)}</span>`;
      } finally {
        btn.disabled = false;
      }
    });
  }

  $('trailImport').addEventListener('click', () => $('trailFile').click());
  $('trailFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error('Fichier trop lourd (15 Mo au maximum).');
      routes.set(routeKey(), parseGpx(await file.text(), file.name));
      showRoute();
      predict();
    } catch (err) {
      $('trailResult').innerHTML = `<p class="alert alert-error">${escapeHtml(err.message)}</p>`;
    }
  });
  $('trailPredictBtn').addEventListener('click', predict);
  $('trailBack').addEventListener('click', () => history.back());

  // Autre athlète (barre de navigation, qui met l'URL et le cookie à jour) : page rendue à nouveau pour lui.
  if ($('athleteSelect')) {
    $('athleteSelect').addEventListener('change', () => {
      document.documentElement.classList.add('nav-loading');
      window.location.reload();
    });
  }

  setupAddRace();
  loadGoal();
})();
