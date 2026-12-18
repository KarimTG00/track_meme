// Observation des « usines à tokens » sur Meteora DBC (bonding curve de Meteora).
// Schéma repéré le 2026-12-08 : l'opérateur crée un token avec une toute petite courbe (11 SOL, 9 % de l'offre en vente),
// en achète ~99 % dans le bloc de création, récupère 89 % de la liquidité à la migration vers DAMM v2,
// puis vend son stock et retire la liquidité (~21 min en médiane, de 8 à 51 min).
//
// Détection (WebSocket Helius, logsSubscribe) :
//   - toutes les créations de pool du programme DBC ; empreinte lue dans la config de la courbe (cache) puis dans le pool ;
//   - les transactions de chaque exécutant repéré : un RemoveLiquidity sur un token suivi = coupure.
// Suivi : relevé on-chain toutes les follow.pollSec (pool DBC pendant la courbe, pool final DAMM v2 après la graduation),
// message en réponse à l'alerte toutes les follow.messageEveryMin. Chaque cycle est enregistré (operator_launches)
// pour mesurer quand l'opérateur coupe. Le bot alerte seulement : il n'achète rien.
import { checkHelius, heliusOk, heliusExhausted } from '../lib/helius-quota.js';
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';
import { traceBack } from './trail.js';

export const operatorsConfig = JSON.parse(readFileSync(new URL('../../config/operators.json', import.meta.url), 'utf8'));
const C = operatorsConfig;

export const DBC = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN';
const WSOL = 'So11111111111111111111111111111111111111112';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// --- Lecture des comptes DBC (positions calculées depuis l'IDL public dynamic_bonding_curve 0.2.2) ---
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b) break; s = '1' + s; }
  return s;
}
const u64 = (b, o) => b.readBigUInt64LE(o);
const u128 = (b, o) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const key = (b, o) => b58(b.subarray(o, o + 32));
export const priceOf = (sqrt, decimals) => (Number(sqrt) / 2 ** 64) ** 2 * 10 ** (decimals - 9); // SOL par token

export function decodeConfig(b) {
  const supply = Number(u64(b, 344));
  return {
    quoteMint: key(b, 8),
    feeClaimer: key(b, 40),
    leftoverReceiver: key(b, 72),
    decimals: b[235],
    partnerLiquidityPct: b[240],
    creatorLiquidityPct: b[242],
    swapBaseAmount: Number(u64(b, 256)),
    thresholdSol: Number(u64(b, 264)) / 1e9,
    migrationSqrt: u128(b, 280),
    supply,
    startSqrt: u128(b, 392),
  };
}

export function decodePool(b) {
  return {
    config: key(b, 72),
    creator: key(b, 104),
    mint: key(b, 136),
    quoteSol: Number(u64(b, 240)) / 1e9,
    sqrt: u128(b, 280),
    migrated: b[305] === 1,
  };
}

// Pool final DAMM v2 (programme cp-amm), positions relevées sur un vrai pool issu d'une migration DBC (2026-12-10) :
// token A (le token) 168, token B (WSOL) 200, coffre A 232, coffre B 264, liquidité 360 (u128), sqrt_price 456 (u128, même convention que DBC).
export const DAMM = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG';
export function decodeDamm(b) {
  return { tokenMint: key(b, 168), quoteMint: key(b, 200), tokenVault: key(b, 232), solVault: key(b, 264), liquidity: u128(b, 360), sqrt: u128(b, 456) };
}
// Montant d'un compte de jetons SPL / Token-2022 (u64 à l'octet 64).
export const tokenAmount = (b) => Number(u64(b, 64));

// L'empreinte de l'usine dans la config : courbe minuscule, presque toute la liquidité au créateur.
export function configMatches(cfg, F = C.fingerprint) {
  if (cfg.quoteMint !== WSOL || !cfg.supply) return false;
  return cfg.thresholdSol >= F.minThresholdSol && cfg.thresholdSol <= F.maxThresholdSol
    && cfg.swapBaseAmount / cfg.supply <= F.maxCurveShare
    && cfg.creatorLiquidityPct >= F.minCreatorLiquidityPct;
}

