// Orchestrateur de l'étape 4 : sujets surveillés -> tokens candidats -> marché, sécurité, vérification IA
// -> score final -> sélection d'une alerte (envoyée à l'étape 5).
import { log } from '../lib/logger.js';
import { matchingConfig, searchCandidates, StoryTermIndex } from './token-search.js';
import { scoreCandidate } from './candidate-score.js';

const W = matchingConfig.watch;
const A = matchingConfig.alert;
const sidOf = (s) => String(s.id ?? s._id);

// Évalue un sujet : renvoie les candidats triés (non éliminés d'abord, puis score final).
export async function evaluateStory(story, { tokensCol, market, safety, verifier }) {
  const found = await searchCandidates(tokensCol, story.ai);
  if (!found.length) return [];
  const md = await market.get(found.map((c) => c.token.mint));
  for (const c of found) c.market = md.get(c.token.mint) ?? null;

  // Les vérifications coûteuses ne portent que sur les candidats déjà échangés sur DexScreener.
  const active = found
    .filter((c) => c.market)
    .sort((a, b) => b.matchScore + (b.market.buys5m ?? 0) - (a.matchScore + (a.market.buys5m ?? 0)))
    .slice(0, matchingConfig.safety.checkTopN);
  await Promise.all(active.map(async (c) => { c.safety = await safety.check(c.token); }));
  if (verifier) await verifier.verify(story, active);

  const sid = sidOf(story);
  const score = () => found
    .map((c) => {
      const verdict = verifier?.cached(sid, c.token.mint) ?? null;
      return { ...c, verdict, ...scoreCandidate({ c, market: c.market, safety: c.safety ?? null, verdict, story }) };
    })
    .sort((a, b) => (a.eliminated.length > 0) - (b.eliminated.length > 0) || b.final - a.final);

  // Second passage : les meilleurs au score final doivent eux aussi être vérifiés (sécurité et IA),
  // même s'ils n'étaient pas dans la première sélection (correspondance plus faible mais très actifs).
  let results = score();
  const unchecked = results.slice(0, 3).filter((r) => r.market && !r.eliminated.length && (!r.safety || (verifier && !r.verdict)));
  if (unchecked.length) {
    const toCheck = unchecked.map((r) => found.find((c) => c.token.mint === r.token.mint));
    await Promise.all(toCheck.map(async (c) => { c.safety ??= await safety.check(c.token); }));
    if (verifier) await verifier.verify(story, toCheck);
    results = score();
  }
  return results;
}

// Résumé enregistrable d'un candidat évalué.
export function candidateDoc(story, r) {
  return {
    storyId: sidOf(story),
    storyTitle: story.title,
    mint: r.token.mint,
    symbol: r.token.symbol,
    name: r.token.name,
    tokenCreatedAt: r.token.createdAt,
    matchScore: r.matchScore,
    reasons: r.reasons,
    market: r.market,
    safety: r.safety ?? null,
    verdict: r.verdict,
    final: r.final,
    parts: r.parts,
    eliminated: r.eliminated,
    warnings: r.warnings,
  };
}

// Le meilleur candidat mérite-t-il une alerte ? Renvoie le candidat ou null.
export function pickAlert(story, results) {
  if (!story.scores?.hot || story.ai?.sensitive) return null;
  const best = results.find((r) => !r.eliminated.length);
  if (!best || best.final < A.minFinal || (best.market?.buys5m ?? 0) < A.minBuys5m) return null;
  if (!best.safety) return null; // jamais d'alerte sans contrôle de sécurité
  if (best.verdict?.verdict !== 'yes' && best.verdict?.verdict !== 'uncertain' && matchingConfig.verify.enabled) return null;
  return best;
}

export class Matcher {
  // news : NewsCollector (sujets en mémoire) ; tokens : TokenCollector (événement 'inserted') ou null.
  constructor({ news, tokens = null, tokensCol, store, market, safety, verifier = null }) {
    Object.assign(this, { news, tokens, tokensCol, store, market, safety, verifier });
    this.index = new StoryTermIndex();
    this.timer = null;
    this.running = false;
    this.dirty = new Set();
    this.dirtyTimer = null;
    this.best = new Map(); // storyId -> meilleur candidat (pour les logs)
    this.stats = { ticks: 0, evaluations: 0, candidates: 0, alerts: 0, errors: 0, newTokenHits: 0 };
  }

