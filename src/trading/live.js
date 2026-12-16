// Trading RÉEL sur les usines à tokens, règle « silence » : même signal que les variantes papier silence-1s / 2s / 3s,
// mais avec de vrais ordres, pour mesurer le délai réel d'une vente (config/trading.json, section live).
// Trois verrous : clé du portefeuille (SOLANA_PRIVATE_KEY, dans Railway seulement), live.enabled, et /reel_on sur Telegram.
// Déroulé : graduation -> achat au premier échange après entryDelaySec -> écoute du pool -> vente dès silenceMs sans échange.
// Gains encaissés au fur et à mesure (ladderEvery) et capital réinvesti d'un trade à l'autre (operators/capital.js).
// Rachat (reentry, bouton de l'interface, coupé par défaut) : après une vente sur silence, la position attend hors marché
// (statut « out ») ; si la flotte reprend et que le pool a gardé son SOL, la somme de la vente est rachetée (2 fois au plus).
// Sécurité : un seul achat par token, mise et nombre de positions plafonnés, perte maximale sur 24 h, signature enregistrée
// en base AVANT l'envoi de l'achat (un redémarrage reprend la position), ventes répétées jusqu'à confirmation.
import { log } from '../lib/logger.js';
import { decodeDamm, priceOf } from '../operators/watch.js';
import { PoolFeed } from '../operators/poolfeed.js';
import { tradingConfig, buyTokens, sellSol } from '../operators/paper.js';
import { capitalOf } from '../operators/capital.js';
import { loadWallet, signTransaction, ataOf, buyInstructions, sellInstructions, cleanupInstructions, tipInstruction, SENDER_TIP_ACCOUNTS, TOKEN, TOKEN_2022 } from './solana.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1)} %`;
const sol = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(4)} SOL`;
const secs = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const SAFE_EXTENSIONS = new Set(['metadataPointer', 'tokenMetadata']);
const ENGAGED = ['buying', 'open', 'selling', 'out', 'rebuying'];
const POOL_KEEP = 0.9975; // frais du pool mesurés : 0,25 % par échange
const PAPER = ['silence-1s', 'silence-2s', 'silence-3s'];

export class LiveTrader {
  constructor(db, watch, { telegram = null, config = tradingConfig.live, secret = process.env.SOLANA_PRIVATE_KEY, feed = null, fetchImpl = fetch, collections = {} } = {}) {
    this.trades = db.collection(collections.trades ?? 'live_trades');
    this.settings = db.collection(collections.settings ?? 'live_settings');
    this.paper = db.collection(collections.paper ?? 'paper_trades');
    this.telegram = telegram;
    this.watch = watch;
    this.takeProfitOn = false; // vente auto à takeProfitPct, réglée depuis l'interface (coupée par défaut)
    this.reentryOn = false; // rachat après une vente sur silence, réglé depuis l'interface (coupé par défaut)
    this.allowed = new Set(); // nouvelles configs d'une usine autorisées par l'utilisateur (/reel_usine_code)
    this.C = config;
    this.url = watch?.rpcUrl;
    // Helius Sender : chaque ordre part aussi par les connexions rapides de Helius (pourboire inclus dans la transaction).
    const key = (() => { try { return new URL(this.url).searchParams.get('api-key'); } catch { return null; } })();
    // Vente finale : tous les canaux de Sender, Jito compris (pourboire de 0,001 SOL).
    this.senderUrl = config.sender?.enabled && key ? `${config.sender.url}?api-key=${key}` : null;
    this.senderAt = 0;
    this.senderWarned = false;
    this.fetch = fetchImpl;
    this.on = false;
    this.resets = []; // remises à un capital de départ : [{ at, startSol }]
    this.money = { capital: config.stakeSol, aside: 0, net: 0, n: 0 };
    this.recent = []; // derniers trades terminés (interface)
    this.failures = 0;
    this.open = new Map(); // mint -> position (pending, buying, open, selling)
    this.timers = new Map(); // mint -> minuterie de silence
    this.sellingNow = new Set(); // ventes en cours dans ce processus
    this.blockhash = null;
    try { this.wallet = secret ? loadWallet(secret) : null; } catch (e) { this.wallet = null; this.walletError = e.message; }
    this.feed = feed ?? (watch?.wsUrl ? new PoolFeed({ url: watch.wsUrl, name: 'Réel' }) : null);
    if (this.feed) {
      this.feed.onUpdate = (address, s, swap) => this.onPool(address, s, swap);
      this.feed.isOwn = (address, before, after) => this.#isOwnSale(address, before, after);
    }
  }

  static async ensureIndexes(db, collections = {}) {
    await db.collection(collections.trades ?? 'live_trades').createIndexes([{ key: { status: 1 } }, { key: { closedAt: -1 } }]);
  }

  async start() {
    if (this.walletError) log.warn(`Réel : ${this.walletError}, trading réel impossible`);
    const s = await this.settings.findOne({ _id: 'state' });
    this.on = !!s?.on && !!this.wallet;
    this.resets = s?.resets ?? [];
    this.allowed = new Set(s?.allowed ?? []);
    this.takeProfitOn = !!s?.takeProfitOn;
    this.reentryOn = !!s?.reentryOn;
    await this.#refreshMoney();
    for (const t of await this.trades.find({ status: { $in: ['pending', ...ENGAGED] } }).toArray()) {
      // Achat pas encore envoyé au moment de l'arrêt : abandonné.
      if (t.status === 'pending') { await this.#set(t, { status: 'cancelled', closedAt: new Date(), exitReason: 'redémarrage avant l\'achat' }); continue; }
      if (!this.wallet || t.wallet !== this.wallet.address) { log.warn(`Réel : position ${t._id} en cours sur le portefeuille ${t.wallet}, dont la clé est absente : à vendre à la main`); continue; }
      this.open.set(t._id, t);
      this.feed?.watch(t.pool.pool);
      if (t.status === 'buying') this.#run(t, this.#confirmBuy(t));
      if (t.status === 'selling') this.#run(t, this.#sell(t, t.exitReason ?? 'reprise après un redémarrage'));
      if (t.status === 'rebuying') this.#run(t, this.#confirmRebuy(t));
    }
    this.timer = setInterval(() => this.tick().catch((e) => log.warn(`Réel : contrôle en échec (${e.message})`)), this.C.tickSec * 1000);
    if (this.on) log.notice(`Trading RÉEL actif : capital ${this.money.capital.toFixed(4)} SOL, portefeuille ${this.wallet.address}`);
  }

  // Capital en jeu et part mise de côté, recalculés depuis les trades terminés.
  async #refreshMoney() {
    const docs = await this.trades.find({ status: 'closed' }).sort({ closedAt: -1 }).toArray();
    const [first, ...resets] = this.resets;
    this.money = capitalOf(docs, { startSol: first?.startSol ?? this.C.stakeSol, minSol: this.C.minStakeSol, resets });
    this.recent = docs.slice(0, 10);
    return this.money;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const x of this.timers.values()) clearTimeout(x);
    this.feed?.stop();
  }

  // --- Commandes Telegram ---
  async enable(stake = null) {
    if (!this.C.enabled) return { error: 'section live désactivée dans config/trading.json' };
    if (!this.wallet) return { error: this.walletError ?? 'variable SOLANA_PRIVATE_KEY absente sur Railway' };
    if (stake != null && !(stake >= this.C.minStakeSol && stake <= this.C.maxStakeSol)) return { error: `la mise doit être entre ${this.C.minStakeSol} et ${this.C.maxStakeSol} SOL` };
    // Montant donné (ou tout premier démarrage) : nouveau capital de départ. Sinon on reprend avec le capital actuel.
    if (stake != null && this.open.size) return { error: 'un trade est en cours, changer le capital une fois qu\'il est terminé' };
    const resets = stake != null || !this.resets.length ? [...this.resets, { at: new Date(), startSol: stake ?? this.C.stakeSol }] : this.resets;
    const before = await this.#refreshMoney();
    const mise = resets === this.resets ? before.capital : resets.at(-1).startSol;
    if (mise < this.C.minStakeSol) return { error: `capital épuisé (${mise.toFixed(4)} SOL), envoyer /reel_on ${this.C.stakeSol} pour repartir avec ${this.C.stakeSol} SOL` };
    const balance = await this.balance();
    if (balance < mise + this.C.reserveSol) return { error: `solde insuffisant, ${balance.toFixed(4)} SOL pour une mise de ${mise} SOL et ${this.C.reserveSol} SOL de réserve` };
    await this.settings.updateOne({ _id: 'state' }, { $set: { on: true, resets, reason: null, at: new Date() } }, { upsert: true });
    this.on = true; this.resets = resets; this.failures = 0;
    await this.#refreshMoney();
    log.notice(`Trading RÉEL activé : capital ${mise.toFixed(4)} SOL`);
    return { balance };
  }

  // Nouvelle config d'une usine du réel (lien trouvé par l'observation) : achats seulement après l'accord de l'utilisateur.
  async allowFactory(code) {
    const want = String(code ?? '').toLowerCase();
    if (this.C.factories.includes(want) || this.allowed.has(want)) return { already: true };
    const link = [...(this.watch?.successors?.values() ?? [])].find((x) => x.config.slice(0, 8).toLowerCase() === want);
    if (!link) return { error: `« ${want} » n'est pas une nouvelle config d'une usine suivie` };
    if (!this.C.factories.includes(link.root)) return { error: `l'usine ${link.root} n'est pas dans le trading réel` };
    await this.settings.updateOne({ _id: 'state' }, { $set: { allowed: [...this.allowed, want] } }, { upsert: true });
    this.allowed.add(want);
    log.notice(`Trading RÉEL autorisé sur la config ${link.config} (${link.root})`);
    return { root: link.root };
  }

  // Vente automatique à takeProfitPct, activée ou coupée depuis l'interface ; s'applique aussi à la position en cours.
  async setTakeProfit(on) {
    if (this.C.takeProfitPct == null) return { error: 'objectif absent de config/trading.json' };
    this.takeProfitOn = !!on;
    await this.settings.updateOne({ _id: 'state' }, { $set: { takeProfitOn: this.takeProfitOn } }, { upsert: true });
    log.notice(`Réel : vente automatique à ${pct(this.C.takeProfitPct)} ${this.takeProfitOn ? 'activée' : 'désactivée'}`);
    await this.#send(`💶 <b>RÉEL</b> · vente automatique à ${pct(this.C.takeProfitPct)} <b>${this.takeProfitOn ? 'activée' : 'désactivée'}</b> depuis l'interface${this.open.size ? ' (position en cours comprise)' : ''}.`);
    return { on: this.takeProfitOn };
  }

  // Rachat après une vente sur silence, activé ou coupé depuis l'interface. Coupé : une position hors marché est terminée.
  async setReentry(on) {
    if (!this.C.reentry) return { error: 'rachat absent de config/trading.json' };
    this.reentryOn = !!on;
    await this.settings.updateOne({ _id: 'state' }, { $set: { reentryOn: this.reentryOn } }, { upsert: true });
    log.notice(`Réel : rachat après un faux signal ${this.reentryOn ? 'activé' : 'désactivé'}`);
    await this.#send(`💶 <b>RÉEL</b> · rachat après une vente sur silence (${this.C.reentry.max} fois au plus) <b>${this.reentryOn ? 'activé' : 'désactivé'}</b> depuis l'interface.`);
    return { on: this.reentryOn };
  }

  // Plus aucun achat ; les positions ouvertes gardent leur règle de sortie.
  async disable(reason = null) {
    this.on = false;
    await this.settings.updateOne({ _id: 'state' }, { $set: { on: false, reason, at: new Date() } }, { upsert: true });
    log.notice(`Trading RÉEL arrêté${reason ? ` : ${reason}` : ''}`);
    if (reason) await this.#send(`⛔ <b>RÉEL · achats arrêtés</b> : ${esc(reason)}. /reel_on pour reprendre.`);
    return null;
  }

  sellAll() {
    const list = [...this.open.keys()];
    for (const id of list) this.sellNow(id, 'vente demandée (/reel_vendre)');
    return list.length;
  }

  // Vente immédiate demandée par l'utilisateur (Telegram ou bouton de l'interface), quel que soit l'état de la position.
  sellNow(id, reason = 'vente demandée dans l\'interface') {
    const t = this.open.get(id);
    if (!t) return { error: 'position déjà terminée' };
    if (t.status === 'selling') return { ok: true, already: true };
    if (t.status === 'open') this.#run(t, this.#sell(t, reason));
    else if (t.status === 'out' && !t.ending) { t.ending = true; t.exitReason = `${t.exitReason}, puis ${reason} (hors position)`; this.#run(t, this.#close(t)); }
    else if (t.status === 'pending' && !t.ordered) this.#run(t, this.#cancel(t, 'achat annulé à la demande'));
    else t.sellAsap = reason; // achat en route : vendu dès qu'il est confirmé
    return { ok: true };
  }

  // --- Réseau ---
  async #rpc(method, params, timeoutMs = 4000, url = this.url) {
    const r = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => null);
    if (!j) throw new Error(`${method} : réponse ${r.status}`);
    if (j.error) throw Object.assign(new Error(`${method} : ${j.error.message}`), { rpc: true });
    return j.result;
  }

  async #retry(fn, tries = 5, waitMs = 400) {
    for (let a = 1; ; a++) { try { return await fn(); } catch (e) { if (a >= tries) throw e; await sleep(waitMs * a); } }
  }

  async balance() { return (await this.#retry(() => this.#rpc('getBalance', [this.wallet.address, { commitment: 'confirmed' }]), 3)).value / 1e9; }

  // Jetons détenus ; null si le compte n'existe pas (ou plus).
  async #tokenBalance(t) {
    const r = await this.#retry(() => this.#rpc('getAccountInfo', [ataOf(this.wallet.address, t._id, t.pool.program), { encoding: 'base64', commitment: 'confirmed' }]));
    return r?.value ? Buffer.from(r.value.data[0], 'base64').readBigUInt64LE(64) : null;
  }

  // Gardé frais pendant une position : la vente est signée sans attendre le réseau.
  async #freshBlockhash(maxAgeMs = 10_000) {
    if (!this.blockhash || Date.now() - this.blockhash.at > maxAgeMs) {
      const r = await this.#retry(() => this.#rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]), 4, 150);
      this.blockhash = { ...r.value, at: Date.now() };
    }
    return this.blockhash;
  }

  // Signe, enregistre la signature, puis envoie.
  async #submit(t, kind, instructions, { preflight = false } = {}) {
    const { blockhash, lastValidBlockHeight } = await this.#freshBlockhash();
    // Sender seulement pour la vente finale (sender.kinds) ; achat, paliers et fermeture : nœud normal, renvoyés en boucle, sans pourboire.
    const viaSender = !!this.senderUrl && !!this.C.sender?.kinds?.includes(kind);
    const senderUrl = viaSender ? this.senderUrl : null;
    if (viaSender) instructions = [...instructions, tipInstruction(this.wallet.address, SENDER_TIP_ACCOUNTS[Math.floor(Math.random() * SENDER_TIP_ACCOUNTS.length)], this.C.sender.tipLamports)];
    const tx = signTransaction(this.wallet, instructions, blockhash);
    const rec = { kind, signature: tx.signature, lastValidBlockHeight, at: new Date() };
    t.txs.push(rec);
    // Vente : enregistrement en parallèle (chaque dixième compte ; le solde de jetons suffit à reprendre après un arrêt).
    const saved = this.trades.updateOne({ _id: t._id }, { $push: { txs: { ...rec } } });
    if (kind === 'sell') saved.catch((e) => log.warn(`Réel : signature non enregistrée (${e.message})`)); else await saved;
    // Achat : simulé par le nœud d'abord (un achat refusé ne doit partir nulle part), puis Sender. Sinon les deux en même temps.
    const normal = this.#rpc('sendTransaction', [tx.base64, { encoding: 'base64', skipPreflight: !preflight, preflightCommitment: 'processed', maxRetries: 5 }]);
    if (viaSender && preflight) await normal;
    if (viaSender) this.#toSender(tx.base64, senderUrl, true);
    await normal;
    this.#resend(t, rec, tx.base64, senderUrl);
    return rec;
  }

  // Un envoi unique se perd parfois entre le nœud et les validateurs : la même transaction signée est renvoyée
  // jusqu'à ce qu'on connaisse son sort. Sans risque : une signature ne peut passer qu'une seule fois.
  #toSender(base64, url, force = false) {
    if (!force && Date.now() - this.senderAt < this.C.sender.minGapMs) return; // limite Helius : 5 envois par seconde
    this.senderAt = Date.now();
    this.#rpc('sendTransaction', [base64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], 2000, url).catch((e) => {
      if (this.senderWarned) return log.info(`Réel : Sender a refusé un envoi (${e.message})`);
      this.senderWarned = true;
      log.warn(`Réel : Helius Sender a refusé un envoi (${e.message}), l'envoi normal continue`);
    });
  }

  #resend(t, rec, base64, senderUrl = null) {
    const until = Date.now() + this.C.resendMaxSec * 1000;
    const loop = async () => {
      while (!this.stopped && !rec.settled && !['closed', 'cancelled'].includes(t.status) && Date.now() < until) {
        await sleep(this.C.resendMs);
        if (this.stopped || rec.settled || ['closed', 'cancelled'].includes(t.status)) return;
        if (senderUrl) this.#toSender(base64, senderUrl);
        await this.#rpc('sendTransaction', [base64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], 2000).catch(() => {});
      }
    };
    loop().catch(() => {});
  }

  async #statuses(recs, history = false) {
    const r = await this.#rpc('getSignatureStatuses', [recs.map((x) => x.signature), { searchTransactionHistory: history }]);
    return recs.map((rec, i) => { const v = r.value[i]; return { rec, slot: v?.slot, err: v?.err ?? null, landed: !!v && v.confirmationStatus !== 'processed' }; });
  }

  // Attend qu'un envoi soit confirmé, ou que son blockhash soit périmé (il ne pourra alors plus jamais passer).
  async #wait(rec) {
    try { return await this.#waitFor(rec); } finally { rec.settled = true; }
  }

  async #waitFor(rec) {
    for (let n = 1; !this.stopped; n++) {
      const [s] = await this.#statuses([rec], n % 10 === 1).catch(() => [{}]);
      if (s.landed) return s;
      if (n % 6 === 0) {
        const h = await this.#rpc('getBlockHeight', [{ commitment: 'confirmed' }]).catch(() => 0);
        if (h > rec.lastValidBlockHeight + 10) {
          const [last] = await this.#retry(() => this.#statuses([rec], true));
          return last.landed ? last : { expired: true };
        }
      }
      await sleep(this.C.statusMs);
    }
    return { stopped: true };
  }

  // Effet réel d'une transaction sur le portefeuille, lu dans la transaction confirmée.
  async #effect(t, signature) {
    const tx = await this.#retry(async () => {
      const x = await this.#rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
      if (!x) throw new Error('transaction pas encore lisible');
      return x;
    }, 8, 300);
    const amount = (list) => (list ?? []).filter((b) => b.owner === this.wallet.address && b.mint === t._id).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
    return { lamports: tx.meta.postBalances[0] - tx.meta.preBalances[0], tokens: amount(tx.meta.postTokenBalances) - amount(tx.meta.preTokenBalances) };
  }

  async #set(t, set) { Object.assign(t, set); await this.trades.updateOne({ _id: t._id }, { $set: set }); }

  #run(t, promise) { promise.catch((e) => log.warn(`Réel : ${t._id} en échec (${e.message})`)); }

  // --- Entrée ---
  // Graduation d'une usine suivie (appelé par l'observation, sans attendre).
  async onGraduation(c, now = Date.now()) {
    if (!this.on || !this.wallet || !this.feed || !c.dammPool) return null;
    const code = c.config.slice(0, 8).toLowerCase();
    if (!this.C.factories.includes(code) && !(this.allowed.has(code) && this.C.factories.includes(c.root))) return null;
    if (this.open.has(c._id) || this.open.size >= this.C.maxOpen || this.money.empty) return null;
    const t = { _id: c._id, config: c.config, decimals: c.decimals, wallet: this.wallet.address, stakeSol: Math.floor(this.money.capital * 1e6) / 1e6, alertMessageId: c.messageId ?? null, status: 'pending', signalAt: new Date(now), buyFrom: new Date(new Date(c.migratedAt ?? now).getTime() + (this.C.entryDelayByFactory?.[code] ?? this.C.entryDelayByFactory?.[c.root] ?? this.C.entryDelaySec) * 1000), pool: { pool: c.dammPool, mint: c._id }, txs: [] };
    this.open.set(c._id, t); // place réservée tout de suite
    try {
      await this.trades.insertOne({ ...t }); // identifiant unique : jamais deux achats du même token, même pendant un redéploiement
    } catch (e) {
      this.open.delete(c._id);
      if (e.code === 11000) return null;
      throw e;
    }
    try {
      const pool = await this.#retry(() => this.#rpc('getAccountInfo', [c.dammPool, { encoding: 'base64', commitment: 'confirmed' }]));
      const mint = (await this.#retry(() => this.#rpc('getAccountInfo', [c._id, { encoding: 'jsonParsed', commitment: 'confirmed' }]))).value;
      const info = mint.data.parsed.info;
      if (![TOKEN, TOKEN_2022].includes(mint.owner) || info.freezeAuthority || (info.extensions ?? []).some((e) => !SAFE_EXTENSIONS.has(e.extension))) return await this.#cancel(t, 'token refusé : gel possible ou extension non prévue');
      const d = decodeDamm(Buffer.from(pool.value.data[0], 'base64'));
      await this.#set(t, { pool: { ...t.pool, program: mint.owner, tokenVault: d.tokenVault, solVault: d.solVault } });
      this.feed.watch(c.dammPool);
      return t;
    } catch (e) {
      return this.#cancel(t, `préparation en échec (${e.message})`);
    }
  }

  async #cancel(t, reason) {
    this.#forget(t);
    log.notice(`Réel : pas d'achat de ${t._id} (${reason})`);
    await this.#set(t, { status: 'cancelled', closedAt: new Date(), exitReason: reason });
    return null;
  }

  #forget(t) {
    this.open.delete(t._id);
    clearTimeout(this.timers.get(t._id));
    this.timers.delete(t._id);
    this.feed?.unwatch(t.pool.pool);
  }

  // Résultat net des trades fermés sur 24 h ; un résultat illisible compte comme une perte totale.
  async #dayPnl(now = Date.now()) {
    const docs = await this.trades.find({ status: 'closed', closedAt: { $gte: new Date(now - 86400_000) } }).toArray();
    return docs.reduce((a, d) => a + (d.pnlSol ?? -d.stakeSol), 0);
  }

  async #buy(t) {
    const [day, balance] = await Promise.all([this.#dayPnl(), this.balance()]);
    if (!this.on) return this.#cancel(t, 'trading réel arrêté');
    if (t.sellAsap) return this.#cancel(t, 'achat annulé à la demande');
    if (-day >= this.C.maxDailyLossSol - 1e-9) {
      await this.#cancel(t, 'limite de perte sur 24 h');
      return this.disable(`perte maximale de ${this.C.maxDailyLossSol} SOL sur 24 h atteinte (${sol(day)})`);
    }
    if (balance < t.stakeSol + this.C.reserveSol) { await this.#cancel(t, 'solde insuffisant'); return this.disable(`solde du portefeuille insuffisant (${balance.toFixed(4)} SOL)`); }
    const s = this.feed.pools.get(t.pool.pool);
    if (!s?.live || s.sol < this.C.minPoolSol || !this.feed.alive()) return this.#cancel(t, 'pool trop petit ou écoute coupée au moment d\'acheter');
    const price = priceOf(s.sqrt, t.decimals);
    const expected = buyTokens(t.stakeSol, price, s.sol) * 10 ** t.decimals;
    const set = { status: 'buying', buySignalAt: new Date(), quotePrice: price, buyPoolSol: s.sol };
    // Seulement si personne ne l'a fait ou annulé entre-temps (ancien et nouveau processus pendant un redéploiement).
    const claim = await this.trades.updateOne({ _id: t._id, status: 'pending' }, { $set: set });
    if (!claim.modifiedCount) { this.#forget(t); return null; }
    Object.assign(t, set);
    try {
      // Vérifié par le nœud avant diffusion (preflight) : un achat voué à l'échec ne part pas et ne coûte rien.
      await this.#submit(t, 'buy', buyInstructions(this.wallet.address, t.pool, { lamports: Math.round(t.stakeSol * 1e9), minOut: BigInt(Math.floor(expected * (1 - this.C.buySlippagePct / 100))), priorityLamports: this.C.buyPriorityLamports }), { preflight: true });
    } catch (e) {
      // Rien n'est parti : annulé. Toute autre erreur est ambiguë : l'achat est peut-être passé, on attend de savoir.
      if (!t.txs.length || (e.rpc && /simulation failed/i.test(e.message))) { await this.#cancel(t, `achat refusé (${e.message.slice(0, 150)})`); return this.#failure(); }
      log.warn(`Réel : envoi d'achat en erreur, vérification en cours (${e.message})`);
    }
    return this.#confirmBuy(t);
  }

  async #confirmBuy(t) {
    const rec = t.txs.find((x) => x.kind === 'buy');
    const s = rec ? await this.#wait(rec) : { expired: true };
    if (s.stopped) return null;
    if (s.expired || s.err) {
      const cost = s.err ? (await this.#effect(t, rec.signature).catch(() => ({ lamports: 0 }))).lamports / 1e9 : 0;
      this.#forget(t);
      await this.#set(t, { status: s.err ? 'closed' : 'cancelled', failedBuy: true, closedAt: new Date(), pnlSol: cost, exitReason: s.err ? 'achat échoué (prix trop différent ou pool vidé)' : 'achat jamais passé' });
      await this.#send(`💶 ⚪ <b>RÉEL · achat non passé</b> <code>${esc(t._id)}</code> (${esc(t.exitReason)})`, t);
      return this.#failure();
    }
    this.failures = 0;
    const tokens = await this.#effect(t, rec.signature).then((e) => e.tokens).catch(() => this.#tokenBalance(t));
    const buyMs = this.#landedMs(s.slot, t.buySignalAt);
    await this.#set(t, { status: 'open', openedAt: new Date(), buySlot: s.slot, buyMs, tokens: String(tokens ?? 0n), tokensLeft: String(tokens ?? 0n), step: 0, sells: [], peakPct: 0 });
    // Minuterie de vente armée avant tout message.
    if (t.deadSlot) this.#run(t, this.#sell(t, 'pool vidé pendant l\'achat')); else if (t.sellAsap) this.#run(t, this.#sell(t, t.sellAsap)); else this.#armSilence(t);
    log.notice(`Réel : achat de ${t._id}, ${t.stakeSol} SOL${buyMs != null ? ` en ${secs(buyMs)}` : ''}`);
    await this.#send(`💶 <b>RÉEL · achat</b> <code>${esc(t._id)}</code>\n<b>${t.stakeSol} SOL</b>${buyMs != null ? ` · passé en ${secs(buyMs)}` : ''} · pool ${t.buyPoolSol?.toFixed(1) ?? '?'} SOL · <a href="https://solscan.io/tx/${rec.signature}">transaction</a>\n${Math.round(this.C.ladderEvery.sell * 100)} % vendus tous les ${pct(this.C.ladderEvery.pct)}, le reste dès ${secs(this.C.silenceMs)} sans échange${this.takeProfitOn && this.C.takeProfitPct != null ? ` ou à ${pct(this.C.takeProfitPct)}` : ''} · /reel_vendre pour vendre maintenant`, t);
    return t;
  }

  // Trois achats ratés de suite : quelque chose ne va pas, on arrête.
  async #failure() { return ++this.failures >= 3 ? this.disable('3 achats ratés de suite') : null; }

  // Durée entre un instant et l'arrivée du slot où la transaction est passée (mesurée sur nos propres notifications).
  #landedMs(slot, from) {
    const at = this.feed?.slotTimes?.get(slot);
    return at && from ? Math.max(0, at - new Date(from).getTime()) : null;
  }

  // --- Écoute du pool ---
  onPool(address, s, swap) {
    const t = [...this.open.values()].find((x) => x.pool.pool === address);
    if (!t) return;
    const now = Date.now();
    if (s.liquidity === 0n || s.sol < this.C.deadPoolSol) {
      if (t.deadSlot) return;
      t.deadSlot = s.slot;
      if (t.status === 'pending' && !t.ordered) this.#run(t, this.#cancel(t, 'pool vidé avant l\'achat'));
      else if (t.status === 'open') this.#run(t, this.#sell(t, 'pool vidé par l\'usine (rug)'));
      else if (t.status === 'out' && !t.ending) { t.ending = true; t.exitReason = `${t.exitReason}, pas de rachat (pool vidé ensuite)`; this.#run(t, this.#close(t)); }
      return;
    }
    if (!swap) return;
    if (t.status === 'out') {
      // La flotte reprend : rachat si assez d'échanges et si le pool a gardé son SOL (sinon c'est l'usine qui vend).
      const R = this.C.reentry;
      t.outSwaps = (t.outSwaps ?? 0) + 1;
      if (!this.reentryOn || t.rebuyOrdered || t.outSwaps < R.swaps || s.sol < t.outPoolSol * R.minPoolRatio) return;
      t.rebuyOrdered = true;
      this.#run(t, this.#rebuy(t).catch(async (e) => { if (t.status === 'out') await this.#close(t); throw e; }));
      return;
    }
    if (t.status === 'pending') {
      if (t.ordered || !t.pool.program || now < new Date(t.buyFrom).getTime()) return;
      t.ordered = true;
      this.#run(t, this.#buy(t).catch(async (e) => { if (t.status === 'pending') await this.#cancel(t, 'achat en échec'); throw e; }));
      return;
    }
    this.#armSilence(t);
    this.#ladder(t, s);
  }

  // Valeur de `tokens` (unités brutes) vendus maintenant, en SOL, impact de prix et frais du pool compris.
  #worth(t, tokens, s) { return s?.live && s.sol > 0 ? sellSol(Number(tokens) / 10 ** t.decimals, priceOf(s.sqrt, t.decimals), s.sol) * POOL_KEEP : 0; }

  // Gains encaissés au fur et à mesure : une petite part de la position de départ à chaque palier franchi.
  #ladder(t, s) {
    if (t.status !== 'open' || !s.live) return;
    const p = (this.#worth(t, t.tokens, s) / t.stakeSol - 1) * 100;
    const realized = (t.sells ?? []).reduce((a, x) => a + (x.sol ?? 0), 0);
    t.lastPct = ((realized + this.#worth(t, t.tokensLeft ?? t.tokens, s)) / t.stakeSol - 1) * 100;
    if (p > (t.peakPct ?? 0)) t.peakPct = p;
    // Objectif atteint, si activé dans l'interface : tout le reste est vendu d'un coup (demande de l'utilisateur, +100 %).
    if (this.takeProfitOn && this.C.takeProfitPct != null && p >= this.C.takeProfitPct) { this.#run(t, this.#sell(t, `objectif ${pct(this.C.takeProfitPct)} atteint`)); return; }
    const e = this.C.ladderEvery;
    const steps = e ? Math.floor(p / e.pct) - (t.step ?? 0) : 0;
    if (steps <= 0 || t.partial) return; // un seul palier en route à la fois ; les suivants partent au prochain échange
    const left = BigInt(t.tokensLeft);
    let amount = (BigInt(t.tokens) * BigInt(Math.round(e.sell * steps * 10_000))) / 10_000n;
    if (amount > left) amount = left;
    if (amount <= 0n) return;
    t.partial = { amount, from: t.step ?? 0, steps, label: pct((t.step + steps) * e.pct) };
    this.#run(t, this.#sellPart(t, this.#worth(t, amount, s)).finally(() => { t.partial = null; }));
  }

  async #sellPart(t, expectedSol) {
    const part = t.partial;
    t.step = part.from + part.steps;
    const n = t.txs.length;
    try {
      // Priorité légèrement différente à chaque palier : deux transactions ne peuvent pas être identiques.
      await this.#submit(t, 'partial', sellInstructions(this.wallet.address, t.pool, { amount: part.amount, minOut: BigInt(Math.max(1, Math.floor(expectedSol * 0.85e9))), priorityLamports: this.C.partialPriorityLamports + t.step * 200 }));
    } catch (e) { log.info(`Réel : envoi d'un palier en erreur (${e.message})`); }
    const rec = t.txs.slice(n).find((x) => x.kind === 'partial');
    const s = rec ? await this.#wait(rec) : { expired: true };
    if (s.stopped) return;
    if (s.expired || s.err) { if (t.status === 'open') t.step = part.from; return; } // palier pas passé : retenté si le prix y est encore
    const effect = await this.#effect(t, rec.signature).catch(() => null);
    t.tokensLeft = String(BigInt(t.tokensLeft) - part.amount);
    const sale = { t: Date.now(), frac: this.C.ladderEvery.sell * part.steps, sol: effect ? effect.lamports / 1e9 : expectedSol, label: part.label };
    t.sells.push(sale);
    await this.trades.updateOne({ _id: t._id }, { $set: { tokensLeft: t.tokensLeft, step: t.step, sells: t.sells, peakPct: t.peakPct } });
    t.partial = null;
    if (BigInt(t.tokensLeft) <= 0n && t.status === 'open') await this.#sell(t, 'tout vendu par paliers');
  }

  // Notre petite vente fait bouger le prix : sans ça, elle passerait pour de l'activité de l'usine et retarderait la sortie.
  #isOwnSale(address, before, after) {
    const t = [...this.open.values()].find((x) => x.pool.pool === address);
    if (!t?.partial || t.partial.seen || after.sqrt >= before) return false;
    const L = Number(after.liquidity);
    const tokensIn = L / Number(after.sqrt) - L / Number(before);
    if (Math.abs(tokensIn / Number(t.partial.amount) - 1) > 0.005) return false;
    t.partial.seen = true;
    return true;
  }

  #armSilence(t) {
    const s = this.feed.pools.get(t.pool.pool);
    if (t.status !== 'open' || !s?.lastSwapAt) return;
    clearTimeout(this.timers.get(t._id));
    this.timers.set(t._id, setTimeout(() => this.#onSilence(t), Math.max(0, this.C.silenceMs - (Date.now() - s.lastSwapAt))));
  }

  #onSilence(t) {
    const s = this.feed.pools.get(t.pool.pool);
    if (t.status !== 'open' || !s?.lastSwapAt) return;
    const quiet = Date.now() - s.lastSwapAt;
    if (quiet < this.C.silenceMs) { this.#armSilence(t); return; }
    // Connexion figée : ce silence ne prouve rien, nouvel essai dans un instant (blindSellSec prend le relais si ça dure).
    if (!this.feed.alive()) { this.timers.set(t._id, setTimeout(() => this.#onSilence(t), 200)); return; }
    t.silenceExit = true;
    this.#run(t, this.#sell(t, `plus d'échange depuis ${secs(quiet)}`));
  }

  async tick(now = Date.now()) {
    // Blockhash renouvelé en continu pendant une position : rien à attendre au moment de vendre.
    if ([...this.open.values()].some((t) => ENGAGED.includes(t.status))) this.#freshBlockhash(4000).catch(() => {});
    for (const t of [...this.open.values()]) {
      if (t.status === 'pending' && !t.ordered && now > new Date(t.buyFrom).getTime() + 60_000) await this.#cancel(t, 'aucun échange au moment d\'acheter');
      // Vente interrompue par une erreur : reprise.
      if (t.status === 'selling' && !this.sellingNow.has(t._id)) this.#run(t, this.#sell(t, t.exitReason));
      // Hors position : fin si le rachat est coupé, si la flotte ne reprend pas ou après la durée maximale.
      if (t.status === 'out' && !t.rebuyOrdered && !t.ending && (!this.reentryOn || now - new Date(t.outAt).getTime() > this.C.reentry.waitSec * 1000 || now - new Date(t.openedAt).getTime() > this.C.maxHoldMin * 60_000)) {
        t.ending = true;
        t.exitReason = `${t.exitReason}, ${this.reentryOn ? 'pas de reprise de la flotte' : 'rachat désactivé'}`;
        this.#run(t, this.#close(t));
      }
      if (t.status !== 'open') continue;
      const s = this.feed.pools.get(t.pool.pool);
      if (t.lastPct != null) { (t.spark ??= []).push(Math.round(t.lastPct * 10) / 10); if (t.spark.length > 1800) t.spark.shift(); }
      if (s?.live && this.feed.alive(now, 3000)) t.blindSince = null; else t.blindSince ??= now;
      if (now - new Date(t.openedAt).getTime() > this.C.maxHoldMin * 60_000) this.#run(t, this.#sell(t, `durée maximale (${this.C.maxHoldMin} min)`));
      // Sans l'écoute du pool, le signal de sortie serait manqué : mieux vaut vendre que rester à l'aveugle.
      else if (t.blindSince && now - t.blindSince > this.C.blindSellSec * 1000) this.#run(t, this.#sell(t, `écoute du pool coupée depuis ${this.C.blindSellSec} s`));
    }
  }

  // --- Sortie ---
  async #sell(t, reason) {
    if (this.sellingNow.has(t._id)) return;
    this.sellingNow.add(t._id);
    try {
      clearTimeout(this.timers.get(t._id));
      const resumed = t.status === 'selling';
      if (!resumed) {
        const set = { status: 'selling', exitReason: reason, exitSignalAt: new Date(), exitSignalSlot: this.feed.slot, lastSwapSlot: this.feed.pools.get(t.pool.pool)?.lastSwapSlot ?? null };
        Object.assign(t, set);
        this.trades.updateOne({ _id: t._id }, { $set: set }).catch((e) => log.warn(`Réel : signal de vente non enregistré (${e.message})`));
      }
      // Un palier encore en route vend sa part lui-même : on ne vend que le reste, sinon la vente serait refusée (solde).
      const inRoute = () => t.partial?.amount ?? 0n;
      let amount = resumed || !BigInt(t.tokens ?? 0) ? await this.#tokenBalance(t) : BigInt(t.tokensLeft ?? t.tokens) - inRoute();
      for (let attempt = 1; amount && !this.stopped; attempt++) {
        const s = this.feed.pools.get(t.pool.pool);
        if (t.deadSlot || (!s?.live && await this.#poolEmpty(t))) break; // plus rien à récupérer
        // Premier essai protégé contre un prix absurde ; ensuite on prend ce qu'il y a.
        const expected = s?.live ? sellSol(Number(amount) / 10 ** t.decimals, priceOf(s.sqrt, t.decimals), s.sol) * 1e9 : 0;
        const minOut = attempt === 1 ? BigInt(Math.max(1, Math.floor(expected * (1 - this.C.sellSlippagePct / 100)))) : 1n;
        const priorityLamports = Math.min(this.C.sellPriorityLamports * attempt, this.C.maxPriorityLamports);
        try { await this.#submit(t, 'sell', sellInstructions(this.wallet.address, t.pool, { amount, minOut, priorityLamports })); } catch (e) { log.warn(`Réel : envoi de vente en erreur (${e.message})`); }
        if (await this.#waitSale(t, this.C.sellRetryMs)) {
          // Un palier qui n'est finalement pas passé laisse des jetons : vendus aussi.
          for (let i = 0; i < 200 && t.partial && !this.stopped; i++) await sleep(this.C.statusMs);
          const left = await this.#tokenBalance(t).catch(() => null);
          if (!left || left < BigInt(t.tokens || 0) / 100n) break;
          amount = left;
          this.blockhash = null;
          continue;
        }
        if (this.stopped) return;
        // Le solde fait foi : à zéro, une des ventes est passée.
        amount = await this.#tokenBalance(t).catch(() => amount);
        this.blockhash = null; // un nouvel essai doit être une transaction différente
        if (attempt === 6) { log.warn(`Réel : vente de ${t._id} toujours pas passée après ${attempt} essais`); this.#run(t, this.#send(`🚨 <b>RÉEL · vente bloquée</b> <code>${esc(t._id)}</code> après ${attempt} essais. Le bot continue ; tu peux aussi vendre depuis ton portefeuille.`, t)); }
        if (attempt >= 6) await sleep(this.C.sellRetryMs * 2);
      }
      if (!this.stopped && !(await this.#goOut(t))) await this.#close(t); // sinon : reprise au redémarrage (statut « selling »)
    } finally {
      this.sellingNow.delete(t._id);
    }
  }

  // Vente sur silence passée : la position attend hors marché un rachat possible (au lieu d'être terminée).
  async #goOut(t) {
    const R = this.C.reentry;
    if (!R || !this.reentryOn || !t.silenceExit || (t.reentries ?? 0) >= R.max || t.deadSlot || t.sellAsap) return false;
    const from = t.roundFrom ?? 0;
    const rec = t.txs.slice(from).filter((x) => x.kind === 'sell' && x.done).at(-1);
    const effect = rec ? await this.#effect(t, rec.signature).catch(() => null) : null;
    const left = await this.#tokenBalance(t).catch(() => null);
    if (!effect || effect.lamports <= 0 || (left ?? 0n) > BigInt(t.tokens || 0) / 100n) { log.info(`Réel : pas de mise hors position de ${t._id} (${!effect ? 'vente illisible' : effect.lamports <= 0 ? 'vente nulle' : 'jetons restants'})`); return false; }
    const s = this.feed.pools.get(t.pool.pool);
    const set = { status: 'out', outAt: new Date(), outSol: effect.lamports / 1e9, outPoolSol: s?.sol ?? 0, outSwaps: 0, tokensLeft: '0', silenceExit: false };
    Object.assign(t, set, { rebuyOrdered: false });
    await this.#set(t, set);
    log.notice(`Réel : ${t._id} vendu sur silence, rachat possible si la flotte reprend (${(t.reentries ?? 0) + 1}/${R.max})`);
    await this.#send(`💶 ⏸ <b>RÉEL · vendu sur silence</b> <code>${esc(t._id)}</code>
${set.outSol.toFixed(4)} SOL récupérés · ${esc(t.exitReason)}
Rachat si la flotte reprend et que le pool garde son SOL (${(t.reentries ?? 0) + 1}/${R.max}), sinon trade terminé dans ${Math.round(R.waitSec / 60)} min.`, t);
    return true;
  }

  // Rachat avec la somme de la dernière vente sur silence (jamais plus que ce qu'il y a sur le portefeuille).
  async #rebuy(t) {
    const R = this.C.reentry;
    const s = this.feed.pools.get(t.pool.pool);
    const balance = await this.balance();
    const spend = Math.min(t.outSol, balance - this.C.reserveSol);
    if (t.status !== 'out') return null;
    if (!s?.live || !this.feed.alive() || spend < this.C.minStakeSol / 2) { t.exitReason = `${t.exitReason}, rachat impossible (${!s?.live ? 'écoute coupée' : 'solde trop bas'})`; return this.#close(t); }
    const price = priceOf(s.sqrt, t.decimals);
    const expected = buyTokens(spend, price, s.sol) * 10 ** t.decimals;
    const set = { status: 'rebuying', reentries: (t.reentries ?? 0) + 1, rebuySignalAt: new Date(), roundFrom: t.txs.length, rebuySol: spend };
    Object.assign(t, set);
    await this.#set(t, set);
    try {
      await this.#submit(t, 'rebuy', buyInstructions(this.wallet.address, t.pool, { lamports: Math.round(spend * 1e9), minOut: BigInt(Math.floor(expected * (1 - this.C.buySlippagePct / 100))), priorityLamports: this.C.buyPriorityLamports + t.reentries * 100 }), { preflight: true });
    } catch (e) {
      if (!t.txs.slice(t.roundFrom).length || (e.rpc && /simulation failed/i.test(e.message))) { t.exitReason = `${t.exitReason}, rachat refusé`; return this.#close(t); }
      log.warn(`Réel : envoi du rachat en erreur, vérification en cours (${e.message})`);
    }
    return this.#confirmRebuy(t);
  }

  async #confirmRebuy(t) {
    const rec = t.txs.slice(t.roundFrom ?? 0).find((x) => x.kind === 'rebuy');
    const s = rec ? await this.#wait(rec) : { expired: true };
    if (s.stopped) return null;
    if (s.expired || s.err) { t.exitReason = `${t.exitReason}, rachat non passé`; return this.#close(t); }
    const tokens = await this.#effect(t, rec.signature).then((e) => e.tokens).catch(() => this.#tokenBalance(t));
    const buyMs = this.#landedMs(s.slot, t.rebuySignalAt);
    // t.tokens reste la position de départ : repère des paliers ; tokensLeft = ce qu'on détient maintenant.
    await this.#set(t, { status: 'open', tokensLeft: String(tokens ?? 0n), exitReason: null, rebuyOrdered: false });
    if (t.deadSlot) this.#run(t, this.#sell(t, 'pool vidé pendant le rachat')); else if (t.sellAsap) this.#run(t, this.#sell(t, t.sellAsap)); else this.#armSilence(t);
    log.notice(`Réel : rachat de ${t._id} (${t.reentries}/${this.C.reentry.max}), ${t.rebuySol.toFixed(4)} SOL${buyMs != null ? ` en ${secs(buyMs)}` : ''}`);
    await this.#send(`💶 ▶️ <b>RÉEL · rachat (${t.reentries}/${this.C.reentry.max})</b> <code>${esc(t._id)}</code>
<b>${t.rebuySol.toFixed(4)} SOL</b>${buyMs != null ? ` · passé en ${secs(buyMs)}` : ''} · la flotte a repris · <a href="https://solscan.io/tx/${rec.signature}">transaction</a>`, t);
    return t;
  }

  // Le pool est-il vidé ? (lecture directe quand l'écoute est coupée)
  async #poolEmpty(t) {
    const r = await this.#rpc('getAccountInfo', [t.pool.pool, { encoding: 'base64', commitment: 'processed' }]).catch(() => null);
    return !!r?.value && decodeDamm(Buffer.from(r.value.data[0], 'base64')).liquidity === 0n;
  }

  // Attend qu'une des ventes envoyées passe ; faux si aucune n'est passée à temps ou si toutes sont refusées.
  async #waitSale(t, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until && !this.stopped) {
      await sleep(this.C.statusMs);
      const recs = t.txs.filter((x) => x.kind === 'sell' && !x.failed && !x.done).slice(-20);
      if (!recs.length) return false;
      const list = await this.#statuses(recs).catch(() => []);
      const ok = list.filter((x) => x.landed && !x.err);
      if (ok.length) { for (const x of ok) x.rec.done = true; for (const x of t.txs) if (x.kind === 'sell') x.settled = true; return true; }
      for (const x of list) if (x.landed && x.err) { x.rec.failed = true; x.rec.settled = true; }
      if (recs.every((x) => x.failed)) return false;
    }
    return false;
  }

  async #close(t) {
    for (let i = 0; i < 200 && t.partial && !this.stopped; i++) await sleep(this.C.statusMs); // palier en route : son sort compte dans le résultat
    let lost = false;
    let list = await this.#retry(() => this.#statuses(t.txs, true));
    // Vente du dernier tour (après le dernier rachat) : sinon les jetons rachetés seraient comptés vendus à tort.
    const sale = list.find((x, i) => i >= (t.roundFrom ?? 0) && x.rec.kind === 'sell' && x.landed && !x.err);
    // Caution du compte de jetons récupérée (~0,002 SOL). Un reste n'est brûlé que si la vente est faite ou le pool vidé.
    try {
      const left = await this.#tokenBalance(t);
      lost = !sale && left > 0n;
      if (left !== null && (sale || left === 0n || t.deadSlot || await this.#poolEmpty(t))) {
        this.blockhash = null;
        await this.#wait(await this.#submit(t, 'close', cleanupInstructions(this.wallet.address, t.pool, { amount: left })));
        list = await this.#retry(() => this.#statuses(t.txs, true));
      }
    } catch (e) { log.info(`Réel : compte de jetons non fermé (${e.message})`); }
    // Résultat exact : somme de ce que chaque transaction a changé sur le portefeuille, frais compris.
    let lamports = 0, pnlSol = null;
    try {
      for (const x of list) if (x.landed) lamports += (await this.#effect(t, x.rec.signature)).lamports;
      pnlSol = lamports / 1e9;
    } catch (e) { log.warn(`Réel : résultat de ${t._id} illisible (${e.message})`); }
    const slot = sale?.slot ?? null;
    const set = {
      status: 'closed', closedAt: new Date(), rug: lost, peakPct: t.peakPct ?? null, step: t.step ?? 0, sells: t.sells ?? [], pnlSol, pnlPct: pnlSol == null ? null : (pnlSol / t.stakeSol) * 100,
      sellSlot: slot, sellMs: this.#landedMs(slot, t.exitSignalAt), sellSlots: slot && t.exitSignalSlot ? slot - t.exitSignalSlot : null, deadSlot: t.deadSlot ?? null,
      holdMin: t.openedAt ? (Date.now() - new Date(t.openedAt).getTime()) / 60000 : 0, attempts: t.txs.filter((x) => x.kind === 'sell').length, reentries: t.reentries ?? 0, exitReason: t.exitReason ?? null,
    };
    await this.#set(t, set);
    const m = await this.#refreshMoney();
    this.#forget(t);
    const result = pnlSol == null ? 'résultat à vérifier dans le portefeuille' : `<b>${pct(set.pnlPct)}</b> (${sol(pnlSol)}, tous frais compris)`;
    log.notice(`Réel : ${lost ? 'perte' : 'vente'} de ${t._id}, ${pnlSol == null ? 'résultat illisible' : `${sol(pnlSol)} (${pct(set.pnlPct)})`}${set.sellMs != null ? `, vente passée en ${secs(set.sellMs)}` : ''}`);
    await this.#send(`💶 ${pnlSol > 0 ? '🟢' : '🔴'} <b>RÉEL · ${lost ? `rug${set.sells.length ? ', reste perdu' : ', position perdue'}` : 'vente'}</b> <code>${esc(t._id)}</code>\n${result} en ${set.holdMin.toFixed(1)} min · ${esc(t.exitReason)}\n${sale ? `Vente passée en <b>${set.sellMs != null ? secs(set.sellMs) : '?'}</b> après le signal (${set.sellSlots ?? '?'} slots, ${set.attempts} essai(s))` : `${set.attempts} essai(s) de vente`}${set.sells.length ? `\n${set.sells.length} vente(s) par paliers : ${set.sells.reduce((a, x) => a + x.sol, 0).toFixed(4)} SOL encaissés en route` : ''}\nCapital pour le prochain trade <b>${m.capital.toFixed(4)} SOL</b> · mis de côté ${m.aside.toFixed(4)} SOL`, t);
    if (m.empty && this.on) await this.disable(`capital épuisé (${m.capital.toFixed(4)} SOL). Pour repartir : /reel_on ${this.C.stakeSol}`);
  }

  async #send(html, t = null) {
    if (!this.telegram) return;
    await this.telegram.sendMessage(html, t?.alertMessageId ? { replyTo: t.alertMessageId } : {}).catch((e) => log.warn(`Réel : message non envoyé (${e.message})`));
  }

  // --- Bilan (/reel) : délai réel des ventes, et mêmes tokens dans les variantes papier 1 s / 2 s / 3 s ---
  async summary(days = 7, now = Date.now()) {
    const docs = await this.trades.find({ status: 'closed', closedAt: { $gte: new Date(now - days * 86400_000) } }).sort({ closedAt: -1 }).toArray();
    const real = docs.filter((d) => !d.failedBuy);
    const ids = real.flatMap((d) => PAPER.map((v) => `${v}:${d._id}`));
    const paper = new Map((ids.length ? await this.paper.find({ _id: { $in: ids }, status: 'closed' }).toArray() : []).map((d) => [d._id, d.pnlPct]));
    const same = real.filter((d) => d.pnlPct != null && PAPER.every((v) => paper.has(`${v}:${d._id}`)));
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    return {
      days, on: this.on, wallet: this.wallet?.address ?? null, walletError: this.walletError, balance: this.wallet ? await this.balance().catch(() => null) : null,
      money: await this.#refreshMoney(), config: this.C, takeProfitOn: this.takeProfitOn, reentryOn: this.reentryOn, allowed: [...this.allowed], open: [...this.open.values()], recent: docs.slice(0, 8), n: real.length, failedBuys: docs.length - real.length,
      wins: real.filter((d) => d.pnlSol > 0).length, rugs: real.filter((d) => d.rug).length, pnl: docs.reduce((a, d) => a + (d.pnlSol ?? 0), 0), day: await this.#dayPnl(now),
      sellMs: real.map((d) => d.sellMs).filter((x) => x != null), buyMs: median(real.map((d) => d.buyMs).filter((x) => x != null)),
      compared: same.length, realAvg: avg(same.map((d) => d.pnlPct)), paperAvg: PAPER.map((v) => avg(same.map((d) => paper.get(`${v}:${d._id}`)))),
    };
  }
}

export function formatLive(s) {
  const blocks = [[
    `💶 <b>Trading RÉEL</b> : ${s.on ? '🟢 actif' : '⚪ arrêté'} · capital en jeu <b>${s.money.capital.toFixed(4)} SOL</b> · mis de côté <b>${s.money.aside.toFixed(4)} SOL</b>`,
    s.wallet ? `Portefeuille <code>${s.wallet}</code> · solde ${s.balance == null ? '?' : `${s.balance.toFixed(4)} SOL`}` : `❌ ${esc(s.walletError ?? 'SOLANA_PRIVATE_KEY absente sur Railway')}`,
    `Usines : ${[...s.config.factories, ...s.allowed].join(', ')} · ${s.config.maxOpen} position(s) au plus · perte maximale ${s.config.maxDailyLossSol} SOL sur 24 h (résultat 24 h : ${sol(s.day)})`,
    ...(s.config.takeProfitPct != null ? [`Vente automatique à ${pct(s.config.takeProfitPct)} : ${s.takeProfitOn ? '🟢 activée' : '⚪ désactivée'} (bouton dans l'interface)`] : []),
    ...(s.config.reentry ? [`Rachat si la flotte reprend après une vente sur silence (${s.config.reentry.max} fois au plus) : ${s.reentryOn ? '🟢 activé' : '⚪ désactivé'} (bouton dans l'interface)`] : []),
    `${s.on ? '/reel_off pour arrêter les achats' : `/reel_on pour activer (/reel_on ${s.config.stakeSol} pour repartir d'un montant)`} · /reel_vendre pour tout vendre`,
  ].join('\n')];
  if (s.n) {
    blocks.push(`<b>Sur ${s.days} j</b> : ${s.n} trade(s), ${s.wins} gagnant(s), ${s.rugs} rug(s)${s.failedBuys ? `, ${s.failedBuys} achat(s) non passé(s)` : ''} · <b>${sol(s.pnl)}</b> tous frais compris`);
    if (s.sellMs.length) blocks.push(`<b>Délai réel</b> entre le signal et la vente : médiane <b>${secs(median(s.sellMs))}</b>, pire ${secs(Math.max(...s.sellMs))}\n${[1, 2, 3].map((x) => `${s.sellMs.filter((m) => m <= x * 1000).length}/${s.sellMs.length} en ${x} s ou moins`).join(' · ')}${s.buyMs != null ? `\nAchat : médiane ${secs(s.buyMs)}` : ''}`);
    if (s.compared) blocks.push(`<b>Réel contre papier</b>, ${s.compared} même(s) token(s), résultat moyen par trade\nRéel <b>${pct(s.realAvg)}</b> · papier 1 s ${pct(s.paperAvg[0])} · 2 s ${pct(s.paperAvg[1])} · 3 s ${pct(s.paperAvg[2])}`);
  } else blocks.push('Aucun trade réel terminé.');
  if (s.open.length) blocks.push('<b>En cours</b>\n' + s.open.map((t) => `• <code>${esc(t._id)}</code> ${{ pending: 'achat à venir', buying: 'achat envoyé', open: 'en position', selling: 'vente en cours' }[t.status] ?? esc(t.status)}`).join('\n'));
  if (s.recent.length) blocks.push('<b>Derniers trades</b>\n' + s.recent.map((d) => `• <code>${esc(d._id)}</code> <b>${d.pnlPct == null ? esc(d.exitReason) : pct(d.pnlPct)}</b>${d.sellMs != null ? ` · vendu en ${secs(d.sellMs)}` : ''}${d.rug ? ' · rug' : ''}`).join('\n'));
  return blocks;
}