// Coupure réelle (retrait ou vente) : ni délai dépassé, ni token abandonné.
const isCut = (r) => !!r && !/^(plus de|inactif|pool final introuvable)/.test(String(r));
const median = (a) => {
  const s = a.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const fmtMin = (m) => (m == null ? '?' : `${m.toFixed(1)} min`);
const fx = (x) => (x == null ? '?' : `×${x.toFixed(2)}`);
const sol = (x) => (x == null ? '?' : `${x.toFixed(1)} SOL`);

export class OperatorWatch {
  constructor(db, { telegram = null, heliusKey = process.env.HELIUS_API_KEY, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, collections = {} } = {}) {
    this.launches = db.collection(collections.launches ?? 'operator_launches');
    this.executorsCol = db.collection(collections.executors ?? 'operator_executors');
    this.telegram = telegram;
    this.rpcUrl = heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : null;
    this.wsUrl = heliusKey ? `wss://mainnet.helius-rpc.com/?api-key=${heliusKey}` : null;
    this.fetch = fetchImpl;
    this.WebSocket = WebSocketImpl;
    this.configs = new Map(); // adresse de config -> { cfg, match }
    this.executors = new Map(); // exécutants de l'opérateur suivi (abonnés) : adresse -> document
    this.followedConfigs = new Set(C.followed?.configs ?? []);
    this.followedClaimers = new Set(C.followed?.feeClaimers ?? []);
    this.removed = { configs: new Set(), claimers: new Set() };
    this.successors = new Map(); // nouvelle config d'une usine suivie -> { config, root (code de l'usine d'origine), from, via, at }
    this.tracing = new Set(); // configs dont la piste est en cours de recherche
    this.active = new Map(); // mint -> cycle en cours
    this.seen = new Map(); // signature -> date (anti-doublon)
    this.subs = new Map(); // id de requête ou d'abonnement -> { kind, address }
    this.ws = null;
    this.stopped = false;
    this.reqId = 0;
    this.queue = [];
    this.busy = 0;
    this.stats = { creations: 0, matched: 0, followed: 0, cuts: 0, notifications: 0, rpc: 0, errors: 0 };
  }

  static async ensureIndexes(db, collections = {}) {
    await db.collection(collections.launches ?? 'operator_launches').createIndexes([{ key: { status: 1 } }, { key: { createdAt: -1 } }]);
  }

  async start() {
    if (!this.rpcUrl) { log.warn('Usines à tokens : HELIUS_API_KEY absent, observation désactivée'); return; }
    const since = new Date(Date.now() - C.executorDays * 86400_000);
    const learned = await this.executorsCol.findOne({ _id: '__followed' });
    for (const x of learned?.configs ?? []) this.followedConfigs.add(x);
    for (const x of learned?.claimers ?? []) this.followedClaimers.add(x);
    // Usines retirées avec /oublier_ (même celles de config/operators.json).
    for (const x of learned?.removedConfigs ?? []) this.followedConfigs.delete(x);
    for (const x of learned?.removedClaimers ?? []) this.followedClaimers.delete(x);
    this.removed = { configs: new Set(learned?.removedConfigs ?? []), claimers: new Set(learned?.removedClaimers ?? []) };
    for (const x of learned?.successors ?? []) this.successors.set(x.config, x);
    for (const e of await this.executorsCol.find({ lastSeenAt: { $gte: since } }).sort({ lastSeenAt: -1 }).limit(C.maxExecutors).toArray()) this.executors.set(e._id, e);
    for (const c of await this.launches.find({ status: 'active' }).toArray()) this.active.set(c._id, c);
    this.#connect();
    this.pollTimer = setInterval(() => this.poll().catch((e) => { this.stats.errors++; log.warn(`Usines à tokens : suivi en échec (${e.message})`); }), C.follow.pollSec * 1000);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.silenceTimer);
    clearTimeout(this.reconnectTimer);
    try { this.ws?.close(); } catch { /* déjà fermé */ }
  }

  // --- RPC Helius ---
  async rpc(method, params) {
    if (!this.rpcUrl) throw new Error('HELIUS_API_KEY absent');
    for (let a = 1; a <= 4; a++) {
      try {
        this.stats.rpc++;
        const r = await this.fetch(this.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
        if (r.status === 429 || r.status >= 500) {
          if (checkHelius(r.status, await r.text().catch(() => ''))) throw new Error('quota Helius épuisé');
          await sleep(800 * a); continue;
        }
        const j = await r.json();
        if (j.error) throw new Error(j.error.message);
        heliusOk();
        return j.result;
      } catch (err) {
        if (a === 4 || heliusExhausted()) throw err;
        await sleep(800 * a);
      }
    }
    return null;
  }

  async account(address) {
    const r = await this.rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }]);
    return r?.value ? Buffer.from(r.value.data[0], 'base64') : null;
  }

  async transaction(signature) {
    // Juste après la notification, la transaction peut ne pas être encore servie : quelques essais.
    for (let a = 0; a < 5; a++) {
      let tx;
      try {
        tx = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
      } catch (e) {
        if (/version/i.test(e.message)) return null; // transaction d'un format plus récent : jamais celles qu'on cherche
        throw e;
      }
      if (tx) return tx;
      await sleep(600);
    }
    return null;
  }

  // --- WebSocket ---
  #connect() {
    if (this.stopped) return;
    const ws = new this.WebSocket(this.wsUrl);
    this.ws = ws;
    this.subs.clear();
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      if (this.downSince) {
        log.notice(`Usines à tokens : WebSocket reconnecté après ${Math.round((Date.now() - this.downSince) / 1000)} s`);
        this.downSince = null;
      }
      this.#subscribe(DBC, 'dbc');
      for (const a of this.executors.keys()) this.#subscribe(a, 'executor');
      this.#armSilence(ws);
    });
    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.#armSilence(ws);
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && msg.result != null) { const s = this.subs.get(`req${msg.id}`); if (s) { this.subs.delete(`req${msg.id}`); this.subs.set(msg.result, s); } return; }
      if (msg.method !== 'logsNotification') return;
      const s = this.subs.get(msg.params?.subscription);
      const v = msg.params?.result?.value;
      if (s && v) this.onLogs(v, s);
    });
    ws.addEventListener('close', () => this.#retry(ws));
    ws.addEventListener('error', () => { /* suivi d'un close */ });
  }

  #subscribe(address, kind) {
    if (!this.ws || this.ws.readyState !== 1) return;
    const id = ++this.reqId;
    this.subs.set(`req${id}`, { kind, address });
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'logsSubscribe', params: [{ mentions: [address] }, { commitment: 'confirmed' }] }));
  }

  #armSilence(ws) {
    clearTimeout(this.silenceTimer);
    // Le programme DBC produit ~2 transactions/s : 90 s sans rien = connexion morte.
    this.silenceTimer = setTimeout(() => { try { ws.close(); } catch { /* */ } this.#retry(ws); }, 90_000);
  }

  #retry(ws) {
    if (this.ws !== ws || this.stopped) return;
    this.ws = null;
    clearTimeout(this.silenceTimer);
    this.downSince ??= Date.now();
    const delay = Math.min(60_000, 1000 * 2 ** (this.attempt = (this.attempt ?? 0) + 1));
    if (this.attempt === 1 || this.attempt % 5 === 0) log.warn(`Usines à tokens : WebSocket coupé, reconnexion dans ${Math.round(delay / 1000)} s`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  // --- Notifications ---
  onLogs(v, sub) {
    this.stats.notifications++;
    if (v.err || !v.signature || this.seen.has(v.signature)) return;
    const logs = v.logs ?? [];
    let job = null;
    if (logs.some((l) => l.includes('Instruction: InitializeVirtualPool'))) job = () => this.onCreation(v.signature);
    else if (sub.kind === 'dbc' && this.active.size && logs.some((l) => l.includes('Instruction: MigrationDammV2'))) job = () => this.onMigration(v.signature);
    else if (sub.kind === 'executor' && this.active.size && logs.some((l) => /Instruction: Remove(All)?Liquidity/.test(l))) job = () => this.onRemoveLiquidity(v.signature, sub.address);
    if (!job) return;
    this.seen.set(v.signature, Date.now());
    if (this.seen.size > 5000) for (const [k, t] of this.seen) { if (Date.now() - t > 3600_000) this.seen.delete(k); }
    this.queue.push(job);
    this.#drain();
  }

  async #drain() {
    while (this.queue.length && this.busy < 4) {
      const job = this.queue.shift();
      this.busy++;
      job().catch((e) => { this.stats.errors++; log.warn(`Usines à tokens : ${e.message}`); }).finally(() => { this.busy--; this.#drain(); });
    }
  }

  async configInfo(address) {
    let c = this.configs.get(address);
    if (!c) {
      const b = await this.account(address);
      const cfg = b ? decodeConfig(b) : null;
      c = { cfg, match: cfg ? configMatches(cfg) : false };
      this.configs.set(address, c);
    }
    return c;
  }

  // Création d'un pool sur la courbe Meteora : on vérifie l'empreinte.
  async onCreation(signature) {
    this.stats.creations++;
    const tx = await this.transaction(signature);
    if (!tx || !(tx.meta?.logMessages ?? []).some((l) => l.includes('Instruction: InitializeVirtualPool'))) return null;
    const ix = tx.transaction.message.instructions.find((i) => i.programId === DBC && (i.accounts?.length ?? 0) >= 14);
    if (!ix) return null;
    const [config, , creator, mint, , pool] = ix.accounts;
    const { cfg, match } = await this.configInfo(config);
    if (!match || this.active.has(mint) || await this.launches.findOne({ _id: mint }, { projection: { _id: 1 } })) return null;

    // L'achat du créateur est dans le même bloc : une lecture rapide, puis une seconde si l'achat n'y est pas encore.
    let p = null;
    for (const waitSec of [C.fingerprint.checkPoolAfterSec, 3]) {
      await sleep(waitSec * 1000);
      const pb = await this.account(pool);
      p = pb ? decodePool(pb) : null;
      if (p && p.quoteSol / cfg.thresholdSol >= C.fingerprint.minCreatorBuyShare) break;
    }
    if (!p) return null;
    const buyShare = p.quoteSol / cfg.thresholdSol;
    if (buyShare < C.fingerprint.minCreatorBuyShare) {
      log.info(`Usines à tokens : ${mint} a la config de l'usine mais seulement ${p.quoteSol.toFixed(2)} SOL dans la courbe : ignoré`);
      return null;
    }
    this.stats.matched++;
    // Opérateur suivi (alertes) : config ou bénéficiaire connus, ou exécutant déjà repéré. Les autres usines : enregistrées en silence.
    const followed = this.followedConfigs.has(config) || this.followedClaimers.has(cfg.feeClaimer) || this.followedClaimers.has(cfg.leftoverReceiver) || this.executors.has(creator);
    if (followed) await this.#learn(config, cfg);
    const meta = followed ? await this.#metadata(mint) : { name: null, symbol: null };
    const now = Date.now();
    const createdAt = new Date((tx.blockTime ?? now / 1000) * 1000);
    const price = priceOf(p.sqrt, cfg.decimals);
    const newExecutor = followed && !this.executors.has(creator);
    const c = {
      _id: mint, pool, config, creator, signature, name: meta.name, symbol: meta.symbol,
      createdAt, detectedAt: new Date(now), creatorBuySol: p.quoteSol, thresholdSol: cfg.thresholdSol,
      curveSharePct: Math.round((cfg.swapBaseAmount / cfg.supply) * 1000) / 10, creatorLiquidityPct: cfg.creatorLiquidityPct,
      feeClaimer: cfg.feeClaimer, leftoverReceiver: cfg.leftoverReceiver, decimals: cfg.decimals, newExecutor, followed, root: this.successors.get(config)?.root ?? null,
      entryPrice: price, lastPrice: price, peakX: 1, peakAt: new Date(now), poolSol: p.quoteSol, maxPoolSol: p.quoteSol,
      migratedAt: null, series: [{ t: new Date(now), x: 1, sol: p.quoteSol, phase: 'courbe' }],
      status: 'active', lastMessageAt: new Date(now), messageId: null,
    };
    if (!followed) {
      await this.launches.insertOne(c);
      this.active.set(mint, c);
      log.info(`Usines à tokens : autre usine ${mint} (config ${config}), enregistrée sans alerte`);
      this.#findOrigin(c).catch((e) => log.warn(`Usines à tokens : piste de ${mint} en échec (${e.message})`));
      return c;
    }
    this.stats.followed++;
    await this.#noteExecutor(creator, now);
    if (this.telegram) {
      const stats = await this.history(7, now, true, config);
      const m = await this.telegram.sendMessage(formatLaunch(c, stats, now)).catch((e) => { log.warn(`Usines à tokens : alerte non envoyée (${e.message})`); return null; });
      c.messageId = m?.message_id ?? null;
    }
    await this.launches.insertOne(c);
    this.active.set(mint, c);
    this.#findOrigin(c).catch((e) => log.warn(`Usines à tokens : piste de ${mint} en échec (${e.message})`));
    await this.paper?.onSignal('creation', c).catch((e) => log.warn(`Papier : signal de création en échec (${e.message})`));
    log.notice(`Usine à tokens : nouveau lancement ${c.symbol ? `$${c.symbol} ` : ''}${mint} par ${creator}${newExecutor ? ' (nouvel exécutant)' : ''}`);
    return c;
  }

  // Une config ou un bénéficiaire nouveaux de l'opérateur suivi sont retenus (et gardés en base).
  async #learn(config, cfg) {
    const before = this.followedConfigs.size + this.followedClaimers.size;
    this.followedConfigs.add(config);
    this.followedClaimers.add(cfg.feeClaimer);
    if (this.followedConfigs.size + this.followedClaimers.size === before) return;
    log.notice(`Usines à tokens : nouvelle config ${config} de l'opérateur suivi (frais vers ${cfg.feeClaimer})`);
    await this.#saveFollowed();
  }

  async #saveFollowed() {
    await this.executorsCol.updateOne({ _id: '__followed' }, { $set: {
      configs: [...this.followedConfigs], claimers: [...this.followedClaimers],
      successors: [...this.successors.values()],
      removedConfigs: [...this.removed.configs], removedClaimers: [...this.removed.claimers],
    } }, { upsert: true });
  }

  // Config jamais vue (3 premiers lancements) : est-ce une usine suivie qui a changé de réglages ? On cherche d'abord un
  // lancement d'une autre config avec le même exécutant ou le même bénéficiaire, puis on remonte la piste de l'argent.
  async #findOrigin(c) {
    const { config } = c;
    if (this.successors.has(config) || this.tracing.has(config) || this.removed.configs.has(config) || (C.followed?.configs ?? []).includes(config)) return null;
    this.tracing.add(config); // tout de suite : deux lancements simultanés ne font qu'une recherche
    try {
      if (await this.launches.countDocuments({ config }) > 3) return null;
      const other = async (q) => (await this.launches.find({ ...q, config: { $ne: config } }, { projection: { config: 1, feeClaimer: 1, creator: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(1).toArray())[0] ?? null;
      let via = 'exécutant', hops = [];
      let origin = await other({ creator: c.creator });
      if (!origin) { via = 'bénéficiaire'; origin = await other({ feeClaimer: c.feeClaimer }); }
      if (!origin) {
        via = 'argent';
        const r = await traceBack(c.creator, { rpc: (m, p) => this.rpc(m, p), known: (a) => other({ creator: a }), before: new Date(c.createdAt).getTime() / 1000 });
        ({ origin, hops } = r);
        if (!origin) { log.info(`Usines à tokens : origine de la config ${config} inconnue (${r.end}, ${hops.length} étape(s))`); return null; }
      }
      if (!this.isFollowed(origin.config, origin.feeClaimer) || this.removed.configs.has(origin.config) || this.removed.configs.has(config)) {
        log.info(`Usines à tokens : config ${config} liée à ${origin.config} (${via}), usine non suivie`);
        return null;
      }
      return await this.#succeed(c, origin, via, hops);
    } finally { this.tracing.delete(config); }
  }

  // Nouvelle config rattachée à son usine : alertes et papier continuent dessus ; le réel attend /reel_usine_code.
  async #succeed(c, origin, via, hops) {
    const root = this.successors.get(origin.config)?.root ?? OperatorWatch.code(origin.config);
    const link = { config: c.config, root, from: origin.config, via, hops: hops.length, at: new Date() };
    this.successors.set(c.config, link);
    this.followedConfigs.add(c.config);
    this.followedClaimers.add(c.feeClaimer);
    await this.#saveFollowed();
    log.notice(`Usines à tokens : ${root} a une nouvelle config ${c.config} (lien par ${via})`);
    for (const x of [...this.active.values()].filter((x) => x.config === c.config)) {
      const late = !x.followed;
      Object.assign(x, { followed: true, root });
      await this.launches.updateOne({ _id: x._id }, { $set: { followed: true, root } });
      if (late) await this.#noteExecutor(x.creator, Date.now());
    }
    const m = await this.telegram?.sendMessage(formatSuccession(c, link, hops, !!this.live?.C.factories.includes(root)), c.messageId ? { replyTo: c.messageId } : {}).catch((e) => { log.warn(`Usines à tokens : changement de config non envoyé (${e.message})`); return null; });
    for (const x of this.active.values()) {
      if (x.config !== c.config) continue;
      if (!x.messageId && m?.message_id) { x.messageId = m.message_id; await this.launches.updateOne({ _id: x._id }, { $set: { messageId: x.messageId } }); }
      // Graduation passée pendant la recherche : le papier prend le token quand même.
      if (x.graduated) await this.paper?.onSignal('graduation', x).catch((e) => log.warn(`Papier : signal de graduation en échec (${e.message})`));
    }
    return link;
  }

  // --- Usines : liste et choix de celles qui envoient des alertes (/usines, /suivre_, /oublier_) ---
  // Code court d'une usine (commande Telegram) : 8 premiers caractères de sa config, en minuscules.
  static code(config) { return config.slice(0, 8).toLowerCase(); }

  isFollowed(config, feeClaimer) {
    return this.followedConfigs.has(config) || (feeClaimer != null && this.followedClaimers.has(feeClaimer));
  }

  // Usines qui ont au moins un cycle en cours, avec leur historique sur 24 h.
  async factories(now = Date.now()) {
    const groups = new Map();
    for (const c of this.active.values()) {
      const g = groups.get(c.config) ?? { config: c.config, code: OperatorWatch.code(c.config), feeClaimer: c.feeClaimer, thresholdSol: c.thresholdSol, cycles: [] };
      g.cycles.push(c);
      groups.set(c.config, g);
    }
    if (!groups.size) return [];
    const docs = await this.launches.find(
      { config: { $in: [...groups.keys()] }, createdAt: { $gte: new Date(now - 86400_000) } },
      { projection: { config: 1, status: 1, durationMin: 1, cutReason: 1, afterMigMin: 1 } },
    ).toArray();
    for (const g of groups.values()) {
      const mine = docs.filter((d) => d.config === g.config);
      const cuts = mine.filter((d) => d.status === 'cut' && isCut(d.cutReason));
      g.launches24h = mine.length;
      g.cuts24h = cuts.length;
      g.medianMin = median(cuts.map((d) => d.durationMin));
      g.minMin = cuts.length ? Math.min(...cuts.map((d) => d.durationMin)) : null;
      g.medianAfterMig = median(cuts.map((d) => d.afterMigMin));
      g.followed = this.isFollowed(g.config, g.feeClaimer);
      g.cycles.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return [...groups.values()].sort((a, b) => b.followed - a.followed || b.cycles.length - a.cycles.length || b.launches24h - a.launches24h);
  }

  // Toutes les usines suivies (/suivies) : configs suivies et configs vues des bénéficiaires suivis, avec leur activité.
  async followedList(now = Date.now()) {
    const claimers = [...this.followedClaimers];
    const since = new Date(now - 7 * 86400_000);
    const projection = { config: 1, feeClaimer: 1, createdAt: 1, status: 1, graduated: 1, migratedAt: 1, thresholdSol: 1 };
    const byId = new Map();
    for (const q of [{ config: { $in: [...this.followedConfigs] } }, { feeClaimer: { $in: claimers } }]) {
      for (const d of await this.launches.find({ ...q, createdAt: { $gte: since } }, { projection }).toArray()) byId.set(d._id, d);
    }
    const docs = [...byId.values()];
    const configs = new Set([...this.followedConfigs, ...docs.map((d) => d.config)]);
    const list = [...configs].map((config) => {
      const mine = docs.filter((d) => d.config === config);
      const last = mine.reduce((m, d) => (!m || d.createdAt > m ? d.createdAt : m), null);
      return {
        config, code: OperatorWatch.code(config),
        by: this.followedConfigs.has(config) ? 'usine' : 'bénéficiaire',
        root: this.successors.get(config)?.root ?? null,
        thresholdSol: mine.find((d) => d.thresholdSol)?.thresholdSol ?? this.configs.get(config)?.thresholdSol ?? null,
        day: mine.filter((d) => new Date(d.createdAt) >= new Date(now - 86400_000)).length,
        week: mine.length,
        graduated: mine.filter((d) => d.graduated || d.migratedAt).length, // migratedAt : tokens d'avant le champ graduated
        lastAt: last,
        running: [...this.active.values()].filter((c) => c.config === config).length,
      };
    });
    const seenClaimers = new Set(docs.flatMap((d) => [d.feeClaimer]));
    return {
      factories: list.sort((a, b) => b.running - a.running || (b.lastAt ?? 0) - (a.lastAt ?? 0)),
      idleClaimers: claimers.filter((c) => !seenClaimers.has(c)),
      executors: this.executors.size,
    };
  }

  // Retrouve la config d'une usine d'après son code : configs vues, cycles en cours, puis historique des lancements
  // (une usine silencieuse depuis le dernier redémarrage reste ainsi trouvable).
  async #findConfig(code) {
    const want = String(code ?? '').trim().toLowerCase();
    if (!want) return { error: 'code manquant' };
    const all = new Set([...this.configs.keys(), ...[...this.active.values()].map((c) => c.config), ...this.followedConfigs]);
    let found = [...all].filter((a) => OperatorWatch.code(a) === want || a.toLowerCase() === want);
    if (!found.length && /^[1-9a-z]+$/.test(want)) {
      const seen = await this.launches.distinct('config', { config: { $regex: `^${want}`, $options: 'i' } });
      found = seen.filter((a) => OperatorWatch.code(a) === want || a.toLowerCase() === want);
    }
    if (!found.length) return { error: `aucune usine « ${want} » connue` };
    if (found.length > 1) return { error: `code « ${want} » ambigu (${found.length} usines)` };
    return { config: found[0] };
  }

  // Active les alertes d'une usine pour ses prochains lancements (alerte 🏭, suivi ⏱️, coupure 🔴).
  async followFactory(code, now = Date.now()) {
    const { config, error } = await this.#findConfig(code);
    if (error) return { error };
    const cycles = [...this.active.values()].filter((c) => c.config === config);
    const feeClaimer = this.configs.get(config)?.cfg?.feeClaimer ?? cycles[0]?.feeClaimer ?? null;
    const already = this.isFollowed(config, feeClaimer);
    this.followedConfigs.add(config);
    this.removed.configs.delete(config);
    if (feeClaimer) { this.followedClaimers.add(feeClaimer); this.removed.claimers.delete(feeClaimer); }
    await this.#saveFollowed();
    // Seuls les prochains lancements sont alertés : les cycles déjà en cours restent en silence.
    const running = cycles.filter((x) => !x.followed).length;
    log.notice(`Usines à tokens : alertes activées pour l'usine ${config}`);
    return { config, feeClaimer, already, running };
  }

  // Coupe les alertes d'une usine (ses cycles restent enregistrés en silence).
  async unfollowFactory(code) {
    const { config, error } = await this.#findConfig(code);
    if (error) return { error };
    const feeClaimer = this.configs.get(config)?.cfg?.feeClaimer ?? [...this.active.values()].find((c) => c.config === config)?.feeClaimer ?? null;
    const was = this.isFollowed(config, feeClaimer);
    this.followedConfigs.delete(config);
    this.successors.delete(config);
    this.removed.configs.add(config);
    if (feeClaimer) { this.followedClaimers.delete(feeClaimer); this.removed.claimers.add(feeClaimer); }
    // Ses exécutants ne rendent plus ses lancements « suivis ».
    const creators = new Set(await this.launches.distinct('creator', { config }));
    for (const a of creators) this.executors.delete(a);
    let stopped = 0;
    for (const c of this.active.values()) if (c.config === config && c.followed) { c.followed = false; c.root = null; stopped++; await this.launches.updateOne({ _id: c._id }, { $set: { followed: false, root: null } }); }
    await this.#saveFollowed();
    log.notice(`Usines à tokens : alertes coupées pour l'usine ${config}`);
    return { config, was, stopped };
  }

  async #noteExecutor(address, now) {
    const doc = await this.executorsCol.findOneAndUpdate(
      { _id: address },
      { $set: { lastSeenAt: new Date(now) }, $setOnInsert: { firstSeenAt: new Date(now) }, $inc: { launches: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    if (!this.executors.has(address)) {
      this.executors.set(address, doc);
      this.#subscribe(address, 'executor');
      // Au-delà du maximum, on oublie l'exécutant vu le moins récemment.
      if (this.executors.size > C.maxExecutors) {
        const oldest = [...this.executors.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
        this.executors.delete(oldest._id);
      }
    } else {
      this.executors.set(address, doc);
    }
  }

  // Nom et ticker : extension de métadonnées du mint Token-2022.
  async #metadata(mint) {
    try {
      const r = await this.rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      const ext = r?.value?.data?.parsed?.info?.extensions?.find((e) => e.extension === 'tokenMetadata');
      return { name: ext?.state?.name ?? null, symbol: ext?.state?.symbol ?? null };
    } catch {
      return { name: null, symbol: null };
    }
  }

  // Retrait de liquidité par un exécutant : coupure des cycles dont le token est dans la transaction.
  async onRemoveLiquidity(signature, executor) {
    const tx = await this.transaction(signature);
    if (!tx) return [];
    const mints = new Set([...(tx.meta?.postTokenBalances ?? []), ...(tx.meta?.preTokenBalances ?? [])].map((b) => b.mint));
    const closed = [];
    for (const mint of mints) {
      const c = this.active.get(mint);
      if (c) closed.push(await this.close(c, { at: (tx.blockTime ?? Date.now() / 1000) * 1000, reason: 'retrait de liquidité', signature, executor }));
    }
    return closed;
  }

  async close(c, { at, reason, signature = null, executor = null }) {
    this.active.delete(c._id);
    const durationMin = (at - new Date(c.createdAt).getTime()) / 60000;
    const afterMigMin = c.migratedAt ? (at - new Date(c.migratedAt).getTime()) / 60000 : null;
    const set = { status: 'cut', cutAt: new Date(at), cutReason: reason, cutSignature: signature, durationMin, afterMigMin, peakAfterMig: c.peakAfterMig ?? null, cutPoolSol: c.poolSol, maxPoolSol: c.maxPoolSol, peakX: c.peakX, peakAt: c.peakAt, lastX: c.lastPrice / c.entryPrice, migratedAt: c.migratedAt, name: c.name, symbol: c.symbol, series: c.series };
    await this.launches.updateOne({ _id: c._id }, { $set: set });
    Object.assign(c, set);
    this.stats.cuts++;
    await this.paper?.onCut(c);
    if (!c.followed) return c;
    if (this.telegram) {
      const stats = await this.history(7, Date.now(), true, c.config);
      await this.telegram.sendMessage(formatCut(c, stats), { replyTo: c.messageId }).catch((e) => log.warn(`Usines à tokens : message de coupure non envoyé (${e.message})`));
    }
    log.notice(`Usine à tokens : coupure de ${c.symbol ? `$${c.symbol} ` : ''}${c._id} après ${durationMin.toFixed(1)} min (${reason})`);
    return c;
  }

  // --- Suivi des cycles en cours ---
  // Tout est lu on-chain, en lot (getMultipleAccounts, 100 comptes par requête) :
  // sur la courbe, le compte du pool DBC ; après la graduation, le pool final DAMM v2 et son coffre de SOL.
  async #accounts(addresses) {
    const out = new Map();
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const r = await this.rpc('getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }]);
      (r?.value ?? []).forEach((v, k) => { if (v) out.set(chunk[k], Buffer.from(v.data[0], 'base64')); });
    }
    return out;
  }

  // Pool final d'un token gradué : lu dans la transaction de migration (instruction DBC MigrationDammV2, compte 4).
  async #dammFromTx(tx, c) {
    if (!(tx?.meta?.logMessages ?? []).some((l) => l.includes('Instruction: MigrationDammV2'))) return null;
    const ix = tx.transaction.message.instructions.find((x) => x.programId === DBC && x.accounts?.[0] === c.pool);
    const address = ix?.accounts?.[4];
    const b = address ? await this.account(address) : null;
    const d = b ? decodeDamm(b) : null;
    if (d?.tokenMint !== c._id) return null;
    return { dammPool: address, solVault: d.solVault, tokenVault: d.tokenVault, migratedAt: new Date((tx.blockTime ?? Date.now() / 1000) * 1000) };
  }

  // Secours du relevé : recherche de la transaction de migration dans l'historique du pool DBC.
  async #findDamm(c) {
    const sigs = await this.rpc('getSignaturesForAddress', [c.pool, { limit: 40, commitment: 'confirmed' }]) ?? [];
    for (const s of sigs) {
      if (s.err) continue;
      const d = await this.#dammFromTx(await this.transaction(s.signature), c);
      if (d) return d;
    }
    return null;
  }

  // Graduation vue en direct sur le WebSocket (logs du programme DBC) : quelques secondes après la migration.
  async onMigration(signature, now = Date.now()) {
    const tx = await this.transaction(signature);
    const pool = tx?.transaction?.message?.instructions?.find((x) => x.programId === DBC && (x.accounts?.length ?? 0) >= 20)?.accounts?.[0];
    const c = [...this.active.values()].find((x) => x.pool === pool);
    if (!c || c.dammPool) return null;
    const d = await this.#dammFromTx(tx, c);
    if (!d) return null;
    Object.assign(c, d);
    await this.launches.updateOne({ _id: c._id }, { $set: d });
    await this.#graduation(c, now);
    return c;
  }

  async poll(now = Date.now()) {
    if (!this.active.size) return;
    const list = [...this.active.values()];
    // Graduations repérées au relevé précédent : recherche du pool final (quelques essais, la transaction peut tarder).
    for (const c of list.filter((x) => x.migratedAt && !x.dammPool)) {
      const d = await this.#findDamm(c).catch(() => null);
      if (d) {
        Object.assign(c, d);
        await this.launches.updateOne({ _id: c._id }, { $set: d });
        await this.#graduation(c, now);
      } else if ((c.dammTries = (c.dammTries ?? 0) + 1) >= 6) {
        await this.close(c, { at: now, reason: 'pool final introuvable après la graduation' });
      }
    }
    const accounts = await this.#accounts(list.flatMap((c) => (c.dammPool ? [c.dammPool, c.solVault] : c.migratedAt ? [] : [c.pool])));
    for (const c of list) {
      if (!this.active.has(c._id)) continue;
      const ageMin = (now - new Date(c.createdAt).getTime()) / 60000;
      if (ageMin > C.follow.maxCycleMin) { await this.close(c, { at: now, reason: `plus de ${C.follow.maxCycleMin} min sans coupure vue` }); continue; }
      let pt = null;
      if (c.dammPool) {
        const pb = accounts.get(c.dammPool), vb = accounts.get(c.solVault);
        if (!pb || !vb) continue;
        const d = decodeDamm(pb);
        pt = { price: priceOf(d.sqrt, c.decimals), sol: tokenAmount(vb) / 1e9, phase: 'pool final' };
        // Liquidité retirée (vue on-chain, même pour un exécutant non abonné) : coupure.
        if (d.liquidity === 0n || (c.maxPoolSol > 0 && pt.sol < c.maxPoolSol * C.follow.deadLiquidityRatio)) {
          await this.close(c, { at: now, reason: `retrait de liquidité (pool final vidé : ${sol(pt.sol)})` }); continue;
        }
      } else if (!c.migratedAt) {
        const b = accounts.get(c.pool);
        if (!b) continue;
        const p = decodePool(b);
        if (p.migrated) {
          // Graduation manquée par le WebSocket : le pool final est cherché tout de suite, sinon aux relevés suivants.
          c.migratedAt = new Date(now);
          await this.launches.updateOne({ _id: c._id }, { $set: { migratedAt: c.migratedAt } });
          const d = await this.#findDamm(c).catch(() => null);
          if (d) { Object.assign(c, d); await this.launches.updateOne({ _id: c._id }, { $set: d }); await this.#graduation(c, now); }
          continue;
        }
        pt = { price: priceOf(p.sqrt, c.decimals), sol: p.quoteSol, phase: 'courbe' };
      } else {
        continue;
      }
      if (!pt.price) continue;
      // Cycle mort sans retrait de liquidité : l'usine a revendu sur la courbe, ou le prix ne bouge plus.
      if (!c.movePrice || Math.abs(pt.price / c.movePrice - 1) > C.follow.moveRatio) { c.movePrice = pt.price; c.lastMoveAt = new Date(now); }
      c.lastMoveAt ??= new Date(c.createdAt);
      if (pt.phase === 'courbe' && c.maxPoolSol > 0 && pt.sol < c.maxPoolSol * C.follow.curveDumpRatio) {
        c.poolSol = pt.sol; c.lastPrice = pt.price;
        await this.close(c, { at: now, reason: `vente sur la courbe (${sol(pt.sol)} sur ${sol(c.maxPoolSol)})` }); continue;
      }
      if (now - new Date(c.lastMoveAt).getTime() > C.follow.staleMin * 60_000) {
        await this.close(c, { at: now, reason: `inactif depuis ${C.follow.staleMin} min (abandonné)` }); continue;
      }
      const x = pt.price / c.entryPrice;
      c.lastPrice = pt.price;
      c.poolSol = pt.sol;
      c.maxPoolSol = Math.max(c.maxPoolSol ?? 0, pt.sol);
      if (x > c.peakX) { c.peakX = x; c.peakAt = new Date(now); }
      if (c.migrationPrice) c.peakAfterMig = Math.max(c.peakAfterMig ?? 1, pt.price / c.migrationPrice);
      c.series.push({ t: new Date(now), x: Math.round(x * 1000) / 1000, sol: Math.round(pt.sol * 100) / 100, phase: pt.phase });
      const update = { movePrice: c.movePrice, lastMoveAt: c.lastMoveAt, lastPrice: c.lastPrice, poolSol: c.poolSol, maxPoolSol: c.maxPoolSol, peakX: c.peakX, peakAt: c.peakAt, peakAfterMig: c.peakAfterMig ?? null };
      if (c.followed && this.telegram && now - new Date(c.lastMessageAt).getTime() >= C.follow.messageEveryMin * 60_000) {
        c.lastMessageAt = new Date(now);
        update.lastMessageAt = c.lastMessageAt;
        await this.telegram.sendMessage(formatFollow(c, x, ageMin), { silent: true, replyTo: c.messageId }).catch((e) => log.warn(`Usines à tokens : suivi non envoyé (${e.message})`));
      }
      await this.launches.updateOne({ _id: c._id }, { $set: update, $push: { series: c.series.at(-1) } });
    }
  }

  // Graduation (migration vers le pool final) : prix de référence, et message 🎓 pour une usine suivie.
  async #graduation(c, now) {
    if (c.graduated) return;
    c.graduated = true;
    const acc = await this.#accounts([c.dammPool, c.solVault]).catch(() => new Map());
    const b = acc.get(c.dammPool), vb = acc.get(c.solVault);
    if (b) c.migrationPrice = priceOf(decodeDamm(b).sqrt, c.decimals);
    if (vb) { c.poolSol = tokenAmount(vb) / 1e9; c.maxPoolSol = Math.max(c.maxPoolSol ?? 0, c.poolSol); }
    if (c.migrationPrice) c.lastPrice = c.migrationPrice;
    log.notice(`Usines à tokens : graduation de ${c._id} après ${((new Date(c.migratedAt) - new Date(c.createdAt)) / 60000).toFixed(1)} min`);
    await this.launches.updateOne({ _id: c._id }, { $set: { graduated: true, migrationPrice: c.migrationPrice ?? null, poolSol: c.poolSol, maxPoolSol: c.maxPoolSol } });
    // Réel et papier : chacun filtre sur ses propres usines (live.factories, variantes), que les alertes de l'usine soient actives ou coupées (/oublier_).
    this.live?.onGraduation(c).catch((e) => log.warn(`Réel : signal de graduation en échec (${e.message})`));
    await this.paper?.onSignal('graduation', c).catch((e) => log.warn(`Papier : signal de graduation en échec (${e.message})`));
    if (!c.followed || !this.telegram) return;
    const stats = await this.history(7, now, true, c.config);
    await this.telegram.sendMessage(formatGraduation(c, stats, now), { replyTo: c.messageId }).catch((e) => log.warn(`Usines à tokens : graduation non envoyée (${e.message})`));
  }

  // Statistiques des cycles terminés (coupés par l'opérateur) sur les derniers jours.
  async history(days = 7, now = Date.now(), followed = true, config = null) {
    const docs = await this.launches.find({ ...(config ? { config } : { followed }), status: 'cut', cutReason: { $ne: null }, createdAt: { $gte: new Date(now - days * 86400_000) } }, { projection: { series: 0 } }).toArray();
    const real = docs.filter((d) => isCut(d.cutReason));
    return {
      n: real.length,
      medianMin: median(real.map((d) => d.durationMin)),
      minMin: real.length ? Math.min(...real.map((d) => d.durationMin)) : null,
      graduated: real.filter((d) => d.afterMigMin != null).length,
      medianAfterMig: median(real.map((d) => d.afterMigMin)),
      medianPeakAfterMig: median(real.map((d) => d.peakAfterMig)),
      medianPeak: median(real.map((d) => d.peakX)),
      medianCutSol: median(real.map((d) => d.cutPoolSol)),
      early: real.filter((d) => d.durationMin < C.follow.riskMin + 6).length,
    };
  }

  async snapshot(now = Date.now()) {
    return {
      active: [...this.active.values()].filter((c) => c.followed),
      othersActive: [...this.active.values()].filter((c) => !c.followed).length,
      others: await this.history(1, now, false),
      executors: [...this.executors.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt),
      day: await this.history(1, now),
      week: await this.history(7, now),
      recent: await this.launches.find({ followed: true, status: 'cut' }, { projection: { series: 0 } }).sort({ createdAt: -1 }).limit(8).toArray(),
      stats: this.stats,
      connected: this.ws?.readyState === 1,
    };
  }
}

