'use strict';

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');

const dashboardRoutes = require('./routes/dashboard');
const planningRoutes = require('./routes/planning');
const athleteRoutes = require('./routes/athlete');
const competitionRoutes = require('./routes/competition');
const mapRoutes = require('./routes/map');
const coachApiRoutes = require('./routes/coachApi');
const accountRoutes = require('./routes/accounts');
const accountStore = require('./src/accountStore');
const activityLog = require('./src/activityLog');
const { accounts, sessionFor, accountOf, fromStore, login, athleteGuard } = require('./src/access');

const app = express();

// Nécessaire pour que `req.secure` reflète le HTTPS d'origine derrière le proxy Vercel.
app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Réponses compressées (gzip) : HTML, JSON, JS et CSS pèsent 3 à 5 fois moins sur le réseau mobile.
app.use(compression());

// Version des fichiers statiques (empreinte de leur contenu, calculée au démarrage) : les vues
// ajoutent ?v=<version> aux JS/CSS, que le navigateur garde alors en cache un an sans revalider.
// Une nouvelle version des fichiers change l'empreinte, donc l'URL : jamais de fichier périmé.
const PUBLIC_DIR = path.join(__dirname, 'public');
const VENDOR_DIR = path.join(__dirname, 'src');
const ASSET_VERSION = (() => {
  const hash = crypto.createHash('sha1');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|css|json)$/.test(entry.name)) hash.update(entry.name).update(fs.readFileSync(full));
    }
  };
  try {
    walk(PUBLIC_DIR);
    walk(VENDOR_DIR);
  } catch (e) {
    return String(Date.now());
  }
  return hash.digest('hex').slice(0, 10);
})();

const immutableStatic = { maxAge: '365d', immutable: true };
const versioned = (handler) => (req, res, next) => (req.query.v ? handler(req, res, next) : next());
app.use(versioned(express.static(PUBLIC_DIR, immutableStatic)));
app.use(express.static(PUBLIC_DIR));
// Expose les modules de calcul partagés (UMD) au navigateur (session builder, plan builder…)
app.use('/vendor', versioned(express.static(VENDOR_DIR, immutableStatic)));
app.use('/vendor', express.static(VENDOR_DIR));
app.use(express.urlencoded({ extended: false }));

const SESSION_COOKIE = 'dash_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const authConfigured = () => accounts().length > 0;

app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  res.locals.assetV = ASSET_VERSION;
  res.locals.dashboardAuthEnabled = authConfigured();
  next();
});

// Protège les pages HTML via une vraie page de login + cookie de session signé (HMAC).
// Pas de stockage serveur (adapté à Vercel, serverless/stateless). Si DASHBOARD_USER/
// DASHBOARD_PASS ne sont pas définis, aucun changement de comportement (pas d'auth, comme avant).
function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getSessionSecret() {
  return process.env.DASHBOARD_SESSION_SECRET || `${process.env.DASHBOARD_USER}:${process.env.DASHBOARD_PASS}`;
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  if (!sig || !timingSafeEqual(sig, expectedSig)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

// Compte connecté. Un compte athlète ne voit que ses données : l'athlète demandé est toujours le sien.
const PUBLIC_PATHS = /^\/(login|logout|invitation\/[^/]+)\/?$/; // lisibles même si la base des comptes est en panne
app.use(async (req, res, next) => {
  req.account = null;
  try {
    if (authConfigured()) req.account = await accountOf(verifySession(parseCookies(req)[SESSION_COOKIE]));
  } catch (e) {
    const message = 'Ton compte ne peut pas être vérifié pour le moment. Réessaie dans un instant.';
    if (req.path.startsWith('/api/')) return res.status(503).json({ error: message });
    if (!PUBLIC_PATHS.test(req.path)) return res.status(503).send(message);
  }
  res.locals.isCoach = Boolean(req.account && req.account.role === 'coach');
  res.locals.readOnly = Boolean(req.account && req.account.role === 'athlete');
  if (res.locals.readOnly) req.query.athleteId = req.account.athleteId;
  next();
});

async function requireDashboardAuth(req, res, next) {
  if (req.account) await activityLog.recordVisit(req.account); // ne lève jamais d'erreur
  if (!authConfigured() || req.account) return next();

  const nextUrl = encodeURIComponent(req.originalUrl || '/planning');
  return res.redirect(`/login?next=${nextUrl}`);
}

app.get('/login', (req, res) => {
  if (!authConfigured()) return res.redirect('/planning');
  const next = typeof req.query.next === 'string' && req.query.next.startsWith('/') ? req.query.next : '/planning';
  res.render('login', { error: null, next });
});

function openSession(req, res, account) {
  const token = signSession({ ...sessionFor(account), exp: Date.now() + SESSION_MAX_AGE_MS });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: SESSION_MAX_AGE_MS,
    path: '/',
  });
}

