'use strict';

const express = require('express');
const { getAthleteOptions } = require('../src/athletes');
const { resolveAthleteId } = require('../src/athleteSelection');
const { configured, answer, errorMessage } = require('../src/coach');

const router = express.Router();
const getApiKey = () => process.env.INTERVALS_API_KEY || '';

const MAX_QUESTION_CHARS = 6000;
const MAX_HISTORY_MESSAGES = 40; // 20 questions : au-delà, chacune deviendrait coûteuse

// En ligne sans connexion, n'importe qui pourrait lire les données et consommer la clé Claude.
const isLocked = (res) => Boolean(process.env.VERCEL) && !res.locals.dashboardAuthEnabled;

// Onglet réservé au compte principal : chaque question est facturée sur sa clé.
router.get('/claude', async (req, res) => {
  if (res.locals.readOnly) return res.redirect('/dashboard');
  const apiKey = getApiKey();
  const view = { apiKeyMissing: !apiKey, claudeMissing: !configured(), locked: isLocked(res), athletes: [], athleteId: '0', error: null };
  if (apiKey) {
    try {
      view.athletes = await getAthleteOptions(apiKey, req.account);
      view.athleteId = resolveAthleteId(req, view.athletes);
    } catch (e) {
      view.error = e.message;
    }
  }
  res.render('claude', view);
});

const validHistory = (h) => Array.isArray(h) && h.length <= MAX_HISTORY_MESSAGES
  && h.length % 2 === 0
  && h.every((m, i) => m && m.role === (i % 2 ? 'assistant' : 'user') && Array.isArray(m.content) && m.content.length
    && m.content.every((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text));

router.post('/api/claude/chat', (req, res, next) => {
  if (isLocked(res)) return res.status(403).json({ error: 'Onglet Claude désactivé : aucun identifiant de connexion configuré.' });
  if (!getApiKey()) return res.status(400).json({ error: 'Clé API Intervals.icu manquante.' });
  if (!configured()) return res.status(400).json({ error: 'Clé API Claude manquante (ANTHROPIC_API_KEY).' });
  next();
}, express.json({ limit: '1mb' }), async (req, res) => {
  const { athleteId = '0', history = [], question, news = [] } = req.body || {};
  const text = typeof question === 'string' ? question.trim() : '';
  if (!text || text.length > MAX_QUESTION_CHARS) return res.status(400).json({ error: `Question vide ou trop longue (${MAX_QUESTION_CHARS} caractères max).` });
  if (!/^(0|i\d+)$/.test(String(athleteId))) return res.status(400).json({ error: 'Athlète invalide.' });
  if (!validHistory(history)) return res.status(400).json({ error: 'Conversation trop longue ou illisible : démarre une nouvelle conversation.' });

  // Réponse en flux (SSE). no-transform : la compression retiendrait le texte jusqu'à la fin.
  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const emit = (type, data) => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`); };

  // Page fermée ou bouton « Arrêter » : la génération, facturée, s'arrête aussi.
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  try {
    const result = await answer({
      apiKey: getApiKey(),
      athleteId: String(athleteId),
      history,
      question: text,
      news: (Array.isArray(news) ? news : []).slice(-60).map((s) => String(s).slice(0, 600)),
      signal: abort.signal,
      emit,
    });
    emit('done', result);
  } catch (e) {
    if (!abort.signal.aborted) {
      console.error('[claude]', e.status || '', e.message);
      emit('error', { error: errorMessage(e) });
    }
  }
  res.end();
});

// Corps trop volumineux ou illisible : réponse JSON, comme le reste de l'API.
// eslint-disable-next-line no-unused-vars
router.use('/api/claude', (err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.status === 413 ? 'Conversation trop longue : démarre une nouvelle conversation.' : 'Requête invalide.' });
});

module.exports = router;
