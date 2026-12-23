/** Onglet Comptes : créer, inviter, suspendre et supprimer les comptes des coachés. */
(function () {
  'use strict';

  const boot = window.__ACCOUNTS__ || {};
  const rowsEl = document.getElementById('accountRows');
  const modal = document.getElementById('accountModal');
  const title = document.getElementById('accountModalTitle');
  const body = document.getElementById('accountModalBody');
  let rows = [];
  let opener = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const day = (ms) => new Date(ms).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
  const STATUS = { active: 'Actif', invited: 'Invité', expired: 'Lien expiré', suspended: 'Suspendu' };

  async function api(method, path, data) {
    const res = await fetch(`/api/accounts${path}`, {
      method,
      headers: data ? { 'Content-Type': 'application/json' } : {},
      body: data ? JSON.stringify(data) : undefined,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || 'Connexion au serveur impossible. Réessaie.');
    return out;
  }

  function detail(r) {
    if (r.status === 'none') return 'Pas de compte';
    const link = r.inviteExp ? ` · lien valable jusqu'au ${day(r.inviteExp)}` : '';
    return esc(r.user) + link + (r.unlisted ? ' · absent de ta liste Intervals.icu' : '');
  }

  function render() {
    if (!rows.length) {
      rowsEl.innerHTML = '<p class="caption">Aucun athlète suivi trouvé sur Intervals.icu.</p>';
      return;
    }
    rowsEl.innerHTML = rows.map((r, i) => `<div class="line-row">
      <div class="line-main"><strong>${esc(r.name)}</strong><span>${detail(r)}</span></div>
      ${r.status === 'none'
    ? `<button type="button" class="btn-ghost" data-create="${i}" aria-label="Créer le compte de ${esc(r.name)}"${boot.hasStore ? '' : ' disabled'}>Créer</button>`
    : `<span class="badge-soft account-${r.status}">${STATUS[r.status]}</span><button type="button" class="btn-ghost" data-manage="${i}" aria-label="Gérer le compte de ${esc(r.name)}">Gérer</button>`}
    </div>`).join('');
  }

  async function load() {
    try {
      rows = (await api('GET', '')).rows;
      render();
    } catch (e) {
      rowsEl.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
    }
  }

  // ── Fenêtre ────────────────────────────────────────────────────────────────────────────────
  function open(heading, html) {
    if (modal.style.display !== 'flex') opener = document.activeElement;
    title.textContent = heading;
    body.innerHTML = html;
    modal.style.display = 'flex';
    const first = body.querySelector('[autofocus]') || body.querySelector('button, input');
    if (first) first.focus();
  }
  function close() {
    modal.style.display = 'none';
    body.innerHTML = '';
    if (opener && opener.isConnected) opener.focus();
  }
  const errorBox = '<div class="alert alert-error" role="alert" data-error hidden></div>';
  const closeBtn = (label) => `<button type="button" class="btn-ghost" data-close>${label}</button>`;

  /** Exécute une action, bouton bloqué ; l'erreur s'affiche dans la fenêtre. */
  async function run(button, action) {
    const box = body.querySelector('[data-error]');
    if (box) box.hidden = true;
    button.disabled = true;
    try {
      await action();
    } catch (e) {
      button.disabled = false;
      if (box) { box.textContent = e.message; box.hidden = false; }
    }
  }

  function showLink(r, url) {
    open(`Lien pour ${r.name}`, `
      <p class="caption">Envoie-lui ce lien pour choisir son mot de passe. Il sert une seule fois, pendant ${boot.inviteDays} jours, et ne sera plus affiché.</p>
      <div class="field"><label for="inviteLink">Lien d'invitation</label><input type="text" id="inviteLink" readonly value="${esc(url)}" /></div>
      <div class="modal-actions">${closeBtn('Fermer')}<button type="button" id="shareLink" autofocus>${navigator.share ? 'Partager' : 'Copier'}</button></div>`);
    const input = document.getElementById('inviteLink');
    input.addEventListener('focus', () => input.select());
    const button = document.getElementById('shareLink');
    button.addEventListener('click', async () => {
      try {
        if (navigator.share) return await navigator.share({ title: 'CAP', url });
        await navigator.clipboard.writeText(url);
        button.textContent = 'Copié';
      } catch (e) {
        if (e.name !== 'AbortError') { input.focus(); input.select(); }
      }
    });
  }

  function showCreate(r) {
    const suggestion = r.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '.').replace(/^\.+|\.+$/g, '');
    open(`Compte de ${r.name}`, `
      <form id="createForm">
        <div class="field"><label for="newUser">Identifiant</label>
          <input type="text" id="newUser" value="${esc(suggestion)}" required minlength="2" maxlength="60" autocomplete="off" autocapitalize="none" spellcheck="false" autofocus />
          <span class="field-hint">Sert à la connexion. Le mot de passe se choisit avec le lien que tu enverras.</span></div>
        ${errorBox}
        <div class="modal-actions">${closeBtn('Annuler')}<button type="submit">Créer le lien</button></div>
      </form>`);
    const form = document.getElementById('createForm');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      run(form.querySelector('[type="submit"]'), async () => {
        const { url } = await api('POST', '', { athleteId: r.athleteId, user: document.getElementById('newUser').value });
        showLink(r, url);
        load();
      });
    });
  }

  function showManage(r) {
    const id = encodeURIComponent(r.athleteId);
    const suspended = r.status === 'suspended';
    open(r.name, `
      <p class="caption">Identifiant : ${esc(r.user)}</p>
      <div class="account-actions">
        ${suspended ? '' : `<button type="button" class="btn-ghost" data-do="invite">${r.status === 'active' ? 'Nouveau mot de passe' : 'Nouveau lien'}</button>`}
        <button type="button" class="btn-ghost" data-do="suspend">${suspended ? 'Réactiver' : 'Suspendre'}</button>
        <button type="button" class="btn-ghost btn-danger" data-do="delete">Supprimer</button>
      </div>
      ${r.status === 'active' ? '<p class="caption">« Nouveau mot de passe » crée un lien à lui envoyer. L\'actuel marche tant que ce lien n\'a pas servi.</p>' : ''}
      ${errorBox}
      <div class="modal-actions">${closeBtn('Fermer')}</div>`);
    const on = (name, fn) => {
      const button = body.querySelector(`[data-do="${name}"]`);
      if (button) button.addEventListener('click', () => fn(button));
    };
    on('invite', (b) => run(b, async () => { showLink(r, (await api('POST', `/${id}/invite`)).url); load(); }));
    on('suspend', (b) => run(b, async () => { await api('POST', `/${id}/suspend`, { suspended: !suspended }); close(); await load(); }));
    on('delete', () => {
      open(`Supprimer le compte de ${r.name} ?`, `
        <p class="caption">Ce compte ne pourra plus se connecter. Ses séances et ses parcours ne changent pas.</p>
        ${errorBox}
        <div class="modal-actions">${closeBtn('Annuler')}<button type="button" class="btn-ghost btn-danger" data-do="confirm">Supprimer</button></div>`);
      on('confirm', (b) => run(b, async () => { await api('DELETE', `/${id}`); close(); await load(); }));
    });
  }

  // ── Activité des coachés ───────────────────────────────────────────────────────────────────
  const activityEl = document.getElementById('activityRows');
  const filterEl = document.getElementById('activityFilter');
  const PAGE = 15;
  let entries = [];
  let shown = PAGE;

  const isoDay = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
  function when(ms) {
    const d = new Date(ms);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 864e5);
    const label = days === 0 ? "Aujourd'hui" : days === 1 ? 'Hier' : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
    return `${label}, ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  }
  const EVENTS = {
    login: () => 'Connexion',
    visit: () => 'Ouverture de CAP',
    joined: () => 'Compte activé, première connexion',
    password: () => 'Nouveau mot de passe choisi',
    move: (e) => `${e.name ? `« ${esc(e.name)} »` : 'Séance'} déplacée${e.from ? ` du ${isoDay(e.from)}` : ''} au ${isoDay(e.to)}`,
  };

  function renderActivity() {
    const list = entries.filter((e) => EVENTS[e.type] && (!filterEl.value || e.athleteId === filterEl.value));
    if (!list.length) {
      activityEl.innerHTML = '<p class="caption">Aucune activité pour le moment.</p>';
      return;
    }
    activityEl.innerHTML = list.slice(0, shown).map((e) => `<div class="line-row">
      <div class="line-main"><strong>${esc(e.who)}</strong><span>${EVENTS[e.type](e)}</span></div>
      <time class="activity-time" datetime="${new Date(e.at).toISOString()}">${when(e.at)}</time>
    </div>`).join('') + (list.length > shown ? '<button type="button" class="link-btn" id="activityMore">Afficher plus</button>' : '');
    const more = document.getElementById('activityMore');
    if (more) more.addEventListener('click', () => { shown += PAGE * 2; renderActivity(); });
  }

  async function loadActivity() {
    try {
      entries = (await api('GET', '/activity')).entries;
    } catch (e) {
      activityEl.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
      return;
    }
    const people = [...new Map(entries.map((e) => [e.athleteId, e.who]))];
    filterEl.innerHTML = '<option value="">Tous</option>' + people.map(([id, who]) => `<option value="${esc(id)}">${esc(who)}</option>`).join('');
    filterEl.hidden = people.length < 2;
    renderActivity();
  }
  filterEl.addEventListener('change', () => { shown = PAGE; renderActivity(); });

  rowsEl.addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.create) showCreate(rows[button.dataset.create]);
    else if (button.dataset.manage) showManage(rows[button.dataset.manage]);
  });
  modal.addEventListener('click', (e) => { if (e.target === modal || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.style.display === 'flex') close(); });

  load();
  loadActivity();
})();