// --- Messages Telegram ---
const links = (mint) => `<a href="https://dexscreener.com/solana/${mint}">DexScreener</a> · <a href="https://solscan.io/token/${mint}">Solscan</a>`;
// Le token est désigné par son adresse (copiable d'un appui), pas par son ticker.
const title = (c) => `<code>${esc(c._id)}</code>`;
const histLine = (s) => (s.n ? `📊 Cette usine, ${s.n} cycle(s) sur 7 j : coupure médiane ${fmtMin(s.medianMin)}${s.medianAfterMig != null ? ` (${fmtMin(s.medianAfterMig)} après la graduation)` : ''}, la plus rapide ${fmtMin(s.minMin)} · pic médian ${fx(s.medianPeak)} · SOL dans le pool à la coupure (médiane) ${sol(s.medianCutSol)}` : '📊 Pas encore de cycle terminé enregistré pour cette usine.');

export function formatLaunch(c, s, now = Date.now()) {
  const lag = Math.round((now - new Date(c.createdAt).getTime()) / 1000);
  const age = lag < 120 ? `${lag} s` : `${Math.round(lag / 60)} min`;
  return [
    `🏭 <b>Usine à tokens : nouveau lancement</b> (usine ${OperatorWatch.code(c.config)})`,
    title(c),
    `Créé il y a ${age} sur la courbe Meteora · achat du créateur <b>${c.creatorBuySol.toFixed(2)} SOL</b> sur ${c.thresholdSol} (${Math.round((c.creatorBuySol / c.thresholdSol) * 100)} % de la courbe)`,
    `Courbe : ${c.curveSharePct} % de l'offre en vente · ${c.creatorLiquidityPct} % de la liquidité au créateur`,
    `Exécutant <code>${esc(c.creator)}</code>${c.newExecutor ? ' 🆕 <b>nouvel exécutant</b>' : ''}`,
    links(c._id),
    histLine(s),
    `<i>Observation seulement : l'opérateur coupe quand il veut, la coupure efface tout.</i>`,
  ].join('\n');
}

