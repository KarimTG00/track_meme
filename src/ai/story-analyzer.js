// Étape 3 : envoie les sujets assez viraux à l'IA (par lots), enregistre scores et tickers,
// fusionne les doublons signalés par l'IA, et repère les sujets « chauds ».
import { SYSTEM_PROMPT, RESPONSE_SCHEMA, buildUserPrompt } from './prompt.js';
import { scoringConfig, computeScores } from '../news/scoring.js';
import { normalizeSymbol } from '../lib/normalize.js';
import { log } from '../lib/logger.js';

const cfg = scoringConfig.ai;
const clampInt = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
const uniq = (arr) => [...new Set(arr)];

// Nettoie et borne la réponse de l'IA pour un sujet.
export function sanitizeResult(r) {
  return {
    meme: clampInt(r.meme, 30),
    symbol: clampInt(r.symbol, 15),
    celebrity: clampInt(r.celebrity, 10),
    sensitive: Boolean(r.sensitive),
    tickers: uniq((r.tickers || []).map(normalizeSymbol).filter((t) => t.length >= 2 && t.length <= 12)).slice(0, 8),
    names: uniq((r.names || []).map((n) => String(n).trim()).filter(Boolean)).slice(0, 5),
    keywords: uniq((r.keywords || []).map((k) => String(k).toLowerCase().trim()).filter((k) => k.length >= 2)).slice(0, 8),
    summary: String(r.summary_fr || '').slice(0, 300),
  };
}

export class StoryAnalyzer {
  constructor(collector, groq, { usageStore = null, onHot = null } = {}) {
    this.collector = collector;
    this.store = collector.store;
    this.groq = groq;
    this.usageStore = usageStore;
    this.onHot = onHot; // rappel quand un sujet devient chaud (étape 4/5)
    this.busy = false;
    this.pausedUntil = 0;
    this.stats = { requests: 0, analyzed: 0, duplicates: 0, hot: 0, errors: 0, tokens: 0 };
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((e) => log.error('IA', e.message)), cfg.intervalSec * 1000);
    setTimeout(() => this.tick().catch((e) => log.error('IA', e.message)), 3000);
  }

  stop() { clearInterval(this.timer); }

  // Sujets à analyser : en attente, assez viraux et encore frais, les mieux notés d'abord.
  candidates(now = Date.now()) {
    const maxAge = cfg.maxAgeHours * 3600_000;
    return [...this.collector.clusterer.stories.values()]
      .filter((s) => (s.aiStatus ?? 'pending') === 'pending')
      .filter((s) => (s.scores?.virality ?? 0) >= cfg.minVirality)
      .filter((s) => now - new Date(s.firstSeenAt).getTime() <= maxAge)
      .sort((a, b) => (b.scores?.codeTotal ?? 0) - (a.scores?.codeTotal ?? 0));
  }

  // Sujets déjà analysés et récents, montrés à l'IA pour qu'elle signale les doublons.
  known(exclude) {
    return [...this.collector.clusterer.stories.values()]
      .filter((s) => s.aiStatus === 'done' && !exclude.has(s))
      .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt))
      .slice(0, cfg.knownStories);
  }

  async tick() {
    if (this.busy || Date.now() < this.pausedUntil) return;
    const batch = this.candidates().slice(0, cfg.batchSize);
    if (!batch.length) return;
    if (this.usageStore) {
      const today = await this.usageStore.today();
      if (today.requests >= cfg.dailyRequestBudget) {
        if (!this.budgetWarned) log.warn(`IA : budget quotidien atteint (${today.requests} requêtes), reprise demain (UTC)`);
        this.budgetWarned = true;
        return;
      }
      this.budgetWarned = false;
    }
    this.busy = true;
    try {
      await this.analyze(batch);
    } catch (err) {
      this.stats.errors++;
      if (err.retryAt) this.pausedUntil = err.retryAt;
      for (const s of batch) {
        s.aiFailures = (s.aiFailures ?? 0) + 1;
        if (s.aiFailures >= cfg.maxFailures) s.aiStatus = 'failed';
      }
      log.warn(`IA : échec du lot (${err.message})`);
    } finally {
      this.busy = false;
    }
  }

  // Analyse un lot de sujets en mémoire. `write:false` pour tester sans rien enregistrer.
  async analyze(batch, { write = true } = {}) {
    const known = this.known(new Set(batch));
    const { data, usage, ms } = await this.groq.jsonCompletion({
      system: SYSTEM_PROMPT,
      user: buildUserPrompt(batch, known),
      schema: RESPONSE_SCHEMA,
      schemaName: 'story_analysis',
      maxTokens: 6000,
      estimatedTokens: 1500 + batch.length * 400,
    });
    this.stats.requests++;
    this.stats.tokens += usage.total_tokens ?? 0;

    const byId = new Map((data.stories || []).map((r) => [Number(r.id), r]));
    const results = [];
    const storyOps = [];
    for (const [i, story] of batch.entries()) {
      const r = byId.get(i + 1);
      if (!r) {
        story.aiFailures = (story.aiFailures ?? 0) + 1;
        if (story.aiFailures >= cfg.maxFailures) story.aiStatus = 'failed';
        continue;
      }
      // Doublon d'un sujet connu : fusion dans ce sujet.
      const target = /^K(\d+)$/.exec(r.same_as ?? '') ? known[Number(r.same_as.slice(1)) - 1] : null;
      if (target && target !== story) {
        results.push({ story, duplicateOf: target });
        if (write) await this.collector.mergeStories(target, story);
        this.stats.duplicates++;
        continue;
      }
      const ai = sanitizeResult(r);
      results.push({ story, ai });
      if (!write) continue;
      const wasHot = story.scores?.hot;
      story.ai = { ...ai, model: this.groq.model, analyzedAt: new Date(), analyzedTitle: story.title };
      story.aiStatus = 'done';
      story.aiCount = (story.aiCount ?? 0) + 1;
      story.scores = computeScores(story);
      this.stats.analyzed++;
      storyOps.push({
        updateOne: {
          filter: { _id: story.id },
          update: { $set: { ai: story.ai, aiStatus: 'done', aiCount: story.aiCount, scores: story.scores } },
        },
      });
      if (story.scores.hot && !wasHot) {
        this.stats.hot++;
        log.info(`🔥 SUJET CHAUD ${story.scores.total}/100 « ${story.title} » tickers : ${ai.tickers.join(', ')}`);
        this.onHot?.(story);
      }
    }
    if (write) await this.store.writeStories(storyOps);
    log.info(`IA : ${batch.length} sujets analysés en ${ms} ms (${usage.total_tokens ?? '?'} tokens, ${results.filter((r) => r.duplicateOf).length} doublons)`);
    return { results, usage, ms };
  }
}
