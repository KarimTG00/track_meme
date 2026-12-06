// Récupère les métadonnées IPFS d'un token (description, image, liens) avec file d'attente,
// limite de concurrence, passerelles de secours et nouvelles tentatives.
import { config } from '../config.js';
import { keywords } from '../lib/normalize.js';

const cfg = config.metadata;

function candidateUrls(uri) {
  if (!uri) return [];
  const cid = uri.match(/\/ipfs\/([^/?#]+)/)?.[1] ?? (uri.startsWith('ipfs://') ? uri.slice(7) : null);
  const urls = uri.startsWith('http') ? [uri] : [];
  if (cid) for (const g of cfg.fallbackGateways) urls.push(g + cid);
  return [...new Set(urls)];
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(cfg.timeoutMs), headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const str = (v, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// Une tentative sur toutes les passerelles. Renvoie les champs à enregistrer, ou lève une erreur.
async function fetchOnce(uri) {
  let lastErr = new Error('aucune URL de métadonnées');
  for (const url of candidateUrls(uri)) {
    try {
      const m = await fetchJson(url);
      return {
        description: str(m.description, 1000),
        image: str(m.image),
        twitter: str(m.twitter ?? m.extensions?.twitter),
        telegram: str(m.telegram ?? m.extensions?.telegram),
        website: str(m.website ?? m.extensions?.website),
        gateway: new URL(url).host,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export class MetadataFetcher {
  constructor(store) {
    this.store = store;
    this.queue = [];
    this.active = 0;
    this.waiting = 0; // tokens en attente d'une nouvelle tentative
    this.stats = { ok: 0, failed: 0, retries: 0 };
  }

  get pending() { return this.queue.length + this.active + this.waiting; }

  push(token) {
    this.queue.push(token);
    this.#pump();
  }

  #pump() {
    while (this.active < cfg.concurrency && this.queue.length) {
      const token = this.queue.shift();
      this.active++;
      this.#process(token).finally(() => { this.active--; this.#pump(); });
    }
  }

  // Une tentative par passage : en cas d'échec le token est remis en file plus tard,
  // sans bloquer une place de concurrence pendant l'attente.
  async #process(token) {
    const attempt = token.attempt ?? 0;
    try {
      const metadata = await fetchOnce(token.uri);
      await this.store.updateToken(token.mint, {
        metadata: { ...metadata, fetchedAt: new Date() },
        metadataStatus: 'ok',
        descWords: keywords(metadata.description),
      });
      this.stats.ok++;
      this.onDone?.(token.mint, metadata.description ?? null);
    } catch (err) {
      if (attempt >= cfg.retryDelaysMs.length) {
        await this.store.updateToken(token.mint, { metadataStatus: 'failed', metadataError: String(err.message).slice(0, 200) });
        this.stats.failed++;
        this.onDone?.(token.mint, null);
        return;
      }
      this.stats.retries++;
      this.waiting++;
      setTimeout(() => { this.waiting--; this.push({ ...token, attempt: attempt + 1 }); }, cfg.retryDelaysMs[attempt]);
    }
  }
}
