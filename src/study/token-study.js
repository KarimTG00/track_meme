// Étude de tous les nouveaux tokens pump.fun : combien font ×2, ×5, ×10, ×100, ×1000, et avec quelles caractéristiques.
// Chaque token enregistré par le collecteur est suivi (collection token_study) :
//   - multiple = market cap en SOL / market cap en SOL à la création (après l'achat du créateur) ;
//   - relevés fréquents au début (1 min) puis espacés (voir config/study.json) ;
//   - instantanés à 1, 2, 3, 5, 10, 15, 30 min… (achats, ventes, volume), holders à 5 et 30 min ;
//   - maximum, minimum avant le maximum (« crash avant de monter »), délai pour atteindre chaque palier.
// Un token sans transaction depuis 1 h et sous son prix de création est considéré mort : son suivi s'arrête.
import { checkHelius } from '../lib/helius-quota.js';
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';

export const studyConfig = JSON.parse(readFileSync(new URL('../../config/study.json', import.meta.url), 'utf8'));
const C = studyConfig;
const PUMP_SUPPLY = 1_000_000_000;
const CURVE_FLOOR_SOL = 27.95; // market cap de départ de la bonding curve pump.fun, en SOL
const r3 = (x) => Math.round(x * 1000) / 1000;

// Délai avant le prochain relevé (minutes), ou null si le suivi est terminé.
export function nextDelayMin(ageMin, maxX) {
  for (const s of C.schedule.steps) if (ageMin < s.maxAgeMin) return s.everyMin;
  const lt = C.schedule.longTail;
  if (maxX >= lt.minMaxX && ageMin < lt.maxDays * 1440) return lt.everyMin;
  return null;
}

