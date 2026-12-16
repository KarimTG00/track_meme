// Paper trading sur les usines à tokens suivies : positions simulées sur les vrais prix on-chain, sans argent.
// Plusieurs variantes en parallèle sur chaque token (config/trading.json, paper.variants) : entrée à la création
// (alerte 🏭, sur la courbe) ou à la graduation (alerte 🎓, pool final), et règles de sortie propres à chaque variante :
// ventes par paliers (une part de la position à chaque niveau de gain), stop suiveur sur le reste, pas de graduation
// après N min ; objectif et stop fixes en option ; sinon durée maximale, ou pool vidé par l'usine (le reste est perdu).
// Exécution réaliste : l'ordre est rempli au relevé suivant le signal (délai de réaction), avec l'impact de prix
// d'un pool à produit constant (SOL du pool), des frais par opération et des frais réseau.
// Variantes « silence » (silenceMs) : la flotte de portefeuilles de l'usine cesse d'échanger quelques secondes avant le
// retrait de la liquidité. Le pool est écouté en direct (poolfeed.js) ; après silenceMs sans échange, vente remplie
// execSec plus tard (durée simulée d'une vraie transaction), au prix de ce moment.
// Rachat (reentry, variante silence-rachat) : après une vente sur silence, si la flotte reprend (reentry.swaps échanges)
// et que le pool a gardé son SOL (reentry.minPoolRatio), la somme de la vente est rachetée ; reentry.max rachats au plus.
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';
import { decodePool, decodeDamm, tokenAmount, priceOf } from './watch.js';
import { PoolFeed } from './poolfeed.js';
import { capitalOf } from './capital.js';

export const tradingConfig = JSON.parse(readFileSync(new URL('../../config/trading.json', import.meta.url), 'utf8'));
const P = tradingConfig.paper;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1)} %`;
const sol = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(4)} SOL`;
const round = (x) => Math.round(x * 100) / 100;
const LABEL = { creation: 'création +20 / −15 (ancienne règle)', graduation: 'graduation +20 / −15 (ancienne règle)' };
// Règle des positions ouvertes avant les variantes (aucune règle enregistrée sur le trade).
const LEGACY = { takeProfitPct: 20, stopLossPct: 15, ladder: [], noGradMin: null, trailFrom: null, trail: null };
// Variante d'un trade (les trades d'avant les variantes ont l'identifiant de leur entrée : creation / graduation).
const variantOf = (t) => t.variant ?? t.strategy;
// Paliers réguliers (ladderEvery : { pct, sell }) : sell de la position de départ vendu tous les pct % de hausse, jusqu'à épuisement.
export const ladderFrom = (e) => (e ? Array.from({ length: Math.ceil(1 / e.sell - 1e-9) }, (_, i) => ({ at: e.pct * (i + 1), sell: e.sell })) : []);
// Règles d'une variante, gardées sur le trade (un redémarrage ou un changement de config ne change pas une position ouverte).
const rulesOf = (v) => ({ takeProfitPct: v.takeProfitPct ?? null, stopLossPct: v.stopLossPct ?? null, ladder: v.ladder ?? ladderFrom(v.ladderEvery), ...(v.ladderEvery ? { ladderEvery: v.ladderEvery } : {}), noGradMin: v.noGradMin ?? null, trailFrom: v.trailFrom ?? null, trail: v.trail ?? null, ...(v.silenceMs ? { silenceMs: v.silenceMs, execSec: v.execSec ?? 2, entryDelaySec: v.entryDelaySec ?? 0 } : {}), ...(v.reentry ? { reentry: v.reentry } : {}) });
// Texte court des règles (messages Telegram).
export const rulesText = (r) => [
  ...(r.ladderEvery ? [`${Math.round(r.ladderEvery.sell * 100)} % vendus tous les ${pct(r.ladderEvery.pct)}`] : (r.ladder ?? []).map((l) => `${Math.round(l.sell * 100)} % à ${pct(l.at)}`)),
  r.trailFrom != null && `${r.ladder?.length ? 'reste' : 'tout'} vendu si recul de ${r.trail} pts après ${pct(r.trailFrom)}`,
  r.takeProfitPct != null && `objectif ${pct(r.takeProfitPct)}`,
  r.stopLossPct != null && `stop ${pct(-r.stopLossPct)}`,
  r.noGradMin != null && `sortie sans graduation après ${r.noGradMin} min`,
  r.silenceMs && `achat ${r.entryDelaySec} s après la graduation, vente après ${(r.silenceMs / 1000).toFixed(1).replace('.', ',')} s sans échange, ordres remplis en ${r.execSec} s`,
  r.reentry && `rachat si la flotte reprend (${r.reentry.max} fois au plus)`,
].filter(Boolean).join(' · ');

// Produit constant : SOL reçu en vendant pour une valeur v (au prix affiché) dans un pool de R SOL, et l'inverse à l'achat.
export const buyTokens = (spendSol, price, R) => (spendSol / price) * (R / (R + spendSol));
export const sellSol = (tokens, price, R) => { const v = tokens * price; return (R * v) / (R + v); };