export function formatGraduation(c, s, now = Date.now()) {
  const ageMin = (new Date(c.migratedAt ?? now).getTime() - new Date(c.createdAt).getTime()) / 60000;
  const mcSol = c.migrationPrice ? c.migrationPrice * 1e9 : null;
  const hist = s.graduated ? `📊 Cette usine coupe en général <b>${fmtMin(s.medianAfterMig)} après la graduation</b> (${s.graduated} cycle(s)), pic médian après graduation ${fx(s.medianPeakAfterMig)}.` : '📊 Pas encore de coupure après graduation enregistrée pour cette usine.';
  return [
    `🎓 <b>Graduation</b> ${title(c)} après ${ageMin.toFixed(0)} min (usine ${OperatorWatch.code(c.config)})`,
    `Pool final ouvert · capitalisation ≈ ${mcSol ? `${Math.round(mcSol)} SOL` : '?'} · ${sol(c.poolSol)} dans le pool · prix ${fx(c.lastPrice / c.entryPrice)} depuis l'alerte`,
    hist,
    links(c._id),
  ].join('\n');
}

export function formatFollow(c, x, ageMin) {
  const risk = ageMin >= C.follow.riskMin ? ' ⚠️ <b>zone de risque</b>' : '';
  return `⏱️ ${title(c)} · ${ageMin.toFixed(0)} min${risk}\nPrix ${fx(x)} depuis l'alerte (pic ${fx(c.peakX)})${c.migrationPrice ? ` · ${fx(c.lastPrice / c.migrationPrice)} depuis la graduation` : ''} · ${sol(c.poolSol)} dans le pool (${c.dammPool ? 'pool final' : c.migratedAt ? 'graduation en cours' : 'courbe'})`;
}

