// Suivi en temps réel d'une narrative alertée : chaque nouveau token pump.fun qui en fait partie est envoyé sur Telegram.
// Chaque suivi a un identifiant court (N1, N2...), s'arrête seul après live.maxHours, ou avec /stop_N1 (ou /stop all).
// Un token fait partie de la narrative s'il contient au moins 2 de ses mots (nom, ticker ou description), ou un de ses mots
// principaux pour une narrative de fond ; on attend
// sa description (métadonnées, ~5 s) au plus descWaitSec avant de décider.
import { log } from '../lib/logger.js';
import { radarConfig, descWords } from './radar.js';

const L = radarConfig.live;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cleanDesc = (d) => String(d ?? '').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();

export class NarrativeLive {
  constructor(db, telegram) {
    this.col = db.collection('narrative_watches');
    this.telegram = telegram;
    this.watches = new Map(); // id -> watch
    this.pending = new Map(); // mint -> { doc, timer } en attente de description
    this.timer = null;
    this.stats = { matched: 0, sent: 0, skipped: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('narrative_watches').createIndexes([{ key: { active: 1 } }]);
  }

  async start() {
    for (const w of await this.col.find({ active: true }).toArray()) this.watches.set(w._id, { ...w, times: [] });
    this.timer = setInterval(() => this.#expire().catch((e) => log.warn(`Suivi des narratives : ${e.message}`)), 60_000);
  }

  stop() {
    clearInterval(this.timer);
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }

  active() { return [...this.watches.values()].sort((a, b) => a.seq - b.seq); }

  // Démarre le suivi d'un thème alerté. Renvoie l'identifiant (ex. « N3 »).
  async watch(theme, now = Date.now()) {
    // Même narrative déjà suivie : on garde le suivi existant.
    const same = this.active().find((w) => (theme.nid && w.nid === theme.nid) || w.label === theme.label);
    if (same) return same._id;
    const { seq } = await this.col.findOneAndUpdate({ _id: '__seq' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    const w = {
      _id: `N${seq}`, seq, nid: theme.nid ?? null, label: theme.label, subject: theme.explain?.subject || theme.label, words: theme.words, core: theme.core ?? [],
      need: Math.min(2, theme.words.length), startedAt: new Date(now), endsAt: new Date(now + L.maxHours * 3600_000),
      active: true, sent: 0, skipped: 0,
    };
    await this.col.insertOne(w);
    this.watches.set(w._id, { ...w, times: [] });
    return w._id;
  }

  // Arrête un suivi (id) ou tous ('all'). Renvoie les identifiants arrêtés.
  async stopWatch(id, reason = 'commande /stop') {
    const ids = id === 'all' ? [...this.watches.keys()] : this.watches.has(id) ? [id] : [];
    for (const i of ids) {
      this.watches.delete(i);
      await this.col.updateOne({ _id: i }, { $set: { active: false, stoppedAt: new Date(), stopReason: reason } });
    }
    return ids;
  }

  async #expire(now = Date.now()) {
    for (const w of this.active()) {
      if (w.endsAt.getTime() > now) continue;
      await this.stopWatch(w._id, 'durée maximale');
      await this.telegram.sendMessage(`⏹️ Suivi <b>${w._id}</b> terminé (${L.maxHours} h) : <b>${esc(w.subject)}</b> · ${w.sent} token(s) envoyé(s)`, { silent: true })
        .catch((e) => log.warn(`Suivi des narratives : ${e.message}`));
    }
  }

  // Nouveau token enregistré : on attend sa description si elle doit arriver.
  onInserted(doc) {
    if (!this.watches.size || doc.pool !== 'pump') return;
    if (!doc.uri) return void this.#evaluate(doc, null);
    const timer = setTimeout(() => {
      this.pending.delete(doc.mint);
      this.#evaluate(doc, null);
    }, L.descWaitSec * 1000);
    this.pending.set(doc.mint, { doc, timer });
  }

  // Description reçue (ou échec : null).
  onDescribed({ mint, description }) {
    const p = this.pending.get(mint);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(mint);
    this.#evaluate(p.doc, description);
  }

  // Renvoie le suivi dont le token fait partie, ou null.
  match(doc, description) {
    const ws = new Set([...(doc.words || []), ...descWords(cleanDesc(description))]);
    // Un mot principal suffit (narratives de fond, ex. « quantum ») ; sinon au moins need mots de la narrative.
    return this.active().find((w) => (w.core ?? []).some((x) => ws.has(x)) || w.words.filter((x) => ws.has(x)).length >= w.need) ?? null;
  }

  async #evaluate(doc, description, now = Date.now()) {
    const w = this.match(doc, description);
    if (!w) return;
    this.stats.matched++;
    // Limite par suivi : au plus maxPerHour tokens envoyés par heure.
    w.times = w.times.filter((t) => now - t < 3600_000);
    if (w.times.length >= L.maxPerHour) {
      w.skipped++;
      this.stats.skipped++;
      await this.col.updateOne({ _id: w._id }, { $inc: { skipped: 1 } }).catch(() => {});
      return;
    }
    w.times.push(now);
    try {
      await this.telegram.sendMessage(formatLiveToken(w, doc, description, now));
      w.sent++;
      this.stats.sent++;
      await this.col.updateOne({ _id: w._id }, { $inc: { sent: 1 }, $set: { lastSentAt: new Date(now) } });
    } catch (err) {
      log.warn(`Suivi ${w._id} : envoi de $${doc.symbol} en échec (${err.message})`);
    }
  }
}

export function formatLiveToken(w, doc, description, now = Date.now()) {
  const sec = Math.max(0, Math.round((now - new Date(doc.createdAt).getTime()) / 1000));
  const d = cleanDesc(description);
  return [
    `🆕 <b>${w._id}</b> · ${esc(w.subject)}`,
    `<b>$${esc(doc.symbol)}</b> ${esc(doc.name).slice(0, 40)} · créé il y a ${sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`}`,
    d ? `📝 ${esc(d.length > 160 ? `${d.slice(0, 160)}…` : d)}` : '📝 pas de description',
    `<code>${esc(doc.mint)}</code>`,
    `<a href="https://pump.fun/coin/${esc(doc.mint)}">pump.fun</a> · arrêter ce suivi : /stop_${w._id}`,
  ].join('\n');
}

export function formatWatches(watches, now = Date.now()) {
  if (!watches.length) return '📡 Aucun suivi en temps réel en cours. Un suivi démarre avec chaque vague 🌊 d\'une narrative de fond.';
  return ['📡 <b>Suivis en temps réel</b>', ...watches.map((w) => {
    const left = Math.max(0, Math.round((w.endsAt.getTime() - now) / 60_000));
    return `• <b>${w._id}</b> ${esc(w.subject)} · ${w.sent} envoyé(s)${w.skipped ? `, ${w.skipped} non envoyé(s) (limite)` : ''} · reste ${left < 60 ? `${left} min` : `${(left / 60).toFixed(1)} h`} · /stop_${w._id}`;
  }), '', 'Tout arrêter : /stop all'].join('\n');
}
