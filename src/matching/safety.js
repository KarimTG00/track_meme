// Vérifications de sécurité d'un token : RugCheck, concentration des holders (Helius), créateur.
import { checkHelius } from '../lib/helius-quota.js';
import { log } from '../lib/logger.js';
import { matchingConfig } from './token-search.js';

const cfg = matchingConfig.safety;
const PUMP_SUPPLY = 1_000_000_000; // offre fixe des tokens pump.fun

export class SafetyChecker {
  // tokensCol : collection MongoDB `tokens` (pour compter les tokens du créateur).
  constructor({ tokensCol = null, heliusKey = process.env.HELIUS_API_KEY, fetchImpl = fetch } = {}) {
    this.tokensCol = tokensCol;
    this.heliusUrl = heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : null;
    this.fetch = fetchImpl;
    this.cache = new Map(); // mint -> { at, data }
    this.creatorCache = new Map(); // creator -> { at, n }
    this.stats = { checks: 0, rugcheckErrors: 0, heliusErrors: 0 };
  }

  async #json(url, init) {
    const res = await this.fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) { checkHelius(res.status, await res.text().catch(() => '')); throw new Error(`HTTP ${res.status}`); }
    return res.json();
  }

  async #rugcheck(mint) {
    try {
      const r = await this.#json(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
      const risks = (r.risks || []).map((x) => ({ name: x.name, level: x.level, value: x.value ?? null }));
      return { score: r.score_normalised ?? r.score ?? null, risks, danger: risks.filter((x) => x.level === 'danger').map((x) => x.name) };
    } catch (err) {
      this.stats.rugcheckErrors++;
      return { error: err.message };
    }
  }

  // Part des 10 plus gros comptes, hors bonding curve / pool (le plus gros compte d'un token pump.fun).
  async #holders(mint) {
    if (!this.heliusUrl) return { error: 'HELIUS_API_KEY absent' };
    try {
      const r = await this.#json(this.heliusUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenLargestAccounts', params: [mint, { commitment: 'confirmed' }] }),
      });
      if (r.error) throw new Error(r.error.message);
      const amounts = (r.result?.value || []).map((a) => Number(a.uiAmount ?? 0)).sort((a, b) => b - a);
      // Approximation : le plus gros compte est la bonding curve (avant migration) ou le pool PumpSwap (après).
      const others = amounts.slice(1, 11);
      const top10Pct = (others.reduce((s, x) => s + x, 0) / PUMP_SUPPLY) * 100;
      const maxHolderPct = ((others[0] ?? 0) / PUMP_SUPPLY) * 100;
      return { top10Pct: Math.round(top10Pct * 10) / 10, maxHolderPct: Math.round(maxHolderPct * 10) / 10, curvePct: Math.round(((amounts[0] ?? 0) / PUMP_SUPPLY) * 1000) / 10 };
    } catch (err) {
      this.stats.heliusErrors++;
      return { error: err.message };
    }
  }

  async creatorTokens48h(creator) {
    if (!creator || !this.tokensCol) return null;
    const c = this.creatorCache.get(creator);
    if (c && Date.now() - c.at < cfg.cacheMinutes * 60_000) return c.n;
    const n = await this.tokensCol.countDocuments({ creator, createdAt: { $gte: new Date(Date.now() - 48 * 3600_000) } });
    this.creatorCache.set(creator, { at: Date.now(), n });
    return n;
  }

  // token : document de la collection tokens. Résultat mis en cache cacheMinutes.
  async check(token) {
    const c = this.cache.get(token.mint);
    if (c && Date.now() - c.at < cfg.cacheMinutes * 60_000) return c.data;
    this.stats.checks++;
    const [rug, holders, creatorTokens] = await Promise.all([
      this.#rugcheck(token.mint),
      this.#holders(token.mint),
      this.creatorTokens48h(token.creator).catch((e) => { log.warn('creatorTokens48h', e.message); return null; }),
    ]);
    const devPct = token.initialBuy != null ? Math.round((token.initialBuy / PUMP_SUPPLY) * 1000) / 10 : null;
    const data = { rugcheck: rug, holders, creatorTokens48h: creatorTokens, devPct, checkedAt: new Date() };
    this.cache.set(token.mint, { at: Date.now(), data });
    if (this.cache.size > 3000) for (const [k, v] of this.cache) if (Date.now() - v.at > cfg.cacheMinutes * 60_000) this.cache.delete(k);
    return data;
  }
}

// Raisons d'élimination liées à la sécurité (tableau vide = OK) et avertissements.
export function safetyVerdict(s) {
  const out = [];
  const warn = [];
  if (!s) return { out, warn: ['sécurité non vérifiée'] };
  if (s.rugcheck?.danger?.length) out.push(`RugCheck danger : ${s.rugcheck.danger.join(', ')}`);
  if (s.rugcheck?.error) warn.push(`RugCheck indisponible (${s.rugcheck.error})`);
  if (s.holders?.top10Pct > cfg.maxTop10Pct) out.push(`top 10 holders ${s.holders.top10Pct} % > ${cfg.maxTop10Pct} %`);
  if (s.holders?.error) warn.push(`holders indisponibles (${s.holders.error})`);
  if (s.devPct != null && s.devPct > cfg.maxDevPct) out.push(`créateur ${s.devPct} % > ${cfg.maxDevPct} %`);
  if (s.creatorTokens48h >= cfg.maxCreatorTokens48h) out.push(`créateur en série : ${s.creatorTokens48h} tokens en 48 h`);
  else if (s.creatorTokens48h >= cfg.warnCreatorTokens48h) warn.push(`créateur : ${s.creatorTokens48h} tokens en 48 h`);
  return { out, warn };
}
