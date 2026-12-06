// Assemble le flux PumpPortal, le stockage et la récupération des métadonnées.
import { PumpPortalStream } from './pumpportal.js';
import { MetadataFetcher } from './metadata.js';
import { deLeet, keywords, normalizeSymbol, normalizeSymbolLeet, normalizeText } from '../lib/normalize.js';
import { EventEmitter } from 'node:events';
import { log } from '../lib/logger.js';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function toTokenDoc(msg, receivedAt = new Date()) {
  return {
    mint: msg.mint,
    symbol: String(msg.symbol ?? '').slice(0, 50),
    name: String(msg.name ?? '').slice(0, 200),
    symbolNorm: normalizeSymbol(msg.symbol),
    symbolLeet: normalizeSymbolLeet(msg.symbol),
    nameNorm: normalizeText(msg.name),
    // Mots du nom et du ticker, plus leur version « dé-leet » (B1GGIE -> biggie).
    words: keywords(msg.name, msg.symbol, deLeet(msg.name), deLeet(msg.symbol)),
    creator: msg.traderPublicKey ?? null,
    signature: msg.signature ?? null,
    uri: msg.uri ?? null,
    pool: msg.pool ?? null,
    initialBuySol: num(msg.solAmount),
    // Nombre de tokens achetés par le créateur à la création (offre pump.fun : 1 milliard).
    initialBuy: num(msg.initialBuy),
    bondingCurveKey: msg.bondingCurveKey ?? null,
    marketCapSol: num(msg.marketCapSol),
    isMayhemMode: Boolean(msg.is_mayhem_mode),
    createdAt: receivedAt,
    // 'none' : le créateur n'a fourni aucune métadonnée (distinct d'un échec de récupération).
    metadataStatus: msg.uri ? 'pending' : 'none',
  };
}

// Événement 'inserted' (doc) : nouveau token enregistré (utilisé par le matching, étape 4).
// Événement 'described' ({ mint, description }) : métadonnées reçues (description null si absente ou en échec).
export class TokenCollector extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.stream = new PumpPortalStream();
    this.metadata = new MetadataFetcher(store);
    this.metadata.onDone = (mint, description) => this.emit('described', { mint, description });
    this.stats = { received: 0, inserted: 0, duplicates: 0, errors: 0, gaps: 0 };
  }

  async start() {
    // Reprend les métadonnées restées en attente lors d'un arrêt précédent.
    for (const t of await this.store.pendingMetadata()) this.metadata.push(t);

    this.stream.on('token', (msg) => this.#onToken(msg));
    this.stream.on('gap', ({ from, to }) => {
      this.stats.gaps++;
      log.warn(`Trou de collecte : ${Math.round((to - from) / 1000)} s sans connexion`);
      this.store.recordGap(from, to).catch((err) => log.error('recordGap', err.message));
    });
    this.stream.start();
  }

  stop() { this.stream.stop(); }

  async #onToken(msg) {
    this.stats.received++;
    try {
      const doc = toTokenDoc(msg);
      if (await this.store.insertToken(doc)) {
        this.stats.inserted++;
        if (doc.uri) this.metadata.push({ mint: doc.mint, uri: doc.uri });
        this.emit('inserted', doc);
      } else {
        this.stats.duplicates++;
      }
    } catch (err) {
      this.stats.errors++;
      log.error('Enregistrement du token', msg.mint, err.message);
    }
  }
}
