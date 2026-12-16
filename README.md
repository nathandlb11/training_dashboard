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
  de tendance). Option « Date de fin » (désactivée par défaut) : arrête l'analyse et
  l'export CSV à une date passée, sans projection.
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

`ANTHROPIC_API_KEY` (optionnelle) active l'onglet Claude et le bouton
« ✨ IA » du planificateur de semaine (aide planif) : sans clé, le
bouton renvoie une erreur explicite et le reste de l'application
fonctionne normalement. `ANTHROPIC_MODEL` (optionnelle) change le
modèle (par défaut `claude-haiku-5-5`, le moins cher).

Le fournisseur du bouton « ✨ IA » est configurable via `AI_PROVIDER` :
- `anthropic` (défaut) : Claude, payant (nécessite des crédits sur le
  compte API Anthropic) — `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL`.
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

### Compte athlète

Un second compte peut être ouvert à un athlète suivi (en plus des deux variables ci-dessus) :
```
ATHLETE_USER=...
ATHLETE_PASS=...
ATHLETE_ID=i123456   # son identifiant Intervals.icu
```
Il ne voit que ses propres données, dans une vue allégée : pas de graphiques dans le calendrier, pas de
KPI, d'ACWR, de TRIMP ni d'Efficiency Factor dans le dashboard, pas de tests dans l'onglet Athlète. Il peut déplacer ses séances
(glisser-déposer, ou date dans la fiche de la séance) et gérer sa bibliothèque de parcours. Il ne peut
ni ajouter, modifier ou supprimer une séance, ni changer ses réglages. Ces droits sont contrôlés par
le serveur (`src/access.js`) : toute action non prévue est refusée. Changer `ATHLETE_PASS` ferme ses sessions.

Dès que des identifiants sont configurés, toute l'API exige une session. Seules les données du
widget iOS acceptent aussi `WIDGET_TOKEN` ; sans ce token, `/api/widget-data` reste lisible par tous :
définis-le.

## Onglet Claude

Masqué pour l'instant : `CLAUDE_TAB=1` l'affiche dans le menu (la page `/claude` reste accessible par son
adresse).

`/claude` répond aux questions sur l'entraînement, analyse le réalisé et prépare des séances avec l'API
Claude (modèle `claude-haiku-5-5`, ou celui de `ANTHROPIC_MODEL`). Réservé au compte principal. Il lui faut une clé :
```
ANTHROPIC_API_KEY=...   # https://platform.claude.com/settings/keys
```
L'API se paie à part : un compte claude.ai, gratuit ou payant, ne la couvre pas.

- **La méthode** est dans `skills/training-coach/SKILL.md` : philosophie d'entraînement (section 1, à
  modifier librement), repères scientifiques, démarche d'analyse et de planification. Ce fichier est
  envoyé comme consigne à chaque question ; redémarre le serveur après l'avoir modifié.
- **Les données** : l'état actuel (réglages, courses, cycles, 5 dernières semaines et semaines planifiées)
  part avec la première question ; Claude demande le reste au besoin (`src/coachTools.js`). Elles sont
  envoyées à Anthropic, sans le nom de l'athlète.
- **Le calendrier** n'est jamais modifié par Claude : il propose des séances, chacune a son bouton.
- **Les tokens** sont limités : modèle le moins cher, effort bas, données en tableaux compacts, et seules
  les questions et réponses sont renvoyées ensuite, pas les données lues. La consommation et le coût
  estimé s'affichent sous chaque réponse. Une nouvelle conversation par sujet coûte moins cher.
- La conversation reste dans l'onglet du navigateur et disparaît à sa fermeture ; le serveur ne garde rien.
- En ligne sans `DASHBOARD_USER` / `DASHBOARD_PASS`, l'onglet est désactivé.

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

### Générateur de parcours (vélo, course, trail)

Sous la carte : choisis un sport, un départ, une durée ou une distance, et si besoin un
D+, une intensité (puissance à vélo, zone à pied), une direction et des points de passage.
L'appli propose jusqu'à trois boucles, avec profil d'altitude et export GPX. « Routes
connues » favorise les routes déjà parcourues dans le sport, « Nouvelles routes » les évite.

- **Parcours connu** : au lieu de créer une boucle, cherche dans la bibliothèque et les sorties passées
  les trois parcours les plus proches des critères. Une boucle est reprise au point le plus proche du
  départ choisi ; s'il est à plus de 150 m, le trajet aller et retour est ajouté et compté.
