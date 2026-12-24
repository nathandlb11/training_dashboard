# CAP — Training Load Dashboard (Node.js)

Portage Node.js (Express + EJS + Chart.js) du dashboard Streamlit
`training_load_dashboard_api.py`. Fonctionne en serveur "tout-en-un" :
un seul process Node sert les pages HTML et une petite API JSON interne
utilisée par le JavaScript côté navigateur pour les graphiques et les
filtres interactifs.

## Fonctionnalités

- **Compétition** : course visée (chrono prédit et détail du calcul, ACWR prévu le jour J avec le plan actuel), courses à
  venir (ajout ou modification d'une course, passée ou à venir, dans le calendrier Intervals.icu ;
  API coach : `GET /api/coach/courses`, `POST /api/coach/course` et `/course/:id`), une page par trail : prédiction à partir du GPX, calée sur les trails passés.
- **Dashboard** : KPI du jour (ACWR du jour, VFC et FC de repos situées dans la norme 60 jours, heures
  d'entraînement et km / D+ à pied sur 7 jours, comparés aux 7 jours d'avant), ACWR hebdomadaire, TRIMP hebdomadaire (2e mesure de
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
  objectif d'ACWR) avec tableau éditable et graphique de répartition.
  Chaque changement du calendrier (ajout, modification, déplacement, suppression) part aussitôt vers
  Intervals.icu, sans confirmation : un message propose « Annuler », et un bandeau « Réessayer » n'apparaît
  qu'en cas d'échec. Les courses y sont affichées (sans durée prévue, elles comptent 0 de charge).
- **ACWR** : une seule définition partout, charge des 7 derniers jours ÷ moyenne hebdomadaire des 28 jours
  d'avant. « Aujourd'hui » = réalisé seulement ; « dimanche » = réalisé + séances et courses qui restent.
- **Séances non liées par Intervals.icu** : `src/sessionLink.js` les rapproche de l'activité du même jour et
  du même sport (au moins un tiers de la durée prévue). Rien n'est écrit sur Intervals.icu.

## Installation

```bash
npm install
cp .env.example .env
# éditer .env et renseigner INTERVALS_API_KEY
npm start
```

Le serveur écoute par défaut sur `http://localhost:3000`.

`INTERVALS_API_KEY` se trouve sur Intervals.icu dans
**Settings → Developer Settings → API Key**. La clé reste côté serveur
(fichier `.env`), elle n'est jamais envoyée au navigateur.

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

### Comptes des coachés

Connecté avec le compte principal, ouvre la page « Comptes » (icône en haut à droite) :

1. « Créer » à côté d'un athlète Intervals.icu, puis choisis son identifiant.
2. Envoie-lui le lien d'invitation affiché. Il est valable 7 jours et sert une seule fois.
3. Le coaché choisit son mot de passe et arrive sur son calendrier.

« Gérer » permet d'envoyer un nouveau lien (mot de passe oublié), de suspendre ou de supprimer le compte.
Une suspension ou un nouveau mot de passe ferme les sessions ouvertes en 15 secondes au plus.

Un coaché ne voit que ses propres données. Son dashboard est le même que celui du compte principal ; il n'a pas
les graphiques du calendrier ni les tests de l'onglet Athlète. Il peut déplacer ses séances
(glisser-déposer, ou date dans la fiche de la séance) et gérer sa bibliothèque de parcours. Il ne peut
ni ajouter, modifier ou supprimer une séance, ni changer ses réglages. Ces droits sont contrôlés par
le serveur (`src/access.js`) : toute action non prévue est refusée.

**Activité** (`src/activityLog.js`) : la page « Comptes » liste, pour le compte principal seulement, les connexions des
coachés, leur première ouverture de CAP de la journée (une session dure 30 jours) et les séances qu'ils déplacent.
Les 500 dernières lignes sont gardées. Un changement fait directement sur Intervals.icu n'y figure pas.

**Stockage** (`src/accountStore.js`) : sur Vercel, une base **Upstash** est nécessaire. La base « Redis »
gratuite (`REDIS_URL`) n'écrit rien sur disque : elle est refusée pour les comptes. Si le projet a déjà
`REDIS_URL`, relie Upstash avec le préfixe `UPSTASH`. En local, les comptes sont dans `data/accounts.json`
(non versionné), séparés de ceux en ligne. Mots de passe et liens ne sont gardés que sous forme d'empreinte.

L'ancien compte unique `ATHLETE_USER` / `ATHLETE_PASS` / `ATHLETE_ID` marche encore, avec les mêmes droits :
supprime ces variables quand le nouveau compte fonctionne. Changer `ATHLETE_PASS` ferme ses sessions.

Dès que des identifiants sont configurés, toute l'API exige une session. Seules les données du
widget iOS acceptent aussi `WIDGET_TOKEN` ; sans ce token, `/api/widget-data` reste lisible par tous :
définis-le.

## Utiliser l'appli dans Claude

La skill `skills/training-coach` permet à Claude de lire tes données dans l'appli, d'analyser et de préparer
des séances. Elle marche dans claude.ai (compte gratuit compris) et dans Claude Code, sans clé API Claude.

1. **Jeton** : crée-le avec `openssl rand -hex 32`, mets-le dans `COACH_API_TOKEN` (`.env` et Vercel), puis
   redémarre ou redéploie. Sans lui, l'API est désactivée.
2. **Configuration** : copie `skills/training-coach/config.example.json` en `config.json` et renseigne
   l'adresse de l'appli (`url`), le jeton (`token`) et tes athlètes (`athletes` : nom, identifiant
   Intervals.icu et notes libres ; `athlete` : celui par défaut). Ce fichier n'est pas versionné.
3. **Installation** :
   - claude.ai : `npm run skill` crée `training-coach.zip`, à importer dans les skills (« Upload a skill » ou
     « Upload plugin » selon la version). Active l'exécution de code et « Allow network egress » dans
     Settings → Capabilities.
   - Claude Code : `cp -R skills/training-coach ~/.claude/skills/`

Demande ensuite par exemple : « Comment s'est passée ma semaine ? ».

- **La méthode** est dans `SKILL.md` (section 1 à modifier librement). Réinstalle la skill après un changement.
- **Le jeton** donne accès en lecture aux données de tous les athlètes du compte, et permet d'ajouter, de
  remplacer ou de supprimer des séances à venir (pas les séances réalisées, ni les courses). Le ZIP le contient : ne le partage pas. Pour le
  révoquer, change `COACH_API_TOKEN`.
- **Le calendrier** : Claude a pour consigne de n'ajouter ou de ne supprimer des séances qu'après ton accord.

| Méthode | Adresse (`/api/coach/…`) | Contenu |
|---|---|---|
| GET | `etat` | date, réglages, courses, cycles, semaines récentes et planifiées |
| GET | `periode?debut=&fin=` | bilan par semaine |
| GET | `seances?debut=&fin=`, `seances/:id` | séances prévues et réalisées avec la note de l'athlète, intervalles d'une séance |
| GET | `bien-etre?debut=&fin=` | HRV, FC de repos, sommeil, ressentis |
| GET | `records?sport=&periode=`, `bibliotheque` | records et seuils, séances types |
| POST | `proposition` | contrôle et bilan de séances, sans écriture |
| POST | `calendrier` | ajout de séances (`confirme: true`) |
| POST | `suppression` | suppression de séances à venir (`confirme: true`, sinon aperçu) |

En-tête `Authorization: Bearer <jeton>` ; `athlete=i123456` pour un autre athlète ; réponses en texte.

## Onglet Compétition : objectif, forme et chronos prédits

Code : `src/racePrediction.js`. Détail lisible par Claude : `GET /api/coach/prediction` (skill : `coach.py prediction`).

- **Forme** = (fitness − fatigue) / fitness, moyennes exponentielles 42 j et 7 j de la charge
  quotidienne, réalisée puis planifiée. Deux mesures de la charge, d'où une fourchette : RPE × minutes
  (Foster) et charge Intervals.icu (« allures » : calculée par Intervals.icu depuis l'allure, la FC
  ou la puissance). Donnée par l'API coach ; l'appli affiche l'ACWR à la place (du jour dans le
  Dashboard, prévu le jour J dans Compétition), l'onglet Compétition ne gardant que l'évolution de la fitness. Couleurs selon les zones d'Intervals.icu : > +20 % trop frais,
  +5 à +20 % frais, −10 à +5 % zone grise, −30 à −10 % optimal, < −30 % surcharge.
