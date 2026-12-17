// Interface web du paper trading : API JSON + page React (web/dist, construite par `npm run build`).
// Actions possibles : vendre une position (POST /api/sell), papier ou réelle ; activer ou couper la vente automatique
// du réel à son objectif (POST /api/takeprofit) et le rachat du réel après une vente sur silence (POST /api/reentry).
// Protégée par mot de passe (WEB_PASSWORD, authentification HTTP Basic). Sans WEB_PASSWORD, le serveur ne démarre pas.
// Bilan du trading pump.fun des créateurs suivis : GET /api/pump (papier et réel), vente d'une position réelle par /api/sell (kind pump),
// nombre de positions réelles simultanées par POST /api/pump/maxopen.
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

const code = (t) => String(t.config ?? '').slice(0, 8).toLowerCase(); // code court de l'usine

// Champs envoyés pour une position (la courbe seulement sur demande, elle peut être longue).
const view = (t, withSeries = false) => {
  const o = {
    id: t._id, strategy: t.strategy, variant: t.variant ?? t.strategy, rules: t.rules ?? null, mint: t.mint, factory: String(t.config ?? '').slice(0, 8).toLowerCase(), status: t.status,
    stakeSol: t.stakeSol, signalAt: t.signalAt, openedAt: t.openedAt ?? null, closedAt: t.closedAt ?? null,
    entryPhase: t.entryPhase ?? null, phase: t.phase ?? t.entryPhase ?? null, lastPct: t.lastPct ?? null, peakPct: t.peakPct ?? null,
    pnlPct: t.pnlPct ?? null, pnlSol: t.pnlSol ?? null, rug: t.rug ?? (t.status === 'closed' && t.solOut === 0), sells: t.sells ?? [], realizedSol: t.realizedSol ?? 0, leftPct: t.tokens ? Math.round(((t.tokensLeft ?? t.tokens) / t.tokens) * 100) : 100, holdMin: t.holdMin ?? null, exitReason: t.exitReason ?? null, silence: t.silence ?? null, reentries: t.reentries ?? 0, reentryMax: t.rules?.reentry?.max ?? null,
  };
  if (withSeries) o.series = t.series ?? [];
  else o.spark = (t.series ?? []).slice(-150).map((p) => p.p);
  return o;
};

// Position réelle, mêmes champs que le papier.
const viewReal = (t) => ({
  id: t._id, kind: 'real', mint: t._id, factory: String(t.config ?? '').slice(0, 8).toLowerCase(), status: t.status, stakeSol: t.stakeSol, openedAt: t.openedAt ?? null, closedAt: t.closedAt ?? null,
  lastPct: t.lastPct ?? null, peakPct: t.peakPct ?? null, pnlPct: t.pnlPct ?? null, pnlSol: t.pnlSol ?? null, rug: !!t.rug, sellMs: t.sellMs ?? null, exitReason: t.exitReason ?? null, holdMin: t.holdMin ?? null, reentries: t.reentries ?? 0,
  sells: t.sells ?? [], realizedSol: (t.sells ?? []).reduce((a, x) => a + (x.sol ?? 0), 0), leftPct: Number(t.tokens) ? Math.round((Number(t.tokensLeft ?? t.tokens) / Number(t.tokens)) * 100) : 100, spark: (t.spark ?? []).slice(-150),
});

// Trade pump.fun (papier ou réel), champs utiles à l'interface.
const viewPump = (t) => ({
  id: t._id, mode: t.mode, mint: t.mint, status: t.status, stakeSol: t.stakeSol, createdAt: t.createdAt ?? null, openedAt: t.openedAt ?? null, closedAt: t.closedAt ?? null,
  pnlSol: t.pnlSol ?? null, pnlPct: t.pnlPct ?? null, holdMs: t.holdMs ?? null, buyMs: t.buyMs ?? null, entryDelayMs: t.entryDelayMs ?? null, exitReason: t.exitReason ?? null,
  takeProfit: !!t.takeProfit || /atteint/.test(t.exitReason ?? ''), failedBuy: !!t.failedBuy, sellFailed: !!t.sellFailed,
});

