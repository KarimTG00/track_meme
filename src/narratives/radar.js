// Radar de narratives : repère les thèmes dont la fréquence accélère dans les noms des nouveaux tokens pump.fun.
// Les créateurs de pump.fun réagissent à l'attention en quelques minutes : un mot qui revient soudain dans les
// créations, chez plusieurs créateurs différents, signale une narrative qui se forme (souvent avant la presse).
//   accélération (« lift ») = fréquence du mot sur la fenêtre récente / fréquence sur les 24 h d'avant
//   anti-spam : nombre de créateurs différents (un seul créateur en série ne compte qu'une fois)
//   regroupement : les mots qui désignent les mêmes tokens (open + openai, kimchi + 1kimchi) forment un thème
// Pour chaque thème : l'argent suit-il (étude des tokens : échangés, ×2, meilleur multiple) et quelle actu en parle.
import { readFileSync } from 'node:fs';
import { log } from '../lib/logger.js';

export const radarConfig = JSON.parse(readFileSync(new URL('../../config/narratives.json', import.meta.url), 'utf8'));
const C = radarConfig;
const IGNORE = new Set(C.ignoreWords);

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// tokens : [{ mint, symbol, name, creator, createdAt, words }] couvrant fenêtre + base. Renvoie les thèmes d'une fenêtre.
export function themesForWindow(tokens, win, now = Date.now()) {
  const start = now - win.minutes * 60_000;
  const baseStart = start - C.baselineHours * 3600_000;
  const recent = [];
  let baseTotal = 0;
  const baseCount = new Map();
  for (const t of tokens) {
    const at = new Date(t.createdAt).getTime();
    if (at >= start && at <= now) recent.push(t);
    else if (at >= baseStart && at < start) {
      baseTotal++;
      for (const w of new Set(t.words || [])) baseCount.set(w, (baseCount.get(w) ?? 0) + 1);
    }
  }
  if (!recent.length || !baseTotal) return [];

  // Mots de la fenêtre récente : tokens et créateurs.
  const byWord = new Map();
  for (const t of recent) {
    for (const w of new Set(t.words || [])) {
      if (w.length < C.minWordLength || IGNORE.has(w) || /^\d+$/.test(w)) continue;
      let e = byWord.get(w);
      if (!e) byWord.set(w, (e = { word: w, mints: new Set(), creators: new Set() }));
      e.mints.add(t.mint);
      e.creators.add(t.creator ?? t.mint);
    }
  }
  const candidates = [];
  for (const e of byWord.values()) {
    const n = e.mints.size;
    const base = baseCount.get(e.word) ?? 0;
    // Lissage (+1) : un mot absent de la base n'a pas une accélération infinie.
    const lift = (n / recent.length) / ((base + 1) / baseTotal);
    if (n >= win.minTokens && e.creators.size >= win.minCreators && lift >= win.minLift) candidates.push({ ...e, n, base, lift });
  }
  candidates.sort((a, b) => b.creators.size - a.creators.size || b.lift - a.lift);

  // Regroupement : un mot rejoint un thème s'il désigne en grande partie les mêmes tokens.
  const themes = [];
  for (const c of candidates) {
    const th = themes.find((t) => {
      let inter = 0;
      for (const m of c.mints) if (t.mints.has(m)) inter++;
      return inter / Math.min(c.mints.size, t.mints.size) >= C.mergeOverlap;
    });
    if (th) {
      th.words.push(c.word);
      for (const m of c.mints) th.mints.add(m);
      for (const cr of c.creators) th.creators.add(cr);
      th.base = Math.max(th.base, c.base);
    } else {
      themes.push({ label: c.word, words: [c.word], mints: new Set(c.mints), creators: new Set(c.creators), base: c.base, lift: c.lift });
    }
  }
  const tokensByMint = new Map(recent.map((t) => [t.mint, t]));
  return themes.map((t) => ({
    label: t.label,
    words: t.words,
    window: win.label,
    windowMin: win.minutes,
    n: t.mints.size,
    creators: t.creators.size,
    base: t.base,
    lift: Math.round(t.lift * 10) / 10,
    tokens: [...t.mints].map((m) => tokensByMint.get(m)),
  }));
}