const isSilence = (t) => !!t.rules?.silenceMs;
const ENTRY_WAIT_MS = 60_000; // attente maximale d'un échange pour acheter (pool déjà silencieux : pas d'achat)
const AFTER_MS = 60_000; // écoute gardée après la dernière vente, pour savoir si le retrait a suivi le silence
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

export class PaperTrader {
  constructor(db, watch, { telegram = null, collection = 'paper_trades', config = P, feed = null } = {}) {
    this.trades = db.collection(collection);
    this.watch = watch;
    this.telegram = telegram;
    this.C = config;
    this.open = new Map(); // _id -> position ouverte ou en attente
    this.stats = { opened: 0, closed: 0, errors: 0 };
    this.feed = feed ?? (watch?.wsUrl ? new PoolFeed({ url: watch.wsUrl }) : null);
    if (this.feed) this.feed.onUpdate = (address, s, swap) => this.onPool(address, s, swap);
    this.reserved = new Set(); // variantes à un seul trade à la fois : achat en préparation
    this.pools = new Map(); // pool écouté -> { trades, orders, timer, idle, deadAt }
  }

  static async ensureIndexes(db, collection = 'paper_trades') {
    await db.collection(collection).createIndexes([{ key: { status: 1 } }, { key: { openedAt: -1 } }]);
  }

  async start() {
    for (const t of await this.trades.find({ status: { $in: ['pending', 'open', 'closing', 'out'] } }).toArray()) {
      this.open.set(t._id, t);
      if (isSilence(t)) this.#listen(t);
    }
    this.timer = setInterval(() => this.tick().catch((e) => { this.stats.errors++; log.warn(`Papier : relevé en échec (${e.message})`); }), this.C.tickSec * 1000);
    log.info(`Papier : ${this.open.size} position(s) reprise(s), variantes ${this.C.variants.map((v) => v.id).join(', ')}`);
  }

  stop() {
    clearInterval(this.timer);
    for (const g of this.pools.values()) { clearTimeout(g.timer); clearTimeout(g.idle); for (const x of g.orders) clearTimeout(x); }
    this.pools.clear();
    this.feed?.stop();
  }

  // Signal de l'observation des usines (usine suivie) : 'creation' ou 'graduation'.
  // Une position par variante dont l'entrée correspond au signal.
  async onSignal(kind, c, now = Date.now()) {
    if (!this.C.enabled) return [];
    const out = [];
    for (const v of this.C.variants.filter((x) => x.entry === kind)) {
      // Usine non suivie : seulement si la variante la cite. c.root : usine d'origine d'une nouvelle config.
      if (v.factories ? !v.factories.some((f) => f === c.config.slice(0, 8).toLowerCase() || f === c.root) : c.followed === false) continue;
      if (v.silenceMs && (!this.feed || !c.dammPool)) continue;
      const _id = `${v.id}:${c._id}`;
      if (this.open.has(_id) || await this.trades.findOne({ _id }, { projection: { _id: 1 } })) continue;
      // Capital réinvesti : un seul trade à la fois, la mise dépend des trades précédents.
      let stakeSol = this.C.stakeSol;
      if (v.capital) {
        const busy = () => [...this.open.values()].some((x) => variantOf(x) === v.id);
        if (this.reserved.has(v.id) || busy()) continue;
        this.reserved.add(v.id);
        try { stakeSol = (await this.capital(v)).capital; } catch (e) { this.reserved.delete(v.id); throw e; }
      }
      // Délai d'entrée propre à une usine (entryDelayByFactory), sinon entryDelaySec.
      const code = c.config.slice(0, 8).toLowerCase();
      const delay = v.entryDelayByFactory?.[code] ?? v.entryDelayByFactory?.[c.root] ?? v.entryDelaySec ?? 0;
      const t = {
        _id, strategy: kind, variant: v.id, rules: { ...rulesOf(v), ...(v.silenceMs ? { entryDelaySec: delay } : {}) }, notify: !!v.notify && c.followed !== false, mint: c._id, config: c.config, pool: c.pool,
        dammPool: c.dammPool ?? null, solVault: c.solVault ?? null, decimals: c.decimals, alertMessageId: c.messageId ?? null,
        signalAt: new Date(now), status: 'pending', stakeSol,
        ...(v.silenceMs ? { buyFrom: new Date(new Date(c.migratedAt ?? now).getTime() + delay * 1000) } : {}),
      };
      try { await this.trades.insertOne(t); this.open.set(_id, t); } finally { this.reserved.delete(v.id); }
      if (isSilence(t)) this.#listen(t);
      out.push(t);
    }
    return out;
  }

  // Capital en jeu, part mise de côté et remises à zéro d'une variante à capital réinvesti.
  async capital(v) {
    return capitalOf(await this.trades.find({ variant: v.id, status: 'closed' }, { projection: { pnlSol: 1, stakeSol: 1, closedAt: 1 } }).toArray(), { ...v.capital, restart: true });
  }

