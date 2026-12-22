/**
 * Dernières données connues, gardées dans le navigateur (IndexedDB) : chaque page les affiche tout de
 * suite, puis les remplace par les données fraîches dès qu'elles arrivent (et seulement si elles ont
 * changé). Tout est « au mieux » : sans IndexedDB (navigation privée…), les pages marchent comme avant.
 *
 *   CapCache.swr(clé, () => fetch…→ objet, (données, depuisLeCache) => afficher)
 *     → promesse des données fraîches ; en cas d'échec réseau, l'erreur porte `shownFromCache`.
 */
(function () {
  'use strict';

  const DB_NAME = 'cap-cache';
  const STORE = 'entries';
  const VERSION = 1; // à incrémenter si le format des réponses de l'API change
  const MAX_ENTRIES = 40;
  const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) return reject(new Error('IndexedDB indisponible'));
        const req = indexedDB.open(DB_NAME, VERSION);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (d.objectStoreNames.contains(STORE)) d.deleteObjectStore(STORE);
          d.createObjectStore(STORE, { keyPath: 'key' }).createIndex('at', 'at');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).catch((e) => {
        dbPromise = Promise.reject(e);
        dbPromise.catch(() => {});
        throw e;
      });
    }
    return dbPromise;
  }

  function tx(mode, fn) {
    return db().then((d) => new Promise((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const out = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    }));
  }

  /** Texte JSON gardé pour `key`, ou undefined. */
  function get(key) {
    return tx('readonly', (s) => s.get(key))
      .then((e) => (e && Date.now() - e.at < MAX_AGE_MS ? e.text : undefined))
      .catch(() => undefined);
  }

  function set(key, text) {
    return tx('readwrite', (s) => s.put({ key, text, at: Date.now() }))
      .then(prune)
      .catch(() => {});
  }

  function remove(prefix) {
    return tx('readwrite', (s) => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        if (String(c.key).startsWith(prefix)) c.delete();
        c.continue();
      };
    }).catch(() => {});
  }

  function clear() {
    return tx('readwrite', (s) => s.clear()).catch(() => {});
  }

  /** Ne garde que les MAX_ENTRIES entrées les plus récentes. */
  function prune() {
    return tx('readwrite', (s) => {
      const countReq = s.count();
      countReq.onsuccess = () => {
        let extra = countReq.result - MAX_ENTRIES;
        if (extra <= 0) return;
        const req = s.index('at').openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (!c || extra-- <= 0) return;
          c.delete();
          c.continue();
        };
      };
    });
  }

  // Petit badge « Mise à jour… » pendant que les données affichées viennent du cache.
  let refreshing = 0;
  let badge = null;
  function setRefreshing(on) {
    refreshing = Math.max(0, refreshing + (on ? 1 : -1));
    if (!badge && refreshing) {
      badge = document.createElement('div');
      badge.className = 'cache-refresh-badge';
      badge.setAttribute('role', 'status');
      badge.innerHTML = '<span class="load-spinner"></span><span>Mise à jour…</span>';
      document.body.appendChild(badge);
    }
    if (badge) badge.classList.toggle('visible', refreshing > 0);
  }

  // Quota Intervals.icu épuisé : dit une fois pour toute la page, jusqu'à la prochaine lecture réussie.
  let quota = null;
  let quotaStale = false;
  function showQuota(message, stale) {
    if (!quota) {
      quota = document.createElement('div');
      quota.className = 'quota-banner';
      quota.setAttribute('role', 'status');
      const main = document.querySelector('main') || document.body;
      main.insertBefore(quota, main.firstChild);
    }
    quotaStale = quotaStale || stale;
    quota.textContent = quotaStale ? `${message} En attendant, voici les dernières connues.` : message;
  }
  /** Signale un quota épuisé ; les autres erreurs restent à la page. `stale` : d'anciennes données sont affichées. */
  function reportError(err, stale) {
    if (err && /^Quota Intervals/.test(err.message)) showQuota(err.message, stale);
  }
  function hideQuota() {
    if (quota) quota.remove();
    quota = null;
    quotaStale = false;
  }

  /**
   * Affiche la donnée gardée (si elle existe et arrive avant la fraîche), puis la fraîche si elle diffère.
   * `apply(data, fromCache)` peut être appelé deux fois ; il doit ignorer lui-même une réponse périmée.
   */
  function swr(key, load, apply, { useCache = true } = {}) {
    let freshDone = false;
    let shown = null;
    const cached = useCache
      ? get(key).then((text) => {
        if (text === undefined || freshDone) return;
        let data;
        try { data = JSON.parse(text); } catch (e) { return; }
        shown = text;
        setRefreshing(true);
        try { apply(data, true); } catch (e) { console.error(e); }
      })
      : Promise.resolve();

    const fresh = Promise.resolve().then(load);
    return fresh.then(
      (data) => {
        freshDone = true;
        hideQuota();
        const text = JSON.stringify(data);
        if (shown !== null) setRefreshing(false);
        if (text !== shown) apply(data, false);
        set(key, text);
        return data;
      },
      // Un refus peut arriver avant la lecture du cache : on l'attend, pour afficher quand même ce qu'on a.
      (err) => cached.then(() => {
        freshDone = true;
        if (shown !== null) setRefreshing(false);
        if (err && typeof err === 'object') err.shownFromCache = shown !== null;
        reportError(err, shown !== null);
        throw err;
      })
    ).finally(() => cached);
  }

  // Déconnexion : rien ne doit rester dans le navigateur.
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (form && /\/logout$/.test(form.getAttribute('action') || '')) clear();
  }, true);
  if (/^\/(login$|invitation\/)/.test(location.pathname)) clear(); // au cas où la déconnexion n'a pas eu le temps de vider

  window.CapCache = { get, set, remove, clear, swr, setRefreshing, reportError };
})();
