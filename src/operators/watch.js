// Observation des « usines à tokens » sur Meteora DBC (bonding curve de Meteora).
// Schéma repéré le 2026-12-08 : l'opérateur crée un token avec une toute petite courbe (11 SOL, 9 % de l'offre en vente),
// en achète ~99 % dans le bloc de création, récupère 89 % de la liquidité à la migration vers DAMM v2,
// puis vend son stock et retire la liquidité (~21 min en médiane, de 8 à 51 min).
//
// Détection (WebSocket Helius, logsSubscribe) :
//   - toutes les créations de pool du programme DBC ; empreinte lue dans la config de la courbe (cache) puis dans le pool ;
//   - les transactions de chaque exécutant repéré : un RemoveLiquidity sur un token suivi = coupure.
// Suivi : relevé toutes les follow.pollSec (compte du pool pendant la courbe, DexScreener après la migration),
// message en réponse à l'alerte toutes les follow.messageEveryMin. Chaque cycle est enregistré (operator_launches)
// pour mesurer quand l'opérateur coupe. Le bot alerte seulement : il n'achète rien.
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';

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
const priceOf = (sqrt, decimals) => (Number(sqrt) / 2 ** 64) ** 2 * 10 ** (decimals - 9); // SOL par token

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

// L'empreinte de l'usine dans la config : courbe minuscule, presque toute la liquidité au créateur.
export function configMatches(cfg, F = C.fingerprint) {
  if (cfg.quoteMint !== WSOL || !cfg.supply) return false;
  return cfg.thresholdSol >= F.minThresholdSol && cfg.thresholdSol <= F.maxThresholdSol
    && cfg.swapBaseAmount / cfg.supply <= F.maxCurveShare
    && cfg.creatorLiquidityPct >= F.minCreatorLiquidityPct;
}

