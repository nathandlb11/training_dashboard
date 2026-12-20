/**
 * Onglet « Compétition » : course visée (forme le jour J par zones Intervals.icu, chrono prédit et
 * détail du calcul), courses à venir, et prédiction de chrono en trail à partir d'un GPX.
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
  const fmtSigned = (v) => (v == null ? '–' : `${v > 0 ? '+' : ''}${v}`);
  const fmtFormRange = (r) => (!r ? '–' : r.min === r.max ? `${fmtSigned(r.min)} %` : `${fmtSigned(r.min)} à ${fmtSigned(r.max)} %`);
  const dateFr = (iso, opts = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(`${iso}T00:00:00`).toLocaleDateString('fr-FR', opts);
  const zoneStyle = (z) => (z ? ` style="color:${z.color}"` : '');

  async function getJson(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Erreur ${res.status}`);
    return body;
  }

  // ── Course visée ────────────────────────────────────────────────────────────
  function stat(label, value, sub, { style = '', title = '', wide = false } = {}) {
    return `<div class="race-stat${wide ? ' race-stat-wide' : ''}"${title ? ` title="${escapeHtml(title)}"` : ''}>
      <span class="race-stat-label">${label}</span>
      <strong class="race-stat-value"${style}>${value}</strong><span class="caption">${sub}</span></div>`;
  }

  function renderGoal(d) {
    const node = $('raceGoal');
    const g = d.goal;
    if (!g) {
      node.innerHTML = '<div class="card"><p class="caption" style="margin:0;">Aucune course (RACE A, B ou C) planifiée sur Intervals.icu dans les 12 prochains mois.</p></div>';
      return;
    }
    const days = g.daysToGo;
    const when = days === 0 ? "Aujourd'hui" : days === 1 ? 'Demain' : `J-${days}`;
    const f = d.form || {};
    const detail = (r) => (r ? `RPE ${fmtSigned(r.rpe)} % · allures ${fmtSigned(r.allures)} %` : '');
    const z = f.race && f.race.zone;
    const p = d.prediction;
    let chrono;
    if (d.trail) {
      chrono = stat('Chrono prédit', 'Trail', 'Charge le GPX du parcours ci-dessous.', { wide: true });
    } else if (p) {
      chrono = stat('Chrono prédit', `${fmtHms(p.fast)} – ${fmtHms(p.slow)}`,
        `≈ ${fmtHms(p.mid)} · ${fmtPace(p.paceMid)}/km · confiance ${p.confidence} (${p.sessions} séances, ${p.tests} test${p.tests > 1 ? 's' : ''} AS)`, { wide: true });
    } else {
      chrono = stat('Chrono prédit', '–', 'Pas assez de données.', { wide: true });
    }
    node.innerHTML = `
      <section class="race-goal card">
        <div class="race-head">
          <div>
            <span class="race-tag">${RACE_LABEL[g.category] || 'Course'}</span>
            <h2 class="race-name">${escapeHtml(g.name || 'Course')}</h2>
            <span class="caption">${dateFr(g.date)}${g.distanceM ? ` · ${fmtKm(g.distanceM)}` : ''}</span>
          </div>
          <div class="race-countdown"><strong>${when}</strong>${days > 1 ? '<span>jours</span>' : ''}</div>
        </div>
        <div class="race-stats">
          ${stat('Forme le jour J', fmtFormRange(f.race), z ? `<b${zoneStyle(z)}>${z.label}</b> · visé : Frais (+5 à +20 %)` : "Pas assez d'historique.", { style: zoneStyle(z), title: detail(f.race) })}
          ${stat("Fitness d'ici la course", fmtFormRange(f.fitnessGain), 'avec le plan actuel', { title: detail(f.fitnessGain) })}
          ${chrono}
        </div>
        ${d.steps && d.steps.length && !d.trail ? `<details class="race-steps"><summary>Détail du calcul</summary><ul>${d.steps.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></details>` : ''}
        <p class="caption race-note">Forme = (fitness − fatigue) / fitness, charge réalisée puis planifiée, mesurée en RPE × durée et en charge Intervals.icu (allures).
          Zones Intervals.icu : <span style="color:#f5a524">trop frais &gt; +20 %</span> · <span style="color:#19b3ff">frais +5 à +20 %</span> ·
          <span style="color:#8b8d98">zone grise −10 à +5 %</span> · <span style="color:#22c55e">optimal −30 à −10 %</span> · <span style="color:#ef4444">surcharge &lt; −30 %</span>.</p>
      </section>`;
  }

  let upcoming = [];
  function renderUpcoming(d) {
    upcoming = d.upcoming || [];
    const node = $('upcomingRaces');
    if (!upcoming.length) {
      node.innerHTML = '<p class="caption" style="margin:0;">Aucune course planifiée.</p>';
      return;
    }
    const canEdit = !boot.readOnly;
    node.innerHTML = `<div class="comp-table-wrap"><table class="zone-table comp-table">
      <thead><tr><th>Date</th><th>Course</th><th>Priorité</th><th>Distance</th><th>D+</th><th></th>${canEdit ? '<th></th>' : ''}</tr></thead>
      <tbody>${upcoming.map((r, i) => `<tr>
        <td>${dateFr(r.date, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
        <td>${escapeHtml(r.name)}${r.trail ? ' <span class="comp-chip">Trail</span>' : ''}</td>
        <td>${r.priority || r.category.replace('RACE_', '')}</td>
        <td>${r.distanceM ? fmtKm(r.distanceM) : '–'}</td>
        <td>${r.dplusM != null ? `${r.dplusM} m` : '–'}</td>
        <td class="num">J-${r.daysToGo}</td>
        ${canEdit ? `<td><button type="button" class="btn-ghost btn-sm race-edit" data-i="${i}">Modifier</button></td>` : ''}</tr>`).join('')}</tbody></table></div>`;
    node.querySelectorAll('.race-edit').forEach((b) => b.addEventListener('click', () => openRaceForm(upcoming[Number(b.dataset.i)])));
  }

  function loadGoal(useCache = true) {
    CapCache.swr(`comp:${athleteId}`, () => getJson(`/api/competition/data?athleteId=${encodeURIComponent(athleteId)}`), (d) => {
      renderGoal(d);
      renderUpcoming(d);
    }, { useCache }).catch((e) => {
      if (!e.shownFromCache) $('raceGoal').innerHTML = `<div class="alert alert-error">${escapeHtml(e.message)}</div>`;
    });
  }

  // ── Trail : GPX → distance, D+, profil → prédiction ─────────────────────────
  let route = null;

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

  function showRoute() {
    $('trailKm').value = route ? (Math.round(route.distanceM / 100) / 10) : '';
    $('trailDplus').value = route && route.dplusM != null ? Math.round(route.dplusM) : '';
    $('trailRouteInfo').innerHTML = route
      ? `<strong>${escapeHtml(route.name)}</strong> · ${fmtKm(route.distanceM)}${route.dplusM != null ? ` · ${Math.round(route.dplusM)} m D+ · ${Math.round(route.dminusM)} m D−` : ' · pas d\'altitude dans le GPX : saisis le D+'}${profileSvg(route.profile)}`
      : '';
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

  function renderCandidates() {
    const node = $('trailCandidates');
    if (!candidates.length) {
      node.innerHTML = '<p class="caption">Aucun trail passé : ajoute tes courses passées (bouton « Ajouter une course », date passée) ou fais quelques sorties trail.</p>';
      return;
    }
    const n = candidates.filter((c) => c.selected).length;
    node.innerHTML = `
      <h4 class="field-sub">Trails pris en compte <span class="caption">(${n} sur ${candidates.length})</span></h4>
      <p class="caption" style="margin-top:0;">Courses du calendrier cochées par défaut, et tes activités trail les plus intenses des 24 derniers mois (charge Intervals.icu par heure). Ton choix est gardé sur cet appareil.</p>
      <div class="comp-table-wrap"><table class="zone-table comp-table trail-pick">
        <thead><tr><th></th><th>Date</th><th>Activité</th><th>Distance</th><th>D+</th><th>Durée</th><th>Intensité</th></tr></thead>
        <tbody>${candidates.map((c, i) => `<tr class="${c.selected ? 'is-on' : ''}">
          <td><input type="checkbox" data-i="${i}" ${c.selected ? 'checked' : ''} aria-label="Prendre en compte ${escapeHtml(c.name)}"></td>
          <td>${dateFr(c.date, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
          <td>${escapeHtml(c.name)}${c.kind === 'course' ? ` <span class="comp-chip">${(c.category || 'RACE').replace('RACE_', 'Course ')}</span>` : ''}</td>
          <td>${fmtKm(c.distanceM)}</td><td>${Math.round(c.dplusM)} m</td><td class="num">${fmtHms(c.secs)}</td>
          <td class="num">${c.intensity ?? '–'}</td></tr>`).join('')}</tbody></table></div>`;
    node.querySelectorAll('input[type=checkbox]').forEach((box) => box.addEventListener('change', () => {
      const c = candidates[Number(box.dataset.i)];
      c.selected = box.checked;
      setSelected(c, box.checked);
      renderCandidates();
      if (readRoute()) predict();
    }));
  }

  function selectionQs() {
    return { include: sel.include.join(','), exclude: sel.exclude.join(',') };
  }

  async function loadCandidates() {
    try {
      const r = await getJson(`/api/competition/trail-prediction?${new URLSearchParams({ athleteId, ...selectionQs() })}`);
      candidates = r.candidates || [];
      renderCandidates();
    } catch (e) {
      $('trailCandidates').innerHTML = `<p class="alert alert-error">${escapeHtml(e.message)}</p>`;
    }
  }

  function readRoute() {
    const km = parseFloat(String($('trailKm').value).replace(',', '.'));
    const dplus = parseFloat(String($('trailDplus').value).replace(',', '.')) || 0;
    return km > 1 ? { km, dplus } : null;
  }

  async function predict() {
    const r0 = readRoute();
    const out = $('trailResult');
    if (!r0) {
      out.innerHTML = '<p class="alert alert-warning">Charge un GPX ou saisis la distance.</p>';
      return;
    }
    out.innerHTML = '<p class="caption">Calcul en cours…</p>';
    const qs = new URLSearchParams({ athleteId, distanceM: Math.round(r0.km * 1000), dplusM: Math.round(r0.dplus), name: route ? route.name : '', ...selectionQs() });
    try {
      const r = await getJson(`/api/competition/trail-prediction?${qs}`);
      const p = r.prediction;
      candidates = r.candidates || candidates;
      renderCandidates();
      out.innerHTML = `
        <div class="race-stats">
          ${p ? stat('Chrono prédit', `${fmtHms(p.fast)} – ${fmtHms(p.slow)}`, `≈ ${fmtHms(p.mid)} · ${fmtPace(p.paceMid)}/km · confiance ${p.confidence}`, { wide: true }) : stat('Chrono prédit', '–', 'Non calculable.', { wide: true })}
          ${stat('Distance-effort', fmtKm(r.route.effortM), 'distance + coût du D+')}
          ${p ? stat('Base', p.races ? `${p.races} trail${p.races > 1 ? 's' : ''}` : 'Allure seuil', p.k ? `exposant ${String(p.k).replace('.', ',')}` : 'aucun trail retenu') : ''}
        </div>
        <details class="race-steps"><summary>Détail du calcul</summary><ul>${(r.steps || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></details>`;
    } catch (e) {
      out.innerHTML = `<p class="alert alert-error">${escapeHtml(e.message)}</p>`;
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
    form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    form.nom.focus();
  }

  function setupAddRace() {
    const form = $('addRaceForm');
    if (!form) return;
    $('addRaceBtn').addEventListener('click', () => {
      if (!form.hidden && !editingId) form.hidden = true;
      else openRaceForm(null);
    });
    $('addRaceCancel').addEventListener('click', () => { form.hidden = true; editingId = null; });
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
        if (past) loadCandidates();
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
      route = parseGpx(await file.text(), file.name);
      showRoute();
      predict();
    } catch (err) {
      $('trailResult').innerHTML = `<p class="alert alert-error">${escapeHtml(err.message)}</p>`;
    }
  });
  $('trailPredictBtn').addEventListener('click', predict);

  setupAddRace();
  loadGoal();
  loadCandidates();
})();