  // Vente demandée par l'utilisateur (bouton de l'interface) : remplie comme les autres, après le délai d'exécution.
  async sellNow(id, now = Date.now()) {
    const t = this.open.get(id);
    if (!t) return { error: 'position déjà terminée' };
    const reason = 'vente demandée dans l\'interface';
    if (t.status === 'pending') { await this.#finish(t, { now, reason: 'achat annulé dans l\'interface', solOut: t.stakeSol, cancelled: true }); return { ok: true, cancelled: true }; }
    if (t.status === 'closing') return { ok: true, already: true };
    if (t.status === 'out') { await this.#finish(t, { now, reason: `${t.exitReason}, puis ${reason} (hors position)`, solOut: t.realizedSol ?? 0 }); return { ok: true }; }
    const ms = (t.rules?.execSec ?? 0) * 1000;
    Object.assign(t, { status: 'closing', exitSignalAt: new Date(now), sellAt: new Date(now + ms), exitReason: reason, partial: null });
    const g = isSilence(t) ? this.pools.get(t.dammPool) : null;
    if (g) this.#order(g, ms, async () => { const m = this.#quoteOf(t); if (m && this.open.has(t._id)) await this.#fillSell(t, m, Date.now()); });
    await this.trades.updateOne({ _id: t._id }, { $set: { status: 'closing', exitSignalAt: t.exitSignalAt, sellAt: t.sellAt, exitReason: reason, partial: null } });
    return { ok: true };
  }

  // Règles de sortie d'une position (anciennes positions sans règles : celles de leur entrée dans la config).
  #rules(t) {
    if (t.rules) return { ...LEGACY, ladder: [], ...t.rules };
    const v = this.#variant(variantOf(t));
    return v ? rulesOf(v) : LEGACY;
  }

  // Variante active ou archivée (plus de nouveaux trades, historique gardé).
  #variant(id) { return [...this.C.variants, ...(this.C.archived ?? [])].find((v) => v.id === id); }

  variantLabel(id) { return this.#variant(id)?.label ?? LABEL[id] ?? id; }

  // Coupure vue par l'observation : relevé immédiat des positions du token (sans attendre le prochain).
  async onCut(c) {
    if ([...this.open.values()].some((t) => t.mint === c._id)) await this.tick().catch(() => {});
  }

  // Prix et SOL du pool où se négocie le token en ce moment (courbe, puis pool final après la graduation).
  async #quotes(list) {
    for (const t of list) {
      const c = this.watch?.active?.get(t.mint);
      if (c?.dammPool && !t.dammPool) { t.dammPool = c.dammPool; t.solVault = c.solVault; }
    }
    const addrs = [...new Set(list.flatMap((t) => (t.dammPool ? [t.dammPool, t.solVault] : [t.pool])))];
    const acc = new Map();
    for (let i = 0; i < addrs.length; i += 100) {
      const chunk = addrs.slice(i, i + 100);
      const r = await this.watch.rpc('getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }]);
      (r?.value ?? []).forEach((v, k) => { if (v) acc.set(chunk[k], Buffer.from(v.data[0], 'base64')); });
    }
    const out = new Map();
    for (const t of list) {
      if (t.dammPool) {
        const pb = acc.get(t.dammPool), vb = acc.get(t.solVault);
        if (!pb || !vb) continue;
        const d = decodeDamm(pb);
        const R = tokenAmount(vb) / 1e9;
        out.set(t._id, { price: priceOf(d.sqrt, t.decimals), R, dead: d.liquidity === 0n || R < this.C.rugPoolSol, phase: 'pool final' });
      } else {
        const b = acc.get(t.pool);
        if (!b) continue;
        const p = decodePool(b);
        if (p.migrated) continue; // graduation en cours : pool final pas encore connu
        out.set(t._id, { price: priceOf(p.sqrt, t.decimals), R: p.quoteSol, dead: p.quoteSol < this.C.rugPoolSol, phase: 'courbe' });
      }
    }
    return out;
  }

  // --- Variantes « silence » : pilotées par l'écoute directe du pool ---
  #listen(t) {
    if (!this.feed) return;
    const g = this.pools.get(t.dammPool) ?? { trades: new Map(), orders: new Set(), timer: null, idle: null, deadAt: null };
    this.pools.set(t.dammPool, g);
    clearTimeout(g.idle);
    g.trades.set(t._id, t);
    this.feed.watch(t.dammPool);
  }

  #quoteOf(t) {
    const s = this.feed?.pools.get(t.dammPool);
    if (!s?.live) return null;
    return { price: priceOf(s.sqrt, t.decimals), R: s.sol, dead: s.liquidity === 0n || s.sol < this.C.rugPoolSol, phase: 'pool final' };
  }

