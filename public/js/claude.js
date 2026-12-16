/* Onglet Claude : conversation en flux et ajout au calendrier des séances proposées. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const log = $('coachLog');
  if (!log || !window.__COACH__) return;
  const ideas = $('coachIdeas');
  const form = $('coachForm');
  const input = $('coachInput');
  const send = $('coachSend');
  const reset = $('coachNew');
  const picker = $('athleteSelect');

  const ZONE_LABELS = ['EF', 'Zone grise', 'Sub-seuil', 'VO2'];
  const ZONE_COLORS = ['#3b82f6', '#94a3b8', '#f59e0b', '#ef4444'];

  let athleteId = String(window.__COACH__.athleteId || '0');
  // Conversation de l'athlète affiché. `history` est renvoyé tel quel au serveur, qui ne garde rien.
  // `plans` et `usages` : propositions et consommation de chaque réponse, par rang dans `history`.
  // `added` : séances ajoutées au calendrier (clé « proposition:rang ») ; `news` : à signaler à Claude.
  let chat = null;
  let running = null; // AbortController de la réponse en cours

  // ── Mémoire : session du navigateur (effacée à la fermeture), une conversation par athlète ──
  const storeKey = () => `claude.${athleteId}`;
  function load() {
    chat = { history: [], plans: {}, usages: {}, added: {}, news: [] };
    try { chat = { ...chat, ...JSON.parse(sessionStorage.getItem(storeKey()) || '{}') }; } catch (e) { /* illisible : conversation vide */ }
  }
  function save() {
    try { sessionStorage.setItem(storeKey(), JSON.stringify(chat)); } catch (e) { /* stockage plein : la conversation reste affichée */ }
  }

  // ── Affichage ──
  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    return n;
  }

  function markdown(node, text) {
    if (!window.marked || !window.DOMPurify) { node.textContent = text; return; }
    const html = window.marked.parse(text, { gfm: true, breaks: true });
    node.innerHTML = window.DOMPurify.sanitize(html, { FORBID_TAGS: ['img', 'style', 'form', 'input', 'button'], FORBID_ATTR: ['style'] });
    node.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    node.querySelectorAll('table').forEach((t) => {
      const wrap = el('div', 'coach-table');
      t.replaceWith(wrap);
      wrap.append(t);
    });
  }

  const nearBottom = () => window.innerHeight + window.scrollY > document.documentElement.scrollHeight - 160;
  const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);

  const frDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });

  function addQuestion(text) {
    log.append(el('div', 'coach-msg is-user', text));
  }

  /** Bloc de réponse : textes, étapes et propositions dans l'ordre où ils arrivent. */
  function addAnswer() {
    const box = el('div', 'coach-msg is-claude');
    log.append(box);
    let part = null;
    let raw = '';
    let frame = 0;
    const status = el('p', 'coach-status', 'Réflexion…');
    box.append(status);
    const draw = () => {
      frame = 0;
      const follow = nearBottom();
      if (part) markdown(part, raw);
      if (follow) toBottom();
    };
    return {
      box,
      text(t) {
        if (!part) { part = el('div', 'coach-text'); box.insertBefore(part, status); raw = ''; }
        raw += t;
        status.hidden = true;
        if (!frame) frame = requestAnimationFrame(draw);
      },
      endText() {
        if (frame) { cancelAnimationFrame(frame); draw(); }
        part = null;
      },
      dropText() {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (part) part.remove();
        part = null;
        status.hidden = false;
      },
      step(label) {
        this.endText();
        status.textContent = `${label}…`;
        status.hidden = false;
      },
      insert(node) {
        this.endText();
        const follow = nearBottom();
        box.insertBefore(node, status);
        if (follow) toBottom();
      },
      end() { this.endText(); status.remove(); },
    };
  }

  // ── Séances proposées ──
  function zoneBar(minutes) {
    const total = (minutes || []).reduce((t, v) => t + v, 0);
    if (!total) return null;
    const bar = el('div', 'coach-zones');
    bar.title = minutes.map((m, i) => (m ? `${ZONE_LABELS[i]} ${m} min` : '')).filter(Boolean).join(' · ');
    minutes.forEach((m, i) => {
      if (!m) return;
      const s = el('span');
      s.style.flexGrow = m;
      s.style.background = ZONE_COLORS[i];
      bar.append(s);
    });
    return bar;
  }

  function startTime(date) {
    // Même règle que le calendrier : une séance du jour est placée à l'heure qui vient.
    const now = new Date();
    if (date !== now.toLocaleDateString('sv-SE')) return `${date}T00:00:00`;
    now.setMinutes(now.getMinutes() + 1);
    return `${date}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:00`;
  }

  async function writeSession(key, s) {
    const event = {
      start_date_local: startTime(s.date),
      type: s.type,
      name: s.nom,
      description: s.description,
      moving_time: s.duree_min * 60,
      icu_rpe: s.rpe,
    };
    const url = s.remplace ? `/api/planning/event/${encodeURIComponent(s.remplace.event_id)}/update` : '/api/planning/send-bulk';
    const body = s.remplace
      ? { athleteId, confirmed: true, patch: event }
      : { athleteId, confirmed: true, events: [{ ...event, category: 'WORKOUT', external_id: `claude-${key.replace(':', '-')}` }] };
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  }

  function proposalCard(p) {
    const card = el('div', 'coach-plan');
    const rows = [];
    const error = el('p', 'coach-error');
    error.hidden = true;

    (p.seances || []).forEach((s, i) => {
      const key = `${p.id}:${i}`;
      const row = el('div', 'coach-session');
      const info = el('div', 'coach-session-info');
      info.append(el('strong', '', `${frDate(s.date)} · ${s.nom}`));
      info.append(el('span', 'coach-dim', `${window.Format.fmtMinutes(s.duree_min)} · RPE ${s.rpe} · charge ${s.charge}`));
      if (s.remplace) info.append(el('span', 'coach-dim', `Remplace « ${s.remplace.nom} » du ${frDate(s.remplace.date)}`));
      const bar = zoneBar(s.min_par_zone);
      if (bar) info.append(bar);
      if (s.description) {
        const more = el('details');
        more.append(el('summary', '', 'Détail'), el('pre', '', s.description.trim()));
        info.append(more);
      }
      const btn = el('button', 'btn-ghost btn-sm');
      btn.type = 'button';
      const past = s.date < new Date().toLocaleDateString('sv-SE');
      const refresh = () => {
        const done = Boolean(chat.added[key]);
        btn.disabled = done || past;
        btn.textContent = done ? (s.remplace ? 'Remplacée' : 'Ajoutée') : past ? 'Passée' : s.remplace ? 'Remplacer' : 'Ajouter';
      };
      const add = async () => {
        const target = chat; // conversation affichée au moment du clic
        btn.disabled = true;
        btn.textContent = 'Envoi…';
        error.hidden = true;
        try {
          await writeSession(key, s);
          target.added[key] = true;
          target.news.push(`L'utilisateur a ajouté au calendrier : ${s.date} ${s.nom}${s.remplace ? ` (à la place de ${s.remplace.nom} du ${s.remplace.date})` : ''}`);
          if (target === chat) save();
          refresh();
          return true;
        } catch (e) {
          error.textContent = `${s.nom} : ${e.message}`;
          error.hidden = false;
          refresh();
          return false;
        } finally { syncAll(); }
      };
      btn.addEventListener('click', add);
      refresh();
      rows.push({ add, pending: () => !chat.added[key] && !past });
      row.append(info, btn);
      card.append(row);
    });

    const foot = el('div', 'coach-plan-foot');
    foot.append(el('span', 'coach-dim', (p.bilan || []).map((b) => {
      const bits = [`charge ${b.charge}`];
      if (b.acwr != null) bits.push(`ACWR ${String(b.acwr).replace('.', ',')}`);
      if (b.qualite_pct != null) bits.push(`qualité ${b.qualite_pct} %`);
      return `Semaine du ${frDate(b.semaine)} : ${bits.join(', ')}`;
    }).join('\n')));
    const all = el('button', 'btn-sm', 'Tout ajouter au calendrier');
    all.type = 'button';
    all.addEventListener('click', async () => {
      all.disabled = true;
      // L'une après l'autre ; on s'arrête à la première erreur.
      for (const r of rows) if (r.pending() && !(await r.add())) break;
      all.disabled = false;
      syncAll();
    });
    function syncAll() { all.hidden = rows.filter((r) => r.pending()).length < 2; }
    syncAll();
    if (rows.length > 1) foot.append(all);
    card.append(foot, error);
    return card;
  }

  /** Reconstruit l'affichage à partir de l'historique enregistré. */
  function renderAll() {
    log.replaceChildren();
    let answer = null;
    chat.history.forEach((m, i) => {
      if (m.role === 'user') {
        addQuestion(m.content[m.content.length - 1].text);
        answer = addAnswer();
        return;
      }
      (chat.plans[i] || []).forEach((p) => answer.insert(proposalCard(p)));
      m.content.forEach((b) => answer.text(b.text));
      answer.end();
      if (chat.usages[i]) answer.box.append(usageNote(chat.usages[i]));
    });
    sync();
  }

  function usageNote({ input: read, output: written, cost }) {
    const tokens = `${(read + written).toLocaleString('fr-FR')} tokens`;
    if (cost == null) return el('p', 'coach-cost', tokens);
    const price = cost < 0.001 ? '< 0,001' : `≈ ${cost.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: cost < 0.01 ? 3 : 2 })}`;
    return el('p', 'coach-cost', `${price} $ · ${tokens}`);
  }

  /** Ce que Claude doit retenir d'une proposition : il ne la reverra pas autrement. */
  const planNews = (p) => p.seances.map((s) => `Tu as proposé : ${s.date} ${s.type} « ${s.nom} », ${s.duree_min} min, RPE ${s.rpe}${s.remplace ? `, remplace l'event_id ${s.remplace.event_id}` : ''}. ${s.description.trim().replace(/\s*\n/g, '⏎')}`);

  function sync() {
    const empty = !log.childElementCount;
    ideas.hidden = !empty;
    reset.hidden = empty;
    send.textContent = running ? 'Arrêter' : 'Envoyer';
    send.classList.toggle('secondary', Boolean(running));
    send.disabled = !running && !input.value.trim();
  }

  function fitInput() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
  }

  // ── Échange avec le serveur ──
  async function readEvents(res, onEvent) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();
      parts.filter((p) => p.startsWith('data: ')).forEach((p) => onEvent(JSON.parse(p.slice(6))));
    }
  }

  async function ask(question) {
    const target = chat;
    const controller = new AbortController();
    running = controller;
    input.value = '';
    fitInput();
    addQuestion(question);
    const answer = addAnswer();
    sync();
    toBottom();
    const news = target.news.slice();
    const plans = [];
    let finished = false;
    let failure = null;
    try {
      const res = await fetch('/api/claude/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ athleteId, history: target.history, question, news }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Erreur ${res.status}`);
      await readEvents(res, (e) => {
        if (e.type === 'text') answer.text(e.text);
        else if (e.type === 'reset') answer.dropText();
        else if (e.type === 'tool') answer.step(e.label);
        else if (e.type === 'proposal') { plans.push(e); answer.insert(proposalCard(e)); }
        else if (e.type === 'error') failure = e.error;
        else if (e.type === 'done') {
          finished = true;
          target.history.push(...e.messages);
          const rank = target.history.length - 1;
          target.news.splice(0, news.length, ...plans.flatMap(planNews));
          if (plans.length) target.plans[rank] = plans;
          target.usages[rank] = e.usage;
          answer.end();
          if (e.truncated) answer.box.append(el('p', 'coach-dim', 'Réponse coupée (trop longue). Demande la suite.'));
          answer.box.append(usageNote(e.usage));
        }
      });
      if (!finished && !failure) failure = 'La réponse a été interrompue. Réessaie.';
    } catch (e) {
      failure = controller.signal.aborted ? 'Réponse arrêtée.' : e.message || 'Connexion impossible.';
    }
    if (running === controller) running = null;
    if (target !== chat) return; // autre athlète ou nouvelle conversation entre-temps
    if (!finished) {
      // Échange non conservé : la question revient dans le champ pour être renvoyée.
      answer.end();
      answer.box.append(el('p', controller.signal.aborted ? 'coach-dim' : 'coach-error', failure));
      if (!input.value) { input.value = question; fitInput(); }
    }
    save();
    sync();
  }

  function switchTo(change) {
    if (running) running.abort();
    running = null;
    change();
    renderAll();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (running) { running.abort(); return; }
    const question = input.value.trim();
    if (question) ask(question);
  });
  input.addEventListener('keydown', (e) => {
    // Entrée envoie sur ordinateur ; sur téléphone, elle va à la ligne.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || window.matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault();
    if (!running) form.requestSubmit();
  });
  input.addEventListener('input', () => { fitInput(); sync(); });
  ideas.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && !running) ask(b.textContent.trim());
  });
  reset.addEventListener('click', () => {
    switchTo(() => { sessionStorage.removeItem(storeKey()); load(); });
    input.focus();
  });
  if (picker) picker.addEventListener('change', () => switchTo(() => { athleteId = picker.value; load(); }));

  load();
  renderAll();
  if (chat.history.length) toBottom();
})();
