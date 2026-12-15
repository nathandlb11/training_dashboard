/* global L, Chart, RouteCalc, Format, TrackMap */
// Générateur de parcours GPX sous la carte. Calculs dans /vendor/routeCalc.js ; itinéraires : BRouter.
(function () {
  'use strict';

  if (!window.TrackMap || !$('routeForm')) return;
  function $(id) { return document.getElementById(id); }

  const R = RouteCalc;
  const { map } = TrackMap;
  const BROUTER = 'https://brouter.de/brouter';
  const ROUTE_COLOR = '#e24d8b'; // distincte des trois couleurs de sport
  const nf = (v, d = 0) => v.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });

  let rider = { weight: null, ftp: null, timeFactor: undefined, power: null, npRatio: 1.12, rides: 0 };
  let start = null; // [lng, lat]
  let startMarker = null;
  let picking = false;
  let controller = null; // génération en cours
  let routes = [];
  let selected = 0;
  let routeLayer = null;
  let hoverMarker = null;
  let chart = null;

  // ── Profil du cycliste ───────────────────────────────────────
  const profileReady = TrackMap.getJson(`/api/map/ride-profile?athleteId=${encodeURIComponent(TrackMap.athleteId)}`)
    .then((p) => {
      rider = p;
      if (p.power && !$('routePower').value) $('routePower').value = p.power;
      $('routeRider').textContent = p.rides >= 3
        ? `Durées calées sur tes ${p.rides} sorties avec capteur de puissance (${p.power} W en moyenne).`
        : 'Durées estimées avec un modèle générique : pas assez de sorties avec capteur de puissance.';
      syncFields();
    })
    .catch(() => { $('routeRider').textContent = 'Profil indisponible : durées estimées avec un modèle générique.'; });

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

  /** Distance et durée ensemble : la puissance est un résultat, plus une consigne. */
  function syncFields() {
    const both = num('routeDistance') && parseDuration($('routeDuration').value) > 0;
    $('routePower').disabled = Boolean(both);
    $('routePowerHint').textContent = both
      ? 'Calculée : distance et durée la fixent'
      : num('routePower') && rider.ftp ? `${Math.round((num('routePower') / rider.ftp) * 100)} % de ta FTP` : 'Sert à estimer la durée';
  }
  $('routeForm').addEventListener('input', syncFields);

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

  function setPicking(on) {
    picking = on;
    TrackMap.picking = on; // suspend l'infobulle des sorties
    map.getContainer().classList.toggle('picking', on);
    $('routePick').classList.toggle('active', on);
    if (on) $('routeStartLabel').textContent = 'Clique sur la carte pour placer le départ…';
    else if (!start) $('routeStartLabel').textContent = 'Aucun départ choisi';
  }
  $('routePick').addEventListener('click', () => {
    setPicking(!picking);
    if (picking) $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  map.on('click', (e) => {
    if (!picking) return;
    setStart([e.latlng.lng, e.latlng.lat], 'Point choisi sur la carte');
    setPicking(false);
  });

  $('routeLocate').addEventListener('click', () => {
    setPicking(false);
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

  /** Point de départ le plus fréquent des sorties vélo (secteurs de ~300 m). */
  function usualStart() {
    const cells = new Map();
    for (const a of TrackMap.activities()) {
      if (a.sport !== 'ride' || !a.track || !a.track.full.lines.length) continue;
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
    setPicking(false);
    $('routeStartLabel').textContent = 'Recherche du départ habituel…';
    await TrackMap.ready;
    const p = usualStart();
    if (!p) {
      $('routeStartLabel').textContent = 'Aucun départ choisi';
      return showMessage('Aucune sortie vélo avec GPS : choisis le départ sur la carte.', 'error');
    }
    setStart(p, 'Départ habituel de tes sorties vélo');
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

  async function brouter(points, profile, signal, attempt = 0) {
    const lonlats = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join('|');
    let res;
    try {
      // Pas de referrer : le service n'a pas à connaître l'adresse de l'appli.
      res = await fetch(`${BROUTER}?lonlats=${encodeURIComponent(lonlats)}&profile=${profile}&alternativeidx=0&format=geojson`, {
        signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : signal,
        referrerPolicy: 'no-referrer',
      });
    } catch (e) {
      if (signal.aborted) throw e;
      throw new Error("Le service d'itinéraires BRouter ne répond pas. Réessaie dans un moment.");
    }
    if (res.status === 429 || res.status === 403) {
      if (attempt < RETRY_WAITS_S.length) {
        showMessage('BRouter est très sollicité : reprise automatique dans quelques secondes…');
        await pause(RETRY_WAITS_S[attempt], signal);
        showMessage(SEARCHING);
        return brouter(points, profile, signal, attempt + 1);
      }
      throw Object.assign(new Error("BRouter limite les demandes. Réessaie dans quelques minutes."), { fatal: true });
    }
    const text = await res.text();
    let feature = null;
    try { feature = JSON.parse(text).features[0]; } catch (e) { /* message d'erreur en texte brut */ }
    if (!res.ok || !feature) throw new Error('Aucune route praticable trouvée autour de ce départ pour ce type de vélo.');
    return { coords: feature.geometry.coordinates, messages: feature.properties.messages };
  }

  /** Index des routes déjà faites à vélo (traces complètes), construit une seule fois. */
  let knownRoads = null;
  async function getKnown() {
    await TrackMap.ready;
    if (knownRoads) return knownRoads;
    const rides = TrackMap.activities().filter((a) => a.sport === 'ride' && a.track && a.track.full.lines.length);
    if (!rides.length) return null;
    const index = new R.KnownRoads(start[1]);
    for (const a of rides) {
      index.add(a.track.full.lines.map((xy) => {
        const seg = [];
        for (let i = 0; i < xy.length; i += 2) seg.push(TrackMap.toLngLat(xy[i], xy[i + 1]));
        return seg;
      }));
    }
    return (knownRoads = index);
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

    const duration = parseDuration($('routeDuration').value);
    const distance = num('routeDistance');
    if (Number.isNaN(duration)) return showMessage('Durée illisible : écris par exemple 2h30 ou 90 (minutes).', 'error');
    if (!duration && !distance) return showMessage('Indique au moins une durée ou une distance.', 'error');
    if (!start) return showMessage('Choisis un point de départ.', 'error');

    const request = {
      duration,
      distance: distance ? distance * 1000 : null,
      ascent: num('routeAscent'),
      power: num('routePower'),
      bike: $('routeBike').value,
      mode: document.querySelector('#routeMode .active').dataset.mode,
      bearing: $('routeBearing').value === '' ? null : Number($('routeBearing').value),
    };
    const own = (controller = new AbortController());
    setPicking(false);
    clearRoutes();
    setBusy(true);
    showMessage('Préparation des routes déjà parcourues…');
    try {
      await profileReady;
      const known = await getKnown();
      if (own.signal.aborted) throw new DOMException('', 'AbortError');
      if (!known && request.mode !== 'any') throw new Error('Aucune sortie vélo avec GPS : choisis « Peu importe ».');
      showMessage(SEARCHING);
      const found = await R.generate([...start], request, {
        route: (points, profile) => brouter(points, profile, own.signal),
        known,
        rider,
        onProgress: (done, total) => { $('routeProgress').firstElementChild.style.width = `${(done / Math.max(total, 16)) * 100}%`; },
      });
      routes = found.map((r) => ({ ...r, request }));
      showMessage('');
      select(0);
    } catch (err) {
      if (own.signal.aborted) showMessage('Recherche annulée.');
      else showMessage(err.message, 'error');
    } finally {
      controller = null;
      setBusy(false);
    }
  });

  $('routeMode').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    $('routeMode').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
  });

  // ── Résultats ────────────────────────────────────────────────
  const pct = (v) => `${Math.round(v * 100)} %`;

  function stat(label, value, gap) {
    const off = gap != null && Math.abs(gap) > 0.1;
    const note = gap == null ? '' : `<span class="${off ? 'route-gap-off' : ''}">${Math.abs(gap) < 0.01 ? 'cible atteinte' : `${gap > 0 ? '+' : '−'}${Math.max(1, Math.round(Math.abs(gap) * 100))} % / cible`}</span>`;
    return `<div><dt>${label}</dt><dd>${value}${note}</dd></div>`;
  }

  function cardHtml(r, i) {
    const q = r.request;
    const rows = [
      stat('Distance', `${nf(r.dist / 1000, 1)} km`, q.distance ? r.dist / q.distance - 1 : null),
      stat('D+', `${nf(r.ascent)} m`, q.ascent ? r.ascent / q.ascent - 1 : null),
    ];
    if (r.duration) rows.push(stat('Durée estimée', Format.fmtTime(r.duration), q.duration && !q.distance ? r.duration / q.duration - 1 : null));
    if (r.power) rows.push(stat(q.distance && q.duration ? 'Puissance nécessaire' : 'Puissance moyenne', `${Math.round(r.power)} W`));
    if (r.power && r.duration && rider.ftp) {
      const intensity = (r.power * rider.npRatio) / rider.ftp;
      rows.push(stat('Charge estimée', nf((r.duration / 3600) * intensity * intensity * 100)));
    }
    if (r.known != null) rows.push(stat('Routes connues', pct(r.known)));
    if (r.unpaved != null) rows.push(stat('Non revêtu', pct(r.unpaved)));
    return `<article class="route-card${i === selected ? ' selected' : ''}" data-i="${i}">
      <button type="button" class="route-card-title" aria-pressed="${i === selected}">Parcours ${i + 1}</button>
      <dl>${rows.join('')}</dl>
      <button type="button" class="btn-sm route-download">Télécharger le GPX</button>
    </article>`;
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
    L.polyline(latlngs(main), { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(routeLayer);
    const line = L.polyline(latlngs(main), { color: ROUTE_COLOR, weight: 5, interactive: false }).addTo(routeLayer);
    if (fit) map.fitBounds(line.getBounds(), { padding: [30, 30] });
  }

  /** Profil d'altitude, rééchantillonné (~400 points) ; le survol place un repère sur la carte. */
  function drawProfile() {
    const r = routes[selected];
    const data = [];
    const step = r.dist / 400;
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
    if (!window.Chart) return;
    chart = new Chart($('routeProfile'), {
      type: 'line',
      data: { datasets: [{ data, borderColor: ROUTE_COLOR, backgroundColor: 'rgba(226,77,139,0.14)', fill: 'start', borderWidth: 2, pointRadius: 0, tension: 0.2 }] },
      options: {
        maintainAspectRatio: false,
        animation: false,
        parsing: false,
        interaction: { mode: 'index', intersect: false, axis: 'x' },
        scales: {
          x: { type: 'linear', max: r.dist / 1000, grid: { display: false }, ticks: { callback: (v) => `${nf(v, v % 1 ? 1 : 0)} km`, maxTicksLimit: 8 } },
          y: { grace: '8%', ticks: { callback: (v) => `${nf(v)} m`, maxTicksLimit: 5 } },
        },
        plugins: {
          legend: { display: false },
          tooltip: { displayColors: false, callbacks: { title: (t) => `${nf(t[0].parsed.x, 1)} km`, label: (t) => `${nf(t.parsed.y)} m` } },
        },
        onHover: (_, els) => {
          if (!els.length) return hideHover();
          const p = data[els[0].index].at;
          if (!hoverMarker) hoverMarker = L.circleMarker([p[1], p[0]], { radius: 7, color: '#fff', weight: 3, fillColor: ROUTE_COLOR, fillOpacity: 1, interactive: false });
          hoverMarker.setLatLng([p[1], p[0]]).addTo(map);
        },
      },
    });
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
    if (!routes.length) return;
    drawRoutes(fit);
    drawProfile();
  }

  $('routeCards').addEventListener('click', (e) => {
    const card = e.target.closest('.route-card');
    if (!card) return;
    const i = Number(card.dataset.i);
    if (!e.target.closest('.route-download')) {
      if (i !== selected) select(i);
      return;
    }
    const r = routes[i];
    const name = `Vélo ${Math.round(r.dist / 1000)} km ${Math.round(r.ascent)} m D+`;
    const url = URL.createObjectURL(new Blob([R.toGpx(name, r.coords)], { type: 'application/gpx+xml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `velo-${Math.round(r.dist / 1000)}km-${Math.round(r.ascent)}m.gpx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  function clearRoutes() {
    routes = [];
    if (routeLayer) routeLayer.remove();
    select(0);
  }
  $('routeClear').addEventListener('click', clearRoutes);
})();