- **Vélo, type « Route » : jamais de non revêtu.** Le critère prime sur tous les autres. BRouter reçoit un
  profil qui interdit ces voies (`public/brouter/road-paved.brf`), et tout résultat qui en contient est
  rejeté. Un parcours connu est recalculé de la même façon, donc parfois légèrement dévié. Limite : une
  route ordinaire sans revêtement renseigné dans OpenStreetMap est considérée comme revêtue ; un chemin, non.
- **À partir d'une séance planifiée** : elle fixe la durée et l'intensité. Les intervalles
  sont numérotés et colorés par zone sur la carte, le profil et dans le GPX (repères).
- **Placement des intervalles** (montée ; à pied aussi plat, vallonné, descente) : seuls
  l'échauffement, les récupérations et le retour au calme changent de durée. La séance
  ajustée peut être enregistrée sur Intervals.icu, après confirmation.
- **Estimations** : formules générales, sans calage sur les sorties passées. Vélo : bilan
  d'énergie (poids, puissance, roulement, pente, air). À pied : vitesse de la zone en % de
  l'allure seuil, et distance-effort (1 m de D+ = 4,5 m de plat jusqu'à 30 m/km de D+,
  puis progressif jusqu'à 10 m à partir de 85 m/km).
- **Itinéraires** : service public gratuit [BRouter](https://brouter.de), appelé par le
  navigateur (12 à 20 appels espacés par recherche). Il reçoit le départ et les points de passage.
- **Import GPX** : le fichier (trace ou itinéraire) est lu dans le navigateur. Il s'affiche à côté des
  parcours générés ; durée, pentes et séance planifiée s'y appliquent de la même façon.
- **Analyse du relief** : carte et profil colorés selon la pente, répartition par classe, et tableau
  des montées et descentes (longueur, pente, temps estimé, VAM, catégorie à vélo). Une montée
  compte à partir de 20 m de dénivelé, 300 m de long et 3 % (15 m et 150 m à pied).
- **Bibliothèque** : 200 parcours au maximum par athlète, rangés sous son identifiant Intervals.icu.
  Stockage sans expiration dans Redis s'il est configuré, sinon dans `data/routes/` (hors git).
  Sur Vercel, Redis est indispensable. Les tracés enregistrés contiennent le point de départ,
  donc souvent le domicile. Les bibliothèques locale et en ligne sont distinctes.
- Les cibles sont approchées, pas garanties : l'écart est affiché sur chaque parcours.

## Onglet Athlète : tests

Le sport choisi en haut de la page s'applique aux paramètres et aux tests. Course à pied : test de
performance (VDOT). Vélo : test 20 min, test rampe et puissance critique.

**Puissance critique** : deux efforts maximaux (3 et 12 min par défaut, durées modifiables) donnent
CP = (P2 × t2 − P1 × t1) / (t2 − t1) et W' = (P1 − CP) × t1. Le prédicteur en déduit la puissance
tenable sur une durée (CP + W' / t) ou la durée tenable à une puissance (W' / (P − CP)). Le modèle
est fiable entre 2 et 30 min environ.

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
  map.js                     page /map + API JSON (sorties GPS, traces, bibliothèque de parcours)
  planning.js               page /planning + API JSON (calendrier, envoi, chronique)
src/
  access.js                 comptes (principal, athlète) et droits sur l'API
  intervalsApi.js           client HTTP Intervals.icu (+ cache mémoire 5 min)
  calculations.js           port des calculs pandas : charge Foster, ACWR, prévisionnel
  dashboardData.js          composition des données du dashboard pour l'API JSON
  routeCalc.js               générateur de parcours : modèles d'effort, boucles, GPX (UMD)
  workoutRoute.js            séance posée sur un parcours, placement des intervalles (UMD)
  knownRoutes.js             recherche de parcours existants et raccord au départ (UMD)
  routeClimbs.js             montées, descentes et classes de pente d'un parcours (UMD)
  routeLibrary.js            bibliothèque de parcours par athlète (Redis ou fichier local)
  routeProfile.js            intensités de l'athlète et séances à venir pour le générateur
  heatmapData.js             traces GPS simplifiées et encodées pour la carte
  athletes.js                liste des athlètes (compte coach)
  planningData.js            charge chronique + calendrier planifié
  coach.js, coachTools.js    onglet Claude : conversation et données mises à disposition
  claude.js                  connexion à l'API Claude (onglet et planificateur)
  aiPlanner.js               proposition de semaine via IA (Claude ou autre, aide planif)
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