app.post('/login', async (req, res) => {
  if (!authConfigured()) return res.redirect('/planning');

  const { username, password, next: nextUrl } = req.body;
  const safeNext = typeof nextUrl === 'string' && nextUrl.startsWith('/') ? nextUrl : '/planning';

  try {
    const { account, error } = await login(username, password);
    if (!account) return res.status(401).render('login', { error, next: safeNext });
    openSession(req, res, account);
    await activityLog.recordLogin(account);
    return res.redirect(safeNext);
  } catch (e) {
    return res.status(503).render('login', { error: 'Connexion impossible pour le moment. Réessaie dans un instant.', next: safeNext });
  }
});

// Lien d'invitation d'un coaché : il choisit son mot de passe, puis il est connecté. L'ouvrir ne
// l'use pas (les messageries ouvrent les liens pour en afficher un aperçu).
async function renderInvitation(req, res, { status = 200, error = null } = {}) {
  let account = null;
  let unavailable = false;
  try {
    account = authConfigured() ? await accountStore.byInvite(req.params.token) : null;
  } catch (e) {
    unavailable = true;
  }
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.status(unavailable ? 503 : account ? status : 410)
    .render('invitation', { account, unavailable, error, coachHere: res.locals.isCoach, minPassword: accountStore.MIN_PASSWORD });
}

app.get('/invitation/:token', (req, res) => renderInvitation(req, res));

app.post('/invitation/:token', async (req, res) => {
  if (!authConfigured()) return renderInvitation(req, res);
  try {
    const accepted = await accountStore.acceptInvite(req.params.token, req.body.password);
    const account = fromStore(accepted);
    openSession(req, res, account);
    await activityLog.recordLogin(account, accepted.renewed ? 'password' : 'joined');
    return res.redirect('/planning');
  } catch (e) {
    return renderInvitation(req, res, { status: e.status || 500, error: e.status ? e.message : "Le mot de passe n'a pas pu être enregistré. Réessaie." });
  }
});

app.post('/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.redirect('/login');
});

app.get('/', requireDashboardAuth, (req, res) => res.redirect('/planning'));
app.get('/dashboard', requireDashboardAuth);
app.get('/planning', requireDashboardAuth);
app.get('/athlete', requireDashboardAuth);
app.get('/competition', requireDashboardAuth);
app.get('/map', requireDashboardAuth);
app.get('/comptes', requireDashboardAuth);

// API pour Claude : contrôlée par son propre jeton, jamais par la session.
app.use('/api/coach', coachApiRoutes);

// API : session obligatoire dès qu'un identifiant est configuré. Seules les données lues par le
// widget iOS acceptent aussi WIDGET_TOKEN (contrôlé dans routes/dashboard.js).
const TOKEN_PATHS = /^\/(dashboard-data|widget-data|dashboard\/compare|dashboard\/pace-zones)\/?$/;
app.use('/api', (req, res, next) => {
  if (!authConfigured() || req.account || TOKEN_PATHS.test(req.path)) return next();
  res.status(401).json({ error: 'Session expirée : recharge la page pour te reconnecter.' });
}, athleteGuard);

app.use(dashboardRoutes);
app.use(planningRoutes);
app.use(athleteRoutes);
app.use(competitionRoutes);
app.use(mapRoutes);
app.use(accountRoutes);

app.use((req, res) => {
  res.status(404).send('Page introuvable.');
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send(`Erreur serveur : ${err.message}`);
});

// Sur Vercel, le serveur est appelé comme handler serverless (api/index.js) :
// pas de app.listen() dans ce cas, il faut juste exporter `app`.
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`CAP — http://localhost:${PORT}`);
  });
}

module.exports = app;
