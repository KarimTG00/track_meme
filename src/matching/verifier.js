// Vérification IA : le token est-il vraiment lié au sujet ? (yes / no / uncertain)
// Un appel Groq groupé par sujet, résultats en cache par (sujet, mint), budget quotidien partagé avec l'analyse.
import { log } from '../lib/logger.js';
import { scoringConfig } from '../news/scoring.js';
import { matchingConfig } from './token-search.js';

const cfg = matchingConfig.verify;

const SYSTEM = `You check whether pump.fun tokens are about a given news story.
For each token, answer:
- "yes": the token clearly refers to this story (its name, ticker or description points to the person, animal, event, nickname or catchphrase of the story).
- "no": unrelated, or only shares a generic word by coincidence (e.g. a story about a pilot rescue and a token "Pilot Cat" about a cat).
- "uncertain": could be related but the evidence is thin.
Be strict. reason: max 12 words, in French.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'reason'],
        properties: { id: { type: 'integer' }, verdict: { type: 'string', enum: ['yes', 'no', 'uncertain'] }, reason: { type: 'string' } },
      },
    },
  },
};

export class CandidateVerifier {
  constructor(groq, { usageStore = null } = {}) {
    this.groq = groq;
    this.usageStore = usageStore;
    this.cache = new Map(); // `${storyId}:${mint}` -> { verdict, reason }
    this.stats = { requests: 0, verified: 0, errors: 0 };
  }

  cached(storyId, mint) { return this.cache.get(`${storyId}:${mint}`) ?? null; }

  // candidates : [{ token }] ; ne vérifie que ceux qui ne sont pas en cache. Renvoie le nombre vérifié.
  async verify(story, candidates) {
    if (!this.groq || !cfg.enabled) return 0;
    const sid = String(story.id ?? story._id);
    const todo = candidates.filter((c) => !this.cached(sid, c.token.mint)).slice(0, cfg.topN);
    if (!todo.length) return 0;
    if (this.usageStore) {
      const today = await this.usageStore.today();
      if (today.requests >= scoringConfig.ai.dailyRequestBudget) return 0;
    }
    const lines = [
      `Story: "${story.title}"`,
      story.ai?.summary_fr ? `Summary: ${story.ai.summary_fr}` : '',
      story.ai?.tickers?.length ? `Expected tickers: ${story.ai.tickers.join(', ')}` : '',
      '',
      'Tokens:',
      ...todo.map((c, i) => {
        const d = c.token.metadata?.description ? ` | description: "${c.token.metadata.description.slice(0, 200).replace(/\s+/g, ' ')}"` : '';
        return `#${i + 1} $${c.token.symbol} "${c.token.name}"${d}`;
      }),
      '',
      'Return one verdict per token, with "id" = the token number.',
    ].filter((l) => l !== null);
    try {
      this.stats.requests++;
      const { data } = await this.groq.jsonCompletion({ system: SYSTEM, user: lines.join('\n'), schema: SCHEMA, schemaName: 'verdicts', maxTokens: 2000, estimatedTokens: 1500 });
      for (const v of data.verdicts || []) {
        const c = todo[v.id - 1];
        if (!c) continue;
        this.cache.set(`${sid}:${c.token.mint}`, { verdict: v.verdict, reason: v.reason });
        this.stats.verified++;
      }
      if (this.cache.size > 20_000) this.cache.clear();
      return todo.length;
    } catch (err) {
      this.stats.errors++;
      log.warn(`Vérification IA : ${err.message}`);
      return 0;
    }
  }
}
