// Recherche, dans la collection `tokens`, des tokens qui correspondent à un sujet analysé par l'IA,
// et calcul du score de correspondance /100.
import { readFileSync } from 'node:fs';
import { deLeet, keywords, normalizeSymbol, normalizeSymbolLeet, normalizeText } from '../lib/normalize.js';

export const matchingConfig = JSON.parse(readFileSync(new URL('../../config/matching.json', import.meta.url), 'utf8'));
const cfg = matchingConfig.search;
const P = cfg.points;

// Termes de recherche tirés de l'analyse IA d'un sujet.
export function storySearchTerms(ai) {
  const tickers = [...new Set((ai.tickers || []).map(normalizeSymbol).filter((t) => t.length >= 2))];
  const names = [...new Set((ai.names || []).map(normalizeText).filter(Boolean))];
  // Mots simples (les champs `words`/`descWords` des tokens sont des mots simples).
  const words = keywords(...(ai.keywords || []), ...(ai.names || []), ...tickers.map((t) => t.toLowerCase()), ...(ai.keywords || []).map(deLeet));
  return { tickers, names, words: words.filter((w) => w.length >= 3) };
}

// Un mot présent dans beaucoup de tokens récents (« trump », « cat ») compte peu.
const rarity = (n, max) => max / Math.log2(2 + Math.max(0, (n ?? 1) - 1));

// Score de correspondance d'un token pour des termes de sujet. counts : Map(mot -> nb de tokens récents qui l'ont).
export function scoreToken(token, terms, counts = new Map()) {
  const reasons = [];
  let score = 0;
  const symbolNorm = token.symbolNorm ?? normalizeSymbol(token.symbol);
  const symbolLeet = token.symbolLeet ?? normalizeSymbolLeet(token.symbol);
  const tickers = new Set(terms.tickers);

  if (symbolNorm && tickers.has(symbolNorm)) {
    score += P.exactSymbol;
    reasons.push(`ticker exact $${symbolNorm}`);
  } else if (symbolLeet && (tickers.has(symbolLeet) || [...tickers].some((t) => t.length >= 4 && (symbolLeet === normalizeSymbolLeet(t))))) {
    score += P.leetSymbol;
    reasons.push(`ticker proche $${token.symbol}`);
  }

  const nameNorm = token.nameNorm ?? normalizeText(token.name);
  if (nameNorm && (terms.names.includes(nameNorm) || terms.tickers.some((t) => t.toLowerCase() === nameNorm.replace(/ /g, '')))) {
    score += P.exactName;
    reasons.push(`nom exact « ${token.name} »`);
  }

  const words = new Set(terms.words);
  const nameHits = (token.words || []).filter((w) => words.has(w));
  if (nameHits.length) {
    const pts = Math.min(P.nameWordsCap, nameHits.reduce((s, w) => s + rarity(counts.get(w), P.nameWordMax), 0));
    score += pts;
    reasons.push(`nom : ${nameHits.join(', ')}`);
  }
  // La description seule ne suffit pas : il faut au moins un lien par le ticker ou le nom.
  const hasNameLink = score > 0;
  const descHits = (token.descWords || []).filter((w) => words.has(w) && !nameHits.includes(w));
  if (descHits.length && hasNameLink) {
    const pts = Math.min(P.descWordsCap, descHits.reduce((s, w) => s + rarity(counts.get(w), P.descWordMax), 0));
    score += pts;
    reasons.push(`description : ${descHits.slice(0, 5).join(', ')}`);
  }
  return { matchScore: Math.min(100, Math.round(score)), reasons };
}

// Cherche les candidats d'un sujet dans MongoDB. Renvoie [{ token, matchScore, reasons }] triés.
export async function searchCandidates(tokensCol, ai, now = Date.now()) {
  const terms = storySearchTerms(ai);
  if (!terms.tickers.length && !terms.words.length) return [];
  const since = new Date(now - cfg.windowHours * 3600_000);
  const leetTickers = terms.tickers.map(normalizeSymbolLeet).filter(Boolean);

  const [tokens, countsArr] = await Promise.all([
    tokensCol
      .find(
        {
          createdAt: { $gte: since },
          $or: [
            { symbolNorm: { $in: terms.tickers } },
            { symbolLeet: { $in: leetTickers } },
            { words: { $in: terms.words } },
            { descWords: { $in: terms.words } },
          ],
        },
        { projection: { mint: 1, symbol: 1, name: 1, symbolNorm: 1, symbolLeet: 1, nameNorm: 1, words: 1, descWords: 1, creator: 1, createdAt: 1, initialBuySol: 1, metadata: 1, pool: 1, uri: 1 } },
      )
      .limit(1000)
      .toArray(),
    terms.words.length
      ? tokensCol
          .aggregate([
            { $match: { createdAt: { $gte: since }, words: { $in: terms.words } } },
            { $unwind: '$words' },
            { $match: { words: { $in: terms.words } } },
            { $group: { _id: '$words', n: { $sum: 1 } } },
          ])
          .toArray()
      : [],
  ]);
  const counts = new Map(countsArr.map((c) => [c._id, c.n]));
  return tokens
    .map((token) => ({ token, ...scoreToken(token, terms, counts) }))
    .filter((c) => c.matchScore >= cfg.minMatchScore)
    .sort((a, b) => b.matchScore - a.matchScore)
    .slice(0, cfg.maxCandidates);
}

// Index inverse en mémoire (ticker / mot -> sujets) pour réagir tout de suite à un nouveau token.
export class StoryTermIndex {
  constructor() { this.bySymbol = new Map(); this.byWord = new Map(); }
  rebuild(stories) {
    this.bySymbol.clear();
    this.byWord.clear();
    for (const s of stories) {
      const t = storySearchTerms(s.ai);
      for (const x of t.tickers) (this.bySymbol.get(x) ?? this.bySymbol.set(x, new Set()).get(x)).add(String(s.id));
      for (const w of t.words) (this.byWord.get(w) ?? this.byWord.set(w, new Set()).get(w)).add(String(s.id));
    }
  }
  // Sujets potentiellement concernés par ce token.
  lookup(token) {
    const ids = new Set();
    for (const id of this.bySymbol.get(token.symbolNorm) ?? []) ids.add(id);
    for (const id of this.bySymbol.get(token.symbolLeet) ?? []) ids.add(id);
    for (const w of [...(token.words || []), ...(token.descWords || [])]) for (const id of this.byWord.get(w) ?? []) ids.add(id);
    return ids;
  }
}