  // Chaque changement du pool écouté.
  onPool(address, s, swap) {
    const g = this.pools.get(address);
    if (!g) return;
    const now = Date.now();
    if (s.liquidity === 0n || s.sol < this.C.rugPoolSol) return this.#poolDead(address, g, s, now);
    if (!swap) return;
    // Échanges repris après un signal : c'était un faux signal (pause de la flotte).
    for (const t of g.trades.values()) {
      if (!t.silence || t.silence.resumed) continue;
      t.silence.resumed = true;
      this.trades.updateOne({ _id: t._id }, { $set: { silence: t.silence } }).catch(() => {});
    }
    // Rachat : la flotte a repris (assez d'échanges) et le pool a gardé son SOL (pas une vente de l'usine).
    for (const t of g.trades.values()) {
      if (t.status !== 'out' || t.ordered) continue;
      t.outSwaps = (t.outSwaps ?? 0) + 1;
      const R = t.rules.reentry;
      if (t.outSwaps < R.swaps || s.sol < t.outPoolSol * R.minPoolRatio) continue;
      t.ordered = true;
      this.#order(g, t.rules.execSec * 1000, async () => {
        const m = this.#quoteOf(t);
        if (t.status !== 'out' || !this.open.has(t._id)) return;
        if (!m || m.dead || m.R < t.outPoolSol * R.minPoolRatio) { t.ordered = false; return; }
        await this.#fillRebuy(t, m, Date.now());
      });
    }
    this.#armSilence(address, g);
    // Achat : au premier échange vu une fois le délai d'entrée passé (le pool est actif), rempli execSec plus tard.
    for (const t of g.trades.values()) {
      if (t.status !== 'pending' || t.ordered || now < new Date(t.buyFrom).getTime()) continue;
      t.ordered = true;
      this.#order(g, t.rules.execSec * 1000, async () => {
        const m = this.#quoteOf(t);
        if (t.status !== 'pending' || !this.open.has(t._id)) return;
        if (!m) { t.ordered = false; return; } // écoute coupée : nouvel essai au prochain échange
        await this.#fillBuy(t, m, Date.now());
      });
    }
  }

  #order(g, ms, fn) {
    const id = setTimeout(() => { g.orders.delete(id); fn().catch((e) => { this.stats.errors++; log.warn(`Papier : ordre en échec (${e.message})`); }); }, ms);
    g.orders.add(id);
  }

  // Une minuterie par pool, relancée à chaque échange : elle sonne à la plus courte des durées de silence des positions.
  #armSilence(address, g) {
    clearTimeout(g.timer);
    const waits = [...g.trades.values()].filter((t) => t.status === 'open' || (t.status === 'pending' && t.ordered)).map((t) => t.rules.silenceMs);
    if (waits.length) g.timer = setTimeout(() => this.#onSilence(address, g), Math.min(...waits));
  }

  #onSilence(address, g) {
    const s = this.feed.pools.get(address);
    const now = Date.now();
    if (!s?.lastSwapAt || g.deadAt) return;
    const quiet = now - s.lastSwapAt;
    const retry = (ms) => { clearTimeout(g.timer); g.timer = setTimeout(() => this.#onSilence(address, g), ms); };
    if (!this.feed.alive(now)) return retry(200); // connexion figée : ce silence ne prouve rien
    let next = null;
    for (const t of g.trades.values()) {
      if (t.status !== 'open' && !(t.status === 'pending' && t.ordered)) continue;
      const left = t.rules.silenceMs - quiet;
      // Achat pas encore rempli : on regarde de nouveau dans un instant.
      if (t.status === 'pending' || left > 0) { next = Math.min(next ?? Infinity, Math.max(50, left)); continue; }
      t.silence = { at: new Date(now), quietMs: quiet, lastSwapAt: new Date(s.lastSwapAt), lastSwapSlot: s.lastSwapSlot, slot: this.feed.slot, leadMs: null };
      Object.assign(t, { status: 'closing', exitSignalAt: new Date(now), sellAt: new Date(now + t.rules.execSec * 1000), exitReason: `plus d'échange depuis ${(quiet / 1000).toFixed(1)} s`, partial: null, silenceExit: true });
      this.trades.updateOne({ _id: t._id }, { $set: { status: 'closing', exitSignalAt: t.exitSignalAt, sellAt: t.sellAt, exitReason: t.exitReason, silence: t.silence, peakPct: t.peakPct } })
        .catch((e) => log.warn(`Papier : signal de silence non enregistré (${e.message})`));
      this.#order(g, t.rules.execSec * 1000, async () => {
        const m = this.#quoteOf(t);
        if (m && this.open.has(t._id)) await this.#fillSell(t, m, Date.now()); // écoute coupée : le relevé prend le relais
      });
    }
    if (next != null) retry(next);
  }

  // Liquidité retirée : pertes des positions encore ouvertes, et avance réelle du silence sur le retrait.
  #poolDead(address, g, s, now) {
    if (g.deadAt) return;
    g.deadAt = now;
    clearTimeout(g.timer);
    const jobs = [];
    for (const t of g.trades.values()) {
      if (t.silence) {
        t.silence.leadMs = now - new Date(t.silence.at).getTime();
        t.silence.deadSlot = s.slot;
        jobs.push(this.trades.updateOne({ _id: t._id }, { $set: { silence: t.silence } }));
      }
      if (!this.open.has(t._id)) continue;
      const m = { price: 0, R: 0, dead: true, phase: 'pool final' };
      jobs.push(t.status === 'pending' ? this.#fillBuy(t, m, now) : t.status === 'closing' ? this.#fillSell(t, m, now) : t.status === 'out' ? this.#finish(t, { now, reason: `${t.exitReason}, pas de rachat (pool vidé ensuite)`, solOut: t.realizedSol ?? 0 }) : this.#check(t, m, now));
    }
    Promise.all(jobs).catch((e) => log.warn(`Papier : fin de pool mal enregistrée (${e.message})`)).finally(() => this.#unlisten(address, g));
  }

  #unlisten(address, g) {
    if (this.pools.get(address) !== g) return;
    clearTimeout(g.timer); clearTimeout(g.idle);
    for (const x of g.orders) clearTimeout(x);
    this.pools.delete(address);
    this.feed.unwatch(address);
  }

  // Plus de position sur ce pool : l'écoute continue un moment pour mesurer l'avance du silence, puis s'arrête.
  #release(t) {
    const g = this.pools.get(t.dammPool);
    if (!g || g.deadAt || [...g.trades.values()].some((x) => this.open.has(x._id))) return;
    clearTimeout(g.idle);
    g.idle = setTimeout(() => this.#unlisten(t.dammPool, g), AFTER_MS);
  }

  // Relevé d'une position « silence » : courbe, durée maximale, et secours si l'écoute directe est coupée.
  async #tickSilence(t, m, now) {
    const live = this.#quoteOf(t);
    if (t.status === 'pending') {
      if (m.dead || now > new Date(t.buyFrom).getTime() + ENTRY_WAIT_MS) return this.#finish(t, { now, reason: m.dead ? 'pool vidé avant l\'achat' : 'aucun échange au moment d\'acheter', solOut: t.stakeSol, cancelled: true });
      return null;
    }
    // Hors position après une vente sur silence : fin si le pool est vidé ou si la flotte ne reprend pas.
    if (t.status === 'out') {
      if (m.dead) return this.#finish(t, { now, reason: `${t.exitReason}, pas de rachat (pool vidé ensuite)`, solOut: t.realizedSol ?? 0 });
      if (now - new Date(t.outAt).getTime() > t.rules.reentry.waitSec * 1000) return this.#finish(t, { now, reason: `${t.exitReason}, pas de reprise de la flotte`, solOut: t.realizedSol ?? 0 });
      return null;
    }
    // Vente en cours : remplie par l'écoute directe ; le relevé ne sert qu'en retard ou si le pool est déjà vidé.
    if (t.status === 'closing') return m.dead || now > new Date(t.sellAt ?? 0).getTime() + 1000 ? this.#fillSell(t, m, now) : null;
    if (t.partial && !m.dead) { await this.#fillPartial(t, live ?? m, now); if (t.status !== 'open') return null; }
    return this.#check(t, m.dead ? m : live ?? m, now);
  }

  async tick(now = Date.now()) {
    if (!this.open.size || this.busy) return;
    this.busy = true;
    try {
      const list = [...this.open.values()];
      const q = await this.#quotes(list);
      for (const t of list) {
        const m = q.get(t._id);
        if (!m || !this.open.has(t._id)) continue;
        if (isSilence(t)) await this.#tickSilence(t, m, now);
        else if (t.status === 'pending') await this.#fillBuy(t, m, now);
        else if (t.status === 'closing') await this.#fillSell(t, m, now);
        else if (t.status === 'open' && t.partial && !m.dead) await this.#fillPartial(t, m, now);
        else if (t.status === 'open') await this.#check(t, m, now);
      }
    } finally {
      this.busy = false;
    }
  }

  async #fillBuy(t, m, now) {
    if (m.dead) return this.#finish(t, { now, reason: 'pool vidé avant l\'achat', solOut: t.stakeSol, cancelled: true });
    const spend = t.stakeSol * (1 - this.C.feePct / 100) - this.C.txCostSol;
    const tokens = buyTokens(spend, m.price, m.R);
    const startPct = (this.#value({ tokens }, m) / t.stakeSol - 1) * 100;
    Object.assign(t, { status: 'open', openedAt: new Date(now), entryPrice: t.stakeSol / tokens, quotePrice: m.price, tokens, tokensLeft: tokens, realizedSol: 0, step: 0, sells: [], entryPhase: m.phase, peakPct: startPct, lastPct: startPct, series: [{ t: now, p: round(startPct), ph: m.phase === 'courbe' ? 'c' : 'f' }], ticks: 0 });
    await this.trades.updateOne({ _id: t._id }, { $set: { status: t.status, openedAt: t.openedAt, entryPrice: t.entryPrice, quotePrice: t.quotePrice, tokens, tokensLeft: tokens, realizedSol: 0, step: 0, sells: [], entryPhase: m.phase, peakPct: startPct, lastPct: startPct, series: t.series } });
    this.stats.opened++;
    log.info(`Papier : achat ${t._id} à ${m.price.toExponential(3)} (${m.phase})`);
    const r = this.#rules(t);
    await this.#send(`📝 <b>Papier · achat (${esc(this.variantLabel(variantOf(t)))})</b> <code>${esc(t.mint)}</code>\n${t.stakeSol} SOL sur ${m.phase === 'courbe' ? 'la courbe' : 'le pool final'} · pool ${m.R.toFixed(1)} SOL · ${esc(rulesText(r))}`, t);
  }

  // Valeur de la position si on vendait maintenant (impact de prix et frais compris), en % de la mise.
  // SOL obtenus en vendant `tokens` maintenant (impact de prix, frais par opération et frais réseau compris).
  #sellValue(tokens, m, costSol = this.C.txCostSol) {
    if (m.dead || tokens <= 0) return 0;
    return Math.max(0, sellSol(tokens, m.price, m.R) * (1 - this.C.feePct / 100) - costSol);
  }

  // Valeur de la position : gains déjà encaissés + ce que rapporterait la vente du reste maintenant.
  #value(t, m) { return (t.realizedSol ?? 0) + this.#sellValue(t.tokensLeft ?? t.tokens, m); }

  // Deux mesures : `p`, la hausse du token pour la position entière achetée (frais compris, comme si rien n'était vendu),
  // qui déclenche paliers, suiveur, objectif et stop et forme la courbe ; `lastPct`, le résultat réel (encaissé + reste).
  async #check(t, m, now) {
    const p = (this.#sellValue(t.tokens, m) / t.stakeSol - 1) * 100;
    t.lastPct = (this.#value(t, m) / t.stakeSol - 1) * 100;
    t.phase = m.phase;
    if (p > t.peakPct) t.peakPct = p;
    (t.series ??= []).push({ t: now, p: m.dead ? -100 : round(p), ph: m.phase === 'courbe' ? 'c' : 'f' });
    if (t.series.length > 1800) t.series.splice(0, t.series.length - 1800);
    if ((t.ticks = (t.ticks ?? 0) + 1) % 5 === 0) await this.trades.updateOne({ _id: t._id }, { $set: { lastPct: t.lastPct, peakPct: t.peakPct, series: t.series } });
    if (!this.open.has(t._id) || t.status !== 'open') return null; // vendue entre-temps (écoute directe)
    let reason = null;
    if (m.dead) return this.#finish(t, { now, reason: (t.sells ?? []).length ? 'pool vidé par l\'usine (rug), reste perdu' : 'pool vidé par l\'usine (rug)', solOut: t.realizedSol ?? 0 });
    const r = this.#rules(t);
    const age = now - new Date(t.openedAt).getTime();
    if (r.takeProfitPct != null && p >= r.takeProfitPct) reason = `objectif ${pct(r.takeProfitPct)} atteint`;
    else if (r.stopLossPct != null && p <= -r.stopLossPct) reason = `stop ${pct(-r.stopLossPct)} touché`;
    else if (r.trailFrom != null && t.peakPct >= r.trailFrom && p <= t.peakPct - r.trail) reason = `recul de ${r.trail} points après ${pct(t.peakPct)}`;
    else if (r.noGradMin != null && m.phase === 'courbe' && age > r.noGradMin * 60_000) reason = `pas de graduation après ${r.noGradMin} min`;
    else if (age > this.C.maxHoldMin * 60_000) reason = `durée maximale (${this.C.maxHoldMin} min)`;
    if (reason) {
      // L'ordre de vente du reste part maintenant et sera rempli au relevé suivant (délai de réaction).
      Object.assign(t, { status: 'closing', exitSignalAt: new Date(now), exitReason: reason, signalPct: p, partial: null });
      return this.trades.updateOne({ _id: t._id }, { $set: { status: 'closing', exitSignalAt: t.exitSignalAt, exitReason: reason, signalPct: p, peakPct: t.peakPct, partial: null } });
    }
    // Paliers : une part de la position initiale vendue à chaque niveau franchi (rempli au relevé suivant).
    let frac = 0;
    const from = t.step ?? 0;
    while ((t.step ?? 0) < r.ladder.length && p >= r.ladder[t.step ?? 0].at) { frac += r.ladder[t.step ?? 0].sell; t.step = (t.step ?? 0) + 1; }
    if (frac > 0) {
      t.partial = { frac: (t.partial?.frac ?? 0) + frac, label: r.ladder.slice(from, t.step).map((l) => pct(l.at)).join(', ') };
      await this.trades.updateOne({ _id: t._id }, { $set: { step: t.step, partial: t.partial } });
    }
  }

  // Vente partielle au relevé suivant le franchissement d'un palier.
  async #fillPartial(t, m, now) {
    const { frac, label } = t.partial;
    t.partial = null;
    const tokens = Math.min(t.tokensLeft, t.tokens * frac);
    const r = this.#rules(t);
    const got = this.#sellValue(tokens, m, r.ladderEvery ? this.C.partialCostSol : undefined);
    t.tokensLeft -= tokens;
    t.realizedSol = (t.realizedSol ?? 0) + got;
    (t.sells ??= []).push({ t: now, frac, sol: got, label });
    await this.trades.updateOne({ _id: t._id }, { $set: { tokensLeft: t.tokensLeft, realizedSol: t.realizedSol, sells: t.sells, partial: null } });
    log.info(`Papier : vente partielle ${t._id} ${Math.round(frac * 100)} % (palier ${label})`);
    if (t.tokensLeft <= t.tokens * 1e-6) return this.#finish(t, { now, reason: `tout vendu par paliers (${t.sells.map((x) => x.label).join(', ')})`, solOut: t.realizedSol });
    if (r.ladderEvery) return; // un message tous les +10 % serait du bruit : détail dans l'interface
    await this.#send(`📝 💰 <b>Papier · vente partielle (${esc(this.variantLabel(variantOf(t)))})</b> <code>${esc(t.mint)}</code>\n${Math.round(frac * 100)} % vendus au palier ${label} : ${got.toFixed(4)} SOL encaissés · encore ${Math.round((t.tokensLeft / t.tokens) * 100)} % en jeu${r.trailFrom != null ? `, vendus si recul de ${r.trail} pts` : ''}`, t);
  }

  async #fillSell(t, m, now) {
    if (m.dead) return this.#finish(t, { now, reason: `${t.exitReason}, mais pool vidé avant la vente (rug)`, solOut: t.realizedSol ?? 0 });
    const R = t.rules?.reentry;
    if (R && t.silenceExit && (t.reentries ?? 0) < R.max) return this.#goOut(t, m, now);
    return this.#finish(t, { now, reason: t.exitReason, solOut: this.#value(t, m) });
  }

  // Vente sur silence d'une variante à rachat : tout est vendu, la position attend une reprise de la flotte.
  async #goOut(t, m, now) {
    const got = this.#sellValue(t.tokensLeft, m);
    const set = { status: 'out', outAt: new Date(now), outPoolSol: m.R, outSol: got, outSwaps: 0, realizedSol: (t.realizedSol ?? 0) + got, tokensLeft: 0, silenceExit: false, lastPct: ((t.realizedSol ?? 0) + got) / t.stakeSol * 100 - 100 };
    Object.assign(t, set, { ordered: false });
    (t.legs ??= []).push({ t: now, kind: 'sell', sol: got, R: m.R });
    await this.trades.updateOne({ _id: t._id }, { $set: { ...set, legs: t.legs } });
    log.info(`Papier : ${t._id} vendu sur silence, rachat possible (${(t.reentries ?? 0) + 1}/${t.rules.reentry.max})`);
  }

  // Rachat avec la somme de la dernière vente sur silence ; la position reprend ses règles (paliers, silence).
  async #fillRebuy(t, m, now) {
    const spend = t.outSol * (1 - this.C.feePct / 100) - this.C.txCostSol;
    if (spend <= 0) return this.#finish(t, { now, reason: t.exitReason, solOut: t.realizedSol ?? 0 });
    const tokens = buyTokens(spend, m.price, m.R);
    const set = { status: 'open', tokensLeft: tokens, realizedSol: t.realizedSol - t.outSol, reentries: (t.reentries ?? 0) + 1, exitReason: null, exitSignalAt: null, sellAt: null };
    Object.assign(t, set, { ordered: false });
    t.legs.push({ t: now, kind: 'rebuy', sol: t.outSol, R: m.R });
    await this.trades.updateOne({ _id: t._id }, { $set: { ...set, legs: t.legs } });
    log.info(`Papier : rachat ${t._id} (${t.reentries}/${t.rules.reentry.max}), pool ${m.R.toFixed(1)} SOL`);
    const g = this.pools.get(t.dammPool);
    if (g) this.#armSilence(t.dammPool, g);
  }

  async #finish(t, { now, reason, solOut, cancelled = false }) {
    if (!this.open.has(t._id)) return t; // déjà terminée (écoute directe et relevé en même temps)
    const pnlSol = solOut - t.stakeSol;
    if (!cancelled && !(t.sells ?? []).length && !/rug/.test(reason)) (t.series ??= []).push({ t: now, p: round((pnlSol / t.stakeSol) * 100), ph: 'x' });
    const set = { rug: /rug/.test(reason), status: cancelled ? 'cancelled' : 'closed', closedAt: new Date(now), exitReason: reason, solOut, pnlSol, pnlPct: (pnlSol / t.stakeSol) * 100, peakPct: t.peakPct ?? 0, series: t.series ?? [], holdMin: t.openedAt ? (now - new Date(t.openedAt).getTime()) / 60000 : 0 };
    Object.assign(t, set);
    this.open.delete(t._id);
    if (isSilence(t)) this.#release(t);
    await this.trades.updateOne({ _id: t._id }, { $set: set });
    if (cancelled) return t;
    this.stats.closed++;
    this.lastClosedAt = now;
    log.info(`Papier : vente ${t._id} ${pct(set.pnlPct)} (${reason})`);
    const icon = pnlSol > 0 ? '🟢' : '🔴';
    await this.#send(`📝 ${icon} <b>Papier · vente (${esc(this.variantLabel(variantOf(t)))})</b> <code>${esc(t.mint)}</code>\n<b>${pct(set.pnlPct)}</b> (${sol(pnlSol)}) en ${set.holdMin.toFixed(1)} min · ${esc(reason)} · meilleur moment ${pct(set.peakPct)}`, t);
    return t;
  }

  async #send(html, t) {
    if (!this.telegram || t.notify === false) return;
    await this.telegram.sendMessage(html, { silent: true, replyTo: t.alertMessageId }).catch((e) => log.warn(`Papier : message non envoyé (${e.message})`));
  }

  // Bilan pour /papier (variantes actives seulement) : par stratégie et par usine, positions en cours et dernières ventes.
  async summary(days = 7, now = Date.now()) {
    const docs = await this.trades.find({ status: 'closed', variant: { $in: this.C.variants.map((v) => v.id) }, closedAt: { $gte: new Date(now - days * 86400_000) } }).sort({ closedAt: -1 }).toArray();
    const group = (arr, key) => {
      const g = new Map();
      for (const d of arr) { const k = key(d); const x = g.get(k) ?? { n: 0, wins: 0, pnl: 0, rugs: 0, stake: 0 }; x.n++; x.stake += d.stakeSol; if (d.pnlSol > 0) x.wins++; if (d.rug ?? d.solOut === 0) x.rugs++; x.pnl += d.pnlSol; g.set(k, x); }
      return g;
    };
    const order = this.C.variants.map((v) => v.id);
    // Signal « silence » : une mesure par token (le signal est le même pour toutes les variantes, sauf achat plus tardif).
    const signals = [...new Map(docs.filter((d) => d.silence).map((d) => [d.mint, d.silence])).values()];
    const leads = signals.filter((x) => !x.resumed && x.leadMs != null).map((x) => x.leadMs);
    const silence = signals.length ? { n: signals.length, followed: leads.length, resumed: signals.filter((x) => x.resumed).length, medianLeadMs: median(leads), leads } : null;
    const byVariant = new Map([...group(docs, variantOf).entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])));
    const capital = [];
    for (const v of this.C.variants.filter((x) => x.capital)) capital.push({ label: v.label, ...(await this.capital(v)) });
    return { days, capital, byVariant, byFactory: group(docs, (d) => `${variantOf(d)}|${d.config.slice(0, 8).toLowerCase()}`), open: [...this.open.values()], recent: docs.filter((d) => d.notify !== false).slice(0, 8), config: this.C, silence, label: (id) => this.variantLabel(id) };
  }
}

