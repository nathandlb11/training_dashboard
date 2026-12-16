/* global RouteTool, RouteCalc, TrackMap */
// Bibliothèque de parcours de l'athlète et import de fichiers GPX (onglet Carte).
(function () {
  'use strict';

  if (!window.RouteTool) return;
  const $ = (id) => document.getElementById(id);
  const { nf, escHtml } = RouteTool;
  const SPORT_LABEL = { ride: 'Vélo', run: 'Course', trail: 'Trail' };
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const MAX_POINTS = 8000; // au-delà, la trace est allégée (le serveur en accepte 10 000)
  const query = `?athleteId=${encodeURIComponent(TrackMap.athleteId)}`;

  async function api(path = '', options) {
    const res = await fetch(`/api/map/routes${path}${query}`, options);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'La bibliothèque ne répond pas.');
    return body;
  }

  // ── Liste ────────────────────────────────────────────────────
  let list = [];
  function render() {
    $('libraryCount').textContent = list.length ? `${list.length} parcours` : 'vide';
    if (!list.length) {
      $('libraryList').innerHTML = '<p class="caption">Aucun parcours enregistré. Génère ou importe un parcours, puis clique sur « Enregistrer ».</p>';
      return;
    }
    const rows = list.map((r) => `<tr data-id="${r.id}">
      <td>${escHtml(r.name)}</td><td>${SPORT_LABEL[r.sport]}</td><td>${nf(r.dist / 1000, 1)} km</td><td>${r.ascent == null ? '–' : `${nf(r.ascent)} m`}</td>
      <td>${r.source === 'import' ? 'Importé' : 'Généré'} le ${new Date(r.createdAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' })}</td>
      <td><div class="library-actions"><button type="button" class="btn-sm library-open">Ouvrir</button><button type="button" class="btn-ghost btn-sm library-delete">Supprimer</button></div></td></tr>`).join('');
    $('libraryList').innerHTML = `<div class="table-scroll"><table><thead><tr><th>Nom</th><th>Sport</th><th>Distance</th><th>D+</th><th>Origine</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  const loaded = api().then((r) => { list = r.routes; render(); });
  // Utilisé par le générateur (« Parcours connu »).
  RouteTool.library = {
    list: () => loaded.then(() => list, () => []),
    get: (id) => api(`/${id}`),
  };
  loaded.catch((e) => {
    $('libraryCount').textContent = 'indisponible';
    $('libraryList').innerHTML = `<p class="alert alert-warning">${escHtml(e.message)}</p>`;
  });

  $('libraryList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const meta = list.find((r) => r.id === btn.closest('tr').dataset.id);
    const removing = btn.classList.contains('library-delete');
    if (removing && !window.confirm(`Supprimer « ${meta.name} » de la bibliothèque ?`)) return;
    btn.disabled = true;
    try {
      if (removing) {
        await api(`/${meta.id}`, { method: 'DELETE' });
        list = list.filter((r) => r !== meta);
        render();
        RouteTool.forget(meta.id);
      } else {
        await RouteTool.open(await api(`/${meta.id}`));
        $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } catch (err) {
      RouteTool.message(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // ── Enregistrement ───────────────────────────────────────────
  const box = $('librarySave');
  let pending = null;
  const close = () => { box.style.display = 'none'; };
  const showError = (text) => {
    $('librarySaveError').textContent = text;
    $('librarySaveError').style.display = text ? '' : 'none';
  };
  RouteTool.onSave = (route, name) => {
    pending = route;
    $('librarySaveName').value = name.slice(0, 120);
    showError('');
    box.style.display = 'flex';
    $('librarySaveName').select();
  };
  $('librarySaveCancel').addEventListener('click', close);
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  $('librarySaveForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const route = pending;
    $('librarySaveOk').disabled = true;
    try {
      const meta = await api('', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: $('librarySaveName').value,
          sport: route.request.sport,
          source: route.source || 'generated',
          coords: thin(route.coords),
        }),
      });
      list = [meta, ...list];
      render();
      RouteTool.saved(route, meta);
      close();
    } catch (err) {
      showError(err.message);
    } finally {
      $('librarySaveOk').disabled = false;
    }
  });

  // ── Import GPX ───────────────────────────────────────────────
  /** Allège une trace trop dense : points espacés d'au moins longueur / MAX_POINTS. */
  function thin(coords) {
    if (coords.length <= MAX_POINTS) return coords;
    let total = 0;
    for (let i = 1; i < coords.length; i++) total += RouteCalc.metres(coords[i - 1], coords[i]);
    const gap = total / (MAX_POINTS - 1);
    let run = 0;
    const out = coords.filter((c, i) => {
      if (!i) return true;
      run += RouteCalc.metres(coords[i - 1], c);
      if (run < gap && i < coords.length - 1) return false;
      run = 0;
      return true;
    });
    return out;
  }

  /** Lit un GPX : trace enregistrée (trkpt) ou, à défaut, itinéraire (rtept). */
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
      const prev = coords[coords.length - 1];
      if (prev && prev[0] === lng && prev[1] === lat) continue; // arrêt
      const ele = parseFloat((all('ele', p)[0] || {}).textContent);
      coords.push(Number.isFinite(ele) ? [lng, lat, ele] : [lng, lat]);
    }
    if (coords.length < 2) throw new Error('Ce GPX ne contient pas de tracé (seulement des repères ?).');
    const parent = all(track.length ? 'trk' : 'rte')[0];
    const child = (tag) => {
      const el = parent && [...parent.children].find((x) => x.localName === tag);
      return el ? el.textContent.trim() : '';
    };
    const type = child('type').toLowerCase();
    const sport = /trail|hik/.test(type) ? 'trail' : /run/.test(type) ? 'run' : /cycl|bik|ride/.test(type) ? 'ride' : RouteTool.sport();
    return { name: (child('name') || fileName.replace(/\.gpx$/i, '') || 'Parcours importé').slice(0, 120), sport, coords: thin(coords) };
  }

  $('routeImport').addEventListener('click', () => $('routeImportFile').click());
  $('routeImportFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = ''; // permet de réimporter le même fichier
    if (!file) return;
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error('Fichier trop lourd (15 Mo au maximum).');
      await RouteTool.open(parseGpx(await file.text(), file.name));
    } catch (err) {
      RouteTool.message(err.message, 'error');
    }
  });
})();
