import { config } from '../config.js';
import { log } from '../lib/logger.js';

const ttlDate = (from = new Date()) => new Date(from.getTime() + config.tokens.ttlHours * 3600_000);

// Stockage MongoDB des tokens.
export class MongoTokenStore {
  constructor(db) {
    this.tokens = db.collection('tokens');
    this.gaps = db.collection('collector_gaps');
  }

  // Renvoie true si le token est nouveau, false si déjà connu (doublon après reconnexion).
  async insertToken(doc) {
    try {
      await this.tokens.insertOne({ ...doc, expireAt: ttlDate(doc.createdAt) });
      return true;
    } catch (err) {
      if (err.code === 11000) return false;
      throw err;
    }
  }

  async updateToken(mint, fields) {
    await this.tokens.updateOne({ mint }, { $set: fields });
  }

  async recordGap(from, to) {
    await this.gaps.insertOne({ from, to, durationMs: to - from });
  }

  // Après un redémarrage : tokens récents dont les métadonnées n'ont pas été récupérées.
  async pendingMetadata(limit = 500) {
    return this.tokens
      .find({ metadataStatus: 'pending', createdAt: { $gt: new Date(Date.now() - 3600_000) } }, { projection: { mint: 1, uri: 1, name: 1, symbol: 1 } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .toArray();
  }
}

// Sans base : affiche les tokens dans la console (npm run collect:dry).
export class DryRunStore {
  constructor() { this.seen = new Set(); }
  async insertToken(doc) {
    if (this.seen.has(doc.mint)) return false;
    this.seen.add(doc.mint);
    log.info(`[dry] nouveau $${doc.symbol} « ${doc.name} »  mots=[${doc.words.join(', ')}]  dev=${doc.initialBuySol?.toFixed?.(2)} SOL`);
    return true;
  }
  async updateToken(mint, fields) {
    if (fields.metadataStatus === 'ok') {
      const m = fields.metadata;
      const links = ['twitter', 'telegram', 'website'].filter((k) => m[k]).join(',') || 'aucun lien';
      log.info(`[dry] métadonnées ${mint.slice(0, 6)}… via ${m.gateway} : « ${(m.description || '').slice(0, 60)} » (${links})`);
    }
  }
  async recordGap(from, to) { log.warn(`[dry] trou de collecte de ${Math.round((to - from) / 1000)} s`); }
  async pendingMetadata() { return []; }
}