export function formatCut(c, s) {
  return [
    isCut(c.cutReason) ? `🔴 <b>Coupure</b> ${title(c)} après <b>${fmtMin(c.durationMin)}</b> (${esc(c.cutReason)})` : `⚪ <b>Fin du suivi</b> ${title(c)} après ${fmtMin(c.durationMin)} (${esc(c.cutReason)})`,
    `Pic ${fx(c.peakX)} depuis l'alerte${c.afterMigMin != null ? ` · coupé ${fmtMin(c.afterMigMin)} après la graduation (pic après graduation ${fx(c.peakAfterMig)})` : ' · avant la graduation'} · SOL dans le pool juste avant ${sol(c.cutPoolSol)} (max ${sol(c.maxPoolSol)})`,
    histLine(s),
  ].join('\n');
}

export function formatOperators(snap, now = Date.now()) {
  const lines = [`🏭 <b>Usines à tokens</b> · WebSocket ${snap.connected ? '🟢' : '🔴'} · créations Meteora vues ${snap.stats.creations}, usines ${snap.stats.matched}, dont suivies ${snap.stats.followed} · /usines pour choisir`];
  lines.push(snap.active.length ? `\n<b>En cours (${snap.active.length})</b>` : '\nAucun cycle en cours.');
  for (const c of snap.active) {
    const age = (now - new Date(c.createdAt).getTime()) / 60000;
    lines.push(`• ${title(c)}\n   ${age.toFixed(0)} min · ${fx(c.lastPrice / c.entryPrice)} (pic ${fx(c.peakX)}) · ${sol(c.poolSol)}`);
  }
  const h = (label, s) => (s.n ? `${label} : ${s.n} cycle(s), coupure médiane ${fmtMin(s.medianMin)} (min ${fmtMin(s.minMin)}), pic médian ${fx(s.medianPeak)}, SOL à la coupure ${sol(s.medianCutSol)}` : `${label} : aucun cycle terminé`);
  lines.push('', '<b>Usines suivies</b> (alertes)', h('24 h', snap.day), h('7 j', snap.week));
  lines.push('', `<b>Autres usines</b> (sans alerte) : ${snap.othersActive} en cours · ${h('24 h', snap.others)}`);
  if (snap.recent.length) {
    lines.push('', '<b>Derniers cycles</b>');
    for (const d of snap.recent) lines.push(`• ${title(d)} · coupé à ${fmtMin(d.durationMin)} · pic ${fx(d.peakX)} · ${sol(d.cutPoolSol)}`);
  }
  if (snap.executors.length) {
    lines.push('', '<b>Exécutants suivis</b>');
    for (const e of snap.executors) lines.push(`• <code>${esc(e._id)}</code> · ${e.launches} lancement(s), vu il y a ${Math.round((now - new Date(e.lastSeenAt).getTime()) / 60000)} min`);
  }
  return lines.join('\n');
}

