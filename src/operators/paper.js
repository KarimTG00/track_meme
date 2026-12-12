// Paper trading sur les usines à tokens suivies : positions simulées sur les vrais prix on-chain, sans argent.
// Plusieurs variantes en parallèle sur chaque token (config/trading.json, paper.variants) : entrée à la création
// (alerte 🏭, sur la courbe) ou à la graduation (alerte 🎓, pool final), et règles de sortie propres à chaque variante :
// ventes par paliers (une part de la position à chaque niveau de gain), stop suiveur sur le reste, pas de graduation
// après N min ; objectif et stop fixes en option ; sinon durée maximale, ou pool vidé par l'usine (le reste est perdu).
// Exécution réaliste : l'ordre est rempli au relevé suivant le signal (délai de réaction), avec l'impact de prix
// d'un pool à produit constant (SOL du pool), des frais par opération et des frais réseau.
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';
import { decodePool, decodeDamm, tokenAmount, priceOf } from './watch.js';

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
// Règles d'une variante, gardées sur le trade (un redémarrage ou un changement de config ne change pas une position ouverte).
const rulesOf = (v) => ({ takeProfitPct: v.takeProfitPct ?? null, stopLossPct: v.stopLossPct ?? null, ladder: v.ladder ?? [], noGradMin: v.noGradMin ?? null, trailFrom: v.trailFrom ?? null, trail: v.trail ?? null });
// Texte court des règles (messages Telegram).
export const rulesText = (r) => [
  ...(r.ladder ?? []).map((l) => `${Math.round(l.sell * 100)} % à ${pct(l.at)}`),
  r.trailFrom != null && `${r.ladder?.length ? 'reste' : 'tout'} vendu si recul de ${r.trail} pts après ${pct(r.trailFrom)}`,
  r.takeProfitPct != null && `objectif ${pct(r.takeProfitPct)}`,
  r.stopLossPct != null && `stop ${pct(-r.stopLossPct)}`,
  r.noGradMin != null && `sortie sans graduation après ${r.noGradMin} min`,
].filter(Boolean).join(' · ');

// Produit constant : SOL reçu en vendant pour une valeur v (au prix affiché) dans un pool de R SOL, et l'inverse à l'achat.
export const buyTokens = (spendSol, price, R) => (spendSol / price) * (R / (R + spendSol));
export const sellSol = (tokens, price, R) => { const v = tokens * price; return (R * v) / (R + v); };

export class PaperTrader {
  constructor(db, watch, { telegram = null, collection = 'paper_trades', config = P } = {}) {
    this.trades = db.collection(collection);
    this.watch = watch;
    this.telegram = telegram;
    this.C = config;
    this.open = new Map(); // _id -> position ouverte ou en attente
    this.stats = { opened: 0, closed: 0, errors: 0 };
  }

  static async ensureIndexes(db, collection = 'paper_trades') {
    await db.collection(collection).createIndexes([{ key: { status: 1 } }, { key: { openedAt: -1 } }]);
  }

  async start() {
    for (const t of await this.trades.find({ status: { $in: ['pending', 'open', 'closing'] } }).toArray()) this.open.set(t._id, t);
    this.timer = setInterval(() => this.tick().catch((e) => { this.stats.errors++; log.warn(`Papier : relevé en échec (${e.message})`); }), this.C.tickSec * 1000);
    log.info(`Papier : ${this.open.size} position(s) reprise(s), variantes ${this.C.variants.map((v) => v.id).join(', ')}`);
  }

  stop() { clearInterval(this.timer); }

  // Signal de l'observation des usines (usine suivie) : 'creation' ou 'graduation'.
  // Une position par variante dont l'entrée correspond au signal.
  async onSignal(kind, c, now = Date.now()) {
    if (!this.C.enabled) return [];
    const out = [];
    for (const v of this.C.variants.filter((x) => x.entry === kind)) {
      const _id = `${v.id}:${c._id}`;
      if (this.open.has(_id) || await this.trades.findOne({ _id }, { projection: { _id: 1 } })) continue;
      const t = {
        _id, strategy: kind, variant: v.id, rules: rulesOf(v), notify: !!v.notify, mint: c._id, config: c.config, pool: c.pool,
        dammPool: c.dammPool ?? null, solVault: c.solVault ?? null, decimals: c.decimals, alertMessageId: c.messageId ?? null,
        signalAt: new Date(now), status: 'pending', stakeSol: this.C.stakeSol,
      };
      await this.trades.insertOne(t);
      this.open.set(_id, t);
      out.push(t);
    }
    return out;
  }

