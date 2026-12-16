'use strict';

/**
 * Conversation de l'onglet Claude : skill (skills/training-coach/SKILL.md) en consigne système, état
 * actuel de l'athlète avec la première question, puis boucle d'outils jusqu'à la réponse.
 * Le serveur ne garde rien : le navigateur renvoie l'historique à chaque question. Pour limiter les
 * tokens, il ne contient que les questions et les réponses, pas les données lues entre les deux.
 */
const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const { MODEL, configured, getClient, errorMessage } = require('./claude');
const { TOOLS, TOOL_LABELS, buildSnapshot, runTool, toText } = require('./coachTools');
const { todayIso } = require('./dateUtils');

const SKILL = fs.readFileSync(path.join(__dirname, '..', 'skills', 'training-coach', 'SKILL.md'), 'utf8')
  .replace(/^---\n[\s\S]*?\n---\n/, '') // en-tête de la skill
  .replace(/<!--[\s\S]*?-->\n*/g, '')
  .trim();

// $ par million de tokens ; autre modèle : seuls les tokens sont affichés.
const PRICES = {
  'claude-haiku-5-5': { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
  'claude-sonnet-5-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'claude-opus-5-5': { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
}[MODEL];
const MAX_TOKENS = 8000; // réflexion comprise
const MAX_ROUNDS = 6; // allers-retours avec les outils pour une question
const MAX_CONNECTION_RETRIES = 1;

const DAY = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', timeZone: 'UTC' });

/** Message de l'utilisateur : contexte, puis la question toujours en dernier bloc. */
async function userMessage({ apiKey, athleteId, question, news, isFirst }) {
  const today = todayIso();
  const context = [`Date du jour : ${DAY.format(new Date(`${today}T00:00:00Z`))} ${today}.`];
  if (isFirst) context.push(`État actuel de l'athlète\n${toText(await buildSnapshot(apiKey, athleteId))}`);
  if (news.length) context.push(`Depuis ta dernière réponse :\n${news.map((n) => `- ${n}`).join('\n')}`);
  return {
    role: 'user',
    content: [
      { type: 'text', text: `<contexte>\n${context.join('\n\n')}\n</contexte>` },
      { type: 'text', text: question },
    ],
  };
}

function addUsage(total, u) {
  const written = u.cache_creation_input_tokens || 0;
  const read = u.cache_read_input_tokens || 0;
  total.input += u.input_tokens + written + read;
  total.output += u.output_tokens;
  total.cost = PRICES ? total.cost + (u.input_tokens * PRICES.input + written * PRICES.cacheWrite
    + read * PRICES.cacheRead + u.output_tokens * PRICES.output) / 1e6 : null;
}

class CoachError extends Error {}

/** Une requête à Claude, texte transmis au fil de l'eau. */
async function ask(messages, { signal, onText, lastRound }) {
  const stream = getClient().messages.stream({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low' },
    cache_control: { type: 'ephemeral' },
    system: [{ type: 'text', text: SKILL, cache_control: { type: 'ephemeral' } }],
    tools: TOOLS,
    ...(lastRound ? { tool_choice: { type: 'none' } } : {}),
    messages,
  }, { signal });
  stream.on('text', onText);
  return stream.finalMessage();
}

/**
 * Répond à une question. `emit(type, données)` reçoit : text, tool, proposal, reset.
 * Renvoie les messages à ajouter à l'historique et la consommation.
 */
async function answer({ apiKey, athleteId, history, question, news, signal, emit }) {
  const user = await userMessage({ apiKey, athleteId, question, news, isFirst: !history.length });
  const turn = [user];
  const usage = { input: 0, output: 0, cost: 0 };
  const said = [];
  let retries = 0;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let streamed = false;
    let message;
    try {
      message = await ask([...history, ...turn], {
        signal,
        lastRound: round === MAX_ROUNDS,
        onText: (t) => { streamed = true; emit('text', { text: t }); },
      });
    } catch (e) {
      // Connexion coupée en cours de réponse : le SDK ne réessaie pas, on relance cette étape une fois.
      if (signal.aborted || (e instanceof Anthropic.APIError && !(e instanceof Anthropic.APIConnectionError)) || retries++ >= MAX_CONNECTION_RETRIES) throw e;
      if (streamed) emit('reset', {});
      round--;
      continue;
    }
    addUsage(usage, message.usage);

    if (message.stop_reason === 'refusal') throw new CoachError("Claude n'a pas pu répondre à cette demande. Essaie de la reformuler.");
    const truncated = message.stop_reason === 'max_tokens';
    const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const calls = message.content.filter((b) => b.type === 'tool_use');
    if (truncated && (calls.length || !text)) throw new CoachError('Réponse trop longue, interrompue. Demande une période ou un plan plus court.');
    if (text) said.push(text);
    if (!calls.length) {
      if (!said.length) throw new CoachError('Réponse vide. Réessaie.');
      return { messages: [user, { role: 'assistant', content: [{ type: 'text', text: said.join('\n\n') }] }], usage, truncated };
    }

    turn.push({ role: 'assistant', content: message.content });
    calls.forEach((c) => emit('tool', { label: TOOL_LABELS[c.name] || c.name }));
    const results = await Promise.all(calls.map(async (c) => {
      try {
        const { seances, ...result } = await runTool(c.name, apiKey, athleteId, c.input);
        // Séances proposées : affichées telles quelles, Claude n'a besoin que du bilan.
        const proposal = c.name === 'proposer_seances';
        if (proposal) emit('proposal', { id: c.id, seances, ...result });
        return { type: 'tool_result', tool_use_id: c.id, content: toText(proposal ? result : { seances, ...result }) || 'Aucune donnée.' };
      } catch (e) {
        return { type: 'tool_result', tool_use_id: c.id, is_error: true, content: e.message };
      }
    }));
    if (signal.aborted) throw new Anthropic.APIUserAbortError();
    turn.push({ role: 'user', content: results });
  }
  throw new CoachError('Trop de recherches pour une seule question. Essaie une question plus ciblée.');
}

module.exports = { configured, answer, errorMessage };
