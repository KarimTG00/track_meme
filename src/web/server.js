// Interface web du paper trading : API JSON + page React (web/dist, construite par `npm run build`).
// Protégée par mot de passe (WEB_PASSWORD, authentification HTTP Basic). Sans WEB_PASSWORD, le serveur ne démarre pas.
// Railway fournit PORT ; il faut générer un domaine public dans Railway (Settings → Networking) pour y accéder.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../lib/logger.js';

const DIST = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };

// Champs envoyés pour une position (la courbe seulement sur demande, elle peut être longue).
const view = (t, withSeries = false) => {
  const o = {
    id: t._id, strategy: t.strategy, variant: t.variant ?? t.strategy, rules: t.rules ?? null, mint: t.mint, factory: String(t.config ?? '').slice(0, 8).toLowerCase(), status: t.status,
    stakeSol: t.stakeSol, signalAt: t.signalAt, openedAt: t.openedAt ?? null, closedAt: t.closedAt ?? null,
    entryPhase: t.entryPhase ?? null, phase: t.phase ?? t.entryPhase ?? null, lastPct: t.lastPct ?? null, peakPct: t.peakPct ?? null,
    pnlPct: t.pnlPct ?? null, pnlSol: t.pnlSol ?? null, rug: t.rug ?? (t.status === 'closed' && t.solOut === 0), sells: t.sells ?? [], realizedSol: t.realizedSol ?? 0, leftPct: t.tokens ? Math.round(((t.tokensLeft ?? t.tokens) / t.tokens) * 100) : 100, holdMin: t.holdMin ?? null, exitReason: t.exitReason ?? null, silence: t.silence ?? null,
  };
  if (withSeries) o.series = t.series ?? [];
  else o.spark = (t.series ?? []).slice(-150).map((p) => p.p);
  return o;
};

export class WebServer {
  constructor({ paper, password = process.env.WEB_PASSWORD, port = Number(process.env.PORT) || 8080 } = {}) {
    this.paper = paper;
    this.password = password;
    this.port = port;
  }

  start() {
    if (!this.password) { log.warn('Interface web : WEB_PASSWORD absent, interface désactivée'); return false; }
    this.server = createServer((req, res) => this.handle(req, res).catch((e) => { log.warn(`Interface web : ${e.message}`); json(res, 500, { error: 'erreur interne' }); }));
    this.server.listen(this.port, () => log.info(`Interface web sur le port ${this.port}`));
    return true;
  }

  stop() { this.server?.close(); }

  #authorized(req) {
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Basic ')) return false;
    const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
    return same(pass, this.password);
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    if (!this.#authorized(req)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="track_meme", charset="UTF-8"' });
      return res.end('Mot de passe requis');
    }
    if (url.pathname.startsWith('/api/')) return this.api(url, res);
    return this.static(url, res);
  }

  async api(url, res) {
    const p = this.paper;
    if (!p) return json(res, 503, { error: 'paper trading désactivé' });
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const since = new Date(Date.now() - days * 86400_000);
    if (url.pathname === '/api/state') {
      // Positions en cours (mémoire, temps réel) + réglages.
      const C = p.C;
      return json(res, 200, {
        now: Date.now(), config: { stakeSol: C.stakeSol, maxHoldMin: C.maxHoldMin, tickSec: C.tickSec, variants: C.variants.map(({ id, label, entry, takeProfitPct, stopLossPct, ladder, noGradMin, trailFrom, trail, silenceMs, execSec, entryDelaySec }) => ({ id, label, entry, takeProfitPct, stopLossPct, ladder, noGradMin, trailFrom, trail, silenceMs, execSec, entryDelaySec })) },
        open: [...p.open.values()].map((t) => view(t)),
      });
    }
    if (url.pathname === '/api/history') {
      const docs = await p.trades.find({ status: 'closed', closedAt: { $gte: since } }, { projection: { series: 0 } }).sort({ closedAt: -1 }).limit(2000).toArray();
      return json(res, 200, { days, trades: docs.map((t) => view(t)) });
    }
    const m = url.pathname.match(/^\/api\/trade\/(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const t = p.open.get(id) ?? await p.trades.findOne({ _id: id });
      return t ? json(res, 200, view(t, true)) : json(res, 404, { error: 'position introuvable' });
    }
    return json(res, 404, { error: 'inconnu' });
  }

  async static(url, res) {
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    if (!path || path.includes('..')) path = 'index.html';
    let body;
    try { body = await readFile(join(DIST, path)); } catch {
      try { body = await readFile(join(DIST, 'index.html')); path = 'index.html'; } catch {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Interface non construite : lancer `npm run build`.');
      }
    }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': path === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable' });
    res.end(body);
  }
}
