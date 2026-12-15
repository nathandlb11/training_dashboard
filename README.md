# Training Load Dashboard — Node.js

Portage Node.js (Express + EJS + Chart.js) du dashboard Streamlit
`training_load_dashboard_api.py`. Fonctionne en serveur "tout-en-un" :
un seul process Node sert les pages HTML et une petite API JSON interne
utilisée par le JavaScript côté navigateur pour les graphiques et les
filtres interactifs.

## Fonctionnalités

- **Dashboard** : ACWR journalier glissant (charge 7 jours / moyenne
  hebdo des 28 jours précédents) avec projection sur les séances planifiées
  et widget du jour / J+7 / pic et creux à 28 jours, TRIMP hebdomadaire (2e mesure de
  charge, réel + estimation planifiée à partir des zones de la séance ou,
  à défaut, du TRIMP moyen des séances similaires), volume CAP (km / D+ /
  heures), volume vélo (km / D+ / heures / kJ), temps hebdomadaire dans
  les zones FC et dans les zones de puissance (vélo mesuré, CAP estimée —
  filtrables par sport), ACWR (avec zone de référence 1,0–1,3,
  prévisionnel à partir des séances planifiées et marqueurs de courses),
  Efficiency Factor hebdomadaire (vélo : puissance/FC, CAP : GAP/FC), HRV
  et FC de repos quotidiennes (moyenne mobile 7 jours + analyse descriptive
  de tendance).