// Coupure réelle (retrait ou vente) : ni délai dépassé, ni token abandonné.
const isCut = (r) => !!r && !String(r).startsWith('plus de') && !String(r).startsWith('inactif');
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
        if (r.status === 429 || r.status >= 500) { await sleep(800 * a); continue; }
        const j = await r.json();
        if (j.error) throw new Error(j.error.message);
        return j.result;
      } catch (err) {
        if (a === 4) throw err;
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
      const tx = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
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
      feeClaimer: cfg.feeClaimer, leftoverReceiver: cfg.leftoverReceiver, decimals: cfg.decimals, newExecutor, followed,
      entryPrice: price, lastPrice: price, peakX: 1, peakAt: new Date(now), poolSol: p.quoteSol, maxPoolSol: p.quoteSol,
      migratedAt: null, series: [{ t: new Date(now), x: 1, sol: p.quoteSol, phase: 'courbe' }],
      status: 'active', lastMessageAt: new Date(now), messageId: null,
    };
    if (!followed) {
      await this.launches.insertOne(c);
      this.active.set(mint, c);
      log.info(`Usines à tokens : autre usine ${mint} (config ${config}), enregistrée sans alerte`);
      return c;
    }
    this.stats.followed++;
    await this.#noteExecutor(creator, now);
    if (this.telegram) {
      const stats = await this.history();
      const m = await this.telegram.sendMessage(formatLaunch(c, stats, now)).catch((e) => { log.warn(`Usines à tokens : alerte non envoyée (${e.message})`); return null; });
      c.messageId = m?.message_id ?? null;
    }
    await this.launches.insertOne(c);
    this.active.set(mint, c);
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
      removedConfigs: [...this.removed.configs], removedClaimers: [...this.removed.claimers],
    } }, { upsert: true });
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
      { projection: { config: 1, status: 1, durationMin: 1, cutReason: 1 } },
    ).toArray();
    for (const g of groups.values()) {
      const mine = docs.filter((d) => d.config === g.config);
      const cuts = mine.filter((d) => d.status === 'cut' && isCut(d.cutReason));
      g.launches24h = mine.length;
      g.cuts24h = cuts.length;
      g.medianMin = median(cuts.map((d) => d.durationMin));
      g.minMin = cuts.length ? Math.min(...cuts.map((d) => d.durationMin)) : null;
      g.followed = this.isFollowed(g.config, g.feeClaimer);
      g.cycles.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return [...groups.values()].sort((a, b) => b.followed - a.followed || b.cycles.length - a.cycles.length || b.launches24h - a.launches24h);
  }

  // Retrouve la config d'une usine d'après son code (configs vues ou cycles en cours).
  #findConfig(code) {
    const want = String(code ?? '').trim().toLowerCase();
    if (!want) return { error: 'code manquant' };
    const all = new Set([...this.configs.keys(), ...[...this.active.values()].map((c) => c.config), ...this.followedConfigs]);
    const found = [...all].filter((a) => OperatorWatch.code(a) === want || a.toLowerCase() === want);
    if (!found.length) return { error: `aucune usine « ${want} » vue depuis le démarrage` };
    if (found.length > 1) return { error: `code « ${want} » ambigu (${found.length} usines)` };
    return { config: found[0] };
  }

  // Active les alertes d'une usine pour ses prochains lancements (alerte 🏭, suivi ⏱️, coupure 🔴).
  async followFactory(code, now = Date.now()) {
    const { config, error } = this.#findConfig(code);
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
    const { config, error } = this.#findConfig(code);
    if (error) return { error };
    const feeClaimer = this.configs.get(config)?.cfg?.feeClaimer ?? [...this.active.values()].find((c) => c.config === config)?.feeClaimer ?? null;
    const was = this.isFollowed(config, feeClaimer);
    this.followedConfigs.delete(config);
    this.removed.configs.add(config);
    if (feeClaimer) { this.followedClaimers.delete(feeClaimer); this.removed.claimers.add(feeClaimer); }
    // Ses exécutants ne rendent plus ses lancements « suivis ».
    const creators = new Set(await this.launches.distinct('creator', { config }));
    for (const a of creators) this.executors.delete(a);
    let stopped = 0;
    for (const c of this.active.values()) if (c.config === config && c.followed) { c.followed = false; stopped++; await this.launches.updateOne({ _id: c._id }, { $set: { followed: false } }); }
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

  // Nom et ticker : extension de métadonnées du mint Token-2022, sinon DexScreener plus tard.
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
    const set = { status: 'cut', cutAt: new Date(at), cutReason: reason, cutSignature: signature, durationMin, cutPoolSol: c.poolSol, maxPoolSol: c.maxPoolSol, peakX: c.peakX, peakAt: c.peakAt, lastX: c.lastPrice / c.entryPrice, migratedAt: c.migratedAt, name: c.name, symbol: c.symbol, series: c.series };
    await this.launches.updateOne({ _id: c._id }, { $set: set });
    Object.assign(c, set);
    this.stats.cuts++;
    if (!c.followed) return c;
    if (this.telegram) {
      const stats = await this.history();
      await this.telegram.sendMessage(formatCut(c, stats), { replyTo: c.messageId }).catch((e) => log.warn(`Usines à tokens : message de coupure non envoyé (${e.message})`));
    }
    log.notice(`Usine à tokens : coupure de ${c.symbol ? `$${c.symbol} ` : ''}${c._id} après ${durationMin.toFixed(1)} min (${reason})`);
    return c;
  }

  // --- Suivi des cycles en cours ---
  // Pools encore sur la courbe : lus en lot (getMultipleAccounts, 100 par requête). Après la migration : DexScreener (30 par requête).
  async poll(now = Date.now()) {
    if (!this.active.size) return;
    const list = [...this.active.values()];
    const onCurve = list.filter((c) => !c.migratedAt);
    const pools = new Map();
    for (let i = 0; i < onCurve.length; i += 100) {
      const chunk = onCurve.slice(i, i + 100);
      const r = await this.rpc('getMultipleAccounts', [chunk.map((c) => c.pool), { encoding: 'base64', commitment: 'confirmed' }]);
      (r?.value ?? []).forEach((v, k) => { if (v) pools.set(chunk[k]._id, decodePool(Buffer.from(v.data[0], 'base64'))); });
    }
    const migrated = list.filter((c) => c.migratedAt || pools.get(c._id)?.migrated);
    const market = new Map();
    for (let i = 0; i < migrated.length; i += 30) for (const [k, v] of await this.#dexscreener(migrated.slice(i, i + 30).map((c) => c._id))) market.set(k, v);
    for (const c of list) {
      const ageMin = (now - new Date(c.createdAt).getTime()) / 60000;
      if (ageMin > C.follow.maxCycleMin) { await this.close(c, { at: now, reason: `plus de ${C.follow.maxCycleMin} min sans coupure vue` }); continue; }
      let pt = null;
      const p = pools.get(c._id);
      if (!c.migratedAt && p && !p.migrated) {
        pt = { price: priceOf(p.sqrt, c.decimals), sol: p.quoteSol, phase: 'courbe' };
      } else {
        if (!c.migratedAt && p?.migrated) c.migratedAt = new Date(now);
        const m = market.get(c._id);
        if (!m) continue;
        c.name ??= m.name; c.symbol ??= m.symbol; c.url = m.url;
        pt = { price: m.priceNative, sol: m.quoteSol, phase: 'pool final' };
        // Liquidité presque vide sans retrait vu (opérateur non suivi, abonnement coupé) : coupure.
        if (c.maxPoolSol > 0 && m.quoteSol < c.maxPoolSol * C.follow.deadLiquidityRatio) { await this.close(c, { at: now, reason: 'liquidité retirée (vue sur DexScreener)' }); continue; }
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
      c.series.push({ t: new Date(now), x: Math.round(x * 1000) / 1000, sol: Math.round(pt.sol * 100) / 100, phase: pt.phase });
      const update = { movePrice: c.movePrice, lastMoveAt: c.lastMoveAt, lastPrice: c.lastPrice, poolSol: c.poolSol, maxPoolSol: c.maxPoolSol, peakX: c.peakX, peakAt: c.peakAt, migratedAt: c.migratedAt, name: c.name, symbol: c.symbol };
      if (c.followed && this.telegram && now - new Date(c.lastMessageAt).getTime() >= C.follow.messageEveryMin * 60_000) {
        c.lastMessageAt = new Date(now);
        update.lastMessageAt = c.lastMessageAt;
        await this.telegram.sendMessage(formatFollow(c, x, ageMin), { silent: true, replyTo: c.messageId }).catch((e) => log.warn(`Usines à tokens : suivi non envoyé (${e.message})`));
      }
      await this.launches.updateOne({ _id: c._id }, { $set: update, $push: { series: c.series.at(-1) } });
    }
  }

  async #dexscreener(mints) {
    const out = new Map();
    try {
      const r = await this.fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.slice(0, 30).join(',')}`, { signal: AbortSignal.timeout(15_000) });
      const pairs = r.ok ? await r.json() : [];
      for (const p of Array.isArray(pairs) ? pairs : []) {
        if (p.quoteToken?.address !== WSOL) continue;
        const mint = p.baseToken?.address;
        const prev = out.get(mint);
        if (prev && prev.quoteSol >= (p.liquidity?.quote ?? 0)) continue;
        out.set(mint, { priceNative: Number(p.priceNative) || 0, quoteSol: Number(p.liquidity?.quote) || 0, name: p.baseToken?.name ?? null, symbol: p.baseToken?.symbol ?? null, url: p.url ?? null });
      }
    } catch (err) {
      log.info(`Usines à tokens : DexScreener indisponible (${err.message})`);
    }
    return out;
  }

  // Statistiques des cycles terminés (coupés par l'opérateur) sur les derniers jours.
  async history(days = 7, now = Date.now(), followed = true, config = null) {
    const docs = await this.launches.find({ ...(config ? { config } : { followed }), status: 'cut', cutReason: { $ne: null }, createdAt: { $gte: new Date(now - days * 86400_000) } }, { projection: { series: 0 } }).toArray();
    const real = docs.filter((d) => isCut(d.cutReason));
    return {
      n: real.length,
      medianMin: median(real.map((d) => d.durationMin)),
      minMin: real.length ? Math.min(...real.map((d) => d.durationMin)) : null,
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
const histLine = (s) => (s.n ? `📊 ${s.n} cycle(s) sur 7 j : coupure médiane ${fmtMin(s.medianMin)}, la plus rapide ${fmtMin(s.minMin)} · pic médian ${fx(s.medianPeak)} · SOL dans le pool à la coupure (médiane) ${sol(s.medianCutSol)}` : '📊 Pas encore de cycle enregistré. Historique du 8/12 (36 cycles) : coupure médiane 21 min, la plus rapide 8,5 min, 6 coupures avant 14 min.');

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

export function formatFollow(c, x, ageMin) {
  const risk = ageMin >= C.follow.riskMin ? ' ⚠️ <b>zone de risque</b>' : '';
  return `⏱️ ${title(c)} · ${ageMin.toFixed(0)} min${risk}\nPrix ${fx(x)} depuis l'alerte (pic ${fx(c.peakX)}) · ${sol(c.poolSol)} dans le pool (${c.migratedAt ? 'pool final' : 'courbe'})`;
}

export function formatCut(c, s) {
  return [
    isCut(c.cutReason) ? `🔴 <b>Coupure</b> ${title(c)} après <b>${fmtMin(c.durationMin)}</b> (${esc(c.cutReason)})` : `⚪ <b>Fin du suivi</b> ${title(c)} après ${fmtMin(c.durationMin)} (${esc(c.cutReason)})`,
    `Pic ${fx(c.peakX)} depuis l'alerte · dernier prix vu ${fx(c.lastX)} · SOL dans le pool juste avant ${sol(c.cutPoolSol)} (max ${sol(c.maxPoolSol)})`,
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

export function formatFactories(list, now = Date.now(), max = 15) {
  if (!list.length) return ['🏭 <b>Usines actives</b> : aucun cycle en cours en ce moment.'];
  const n = list.reduce((a, g) => a + g.cycles.length, 0);
  const blocks = [`🏭 <b>Usines actives</b> : ${list.length} usine(s), ${n} cycle(s) en cours${list.length > max ? ` (les ${max} premières)` : ''}\n✅ = alertes actives`];
  for (const g of list.slice(0, max)) {
    const cyc = g.cycles.slice(0, 3).map((c) => `\n• <code>${esc(c._id)}</code> ${((now - new Date(c.createdAt).getTime()) / 60000).toFixed(0)} min ${fx(c.lastPrice / c.entryPrice)}`).join('');
    const hist = g.cuts24h ? `coupure médiane ${fmtMin(g.medianMin)}, la plus rapide ${fmtMin(g.minMin)}` : 'aucune coupure vue';
    blocks.push([
      `${g.followed ? '✅' : '▫️'} <b>${g.code}</b> · courbe ${g.thresholdSol} SOL · ${g.cycles.length} en cours :${cyc}${g.cycles.length > 3 ? `\n• … et ${g.cycles.length - 3} autre(s)` : ''}`,
      `24 h : ${g.launches24h} lancement(s), ${hist}`,
      g.followed ? `/oublier_${g.code}` : `/suivre_${g.code}`,
    ].join('\n'));
  }
  return blocks;
}