- **VFC et FC de repos du jour** : comparées à la norme personnelle des 60 jours précédents. VFC en
  écarts-types (< −1,5 très basse, −1,5 à −0,5 basse, normale jusqu'à +1,5, au-delà haute) ; FC de
  repos en bpm (normale jusqu'à +2,5, élevée jusqu'à +5, au-delà très élevée). Zones aussi dans l'API coach (`etat`). Zone visée un jour de course : +5 à +25 %.
- **Chrono prédit** (course sur route de distance connue), en fourchette avec un indice de confiance :
  1. base : allure seuil réglée dans Intervals.icu (profil, course à pied) ; à défaut, et avec un capteur
     cardio seulement, estimation par la FC ;
  2. seulement si **« J'ai un capteur cardio »** est coché dans Athlète → Paramètres → Course (décoché par
     défaut, gardé par CAP dans Upstash ou `data/athlete-prefs.json` en local, `src/athletePrefs.js`), léger
     ajustement par les séances récentes : blocs proches du seuil (sur route, 5 min et plus, FC de 88
     à 102 % de la FC seuil, allure de 85 à 110 % de l'allure seuil ; un bloc pèse 10 min au plus) des
     8 dernières semaines, ramenés au seuil par la réserve de FC
     (allure × (FC seuil − FC repos) / (FC bloc − FC repos)) ; un quart de l'écart avec le seuil
     d'Intervals, ±2 % au plus, appliqué s'il y a au moins 3 blocs sur 2 séances. Sinon, le seuil
     d'Intervals est gardé tel quel. Trails, footings et répétitions courtes sont écartés (fatigue et
     terrain d'un côté, retard de la FC de l'autre) ;
  3. allure seuil → VDOT de Daniels → temps sur la distance ;
  4. endurance (semi, marathon) : sortie longue et volume hebdo réalisés et planifiés ;
  5. fourchette ±1,5 % (élargie de la moitié de l'ajustement) ;
  6. séances tests nommées **AS5, AS10, AS21, AS42** : allure tenue (sans l'échauffement ni le retour au calme) et, avec un capteur cardio, dérive
     cardiaque (au-delà de 5 %, ralentissement proportionnel, sauf si la distance du test est courue
     d'une traite, à 5 % près : l'allure compte alors telle quelle) ; 40 % du résultat, 70 % sur les 6 dernières semaines.
  Le détail du calcul (« Calcul », dans Compétition) est réservé au compte principal, pour la route comme pour le trail.
- **Prédiction trail** (GPX lu dans le navigateur : distance, D+, profil) : distance-effort = distance
  + coût × D+ (4,5 m de plat par m de D+, jusqu'à 10 en montagne), puis loi de Riegel sur la
  distance-effort à partir de chaque trail passé retenu : par défaut les courses du calendrier
  Intervals.icu (RACE A/B/C, sur 3 ans, appariées à l'activité du jour) ; l'athlète coche ou décoche
  aussi ses activités trail les plus intenses des 24 derniers mois (charge par heure), choix gardé dans
  le navigateur. Exposant calé sur l'athlète si ses trails ont des distances assez différentes
  (1,05 à 1,25), sinon 1,15. Pondération :
  ancienneté (demi-vie 12 mois) × proximité de distance. Médiane pondérée, quartiles = fourchette
  (±4 % au moins). API coach : `GET /api/coach/prediction-trail?distance_km=&dplus=`.
- **Athlète → Tests** : chronos sur 5 km, 10 km, semi et marathon avec le même calcul (allure seuil réglée).
  Un record plus lent que l'allure seuil réglée n'est pas proposé comme réglage.

## Vitesse de chargement

- **Région** : `vercel.json` place les fonctions à Francfort (`fra1`), près de l'utilisateur et
  d'Intervals.icu. La base Upstash Redis doit être dans une région européenne elle aussi (par
  exemple `eu-central-1`) : sinon chaque lecture du cache retraverse l'Atlantique.
- **Fichiers statiques** : `public/` est servi directement par le CDN de Vercel, sans passer par
  le serveur Node. Les fichiers appelés avec `?v=<empreinte>` y sont gardés un an.
- **Dernières données connues** (`public/js/data-cache.js`) : chaque page garde ses dernières
  réponses dans le navigateur (IndexedDB), les affiche tout de suite à l'ouverture puis les
  remplace par les données fraîches si elles ont changé (badge « Mise à jour… » en bas à droite).
  Tout est vidé à la déconnexion.

## Cache partagé (quota de l'API Intervals.icu)

Sur Vercel, la mémoire et `/tmp` de chaque instance sont perdus à chaque démarrage
à froid. Sans cache partagé, chaque instance refait donc tous ses appels, dont 1 à 2
appels (flux et intervalles) par sortie CAP pour le graphique des zones d'allure, et le quota
journalier d'Intervals.icu est vite dépassé. Pour l'éviter, relie une base Redis au
projet (Vercel → Storage, offre gratuite). Ses variables sont reconnues automatiquement :
`REDIS_URL` (base « Redis ») ou `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
(base « Upstash », aussi `KV_REST_API_URL` / `KV_REST_API_TOKEN`, avec ou sans le préfixe `UPSTASH_`). Sans elles, l'appli
fonctionne avec son seul cache local. Une base injoignable ne bloque rien : l'appli s'en passe.

- Réponses de l'API : de 10 min (activités, calendrier) à 6 h (profil, courbes).
  Toute écriture faite depuis l'appli (séance envoyée / modifiée / supprimée,
  réglages) invalide immédiatement le cache du compte sur toutes les instances.
- Temps par zone calculés depuis les flux : conservés 90 jours. Une sortie n'est
  téléchargée qu'une seule fois. Une page en lit 40 au plus par ouverture, les plus récentes
  d'abord ; les autres restent estimées et sont calculées aux ouvertures suivantes.
- Quota épuisé (2500 requêtes par 15 min, 8000 par jour, remis à zéro à minuit UTC) : les pages
  gardent les dernières données connues et affichent l'heure de retour, sans réessayer en boucle.
- Zones d'allure CAP (Dashboard et calendrier) : calcul **par tour**. Chaque tour compte
  en entier dans la zone de son allure moyenne (VAP ou puissance s'il est vallonné) ;
  les pics d'allure ne sont plus comptés dans d'autres zones. Tour = intervalle
  Intervals.icu pour une séance d'intervalles (au moins 2 intervalles WORK), sinon
  chaque kilomètre.
- Allures des répétitions d'une séance prévue : durée et distance de chaque tour lues dans le fichier FIT
  d'origine de la montre (`src/fitLaps.js`, une requête de plus par séance, gardée en cache), comme Coros.
  Strava reprend les mêmes distances mais arrondit la durée à la seconde : 1 à 2 s/km d'écart possibles sur
  une répétition de 45 s. Sans fichier FIT, ou si les tours de la montre ne suivent pas la séance prévue,
  les tours restent calculés depuis les données d'Intervals.icu.
- « Temps par zone » d'une séance prévue : la colonne « Bornes » montre ce que la séance demande (allure
  en course, watts à vélo ; l'étendue s'il y a plusieurs paliers dans une zone), et les bornes générales
  de la zone au survol. Sans cible précise, les bornes générales restent affichées.
- Séances au RPE (`src/stepRpe.js`) : une étape sans cible d'allure, de FC ni de puissance, mais avec
  un RPE dans son texte (« Course RPE 2-3 25m »), prend la couleur de son RPE : 1 vert (« Très
  facile »), 2-3 EF, 4-5 zone grise, 6-7 sub-seuil, 8-10 VO2. Une plage à cheval sur deux couleurs
  (1-2, 3-4…) prend la plus facile. Le vert compte dans l'EF partout où il n'est pas affiché. Une
  séance au RPE réalisée reste classée à l'allure, sans jugement « trop rapide / trop lent ».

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
  coachApi.js               API /api/coach pour Claude (jeton COACH_API_TOKEN)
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
  sessionLink.js             lien séance prévue ↔ activité du même jour
  coachData.js               données et ajout de séances pour l'API de Claude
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