const ago = (d, now) => { const m = Math.round((now - new Date(d)) / 60000); return m < 60 ? `il y a ${m} min` : m < 1440 ? `il y a ${Math.round(m / 60)} h` : `il y a ${Math.round(m / 1440)} j`; };

// Une usine suivie réapparaît avec une nouvelle config.
export function formatSuccession(c, link, hops, real) {
  const code = OperatorWatch.code(c.config);
  const why = link.via === 'argent'
    ? `La piste de l'argent mène à un ancien exécutant de cette usine, en ${hops.length} étape(s) (${hops.at(-1).sol.toFixed(1)} SOL au départ, ${hops[0].sol.toFixed(1)} SOL à l'arrivée).`
    : `Même ${link.via} qu'un ancien lancement de cette usine.`;
  return [
    `🔁 <b>L'usine ${link.root} a une nouvelle config : ${code}</b>`,
    why,
    `Token : <code>${esc(c._id)}</code>\nCourbe ${c.thresholdSol} SOL · config <code>${esc(c.config)}</code>`,
    `Alertes et papier continuent dessus.${real ? ` Le RÉEL n'achète pas encore sur cette config : /reel_usine_${code} pour l'autoriser.` : ''} /oublier_${code} si c'est une erreur.`,
  ].join('\n\n');
}