  watched() {
    const now = Date.now();
    return [...this.news.clusterer.stories.values()]
      .filter((s) => s.aiStatus === 'done' && s.ai && !s.ai.sensitive && (s.scores?.total ?? 0) >= W.minTotal && now - new Date(s.firstSeenAt).getTime() <= W.hours * 3600_000)
      .sort((a, b) => b.scores.total - a.scores.total)
      .slice(0, W.maxStories);
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((e) => log.error('matching', e.message)), W.refreshSec * 1000);
    this.tokens?.on('inserted', (doc) => this.#onNewToken(doc));
    setTimeout(() => this.tick().catch((e) => log.error('matching', e.message)), 5000);
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.dirtyTimer);
  }

  // Un sujet vient de devenir chaud : on l'évalue tout de suite.
  refreshSoon(story) {
    this.dirty.add(sidOf(story));
    clearTimeout(this.dirtyTimer);
    this.dirtyTimer = setTimeout(() => this.#refreshDirty(), 3000);
  }

  #onNewToken(doc) {
    const ids = this.index.lookup(doc);
    if (!ids.size) return;
    this.stats.newTokenHits++;
    log.info(`[matching] nouveau token $${doc.symbol} « ${doc.name} » lié à ${ids.size} sujet(s) surveillé(s)`);
    for (const id of ids) this.dirty.add(id);
    clearTimeout(this.dirtyTimer);
    // DexScreener indexe les tokens pump.fun en ~1 min : on laisse un peu de temps.
    this.dirtyTimer = setTimeout(() => this.#refreshDirty(), 60_000);
  }

  async #refreshDirty() {
    const ids = [...this.dirty];
    this.dirty.clear();
    const stories = ids.map((id) => this.news.clusterer.stories.get(id)).filter(Boolean);
    await this.#run(stories).catch((e) => log.error('matching', e.message));
  }

  async tick() {
    const stories = this.watched();
    this.index.rebuild(stories);
    this.stats.ticks++;
    await this.#run(stories);
  }

  async #run(stories) {
    if (this.running || !stories.length) return;
    this.running = true;
    try {
      const docs = [];
      for (const story of stories) {
        try {
          const results = await evaluateStory(story, this);
          this.stats.evaluations++;
          this.stats.candidates += results.length;
          const top = results.slice(0, 10);
          docs.push(...top.map((r) => candidateDoc(story, r)));
          if (top[0]) this.best.set(sidOf(story), { story, r: top[0] });
          else this.best.delete(sidOf(story));
          await this.#maybeAlert(story, results);
          await this.#maybeShadow(story, results);
        } catch (err) {
          this.stats.errors++;
          log.warn(`matching « ${story.title.slice(0, 50)} » : ${err.message}`);
        }
      }
      await this.store.saveCandidates(docs);
    } finally {
      this.running = false;
    }
  }

  async #maybeAlert(story, results) {
    const best = pickAlert(story, results);
    if (!best) return;
    const sid = sidOf(story);
    const last = await this.store.lastAlertForStory(sid);
    if (last && Date.now() - new Date(last.createdAt).getTime() < A.cooldownMinutes * 60_000) return;
    const created = await this.store.createAlert({
      _id: `${sid}:${best.token.mint}`,
      storyId: sid,
      storyTitle: story.title,
      storySummary: story.ai?.summary_fr ?? null,
      storyScore: story.scores.total,
      storyUrl: [...(story.sampleTitles || [])].reverse().find((t) => t.url && !t.url.includes('trends.google'))?.url ?? null,
      storySources: [...(story.sources || [])],
      storyFirstSeenAt: story.firstSeenAt,
      ...candidateDoc(story, best),
    });
    if (created) {
      this.stats.alerts++;
      this.onAlert?.();
      await this.tracker?.track('alert', story, best, { alertId: `${sid}:${best.token.mint}` }).catch((e) => log.warn('suivi alerte', e.message));
      const m = best.market;
      log.notice(`🎯 ALERTE $${best.token.symbol} « ${best.token.name} » ${best.final}/100 | ${m.buys5m} achats 5 min, MC ${Math.round(m.marketCap).toLocaleString('fr-FR')} $ | sujet « ${story.title.slice(0, 60)} » | ${best.token.mint}`);
    }
  }

  // Témoin (étape 6) : le meilleur candidat non éliminé d'un sujet, alerté ou non, est suivi pour mesurer
  // ce que les seuils laissent passer. Un seul suivi par (sujet, token).
  async #maybeShadow(story, results) {
    if (!this.tracker) return;
    const T = matchingConfig.tracking;
    const best = results.find((r) => !r.eliminated.length && r.market);
    if (!best || best.final < T.shadowMinFinal || best.market.buys5m < T.shadowMinBuys5m) return;
    await this.tracker.track('shadow', story, best).catch((e) => log.warn('suivi témoin', e.message));
  }

  // Meilleurs candidats actuels (pour les logs).
  top(n = 3) {
    return [...this.best.values()].sort((a, b) => (a.r.eliminated.length > 0) - (b.r.eliminated.length > 0) || b.r.final - a.r.final).slice(0, n);
  }
}
