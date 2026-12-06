// Client Groq avec respect des limites du compte (requêtes/jour, tokens/minute) et comptage d'usage.
import Groq from 'groq-sdk';
import { log } from '../lib/logger.js';

// « 2m52.8s », « 690ms », « 1h2m3s » -> millisecondes
export function parseDuration(s) {
  if (!s) return 0;
  let ms = 0;
  for (const [, n, unit] of String(s).matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    ms += parseFloat(n) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit];
  }
  return Math.round(ms);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class GroqClient {
  constructor({ apiKey = process.env.GROQ_API_KEY, model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b', usageStore = null } = {}) {
    if (!apiKey) throw new Error('GROQ_API_KEY manquant dans .env');
    this.client = new Groq({ apiKey, maxRetries: 2, timeout: 60_000 });
    this.model = model;
    this.usageStore = usageStore;
    this.limits = { remainingRequests: null, resetRequestsAt: 0, remainingTokens: null, resetTokensAt: 0 };
  }

  // Attend si les tokens de la minute ou les requêtes du jour sont presque épuisés.
  async #waitForCapacity(estimatedTokens, minRequests) {
    const l = this.limits;
    if (l.remainingRequests !== null && l.remainingRequests <= minRequests && Date.now() < l.resetRequestsAt) {
      const wait = l.resetRequestsAt - Date.now();
      throw Object.assign(new Error(`quota de requêtes presque épuisé (${l.remainingRequests} restantes), reprise dans ${Math.round(wait / 60000)} min`), { retryAt: l.resetRequestsAt });
    }
    if (l.remainingTokens !== null && l.remainingTokens < estimatedTokens && Date.now() < l.resetTokensAt) {
      await sleep(l.resetTokensAt - Date.now() + 250);
    }
  }

  #readHeaders(headers) {
    const num = (k) => (headers.get(k) !== null ? Number(headers.get(k)) : null);
    const now = Date.now();
    this.limits = {
      remainingRequests: num('x-ratelimit-remaining-requests'),
      resetRequestsAt: now + parseDuration(headers.get('x-ratelimit-reset-requests')),
      remainingTokens: num('x-ratelimit-remaining-tokens'),
      resetTokensAt: now + parseDuration(headers.get('x-ratelimit-reset-tokens')),
    };
  }

  // Appel JSON à schéma strict. Renvoie { data, usage, ms }.
  async jsonCompletion({ system, user, schema, schemaName = 'result', maxTokens = 4000, estimatedTokens = 3000, minRequests = 30, temperature, reasoningEffort = 'low' }) {
    await this.#waitForCapacity(estimatedTokens, minRequests);
    const t0 = Date.now();
    const { data: res, response } = await this.client.chat.completions
      .create({
        model: this.model,
        reasoning_effort: reasoningEffort,
        max_completion_tokens: maxTokens,
        ...(temperature != null ? { temperature } : {}),
        response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      })
      .withResponse();
    this.#readHeaders(response.headers);
    const ms = Date.now() - t0;
    const usage = res.usage || {};
    await this.usageStore?.record({ requests: 1, tokens: usage.total_tokens ?? 0 }).catch((e) => log.warn('usage', e.message));
    const content = res.choices?.[0]?.message?.content;
    if (!content) throw new Error(`réponse vide (finish_reason ${res.choices?.[0]?.finish_reason})`);
    return { data: JSON.parse(content), usage, ms };
  }

  // Recherche web (outil browser_search de Groq, modèles gpt-oss) : le modèle cherche puis répond.
  // La réponse doit contenir un objet JSON ; renvoie { data, usage, ms }. Coûteux : 7 000 à 25 000 tokens par appel.
  async searchJson({ prompt, maxTokens = 8000, estimatedTokens = 15000, minRequests = 5 }) {
    await this.#waitForCapacity(estimatedTokens, minRequests);
    const t0 = Date.now();
    const { data: res, response } = await this.client.chat.completions
      .create({
        model: this.model,
        reasoning_effort: 'medium',
        max_completion_tokens: maxTokens,
        tools: [{ type: 'browser_search' }],
        tool_choice: 'required',
        messages: [{ role: 'user', content: prompt }],
      })
      .withResponse();
    this.#readHeaders(response.headers);
    const usage = res.usage || {};
    await this.usageStore?.record({ requests: 1, tokens: usage.total_tokens ?? 0 }).catch((e) => log.warn('usage', e.message));
    const content = res.choices?.[0]?.message?.content ?? '';
    const json = content.match(/\{[\s\S]*\}/)?.[0];
    if (!json) throw new Error(`pas de JSON dans la réponse de recherche (finish_reason ${res.choices?.[0]?.finish_reason})`);
    return { data: JSON.parse(json), usage, ms: Date.now() - t0 };
  }
}

// Compteur d'usage par jour (UTC) dans MongoDB : collection ai_usage.
export class MongoUsageStore {
  constructor(db) { this.col = db.collection('ai_usage'); }
  async record({ requests, tokens }) {
    const day = new Date().toISOString().slice(0, 10);
    await this.col.updateOne({ _id: day }, { $inc: { requests, tokens }, $set: { updatedAt: new Date() } }, { upsert: true });
  }
  async today() {
    return (await this.col.findOne({ _id: new Date().toISOString().slice(0, 10) })) || { requests: 0, tokens: 0 };
  }
}