- **Planification & envoi** : bibliothèque de séances (Run/Ride,
  templates simples ou échauffement/répétitions/récup/retour au calme)
  avec génération automatique de la description au format Intervals.icu,
  mode personnalisé, envoi direct vers le calendrier Intervals.icu,
  consultation des séances déjà planifiées, planificateur de semaine
  (répartition CAP/Vélo/Muscu à partir de la charge chronique et d'un
  objectif d'ACWR) avec tableau éditable et graphique de répartition,
  proposition de semaine via IA (Claude) tenant compte de la charge
  chronique, du type de semaine et de contraintes en texte libre
  (note de cycle).

## Installation

```bash
npm install
cp .env.example .env
# éditer .env et renseigner INTERVALS_API_KEY (et éventuellement ANTHROPIC_API_KEY)
npm start
```

Le serveur écoute par défaut sur `http://localhost:3000`.

`INTERVALS_API_KEY` se trouve sur Intervals.icu dans
**Settings → Developer Settings → API Key**. La clé reste côté serveur
(fichier `.env`), elle n'est jamais envoyée au navigateur.

`ANTHROPIC_API_KEY` (optionnelle) active le bouton « ✨ IA » du
planificateur de semaine (aide planif) : sans cette clé, le bouton
reste disponible mais renvoie une erreur explicite, le reste de
l'application fonctionne normalement. `ANTHROPIC_MODEL` (optionnelle)
permet de surcharger le modèle utilisé (par défaut
`claude-3-5-sonnet-20241022`).

Le fournisseur du bouton « ✨ IA » est configurable via `AI_PROVIDER` :
- `anthropic` (défaut) : Claude, payant (nécessite des crédits sur le
  compte Anthropic) — `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL`.
- `groq` : gratuit, sans carte bancaire, clé sur
  https://console.groq.com/keys — `GROQ_API_KEY` / `GROQ_MODEL`
  (défaut `llama-3.3-70b-versatile` ; si ce modèle n'est plus disponible
  pour ta clé, le serveur retente automatiquement avec un modèle Llama
  disponible — la liste peut aussi être consultée avec
  `curl https://api.groq.com/openai/v1/models -H "Authorization: Bearer $GROQ_API_KEY"`).
- `ollama` : 100% local et gratuit, nécessite [Ollama](https://ollama.com)
  installé (`ollama serve` + `ollama pull llama3.1`) —
  `OLLAMA_BASE_URL` (défaut `http://localhost:11434`) / `OLLAMA_MODEL`
  (défaut `llama3.1`).

Exemple pour tester gratuitement avec Groq, dans `.env` :
```
AI_PROVIDER=groq
GROQ_API_KEY=gsk_...
```

## Sécuriser l'accès

Par défaut, les pages `/dashboard` et `/planning` sont accessibles à
quiconque connaît l'URL. Pour exiger une connexion (page `/login`),
renseigne dans `.env` :
```
DASHBOARD_USER=...
DASHBOARD_PASS=...
```
Une fois connecté, un cookie de session signé (HMAC, `DASHBOARD_SESSION_SECRET`
optionnel) garde l'accès pendant 30 jours ; un bouton « Déconnexion » apparaît
dans la barre de navigation. Si l'une des deux variables est absente, aucune
authentification n'est demandée (comportement inchangé). Les identifiants ne
sont jamais envoyés au navigateur ; en local, place-les dans `.env` (non
commité) ; sur Vercel, dans les variables d'environnement du projet.

## Cache partagé (quota de l'API Intervals.icu)

Sur Vercel, la mémoire et `/tmp` de chaque instance sont perdus à chaque démarrage
à froid. Sans cache partagé, chaque instance refait donc tous ses appels, dont 1 à 2
appels de flux par sortie CAP pour le graphique des zones d'allure, et le quota
journalier d'Intervals.icu est vite dépassé. Pour l'éviter, ajoute une base
**Upstash Redis** au projet (Vercel → Storage / Marketplace → Upstash → Redis,
offre gratuite). Les variables `UPSTASH_REDIS_REST_URL` /
`UPSTASH_REDIS_REST_TOKEN` (ou `KV_REST_API_URL` / `KV_REST_API_TOKEN`) sont
reconnues automatiquement. Sans elles, l'appli fonctionne comme avant avec son
seul cache local.

- Réponses de l'API : de 10 min (activités, calendrier) à 6 h (profil, courbes).
  Toute écriture faite depuis l'appli (séance envoyée / modifiée / supprimée,
  réglages) invalide immédiatement le cache du compte sur toutes les instances.
- Temps par zone calculés depuis les flux : conservés 90 jours. Une sortie n'est
  téléchargée qu'une seule fois.

## Onglet Carte (heatmap GPS)

`/map` superpose les traces des sorties extérieures à vélo, en course et en trail :
plus une route est fréquentée, plus sa couleur est intense. Filtres par sport et par
période ; un clic sur une trace liste les sorties qui y passent.

- Chaque trace coûte un appel Intervals.icu : le premier affichage est long, puis les
  traces simplifiées restent en cache (fichier temporaire 30 jours, Redis 90 jours,
  navigateur 7 jours). Sur Vercel, Redis est donc vivement conseillé.
- Les traces révèlent le domicile. Sur Vercel, la carte reste désactivée tant que
  `DASHBOARD_USER` et `DASHBOARD_PASS` ne sont pas définis. L'option « Masquer départs
  et arrivées » retire 300 m à chaque bout à l'affichage seulement (utile pour une
  capture d'écran) : le navigateur reçoit toujours la trace complète.
- Fond de carte au choix : plan (OpenStreetMap) ou satellite (Esri World Imagery). Les sorties virtuelles sont exclues.

### Générateur de parcours vélo

Sous la carte : choisis un départ, une durée ou une distance, et si besoin un D+, une
puissance moyenne, une direction. L'appli propose jusqu'à trois boucles, avec profil
d'altitude et export GPX. « Routes connues » favorise les routes déjà faites à vélo,
« Nouvelles routes » les évite.

- Itinéraires : service public gratuit [BRouter](https://brouter.de), appelé par le
  navigateur (12 à 21 appels par recherche). Il reçoit le départ et les points de passage.
- Durée estimée par un bilan d'énergie calé sur les sorties route des 12 derniers mois
  avec capteur de puissance (au moins 3, sinon modèle générique).
- Les cibles sont approchées, pas garanties : l'écart est affiché sur chaque parcours.

## Widget iPhone « Semaine »

[`ios-widget/Semaine-Widget.js`](ios-widget/Semaine-Widget.js) est un script pour
l'app [Scriptable](https://scriptable.app). Il affiche le planning de la semaine en
cours en trois tailles :

- **petite** : la séance du jour, ou la prochaine séance les jours de repos ;
- **moyenne** : une frise du lundi au dimanche ;
- **grande** : le détail par jour et la barre de charge.

Le mode clair / sombre suit celui de l'iPhone, et un appui ouvre la page
Planification. Le widget appelle `/api/widget-data`, qui ne lit que la semaine en
cours (calendrier et activités sur 7 jours). Pour voir le rendu sans iPhone, ouvre
[`ios-widget/preview-semaine-widget.html`](ios-widget/preview-semaine-widget.html)
dans un navigateur.

Les endpoints utilisés par le widget iOS (`/api/dashboard-data`, `/api/widget-data` via
`WIDGET_TOKEN`) ne sont pas concernés par cette protection : ils continuent de
fonctionner indépendamment via leur propre token en query string.

## Structure du projet

```
server.js                 point d'entrée Express
routes/
  dashboard.js             page /dashboard + API JSON /api/dashboard-data
  map.js                     page /map + API JSON (sorties GPS, traces)
  planning.js               page /planning + API JSON (calendrier, envoi, chronique)
src/
  intervalsApi.js           client HTTP Intervals.icu (+ cache mémoire 5 min)
  calculations.js           port des calculs pandas : charge Foster, ACWR, prévisionnel
  dashboardData.js          composition des données du dashboard pour l'API JSON
  routeCalc.js               générateur de parcours : modèle puissance / durée, boucles, GPX (UMD)
  heatmapData.js             traces GPS simplifiées et encodées pour la carte
  athletes.js                liste des athlètes (compte coach)
  planningData.js            charge chronique + calendrier planifié
  aiPlanner.js               proposition de semaine via IA (Claude, aide planif)
  format.js                  formatage des durées (UMD)
  dateUtils.js                utilitaires de dates (semaines lundi→dimanche)
views/                      templates EJS (dashboard, planning)
public/
  css/style.css
  js/dashboard.js            filtres + rendu des graphiques Chart.js
  js/planning.js              bibliothèque de séances + planificateur (côté client)
```

Le module UMD `format.js` est utilisé à la fois côté serveur (`require`) et
côté navigateur (servi tel quel sous `/vendor/format.js`), pour éviter toute
duplication de logique entre les deux.

## Notes de portage

- Les calculs pandas (`daily_load`, `calculate_load_metrics`,
  `calculate_forecast_acwr`, etc.) ont été réécrits en JavaScript pur
  (tableaux/objets), sans dépendance équivalente à pandas.
- Le filtrage "Période" et "Activités" du dashboard, ainsi que le
  planificateur de semaine, recalculent côté serveur / côté client à
  partir des données déjà chargées — pas de nouvel appel à l'API
  Intervals.icu tant que la plage d'historique ou l'athlète ne change
  pas (cache mémoire de 5 minutes, comme `@st.cache_data(ttl=300)` dans
  la version Streamlit).
- Le tableau `zone_totals` (répartition par zones FC/puissance) présent
  dans le script Python n'était relié à aucun graphique affiché dans le
  dashboard d'origine ; il n'a pas été porté.
