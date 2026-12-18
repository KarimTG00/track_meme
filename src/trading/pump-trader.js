// Trading des tokens pump.fun de créateurs choisis (config/trading.json, section pump), papier et réel côte à côte.
// Déroulé : création reçue de PumpPortal -> alerte Telegram -> achat tout de suite -> vente dès que le prix atteint
// takeProfitX fois le prix payé, ou après maxHoldSec (sinon un token qui n'y arrive pas retombe au départ).
// Mise fixe à chaque trade : les gains ne sont pas réinvestis.
// Papier : prix réels du flux PumpPortal, entrée et sortie décalées de la latence mesurée (paperLatencyMs),
// frais pump.fun, pourboires et frais de transaction déduits comme en réel.
// Réel : trois verrous (SOLANA_PRIVATE_KEY dans Railway, pump.enabled, /pump_on sur Telegram, coupé au départ).
// Achat et vente envoyés par Helius Sender (tous ses canaux, Jito compris, pourboire inclus) et par le nœud normal.
// Sécurité : un seul achat par token (identifiant unique en base), positions simultanées plafonnées,
// arrêt automatique après maxDailyLossSol de perte sur 24 h, positions reprises après un redémarrage.
import { checkHelius, heliusOk } from '../lib/helius-quota.js';
import { log } from '../lib/logger.js';
import { loadWallet, signTransaction, ataOf, tipInstruction, SENDER_TIP_ACCOUNTS, TOKEN, TOKEN_2022 } from './solana.js';
import { bondingCurveOf, decodeCurve, quoteBuy, quoteSell, pumpBuyInstructions, pumpSellInstructions } from './pump.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1).replace('.', ',')} %`;
const sol = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(4)} SOL`;
const secs = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (Number.isFinite(Number(x)) && x !== null && x !== '' ? Number(x) : null);
const short = (a) => `${a.slice(0, 6)}…`;
const fr = (x) => String(x).replace('.', ',');
const ENGAGED = ['buying', 'open', 'selling'];
const TOKEN_DECIMALS = 1e6;

// État de la courbe donné par PumpPortal (SOL et jetons en unités) -> réserves virtuelles en unités de base.
export function stateOf(msg) {
  const vSol = num(msg.vSolInBondingCurve), vTokens = num(msg.vTokensInBondingCurve);
  if (!vSol || !vTokens) return null;
  return { vSol: BigInt(Math.round(vSol * 1e9)), vTokens: BigInt(Math.round(vTokens * TOKEN_DECIMALS)) };
}
const spot = (s) => Number(s.vSol) / Number(s.vTokens); // lamports par unité de jeton

// Prix en direct : abonnement Helius au compte de la courbe de chaque token (commitment processed, le plus rapide).
// PumpPortal n'envoie plus les échanges d'un token sans clé payante (constaté le 2026-12-17) ; la courbe donne en plus
// l'état exact, achats passés par des intermédiaires compris. Connexion gardée ouverte en permanence (open()) : ouvrir
// une connexion à chaque token coûterait jusqu'à une seconde, alors que l'objectif peut être atteint en 2 s.
export class CurveFeed {
  constructor({ url, WebSocketImpl = globalThis.WebSocket, onUpdate = () => {}, deadMs = 60_000 } = {}) {
    this.url = url;
    this.WebSocket = WebSocketImpl;
    this.onUpdate = onUpdate; // (mint, { vSol, vTokens, complete }, maintenant)
    this.deadMs = deadMs;
    this.curves = new Map(); // compte de la courbe -> mint
    this.pending = new Map(); // id de requête -> compte
    this.subs = new Map(); // abonnement -> compte
    this.reqId = 0;
  }

  open() { if (!this.ws && !this.reconnectTimer) this.#connect(); this.keep = true; }

  watch(mint, curve = bondingCurveOf(mint)) {
    if (this.curves.has(curve)) return;
    this.curves.set(curve, mint);
    if (this.ws?.readyState === 1) this.#subscribe(curve);
    else if (!this.ws && !this.reconnectTimer) this.#connect();
  }

  unwatch(mint, curve = bondingCurveOf(mint)) {
    if (!this.curves.delete(curve)) return;
    for (const [sub, c] of this.subs) if (c === curve) { this.subs.delete(sub); this.#send('accountUnsubscribe', [sub]); }
    if (!this.curves.size && !this.keep) this.stop();
  }

  stop() {
    const ws = this.ws;
    this.ws = null;
    this.keep = false;
    clearInterval(this.beat);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.subs.clear(); this.pending.clear();
    try { ws?.close(); } catch { /* déjà fermée */ }
  }

  #send(method, params) {
    if (this.ws?.readyState !== 1) return null;
    const id = ++this.reqId;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return id;
  }

  #subscribe(curve) {
    const id = this.#send('accountSubscribe', [curve, { encoding: 'base64', commitment: 'processed' }]);
    if (id) this.pending.set(id, curve);
  }

  #connect() {
    this.reconnectTimer = null;
    const ws = new this.WebSocket(this.url);
    this.ws = ws;
    this.lastAt = Date.now();
    clearInterval(this.beat);
    // Connexion figée (plus rien reçu alors que des tokens sont suivis) : reconnexion.
    this.beat = setInterval(() => { if (this.curves.size && Date.now() - this.lastAt > this.deadMs) this.#retry(ws); }, 5000);
    ws.addEventListener('open', () => { if (this.ws === ws) for (const c of this.curves.keys()) this.#subscribe(c); });
    ws.addEventListener('message', (ev) => { if (this.ws === ws) this.#message(ev.data); });
    ws.addEventListener('close', () => this.#retry(ws));
    ws.addEventListener('error', () => { /* suivi d'un close */ });
  }

  #retry(ws) {
    if (this.ws !== ws) return;
    this.ws = null;
    clearInterval(this.beat);
    this.subs.clear(); this.pending.clear();
    try { ws.close(); } catch { /* déjà fermée */ }
    if (!this.curves.size && !this.keep) return;
    this.attempt = (this.attempt ?? 0) + 1;
    const delay = Math.min(30_000, 500 * 2 ** (this.attempt - 1));
    if (this.curves.size && (this.attempt === 1 || this.attempt % 5 === 0)) log.warn(`Pump : écoute des courbes coupée, reconnexion dans ${delay / 1000} s`);
    this.reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  #message(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    this.lastAt = Date.now();
    if (msg.id != null) {
      const curve = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (curve && msg.error) log.warn(`Pump : écoute de la courbe ${curve} refusée (${msg.error.message})`);
      else if (curve && this.curves.has(curve)) { this.subs.set(msg.result, curve); this.attempt = 0; }
      else if (curve && msg.result != null) this.#send('accountUnsubscribe', [msg.result]);
      return;
    }
    if (msg.method !== 'accountNotification') return;
    const curve = this.subs.get(msg.params.subscription);
    const mint = this.curves.get(curve);
    const value = msg.params.result?.value;
    if (!mint || !value) return;
    const c = decodeCurve(Buffer.from(value.data[0], 'base64'));
    this.onUpdate(mint, { vSol: c.vSol, vTokens: c.vTokens, complete: c.complete }, Date.now());
  }
}

export class PumpTrader {
  constructor(db, stream, { telegram = null, config, rpcUrl = null, secret = process.env.SOLANA_PRIVATE_KEY, fetchImpl = fetch, feed = null } = {}) {
    this.trades = db.collection('pump_trades');
    this.settings = db.collection('pump_settings');
    this.stream = stream;
    this.telegram = telegram;
    this.C = config;
    this.creators = new Set(config.creators ?? []);
    this.url = rpcUrl;
    const key = (() => { try { return new URL(rpcUrl).searchParams.get('api-key'); } catch { return null; } })();
    this.senderUrl = config.sender?.url && key ? `${config.sender.url}?api-key=${key}` : null;
    this.fetch = fetchImpl;
    this.on = false;
    this.stakeSol = config.stakeSol;
    this.maxOpen = config.maxOpen; // positions réelles simultanées, réglable dans l'interface
    this.tokens = new Map(); // mint -> { state, paper, real, alertId, timer }
    this.open = new Map(); // mint -> position réelle en cours
    this.blockhash = null;
    this.senderAt = 0;
    this.stats = { tokens: 0, paper: 0, real: 0, skipped: 0 };
    try { this.wallet = secret ? loadWallet(secret) : null; } catch (e) { this.wallet = null; this.walletError = e.message; }
    this.feed = feed ?? (rpcUrl ? new CurveFeed({ url: rpcUrl.replace(/^https:/, 'wss:') }) : null);
    if (this.feed) this.feed.onUpdate = (mint, state, now) => this.#onState(mint, state, now);
  }

  static async ensureIndexes(db) {
    await db.collection('pump_trades').createIndexes([{ key: { mode: 1, closedAt: -1 } }, { key: { status: 1 } }]);
  }

  async start() {
    const s = await this.settings.findOne({ _id: 'state' });
    this.on = !!s?.on && !!this.wallet && !!this.senderUrl;
    this.stakeSol = s?.stakeSol ?? this.C.stakeSol;
    this.maxOpen = s?.maxOpen ?? this.C.maxOpen;
    if (s?.on && !this.on) log.warn(`Pump réel : ${this.walletError ?? 'clé ou adresse Helius absente'}, achats réels impossibles`);
    for (const t of await this.trades.find({ mode: 'real', status: { $in: ['pending', ...ENGAGED] } }).toArray()) this.#run(t, this.#recover(t));
    this.feed?.open?.();
    this.timer = setInterval(() => this.#tick().catch((e) => log.info(`Pump : contrôle en échec (${e.message})`)), 5000);
    if (this.on) log.notice(`Pump RÉEL actif : mise ${this.stakeSol} SOL par token, créateurs ${[...this.creators].map(short).join(', ')}`);
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.feed?.stop();
    for (const [mint, k] of this.tokens) {
      clearTimeout(k.timer);
      // Papier en cours : terminé au dernier prix connu (les positions réelles reprennent au redémarrage).
      if (k.paper && !k.paper.done) await this.#paperExit(mint, 'arrêt du programme', true).catch(() => {});
    }
  }

  // Blockhash gardé frais tant que le réel est actif : l'achat part sans attendre le réseau.
  async #tick() {
    if (this.on) await this.#freshBlockhash(8000);
  }

  // --- Commandes ---
  async enable(stake = null) {
    if (!this.C.enabled) return { error: 'section pump désactivée dans config/trading.json' };
    if (!this.wallet) return { error: this.walletError ?? 'variable SOLANA_PRIVATE_KEY absente sur Railway' };
    if (!this.senderUrl) return { error: 'adresse Helius absente (HELIUS_API_KEY)' };
    if (stake != null && !(stake >= this.C.minStakeSol && stake <= this.C.maxStakeSol)) return { error: `la mise doit être entre ${this.C.minStakeSol} et ${this.C.maxStakeSol} SOL` };
    const mise = stake ?? this.stakeSol;
    const balance = await this.balance();
    const need = mise * this.maxOpen + this.C.reserveSol;
    if (balance < need) return { error: `solde insuffisant, ${balance.toFixed(4)} SOL pour ${this.maxOpen} position(s) de ${mise} SOL et ${this.C.reserveSol} SOL de réserve` };
    await this.settings.updateOne({ _id: 'state' }, { $set: { on: true, stakeSol: mise, reason: null, at: new Date() } }, { upsert: true });
    this.on = true; this.stakeSol = mise;
    await this.#freshBlockhash(0).catch(() => {});
    log.notice(`Pump RÉEL activé : mise ${mise} SOL par token`);
    return { balance, stake: mise };
  }

  // Nombre de positions réelles simultanées, changé depuis l'interface ; appliqué au prochain token (les positions en cours restent).
  async setMaxOpen(n) {
    const limit = this.C.maxOpenLimit ?? 10;
    if (!Number.isInteger(n) || n < 1 || n > limit) return { error: `entre 1 et ${limit} positions` };
    if (this.on && this.wallet && n > this.maxOpen) {
      const balance = await this.balance().catch(() => null);
      const need = this.stakeSol * n + this.C.reserveSol;
      if (balance != null && balance < need) return { error: `solde insuffisant : ${balance.toFixed(4)} SOL pour ${n} positions de ${this.stakeSol} SOL et ${this.C.reserveSol} SOL de réserve` };
    }
    this.maxOpen = n;
    await this.settings.updateOne({ _id: 'state' }, { $set: { maxOpen: n } }, { upsert: true });
    log.notice(`Pump réel : ${n} position(s) simultanée(s) au plus`);
    await this.#say(`🎯 <b>PUMP RÉEL</b> · positions simultanées : <b>${n}</b> au plus (réglé depuis l'interface).`);
    return { maxOpen: n };
  }

  async disable(reason = null) {
    this.on = false;
    await this.settings.updateOne({ _id: 'state' }, { $set: { on: false, reason, at: new Date() } }, { upsert: true });
    log.notice(`Pump RÉEL arrêté${reason ? ` : ${reason}` : ''}`);
    if (reason) await this.#say(`⛔ <b>PUMP RÉEL · achats arrêtés</b> : ${esc(reason)}. /pump_on pour reprendre.`);
  }

  sellAll() {
    const list = [...this.open.values()].filter((t) => t.status === 'open');
    for (const t of list) this.#run(t, this.#sell(t, 'vente demandée (/pump_vendre)'));
    return list.length;
  }

  // Vente d'une position réelle demandée dans l'interface (identifiant real:<mint>).
  sellNow(id) {
    const t = [...this.open.values()].find((x) => x._id === id);
    if (!t) return { error: 'position déjà terminée' };
    if (t.status === 'selling') return { ok: true, already: true };
    if (t.status !== 'open') return { error: 'achat pas encore confirmé, réessayer dans un instant' };
    this.#run(t, this.#sell(t, 'vente demandée dans l\'interface'));
    return { ok: true };
  }

  // --- Flux PumpPortal ---
  onToken(msg, now = Date.now()) {
    if (!this.C.enabled || !this.creators.has(msg.traderPublicKey) || this.tokens.has(msg.mint)) return;
    const state = stateOf(msg);
    if (!state) return;
    if (this.tokens.size >= this.C.maxWatched) { this.stats.skipped++; return; }
    const k = { mint: msg.mint, creator: msg.traderPublicKey, at: now, state, state0: state, lastAt: now, paper: null, real: null, alertId: null };
    this.tokens.set(msg.mint, k);
    this.stats.tokens++;
    this.feed?.watch(msg.mint);
    const real = this.on && this.wallet ? this.#tryBuy(k, now) : null;
    // Alerte en parallèle de l'achat (Telegram limite à un message par seconde).
    this.#alert(k, real);
    // Papier : achat au prix connu après la latence d'un vrai ordre.
    k.timer = setTimeout(() => this.#paperEnter(msg.mint).catch((e) => log.warn(`Pump papier : ${e.message}`)), this.C.paperLatencyMs);
  }

  // Échange PumpPortal (reçu seulement avec une clé PumpPortal) : même traitement qu'un changement de la courbe.
  onTrade(msg, now = Date.now()) {
    const s = stateOf(msg);
    if (s) this.#onState(msg.mint, s, now);
  }

  // Nouvel état de la courbe : objectif atteint ?
  #onState(mint, s, now = Date.now()) {
    const k = this.tokens.get(mint);
    if (!k) return;
    k.state = s; k.lastAt = now; k.updates = (k.updates ?? 0) + 1;
    const msg = { mint };
    const target = (entry) => spot(s) >= this.C.takeProfitX * entry;
    if (k.paper && !k.paper.done && !k.paper.exiting && target(k.paper.entryPrice)) {
      k.paper.exiting = true;
      k.paper.hitMs = now - k.paper.enteredAt;
      setTimeout(() => this.#paperExit(msg.mint, `×${fr(this.C.takeProfitX)} atteint`).catch((e) => log.warn(`Pump papier : ${e.message}`)), this.C.paperLatencyMs);
    }
    const t = this.open.get(msg.mint);
    if (t?.status === 'open' && target(t.entryPrice)) this.#run(t, this.#sell(t, `×${fr(this.C.takeProfitX)} atteint`));
  }

  #alert(k, real) {
    const link = `<a href="https://pump.fun/coin/${k.mint}">pump.fun</a>`;
    const mode = real ? `🟢 achat RÉEL envoyé (${this.stakeSol} SOL)` : this.on ? '⚪ réel : pas d\'achat (limite de positions ou de perte)' : '📝 papier seulement (/pump_on pour le réel)';
    const html = `🎯 <b>${esc(short(k.creator))} a créé un token</b>\n<code>${k.mint}</code> · ${link}\nPrix de départ ${(Number(k.state0.vSol) / 1e9).toFixed(1)} SOL de réserve · sortie à ×${fr(this.C.takeProfitX)} ou ${fr(this.C.maxHoldSec)} s\n${mode}`;
    if (!this.telegram || (this.C.alerts === false && !real)) return; // alerts:false coupe les alertes de création, sauf achat réel
    this.telegram.sendMessage(html).then((m) => { k.alertId = m?.message_id ?? null; if (k.real) k.real.alertMessageId = k.alertId; }).catch((e) => log.info(`Pump : alerte non envoyée (${e.message})`));
  }

  #release(mint) {
    const k = this.tokens.get(mint);
    if (!k || (k.paper && !k.paper.done) || this.open.has(mint)) return;
    clearTimeout(k.timer);
    this.tokens.delete(mint);
    this.feed?.unwatch(mint);
  }

  // --- Papier ---
  // Prix réel au moment où un vrai achat passerait : courbe lue sur la chaîne (sinon dernier état reçu).
  async #paperEnter(mint) {
    const k = this.tokens.get(mint);
    if (!k || k.paper) return;
    const r = this.url ? await this.#rpc('getAccountInfo', [bondingCurveOf(mint), { encoding: 'base64', commitment: 'processed' }], 2000).catch(() => null) : null;
    if (r?.value && k.lastAt <= k.at) { const c = decodeCurve(Buffer.from(r.value.data[0], 'base64')); k.state = { vSol: c.vSol, vTokens: c.vTokens }; }
    // Ni courbe lue ni état reçu : le prix est inconnu, un trade papier serait faux (quota Helius épuisé, coupure).
    if (this.url && !r?.value && !k.updates) { this.stats.noPrice = (this.stats.noPrice ?? 0) + 1; return this.#release(mint); }
    k.entryX = Number(k.state.vSol) / Number(k.state0.vSol) * (Number(k.state0.vTokens) / Number(k.state.vTokens)); // prix d'entrée / prix de départ
    const lamports = BigInt(Math.round(this.C.stakeSol * 1e9));
    const tokens = quoteBuy(k.state, lamports);
    if (tokens <= 0n) return this.#release(mint);
    k.paper = { enteredAt: Date.now(), entryState: k.state, tokens, entryPrice: Number(lamports) / Number(tokens), entryX: k.entryX };
    k.timer = setTimeout(() => {
      if (k.paper.exiting) return;
      k.paper.exiting = true;
      this.#paperExit(mint, `${this.C.maxHoldSec} s écoulées`).catch((e) => log.warn(`Pump papier : ${e.message}`));
    }, this.C.maxHoldSec * 1000);
  }

  async #paperExit(mint, reason, stopping = false) {
    const k = this.tokens.get(mint);
    if (!k?.paper || k.paper.done) return;
    const p = k.paper;
    p.done = true;
    clearTimeout(k.timer);
    // Prix de sortie relu sur la chaîne (le flux de la courbe peut être coupé).
    let fresh = false;
    if (this.url && !stopping) {
      const r = await this.#rpc('getAccountInfo', [bondingCurveOf(mint), { encoding: 'base64', commitment: 'processed' }], 2000).catch(() => null);
      if (r?.value) { const c = decodeCurve(Buffer.from(r.value.data[0], 'base64')); if (!c.complete) { k.state = { vSol: c.vSol, vTokens: c.vTokens }; fresh = true; } }
    }
    const blind = this.url && !fresh && !k.updates;
    const value = Number(quoteSell(k.state, p.tokens)) / 1e9;
    const costs = this.#txCostSol();
    const pnlSol = value - this.C.stakeSol - costs;
    const doc = {
      _id: `paper:${mint}`, mode: 'paper', mint, creator: k.creator, stakeSol: this.C.stakeSol, status: 'closed',
      createdAt: new Date(k.at), openedAt: new Date(p.enteredAt), closedAt: new Date(), entryDelayMs: p.enteredAt - k.at,
      holdMs: Date.now() - p.enteredAt, hitMs: p.hitMs ?? null, entryX: p.entryX ?? null, exitX: spot(k.state) / spot(k.state0), updates: k.updates ?? 0, exitReason: reason, takeProfit: p.hitMs != null,
      valueSol: value, costsSol: costs, pnlSol, pnlPct: (pnlSol / this.C.stakeSol) * 100, interrupted: stopping || blind || undefined, noPrice: blind || undefined,
    };
    this.stats.paper++;
    this.#release(mint);
    await this.trades.insertOne(doc).catch((e) => { if (e.code !== 11000) throw e; });
  }

  // Pourboires Sender et frais de transaction des deux ordres (déduits du papier comme du réel).
  #txCostSol() {
    const tip = this.C.sender?.tipLamports ?? 0;
    return (2 * tip + this.C.buyPriorityLamports + this.C.sellPriorityLamports + 2 * 5000) / 1e9;
  }

  // --- Réel ---
  #tryBuy(k, now) {
    if (this.open.size >= this.maxOpen) return null;
    const t = { _id: `real:${k.mint}`, mode: 'real', mint: k.mint, creator: k.creator, wallet: this.wallet.address, stakeSol: this.stakeSol, status: 'pending', createdAt: new Date(now), txs: [], alertMessageId: null };
    k.real = t;
    this.open.set(k.mint, t);
    this.#run(t, this.#buy(t, k));
    return t;
  }

  async #buy(t, k) {
    try {
      await this.trades.insertOne({ ...t }); // jamais deux achats du même token, même pendant un redéploiement
    } catch (e) {
      this.open.delete(t.mint);
      if (e.code === 11000) return;
      throw e;
    }
    // Courbe (créateur qui touche ses frais) et programme du jeton, lus au plus vite.
    let curve, program;
    for (let a = 0; a < 8 && !curve; a++) {
      const r = await this.#rpc('getMultipleAccounts', [[bondingCurveOf(t.mint), t.mint], { encoding: 'base64', commitment: 'processed' }], 2500).catch(() => null);
      const [c, m] = r?.value ?? [];
      if (c && m) { curve = decodeCurve(Buffer.from(c.data[0], 'base64')); program = m.owner; } else await sleep(150);
    }
    if (!curve) return this.#cancel(t, 'courbe introuvable');
    if (curve.complete) return this.#cancel(t, 'courbe déjà terminée');
    if (![TOKEN, TOKEN_2022].includes(program)) return this.#cancel(t, 'programme de jeton inconnu');
    const lamports = BigInt(Math.round(t.stakeSol * 1e9));
    const quote = quoteBuy(curve, lamports);
    const minTokens = (quote * BigInt(100 - this.C.buySlippagePct)) / 100n;
    t.p = { mint: t.mint, creator: curve.creator, program };
    await this.#set(t, { p: t.p, status: 'buying', quoteTokens: String(quote), curveSol0: Number(curve.vSol) / 1e9 });
    const rec = await this.#submit(t, 'buy', pumpBuyInstructions(this.wallet.address, t.p, { lamports, minTokens, priorityLamports: this.C.buyPriorityLamports }));
    const s = await this.#wait(rec);
    if (!s.landed) return this.#cancel(t, s.expired ? 'achat jamais passé' : 'arrêt pendant l\'achat');
    if (s.err) {
      const fee = await this.#effect(t, rec.signature).catch(() => null);
      return this.#close(t, { exitReason: `achat refusé (${JSON.stringify(s.err).slice(0, 80)})`, failedBuy: true, pnlSol: (fee?.lamports ?? 0) / 1e9 });
    }
    const eff = await this.#effect(t, rec.signature);
    if (eff.tokens <= 0n) return this.#close(t, { exitReason: 'achat sans jetons reçus', failedBuy: true, pnlSol: eff.lamports / 1e9 });
    const spent = -eff.lamports; // SOL sorti du portefeuille : mise, frais pump.fun, caution du compte, pourboire, frais
    await this.#set(t, { status: 'open', openedAt: new Date(), buyMs: Date.now() - t.createdAt.getTime(), tokens: String(eff.tokens), buyLamports: eff.lamports, entryPrice: Number(lamports) / Number(eff.tokens), spentSol: spent / 1e9 });
    t.tokensBig = eff.tokens;
    t.holdTimer = setTimeout(() => { if (t.status === 'open') this.#run(t, this.#sell(t, `${this.C.maxHoldSec} s écoulées`)); }, this.C.maxHoldSec * 1000);
    // Objectif déjà dépassé pendant la confirmation de l'achat.
    if (k?.state && spot(k.state) >= this.C.takeProfitX * t.entryPrice) this.#run(t, this.#sell(t, `×${fr(this.C.takeProfitX)} atteint`));
  }

  async #sell(t, reason) {
    if (t.status !== 'open') return;
    clearTimeout(t.holdTimer);
    await this.#set(t, { status: 'selling', exitReason: reason, sellAt: new Date() });
    for (let attempt = 1; attempt <= this.C.sellTries && !this.stopped; attempt++) {
      const held = await this.#tokenBalance(t).catch(() => t.tokensBig ?? null);
      if (held == null || held === 0n) break; // compte vide ou fermé : déjà vendu
      const k = this.tokens.get(t.mint);
      // Minimum reçu : prix du dernier échange connu, moins une marge qui s'élargit à chaque essai.
      const slip = Math.min(95, this.C.sellSlippagePct * attempt);
      const minLamports = k?.state ? (quoteSell(k.state, held) * BigInt(100 - slip)) / 100n : 0n;
      const priority = Math.min(this.C.maxPriorityLamports, this.C.sellPriorityLamports * attempt);
      const rec = await this.#submit(t, 'sell', pumpSellInstructions(this.wallet.address, t.p, { tokens: held, minLamports, priorityLamports: priority }));
      const s = await this.#wait(rec);
      if (s.landed && !s.err) {
        const eff = await this.#effect(t, rec.signature);
        t.sellLamports = (t.sellLamports ?? 0) + eff.lamports;
        if (eff.tokens + held <= 0n) break; // tout vendu
      } else if (s.landed) log.info(`Pump réel : vente refusée (${JSON.stringify(s.err)}), nouvel essai`);
    }
    const left = await this.#tokenBalance(t).catch(() => null);
    if (left && left > 0n) {
      log.warn(`Pump réel : ${t.mint} pas entièrement vendu après ${this.C.sellTries} essais, à vendre à la main (/pump_vendre)`);
      await this.#set(t, { status: 'open', sellFailed: true });
      return this.#say(`⚠️ <b>PUMP RÉEL</b> · vente de <code>${t.mint}</code> pas passée après ${this.C.sellTries} essais. /pump_vendre pour réessayer.`, t);
    }
    return this.#close(t, { pnlSol: ((t.buyLamports ?? 0) + (t.sellLamports ?? 0)) / 1e9 });
  }

  async #close(t, set) {
    clearTimeout(t.holdTimer);
    const closedAt = new Date();
    const pnlPct = (set.pnlSol / t.stakeSol) * 100;
    await this.#set(t, { status: 'closed', closedAt, pnlPct, holdMs: t.openedAt ? closedAt - new Date(t.openedAt) : null, ...set });
    this.open.delete(t.mint);
    this.stats.real++;
    this.#release(t.mint);
    const icon = set.pnlSol >= 0 ? '🟢' : '🔴';
    await this.#say(set.failedBuy
      ? `⚠️ <b>PUMP RÉEL</b> · ${esc(set.exitReason)} · coût ${sol(set.pnlSol)}`
      : `${icon} <b>PUMP RÉEL</b> · ${pct(pnlPct)} (${sol(set.pnlSol)}) · ${esc(t.exitReason)} · achat passé en ${secs(t.buyMs ?? 0)}, position gardée ${secs(t.holdMs ?? 0)}`, t);
    await this.#lossCheck();
  }

  async #cancel(t, reason) {
    clearTimeout(t.holdTimer);
    await this.#set(t, { status: 'cancelled', closedAt: new Date(), exitReason: reason });
    this.open.delete(t.mint);
    this.#release(t.mint);
    log.info(`Pump réel : achat annulé pour ${t.mint} (${reason})`);
  }

  // Perte nette du réel sur 24 h : au-delà de maxDailyLossSol, plus aucun achat.
  async #lossCheck() {
    const docs = await this.trades.find({ mode: 'real', status: 'closed', closedAt: { $gte: new Date(Date.now() - 86_400_000) } }).toArray();
    const net = docs.reduce((a, d) => a + (d.pnlSol ?? 0), 0);
    if (net <= -this.C.maxDailyLossSol && this.on) await this.disable(`perte de ${net.toFixed(4)} SOL sur 24 h (limite ${this.C.maxDailyLossSol} SOL)`);
  }

  // Après un redémarrage : position vendue si des jetons sont encore détenus, sinon terminée.
  async #recover(t) {
    if (!this.wallet || t.wallet !== this.wallet.address) return log.warn(`Pump réel : position ${t.mint} sur le portefeuille ${t.wallet}, clé absente : à vendre à la main`);
    if (t.status === 'pending' || !t.p) return this.#cancel(t, 'redémarrage avant l\'achat');
    this.open.set(t.mint, t);
    const held = await this.#retry(() => this.#tokenBalance(t));
    if (!held) return this.#close(t, { exitReason: 'redémarrage : aucun jeton détenu', failedBuy: !t.openedAt, pnlSol: ((t.buyLamports ?? 0) + (t.sellLamports ?? 0)) / 1e9 });
    t.status = 'open';
    t.tokensBig = held;
    await this.#sell(t, 'reprise après un redémarrage');
  }

  // --- Réseau ---
  async #rpc(method, params, timeoutMs = 4000, url = this.url) {
    const r = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(text); } catch { /* pas du JSON */ }
    if (!j) { checkHelius(r.status, text); throw new Error(`${method} : réponse ${r.status}`); }
    if (j.error) throw new Error(`${method} : ${j.error.message}`);
    if (url === this.url) heliusOk();
    return j.result;
  }

  async #retry(fn, tries = 5, waitMs = 300) {
    for (let a = 1; ; a++) { try { return await fn(); } catch (e) { if (a >= tries) throw e; await sleep(waitMs * a); } }
  }

  async balance() { return (await this.#retry(() => this.#rpc('getBalance', [this.wallet.address, { commitment: 'confirmed' }]), 3)).value / 1e9; }

  async #tokenBalance(t) {
    const r = await this.#rpc('getAccountInfo', [ataOf(this.wallet.address, t.mint, t.p.program), { encoding: 'base64', commitment: 'confirmed' }]);
    return r?.value ? Buffer.from(r.value.data[0], 'base64').readBigUInt64LE(64) : 0n;
  }

  async #freshBlockhash(maxAgeMs = 8000) {
    if (!this.blockhash || Date.now() - this.blockhash.at > maxAgeMs) {
      const r = await this.#retry(() => this.#rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]), 4, 150);
      this.blockhash = { ...r.value, at: Date.now() };
    }
    return this.blockhash;
  }

  // Signe (pourboire Sender inclus), enregistre la signature, puis envoie par Sender et par le nœud normal ;
  // la même transaction est renvoyée jusqu'à ce qu'on connaisse son sort (une signature ne passe qu'une fois).
  async #submit(t, kind, instructions) {
    const { blockhash, lastValidBlockHeight } = await this.#freshBlockhash();
    const tip = tipInstruction(this.wallet.address, SENDER_TIP_ACCOUNTS[Math.floor(Math.random() * SENDER_TIP_ACCOUNTS.length)], this.C.sender.tipLamports);
    const tx = signTransaction(this.wallet, [...instructions, tip], blockhash);
    const rec = { kind, signature: tx.signature, lastValidBlockHeight, at: new Date() };
    t.txs.push(rec);
    this.trades.updateOne({ _id: t._id }, { $push: { txs: { ...rec } } }).catch((e) => log.warn(`Pump réel : signature non enregistrée (${e.message})`));
    const send = (url) => this.#rpc('sendTransaction', [tx.base64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], 2000, url);
    this.senderAt = Date.now();
    send(this.senderUrl).catch((e) => log.info(`Pump réel : Sender a refusé un envoi (${e.message})`));
    send(this.url).catch(() => {});
    const until = Date.now() + this.C.resendMaxSec * 1000;
    (async () => {
      while (!this.stopped && !rec.settled && Date.now() < until) {
        await sleep(this.C.resendMs);
        if (this.stopped || rec.settled) return;
        if (Date.now() - this.senderAt >= this.C.sender.minGapMs) { this.senderAt = Date.now(); send(this.senderUrl).catch(() => {}); }
        await send(this.url).catch(() => {});
      }
    })().catch(() => {});
    return rec;
  }

  async #wait(rec) {
    try {
      for (let n = 1; !this.stopped; n++) {
        const r = await this.#rpc('getSignatureStatuses', [[rec.signature], { searchTransactionHistory: n % 10 === 0 }]).catch(() => null);
        const v = r?.value?.[0];
        if (v && v.confirmationStatus !== 'processed') return { landed: true, err: v.err ?? null };
        if (n % 8 === 0) {
          const h = await this.#rpc('getBlockHeight', [{ commitment: 'confirmed' }]).catch(() => 0);
          if (h > rec.lastValidBlockHeight + 10) return { expired: true };
        }
        await sleep(this.C.statusMs);
      }
      return { stopped: true };
    } finally { rec.settled = true; }
  }

  // Effet d'une transaction confirmée sur le portefeuille (SOL en lamports, jetons du token).
  async #effect(t, signature) {
    const tx = await this.#retry(async () => {
      const x = await this.#rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
      if (!x) throw new Error('transaction pas encore lisible');
      return x;
    }, 8, 300);
    const amount = (list) => (list ?? []).filter((b) => b.owner === this.wallet.address && b.mint === t.mint).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
    return { lamports: tx.meta.postBalances[0] - tx.meta.preBalances[0], tokens: amount(tx.meta.postTokenBalances) - amount(tx.meta.preTokenBalances) };
  }

  async #set(t, set) { Object.assign(t, set); await this.trades.updateOne({ _id: t._id }, { $set: set }); }

  #run(t, promise) {
    promise.catch(async (e) => {
      log.warn(`Pump réel : ${t.mint} en échec (${e.message})`);
      // Achat en échec avant d'être envoyé : place libérée. Après : reprise (vente des jetons détenus), 3 fois au plus.
      if (t.status === 'pending') await this.#cancel(t, `erreur : ${e.message}`).catch(() => {});
      else if (['buying', 'open', 'selling'].includes(t.status) && (t.recoveries = (t.recoveries ?? 0) + 1) <= 3) {
        setTimeout(() => this.#run(t, this.#recover(t)), 3000);
      }
    });
  }

  async #say(html, t = null) {
    if (!this.telegram) return;
    await this.telegram.sendMessage(html, t?.alertMessageId ? { replyTo: t.alertMessageId } : {}).catch((e) => log.info(`Pump : message non envoyé (${e.message})`));
  }

  // --- Bilan (/pump) ---
  async summary(days = 1, now = Date.now()) {
    const since = new Date(now - days * 86_400_000);
    const docs = await this.trades.find({ status: 'closed', closedAt: { $gte: since } }).toArray();
    const sum = (mode) => {
      const d = docs.filter((x) => x.mode === mode && !x.interrupted);
      const done = d.filter((x) => !x.failedBuy);
      const net = d.reduce((a, x) => a + (x.pnlSol ?? 0), 0);
      return { n: done.length, failed: d.length - done.length, wins: done.filter((x) => x.pnlSol > 0).length, tp: done.filter((x) => x.takeProfit || /atteint/.test(x.exitReason ?? '')).length, net, stake: d.reduce((a, x) => a + (x.stakeSol ?? 0), 0) };
    };
    return { days, paper: sum('paper'), real: sum('real'), on: this.on, stake: this.stakeSol, open: this.open.size, maxOpen: this.maxOpen, config: this.C, creators: [...this.creators] };
  }
}

export function formatPump(s) {
  const line = (label, x) => (x.n || x.failed
    ? `${label} : <b>${x.n}</b> trade${x.n > 1 ? 's' : ''}, ${x.wins} gagnants (${Math.round((100 * x.wins) / Math.max(1, x.n))} %), ${x.tp} à ×${fr(s.config.takeProfitX)} · net <b>${sol(x.net)}</b> (${pct(x.stake ? (100 * x.net) / x.stake : 0)} de la mise)${x.failed ? ` · ${x.failed} achat(s) raté(s)` : ''}`
    : `${label} : aucun trade`);
  return [
    `🎯 <b>Pump · créateurs ${s.creators.map(short).join(', ')}</b> (${s.days} j)\nAchat à la création, vente à ×${fr(s.config.takeProfitX)} ou après ${fr(s.config.maxHoldSec)} s, mise fixe (gains non réinvestis).`,
    line('📝 Papier', s.paper),
    line('💶 Réel', s.real),
    s.on ? `🟢 Réel actif : ${s.stake} SOL par token, ${s.open} position(s) en cours sur ${s.maxOpen} au plus. /pump_off pour arrêter.` : '⚪ Réel arrêté. /pump_on [mise] pour l\'activer.',
  ].join('\n\n');
}