export class WebServer {
  constructor({ paper, real = null, pump = null, password = process.env.WEB_PASSWORD, port = Number(process.env.PORT) || 8080 } = {}) {
    this.paper = paper;
    this.real = real;
    this.pump = pump;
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
    if (url.pathname === '/api/sell') return this.sell(req, res);
    if (url.pathname === '/api/takeprofit') return this.toggle(req, res, (on) => this.real.setTakeProfit(on));
    if (url.pathname === '/api/reentry') return this.toggle(req, res, (on) => this.real.setReentry(on));
    if (url.pathname === '/api/pump/maxopen') return this.pumpMaxOpen(req, res);
    if (url.pathname.startsWith('/api/')) return this.api(url, res);
    return this.static(url, res);
  }

  // Vente demandée depuis l'interface. L'en-tête x-track-meme empêche un autre site d'envoyer la demande à la place de
  // l'utilisateur (le navigateur joint tout seul le mot de passe, mais pas cet en-tête sans l'accord du serveur).
  async sell(req, res) {
    if (req.method !== 'POST' || req.headers['x-track-meme'] !== '1') return json(res, 405, { error: 'demande refusée' });
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 1000) return json(res, 413, { error: 'demande trop longue' }); }
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'demande illisible' }); }
    const target = body?.kind === 'real' ? this.real : body?.kind === 'paper' ? this.paper : body?.kind === 'pump' ? this.pump : null;
    if (!target || typeof body.id !== 'string') return json(res, 400, { error: 'position inconnue' });
    const r = await target.sellNow(body.id);
    return json(res, r.error ? 409 : 200, r);
  }

  // Réglage du réel activé ou coupé (objectif, rachat). Même protection que la vente : POST avec l'en-tête x-track-meme.
  async toggle(req, res, apply) {
    if (req.method !== 'POST' || req.headers['x-track-meme'] !== '1') return json(res, 405, { error: 'demande refusée' });
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 200) return json(res, 413, { error: 'demande trop longue' }); }
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'demande illisible' }); }
    if (!this.real || typeof body?.on !== 'boolean') return json(res, 400, { error: 'demande invalide' });
    const r = await apply(body.on);
    return json(res, r.error ? 409 : 200, r);
  }

  // Nombre de positions pump réelles simultanées. Même protection que la vente : POST avec l'en-tête x-track-meme.
  async pumpMaxOpen(req, res) {
    if (req.method !== 'POST' || req.headers['x-track-meme'] !== '1') return json(res, 405, { error: 'demande refusée' });
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 200) return json(res, 413, { error: 'demande trop longue' }); }
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'demande illisible' }); }
    if (!this.pump) return json(res, 400, { error: 'trading pump désactivé' });
    const r = await this.pump.setMaxOpen(body?.n);
    return json(res, r.error ? 409 : 200, r);
  }

  async api(url, res) {
    if (url.pathname === '/api/pump') return this.pumpApi(url, res);
    const p = this.paper;
    if (!p) return json(res, 503, { error: 'paper trading désactivé' });
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const since = new Date(Date.now() - days * 86400_000);
    const active = p.C.variants.map((v) => v.id);
    if (url.pathname === '/api/state') {
      // Positions en cours (mémoire, temps réel) + réglages.
      const C = p.C;
      return json(res, 200, {
        now: Date.now(), config: { stakeSol: C.stakeSol, maxHoldMin: C.maxHoldMin, tickSec: C.tickSec, variants: C.variants.map(({ factories, id, label, entry, takeProfitPct, stopLossPct, ladder, noGradMin, trailFrom, trail, silenceMs, execSec, entryDelaySec, ladderEvery, capital }) => ({ factories, ladderEvery, capital, id, label, entry, takeProfitPct, stopLossPct, ladder, noGradMin, trailFrom, trail, silenceMs, execSec, entryDelaySec })) },
        open: [...p.open.values()].map((t) => ({ ...view(t), label: p.variantLabel(t.variant ?? t.strategy) })), // label : position d'une variante archivée pas encore finie
        real: this.real ? { ready: !!this.real.wallet, on: this.real.on, takeProfitOn: this.real.takeProfitOn, takeProfitPct: this.real.C.takeProfitPct ?? null, reentryOn: this.real.reentryOn, reentryMax: this.real.C.reentry?.max ?? null, money: this.real.money, open: [...this.real.open.values()].map(viewReal), recent: this.real.recent.map(viewReal) } : null,
      });
    }
    if (url.pathname === '/api/history') {
      // Tous les trades de la période, champs utiles aux totaux et au graphique seulement (variantes actives).
      const docs = await p.trades.find({ status: 'closed', variant: { $in: active }, closedAt: { $gte: since } }, { projection: { variant: 1, config: 1, openedAt: 1, closedAt: 1, pnlSol: 1, stakeSol: 1, rug: 1 } }).sort({ closedAt: -1 }).limit(5000).toArray();
      return json(res, 200, { days, trades: docs.map((t) => ({ id: t._id, variant: t.variant, factory: code(t), openedAt: t.openedAt ?? null, closedAt: t.closedAt, pnlSol: t.pnlSol, stakeSol: t.stakeSol, rug: !!t.rug })) });
    }
    if (url.pathname === '/api/trades') {
      // Lignes de l'historique, des plus récentes aux plus anciennes, par pages (limit = nombre de lignes affichées).
      const q = url.searchParams;
      const limit = Math.min(5000, Math.max(1, Math.floor(Number(q.get('limit'))) || 20));
      const filter = { status: 'closed', variant: { $in: active.includes(q.get('variant')) ? [q.get('variant')] : active }, closedAt: { $gte: since } };
      if (/^[a-z0-9]{8}$/.test(q.get('factory') ?? '')) filter.config = new RegExp(`^${q.get('factory')}`, 'i');
      const docs = await p.trades.find(filter, { projection: { series: 0 } }).sort({ closedAt: -1 }).limit(limit + 1).toArray();
      return json(res, 200, { more: docs.length > limit, trades: docs.slice(0, limit).map((t) => view(t)) });
    }
    const m = url.pathname.match(/^\/api\/trade\/(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const t = p.open.get(id) ?? await p.trades.findOne({ _id: id });
      return t ? json(res, 200, view(t, true)) : json(res, 404, { error: 'position introuvable' });
    }
    return json(res, 404, { error: 'inconnu' });
  }

  // Trades pump.fun de la période (papier et réel) et positions réelles en cours.
  async pumpApi(url, res) {
    const q = this.pump;
    if (!q) return json(res, 200, { enabled: false });
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 1));
    const docs = await q.trades.find({ status: 'closed', closedAt: { $gte: new Date(Date.now() - days * 86400_000) } }, { projection: { txs: 0, p: 0 } }).sort({ closedAt: -1 }).limit(5000).toArray();
    const C = q.C;
    return json(res, 200, {
      enabled: true, days, now: Date.now(), creators: [...q.creators],
      config: { takeProfitX: C.takeProfitX, maxHoldSec: C.maxHoldSec, stakeSol: C.stakeSol, paperLatencyMs: C.paperLatencyMs, maxOpen: q.maxOpen, maxOpenLimit: C.maxOpenLimit ?? 10, maxDailyLossSol: C.maxDailyLossSol, tipLamports: C.sender?.tipLamports ?? 0 },
      real: { ready: !!q.wallet, on: q.on, stakeSol: q.stakeSol },
      open: [...q.open.values()].map(viewPump),
      trades: docs.filter((t) => !t.interrupted).map(viewPump),
    });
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
