/* global AthleteCalc */
(function () {
  'use strict';

  const boot = window.__ATHLETE_BOOTSTRAP__ || {};
  const C = AthleteCalc;
  const $ = (id) => document.getElementById(id);
  const escHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const round = (v, d = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
  const fmtDate = (iso) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
  const paceOf = (speed) => (speed > 0 ? `${C.fmtPace(1000 / speed)}/km` : '–');

  // ── État ─────────────────────────────────────────────────────
  let athleteId = boot.athleteId || '0';
  const readOnly = Boolean(boot.readOnly); // compte athlète : réglages consultables seulement
  let athleteGen = 0; // réponse d'un athlète précédent ignorée
  let loaded = null; // { name, restingHr, weight, run, ride } tels que sur Intervals.icu
  let form = { run: null, ride: null }; // copie modifiée dans le formulaire
  let sport = 'run';
  let view = 'settings';
  let editing = false; // Paramètres : résumé en lecture, ou formulaire (« Modifier »)
  let fieldGen = 0; // records : seule la dernière demande est affichée
  let bikeTest = '20';

  const SPORT_LABEL = { run: 'Course à pied', ride: 'Vélo' };
  const FIELD_LABELS = {
    threshold_pace: 'Allure seuil',
    lthr: 'FC seuil',
    max_hr: 'FC max',
    ftp: 'FTP',
    hr_zones: 'Zones FC',
    hr_zone_names: 'Noms des zones FC',
    pace_zones: "Zones d'allure",
    pace_zone_names: "Noms des zones d'allure",
    power_zones: 'Zones de puissance',
    power_zone_names: 'Noms des zones de puissance',
  };
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : null);

  // ── Chargement ───────────────────────────────────────────────
  async function loadSettings() {
    const gen = ++athleteGen;
    $('settingsBody').innerHTML = '<p class="caption">Chargement…</p>';
    try {
      const res = await fetch(`/api/athlete/settings?athleteId=${encodeURIComponent(athleteId)}`);
      const body = await res.json();
      if (gen !== athleteGen) return;
      if (!res.ok) throw new Error(body.error || 'Erreur de chargement.');
      loaded = body;
      form = { run: clone(body.run), ride: clone(body.ride) };
      editing = false;
      const meta = [body.restingHr ? `FC repos ${body.restingHr}` : null, body.weight ? `${round(body.weight, 1)} kg` : null].filter(Boolean);
      $('athleteMeta').textContent = meta.join(' · ');
      renderSettings();
      renderBike(); // W/kg : dépend du poids
      updateSaveBar();
    } catch (e) {
      if (gen !== athleteGen) return;
      $('settingsBody').innerHTML = `<p class="alert alert-error">${escHtml(e.message)}</p>`;
    }
  }

  // ── Paramètres ───────────────────────────────────────────────
  function numField(id, label, value, { unit = '', min, max, step = 1, hint = '' } = {}) {
    return `<div class="field"><label for="${id}">${label}${unit ? ` (${unit})` : ''}</label>
      <input type="number" id="${id}" data-num="${id}" value="${value ?? ''}" ${min != null ? `min="${min}"` : ''} ${max != null ? `max="${max}"` : ''} step="${step}" />
      ${hint ? `<span class="field-hint">${hint}</span>` : ''}</div>`;
  }

  function thresholdCardHtml(s) {
    const f = form[s];
    if (s === 'run') {
      const pace = f.threshold_pace > 0 ? C.fmtPace(1000 / f.threshold_pace) : '';
      return `<div class="card"><h3 class="card-title">Seuils</h3><div class="athlete-form-row">
        <div class="field"><label for="f_threshold_pace">Allure seuil (min/km)</label>
          <input type="text" id="f_threshold_pace" value="${pace}" placeholder="4:05" inputmode="numeric" />
          <span class="field-hint" id="h_threshold_pace">${f.threshold_pace > 0 ? `${round(f.threshold_pace * 3.6, 2)} km/h` : 'Non renseignée'}</span></div>
        ${numField('f_lthr', 'FC seuil', f.lthr, { unit: 'bpm', min: 80, max: 230 })}
        ${numField('f_max_hr', 'FC max', f.max_hr, { unit: 'bpm', min: 80, max: 230 })}
        ${numField('f_ftp', 'FTP course', f.ftp, { unit: 'W', min: 50, max: 700, hint: 'Optionnel (capteur de puissance)' })}
      </div></div>`;
    }
    return `<div class="card"><h3 class="card-title">Seuils</h3><div class="athlete-form-row">
      ${numField('f_ftp', 'FTP', f.ftp, { unit: 'W', min: 50, max: 700, hint: loaded.weight && f.ftp ? `${round(f.ftp / loaded.weight, 2)} W/kg` : '' })}
      ${numField('f_lthr', 'FC seuil', f.lthr, { unit: 'bpm', min: 80, max: 230 })}
      ${numField('f_max_hr', 'FC max', f.max_hr, { unit: 'bpm', min: 80, max: 230 })}
    </div></div>`;
  }

  /** Couleur d'une zone selon son rang : du bleu (récupération) au rouge (zones hautes). */
  function zoneColor(i, n) {
    const palette = ['#3b82f6', '#06b6d4', '#22c55e', '#eab308', '#f97316', '#ef4444', '#a855f7'];
    if (n <= 1) return palette[0];
    return palette[Math.round((i / (n - 1)) * (palette.length - 1))];
  }

  /** Zones à 4 paliers de l'appli traduites dans l'unité de l'athlète (lecture seule). */
  function appZonesHtml(s) {
    const f = form[s];
    const colors = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444'];
    const pctLabels = (b) => [`< ${b[0]} %`, `${b[0]}–${b[1]} %`, `${b[1]}–${b[2]} %`, `> ${b[2]} %`];
    // Bornes calées sur les zones Intervals.icu de l'athlète (celles du formulaire, donc à jour
    // des modifications non encore enregistrées) ; repli sur les bornes par défaut de l'appli.
    const kind = s === 'run' ? 'pace' : 'power';
    const app = C.appZoneBounds(f[`${kind}_zones`], kind);
    const zoneNames = f[`${kind}_zone_names`] || [];
    const groupLabel = (i) => (app.groups && app.groups[i].length
      ? app.groups[i].map((k) => escHtml(zoneNames[k] || `Z${k + 1}`)).join(' + ')
      : '');
    const pct = pctLabels(app.bounds);
    let rows;
    if (s === 'run') {
      const v = f.threshold_pace;
      if (!(v > 0)) return '';
      const p = app.bounds.map((x) => C.fmtPace(1000 / ((v * x) / 100)));
      rows = [`> ${p[0]}`, `${p[0]} – ${p[1]}`, `${p[1]} – ${p[2]}`, `< ${p[2]}`];
    } else {
      if (!(f.ftp > 0)) return '';
      const w = app.bounds.map((x) => Math.round((f.ftp * x) / 100));
      rows = [`< ${w[0]} W`, `${w[0]} – ${w[1]} W`, `${w[1]} – ${w[2]} W`, `> ${w[2]} W`];
    }
    const unit = s === 'run' ? 'allure /km' : 'puissance';
    return `<div class="card"><div class="card-top"><h3 class="card-title">Les 4 zones de l'appli</h3><span class="caption">${unit}</span></div>
      <div class="app-zones">${C.APP_ZONES.names.map((n, i) => `<div class="app-zone" title="${pct[i]} ${s === 'run' ? 'de la vitesse seuil' : 'de la FTP'}">
        <i style="background:${colors[i]}"></i><strong>${n}</strong><span>${rows[i]}</span>${groupLabel(i) && groupLabel(i) !== escHtml(n) ? `<span class="app-zone-map">${groupLabel(i)}</span>` : ''}</div>`).join('')}</div>
      <p class="caption app-zones-note">Pour les graphiques et l'analyse des séances, d'après ${app.fromAthlete ? `tes zones ${kind === 'pace' ? "d'allure" : 'de puissance'}` : 'les bornes par défaut (tes zones sont inexploitables)'}.${s === 'run' ? ' En côte, la VAP ou la puissance remplace l\'allure.' : ''}</p>
    </div>`;
  }

  /**
   * Tableau éditable d'un jeu de zones. kind : 'pace' (% vitesse seuil), 'power' (% FTP), 'hr' (bpm).
   * La dernière borne est fixe : 999 (zone ouverte) pour allure / puissance, FC max pour la FC.
   */
  function zoneTableHtml(s, kind) {
    const f = form[s];
    const zKey = `${kind}_zones`;
    const nKey = `${kind}_zone_names`;
    const bounds = f[zKey] || [];
    const names = f[nKey] || [];
    const presets = kind === 'pace' ? C.PACE_ZONE_PRESETS : kind === 'power' ? C.POWER_ZONE_PRESETS : null;
    const title = kind === 'pace' ? "Zones d'allure" : kind === 'power' ? 'Zones de puissance' : 'Zones FC';
    const unit = kind === 'hr' ? 'bpm' : kind === 'pace' ? '% seuil' : '% FTP';

    const presetOptions = kind === 'hr'
      ? `<option value="friel">Friel (% FC seuil)</option><option value="hrmax">% FC max (5 zones)</option>`
      : Object.entries(presets).map(([k, p]) => `<option value="${k}">${escHtml(p.label)}</option>`).join('');

    const rows = bounds.map((b, i) => {
      const last = i === bounds.length - 1;
      const low = i === 0 ? 0 : bounds[i - 1];
      let range = '';
      if (kind === 'pace' && f.threshold_pace > 0) {
        const pace = (pct) => C.fmtPace(1000 / ((f.threshold_pace * pct) / 100));
        range = i === 0 ? `> ${pace(b)}/km` : last ? `< ${pace(low)}/km` : `${pace(low)} – ${pace(b)}/km`;
      } else if (kind === 'power') {
        const ref = f.ftp;
        if (ref > 0) range = i === 0 ? `< ${Math.round((ref * b) / 100)} W` : last ? `> ${Math.round((ref * low) / 100)} W` : `${Math.round((ref * low) / 100)} – ${Math.round((ref * b) / 100)} W`;
      } else if (kind === 'hr') {
        const parts = [];
        if (f.lthr > 0) parts.push(`${i === 0 ? '< ' : `${Math.round(((low + 1) / f.lthr) * 100)} – `}${Math.round((b / f.lthr) * 100)} % seuil`);
        if (f.max_hr > 0) parts.push(`${Math.round((b / f.max_hr) * 100)} % max`);
        range = `${i === 0 ? `≤ ${b}` : `${low + 1} – ${b}`} bpm${parts.length ? `<span class="zone-range-sub">${parts.join(' · ')}</span>` : ''}`;
      }
      const boundCell = last
        ? `<span class="caption">${kind === 'hr' ? `${b} (FC max)` : 'ouverte'}</span>`
        : `<input type="number" class="zone-bound" data-kind="${kind}" data-i="${i}" value="${b}" step="${kind === 'hr' ? 1 : 0.1}" />`;
      return `<tr>
        <td><div class="zone-name-cell"><span class="zone-swatch" style="background:${zoneColor(i, bounds.length)}"></span><input type="text" class="zone-name" data-kind="${kind}" data-i="${i}" value="${escHtml(names[i] ?? `Zone ${i + 1}`)}" maxlength="40" /></div></td>
        <td>${boundCell}</td>
        <td class="zone-range">${range}</td>
        <td>${bounds.length > 2 ? `<button type="button" class="icon-mini zone-del" data-kind="${kind}" data-i="${i}" title="Supprimer la zone">✕</button>` : ''}</td>
      </tr>`;
    }).join('');

    const lthrChanged = kind === 'hr' && loaded[s] && (f.lthr !== loaded[s].lthr || f.max_hr !== loaded[s].max_hr);
    return `<div class="card">
      <div class="card-head"><h3 class="card-title">${title}</h3>
        <div class="athlete-inline">
          <select class="zone-preset" data-kind="${kind}" aria-label="Modèle de zones"><option value="">Appliquer un modèle…</option>${presetOptions}</select>
          <button type="button" class="btn-ghost btn-sm zone-add" data-kind="${kind}">+ Zone</button>
        </div>
      </div>
      ${lthrChanged ? `<p class="alert alert-info zone-notice">FC seuil ou FC max modifiée : les zones FC restent en bpm. <button type="button" class="btn-sm zone-preset-btn" data-kind="hr" data-preset="friel">Recalculer (Friel)</button></p>` : ''}
      ${bounds.length ? `<div class="table-scroll"><table class="zone-edit-table"><thead><tr><th>Nom</th><th>Borne haute (${unit})</th><th>Plage</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="caption">Aucune zone définie : applique un modèle.</p>'}
    </div>`;
  }

  // ── Résumé en lecture ────────────────────────────────────────
  const editBtn = () => (readOnly ? '' : '<button type="button" class="link-btn" data-edit="1">Modifier</button>');

  function thresholdSummaryHtml(s) {
    const f = form[s];
    const items = s === 'run'
      ? [['Allure', f.threshold_pace > 0 ? C.fmtPace(1000 / f.threshold_pace) : null, '/km'], ['FC seuil', f.lthr, 'bpm'], ['FC max', f.max_hr, 'bpm'], ['FTP', f.ftp, 'W']]
      : [['FTP', f.ftp, 'W'], ['FC seuil', f.lthr, 'bpm'], ['FC max', f.max_hr, 'bpm'], ['Rapport', f.ftp > 0 && loaded.weight ? round(f.ftp / loaded.weight, 2) : null, 'W/kg']];
    // La FTP course est facultative : pas de case vide.
    return `<div class="card"><div class="card-top"><h3 class="card-title">Seuils</h3>${editBtn()}</div>
      <div class="value-row">${items.filter(([label, v]) => v || label !== 'FTP' || s === 'ride').map(([label, v, unit]) => `<div><strong>${v ? String(v).replace('.', ',') : '–'}${v ? ` <small>${unit}</small>` : ''}</strong><span>${label}</span></div>`).join('')}</div></div>`;
  }

  /** Préférence gardée par CAP : enregistrée tout de suite, sans passer par Intervals.icu. */
  function hrSensorHtml(s) {
    if (s !== 'run') return '';
    const known = Boolean(loaded.prefs);
    const note = known ? 'Coché : ta FC ajuste légèrement les chronos prédits. Sinon, ils viennent de ton allure seuil et de tes tests AS.' : 'Préférence indisponible pour le moment. Recharge la page.';
    return `<div class="card"><h3 class="card-title">Chronos prédits</h3>
      <label class="switch"><input type="checkbox" id="hrSensor" ${known && loaded.prefs.hrSensor ? 'checked' : ''} ${readOnly || !known ? 'disabled' : ''} /><span class="switch-track"></span><span>J'ai un capteur cardio</span></label>
      <p class="caption" style="margin:10px 0 0;">${note}</p></div>`;
  }

  async function saveHrSensor(input) {
    const id = athleteId;
    const hrSensor = input.checked;
    input.disabled = true;
    try {
      const res = await fetch('/api/athlete/prefs', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ athleteId: id, hrSensor }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      if (id !== athleteId || !loaded) return;
      loaded.prefs = body.prefs;
      toast(hrSensor ? 'Ta FC compte maintenant dans les chronos prédits.' : 'Ta FC ne compte plus dans les chronos prédits.');
      if ($('predSlot')) loadPredictions();
    } catch (e) {
      input.checked = !hrSensor;
      if (id === athleteId) toast(`Échec : ${e.message}`, true);
    } finally {
      input.disabled = false;
    }
  }

  /** Plage de chaque zone dans l'unité de l'athlète. */
  function zoneRanges(f, kind) {
    const b = f[`${kind}_zones`] || [];
    const ref = kind === 'pace' ? f.threshold_pace : f.ftp;
    const at = (pct) => (kind === 'pace' ? C.fmtPace(1000 / ((ref * pct) / 100)) : Math.round((ref * pct) / 100));
    const [below, above] = kind === 'pace' ? ['> ', '< '] : ['< ', '> ']; // une allure plus lente est un nombre plus grand
    return b.map((hi, i) => {
      const lo = i ? b[i - 1] : 0;
      const last = i === b.length - 1;
      if (kind === 'hr') return i ? `${lo + 1} – ${hi}` : `≤ ${hi}`;
      if (!(ref > 0)) return i === 0 ? `< ${hi} %` : last ? `> ${lo} %` : `${lo} – ${hi} %`;
      return i === 0 ? below + at(hi) : last ? above + at(lo) : `${at(lo)} – ${at(hi)}`;
    });
  }

  /** Zones : une seule liste quand allure (ou puissance) et FC ont autant de zones, sinon deux. */
  function zoneSummaryHtml(s) {
    const f = form[s];
    const main = s === 'run' ? 'pace' : 'power';
    const cols = { pace: 'Allure /km', power: 'Puissance W', hr: 'FC bpm' };
    const names = (kind) => (f[`${kind}_zones`] || []).map((_, i) => (f[`${kind}_zone_names`] || [])[i] || `Zone ${i + 1}`);
    const list = (title, kinds) => {
      const labels = names(kinds[0]);
      if (!labels.length) return `<div class="card"><div class="card-top"><h3 class="card-title">${title}</h3>${editBtn()}</div><p class="caption">Aucune zone définie.</p></div>`;
      const ranges = kinds.map((k) => zoneRanges(f, k));
      return `<div class="card zone-list"><div class="card-top"><h3 class="card-title">${title}</h3>${editBtn()}</div>
        <div class="zone-line zone-line-head"><span></span>${kinds.map((k) => `<span>${cols[k]}</span>`).join('')}</div>
        ${labels.map((name, i) => `<div class="zone-line"><span><i class="line-mark" style="background:${zoneColor(i, labels.length)}"></i>${escHtml(name)}</span>${ranges.map((x) => `<b>${x[i]}</b>`).join('')}</div>`).join('')}</div>`;
    };
    const same = names(main).length > 0 && names(main).length === names('hr').length;
    return same ? list('Zones', [main, 'hr'])
      : `<div class="athlete-grid-2">${list(s === 'run' ? "Zones d'allure" : 'Zones de puissance', [main])}${list('Zones FC', ['hr'])}</div>`;
  }

  function renderSettings() {
    if (!loaded) return;
    if (!form[sport]) {
      $('settingsBody').innerHTML = `<p class="alert alert-warning">Aucun réglage « ${SPORT_LABEL[sport]} » sur Intervals.icu pour cet athlète.</p>`;
      return;
    }
    if (!editing || readOnly) {
      $('settingsBody').innerHTML = `${thresholdSummaryHtml(sport)}${hrSensorHtml(sport)}${zoneSummaryHtml(sport)}${appZonesHtml(sport)}`;
      return;
    }
    $('settingsBody').innerHTML = `
      <div class="card-top edit-head"><p class="caption">Réglages d'Intervals.icu, enregistrés seulement après ta confirmation.</p><button type="button" class="btn-ghost" data-edit="0">Terminé</button></div>
      ${thresholdCardHtml(sport)}
      <div class="athlete-grid-2">
        <div id="mainZonesSlot">${zoneTableHtml(sport, sport === 'run' ? 'pace' : 'power')}</div>
        <div id="hrZonesSlot">${zoneTableHtml(sport, 'hr')}</div>
      </div>
      <div id="appZonesSlot">${appZonesHtml(sport)}</div>`;
  }

  /** Re-rendu des parties calculées (sans toucher aux champs de seuil en cours de saisie). */
  function refreshDerived() {
    if (!form[sport] || !editing) return;
    $('appZonesSlot').innerHTML = appZonesHtml(sport);
    $('mainZonesSlot').innerHTML = zoneTableHtml(sport, sport === 'run' ? 'pace' : 'power');
    $('hrZonesSlot').innerHTML = zoneTableHtml(sport, 'hr');
    updateSaveBar();
  }

  /** La dernière borne FC suit la FC max. */
  function syncHrTop(f) {
    if (Array.isArray(f.hr_zones) && f.hr_zones.length && f.max_hr > 0) f.hr_zones[f.hr_zones.length - 1] = Math.round(f.max_hr);
  }

  function applyZonePreset(s, kind, key) {
    const f = form[s];
    let preset = null;
    if (kind === 'pace') preset = C.PACE_ZONE_PRESETS[key];
    else if (kind === 'power') preset = C.POWER_ZONE_PRESETS[key];
    else if (key === 'friel') preset = C.frielHrZones(f.lthr, f.max_hr, s === 'ride' ? 'Ride' : 'Run');
    else if (key === 'hrmax') preset = C.hrMaxZones(f.max_hr);
    if (!preset) {
      toast(kind === 'hr' ? (key === 'friel' ? 'Renseigne d\'abord la FC seuil.' : 'Renseigne d\'abord la FC max.') : 'Modèle inconnu.', true);
      return;
    }
    f[`${kind}_zones`] = preset.bounds.slice();
    f[`${kind}_zone_names`] = preset.names.slice();
    if (kind === 'hr') syncHrTop(f);
    refreshDerived();
  }

  // ── Modifications en attente ─────────────────────────────────
  function diffFor(s) {
    if (!loaded || !loaded[s] || !form[s]) return {};
    const out = {};
    for (const k of Object.keys(FIELD_LABELS)) {
      if (JSON.stringify(loaded[s][k] ?? null) !== JSON.stringify(form[s][k] ?? null)) out[k] = form[s][k] ?? null;
    }
    return out;
  }

  function updateSaveBar() {
    const n = Object.keys(diffFor('run')).length + Object.keys(diffFor('ride')).length;
    $('saveBar').style.display = n ? 'flex' : 'none';
    $('saveCount').textContent = `${n} modification${n > 1 ? 's' : ''} non enregistrée${n > 1 ? 's' : ''}`;
  }

  function fmtFieldValue(k, v, s) {
    if (v == null) return '–';
    if (k === 'threshold_pace') return `${C.fmtPace(1000 / v)}/km`;
    if (k === 'ftp') return `${v} W`;
    if (k === 'lthr' || k === 'max_hr') return `${v} bpm`;
    if (Array.isArray(v)) return v.map((x) => (x === 999 ? '∞' : escHtml(x))).join(' · ');
    return escHtml(v);
  }

  function openConfirm() {
    const blocks = ['run', 'ride'].map((s) => {
      const d = diffFor(s);
      if (!Object.keys(d).length) return '';
      return `<h4 class="confirm-sport">${SPORT_LABEL[s]}</h4><table class="diff-table"><tbody>${Object.entries(d).map(([k, v]) => `<tr>
        <td>${FIELD_LABELS[k]}</td><td><span class="caption">${fmtFieldValue(k, loaded[s][k], s)}</span><br>→ <strong>${fmtFieldValue(k, v, s)}</strong></td></tr>`).join('')}</tbody></table>`;
    }).join('');
    $('confirmBody').innerHTML = blocks;
    $('confirmModal').style.display = 'flex';
  }

  async function confirmSave() {
    const btn = $('confirmOk');
    btn.disabled = true;
    const errors = [];
    for (const s of ['run', 'ride']) {
      const patch = diffFor(s);
      if (!Object.keys(patch).length) continue;
      try {
        const res = await fetch('/api/athlete/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ athleteId, settingsId: form[s].id, patch }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      } catch (e) {
        errors.push(`${SPORT_LABEL[s]} : ${e.message}`);
      }
    }
    btn.disabled = false;
    $('confirmModal').style.display = 'none';
    if (errors.length) toast(`Échec : ${errors.join(' · ')}`, true);
    else toast('Réglages enregistrés sur Intervals.icu.');
    await loadSettings();
  }

  // ── Application d'une valeur issue d'un test ─────────────────
  function applyValues(s, values) {
    if (!form[s]) return toast(`Aucun réglage « ${SPORT_LABEL[s]} » à modifier.`, true);
    Object.assign(form[s], values);
    syncHrTop(form[s]);
    sport = s;
    editing = true;
    setView('settings');
    setSegmented('sportSwitch', 'sport', s);
    renderSettings();
    updateSaveBar();
    for (const k of Object.keys(values)) {
      const input = $(`f_${k}`);
      if (input) {
        input.classList.add('flash');
        setTimeout(() => input.classList.remove('flash'), 1600);
      }
    }
    toast('Valeur reportée dans les paramètres : vérifie, puis enregistre sur Intervals.icu.');
  }

  const applyBtn = (s, values, label = 'Appliquer') => readOnly ? '' :
    `<button type="button" class="btn-sm apply-btn" data-sport="${s}" data-values="${escHtml(JSON.stringify(values))}">${label}</button>`;

  // ── Données terrain ──────────────────────────────────────────
  /** Affiche les données terrain ; période et VAP vivent dans l'en-tête des records (sinon au-dessus). */
  function showField(html) {
    const controls = $('fieldControls');
    $('fieldTop').append(controls); // mis à l'abri avant de remplacer le contenu
    $('fieldBody').innerHTML = html;
    const slot = $('fieldControlsSlot');
    if (slot) slot.append(controls);
  }

  async function loadFieldData() {
    const gen = ++fieldGen;
    showField('<p class="caption">Chargement…</p>');
    const qs = new URLSearchParams({
      athleteId,
      sport: sport === 'ride' ? 'Ride' : 'Run',
      period: $('fieldPeriod').value,
      gap: $('fieldGap').checked ? '1' : '0',
    });
    const isRide = sport === 'ride';
    try {
      // Dernières données terrain connues tout de suite, puis les fraîches si elles ont changé.
      await CapCache.swr(`field:${qs}`, async () => {
        const res = await fetch(`/api/athlete/field-data?${qs}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erreur de chargement.');
        return data;
      }, (data) => {
        if (gen !== fieldGen) return;
        showField(isRide ? rideFieldHtml(data) : runFieldHtml(data));
        if (!isRide) loadPredictions();
      });
    } catch (e) {
      if (gen !== fieldGen || e.shownFromCache) return;
      showField(`<p class="alert alert-error">${escHtml(e.message)}</p>`);
    }
  }

  const activityText = (a) => (a ? `${a.race ? '🏁 ' : ''}${escHtml(a.name || a.id)}${a.date ? ` · ${fmtDate(a.date)}` : ''}` : '');

  /** Records : une ligne par distance ou par durée. */
  function recordRow(item, label, value, sub, badge = '') {
    return `<div class="line-row${item.outlier ? ' row-outlier' : ''}"${item.outlier ? ` title="${escHtml(item.reason)}"` : ''}>
      <div class="line-main"><strong>${label}${badge ? ` <em>${badge}</em>` : ''}</strong><span>${activityText(item.activity)}</span>${item.outlier ? `<span class="outlier-note">Écarté : ${escHtml(item.reason)}</span>` : ''}</div>
      <div class="line-value">${value}${sub ? `<small>${sub}</small>` : ''}</div></div>`;
  }

  /**
   * Estimations tirées des données : { label, value, unit, current, method, values, gap, watch }.
   * `gap` : écart relatif avec le réglage actuel ; `watch` : à signaler si l'écart dépasse 2 %.
   */
  const REVIEW_GAP = 0.02;
  const gapWith = (value, current) => (current > 0 ? Math.abs(value - current) / current : 1);
  const needsReview = (e) => Boolean(e.watch && e.values && e.gap > REVIEW_GAP);

  function hrEstimates(hr, s) {
    const cur = (loaded && loaded[s]) || {};
    const out = [];
    if (hr && hr.lthr) {
      const v = hr.lthr.value;
      out.push({ label: 'FC seuil', value: `${v} bpm`, current: cur.lthr ? `${cur.lthr} bpm` : null, method: hr.lthr.method, values: { lthr: v }, gap: gapWith(v, cur.lthr), watch: true });
    }
    if (hr && hr.maxHr) {
      const v = hr.maxHr.value;
      // Une FC max observée plus basse ne contredit pas le réglage : il faut un effort maximal.
      const higher = !cur.max_hr || v > cur.max_hr;
      out.push({ label: 'FC max observée', value: `${v} bpm`, current: cur.max_hr ? `${cur.max_hr} bpm` : null, method: hr.maxHr.method, values: higher ? { max_hr: v } : null, gap: higher ? 1 : 0, watch: higher });
    }
    return out;
  }

  function runEstimates(d) {
    const cur = (loaded && loaded.run) || {};
    const pace = cur.threshold_pace > 0 ? paceOf(cur.threshold_pace) : null;
    const out = [];
    if (d.vdot) {
      const v = d.vdot.thresholdSpeed;
      // Un record n'est pas forcément un effort maximal : plus rapide que le réglage, il montre que le
      // seuil a progressé ; plus lent, il ne prouve rien et n'est pas proposé.
      const slower = cur.threshold_pace > 0 && v <= cur.threshold_pace;
      out.push({ label: 'Allure seuil', value: paceOf(v), current: pace, method: `${slower ? 'au moins cette allure, ' : ''}88 % du VDOT ${d.vdot.value} (${d.vdot.from})`, values: slower ? null : { threshold_pace: round(v, 4) }, gap: gapWith(v, cur.threshold_pace), watch: !slower });
    }
    out.push(...hrEstimates(d.hr, 'run'));
    if (d.criticalSpeed) {
      const v = d.criticalSpeed.speed;
      out.push({ label: 'Vitesse critique', value: paceOf(v), current: pace, method: `limite haute du seuil, modèle Intervals.icu (D' ${Math.round(d.criticalSpeed.dPrime)} m)`, values: cur.threshold_pace > 0 && v <= cur.threshold_pace ? null : { threshold_pace: round(v, 4) } });
    }
    if (d.vdot) out.push({ label: 'VMA estimée', value: `${String(round(d.vdot.vmaKmh, 1)).replace('.', ',')} km/h`, method: `${C.fmtPace(3600 / d.vdot.vmaKmh)}/km, vVO2max de Daniels` });
    return out;
  }

  function rideEstimates(d) {
    const cur = (loaded && loaded.ride) || {};
    const current = cur.ftp ? `${cur.ftp} W` : null;
    let first = true;
    const ftp = d.estimates.map((e) => {
      const name = e.label.replace(/^eFTP Intervals\.icu — /, '');
      const watch = !e.outlier && first;
      if (watch) first = false;
      return {
        label: `FTP · ${name}`, value: `${e.ftp} W`, current, outlier: e.outlier,
        method: [e.label !== name ? 'eFTP Intervals.icu' : '', e.outlier ? `écartée : ${e.reason}` : ''].filter(Boolean).join(', '),
        values: e.outlier ? null : { ftp: e.ftp }, gap: gapWith(e.ftp, cur.ftp), watch,
      };
    });
    return [...ftp, ...hrEstimates(d.hr, 'ride')];
  }

  function estimateRow(e, s) {
    // À revoir : l'écart suffit, la méthode est au survol. Ailleurs : la méthode dit d'où vient le chiffre.
    const current = e.current ? `réglage : ${e.current}` : 'non renseignée';
    const sub = needsReview(e) ? current : [e.current ? current : '', e.method || ''].filter(Boolean).join(' · ');
    return `<div class="line-row${e.outlier ? ' row-outlier' : ''}" title="${escHtml(e.method || '')}"><div class="line-main"><strong>${escHtml(e.label)}</strong><span>${escHtml(sub)}</span></div>
      <div class="line-value">${e.value}</div>${e.values ? applyBtn(s, e.values) : ''}</div>`;
  }

  /** Réglages qui s'écartent des données ; le reste des estimations est replié. */
  function estimatesHtml(list, s) {
    if (!list.length) return '';
    const review = list.filter(needsReview);
    const others = list.filter((e) => !review.includes(e));
    return `<div class="card list-card"><div class="card-top"><h3 class="card-title">${review.length > 1 ? 'Réglages à revoir' : review.length ? 'Réglage à revoir' : 'Réglages à jour'}</h3>${review.length ? '' : '<span class="caption">moins de 2 % d\'écart</span>'}</div>
      ${review.map((e) => estimateRow(e, s)).join('')}
      ${others.length ? `<details class="more-list"><summary>${others.length} ${review.length ? 'autre' : 'estimation'}${others.length > 1 ? 's' : ''}${review.length ? ` estimation${others.length > 1 ? 's' : ''}` : ''}</summary>${others.map((e) => estimateRow(e, s)).join('')}</details>` : ''}</div>`;
  }

  /** Chronos prédits : même calcul que l'onglet Compétition (allure seuil réglée), pas les records. */
  let predGen = 0;
  async function loadPredictions() {
    const gen = ++predGen;
    const id = athleteId;
    const slot = () => (gen === predGen ? $('predSlot') : null);
    try {
      await CapCache.swr(`pred:${id}`, async () => {
        const res = await fetch(`/api/athlete/predictions?${new URLSearchParams({ athleteId: id })}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erreur de chargement.');
        return data;
      }, (d) => { if (slot()) slot().innerHTML = predictionsHtml(d); });
    } catch (e) {
      if (slot() && !e.shownFromCache) slot().innerHTML = `<div class="card"><h3 class="card-title">Chronos prédits</h3><p class="caption">Indisponibles : ${escHtml(e.message)}</p></div>`;
    }
  }

  function predictionsHtml(d) {
    const races = d.predictions || [];
    if (!races.length) return '<div class="card"><h3 class="card-title">Chronos prédits</h3><p class="caption">Règle ton allure seuil dans les paramètres pour les calculer.</p></div>';
    const when = d.goal ? `pour le ${fmtDate(d.goal.date)} (${escHtml(d.goal.name)})` : "aujourd'hui";
    const base = [
      d.thresholdPace ? `ton allure seuil réglée (${paceOf(d.thresholdPace)})` : '',
      races.some((r) => r.sessions) ? 'tes séances récentes' : '',
      races.some((r) => r.tests) ? 'tes tests AS' : '',
    ].filter(Boolean).join(' et ');
    return `<div class="card"><h3 class="card-title">Chronos prédits</h3>
      <div class="value-row">${races.map((r) => `<div><span>${r.label}</span><strong>${C.fmtHms(r.mid)}</strong><span>${C.fmtPace(r.paceMid)}/km</span></div>`).join('')}</div>
      <p class="caption">Même calcul que dans Compétition, ${when} : d'après ${base}, à plat.</p></div>`;
  }

  /** Records, avec le choix de la période ; FC et explications repliées. */
  function recordsHtml(title, rows, empty, items, hr) {
    const points = hr && hr.points ? hr.points : [];
    const outliers = [...items, ...points].some((x) => x && x.outlier);
    return `<div class="card list-card"><div class="card-top"><h3 class="card-title">${title}</h3><div class="athlete-inline" id="fieldControlsSlot"></div></div>
      ${rows || `<p class="caption">${empty}</p>`}
      ${points.length ? `<details class="more-list"><summary>FC moyenne maximale par durée</summary>${points.map((p) => recordRow(p, p.label, `${p.value} bpm`)).join('')}</details>` : ''}
      <p class="caption">Fiables seulement si la période contient de vrais efforts maximaux.${outliers ? ' Barré : valeur aberrante, exclue des estimations.' : ''}</p></div>`;
  }

  function runFieldHtml(d) {
    const rows = d.records.map((r) => {
      const best = d.vdot && r.label === d.vdot.from;
      return recordRow(r, r.label, C.fmtHms(r.timeS), `${C.fmtPace(r.paceS)}/km`, r.vdot ? `VDOT ${String(r.vdot).replace('.', ',')}${best ? ' · meilleur' : ''}` : '');
    }).join('');
    return '<div id="predSlot"><div class="card"><h3 class="card-title">Chronos prédits</h3><p class="caption">Calcul…</p></div></div>' + estimatesHtml(runEstimates(d), 'run')
      + recordsHtml(d.gap ? 'Records · VAP' : 'Records', rows, 'Aucun record de course à pied sur la période.', d.records, d.hr);
  }

  function rideFieldHtml(d) {
    const w = loaded && loaded.weight;
    const rows = d.records.map((r) => recordRow(r, r.label, `${r.watts} W`, w ? `${String(round(r.watts / w, 2)).replace('.', ',')} W/kg` : '')).join('');
    return estimatesHtml(rideEstimates(d), 'ride')
      + recordsHtml('Records de puissance', rows, 'Aucune donnée de puissance vélo sur la période.', d.records, d.hr);
  }

  // ── Test de performance (VDOT) ───────────────────────────────
  function updateVdotInputs() {
    const f = $('vdotFormat').value;
    const timed = f === 'halfcooper' || f === 'cooper';
    $('vdotDistField').style.display = timed || f === 'custom' ? '' : 'none';
    $('vdotTimeField').style.display = timed ? 'none' : '';
  }

  function renderVdot() {
    const f = $('vdotFormat').value;
    let dist = null;
    let time = null;
    if (f === 'halfcooper' || f === 'cooper') {
      dist = Number($('vdotDist').value);
      time = f === 'cooper' ? 720 : 360;
    } else {
      dist = f === 'custom' ? Number($('vdotDist').value) : Number(f);
      time = C.parseHms($('vdotTime').value);
    }
    const out = $('vdotResult');
    const vdot = dist > 0 && time > 0 ? C.vdotFromPerformance(dist, time) : null;
    if (!vdot || vdot < 15 || vdot > 90) {
      out.innerHTML = dist > 0 && time > 0 ? '<p class="caption">Performance hors du domaine du modèle.</p>' : '';
      return;
    }
    const tSpeed = C.thresholdSpeedFromVdot(vdot);
    const tPace = 1000 / tSpeed;
    const vma = C.vmaFromVdot(vdot);
    const warn = time < 210 || time > 4 * 3600 ? '<p class="caption">⚠ Modèle de Daniels fiable entre ~3,5 min et ~4 h d\'effort.</p>' : '';
    const preds = [['5 km', 5000], ['10 km', 10000], ['Semi', 21097.5], ['Marathon', 42195]]
      .map(([l, d]) => { const t = C.predictTimeS(vdot, d); return `<td><span class="caption">${l}</span><br><strong>${C.fmtHms(t)}</strong><br><span class="caption">${C.fmtPace(t / (d / 1000))}/km</span></td>`; }).join('');
    const repS = C.parseMmSs($('vdotRep') ? $('vdotRep').value : '') || null;
    const reps = C.bakkenRepPaces(tPace).map((b) => {
      const hit = repS && repS >= b.minS && repS <= b.maxS;
      return `<tr${hit ? ' class="row-best"' : ''}><td>${b.label}</td><td>${C.fmtPace(b.fastPaceS)} – ${C.fmtPace(b.slowPaceS)}/km</td><td class="caption">${b.fromPct > 0 ? '+' : ''}${b.fromPct} à +${b.toPct} %</td></tr>`;
    }).join('');
    out.innerHTML = `${warn}
      <div class="metric-grid">
        <div class="metric-tile"><span class="metric-label">VDOT</span><span class="metric-value">${round(vdot, 1)}</span></div>
        <div class="metric-tile"><span class="metric-label">Allure seuil</span><span class="metric-value">${C.fmtPace(tPace)}/km</span><span class="metric-sub">${round(tSpeed * 3.6, 1)} km/h</span></div>
        <div class="metric-tile"><span class="metric-label">VMA estimée</span><span class="metric-value">${round(vma, 1)} km/h</span><span class="metric-sub">${C.fmtPace(3600 / vma)}/km</span></div>
      </div>
      <table class="zone-table pred-table"><tbody><tr>${preds}</tr></tbody></table>
      <div class="rep-head"><h4 class="field-sub" style="margin:0;">Allures de répétition (Bakken)</h4>
        <label class="athlete-inline caption">Durée <input type="text" id="vdotRep" value="${escHtml($('vdotRep') ? $('vdotRep').value : '')}" placeholder="3:00" style="width:70px" /></label></div>
      <table class="zone-table"><tbody>${reps}</tbody></table>
      <div class="apply-row">${applyBtn('run', { threshold_pace: round(tSpeed, 4) }, `Appliquer l'allure seuil (${C.fmtPace(tPace)}/km)`)}</div>`;
  }

  // ── Tests vélo ───────────────────────────────────────────────
  function renderBike() {
    const out = $('bikeResult');
    const values = {};
    let tiles = '';
    $('cpPredictor').style.display = 'none';
    if (bikeTest === 'cp') return renderCriticalPower();
    if (bikeTest === '20') {
      const w = Number($('b20W').value);
      const hr = Number($('b20Hr').value);
      if (w > 0) {
        values.ftp = Math.round(C.ftpFrom20min(w));
        tiles += `<div class="metric-tile"><span class="metric-label">FTP</span><span class="metric-value">${values.ftp} W</span>${loaded && loaded.weight ? `<span class="metric-sub">${round(values.ftp / loaded.weight, 2)} W/kg</span>` : ''}</div>`;
      }
      if (hr > 0) {
        values.lthr = Math.round(C.lthrFrom20minHr(hr));
        tiles += `<div class="metric-tile"><span class="metric-label">FC seuil</span><span class="metric-value">${values.lthr} bpm</span></div>`;
      }
    } else {
      const w = Number($('rampW').value);
      if (w > 0) {
        values.ftp = Math.round(C.ftpFromRamp(w));
        tiles += `<div class="metric-tile"><span class="metric-label">FTP</span><span class="metric-value">${values.ftp} W</span>${loaded && loaded.weight ? `<span class="metric-sub">${round(values.ftp / loaded.weight, 2)} W/kg</span>` : ''}</div>`;
      }
    }
    out.innerHTML = tiles ? `<div class="metric-grid">${tiles}</div><div class="apply-row">${applyBtn('ride', values, 'Appliquer au profil vélo')}</div>` : '';
  }

  const CP_ERRORS = {
    missing: '',
    'same-duration': 'Les deux efforts doivent avoir des durées différentes.',
    'not-decreasing': "L'effort le plus court doit être le plus puissant : sinon, au moins un des deux n'était pas maximal.",
    'too-steep': "L'écart entre les deux puissances est trop grand pour ce modèle : vérifie les valeurs.",
  };
  const isOutsideCp = (secs) => secs < C.CP_VALID_S[0] || secs > C.CP_VALID_S[1];
  const CP_WARNING = 'hors de la plage fiable (2 à 30 min)';

  /** Puissance critique et W' d'après les deux efforts, puis prédictions. */
  function renderCriticalPower() {
    const efforts = [1, 2].map((n) => ({ t: C.parseEffortDuration($(`cpT${n}`).value), p: Number($(`cpW${n}`).value) }));
    const out = $('bikeResult');
    const model = C.criticalPower(...efforts);
    if (model.error) {
      const unread = [1, 2].some((n) => $(`cpT${n}`).value.trim() && !efforts[n - 1].t);
      const text = unread ? 'Durée illisible : écris par exemple 3:00 ou 3 (minutes).' : CP_ERRORS[model.error];
      out.innerHTML = text ? `<p class="alert alert-warning">${text}</p>` : '';
      return;
    }
    const weight = loaded && loaded.weight;
    const { cp, wPrime } = model;
    const ftp = Math.round(C.ftpFromCp(cp));
    const notes = [];
    if (efforts.some((e) => isOutsideCp(e.t))) notes.push('Un des efforts dure moins de 2 min ou plus de 30 min : le modèle y est peu fiable.');
    if (wPrime < 5000 || wPrime > 35000) notes.push("W' inhabituel (5 à 35 kJ en général) : un des deux efforts n'était sans doute pas maximal.");
    out.innerHTML = `${notes.map((n) => `<p class="alert alert-warning">${n}</p>`).join('')}
      <div class="metric-grid">
        <div class="metric-tile"><span class="metric-label">Puissance critique (CP)</span><span class="metric-value">${Math.round(cp)} W</span>${weight ? `<span class="metric-sub">${round(cp / weight, 2)} W/kg</span>` : ''}</div>
        <div class="metric-tile"><span class="metric-label">W' (réserve au-dessus de CP)</span><span class="metric-value">${round(wPrime / 1000, 1)} kJ</span>${weight ? `<span class="metric-sub">${Math.round(wPrime / weight)} J/kg</span>` : ''}</div>
        <div class="metric-tile"><span class="metric-label">FTP estimée</span><span class="metric-value">${ftp} W</span><span class="metric-sub">environ 95 % de CP</span></div>
      </div>
      <div class="apply-row">${applyBtn('ride', { ftp }, `Appliquer la FTP (${ftp} W)`)}</div>`;

    $('cpPredictor').style.display = '';
    const secs = C.parseEffortDuration($('cpForT').value);
    const watts = Number($('cpForW').value);
    const perKg = (w) => (weight ? ` (${round(w / weight, 2)} W/kg)` : '');
    const atT = C.powerForDuration(model, secs);
    $('cpOutW').innerHTML = !$('cpForT').value.trim() ? 'Donne la puissance maximale tenable'
      : !secs ? 'Durée illisible (ex. 8:00 ou 8)'
        : `<strong>${Math.round(atT)} W</strong>${perKg(atT)}${isOutsideCp(secs) ? `, ${CP_WARNING}` : ''}`;
    const atW = C.durationForPower(model, watts);
    $('cpOutT').innerHTML = !(watts > 0) ? 'Donne la durée maximale tenable'
      : atW === Infinity ? 'Sous la puissance critique : pas de limite prévue par le modèle'
        : `<strong>${C.fmtHms(atW)}</strong>${isOutsideCp(atW) ? `, ${CP_WARNING}` : ''}`;
    const marks = [2, 3, 5, 8, 12, 20, 30];
    $('cpTable').innerHTML = `<div class="table-scroll"><table class="zone-table"><thead><tr><th>Durée</th><th>Puissance max</th>${weight ? '<th>W/kg</th>' : ''}<th>% de CP</th></tr></thead><tbody>
      ${marks.map((m) => { const p = C.powerForDuration(model, m * 60); return `<tr><td>${m} min</td><td><span class="val">${Math.round(p)} W</span></td>${weight ? `<td>${round(p / weight, 2)}</td>` : ''}<td>${Math.round((p / cp) * 100)} %</td></tr>`; }).join('')}
      </tbody></table></div>
      <p class="caption">P(t) = CP + W' / t, pour un effort régulier, frais et sans récupération. Au-delà de 30 min, la puissance réelle est plus basse que la prévision.</p>`;
  }

  // ── Interface ────────────────────────────────────────────────
  function setSegmented(containerId, attr, value) {
    $(containerId).querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset[attr] === value));
  }

  // Grand écran : les deux vues côte à côte, sans onglets (même largeur que dans style.css).
  const wide = window.matchMedia('(min-width: 1000px)');
  const isSplit = () => wide.matches && !readOnly;
  wide.addEventListener('change', () => setView(view));

  function setView(v) {
    view = v;
    setSegmented('viewSwitch', 'view', v);
    $('settingsView').style.display = isSplit() || v === 'settings' ? '' : 'none';
    $('testsView').style.display = isSplit() || v === 'tests' ? '' : 'none';
    syncTests();
  }

  /** Tests du sport choisi ; les records ne sont chargés qu'à l'affichage (athlète ou sport changé). */
  function syncTests() {
    $('runTests').style.display = sport === 'run' ? '' : 'none';
    $('rideTests').style.display = sport === 'ride' ? '' : 'none';
    $('fieldGapWrap').style.display = sport === 'run' ? '' : 'none';
    const key = `${athleteId}:${sport}`;
    if ((isSplit() || view === 'tests') && $('fieldBody').dataset.loaded !== key) {
      $('fieldBody').dataset.loaded = key;
      loadFieldData();
    }
  }

  let toastTimer = null;
  function toast(msg, isError = false) {
    const t = $('athleteToast');
    t.textContent = msg;
    t.classList.toggle('error', isError);
    t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, 4500);
  }

  $('viewSwitch').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
  $('sportSwitch').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    sport = b.dataset.sport;
    setSegmented('sportSwitch', 'sport', sport);
    renderSettings();
    syncTests();
  });

  // Champs de seuil : mis à jour à la frappe (les tableaux de zones suivent).
  $('settingsBody').addEventListener('input', (e) => {
    const t = e.target;
    const f = form[sport];
    if (!f) return;
    if (t.id === 'f_threshold_pace') {
      const secs = C.parseMmSs(t.value);
      if (secs >= 125 && secs <= 666) f.threshold_pace = round(1000 / secs, 4);
      else if (!t.value.trim()) f.threshold_pace = null;
      $('h_threshold_pace').textContent = f.threshold_pace > 0 ? `${round(f.threshold_pace * 3.6, 2)} km/h` : 'Allure invalide (ex. 4:05)';
      refreshDerived();
    } else if (t.dataset.num) {
      const key = t.id.slice(2);
      const v = t.value === '' ? null : Number(t.value);
      f[key] = v != null && Number.isFinite(v) ? v : null;
      if (key === 'max_hr') syncHrTop(f);
      refreshDerived();
    }
  });

  // Tableaux de zones : validés à la sortie du champ (le tableau est alors redessiné).
  $('settingsBody').addEventListener('change', (e) => {
    const t = e.target;
    const f = form[sport];
    if (!f) return;
    const kind = t.dataset.kind;
    if (t.classList.contains('zone-bound')) {
      const arr = f[`${kind}_zones`];
      const v = Number(t.value);
      const i = Number(t.dataset.i);
      const lo = i > 0 ? arr[i - 1] : 0;
      const hi = arr[i + 1];
      if (!(v > lo) || !(v < hi)) toast(`La borne doit être comprise entre ${lo} et ${hi === 999 ? 'la zone ouverte' : hi}.`, true);
      else arr[i] = v;
      refreshDerived();
    } else if (t.classList.contains('zone-name')) {
      const names = f[`${kind}_zone_names`] || (f[`${kind}_zone_names`] = (f[`${kind}_zones`] || []).map((_, k) => `Zone ${k + 1}`));
      names[Number(t.dataset.i)] = t.value.trim() || `Zone ${Number(t.dataset.i) + 1}`;
      updateSaveBar();
    } else if (t.classList.contains('zone-preset') && t.value) {
      applyZonePreset(sport, kind, t.value);
    }
  });

  $('settingsBody').addEventListener('click', (e) => {
    const f = form[sport];
    if (!f) return;
    const edit = e.target.closest('[data-edit]');
    if (edit) {
      editing = edit.dataset.edit === '1';
      renderSettings();
      window.scrollTo({ top: 0 });
      return;
    }
    const del = e.target.closest('.zone-del');
    if (del) {
      const kind = del.dataset.kind;
      const i = Number(del.dataset.i);
      const arr = f[`${kind}_zones`];
      const names = f[`${kind}_zone_names`];
      // Supprimer la dernière zone : l'avant-dernière devient la zone finale (ouverte / FC max).
      if (i === arr.length - 1) arr.splice(i - 1, 1);
      else arr.splice(i, 1);
      if (names) names.splice(i, 1);
      if (kind === 'hr') syncHrTop(f);
      refreshDerived();
      return;
    }
    const add = e.target.closest('.zone-add');
    if (add) {
      const kind = add.dataset.kind;
      const arr = f[`${kind}_zones`] || (f[`${kind}_zones`] = kind === 'hr' ? [f.max_hr || 190] : [999]);
      const names = f[`${kind}_zone_names`] || (f[`${kind}_zone_names`] = arr.map((_, k) => `Zone ${k + 1}`));
      // Nouvelle zone insérée avant la zone finale, à mi-chemin de la borne précédente.
      const n = arr.length;
      const prev = n >= 2 ? arr[n - 2] : 0;
      const top = kind === 'hr' ? arr[n - 1] : prev + 20;
      const mid = round((prev + top) / 2, kind === 'hr' ? 0 : 1);
      if (!(mid > prev) || !(mid < arr[n - 1])) return toast('Plus de place pour une zone supplémentaire.', true);
      arr.splice(n - 1, 0, mid);
      names.splice(n - 1, 0, `Zone ${n}`);
      refreshDerived();
      return;
    }
    const presetBtn = e.target.closest('.zone-preset-btn');
    if (presetBtn) applyZonePreset(sport, presetBtn.dataset.kind, presetBtn.dataset.preset);
  });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('.apply-btn');
    if (!b) return;
    try {
      applyValues(b.dataset.sport, JSON.parse(b.dataset.values));
    } catch (_) { /* valeurs illisibles : ignorées */ }
  });

  $('settingsBody').addEventListener('change', (e) => { if (e.target.id === 'hrSensor') saveHrSensor(e.target); });
  $('discardBtn').addEventListener('click', () => {
    form = { run: clone(loaded.run), ride: clone(loaded.ride) };
    editing = false;
    renderSettings();
    updateSaveBar();
  });
  $('saveBtn').addEventListener('click', openConfirm);
  $('confirmCancel').addEventListener('click', () => { $('confirmModal').style.display = 'none'; });
  $('confirmModal').addEventListener('click', (e) => { if (e.target === $('confirmModal')) $('confirmModal').style.display = 'none'; });
  $('confirmOk').addEventListener('click', confirmSave);

  // Tests
  $('fieldPeriod').addEventListener('change', loadFieldData);
  $('fieldGap').addEventListener('change', loadFieldData);
  $('vdotFormat').addEventListener('change', () => { updateVdotInputs(); renderVdot(); });
  ['vdotDist', 'vdotTime'].forEach((id) => $(id).addEventListener('input', renderVdot));
  $('vdotResult').addEventListener('input', (e) => {
    if (e.target.id !== 'vdotRep') return;
    const pos = e.target.selectionStart;
    renderVdot();
    const rep = $('vdotRep');
    rep.focus();
    rep.setSelectionRange(pos, pos);
  });
  ['b20W', 'b20Hr', 'rampW', 'cpT1', 'cpW1', 'cpT2', 'cpW2', 'cpForT', 'cpForW'].forEach((id) => $(id).addEventListener('input', renderBike));
  $('bikeTestSwitch').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    bikeTest = b.dataset.test;
    setSegmented('bikeTestSwitch', 'test', bikeTest);
    $('bike20').style.display = bikeTest === '20' ? '' : 'none';
    $('bikeRamp').style.display = bikeTest === 'ramp' ? '' : 'none';
    $('bikeCp').style.display = bikeTest === 'cp' ? '' : 'none';
    renderBike();
  });

  // Changement d'athlète (sélecteur de la barre de navigation).
  const athleteSelect = $('athleteSelect');
  if (athleteSelect) {
    athleteSelect.addEventListener('change', () => {
      const pending = Object.keys(diffFor('run')).length + Object.keys(diffFor('ride')).length;
      if (pending && !window.confirm('Des modifications non enregistrées seront perdues. Continuer ?')) {
        athleteSelect.value = athleteId;
        return;
      }
      athleteId = athleteSelect.value;
      loaded = null;
      $('athleteMeta').textContent = 'Chargement des réglages…';
      loadSettings();
      syncTests();
    });
  }

  window.addEventListener('beforeunload', (e) => {
    if (Object.keys(diffFor('run')).length + Object.keys(diffFor('ride')).length) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  updateVdotInputs();
  loadSettings();
  setView(view); // grand écran : affiche et charge aussi les tests
})();