// /suivies : toutes les usines dont les nouveaux tokens sont alertés (et pris en paper trading).
export function formatFollowed(r, paper = null, now = Date.now()) {
  if (!r.factories.length && !r.idleClaimers.length) return ['✅ <b>Usines suivies</b> : aucune. /usines pour en choisir une.'];
  const blocks = [`✅ <b>Usines suivies</b> : ${r.factories.length} usine(s)${r.executors ? ` · ${r.executors} exécutant(s) suivi(s)` : ''}\nLeurs nouveaux tokens sont alertés.`];
  for (const f of r.factories) {
    const pp = paper ? [...paper.byFactory.entries()].filter(([k]) => k.endsWith(`|${f.code}`)).map(([k, x]) => `${esc(paper.label(k.split('|')[0]))} ${x.n} trade(s) ${x.pnl >= 0 ? '+' : ''}${x.pnl.toFixed(3)} SOL`) : [];
    blocks.push([
      `${f.running ? '🟢' : '⚪'} <b>${f.code}</b>${f.thresholdSol ? ` · courbe ${f.thresholdSol} SOL` : ''}${f.by === 'bénéficiaire' ? ' · suivie par son bénéficiaire' : ''}${f.root ? ` · 🔁 nouvelle config de ${f.root}` : ''}`,
      `${f.running ? `${f.running} cycle(s) en cours · ` : ''}${f.day} lancement(s) en 24 h, ${f.week} en 7 j (${f.graduated} gradué(s))${f.lastAt ? ` · dernier ${ago(f.lastAt, now)}` : ' · aucun lancement vu en 7 j'}`,
      pp.length ? `📝 7 j :\n  ${pp.join('\n  ')}` : null,
      `<code>${esc(f.config)}</code>`,
      f.by === 'usine' ? `/oublier_${f.code}` : null,
    ].filter(Boolean).join('\n'));
  }
  if (r.idleClaimers.length) blocks.push(`Bénéficiaires suivis sans lancement en 7 j : ${r.idleClaimers.map((c) => `<code>${esc(c.slice(0, 8))}…</code>`).join(', ')}`);
  return blocks;
}