export class NarrativeRadar {
  constructor(db, { telegram = null } = {}) {
    this.db = db;
    this.tokens = db.collection('tokens');
    this.study = db.collection('token_study');
    this.stories = db.collection('stories');
    this.col = db.collection('narratives');
    this.telegram = telegram;
    this.timer = null;
    this.last = { at: null, themes: [] };
    this.alertTimes = [];
    this.stats = { runs: 0, alerts: 0, errors: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('narratives').createIndexes([
      { key: { lastSeenAt: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
  }

  start() {
    this.timer = setInterval(() => this.run().catch((e) => { this.stats.errors++; log.warn(`Radar de narratives : ${e.message}`); }), C.intervalMin * 60_000);
    setTimeout(() => this.run().catch((e) => { this.stats.errors++; log.warn(`Radar de narratives : ${e.message}`); }), 30_000);
  }

  stop() { clearInterval(this.timer); }

  // Calcule les thèmes actuels, enrichis (argent, actus). Ne modifie rien.
  async compute(now = Date.now()) {
    const maxWin = Math.max(...C.windows.map((w) => w.minutes));
    const since = new Date(now - maxWin * 60_000 - C.baselineHours * 3600_000);
    const tokens = await this.tokens
      .find({ createdAt: { $gte: since }, pool: 'pump' }, { projection: { mint: 1, symbol: 1, name: 1, creator: 1, createdAt: 1, words: 1 } })
      .toArray();

    // Un thème vu sur les deux fenêtres garde sa version la plus forte (la fenêtre courte d'abord).
    const merged = new Map();
    for (const win of C.windows) {
      for (const th of themesForWindow(tokens, win, now)) {
        const key = th.words.find((w) => merged.has(w)) ?? th.label;
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, th);
          for (const w of th.words) if (w !== key) merged.set(w, th);
        } else if (!prev.other) {
          prev.other = { window: th.window, n: th.n, creators: th.creators, lift: th.lift };
        }
      }
    }
    const themes = [...new Set(merged.values())].sort((a, b) => b.creators - a.creators).slice(0, C.maxThemes);
    if (!themes.length) return [];

    // L'argent suit-il ? (étude des tokens)
    const allMints = themes.flatMap((t) => t.tokens.map((x) => x.mint));
    const study = new Map((await this.study.find({ _id: { $in: allMints } }, { projection: { maxX: 1, lastX: 1, firstSeenAt: 1, 'snaps.m5.b': 1 } }).toArray()).map((d) => [d._id, d]));
    // Quelle actu en parle ? (titres des sujets des dernières 24 h)
    const stories = await this.stories
      .find({ lastSeenAt: { $gte: new Date(now - 24 * 3600_000) } }, { projection: { title: 1, 'scores.total': 1, sources: 1 } })
      .toArray();

    for (const th of themes) {
      const s = th.tokens.map((t) => study.get(t.mint)).filter(Boolean);
      th.money = {
        studied: s.length,
        traded: s.filter((d) => d.firstSeenAt).length,
        x2: s.filter((d) => d.maxX >= 2).length,
        x5: s.filter((d) => d.maxX >= 5).length,
        buys5m: s.reduce((a, d) => a + (d.snaps?.m5?.b ?? 0), 0),
      };
      th.best = th.tokens
        .map((t) => ({ ...t, maxX: study.get(t.mint)?.maxX ?? null, lastX: study.get(t.mint)?.lastX ?? null }))
        .sort((a, b) => (b.maxX ?? 0) - (a.maxX ?? 0))
        .slice(0, 3);
      // Actus liées : seulement les mots spécifiques (« openai » plutôt que « open », contenu dans « openai »).
      const specific = th.words.filter((w) => w.length >= 4 && !th.words.some((o) => o !== w && o.includes(w)));
      const words = specific.length ? specific : th.words;
      const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
      const linked = stories.filter((st) => re.test(st.title)).sort((a, b) => (b.scores?.total ?? 0) - (a.scores?.total ?? 0));
      th.news = linked.slice(0, 2).map((st) => ({ title: st.title, score: st.scores?.total ?? null }));
      th.newsCount = linked.length;
      delete th.tokens;
    }
    return themes;
  }

  async run(now = Date.now()) {
    const themes = await this.compute(now);
    this.stats.runs++;
    this.last = { at: new Date(now), themes };
    if (!themes.length) return;

    const at = new Date(now);
    const existing = new Map((await this.col.find({ _id: { $in: themes.map((t) => t.label) } }).toArray()).map((d) => [d._id, d]));
    await this.col.bulkWrite(themes.map((t) => ({
      updateOne: {
        filter: { _id: t.label },
        update: {
          $setOnInsert: { firstSeenAt: at },
          $set: { lastSeenAt: at, words: t.words, last: { window: t.window, n: t.n, creators: t.creators, lift: t.lift, money: t.money }, expireAt: new Date(now + C.retentionDays * 86_400_000) },
          $push: { history: { $each: [{ at, window: t.window, n: t.n, creators: t.creators, lift: t.lift, x2: t.money.x2 }], $slice: -100 } },
        },
        upsert: true,
      },
    })), { ordered: false });

    if (!this.telegram || !C.alert.enabled) return;
    const A = C.alert;
    this.alertTimes = this.alertTimes.filter((x) => now - x < 3600_000);
    for (const t of themes) {
      if (this.alertTimes.length >= A.maxPerHour) break;
      if (t.n < A.minTokens || t.creators < A.minCreators || t.lift < A.minLift) continue;
      const prev = existing.get(t.label);
      if (prev?.lastAlertAt && now - prev.lastAlertAt.getTime() < A.cooldownHours * 3600_000) continue;
      try {
        await this.telegram.sendMessage(formatTheme(t, { alert: true }));
        await this.col.updateOne({ _id: t.label }, { $set: { lastAlertAt: at } });
        this.alertTimes.push(now);
        this.stats.alerts++;
        log.notice(`🧭 Narrative : « ${t.label} » (${t.n} tokens, ${t.creators} créateurs, ×${t.lift})`);
      } catch (err) {
        log.warn(`Radar de narratives, alerte « ${t.label} » : ${err.message}`);
      }
    }
  }
}

const fx = (x) => (x == null ? '?' : `×${x.toFixed(2)}`);

export function formatTheme(t, { alert = false } = {}) {
  const lines = [];
  const others = t.words.filter((w) => w !== t.label);
  lines.push(`${alert ? '🧭 <b>Narrative qui monte</b> : ' : '🧭 '}<b>${esc(t.label)}</b>${others.length ? ` (${esc(others.slice(0, 4).join(', '))})` : ''}`);
  lines.push(`${t.n} tokens sur ${t.window} par ${t.creators} créateurs · ×${t.lift} par rapport aux 24 h d'avant (${t.base} tokens)` +
    (t.other ? ` · sur ${t.other.window} : ${t.other.n} tokens` : ''));
  const m = t.money;
  if (m) lines.push(`💰 ${m.traded}/${m.studied} échangés · ${m.x2} ont fait ×2 · ${m.x5} ×5 · ${m.buys5m} achats sur leurs 5 premières min`);
  if (t.news?.length) for (const n of t.news) lines.push(`📰 ${esc(n.title).slice(0, 100)}${n.score != null ? ` (${Math.round(n.score)}/100)` : ''}`);
  else lines.push('📰 aucune actu trouvée dans nos sources : narrative née sur pump.fun ou sur X');
  for (const b of t.best || []) {
    lines.push(`• <b>$${esc(b.symbol)}</b> ${esc(b.name).slice(0, 30)} · max ${fx(b.maxX)} · actuel ${fx(b.lastX)}\n  <code>${esc(b.mint)}</code>`);
  }
  return lines.join('\n');
}

export function formatRadar(themes, at) {
  if (!themes.length) return `🧭 <b>Radar de narratives</b>\nAucun thème en accélération en ce moment${at ? ` (calcul de ${at.toISOString().slice(11, 16)} UTC)` : ''}.`;
  const head = `🧭 <b>Radar de narratives</b> : ${themes.length} thème(s) en accélération${at ? ` (calcul de ${at.toISOString().slice(11, 16)} UTC)` : ''}`;
  return [head, ...themes.map((t) => formatTheme(t))].join('\n\n');
}
