/* global L, Chart, RouteCalc, WorkoutRoute, RouteClimbs, KnownRoutes, Format, TrackMap */
// Générateur de parcours GPX sous la carte (vélo, course, trail). Calculs dans /vendor/routeCalc.js et
// /vendor/workoutRoute.js (séances), /vendor/routeClimbs.js (relief) ; bibliothèque : route-library.js ; itinéraires : BRouter.
(function () {
  'use strict';

  if (!window.TrackMap || !$('routeForm')) return;
  function $(id) { return document.getElementById(id); }

  const R = RouteCalc;
  const W = WorkoutRoute;
  const S = RouteClimbs;
  const K = KnownRoutes;
  const { map } = TrackMap;
  const BROUTER = 'https://brouter.de/brouter';
  const ROUTE_COLOR = '#e24d8b'; // distincte des trois couleurs de sport
  const EASY_COLOR = '#a1a1aa'; // séance : portions faciles, pour laisser ressortir les intervalles
  const ZONE_NAMES = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
  const ZONE_COLORS = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444']; // mêmes couleurs que le calendrier
  // Zone grise : son gris se confondrait avec les portions faciles du tracé.
  const intervalColor = (zone) => (zone === 1 ? '#22d3ee' : ZONE_COLORS[zone]);
  // Pentes : montées en rouge, descentes en bleu, plat en gris ; plus c'est raide, plus c'est foncé.
  const SLOPE_COLORS = { '-3': '#1f4fb0', '-2': '#3d86e0', '-1': '#8dbcf2', 0: '#8b8b94', 1: '#f5a27a', 2: '#e4572e', 3: '#a3202a' };
  const MAX_VIAS = 8;
  const SPORT_LABEL = { ride: 'Vélo', run: 'Course', trail: 'Trail' };
  const nf = (v, d = 0) => v.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });
  const escHtml = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtPace = (speed) => {
    const t = Math.round(1000 / speed);
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}/km`;
  };
  const fmtClock = (secs) => {
    const t = Math.round(secs);
    return t < 3600 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : Format.fmtTime(t);
  };

  /** Distance et vitesse moyenne réelles d'un intervalle, relief compris : "2,6 km", "19,5 km/h" ou "4:20/km". */
  const intervalDistance = (x) => (x.to - x.from < 1000 ? `${nf(Math.round((x.to - x.from) / 10) * 10)} m` : `${nf((x.to - x.from) / 1000, 2)} km`);
  const intervalSpeed = (x, foot) => {
    const v = (x.to - x.from) / x.secs;
    return foot ? fmtPace(v) : `${nf(v * 3.6, 1)} km/h`;
  };

  let athlete = null; // réglages de l'athlète : { bike, foot }
  let sessions = [];
  let sport = 'ride';
  let start = null; // [lng, lat]
  let startMarker = null;
  let vias = []; // [{ at: [lng, lat], marker }]
  let picking = null; // 'start' | 'via' | null
  let controller = null; // génération en cours
  let routes = [];
  let selected = 0;
  let viewChoice = null; // 'slope' | 'plain' ; null : pentes, sauf si une séance est posée
  let terrain = null; // placement des intervalles : null = comme prévu
  let routeLayer = null;
  let hoverMarker = null;
  let chart = null;

  /** Prévient le panneau du téléphone (map-sheet.js). */
  const emit = (type, detail) => document.dispatchEvent(new CustomEvent(type, { detail }));

  const isFoot = () => sport !== 'ride';
  const sessionOf = () => sessions.find((x) => x.id === $('routeSession').value) || null;
  const hasIntervals = (session) => Boolean(session && session.steps.some(W.isWork));

  /** Groupe de boutons exclusifs (data-value). */
  function segmented(id, onChange) {
    const el = $(id);
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (btn && !btn.classList.contains('active')) {
        setSegment(id, btn.dataset.value);
        if (onChange) onChange(btn.dataset.value);
      }
    });
  }
  function setSegment(id, value) {
    $(id).querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.value === value);
      b.setAttribute('aria-pressed', String(b.dataset.value === value));
    });
  }

  // ── Réglages et séances de l'athlète ─────────────────────────
  const qs = `athleteId=${encodeURIComponent(TrackMap.athleteId)}`;
  const athleteReady = TrackMap.getJson(`/api/map/route-profile?${qs}`)
    .then((p) => {
      athlete = p;
      if (!$('routePower').value) $('routePower').value = p.bike.power;
      $('routeZone').innerHTML = p.foot.zones.map((z, i) => `<option value="${i}">${z.name} (${fmtPace(z.speed)})</option>`).join('');
      syncFields();
    })
    .catch(() => showMessage("Réglages de l'athlète indisponibles : recharge la page.", 'error'));
  TrackMap.getJson(`/api/map/route-sessions?${qs}`)
    .then((r) => {
      sessions = r.sessions;
      renderSessions();
    })
    .catch(() => { $('routeSessionHint').textContent = 'Séances planifiées indisponibles'; });

  function renderSessions() {
    const current = $('routeSession').value;
    const list = sessions.filter((x) => (x.sport === 'ride') === !isFoot());
    const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    $('routeSession').innerHTML = `<option value="">Aucune : parcours libre</option>${list
      .map((x) => `<option value="${escHtml(x.id)}">${escHtml(`${day(x.date)} · ${x.name} · ${Format.fmtTime(x.duration)}`)}</option>`)
      .join('')}`;
    if (list.some((x) => x.id === current)) $('routeSession').value = current;
  }

  // ── Formulaire ───────────────────────────────────────────────
  const num = (id) => {
    const v = parseFloat($(id).value);
    return v > 0 ? v : null;
  };
  /** "2h30", "2:30", "2h", "90min" ou "90" (minutes) -> secondes ; null si vide, NaN si illisible. */
  function parseDuration(text) {
    const s = text.trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    let m = s.match(/^(\d{1,2})[h:](\d{1,2})?(?:m|min)?$/);
    if (m) return (Number(m[1]) * 60 + Number(m[2] || 0)) * 60 || NaN;
    m = s.match(/^(\d{1,3})(?:m|min)?$/);
    return m ? Number(m[1]) * 60 || NaN : NaN;
  }

  const terrainChoices = () => (isFoot()
    ? [['', 'Comme prévu'], ['climb', 'Montée'], ['flat', 'Plat'], ['rolling', 'Vallonné'], ['descent', 'Descente']]
    : [['', 'Comme prévu'], ['climb', 'Montée']]);

  function syncFields() {
    const session = sessionOf();
    document.querySelectorAll('#routeForm [data-sport]').forEach((el) => {
      el.style.display = (el.dataset.sport === 'foot') === isFoot() && !(session && 'free' in el.dataset) ? '' : 'none';
    });
    document.querySelectorAll('#routeForm [data-free]:not([data-sport])').forEach((el) => { el.style.display = session ? 'none' : ''; });
    $('routeTerrainField').style.display = hasIntervals(session) ? '' : 'none';
    const n = session ? session.steps.filter(W.isWork).length : 0;
    $('routeSessionHint').textContent = !session
      ? 'Facultatif : 4 prochaines semaines'
      : `${Format.fmtTime(session.duration)}${n ? `, ${n} intervalle${n > 1 ? 's' : ''}` : ', endurance continue'} : fixe la durée et l'intensité`;

    // Distance et durée ensemble : l'intensité est un résultat, plus une consigne.
    const both = Boolean(num('routeDistance') && parseDuration($('routeDuration').value) > 0);
    $('routePower').disabled = $('routeZone').disabled = both;
    const computed = 'Calculée : distance et durée la fixent';
    const ftp = athlete && athlete.bike.ftp;
    $('routePowerHint').textContent = both ? computed : num('routePower') && ftp ? `${Math.round((num('routePower') / ftp) * 100)} % de ta FTP` : 'Sert à estimer la durée';
    $('routeZoneHint').textContent = both ? computed : 'Allure à plat, sert à estimer la durée';
    $('routeBearing').disabled = vias.length > 0;

    if (!athlete) return;
    $('routeRider').textContent = isFoot()
      ? athlete.foot.hasThreshold
        ? `Durées estimées d'après l'allure seuil (${fmtPace(athlete.foot.threshold)}) et le dénivelé.`
        : `Allure seuil non renseignée : durées estimées avec ${fmtPace(athlete.foot.threshold)}. Règle-la dans l'onglet Athlète.`
      : `Durées estimées d'après le poids (${athlete.bike.weight ? `${nf(athlete.bike.weight)} kg` : '75 kg par défaut'}), la puissance et le dénivelé, sans vent.`;
  }
  $('routeForm').addEventListener('input', syncFields);
  // L'intensité, le vélo ou la zone changent : les parcours importés ou enregistrés sont recalculés.
  $('routeForm').addEventListener('change', (e) => {
    if (['routePower', 'routeZone', 'routeBike', 'routeDuration', 'routeDistance'].includes(e.target.id)) refreshExternals();
  });

  function renderTerrainChoices() {
    const list = terrainChoices();
    if (!list.some(([v]) => v === (terrain || ''))) terrain = null;
    $('routeTerrain').innerHTML = list.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    $('routeTerrain').value = terrain || '';
    $('terrainSwitch').innerHTML = list.map(([v, l]) => `<button type="button" data-value="${v}">${l}</button>`).join('');
    setSegment('terrainSwitch', terrain || '');
  }

  function setSport(value) {
    const wasFoot = isFoot();
    sport = value;
    setSegment('routeSport', value);
    if (wasFoot !== isFoot()) renderSessions();
    renderTerrainChoices();
    syncFields();
    keepExternals();
  }
  segmented('routeSport', setSport);
  segmented('routeMode', (v) => { $('routeModeHint').style.display = v === 'existing' ? '' : 'none'; });
  $('routeSession').addEventListener('change', () => {
    const session = sessionOf();
    viewChoice = null;
    if (session && session.sport !== sport) setSport(session.sport);
    else {
      syncFields();
      keepExternals();
    }
  });
  $('routeTerrain').addEventListener('change', () => applyTerrain($('routeTerrain').value || null));
  segmented('terrainSwitch', (v) => applyTerrain(v || null));

  /** Modèle d'effort du sport choisi. */
  function modelFor(effort) {
    return isFoot()
      ? R.footModel({ sport, effort })
      : R.bikeModel({ weight: athlete.bike.weight, bike: $('routeBike').value, effort });
  }

  // ── Départ ───────────────────────────────────────────────────
  function setStart(lngLat, label) {
    start = lngLat;
    if (!startMarker) {
      startMarker = L.marker([lngLat[1], lngLat[0]], {
        draggable: true,
        title: 'Départ (déplaçable)',
        icon: L.divIcon({ className: 'route-start', iconSize: [20, 20] }),
      }).addTo(map);
      startMarker.on('dragend', () => {
        const p = startMarker.getLatLng();
        setStart([p.lng, p.lat], 'Point choisi sur la carte');
      });
    } else startMarker.setLatLng([lngLat[1], lngLat[0]]);
    $('routeStartLabel').textContent = label;
    showMessage('');
  }

  function setPicking(kind) {
    picking = kind;
    TrackMap.picking = Boolean(kind); // suspend l'infobulle des sorties
    map.getContainer().classList.toggle('picking', Boolean(kind));
    $('routePick').classList.toggle('active', kind === 'start');
    $('routeAddVia').classList.toggle('active', kind === 'via');
    $('routeAddVia').textContent = kind === 'via' ? 'Terminer' : 'Ajouter des points sur la carte';
    if (kind === 'start') $('routeStartLabel').textContent = 'Clique sur la carte pour placer le départ…';
    else if (!start) $('routeStartLabel').textContent = 'Aucun départ choisi';
    renderVias();
    emit('cap:picking', { kind });
  }
  function togglePicking(kind) {
    setPicking(picking === kind ? null : kind);
    if (picking) $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  $('routePick').addEventListener('click', () => togglePicking('start'));
  $('routeAddVia').addEventListener('click', () => togglePicking('via'));
  map.on('click', (e) => {
    const p = [e.latlng.lng, e.latlng.lat];
    if (picking === 'start') {
      setStart(p, 'Point choisi sur la carte');
      setPicking(null);
    } else if (picking === 'via') addVia(p);
  });

  // ── Points de passage (dans l'ordre d'ajout) ─────────────────
  function addVia(at) {
    if (vias.length >= MAX_VIAS) return showMessage(`${MAX_VIAS} points de passage au maximum.`, 'warning');
    const via = { at };
    via.marker = L.marker([at[1], at[0]], { draggable: true, title: 'Point de passage : glisse pour déplacer, clique pour retirer' })
      .on('dragend', () => {
        const p = via.marker.getLatLng();
        via.at = [p.lng, p.lat];
      })
      .on('click', () => {
        via.marker.remove();
        vias = vias.filter((v) => v !== via);
        renderVias();
      })
      .addTo(map);
    vias.push(via);
    renderVias();
  }
  function renderVias() {
    vias.forEach((v, i) => v.marker.setIcon(L.divIcon({ className: 'route-via', html: String(i + 1), iconSize: [24, 24] })));
    $('routeClearVias').style.display = vias.length ? '' : 'none';
    $('routeViaLabel').textContent = picking === 'via'
      ? 'Clique sur la carte, dans l’ordre du parcours. Clique sur un point pour le retirer.'
      : vias.length ? `${vias.length} point${vias.length > 1 ? 's' : ''}, dans l'ordre d'ajout` : 'Aucun point imposé (facultatif)';
    syncFields();
  }
  $('routeClearVias').addEventListener('click', () => {
    vias.forEach((v) => v.marker.remove());
    vias = [];
    renderVias();
  });

  $('routeLocate').addEventListener('click', () => {
    setPicking(null);
    if (!navigator.geolocation) return showMessage('Géolocalisation indisponible dans ce navigateur.', 'error');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setStart([pos.coords.longitude, pos.coords.latitude], 'Ma position');
        map.setView([pos.coords.latitude, pos.coords.longitude], 13);
      },
      () => showMessage('Position refusée ou introuvable. Choisis le départ sur la carte.', 'error'),
      { timeout: 10000 }
    );
  });

  /** Sorties du même groupe de sports (vélo, ou course et trail) dont la trace est chargée. */
  const ownTracks = () => TrackMap.activities().filter((a) => (a.sport === 'ride') === !isFoot() && a.track && a.track.full.lines.length);

  /** Point de départ le plus fréquent des sorties (secteurs de ~300 m). */
  function usualStart() {
    const cells = new Map();
    for (const a of ownTracks()) {
      const line = a.track.full.lines[0];
      const p = TrackMap.toLngLat(line[0], line[1]);
      const key = `${Math.round(p[0] * 250)}:${Math.round(p[1] * 350)}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(p);
    }
    const best = [...cells.values()].sort((a, b) => b.length - a.length)[0];
    return best ? [R.median(best.map((p) => p[0])), R.median(best.map((p) => p[1]))] : null;
  }
  $('routeUsual').addEventListener('click', async () => {
    setPicking(null);
    $('routeStartLabel').textContent = 'Recherche du départ habituel…';
    await TrackMap.ready;
    const p = usualStart();
    if (!p) {
      $('routeStartLabel').textContent = 'Aucun départ choisi';
      return showMessage('Aucune sortie avec GPS dans ce sport : choisis le départ sur la carte.', 'error');
    }
    setStart(p, `Départ habituel de tes sorties ${isFoot() ? 'à pied' : 'vélo'}`);
    map.setView([p[1], p[0]], 13);
  });

  // ── BRouter ──────────────────────────────────────────────────
  // Limite de débit du service : attente puis reprise automatique (annulable).
  const RETRY_WAITS_S = [8, 15, 30];
  const SEARCHING = 'Recherche de boucles… 20 à 60 secondes en général.';
  const pause = (seconds, signal) => new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new DOMException('', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, seconds * 1000);
    signal.addEventListener('abort', stop, { once: true });
  });

  // Demandes espacées, et pause commune à toutes quand le service est saturé.
  const SPACING_MS = 400;
  let nextSlot = 0;
  async function takeSlot(signal) {
    while (Date.now() < nextSlot) await pause((nextSlot - Date.now()) / 1000, signal);
    nextSlot = Date.now() + SPACING_MS;
  }

  /**
   * Profil « route, revêtu uniquement » : BRouter n'en propose pas, l'appli lui envoie le sien
   * (public/brouter/road-paved.brf), qu'il garde temporairement. Renvoie son identifiant.
   */
  let pavedProfile = null;
  function getPavedProfile() {
    if (!pavedProfile) {
      pavedProfile = (async () => {
        const text = await (await fetch(`/brouter/road-paved.brf?v=${(window.__MAP_BOOTSTRAP__ || {}).assetV || ''}`)).text();
        const res = await fetch(`${BROUTER}/profile`, { method: 'POST', body: text, referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(20000) });
        const body = await res.json();
        if (!res.ok || !body.profileid || body.error) throw new Error(body.error || `HTTP ${res.status}`);
        return body.profileid;
      })().catch((e) => {
        console.warn('[parcours] profil route', e);
        pavedProfile = null;
        throw Object.assign(new Error('BRouter ne peut pas garantir de routes revêtues pour le moment. Réessaie dans quelques minutes.'), { fatal: true });
      });
    }
    return pavedProfile;
  }

  async function brouter(points, type, signal, attempt = 0) {
    const profile = type.pavedOnly ? await getPavedProfile() : type.profile;
    await takeSlot(signal);
    const lonlats = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join('|');
    const params = Object.entries(type.params || {}).map(([k, v]) => `&profile:${k}=${v}`).join('');
    let res;
    let text = '';
    try {
      // Pas de referrer : le service n'a pas à connaître l'adresse de l'appli.
      res = await fetch(`${BROUTER}?lonlats=${encodeURIComponent(lonlats)}&profile=${profile}${params}&alternativeidx=0&format=geojson`, {
        signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : signal,
        referrerPolicy: 'no-referrer',
      });
      text = await res.text();
    } catch (e) {
      if (signal.aborted) throw e;
      throw new Error("Le service d'itinéraires BRouter ne répond pas. Réessaie dans un moment.");
    }
    // Saturation : 429 / 403, ou calcul interrompu par le « watchdog » du service (HTTP 400).
    if (res.status === 429 || res.status === 403 || (!res.ok && /watchdog/.test(text))) {
      if (attempt < RETRY_WAITS_S.length) {
        showMessage('BRouter est très sollicité : reprise automatique dans quelques secondes…');
        nextSlot = Math.max(nextSlot, Date.now() + RETRY_WAITS_S[attempt] * 1000);
        await takeSlot(signal);
        showMessage(SEARCHING);
        return brouter(points, type, signal, attempt + 1);
      }
      throw Object.assign(new Error("BRouter limite les demandes. Réessaie dans quelques minutes."), { fatal: true });
    }
    // Profil envoyé puis oublié par le service : on le renvoie une fois.
    if (!res.ok && type.pavedOnly && /profile/i.test(text) && attempt < RETRY_WAITS_S.length) {
      pavedProfile = null;
      return brouter(points, type, signal, RETRY_WAITS_S.length);
    }
    let feature = null;
    try { feature = JSON.parse(text).features[0]; } catch (e) { /* message d'erreur en texte brut */ }
    if (!res.ok || !feature) throw new Error('Aucune route praticable trouvée entre ces points pour ce sport.');
    return { coords: feature.geometry.coordinates, messages: feature.properties.messages };
  }

  /** Index des routes déjà parcourues dans ce groupe de sports (traces complètes), construit une fois. */
  const knownCache = {};
  async function getKnown() {
    await TrackMap.ready;
    const group = isFoot() ? 'foot' : 'ride';
    if (group in knownCache) return knownCache[group];
    const tracks = ownTracks();
    if (!tracks.length) return (knownCache[group] = null);
    const index = new R.KnownRoads(start[1]);
    for (const a of tracks) {
      index.add(a.track.full.lines.map((xy) => {
        const seg = [];
        for (let i = 0; i < xy.length; i += 2) seg.push(TrackMap.toLngLat(xy[i], xy[i + 1]));
        return seg;
      }));
    }
    return (knownCache[group] = index);
  }

  // ── Parcours connus : bibliothèque et sorties passées ────────
  const libraryCoords = new Map(); // id -> tracé déjà téléchargé
  const lineOf = (a) => a.track.full.lines.flatMap((xy) => {
    const pts = [];
    for (let i = 0; i < xy.length; i += 2) pts.push(TrackMap.toLngLat(xy[i], xy[i + 1]));
    return pts;
  });
  const dayOf = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

  async function knownCandidates(size, signal) {
    const sameGroup = (s) => (s === 'ride') === !isFoot();
    const saved = (await RouteTool.library.list())
      .filter((r) => sameGroup(r.sport) && r.dist < size * 1.6 && r.dist > size * 0.3)
      .sort((a, b) => Math.abs(a.dist - size) - Math.abs(b.dist - size))
      .slice(0, 30);
    const fromLibrary = [];
    for (const r of saved) {
      if (signal.aborted) throw new DOMException('', 'AbortError');
      if (!libraryCoords.has(r.id)) {
        const full = await RouteTool.library.get(r.id).catch(() => null);
        if (!full) continue;
        libraryCoords.set(r.id, full.coords);
      }
      fromLibrary.push({ name: r.name, origin: 'Bibliothèque', coords: libraryCoords.get(r.id), ascent: r.ascent, otherSport: r.sport !== sport, full: async () => libraryCoords.get(r.id) });
    }
    const outings = ownTracks()
      .filter((a) => a.km * 1000 < size * 1.6 && a.km * 1000 > size * 0.3)
      .map((a) => ({
        name: a.name || 'Sortie',
        origin: `Sortie du ${dayOf(a.date)}`,
        coords: lineOf(a),
        ascent: a.up ?? null,
        otherSport: a.sport !== sport,
        full: async () => (await TrackMap.getJson(`/api/map/activity/${encodeURIComponent(a.id)}/route`)).coords,
      }));
    return [...fromLibrary, ...outings];
  }

  /** Parcours complet depuis le départ voulu : tracé d'origine et raccords, ou tracé refait par la route si le revêtement est garanti. */
  async function buildKnown(c, request, model, known, signal) {
    const { type } = model;
    let coords;
    let unpaved = null;
    let { laid } = c;
    if (type.pavedOnly) {
      // Les sorties passées n'indiquent pas le revêtement : le tracé est recalculé, donc vérifié.
      const { coords: raw, messages } = await brouter(K.waypoints(laid, start), type, signal);
      unpaved = R.unpavedShare(messages);
      if (unpaved !== 0) throw new Error('Aucun parcours connu entièrement revêtu.');
      coords = R.removeSpurs(raw);
    } else {
      const full = await c.full();
      if (full.length < 2) throw new Error('Tracé vide.');
      laid = K.fromStart(full, start);
      const [a, b] = [laid.coords[0], laid.coords[laid.coords.length - 1]];
      const before = laid.gaps[0] ? (await brouter([start, a], type, signal)).coords : null;
      const after = laid.gaps[1] ? (await brouter([b, start], type, signal)).coords : null;
      coords = K.join(before, laid.coords, after);
    }
    const m = { ...R.measure(coords, known), unpaved };
    m.effort = model.effort || null;
    m.duration = m.effort ? model.duration(m.dist, m.ascent) : null;
    if (request.distance && request.duration) {
      m.duration = request.duration;
      m.effort = model.effortFor(m.dist, m.ascent, request.duration);
    }
    const added = K.addedLength(coords, laid);
    return {
      ...m, coords, request, model, added,
      title: c.name,
      origin: c.origin,
      fidelity: type.pavedOnly ? K.overlap(c.coords, coords) : null,
      viasMet: request.vias.filter((v) => K.nearest(coords, v).d <= K.ON_ROUTE_M).length,
      score: K.score({ dist: m.dist, ascent: m.ascent, added, coords, otherSport: c.otherSport }, start, request, model),
    };
  }

  async function findKnown(request, model, known, signal) {
    const size = request.distance || R.distanceFor(model, request.duration, request.ascent);
    const ranked = K.rank(await knownCandidates(size, signal), start, request, model);
    if (!ranked.length) throw new Error('Aucun parcours connu assez proche de ces critères et de ce départ. Change la durée, la distance ou le départ, ou génère un nouveau parcours.');
    const found = [];
    let lastError = null;
    for (const [i, c] of ranked.entries()) {
      if (found.length === 3) break;
      showMessage(`Parcours connus : préparation de « ${c.name} »…`);
      try {
        found.push(await buildKnown(c, request, model, known, signal));
      } catch (e) {
        if (signal.aborted) throw e;
        lastError = e;
        if (e.fatal) break;
      }
      $('routeProgress').firstElementChild.style.width = `${((i + 1) / ranked.length) * 100}%`;
    }
    if (!found.length) throw lastError;
    return found.sort((a, b) => a.score - b.score);
  }

  // ── Génération ───────────────────────────────────────────────
  function showMessage(text, kind = 'info') {
    const el = $('routeMessage');
    el.className = `alert alert-${kind}`;
    el.textContent = text;
    el.style.display = text ? '' : 'none';
  }

  function setBusy(busy) {
    $('routeSubmit').textContent = busy ? 'Annuler' : 'Générer des parcours';
    $('routeSubmit').classList.toggle('secondary', busy);
    $('routeProgress').style.display = busy ? '' : 'none';
    if (busy) $('routeProgress').firstElementChild.style.width = '3%';
  }

  $('routeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (controller) return controller.abort();

    const session = sessionOf();
    const duration = session ? session.duration : parseDuration($('routeDuration').value);
    const distance = session ? null : num('routeDistance');
    if (Number.isNaN(duration)) return showMessage('Durée illisible : écris par exemple 1h30 ou 90 (minutes).', 'error');
    if (!duration && !distance) return showMessage('Indique une durée ou une distance, ou choisis une séance.', 'error');
    if (!start) return showMessage('Choisis un point de départ.', 'error');
    if (!athlete) return showMessage("Réglages de l'athlète en cours de chargement : réessaie dans un instant.", 'warning');
    if (!session && !isFoot() && !num('routePower') && !(duration && distance)) return showMessage('Indique une puissance moyenne pour estimer la durée.', 'error');

    const effort = session ? W.averageEffort(session.steps) : isFoot() ? athlete.foot.zones[Number($('routeZone').value)].speed : num('routePower');
    const model = modelFor(effort);
    const request = {
      duration,
      distance: distance ? distance * 1000 : null,
      ascent: num('routeAscent'),
      mode: document.querySelector('#routeMode .active').dataset.value,
      bearing: $('routeBearing').value === '' ? null : Number($('routeBearing').value),
      vias: vias.map((v) => [...v.at]),
      sport,
      session,
    };
    const wanted = hasIntervals(session) ? terrain : null;
    const own = (controller = new AbortController());
    setPicking(null);
    const kept = routes.filter((r) => r.external);
    clearRoutes();
    setBusy(true);
    showMessage('Préparation des routes déjà parcourues…');
    $('routeResults').style.display = 'none';
    try {
      const known = await getKnown();
      if (own.signal.aborted) throw new DOMException('', 'AbortError');
      if (!known && (request.mode === 'known' || request.mode === 'new')) throw new Error('Aucune sortie avec GPS dans ce sport : choisis « Peu importe ».');
      if (request.mode !== 'existing') showMessage(SEARCHING);
      const found = request.mode === 'existing' ? await findKnown(request, model, known, own.signal) : await R.generate([...start], request, {
        route: (points, type) => brouter(points, type, own.signal),
        known,
        model,
        // Terrain demandé pour les intervalles : il compte dans le choix des parcours.
        extraScore: wanted ? (coords, m) => (1 - (W.plan(coords, m.ascent, session.steps, model, wanted).quality || 0)) * 1.5 : null,
        onProgress: (done, total) => { $('routeProgress').firstElementChild.style.width = `${(done / Math.max(total, 16)) * 100}%`; },
      });
      if (own.signal.aborted) throw new DOMException('', 'AbortError');
      routes = [...found.map((r, i) => ({ ...r, request, model, title: r.title || `Parcours ${i + 1}` })), ...kept];
      planWorkouts();
      showMessage('');
      select(0);
    } catch (err) {
      if (own.signal.aborted) showMessage('Recherche annulée.');
      else showMessage(err.message, 'error');
      if (kept.length) {
        routes = kept;
        select(0, false);
      }
    } finally {
      controller = null;
      setBusy(false);
    }
  });

  // ── Parcours importés ou ouverts depuis la bibliothèque ──────
  /** Recalcule durée et séance avec le sport, l'intensité et la séance choisis dans le formulaire. */
  function refreshExternal(r) {
    const session = sessionOf();
    const effort = session ? W.averageEffort(session.steps) : isFoot() ? athlete.foot.zones[Number($('routeZone').value)].speed : num('routePower');
    r.request = { duration: session ? session.duration : null, distance: null, ascent: null, mode: 'any', bearing: null, vias: [], sport, session };
    r.model = modelFor(effort);
    r.effort = effort;
    r.duration = effort ? r.model.duration(r.dist, r.ascent) : null;
  }
  function refreshExternals() {
    if (!athlete || controller || !routes.some((r) => r.external)) return;
    routes.filter((r) => r.external).forEach(refreshExternal);
    planWorkouts();
    select(selected, false);
  }
  /** Sport ou séance changés : les parcours générés ne correspondent plus, les autres sont recalculés. */
  function keepExternals() {
    const current = routes[selected];
    const kept = routes.filter((r) => r.external);
    if (!kept.length || !athlete) return clearRoutes();
    routes = kept;
    selected = Math.max(0, kept.indexOf(current));
    refreshExternals();
  }
  /** Affiche un parcours { name, sport, coords, id (bibliothèque) } à côté des autres. */
  async function openExternal({ name, sport: wanted, coords, id = null, source = 'import' }) {
    await athleteReady;
    if (!athlete) throw new Error("Réglages de l'athlète indisponibles : recharge la page.");
    if (controller) throw new Error('Une recherche est en cours : attends la fin ou annule-la.');
    if (wanted !== sport) {
      const session = sessionOf();
      if (session && session.sport !== wanted) $('routeSession').value = '';
      setSport(wanted);
    }
    const already = id ? routes.findIndex((r) => r.libraryId === id) : -1;
    if (already >= 0) return select(already);
    const r = { ...R.measure(coords), known: null, unpaved: null, coords, title: name, external: true, source, libraryId: id };
    refreshExternal(r);
    routes = [...routes, r];
    planWorkouts();
    showMessage(hasElevation(r) ? '' : "Ce fichier ne contient pas l'altitude : dénivelé et pentes inconnus, durée estimée comme sur du plat.", 'warning');
    select(routes.length - 1);
  }
  /** Le parcours vient d'être supprimé de la bibliothèque : il reste affiché, à nouveau enregistrable. */
  function forgetLibraryId(id) {
    for (const r of routes) if (r.libraryId === id) r.libraryId = null;
    if (routes.length) select(selected, false);
  }
  const hasElevation = (r) => r.coords.filter((c) => Number.isFinite(c[2])).length > r.coords.length / 2;

  // ── Résultats ────────────────────────────────────────────────
  const pct = (v) => `${Math.round(v * 100)} %`;

  function stat(label, value, gap) {
    const off = gap != null && Math.abs(gap) > 0.1;
    const note = gap == null ? '' : `<span class="${off ? 'route-gap-off' : ''}">${Math.abs(gap) < 0.01 ? 'cible atteinte' : `${gap > 0 ? '+' : '−'}${Math.max(1, Math.round(Math.abs(gap) * 100))} % / cible`}</span>`;
    return `<div><dt>${label}</dt><dd>${value}${note}</dd></div>`;
  }

  /** Pose la séance sur chaque parcours, selon le terrain choisi. */
  function planWorkouts() {
    for (const r of routes) {
      const { session } = r.request;
      r.plan = hasIntervals(session) ? W.plan(r.coords, r.ascent, session.steps, r.model, terrain) : null;
    }
  }
  function applyTerrain(value) {
    terrain = value;
    $('routeTerrain').value = value || '';
    setSegment('terrainSwitch', value || '');
    if (!routes.length) return;
    planWorkouts();
    select(selected, false);
  }
  const planDuration = (plan) => plan.segments.reduce((sum, x) => sum + x.secs, 0);

  /** Zone dont l'allure à plat contient `speed`. */
  const zoneOf = (speed) => athlete.foot.zones.find((z) => z.max == null || speed <= z.max).name;

  // Téléphone / tablette : feuille de partage du système, pour envoyer le GPX vers une appli installée.
  const canShareGpx = (() => {
    try {
      return window.matchMedia('(pointer: coarse)').matches && Boolean(navigator.canShare)
        && navigator.canShare({ files: [new File(['<gpx/>'], 'parcours.gpx', { type: 'application/gpx+xml' })] });
    } catch (_) {
      return false;
    }
  })();

  /** Charge estimée d'un parcours libre : intensité relative au seuil (à vélo, la puissance normalisée dépasse la moyenne d'environ 10 %). */
  function loadOf(r) {
    const foot = r.request.sport !== 'ride';
    const ref = foot ? athlete.foot.hasThreshold && athlete.foot.threshold : athlete.bike.ftp;
    if (!ref || !r.duration || !r.effort) return null;
    const intensity = (r.effort * (foot ? 1 : 1.1)) / ref;
    return (r.duration / 3600) * intensity * intensity * 100;
  }

  /** L'essentiel d'un parcours, pour le panneau du téléphone. */
  function summaryOf(r) {
    const { session } = r.request;
    const foot = r.request.sport !== 'ride';
    const duration = r.plan ? planDuration(r.plan) : r.duration;
    const load = session ? null : loadOf(r);
    return {
      title: r.title,
      sub: [
        SPORT_LABEL[r.request.sport],
        session && session.name,
        foot && duration && `allure moyenne ${fmtPace(r.dist / duration)}`,
        !foot && !session && r.effort && `${Math.round(r.effort)} W`,
        load && `charge ${nf(load)}`,
      ].filter(Boolean).join(' · '),
      dist: `${nf(r.dist / 1000, 1)} km`,
      ascent: hasElevation(r) ? `${nf(r.ascent)} m` : 'Inconnu',
      duration: duration ? Format.fmtTime(duration) : '–',
      saved: Boolean(r.libraryId),
      slopes: hasElevation(r),
      view: viewOf(r),
    };
  }

  function cardHtml(r, i) {
    const q = r.request;
    const foot = q.sport !== 'ride';
    const free = !q.session;
    const solved = q.distance && q.duration; // distance + durée : intensité calculée
    const duration = r.plan ? planDuration(r.plan) : r.duration;
    const rows = [
      stat('Distance', `${nf(r.dist / 1000, 1)} km`, q.distance ? r.dist / q.distance - 1 : null),
      stat('D+', hasElevation(r) ? `${nf(r.ascent)} m` : 'inconnu', q.ascent ? r.ascent / q.ascent - 1 : null),
    ];
    if (duration) rows.push(stat('Durée estimée', Format.fmtTime(duration), q.duration && !q.distance ? duration / q.duration - 1 : null));
    if (foot && duration) rows.push(stat('Allure moyenne', fmtPace(r.dist / duration)));
    if (free && r.effort) {
      if (foot) rows.push(stat(solved ? 'Intensité nécessaire' : 'Zone', `${zoneOf(r.effort)} (${fmtPace(r.effort)} à plat)`));
      else rows.push(stat(solved ? 'Puissance nécessaire' : 'Puissance moyenne', `${Math.round(r.effort)} W`));
      const load = loadOf(r);
      if (load) rows.push(stat('Charge estimée', nf(load)));
    }
    if (r.plan && terrain) {
      const ok = r.plan.intervals.filter((x) => x.complete && x.quality >= 0.6).length;
      rows.push(stat(`Intervalles : ${W.TERRAINS[terrain].toLowerCase()}`, `${ok} sur ${r.plan.intervals.length}`));
    }
    if (r.origin) {
      rows.push(stat('Origine', escHtml(r.origin)));
      rows.push(stat('Trajet ajouté', r.added > 50 ? `${nf(r.added / 1000, 1)} km` : 'aucun'));
      if (r.fidelity != null) rows.push(stat('Tracé d’origine suivi', pct(r.fidelity)));
      if (q.vias.length) rows.push(stat('Points de passage', `${r.viasMet} sur ${q.vias.length}`));
    }
    if (r.known != null) rows.push(stat('Routes connues', pct(r.known)));
    if (r.unpaved != null) rows.push(stat(q.sport === 'trail' ? 'Chemins et sentiers' : 'Non revêtu', pct(r.unpaved)));
    return `<article class="route-card${i === selected ? ' selected' : ''}" data-i="${i}">
      <button type="button" class="route-card-title" aria-pressed="${i === selected}">${escHtml(r.title)}</button>
      <dl>${rows.join('')}</dl>
      <div class="route-card-actions">
        ${canShareGpx ? '<button type="button" class="btn-sm route-share">Partager le GPX</button>' : ''}
        <button type="button" class="${canShareGpx ? 'btn-ghost ' : ''}btn-sm route-download">Télécharger${canShareGpx ? '' : ' le GPX'}</button>
        <button type="button" class="btn-ghost btn-sm route-save"${r.libraryId ? ' disabled' : ''}>${r.libraryId ? 'Enregistré' : 'Enregistrer'}</button>
      </div>
    </article>`;
  }

  /** Tableau des intervalles et bilan de l'ajustement de la séance. */
  function renderWorkout() {
    const r = routes[selected];
    const plan = r && r.plan;
    $('routeWorkout').style.display = plan ? '' : 'none';
    $('routeIntervals').innerHTML = '';
    $('routeIntervals').style.display = viewOf(r) === 'plain' ? '' : 'none';
    if (!plan) return;
    const { session } = r.request;
    const foot = r.request.sport !== 'ride';
    const inside = plan.intervals.filter((x) => x.quality >= 0.6 && x.complete).length;
    const missing = plan.intervals.filter((x) => !x.complete).length;
    let text;
    if (plan.failed) text = 'Impossible de décaler les intervalles sur ce parcours : séance posée comme prévu.';
    else if (!plan.adjusted) text = 'Séance posée sur le parcours avec les durées prévues. Choisis un terrain pour décaler les intervalles.';
    else {
      const first = plan.steps.findIndex(W.isWork);
      const last = plan.steps.length - 1 - [...plan.steps].reverse().findIndex(W.isWork);
      const inner = plan.steps.slice(first, last).filter((x) => !W.isWork(x)); // récupérations entre intervalles
      const range = (list, key) => {
        const v = list.map((x) => x[key]);
        const [lo, hi] = [Math.min(...v), Math.max(...v)];
        return lo === hi ? fmtClock(lo) : `${fmtClock(lo)} à ${fmtClock(hi)}`;
      };
      text = `${inside} intervalle${inside > 1 ? 's' : ''} sur ${plan.intervals.length} en terrain « ${W.TERRAINS[terrain].toLowerCase()} ». `
        + `Avant le premier : ${fmtClock(sumUntilWork(plan.steps, 'secs'))} (prévu ${fmtClock(sumUntilWork(plan.steps, 'planned'))}).`
        + (inner.length ? ` Récupérations : ${range(inner, 'secs')} (prévu ${range(inner, 'planned')}).` : '')
        + ' Durée et intensité des intervalles inchangées.';
    }
    if (missing) text += ` Attention : parcours trop court, ${missing} intervalle${missing > 1 ? 's' : ''} incomplet${missing > 1 ? 's' : ''}.`;
    $('routeWorkoutSummary').textContent = text;
    const save = $('routeSaveSession');
    save.style.display = plan.adjusted && !(window.__MAP_BOOTSTRAP__ || {}).readOnly ? '' : 'none'; // séance non modifiable par un compte athlète
    save.disabled = !session.rewritable;
    save.title = session.rewritable ? '' : 'Cette séance contient des consignes que l’appli ne sait pas réécrire : modifie-la dans Intervals.icu.';

    const rows = plan.intervals.map((x) => `<tr data-no="${x.no}">
      <td><span class="route-no" style="background:${intervalColor(x.step.zone)}">${x.no}</span></td>
      <td>${ZONE_NAMES[x.step.zone]}<span class="caption"> ${foot ? `${fmtPace(x.step.effort)} à plat` : `${Math.round(x.step.effort)} W`}</span></td>
      <td>${fmtClock(x.secs)}</td>
      <td>${intervalDistance(x)}</td>
      <td>${intervalSpeed(x, foot)}</td>
      <td>${nf(x.from / 1000, 1)} à ${nf(x.to / 1000, 1)} km</td>
      <td>${x.terrain ? W.TERRAINS[x.terrain] : '–'} (${x.grade >= 0 ? '+' : '−'}${nf(Math.abs(x.grade) * 100, 1)} %)</td></tr>`);
    $('routeIntervals').innerHTML = `<div class="table-scroll route-intervals"><table>
      <thead><tr><th>N°</th><th>Intensité</th><th>Durée</th><th>Distance</th><th>${foot ? 'Allure moy.' : 'Vitesse moy.'}</th><th>Position</th><th>Terrain</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }
  function sumUntilWork(steps, key) {
    let total = 0;
    for (const x of steps) {
      if (W.isWork(x)) break;
      total += x[key];
    }
    return total;
  }
  $('routeIntervals').addEventListener('mouseover', (e) => {
    const row = e.target.closest('tr[data-no]');
    if (row) showHover(routes[selected].plan.intervals[Number(row.dataset.no) - 1].at);
  });
  $('routeIntervals').addEventListener('mouseleave', () => hideHover());

  // ── Relief ───────────────────────────────────────────────────
  const viewOf = (r) => (!r || !hasElevation(r) ? 'plain' : viewChoice || (r.plan ? 'plain' : 'slope'));
  const slopeName = (x) => (x.kind === 'climb' ? 'Montée' : 'Descente');
  const signed = (grade) => `${grade < 0 ? '−' : ''}${nf(Math.abs(grade) * 100, 1)} %`;

  /** Montées et descentes du parcours, avec le temps estimé à l'intensité moyenne. */
  function reliefOf(r) {
    if (r.relief && r.relief.model === r.model) return r.relief;
    const foot = r.request.sport !== 'ride';
    const grid = r.plan ? r.plan.grid : W.makeGrid(r.coords);
    const times = r.effort ? W.makeClock(grid, r.model, r.ascent, r.effort)(r.effort) : null;
    return (r.relief = { model: r.model, foot, grid, times, slopes: S.slopes(grid, { foot, times }), split: S.split(grid, foot) });
  }

  function renderRelief() {
    const r = routes[selected];
    const box = $('routeRelief');
    const view = viewOf(r);
    $('routeViewRow').style.display = r && hasElevation(r) ? '' : 'none';
    $('routeView').querySelector('[data-value="plain"]').textContent = r && r.plan ? 'Intervalles' : 'Tracé';
    setSegment('routeView', view);
    box.style.display = view === 'slope' ? '' : 'none';
    if (view !== 'slope') return;
    const { foot, grid, slopes, split } = reliefOf(r);
    const part = (keys) => {
      const d = keys.reduce((sum, k) => sum + split.get(k), 0);
      return `${nf(d / 1000, 1)} km (${Math.round((d / grid.dist) * 100)} %)`;
    };
    const legend = [3, 2, 1, 0, -1, -2, -3].map((k) => `<li><i style="background:${SLOPE_COLORS[k]}"></i>${k ? (k > 0 ? 'Montée ' : 'Descente ') : 'Plat, '}${S.classLabel(k, foot)}<strong>${nf(split.get(k) / 1000, 1)} km</strong></li>`).join('');
    const rows = slopes.map((x, i) => {
      const v = x.secs ? x.length / x.secs : null;
      return `<tr data-slope="${i}">
        <td><span class="route-slope-no" style="background:${SLOPE_COLORS[S.classOf(x.kind === 'climb' ? x.grade : -x.grade, foot)]}"></span>${slopeName(x)} ${x.no}${x.category ? `<span class="caption"> ${x.category === 'HC' ? 'hors catégorie' : `cat. ${x.category}`}</span>` : ''}</td>
        <td>${nf(x.from / 1000, 1)} à ${nf(x.to / 1000, 1)} km</td>
        <td>${x.length < 1000 ? `${nf(Math.round(x.length / 10) * 10)} m` : `${nf(x.length / 1000, 1)} km`}</td>
        <td>${x.kind === 'climb' ? '+' : '−'}${nf(x.gain)} m</td>
        <td>${signed(x.kind === 'climb' ? x.grade : -x.grade)}</td>
        <td>${signed(x.kind === 'climb' ? x.maxGrade : -x.maxGrade)}</td>
        <td>${x.secs ? fmtClock(x.secs) : '–'}</td>
        <td>${v ? (foot ? fmtPace(v) : `${nf(v * 3.6, 1)} km/h`) : '–'}</td>
        <td>${x.secs && x.kind === 'climb' ? `${nf(Math.round((x.gain / x.secs) * 360) * 10)} m/h` : '–'}</td></tr>`;
    }).join('');
    box.innerHTML = `<ul class="route-slope-legend">${legend}</ul>
      <p class="caption">En montée : ${part([1, 2, 3])}. Plat : ${part([0])}. En descente : ${part([-1, -2, -3])}. Point bas ${nf(grid.ele.reduce((a, b) => Math.min(a, b)))} m, point haut ${nf(grid.ele.reduce((a, b) => Math.max(a, b)))} m.</p>
      ${rows ? `<div class="table-scroll route-intervals"><table>
        <thead><tr><th>Portion</th><th>Position</th><th>Longueur</th><th>Dénivelé</th><th>Pente moy.</th><th>Pente max</th><th>Temps estimé</th><th>${foot ? 'Allure' : 'Vitesse'}</th><th>VAM</th></tr></thead><tbody>${rows}</tbody></table></div>
        <p class="caption">Temps estimés à l'intensité moyenne du parcours. Pente max mesurée sur 150 m. VAM : vitesse ascensionnelle.</p>`
    : `<p class="caption">Aucune montée ni descente marquée (au moins ${foot ? 15 : 20} m de dénivelé à 3 %).</p>`}`;
  }
  segmented('routeView', (v) => {
    viewChoice = v;
    select(selected, false);
  });

  let slopeHighlight = null;
  function highlightSlope(x) {
    if (slopeHighlight) slopeHighlight.remove();
    slopeHighlight = x ? L.polyline(reliefOf(routes[selected]).grid.at.slice(x.a, x.b + 1).map((p) => [p[1], p[0]]), { color: '#facc15', weight: 14, opacity: 0.6, interactive: false }).addTo(map).bringToBack() : null;
  }
  $('routeRelief').addEventListener('mouseover', (e) => {
    const row = e.target.closest('tr[data-slope]');
    highlightSlope(row ? reliefOf(routes[selected]).slopes[Number(row.dataset.slope)] : null);
  });
  $('routeRelief').addEventListener('mouseleave', () => highlightSlope(null));

  /** Tracé coloré selon la pente (une couche par classe), avec le numéro de chaque montée. */
  function drawSlopes(r) {
    const { foot, grid, slopes } = reliefOf(r);
    const lines = new Map();
    let last = null;
    for (let i = 1; i < grid.n; i++) {
      const k = S.classOf(grid.grade[i], foot);
      const p = [grid.at[i][1], grid.at[i][0]];
      if (k !== last) {
        if (!lines.has(k)) lines.set(k, []);
        lines.get(k).push([[grid.at[i - 1][1], grid.at[i - 1][0]]]);
        last = k;
      }
      lines.get(k).at(-1).push(p);
    }
    for (const [k, pts] of lines) L.polyline(pts, { color: SLOPE_COLORS[k], weight: 5, lineCap: 'butt', interactive: false }).addTo(routeLayer);
    for (const x of slopes) {
      if (x.kind !== 'climb') continue;
      const at = grid.at[x.a];
      L.marker([at[1], at[0]], { keyboard: false, icon: L.divIcon({ className: 'route-climb', html: `<span>▲${x.no}</span>`, iconSize: [30, 20] }) })
        .bindTooltip(`<strong>Montée ${x.no}</strong>${x.category ? ` · ${x.category === 'HC' ? 'hors catégorie' : `cat. ${x.category}`}` : ''}<br>${nf(x.length / 1000, 1)} km à ${signed(x.grade)} (max ${signed(x.maxGrade)}), +${nf(x.gain)} m${x.secs ? `<br>${fmtClock(x.secs)} estimées` : ''}`, { direction: 'top', offset: [0, -10] })
        .addTo(routeLayer);
    }
  }

  function drawRoutes(fit) {
    if (routeLayer) routeLayer.remove();
    routeLayer = L.featureGroup().addTo(map);
    const latlngs = (r) => r.coords.map((c) => [c[1], c[0]]);
    routes.forEach((r, i) => {
      if (i === selected) return;
      L.polyline(latlngs(r), { color: ROUTE_COLOR, weight: 3, opacity: 0.65, dashArray: '4 7' })
        .on('click', (e) => { L.DomEvent.stopPropagation(e); select(i, false); })
        .addTo(routeLayer);
    });
    const main = routes[selected];
    const view = viewOf(main);
    const plan = view === 'plain' ? main.plan : null;
    L.polyline(latlngs(main), { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(routeLayer);
    if (view === 'slope') drawSlopes(main);
    else L.polyline(latlngs(main), { color: plan ? EASY_COLOR : ROUTE_COLOR, weight: 5, interactive: false }).addTo(routeLayer);
    if (plan) {
      for (const x of plan.intervals) {
        const pts = [x.at, ...plan.grid.at.slice(Math.ceil(x.from / plan.grid.step), Math.floor(x.to / plan.grid.step) + 1)].map((p) => [p[1], p[0]]);
        L.polyline(pts, { color: '#18181b', weight: 12, interactive: false }).addTo(routeLayer);
        L.polyline(pts, { color: intervalColor(x.step.zone), weight: 8, interactive: false }).addTo(routeLayer);
      }
      for (const x of plan.intervals) {
        L.marker([x.at[1], x.at[0]], {
          keyboard: false,
          icon: L.divIcon({ className: 'route-interval', html: `<span style="background:${intervalColor(x.step.zone)}">${x.no}</span>`, iconSize: [20, 20] }),
        })
          .bindTooltip(`<strong>Intervalle ${x.no}</strong> · ${ZONE_NAMES[x.step.zone]}${main.request.sport === 'ride' ? ` · ${Math.round(x.step.effort)} W` : ''}<br>${fmtClock(x.secs)} · ${intervalDistance(x)} · ${intervalSpeed(x, main.request.sport !== 'ride')}`, { direction: 'top', offset: [0, -10] })
          .addTo(routeLayer);
      }
    }
    if (fit) fitRoute();
  }
  function fitRoute() {
    const r = routes[selected];
    if (r) map.fitBounds(r.coords.map((c) => [c[1], c[0]]), {
      paddingTopLeft: [30, window.matchMedia('(max-width: 640px)').matches ? 66 : 30], // téléphone : boutons posés sur la carte
      paddingBottomRight: [30, 30],
    });
  }

  /** Profil d'altitude, rééchantillonné (~800 points) ; le survol place un repère sur la carte. */
  function drawProfile() {
    const r = routes[selected];
    const slope = viewOf(r) === 'slope';
    const relief = slope ? reliefOf(r) : null;
    // Indice de la grille (pas constant) pour une position en km
    const cell = (km) => Math.min(relief.grid.n - 1, Math.max(0, Math.round((km * 1000) / relief.grid.step)));
    const slopeColor = (km) => SLOPE_COLORS[S.classOf(relief.grid.grade[cell(km)], relief.foot)];
    const data = [];
    const step = r.dist / 800;
    let d = 0;
    let next = 0;
    r.coords.forEach((c, i) => {
      if (i) d += R.metres(r.coords[i - 1], c);
      if (Number.isFinite(c[2]) && (d >= next || i === r.coords.length - 1)) {
        data.push({ x: d / 1000, y: c[2], at: c });
        next = d + step;
      }
    });
    if (chart) chart.destroy();
    chart = null;
    $('routeProfile').parentElement.style.display = data.length ? '' : 'none';
    if (!window.Chart || !data.length) return;
    // Échelle resserrée sur le relief, avec une amplitude d'au moins 100 m (un parcours plat reste plat)
    const [low, high] = data.reduce(([a, b], p) => [Math.min(a, p.y), Math.max(b, p.y)], [Infinity, -Infinity]);
    const margin = Math.max((high - low) * 0.1, (100 - (high - low)) / 2);
    const round = high - low > 400 ? 50 : 10;
    const yMin = Math.floor((low - margin) / round) * round;
    const yMax = Math.ceil((high + margin) / round) * round;
    const intervals = r.plan && !slope ? r.plan.intervals : [];
    const at = (km) => intervals.find((x) => km * 1000 >= x.from && km * 1000 < x.to);
    const colorAt = (km) => {
      if (slope) return slopeColor(km);
      const x = at(km);
      return x ? intervalColor(x.step.zone) : r.plan ? EASY_COLOR : ROUTE_COLOR;
    };
    // Bandes colorées et numérotées derrière la courbe, aux emplacements des intervalles
    const bands = {
      id: 'intervalBands',
      beforeDatasetsDraw(c) {
        const { ctx, chartArea: area, scales } = c;
        ctx.save();
        ctx.textAlign = 'center';
        ctx.font = '600 11px Inter, sans-serif';
        let lastLabel = -Infinity;
        for (const x of intervals) {
          const a = scales.x.getPixelForValue(x.from / 1000);
          const b = Math.max(a + 2, scales.x.getPixelForValue(x.to / 1000));
          ctx.fillStyle = intervalColor(x.step.zone);
          ctx.globalAlpha = 0.28;
          ctx.fillRect(a, area.top, b - a, area.bottom - area.top);
          ctx.globalAlpha = 1;
          ctx.fillRect(a, area.top, b - a, 3);
          const mid = (a + b) / 2;
          if (mid - lastLabel < 14) continue; // intervalles courts : numéros illisibles s'ils se touchent
          lastLabel = mid;
          ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--text');
          ctx.fillText(String(x.no), mid, area.top - 5);
        }
        for (const x of slope ? relief.slopes : []) {
          if (x.kind !== 'climb') continue;
          const mid = scales.x.getPixelForValue((x.from + x.to) / 2000);
          if (mid - lastLabel < 26) continue;
          lastLabel = mid;
          ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--text');
          ctx.fillText(`▲${x.no}`, mid, area.top - 5);
        }
        ctx.restore();
      },
    };
    chart = new Chart($('routeProfile'), {
      plugins: [bands],
      type: 'line',
      data: { datasets: [{ data, borderColor: ROUTE_COLOR, backgroundColor: r.plan ? 'rgba(161,161,170,0.12)' : 'rgba(226,77,139,0.14)', segment: { borderColor: (c) => colorAt(c.p0.parsed.x), backgroundColor: slope ? (c) => `${slopeColor(c.p0.parsed.x)}99` : undefined }, fill: 'start', borderWidth: 2, pointRadius: 0, tension: 0.2 }] },
      options: {
        maintainAspectRatio: false,
        layout: { padding: { top: intervals.length || slope ? 16 : 0 } },
        animation: false,
        parsing: false,
        interaction: { mode: 'index', intersect: false, axis: 'x' },
        scales: {
          x: { type: 'linear', max: r.dist / 1000, grid: { display: false }, ticks: { callback: (v) => `${nf(v, v % 1 ? 1 : 0)} km`, maxTicksLimit: 8 } },
          y: { min: yMin, max: yMax, ticks: { callback: (v) => `${nf(v)} m`, maxTicksLimit: 5 } },
        },
        plugins: {
          legend: { display: false },
          tooltip: { displayColors: false, callbacks: { title: (t) => `${nf(t[0].parsed.x, 1)} km`, label: (t) => {
            if (slope) {
              const pos = t.parsed.x * 1000;
              const s = relief.slopes.find((y) => pos >= y.from && pos < y.to);
              return [`${nf(t.parsed.y)} m, pente ${signed(relief.grid.grade[cell(t.parsed.x)])}`, ...(s ? [`${slopeName(s)} ${s.no} : ${nf(s.length / 1000, 1)} km à ${signed(s.kind === 'climb' ? s.grade : -s.grade)}`] : [])];
            }
            const x = at(t.parsed.x);
            return [`${nf(t.parsed.y)} m`, ...(x ? [`Intervalle ${x.no} : ${ZONE_NAMES[x.step.zone]}${r.request.sport === 'ride' ? `, ${Math.round(x.step.effort)} W` : ''}`, `${fmtClock(x.secs)} · ${intervalDistance(x)} · ${intervalSpeed(x, r.request.sport !== 'ride')}`] : [])];
          } } },
        },
        onHover: (_, els) => {
          if (!els.length) return hideHover();
          showHover(data[els[0].index].at);
        },
      },
    });
  }
  function showHover(p) {
    if (!hoverMarker) hoverMarker = L.circleMarker([p[1], p[0]], { radius: 8, color: '#fff', weight: 3, fillColor: ROUTE_COLOR, fillOpacity: 1, interactive: false });
    hoverMarker.setLatLng([p[1], p[0]]).addTo(map).bringToFront();
  }
  function hideHover() { if (hoverMarker) hoverMarker.remove(); }
  $('routeProfile').addEventListener('mouseleave', hideHover);

  function select(i, fit = true) {
    selected = i;
    $('routeResults').style.display = routes.length ? '' : 'none';
    $('routeCards').innerHTML = routes.map(cardHtml).join('');
    map.getContainer().classList.toggle('has-route', routes.length > 0);
    map.closePopup();
    hideHover();
    highlightSlope(null);
    renderWorkout();
    renderRelief();
    if (routes.length) {
      drawRoutes(fit);
      drawProfile();
    }
    emit('cap:routes', { count: routes.length, open: fit && routes.length > 0 });
  }

  function defaultName(r) {
    if (r.external || r.origin) return r.title;
    const { session } = r.request;
    const label = SPORT_LABEL[r.request.sport];
    return `${session ? `${session.name} - ` : ''}${label} ${nf(r.dist / 1000, 1)} km ${Math.round(r.ascent)} m D+`;
  }
  $('routeCards').addEventListener('click', (e) => {
    const card = e.target.closest('.route-card');
    if (!card) return;
    const i = Number(card.dataset.i);
    if (e.target.closest('.route-save')) return window.RouteTool.onSave(routes[i], defaultName(routes[i]));
    const sharing = Boolean(e.target.closest('.route-share'));
    if (!sharing && !e.target.closest('.route-download')) {
      if (i !== selected) select(i);
      return;
    }
    exportGpx(routes[i], sharing);
  });

  /** Envoie le GPX vers une appli (feuille de partage) ou le télécharge. */
  function exportGpx(r, sharing) {
    const name = defaultName(r);
    const marks = r.plan
      ? r.plan.intervals.flatMap((x) => [
        { at: x.at, name: `Int ${x.no} début ${ZONE_NAMES[x.step.zone]} ${W.stepDuration(x.secs)}` },
        { at: x.end, name: `Int ${x.no} fin` },
      ])
      : [];
    const gpx = R.toGpx(name, r.coords, { type: r.request.sport === 'ride' ? 'cycling' : 'running', marks });
    const fileName = `${r.request.sport === 'ride' ? 'velo' : r.request.sport === 'run' ? 'course' : 'trail'}-${Math.round(r.dist / 1000)}km-${Math.round(r.ascent)}m.gpx`;
    const file = new File([gpx], fileName, { type: 'application/gpx+xml' });
    if (sharing) {
      // Fichier seul (sans titre ni texte) : certaines applis n'acceptent que ça.
      navigator.share({ files: [file] }).catch((err) => {
        if (err && err.name === 'AbortError') return; // feuille refermée sans choisir
        window.RouteTool.message('Le partage a échoué. Utilise « Télécharger », puis partage le fichier depuis l’appli Fichiers.', 'error');
      });
      return;
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function clearRoutes() {
    routes = [];
    if (routeLayer) routeLayer.remove();
    select(0);
  }
  $('routeClear').addEventListener('click', clearRoutes);

  // ── Mise à jour de la séance (écriture sur Intervals.icu, après confirmation) ──
  const confirmBox = $('routeConfirm');
  const closeConfirm = () => { confirmBox.style.display = 'none'; };
  let pendingSave = null;
  $('routeSaveSession').addEventListener('click', () => {
    const r = routes[selected];
    const { session } = r.request;
    // Dernière étape : durée réelle jusqu'à la fin du parcours
    const steps = r.plan.segments.map((x) => ({ ...x.step, secs: W.isWork(x.step) ? x.step.secs : Math.max(5, Math.round(x.secs / 5) * 5) }));
    pendingSave = {
      session,
      description: W.toDescription(steps, session.description),
      moving_time: steps.filter((x) => !x.extra).reduce((sum, x) => sum + x.secs, 0),
    };
    $('routeConfirmName').textContent = `${session.name}, ${new Date(`${session.date}T00:00:00Z`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })}`;
    $('routeConfirmText').textContent = pendingSave.description;
    confirmBox.style.display = 'flex';
    $('routeConfirmCancel').focus();
  });
  $('routeConfirmCancel').addEventListener('click', closeConfirm);
  confirmBox.addEventListener('click', (e) => { if (e.target === confirmBox) closeConfirm(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeConfirm(); });
  $('routeConfirmOk').addEventListener('click', async () => {
    const { session, description, moving_time } = pendingSave;
    $('routeConfirmOk').disabled = true;
    try {
      const res = await fetch(`/api/planning/event/${encodeURIComponent(session.id)}/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ athleteId: TrackMap.athleteId, confirmed: true, patch: { description, moving_time } }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Échec de la mise à jour de la séance.');
      showMessage('Séance mise à jour sur Intervals.icu. Elle correspond maintenant au parcours sélectionné.', 'success');
    } catch (err) {
      showMessage(err.message, 'error');
    } finally {
      $('routeConfirmOk').disabled = false;
      closeConfirm();
    }
  });

  // Utilisé par route-library.js, qui fournit onSave(route, nom proposé).
  window.RouteTool = {
    open: openExternal,
    forget: forgetLibraryId,
    /** Parcours enregistré : la carte prend son nom et n'est plus enregistrable. */
    saved(r, { id, name }) {
      r.libraryId = id;
      r.title = name;
      if (routes.length) select(selected, false);
    },
    sport: () => sport,
    message: showMessage,
    onSave: () => {},
    // Panneau du téléphone (map-sheet.js)
    canShare: canShareGpx,
    routes: () => routes.map(summaryOf),
    selected: () => selected,
    select: (i) => select(i),
    exportSelected: () => exportGpx(routes[selected], canShareGpx),
    saveSelected: () => window.RouteTool.onSave(routes[selected], defaultName(routes[selected])),
    setView(v) {
      viewChoice = v;
      select(selected, false);
    },
    fit: fitRoute,
    stopPicking: () => setPicking(null),
    nf,
    escHtml,
  };

  renderTerrainChoices();
  syncFields();
})();