export function formatFactories(list, now = Date.now(), max = 15) {
  if (!list.length) return ['🏭 <b>Usines actives</b> : aucun cycle en cours en ce moment.'];
  const n = list.reduce((a, g) => a + g.cycles.length, 0);
  const blocks = [`🏭 <b>Usines actives</b> : ${list.length} usine(s), ${n} cycle(s) en cours${list.length > max ? ` (les ${max} premières)` : ''}\n✅ = alertes actives`];
  for (const g of list.slice(0, max)) {
    const cyc = g.cycles.slice(0, 3).map((c) => `\n• <code>${esc(c._id)}</code> ${((now - new Date(c.createdAt).getTime()) / 60000).toFixed(0)} min ${fx(c.lastPrice / c.entryPrice)}`).join('');
    const hist = g.cuts24h ? `coupure médiane ${fmtMin(g.medianMin)}${g.medianAfterMig != null ? ` (${fmtMin(g.medianAfterMig)} après la graduation)` : ''}, la plus rapide ${fmtMin(g.minMin)}` : 'aucune coupure vue';
    blocks.push([
      `${g.followed ? '✅' : '▫️'} <b>${g.code}</b> · courbe ${g.thresholdSol} SOL · ${g.cycles.length} en cours :${cyc}${g.cycles.length > 3 ? `\n• … et ${g.cycles.length - 3} autre(s)` : ''}`,
      `24 h : ${g.launches24h} lancement(s), ${hist}`,
      g.followed ? `/oublier_${g.code}` : `/suivre_${g.code}`,
    ].join('\n'));
  }
  return blocks;
}
