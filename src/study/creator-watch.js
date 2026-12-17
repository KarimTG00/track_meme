// Suivi seconde par seconde des tokens de créateurs choisis (config/study.json, section creatorWatch).
// Repéré le 2026-12-17 : hUd9Qq… lance ~170 tokens pump.fun par jour, sans nom ni métadonnées ; 19 % font ×5,
// en 2 min en médiane, puis retombent vers ×1 en 15 min. Ce suivi enregistre chaque échange pour savoir s'il existe
// une fenêtre d'entrée et de sortie. Observation seulement : rien n'est acheté.
//   - creator_trades : un document par échange (ms depuis la création reçue, achat/vente, SOL, acheteur, market cap) ;
//   - creator_tokens : résumé par token à la fin du suivi.
// Les échanges viennent de la connexion PumpPortal du collecteur (subscribeTokenTrade), pendant watchMin minutes.
import { log } from '../lib/logger.js';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class CreatorWatch {
  constructor(db, stream, config) {
    this.C = { watchMin: 10, retentionDays: 14, maxWatched: 50, ...config };
    this.creators = new Set(this.C.creators ?? []);
    this.stream = stream;
    this.trades = db.collection('creator_trades');
    this.tokens = db.collection('creator_tokens');
    this.watched = new Map(); // mint -> état du suivi
    this.buffer = [];
    this.timer = null;
    this.stats = { tokens: 0, trades: 0, skipped: 0, errors: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('creator_trades').createIndexes([{ key: { mint: 1, ms: 1 } }, { key: { expireAt: 1 }, expireAfterSeconds: 0 }]);
    await db.collection('creator_tokens').createIndexes([{ key: { creator: 1, createdAt: -1 } }, { key: { expireAt: 1 }, expireAfterSeconds: 0 }]);
  }

  start() {
    this.timer = setInterval(() => this.flush(), 5000);
    log.info(`Suivi des créateurs : ${this.creators.size} créateur(s) suivi(s) seconde par seconde pendant ${this.C.watchMin} min par token`);
  }

  async stop() {
    clearInterval(this.timer);
    for (const mint of [...this.watched.keys()]) await this.#end(mint);
    await this.flush();
  }

  // Création reçue de PumpPortal.
  onToken(msg, now = Date.now()) {
    const creator = msg.traderPublicKey;
    if (!this.creators.has(creator) || this.watched.has(msg.mint)) return;
    if (this.watched.size >= this.C.maxWatched) { this.stats.skipped++; return; }
    const w = {
      mint: msg.mint, creator, start: now, createdAt: new Date(now),
      mcSol0: num(msg.marketCapSol), devSol: num(msg.solAmount), name: String(msg.name ?? ''), symbol: String(msg.symbol ?? ''),
      n: 0, buys: 0, sells: 0, buySol: 0, sellSol: 0, traders: new Set(), creatorTrades: 0,
      firstMs: null, lastMs: null, maxMc: num(msg.marketCapSol) ?? 0, maxMs: 0,
    };
    this.watched.set(msg.mint, w);
    this.stats.tokens++;
    this.stream.subscribeTrades([msg.mint]);
    w.endTimer = setTimeout(() => this.#end(msg.mint).catch((e) => { this.stats.errors++; log.warn(`Suivi des créateurs : ${e.message}`); }), this.C.watchMin * 60_000);
  }

  // Échange reçu (achat ou vente) d'un token suivi.
  onTrade(msg, now = Date.now()) {
    const w = this.watched.get(msg.mint);
    if (!w) return;
    const ms = now - w.start;
    const side = msg.txType;
    const sol = num(msg.solAmount) ?? 0;
    const mc = num(msg.marketCapSol);
    w.n++;
    if (side === 'buy') { w.buys++; w.buySol += sol; } else { w.sells++; w.sellSol += sol; }
    if (msg.traderPublicKey) w.traders.add(msg.traderPublicKey);
    if (msg.traderPublicKey === w.creator) w.creatorTrades++;
    w.firstMs ??= ms;
    w.lastMs = ms;
    if (mc != null && mc > w.maxMc) { w.maxMc = mc; w.maxMs = ms; }
    this.buffer.push({
      mint: w.mint, creator: w.creator, ms, at: new Date(now), side, sol, tokens: num(msg.tokenAmount),
      trader: msg.traderPublicKey ?? null, byCreator: msg.traderPublicKey === w.creator, mcSol: mc,
      vSol: num(msg.vSolInBondingCurve), vTokens: num(msg.vTokensInBondingCurve), sig: msg.signature ?? null, pool: msg.pool ?? null,
      expireAt: new Date(now + this.C.retentionDays * 86_400_000),
    });
    this.stats.trades++;
  }

  async #end(mint) {
    const w = this.watched.get(mint);
    if (!w) return;
    clearTimeout(w.endTimer);
    this.watched.delete(mint);
    this.stream.unsubscribeTrades([mint]);
    const { endTimer, traders, start, ...rest } = w;
    await this.tokens.updateOne({ _id: mint }, { $set: {
      ...rest, traders: traders.size, watchMin: this.C.watchMin, maxX: w.mcSol0 ? w.maxMc / w.mcSol0 : null,
      expireAt: new Date(start + this.C.retentionDays * 86_400_000),
    } }, { upsert: true });
  }

  async flush() {
    if (!this.buffer.length) return;
    const docs = this.buffer.splice(0);
    try { await this.trades.insertMany(docs, { ordered: false }); } catch (e) { this.stats.errors++; log.warn(`Suivi des créateurs (échanges) : ${e.message}`); }
  }
}