export function formatPaper(s) {
  const line = (label, x) => `${label} : ${x.n} trade(s), ${x.wins} gagnant(s) (${Math.round((x.wins / x.n) * 100)} %), ${x.rugs} rug(s) · <b>${sol(x.pnl)}</b> (${pct((x.pnl / x.stake) * 100)} de la mise)`;
  const factories = [...new Set(s.config.variants.flatMap((v) => v.factories ?? []))];
  const blocks = [`📝 <b>Paper trading</b> sur ${s.days} j · mise ${s.config.stakeSol} SOL · ${s.config.variants.length} variantes testées sur chaque token${factories.length ? ` de ${factories.join(', ')}` : ''}`];
  const vars = [...s.byVariant.entries()];
  blocks.push(vars.length ? '<b>Par variante</b>\n' + vars.map(([k, x]) => line(`• ${esc(s.label(k))}`, x)).join('\n') : 'Aucun trade terminé pour l\'instant.');
  for (const c of s.capital) blocks.push(`<b>Capital réinvesti</b> (${esc(c.label)})\nEn jeu <b>${c.capital.toFixed(4)} SOL</b> · mis de côté <b>${c.aside.toFixed(4)} SOL</b> · ${c.n} trade(s) · ${c.ruins ? `capital épuisé ${c.ruins} fois, remis à la mise de départ à chaque fois · ` : ''}résultat net ${sol(c.net)}`);
  if (s.silence) blocks.push(`<b>Signal « silence »</b> : ${s.silence.n} signal(aux), ${s.silence.followed} suivi(s) du retrait, ${s.silence.resumed} faux (échanges repris)${s.silence.medianLeadMs != null ? ` · avance médiane <b>${(s.silence.medianLeadMs / 1000).toFixed(1)} s</b> pour vendre (${[1, 2, 3].map((x) => `${s.silence.leads.filter((l) => l > x * 1000).length} laissent plus de ${x} s`).join(', ')})` : ''}`);
  const fac = [...s.byFactory.entries()].sort((a, b) => a[0].split('|')[1].localeCompare(b[0].split('|')[1]) || s.config.variants.findIndex((v) => v.id === a[0].split('|')[0]) - s.config.variants.findIndex((v) => v.id === b[0].split('|')[0]));
  if (fac.length) blocks.push('<b>Par usine</b>\n' + fac.map(([k, x]) => { const [v, code] = k.split('|'); return line(`• ${code} · ${esc(s.label(v))}`, x); }).join('\n'));
  const shown = s.open.filter((t) => t.notify !== false);
  if (s.open.length) blocks.push(`<b>En cours (${s.open.length} positions, détail dans l'interface)</b>\n` + shown.map((t) => `• <code>${esc(t.mint)}</code> (${esc(s.label(variantOf(t)))}) ${t.status === 'pending' ? 'achat en attente' : `${pct(t.lastPct ?? 0)}, meilleur ${pct(t.peakPct ?? 0)}`}`).join('\n'));
  if (s.recent.length) blocks.push('<b>Dernières ventes</b>\n' + s.recent.map((d) => `• <code>${esc(d.mint)}</code> (${esc(s.label(variantOf(d)))}) <b>${pct(d.pnlPct)}</b> · ${esc(d.exitReason)} · ${d.holdMin.toFixed(1)} min`).join('\n'));
  return blocks;
}
