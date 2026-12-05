// Données marché gratuites via DexScreener : /tokens/v1/solana/{jusqu'à 30 adresses} (300 requêtes/min).
// Pas d'acheteurs uniques : le nombre d'achats sur 5 min sert d'approximation.
import { log } from '../lib/logger.js';

const URL_BASE = 'https://api.dexscreener.com/tokens/v1/solana/';
const CHUNK = 30;
const CACHE_MS = 20_000;

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const WSOL = 'So11111111111111111111111111111111111111112';
const STABLES = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']); // USDC, USDT

// Regroupe les paires d'un même token (pump.fun puis PumpSwap après migration).
// Seules les paires cotées en SOL (ou en dollars) sont gardées : DexScreener renvoie parfois des paires
// cotées contre un autre memecoin, dont le prix et le market cap sont faux.
function aggregate(allPairs) {
  const pairs = allPairs.filter((p) => p.quoteToken?.address === WSOL || STABLES.has(p.quoteToken?.address));
  if (!pairs.length) return null;
  const m = { buys5m: 0, sells5m: 0, buys1h: 0, sells1h: 0, vol5m: 0, vol1h: 0, vol24h: 0, liquidityUsd: 0, marketCap: 0, priceChange5m: 0, pairCreatedAt: null, dexIds: [], socials: 0, url: null };
  let main = null;
  for (const p of pairs) {
    m.buys5m += n(p.txns?.m5?.buys);
    m.sells5m += n(p.txns?.m5?.sells);
    m.buys1h += n(p.txns?.h1?.buys);
    m.sells1h += n(p.txns?.h1?.sells);
    m.vol5m += n(p.volume?.m5);
    m.vol1h += n(p.volume?.h1);
    m.vol24h += n(p.volume?.h24);
    m.liquidityUsd += n(p.liquidity?.usd);
    if (!m.dexIds.includes(p.dexId)) m.dexIds.push(p.dexId);
    if (p.pairCreatedAt && (!m.pairCreatedAt || p.pairCreatedAt < m.pairCreatedAt)) m.pairCreatedAt = p.pairCreatedAt;
    if (!main || n(p.volume?.h24) > n(main.volume?.h24)) main = p;
  }
  if (main) {
    m.marketCap = n(main.marketCap) || n(main.fdv);
    // Prix en SOL (paire SOL la plus échangée) : × 1 milliard (offre pump.fun) = market cap en SOL,
    // comparable au market cap de création. 0 si aucune paire SOL.
    const solPair = pairs.filter((p) => p.quoteToken?.address === WSOL).sort((a, b) => n(b.volume?.h24) - n(a.volume?.h24))[0];
    m.priceNative = Number(solPair?.priceNative) || 0;
    m.priceChange5m = n(main.priceChange?.m5);
    m.url = main.url ?? null;
    m.socials = (main.info?.socials?.length ?? 0) + (main.info?.websites?.length ?? 0);
  }
  // Accélération : volume des 5 dernières minutes rapporté à la moyenne de l'heure (1 = rythme constant).
  m.acceleration = m.vol1h > 0 ? (m.vol5m * 12) / m.vol1h : m.vol5m > 0 ? 12 : 0;
  m.buyRatio = m.buys5m + m.sells5m > 0 ? m.buys5m / (m.buys5m + m.sells5m) : 0;
  return m;
}

export class MarketData {
  constructor({ fetchImpl = fetch } = {}) {
    this.fetch = fetchImpl;
    this.cache = new Map(); // mint -> { at, data|null }
    this.stats = { requests: 0, errors: 0 };
  }

  // Renvoie Map(mint -> données marché, ou null si DexScreener ne connaît pas encore le token).
  async get(mints) {
    const now = Date.now();
    const out = new Map();
    const todo = [];
    for (const mint of new Set(mints)) {
      const c = this.cache.get(mint);
      if (c && now - c.at < CACHE_MS) out.set(mint, c.data);
      else todo.push(mint);
    }
    for (let i = 0; i < todo.length; i += CHUNK) {
      const chunk = todo.slice(i, i + CHUNK);
      try {
        this.stats.requests++;
        const res = await this.fetch(URL_BASE + chunk.join(','), { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const pairs = await res.json();
        const byMint = new Map();
        for (const p of Array.isArray(pairs) ? pairs : []) {
          const mint = p.baseToken?.address;
          if (chunk.includes(mint)) (byMint.get(mint) ?? byMint.set(mint, []).get(mint)).push(p);
        }
        for (const mint of chunk) {
          const data = byMint.has(mint) ? aggregate(byMint.get(mint)) : null;
          this.cache.set(mint, { at: now, data });
          out.set(mint, data);
        }
      } catch (err) {
        this.stats.errors++;
        log.warn(`DexScreener : ${err.message}`);
        for (const mint of chunk) out.set(mint, this.cache.get(mint)?.data ?? null);
      }
    }
    if (this.cache.size > 5000) for (const [k, v] of this.cache) if (now - v.at > 10 * CACHE_MS) this.cache.delete(k);
    return out;
  }
}