// Holders d'après les 20 plus gros comptes (Helius). Le plus gros est la bonding curve (ou le pool après migration).
// Moins de 20 comptes = nombre exact de holders ; 20 = « 20 ou plus ».
async function largestHolders(heliusUrl, mint) {
  const res = await fetch(heliusUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenLargestAccounts', params: [mint, { commitment: 'confirmed' }] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) { checkHelius(res.status, await res.text().catch(() => '')); throw new Error(`HTTP ${res.status}`); }
  const r = await res.json();
  if (r.error) throw new Error(r.error.message);
  const amounts = (r.result?.value || []).map((a) => Number(a.uiAmount ?? 0)).filter((x) => x > 0).sort((a, b) => b - a);
  const others = amounts.slice(1);
  const pct = (x) => Math.round((x / PUMP_SUPPLY) * 1000) / 10;
  return {
    n: others.length, // holders hors curve (19 = « 19 ou plus »)
    capped: amounts.length >= 20,
    top1Pct: pct(others[0] ?? 0),
    top10Pct: pct(others.slice(0, 10).reduce((s, x) => s + x, 0)),
    curvePct: pct(amounts[0] ?? 0),
  };
}

export class TokenStudy {
  constructor(db, market, { heliusKey = process.env.HELIUS_API_KEY, collection = 'token_study' } = {}) {
    this.col = db.collection(collection);
    this.tokens = db.collection('tokens');
    this.market = market;
    this.heliusUrl = heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : null;
    this.buffer = [];
    this.timers = [];
    this.running = false;
    this.stats = { enrolled: 0, checks: 0, finished: 0, holderChecks: 0, errors: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('token_study').createIndexes([
      { key: { status: 1, nextCheckAt: 1 } },
      { key: { createdAt: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
  }

  // Branché sur l'événement 'inserted' du collecteur de tokens.
  enroll(doc) {
    if (!(doc.marketCapSol > 0)) return;
    // pump.fun uniquement : PumpPortal envoie aussi des tokens letsbonk.fun (pool « bonk »), au fonctionnement différent.
    if (doc.pool && doc.pool !== 'pump') return;
    const createdAt = doc.createdAt ?? new Date();
    this.buffer.push({
      _id: doc.mint,
      symbol: doc.symbol,
      name: doc.name,
      creator: doc.creator,
      createdAt,
      entryMcSol: doc.marketCapSol,
      devSol: doc.initialBuySol ?? null,
      devPct: doc.initialBuy != null ? Math.round((doc.initialBuy / PUMP_SUPPLY) * 1000) / 10 : null,
      status: 'active',
      nextCheckAt: new Date(createdAt.getTime() + 60_000),
      checks: 0,
      lastX: 1,
      maxX: 1,
      maxAtMin: 0,
      minX: 1,
      minXBeforeMax: 1,
      reached: {},
      snaps: {},
      holders: {},
      expireAt: new Date(createdAt.getTime() + C.retentionDays * 86_400_000),
    });
  }

  start() {
    // Inscriptions groupées (une requête toutes les 5 s au lieu d'une par token).
    this.timers.push(setInterval(() => this.#flush(), 5000));
    this.timers.push(setInterval(() => this.tick(), C.tickSec * 1000));
  }

  stop() { for (const t of this.timers) clearInterval(t); this.#flush(); }

  async #flush() {
    if (!this.buffer.length) return;
    const docs = this.buffer.splice(0);
    try {
      const r = await this.col.insertMany(docs, { ordered: false });
      this.stats.enrolled += r.insertedCount;
    } catch (err) {
      if (err.code !== 11000 && !err.writeErrors) { this.stats.errors++; log.warn(`Étude des tokens (inscription) : ${err.message}`); }
      else this.stats.enrolled += err.result?.insertedCount ?? 0;
    }
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      const due = await this.col.find({ status: 'active', nextCheckAt: { $lte: new Date(now) } }).sort({ nextCheckAt: 1 }).limit(C.batchLimit).toArray();
      if (!due.length) return;
      const md = await this.market.get(due.map((d) => d._id));

      // Holders aux âges prévus (Helius), seulement pour les tokens qui s'échangent.
      const holderJobs = [];
      for (const d of due) {
        const age = (now - d.createdAt.getTime()) / 60_000;
        for (const at of C.holdersAtMin) {
          if (age >= at && !d.holders?.[`m${at}`] && md.get(d._id)) holderJobs.push({ d, key: `m${at}` });
        }
      }
      const holders = new Map();
      if (this.heliusUrl) {
        for (let i = 0; i < holderJobs.length; i += 4) {
          await Promise.all(holderJobs.slice(i, i + 4).map(async ({ d, key }) => {
            try {
              holders.set(`${d._id}:${key}`, await largestHolders(this.heliusUrl, d._id));
              this.stats.holderChecks++;
            } catch { /* relevé manqué : on réessaiera au passage suivant */ }
          }));
        }
      }

      // Métadonnées (réseaux sociaux) recopiées une fois, les tokens étant supprimés après 48 h.
      const needMeta = due.filter((d) => d.social === undefined && (now - d.createdAt.getTime()) >= 5 * 60_000).map((d) => d._id);
      const metas = needMeta.length
        ? new Map((await this.tokens.find({ mint: { $in: needMeta } }, { projection: { mint: 1, metadata: 1, metadataStatus: 1 } }).toArray()).map((t) => [t.mint, t]))
        : new Map();
      metas.asked = new Set(needMeta); // demandé mais absent (token déjà supprimé) : réseaux marqués absents
      const ops = due.map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $set: this.#update(d, md.get(d._id), holders, metas, now) } } }));
      await this.col.bulkWrite(ops, { ordered: false });
      this.stats.checks += due.length;
    } catch (err) {
      this.stats.errors++;
      log.warn(`Étude des tokens : ${err.message}`);
    } finally {
      this.running = false;
    }
  }

  #update(d, m, holders, metas, now) {
    const ageMin = (now - d.createdAt.getTime()) / 60_000;
    const set = { lastCheckAt: new Date(now), checks: (d.checks ?? 0) + 1 };

    for (const at of C.holdersAtMin) {
      const h = holders.get(`${d._id}:m${at}`);
      if (h) set[`holders.m${at}`] = h;
    }
    if (metas.has(d._id) || (metas.asked?.has(d._id))) {
      const meta = metas.get(d._id)?.metadata ?? {};
      set.social = { twitter: Boolean(meta.twitter), telegram: Boolean(meta.telegram), website: Boolean(meta.website), descLen: meta.description?.length ?? 0 };
    }

    if (!m || !(m.priceNative > 0)) {
      // Jamais indexé par DexScreener (aucun échange hors créateur) : abandon après un délai.
      if (!d.firstSeenAt && ageMin >= C.dead.notIndexedGiveUpMin) return { ...set, status: 'never_traded', finishedAt: new Date(now) };
      return { ...set, nextCheckAt: new Date(now + (nextDelayMin(ageMin, d.maxX) ?? 5) * 60_000) };
    }

    let mcSol = m.priceNative * PUMP_SUPPLY;
    // Sur la bonding curve, le market cap ne peut pas descendre sous celui de départ (~27,95 SOL : 30 SOL virtuels
    // pour 1,073 milliard de tokens). DexScreener renvoie parfois un prix plus bas, impossible : ramené au plancher.
    const onCurve = !m.dexIds?.some((id) => id !== 'pumpfun');
    if (onCurve && mcSol < CURVE_FLOOR_SOL * 0.99) {
      mcSol = CURVE_FLOOR_SOL;
      set.floorFixes = (d.floorFixes ?? 0) + 1;
    }
    const x = mcSol / d.entryMcSol;
    // Garde-fou : un multiple au-delà de ×100 000 (plus de 3 millions de SOL de market cap) est une donnée erronée.
    if (x > 100_000) {
      set.badPrice = (d.badPrice ?? 0) + 1;
      return { ...set, nextCheckAt: new Date(now + (nextDelayMin(ageMin, d.maxX) ?? 5) * 60_000) };
    }
    set.lastX = r3(x);
    set.lastMcUsd = Math.round(m.marketCap);
    if (!d.firstSeenAt) { set.firstSeenAt = new Date(now); set.firstX = r3(x); set.firstSeenMin = Math.round(ageMin * 10) / 10; }
    if (m.dexIds?.some((id) => id !== 'pumpfun')) set.graduated = true;

    let { maxX, minX } = d;
    if (x > maxX) {
      maxX = x;
      set.maxX = r3(x);
      set.maxAtMin = Math.round(ageMin);
      set.maxMcUsd = Math.round(m.marketCap);
      set.minXBeforeMax = r3(Math.min(minX, x));
    }
    if (x < minX) { minX = x; set.minX = r3(x); }
    if (ageMin <= 15 && x < (d.minX15 ?? Infinity)) set.minX15 = r3(x);
    for (const th of C.thresholds) if (x >= th && d.reached?.[`x${th}`] == null) set[`reached.x${th}`] = Math.round(ageMin);

    for (const at of C.snapshotsMin) {
      if (ageMin >= at && !d.snaps?.[`m${at}`]) {
        set[`snaps.m${at}`] = { x: r3(x), b: m.buys5m, s: m.sells5m, v: Math.round(m.vol5m), mc: Math.round(m.marketCap) };
      }
    }

    // Mort : plus aucun échange depuis 1 h, sous le prix de création.
    const dead = ageMin >= C.dead.minAgeMin && m.buys1h + m.sells1h === 0 && x < 1;
    const delay = nextDelayMin(ageMin, Math.max(maxX, x));
    if (dead || delay == null) {
      set.status = dead ? 'dead' : 'done';
      set.finishedAt = new Date(now);
    } else {
      set.nextCheckAt = new Date(now + delay * 60_000);
    }
    return set;
  }
}
