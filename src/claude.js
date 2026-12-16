'use strict';

/** Connexion à l'API Claude, partagée par l'onglet Claude et le planificateur de semaine. */
const Anthropic = require('@anthropic-ai/sdk');

// Le modèle le moins cher par défaut ; ANTHROPIC_MODEL permet d'en essayer un autre.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const configured = () => Boolean(process.env.ANTHROPIC_API_KEY);

let client = null;
const getClient = () => (client ||= new Anthropic());

/** Message affichable, sans détail technique inutile. */
function errorMessage(e) {
  if (/credit balance/i.test(e.message)) return 'Crédit API Claude épuisé : recharge-le sur platform.claude.com (rubrique Billing).';
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return 'Clé API Claude refusée : vérifie ANTHROPIC_API_KEY.';
  if (e instanceof Anthropic.RateLimitError) return "Limite d'utilisation de l'API Claude atteinte. Réessaie dans une minute.";
  if (e instanceof Anthropic.NotFoundError) return `Modèle ${MODEL} introuvable : vérifie ANTHROPIC_MODEL.`;
  if (e instanceof Anthropic.BadRequestError) return `Requête refusée par l'API Claude : ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) return "Connexion à l'API Claude impossible. Réessaie.";
  if (e instanceof Anthropic.APIError) return `API Claude indisponible (${e.status || 'erreur'}). Réessaie dans un instant.`;
  return e.message;
}

module.exports = { MODEL, configured, getClient, errorMessage };
