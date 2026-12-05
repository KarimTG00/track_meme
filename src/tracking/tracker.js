// Étape 6 : suivi des résultats. Pour chaque alerte, et pour le meilleur candidat non alerté de chaque sujet
// (« témoin », pour savoir ce que les seuils laissent passer), relève le market cap toutes les 5 min pendant 24 h :
// points de contrôle à +15 min, +1 h, +6 h, +24 h, maximum et minimum observés.
// Multiple = market cap / market cap au départ (l'offre pump.fun est fixe, donc c'est aussi le multiple du prix).
import { log } from '../lib/logger.js';
import { matchingConfig } from '../matching/token-search.js';

const cfg = matchingConfig.tracking;
const KEEP_DAYS = 90;
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

export const multiple = (mc, entry) => (mc != null && entry > 0 ? mc / entry : null);

export class OutcomeTracker {
  constructor(db, market, { telegram = null } = {}) {
    this.col = db.collection('tracking');
    this.alerts = db.collection('alerts');
    this.market = market;
    this.telegram = telegram;
    this.timer = null;
    this.running = false;
    this.stats = { tracked: 0, polls: 0, checkpoints: 0, followUps: 0, errors: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('tracking').createIndexes([
      { key: { status: 1, startedAt: 1 } },
      { key: { kind: 1, startedAt: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
  }

  start() {
    this.timer = setInterval(() => this.poll(), cfg.pollMinutes * 60_000);
    setTimeout(() => this.poll(), 20_000);
  }

  stop() { clearInterval(this.timer); }

  // kind : 'alert' ou 'shadow' (témoin). r : candidat évalué (voir matcher.evaluateStory). Ne fait rien s'il est déjà suivi.
  async track(kind, story, r, { alertId = null } = {}) {
    const mc = r.market?.marketCap;
    if (!(mc > 0)) return false;
    const now = new Date();
    const sid = String(story.id ?? story._id);
    const res = await this.col.updateOne(
      { _id: `${kind}:${sid}:${r.token.mint}` },
      {
        $setOnInsert: {
          kind,
          alertId,
          storyId: sid,
          storyTitle: story.title,
          storyScore: story.scores?.total ?? null,
          storyHot: Boolean(story.scores?.hot),
          mint: r.token.mint,
          symbol: r.token.symbol,
          name: r.token.name,
          tokenCreatedAt: r.token.createdAt,
          startedAt: now,
          entryMc: mc,
          entryBuys5m: r.market.buys5m,
          final: r.final,
          parts: r.parts,
          matchScore: r.matchScore,
          verdict: r.verdict?.verdict ?? null,
          top10Pct: r.safety?.holders?.top10Pct ?? null,
          devPct: r.safety?.devPct ?? null,
          creatorTokens48h: r.safety?.creatorTokens48h ?? null,
          status: 'active',
          checkpoints: {},
          followUps: [],
          maxMc: mc,
          maxAt: now,
          minMc: mc,
          lastMc: mc,
          lastAt: now,
          missing: 0,
          expireAt: new Date(now.getTime() + KEEP_DAYS * 86_400_000),
        },
      },
      { upsert: true },
    );
    if (res.upsertedCount) this.stats.tracked++;
    return res.upsertedCount > 0;
  }

  async poll() {
    if (this.running) return;
    this.running = true;
    try {
      const active = await this.col.find({ status: 'active' }).toArray();
      if (!active.length) return;
      this.stats.polls++;
      const data = await this.market.get(active.map((t) => t.mint));
      const now = Date.now();
      const ops = [];
      const followUps = [];
      for (const t of active) {
        const elapsedMin = (now - new Date(t.startedAt).getTime()) / 60_000;
        const mc = data.get(t.mint)?.marketCap ?? null;
        const set = { lastAt: new Date(now) };
        const update = { $set: set };
        if (mc > 0) {
          set.lastMc = mc;
          set.missing = 0;
          update.$max = { maxMc: mc };
          update.$min = { minMc: mc };
          if (mc > t.maxMc) set.maxAt = new Date(now);
        } else {
          update.$inc = { missing: 1 };
        }
        for (const [name, minutes] of Object.entries(cfg.checkpointsMinutes)) {
          if (t.checkpoints?.[name] || elapsedMin < minutes) continue;
          // Token disparu de DexScreener : dernier market cap connu (souvent la fin d'un rug).
          const value = mc > 0 ? mc : t.lastMc;
          set[`checkpoints.${name}`] = { mc: value, x: r2(multiple(value, t.entryMc)), at: new Date(now), stale: !(mc > 0) };
          this.stats.checkpoints++;
        }
        if (elapsedMin >= cfg.durationHours * 60) set.status = 'done';
        ops.push({ updateOne: { filter: { _id: t._id }, update } });

        if (t.kind === 'alert' && this.telegram && cfg.followUp.enabled) {
          for (const at of cfg.followUp.atMinutes) {
            // Pas de suivi en retard de plus d'une heure (ex. après un arrêt du bot).
            if (elapsedMin >= at && elapsedMin < at + 60 && !t.followUps?.includes(at)) followUps.push({ t, at, mc: mc > 0 ? mc : null });
          }
        }
      }
      if (ops.length) await this.col.bulkWrite(ops, { ordered: false });
      for (const f of followUps) await this.#followUp(f);
    } catch (err) {
      this.stats.errors++;
      log.warn(`Suivi des résultats : ${err.message}`);
    } finally {
      this.running = false;
    }
  }

  async #followUp({ t, at, mc }) {
    try {
      const alert = t.alertId ? await this.alerts.findOne({ _id: t.alertId }, { projection: { status: 1, telegramMessageId: 1 } }) : null;
      // Marqué comme fait même si l'alerte n'était pas partie (pas de suivi pour une alerte jamais reçue).
      await this.col.updateOne({ _id: t._id }, { $addToSet: { followUps: at } });
      if (alert?.status !== 'sent') return;
      const label = at < 60 ? `${at} min` : `${at / 60} h`;
      const x = multiple(mc, t.entryMc);
      const maxX = multiple(Math.max(t.maxMc ?? 0, mc ?? 0), t.entryMc);
      const now = x == null ? 'plus coté sur DexScreener' : `×${x.toFixed(2)} (${x >= 1 ? '+' : ''}${Math.round((x - 1) * 100)} %)`;
      const emoji = x == null ? '⚫' : x >= 2 ? '🚀' : x >= 1 ? '🟢' : x >= 0.5 ? '🟠' : '🔴';
      const html = `${emoji} <b>$${t.symbol}</b>, ${label} après l'alerte : ${now}\nMaximum observé ×${(maxX ?? 0).toFixed(2)}`;
      await this.telegram.sendMessage(html, { silent: true, replyTo: alert.telegramMessageId });
      this.stats.followUps++;
    } catch (err) {
      this.stats.errors++;
      log.warn(`Suivi Telegram $${t.symbol} : ${err.message}`);
    }
  }
}