  // Règles de sortie d'une position (anciennes positions sans règles : celles de leur entrée dans la config).
  #rules(t) {
    if (t.rules) return { ...LEGACY, ladder: [], ...t.rules };
    const v = this.C.variants.find((x) => x.id === variantOf(t));
    return v ? rulesOf(v) : LEGACY;
  }

  variantLabel(id) { return this.C.variants.find((v) => v.id === id)?.label ?? LABEL[id] ?? id; }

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

  async tick(now = Date.now()) {
    if (!this.open.size || this.busy) return;
    this.busy = true;
    try {
      const list = [...this.open.values()];
      const q = await this.#quotes(list);
      for (const t of list) {
        const m = q.get(t._id);
        if (!m) continue;
        if (t.status === 'pending') await this.#fillBuy(t, m, now);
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
  #sellValue(tokens, m) {
    if (m.dead || tokens <= 0) return 0;
    return Math.max(0, sellSol(tokens, m.price, m.R) * (1 - this.C.feePct / 100) - this.C.txCostSol);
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
    const got = this.#sellValue(tokens, m);
    t.tokensLeft -= tokens;
    t.realizedSol = (t.realizedSol ?? 0) + got;
    (t.sells ??= []).push({ t: now, frac, sol: got, label });
    await this.trades.updateOne({ _id: t._id }, { $set: { tokensLeft: t.tokensLeft, realizedSol: t.realizedSol, sells: t.sells, partial: null } });
    log.info(`Papier : vente partielle ${t._id} ${Math.round(frac * 100)} % (palier ${label})`);
    if (t.tokensLeft <= t.tokens * 1e-6) return this.#finish(t, { now, reason: `tout vendu par paliers (${t.sells.map((x) => x.label).join(', ')})`, solOut: t.realizedSol });
    const r = this.#rules(t);
    await this.#send(`📝 💰 <b>Papier · vente partielle (${esc(this.variantLabel(variantOf(t)))})</b> <code>${esc(t.mint)}</code>\n${Math.round(frac * 100)} % vendus au palier ${label} : ${got.toFixed(4)} SOL encaissés · encore ${Math.round((t.tokensLeft / t.tokens) * 100)} % en jeu${r.trailFrom != null ? `, vendus si recul de ${r.trail} pts` : ''}`, t);
  }

  async #fillSell(t, m, now) {
    if (m.dead) return this.#finish(t, { now, reason: `${t.exitReason}, mais pool vidé avant la vente (rug)`, solOut: t.realizedSol ?? 0 });
    return this.#finish(t, { now, reason: t.exitReason, solOut: this.#value(t, m) });
  }

  async #finish(t, { now, reason, solOut, cancelled = false }) {
    const pnlSol = solOut - t.stakeSol;
    if (!cancelled && !(t.sells ?? []).length && !/rug/.test(reason)) (t.series ??= []).push({ t: now, p: round((pnlSol / t.stakeSol) * 100), ph: 'x' });
    const set = { rug: /rug/.test(reason), status: cancelled ? 'cancelled' : 'closed', closedAt: new Date(now), exitReason: reason, solOut, pnlSol, pnlPct: (pnlSol / t.stakeSol) * 100, peakPct: t.peakPct ?? 0, series: t.series ?? [], holdMin: t.openedAt ? (now - new Date(t.openedAt).getTime()) / 60000 : 0 };
    Object.assign(t, set);
    this.open.delete(t._id);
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

  // Bilan pour /papier : par stratégie et par usine, positions en cours et dernières ventes.
  async summary(days = 7, now = Date.now()) {
    const docs = await this.trades.find({ status: 'closed', closedAt: { $gte: new Date(now - days * 86400_000) } }).sort({ closedAt: -1 }).toArray();
    const group = (arr, key) => {
      const g = new Map();
      for (const d of arr) { const k = key(d); const x = g.get(k) ?? { n: 0, wins: 0, pnl: 0, rugs: 0 }; x.n++; if (d.pnlSol > 0) x.wins++; if (d.rug ?? d.solOut === 0) x.rugs++; x.pnl += d.pnlSol; g.set(k, x); }
      return g;
    };
    const order = this.C.variants.map((v) => v.id);
    const byVariant = new Map([...group(docs, variantOf).entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])));
    return { days, byVariant, byFactory: group(docs, (d) => `${variantOf(d)}|${d.config.slice(0, 8).toLowerCase()}`), open: [...this.open.values()], recent: docs.filter((d) => d.notify !== false).slice(0, 8), config: this.C, label: (id) => this.variantLabel(id) };
  }
}

export function formatPaper(s) {
  const line = (label, x) => `${label} : ${x.n} trade(s), ${x.wins} gagnant(s) (${Math.round((x.wins / x.n) * 100)} %), ${x.rugs} rug(s) · <b>${sol(x.pnl)}</b> (${pct((x.pnl / (x.n * s.config.stakeSol)) * 100)} de la mise)`;
  const blocks = [`📝 <b>Paper trading</b> sur ${s.days} j · mise ${s.config.stakeSol} SOL · ${s.config.variants.length} variantes testées sur chaque token`];
  const vars = [...s.byVariant.entries()];
  blocks.push(vars.length ? '<b>Par variante</b>\n' + vars.map(([k, x]) => line(`• ${esc(s.label(k))}`, x)).join('\n') : 'Aucun trade terminé pour l\'instant.');
  const fac = [...s.byFactory.entries()].sort((a, b) => a[0].split('|')[1].localeCompare(b[0].split('|')[1]) || s.config.variants.findIndex((v) => v.id === a[0].split('|')[0]) - s.config.variants.findIndex((v) => v.id === b[0].split('|')[0]));
  if (fac.length) blocks.push('<b>Par usine</b>\n' + fac.map(([k, x]) => { const [v, code] = k.split('|'); return line(`• ${code} · ${esc(s.label(v))}`, x); }).join('\n'));
  const shown = s.open.filter((t) => t.notify !== false);
  if (s.open.length) blocks.push(`<b>En cours (${s.open.length} positions, détail dans l'interface)</b>\n` + shown.map((t) => `• <code>${esc(t.mint)}</code> (${esc(s.label(variantOf(t)))}) ${t.status === 'pending' ? 'achat en attente' : `${pct(t.lastPct ?? 0)}, meilleur ${pct(t.peakPct ?? 0)}`}`).join('\n'));
  if (s.recent.length) blocks.push('<b>Dernières ventes</b>\n' + s.recent.map((d) => `• <code>${esc(d.mint)}</code> (${esc(s.label(variantOf(d)))}) <b>${pct(d.pnlPct)}</b> · ${esc(d.exitReason)} · ${d.holdMin.toFixed(1)} min`).join('\n'));
  return blocks;
}
