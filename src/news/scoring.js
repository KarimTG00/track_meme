// Scores calculés par le code (pas par l'IA) : fraîcheur /20 et viralité /25.
import { readFileSync } from 'node:fs';

export const scoringConfig = JSON.parse(readFileSync(new URL('../../config/scoring.json', import.meta.url), 'utf8'));

const clamp = (v, max) => Math.max(0, Math.min(max, v));
const round1 = (v) => Math.round(v * 10) / 10;

export function freshnessScore(firstSeenAt, now = Date.now(), cfg = scoringConfig.freshness) {
  const ageMin = (now - new Date(firstSeenAt).getTime()) / 60000;
  if (ageMin <= cfg.fullMinutes) return cfg.max;
  const zeroMin = cfg.zeroHours * 60;
  return round1(clamp(cfg.max * (1 - (ageMin - cfg.fullMinutes) / (zeroMin - cfg.fullMinutes)), cfg.max));
}

// story : { sources: Set|Array, articleTimes: Date[], signals: {...} }
export function viralityScore(story, now = Date.now(), cfg = scoringConfig.virality) {
  const s = story.signals || {};
  const nSources = story.sources instanceof Set ? story.sources.size : (story.sources || []).length;
  const windowStart = now - cfg.velocity.windowMinutes * 60000;
  const recent = (story.articleTimes || []).filter((t) => new Date(t).getTime() >= windowStart).length;

  const parts = {
    sources: clamp(cfg.sources.perLog2 * Math.log2(1 + nSources) - cfg.sources.perLog2, cfg.sources.max), // 1 source -> 0
    velocity: clamp(recent * cfg.velocity.perArticle - 1, cfg.velocity.max), // 1 article/h -> 0
    googleTrends: s.googleTrendsTraffic ? clamp(Math.log10(s.googleTrendsTraffic) - 2, cfg.googleTrends.max) : 0,
    googleNewsRelated: clamp((s.googleNewsRelated ?? 0) * cfg.googleNewsRelated.per, cfg.googleNewsRelated.max),
    blueskyTrend: s.bskyTrendPosts ? clamp(cfg.blueskyTrend.perLog10 * Math.log10(s.bskyTrendPosts), cfg.blueskyTrend.max) : 0,
    blueskyBuzz: clamp(cfg.blueskyBuzz.perLog2 * Math.log2(1 + (s.bskyBuzz15m ?? 0)), cfg.blueskyBuzz.max),
    hackerNews: clamp(((s.hnScore ?? 0) / 100) * cfg.hackerNews.per100Points, cfg.hackerNews.max),
  };
  for (const k of Object.keys(parts)) parts[k] = round1(parts[k]);
  const total = round1(clamp(Object.values(parts).reduce((a, b) => a + b, 0), cfg.max));
  return { total, parts };
}

export function computeScores(story, now = Date.now()) {
  const freshness = freshnessScore(story.firstSeenAt, now);
  const virality = viralityScore(story, now);
  const codeTotal = round1(freshness + virality.total);
  const scores = { freshness, virality: virality.total, viralityParts: virality.parts, codeTotal };
  // Après l'analyse IA : score final /100 et statut « chaud ».
  const ai = story.ai;
  if (ai && story.aiStatus === 'done') {
    scores.ai = ai.meme + ai.symbol + ai.celebrity;
    scores.total = round1(codeTotal + scores.ai);
    scores.hot = scores.total >= scoringConfig.ai.hotThreshold && !ai.sensitive;
  }
  return scores;
}
