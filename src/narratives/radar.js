// Radar de narratives : repère les thèmes dont la fréquence accélère dans les nouveaux tokens pump.fun.
// Seuls les tokens avec une vraie description comptent (pas les signatures d'outils comme « Deployed using ») :
// les mots viennent de la description, du nom et du ticker, et l'IA valide que les descriptions ont un sujet précis commun.
// Les créateurs de pump.fun réagissent à l'attention en quelques minutes : un mot qui revient soudain dans les
// créations, chez plusieurs créateurs différents, signale une narrative qui se forme (souvent avant la presse).
//   accélération (« lift ») = fréquence du mot sur la fenêtre récente / fréquence sur les 24 h d'avant
//   anti-spam : nombre de créateurs différents (un seul créateur en série ne compte qu'une fois)
//   regroupement : les mots qui désignent les mêmes tokens (open + openai, kimchi + 1kimchi) forment un thème
// Pour chaque thème : l'argent suit-il (étude des tokens : échangés, ×2, meilleur multiple) et quelle actu en parle.
// Âge de la vague (depuis son premier token, sans trou de plus de waveGapMin) et élan (30 dernières min contre les 30 d'avant) :
// sur pump.fun la plupart des tokens font leur sommet en moins de 15 min, donc seules les narratives jeunes et actives sont alertées.
// Résumé IA de la narrative à partir des descriptions (un appel Groq groupé, en cache 2 h par thème) ; les thèmes flous sont écartés.
// Deux niveaux (2026-12-06) : 🌱 « en formation » (détectée, visible dans /narratives, pas d'alerte) et
// 🔥 « confirmée » : l'attention se concentre (beaucoup de créateurs, une vraie part des nouveaux tokens, pas en net déclin)
// ET une actu l'explique (nos sources, sinon recherche web par l'IA). Seules les confirmées sont alertées et suivies.
// Une narrative = un signal : les détections qui partagent beaucoup de tokens ou le même sujet sont fusionnées.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { log } from '../lib/logger.js';

export const radarConfig = JSON.parse(readFileSync(new URL('../../config/narratives.json', import.meta.url), 'utf8'));
const C = radarConfig;
const IGNORE = new Set(C.ignoreWords);
// Mots vides anglais : jamais un thème à eux seuls.
const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being below between both but by can
could did do does doing down during each else even ever every few for from further get got had has have having he her here hers him his how i if in
into is it its itself just let lets like make many may me more most much must my no nor not now of off on once only or other our out over own same
she should so some such than that the their them then there these they this those through to too under until up us very was we were what when where
which while who whom why will with would yet you your yours im dont cant wont isnt thats its ill ive youre theyre were gonna wanna`.split(/\s+/));

// Description sur une ligne, sans liens, domaines ni @pseudos.
function cleanDesc(d) {
  if (!d) return null;
  const s = String(d)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b[\w-]+\.(gg|com|app|io|xyz|fun|net|org|me|so|ai|co|tv|link)(\/\S*)?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length >= 3 ? s : null;
}

// Mots significatifs d'une description (lettres seulement, 3 à 20 caractères).
export function descWords(desc) {
  const out = new Set();
  for (const w of String(desc ?? '').replace(/@\w+/g, ' ').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z]+/)) {
    if (w.length >= 3 && w.length <= 20 && !STOP.has(w) && !IGNORE.has(w)) out.add(w);
  }
  return out;
}

// Une vraie description dit quelque chose : au moins minDescWords mots significatifs
// (« Deployed using », « memes from », « Launched on discord.gg/... » sont rejetés).
export function realDescription(desc) {
  const d = cleanDesc(desc);
  return d && descWords(d).size >= C.minDescWords ? d : null;
}

const EXPLAIN_SYSTEM = `You explain crypto memecoin narratives forming on pump.fun.
For each theme you get a recurring word, the descriptions written by the creators of recent tokens (with their names/tickers), and possibly related news headlines.
The narrative must be defined from the DESCRIPTIONS: what subject do they share (person, event, product, meme, idea, catchphrase) and why launch tokens about it now?
narrative: in French, 1 or 2 short sentences (max 35 words). Rely only on the descriptions, names and headlines, plus well-known facts. Do not invent events.
kind: classify what the descriptions share.
- "topic": they talk about the same identifiable subject: a person, event, product, company, meme, fear or idea. Examples: "Quantum computers just woke up and Bitcoin's encryption is cracking" (topic: quantum threat to Bitcoin), "support Samsung" (topic: Samsung), "Nicolas Cage" jokes.
- "hype": only generic promises with no subject ("hold it, to the moon, 100x, let's cook, big profits").
- "tool": text written by a launch platform or bot (issuer, workbench, deployed with, trading plan, slippage).
- "mixed": descriptions unrelated to each other.
Each description line shows the share of the theme's tokens that use it. Judge by the descriptions covering most of the tokens and ignore small outliers: one big topic plus a few unrelated tokens is still "topic".
A description copied on many tokens by different creators is normal: it means the topic is spreading.
But if the descriptions are the SAME hype template where only the name changes (e.g. "Let's hold it, 1 hr 1 mil MC, this coin is stable, support Samsung" / "... support Google" / "... GTA 7"), the shared part is hype: kind "hype" (or "mixed"), not a topic named after a template word like "stable". It is a topic only if the changing names are themselves the same subject.
subject: the shared subject in a few English words ("" if kind is not "topic").
on_subject: the line numbers [n] (not the token counts) of the descriptions that are about that subject.
confidence: "high" if the descriptions state the subject explicitly, "medium" if it is a reasonable reading of them, "low" if guessing.
related_news: indexes of the listed headlines that are really about this theme (not just sharing a common word, e.g. "open" in "open world"). Empty if none.`;

const EXPLAIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['themes'],
  properties: {
    themes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'subject', 'on_subject', 'narrative', 'confidence', 'related_news'],
        properties: {
          id: { type: 'integer' },
          kind: { type: 'string', enum: ['topic', 'hype', 'tool', 'mixed'] },
          subject: { type: 'string' },
          on_subject: { type: 'array', items: { type: 'integer' } },
          narrative: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          related_news: { type: 'array', items: { type: 'integer' } },
        },
      },
    },
  },
};
const EXPLAIN_TTL = 2 * 3600_000;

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
      // Mot rattaché = simple alias : le thème ne compte et n'affiche que les tokens de son mot principal
      // (sinon des mots génériques de descriptions collent ensemble des tokens sans rapport).
      th.words.push(c.word);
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
  constructor(db, { telegram = null, groq = null } = {}) {
    this.db = db;
    this.tokens = db.collection('tokens');
    this.study = db.collection('token_study');
    this.stories = db.collection('stories');
    this.col = db.collection('narratives');
    this.signals = db.collection('narrative_signals');
    this.checks = db.collection('narrative_checks'); // vérifications d'actu (cache, et budget de recherches web)
    this.telegram = telegram;
    this.live = null; // NarrativeLive : suivi en temps réel démarré à chaque alerte
    this.groqs = [groq].flat().filter(Boolean); // modèle principal puis secours
    this.explained = new Map(); // label -> { narrative, confidence, at }
    this.timer = null;
    this.last = { at: null, themes: [] };
    this.alertTimes = [];
    this.stats = { runs: 0, alerts: 0, errors: 0, aiRequests: 0 };
  }

  static async ensureIndexes(db) {
    await db.collection('narratives').createIndexes([
      { key: { lastSeenAt: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
    await db.collection('narrative_signals').createIndexes([
      { key: { at: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
    await db.collection('narrative_checks').createIndexes([
      { key: { at: -1 } },
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
    ]);
  }

  start() {
    this.timer = setInterval(() => this.run().catch((e) => { this.stats.errors++; log.warn(`Radar de narratives : ${e.message}`); }), C.intervalMin * 60_000);
    setTimeout(() => this.run().catch((e) => { this.stats.errors++; log.warn(`Radar de narratives : ${e.message}`); }), 30_000);
  }

  stop() { clearInterval(this.timer); }

  // Calcule les thèmes actuels, enrichis (argent, actus). Ne modifie rien.
  // ai: false -> sans appel IA (ni résumé, ni vérification d'actu) : sert à recalculer le passé pour calibrer les seuils.
  async compute(now = Date.now(), { ai = true } = {}) {
    const maxWin = Math.max(...C.windows.map((w) => w.minutes));
    const since = new Date(now - maxWin * 60_000 - C.baselineHours * 3600_000);
    const K = C.confirm;
    const H = K.windowMin * 60_000;
    // Tous les nouveaux tokens pump.fun de la fenêtre de concentration (avec ou sans description) : le dénominateur de la part.
    const totalRecent = await this.tokens.countDocuments({ createdAt: { $gt: new Date(now - H), $lte: new Date(now) }, pool: 'pump' });
    const tokenWords = new Map(); // mots du nom et du ticker
    const tokens = await this.tokens
      .find({ createdAt: { $gte: since, $lte: new Date(now) }, pool: 'pump', 'metadata.description': { $nin: [null, ''] } },
        { projection: { mint: 1, symbol: 1, name: 1, creator: 1, createdAt: 1, words: 1, 'metadata.description': 1 } })
      .toArray()
      .then((docs) => { for (const d of docs) tokenWords.set(d.mint, d.words || []); return docs; })
      .then((docs) => {
        // Seuls les tokens avec une vraie description comptent ; mots = description + nom + ticker.
        const kept = docs.flatMap((t) => {
          const desc = realDescription(t.metadata.description);
          return desc ? [{ mint: t.mint, symbol: t.symbol, name: t.name, creator: t.creator, createdAt: t.createdAt, desc }] : [];
        });
        // Signature d'outil de lancement : le même texte sur des tokens aux noms tous différents
        // (une narrative recopie le texte ET le nom, ex. 49 « Quantum Panic » ; un outil met son texte sous n'importe quel nom).
        const names = new Map();
        for (const t of kept) {
          const k = t.desc.toLowerCase();
          if (!names.has(k)) names.set(k, { count: 0, names: new Set() });
          const e = names.get(k);
          e.count++;
          e.names.add(String(t.name).toLowerCase().replace(/[^a-z0-9]/g, ''));
        }
        const boiler = (k) => { const e = names.get(k); return e.names.size >= C.boilerplateMinNames && e.names.size / e.count >= C.boilerplateNameRatio; };
        return kept.filter((t) => !boiler(t.desc.toLowerCase())).map((t) => ({ ...t, words: [...new Set([...descWords(t.desc), ...(tokenWords.get(t.mint) || [])])] }));
      });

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
    let themes = [...new Set(merged.values())].sort((a, b) => b.creators - a.creators).slice(0, C.maxCandidates);
    if (!themes.length) return [];

    // L'argent suit-il ? (étude des tokens)
    const allMints = themes.flatMap((t) => t.tokens.map((x) => x.mint));
    const study = new Map((await this.study.find({ _id: { $in: allMints } }, { projection: { maxX: 1, lastX: 1, maxAtMin: 1, firstSeenAt: 1, 'snaps.m5.b': 1 } }).toArray()).map((d) => [d._id, d]));
    // Quelle actu en parle ? (titres de nos sujets des dernières newsCheck.storiesHours)
    const stories = await this.stories
      .find({ lastSeenAt: { $gte: new Date(now - C.newsCheck.storiesHours * 3600_000) } }, { projection: { title: 1, 'scores.total': 1, sources: 1 } })
      .toArray();

    for (const th of themes) {
      // Âge de la vague : on remonte depuis le token le plus récent tant que l'écart entre deux tokens reste sous waveGapMin.
      // Un token fait partie de la narrative s'il contient au moins 2 mots du thème (le seul mot s'il n'y en a qu'un) :
      // un mot courant seul (« woke » dans « woke up on the seabed ») ne relance pas la vague.
      const need = Math.min(2, th.words.length);
      const inTheme = (t) => th.words.filter((w) => t.words.includes(w)).length >= need;
      const times = tokens.filter(inTheme).map((t) => new Date(t.createdAt).getTime()).sort((a, b) => a - b);
      let start = times[times.length - 1];
      for (let i = times.length - 1; i > 0 && times[i] - times[i - 1] <= C.waveGapMin * 60_000; i--) start = times[i - 1];
      th.startedAt = new Date(start);
      th.ageMin = Math.round((now - start) / 60_000);
      th.ageCapped = start === times[0] && start - since.getTime() < C.waveGapMin * 60_000; // la vague a peut-être commencé avant nos données
      const M = C.momentumMin * 60_000;
      th.lastN = times.filter((x) => x > now - M).length;
      th.prevN = times.filter((x) => x > now - 2 * M && x <= now - M).length;
      th.accelerating = th.lastN >= C.minRecentTokens && th.lastN >= th.prevN;
      // Toujours active : pas en net déclin (au moins la moitié des tokens de la demi-heure d'avant).
      th.alive = th.lastN >= C.minRecentTokens && th.lastN * 2 >= th.prevN;
      // Concentration de l'attention sur la dernière heure : part de TOUS les nouveaux tokens, créateurs différents.
      const inWin = tokens.filter((t) => { const x = new Date(t.createdAt).getTime(); return x > now - H && inTheme(t); });
      th.recentCount = inWin.length;
      th.recentCreators = new Set(inWin.map((t) => t.creator ?? t.mint)).size;
      th.totalRecent = totalRecent;
      th.share = totalRecent ? th.recentCount / totalRecent : 0;
      th.texts = inWin.map((t) => `${t.name ?? ''} ${t.symbol ?? ''} ${t.desc ?? ''}`.toLowerCase()); // pour vérifier le lien avec l'actu
      th.mints = tokens.filter(inTheme).map((t) => t.mint).slice(-300); // pour reconnaître la même narrative d'un calcul à l'autre

      const s = th.tokens.map((t) => study.get(t.mint)).filter(Boolean);
      th.money = {
        studied: s.length,
        traded: s.filter((d) => d.firstSeenAt).length,
        x2: s.filter((d) => d.maxX >= 2).length,
        x5: s.filter((d) => d.maxX >= 5).length,
        buys5m: s.reduce((a, d) => a + (d.snaps?.m5?.b ?? 0), 0),
      };
      // Tokens les plus récents (ce qu'il est encore temps de regarder), plus le meilleur jusqu'ici pour le contexte.
      const view = (t) => ({ mint: t.mint, symbol: t.symbol, name: t.name, desc: t.desc, createdAt: t.createdAt, maxX: study.get(t.mint)?.maxX ?? null, lastX: study.get(t.mint)?.lastX ?? null });
      const core = th.tokens.filter(inTheme).length ? th.tokens.filter(inTheme) : th.tokens;
      th.recent = [...core].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 3).map(view);
      const top = core.map(view).sort((a, b) => (b.maxX ?? 0) - (a.maxX ?? 0))[0];
      th.top = top?.maxX >= 2 && !th.recent.some((r) => r.mint === top.mint) ? top : null;
      // Leader : le token du thème au meilleur multiple jusqu'ici (instantané gardé avec chaque signal).
      th.leader = top?.maxX != null ? { ...top, maxAtMin: study.get(top.mint)?.maxAtMin ?? null } : null;
      // Actus liées : seulement les mots spécifiques (« openai » plutôt que « open », contenu dans « openai »).
      const specific = th.words.filter((w) => w.length >= 4 && !th.words.some((o) => o !== w && o.includes(w)));
      const words = specific.length ? specific : th.words;
      const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
      const linked = stories.filter((st) => re.test(st.title)).sort((a, b) => (b.scores?.total ?? 0) - (a.scores?.total ?? 0));
      th.news = linked.slice(0, 4).map((st) => ({ title: st.title, score: st.scores?.total ?? null }));
      th.newsCount = linked.length;
      // Échantillon pour l'IA : descriptions distinctes (le nombre de répétitions est indiqué).
      const byDesc = new Map();
      for (const t of th.tokens) {
        const k = t.desc.toLowerCase();
        const e = byDesc.get(k);
        if (e) e.count++;
        else byDesc.set(k, { symbol: t.symbol, name: t.name, desc: t.desc, count: 1 });
      }
      th.distinctDescs = byDesc.size;
      th.sample = [...byDesc.values()].sort((a, b) => b.count - a.count).slice(0, 8);
      delete th.tokens;
    }
    for (const t of themes) {
      // L'attention se concentre-t-elle ? (seuils dans confirm)
      t.concentrated = t.recentCreators >= K.minCreators && t.share >= K.minShare && t.alive && t.ageMin <= K.maxAgeMin && !t.ageCapped;
    }
    if (ai) {
      await this.explain(themes, now);
      // On ne garde que les narratives que l'IA a pu définir à partir des descriptions.
      this.rejected = themes.filter((t) => !t.explain?.clear).map((t) => ({ label: t.label, why: t.explain ? `[${t.explain.kind}, sujet « ${t.explain.subject || 'aucun'} », ${t.explain.share} % des tokens, confiance ${t.explain.confidence}] ${t.explain.narrative}` : 'pas de résumé IA' }));
      themes = themes.filter((t) => t.explain?.clear);
    }
    // Une narrative = un thème : deux thèmes qui partagent beaucoup de tokens ou le même sujet sont fusionnés (le plus concentré reste).
    themes.sort((a, b) => b.share - a.share);
    const kept = [];
    for (const t of themes) if (!kept.some((k) => sameNarrative(k, t))) kept.push(t);
    themes = kept;
    // Vérification d'actu, seulement pour les narratives où l'attention se concentre.
    if (ai) await this.validate(themes.filter((t) => t.concentrated), now);
    for (const t of themes) t.confirmed = Boolean(t.concentrated && t.validation?.ok);
    themes = themes
      .sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || Number(b.concentrated) - Number(a.concentrated) || b.share - a.share)
      .slice(0, C.maxThemes);
    for (const th of themes) { delete th.sample; delete th.texts; }
    return themes;
  }

  // Une actu explique-t-elle la narrative ? 1) nos sources (titres jugés liés par l'IA dans explain) ;
  // 2) sinon recherche web par l'IA. Résultat en cache (collection narrative_checks) et recherches limitées par jour.
  async validate(themes, now = Date.now()) {
    const N = C.newsCheck;
    for (const t of themes) {
      if (t.news?.length) {
        t.validation = { ok: true, via: 'sources', event: t.news[0].title };
        continue;
      }
      const key = `web:${(t.explain?.subject || t.label).toLowerCase()}`;
      const cached = await this.checks.findOne({ _id: key, at: { $gte: new Date(now - N.cacheHours * 3600_000) } });
      if (cached) {
        t.validation = cached.result;
        continue;
      }
      if (!N.webSearch || !this.groqs.length) {
        t.validation = { ok: false, via: 'none', event: null };
        continue;
      }
      const day = new Date(now).toISOString().slice(0, 10);
      const used = await this.checks.countDocuments({ kind: 'web', day });
      if (used >= N.maxSearchesPerDay) {
        t.validation = { ok: false, via: 'budget', event: null };
        continue;
      }
      t.validation = await this.#webSearch(t, now);
      if (t.validation.via === 'web') {
        await this.checks.updateOne({ _id: key }, {
          $set: { kind: 'web', day, at: new Date(now), subject: t.explain?.subject ?? t.label, result: t.validation, expireAt: new Date(now + 30 * 86_400_000) },
        }, { upsert: true });
      }
    }
  }

  async #webSearch(t, now) {
    const prompt = [
      `Pump.fun memecoins are being launched right now by ${t.recentCreators} different creators about: "${t.explain?.subject || t.label}".`,
      t.explain?.narrative ? `Summary: ${t.explain.narrative}` : '',
      'Sample token descriptions:',
      ...(t.sample || []).slice(0, 4).map((x) => `- ${x.desc.slice(0, 200)}`),
      `Today is ${new Date(now).toISOString().slice(0, 10)}. Search the web: is there a real recent news story or event (within the last ${C.newsCheck.maxEventAgeDays} days) that this narrative refers to, or that explains why people talk about it now?`,
      'The event must be about the SAME specific thing (same person, project, product, object or phrase), not merely the same broad field. General crypto, Solana or pump.fun platform news (fees, updates, market moves) does NOT count unless the tokens are explicitly about it.',
      'found=false if nothing recent explains it: an internet meme with no event behind it, generic hype, an old story, a loosely related topic, or you are not sure.',
      'Answer only JSON: {"found": true|false, "link": "<the specific word or name shared by the tokens and the event, empty if none>", "event": "<1 sentence in French>", "date": "YYYY-MM-DD or empty", "source": "<URL or outlet>"}',
    ].filter(Boolean).join('\n');
    const errors = [];
    for (const groq of this.groqs) {
      if (groq.pausedUntil > now) continue;
      try {
        this.stats.webSearches = (this.stats.webSearches ?? 0) + 1;
        const { data } = await groq.searchJson({ prompt });
        const link = String(data.link ?? '').trim();
        // Contrôle sans IA : le lien doit apparaître dans une vraie part des tokens de la narrative (nom, ticker ou description).
        const linkShare = linkCoverage(link, t.texts);
        const ok = data.found === true && linkShare >= C.newsCheck.minLinkShare;
        return { ok, via: 'web', link: link.slice(0, 80) || null, linkShare: Math.round(linkShare * 100), rejectedLink: data.found === true && !ok, event: cleanCite(data.event).slice(0, 300) || null, date: data.date || null, source: cleanCite(data.source).slice(0, 200) || null, model: groq.model };
      } catch (err) {
        errors.push(`${groq.model} : ${String(err.message).slice(0, 120)}`);
        if (err.status === 429 || /\b429\b/.test(err.message)) groq.pausedUntil = now + 15 * 60_000;
      }
    }
    log.warn(`Radar de narratives : recherche d'actu en échec (${errors.join(' | ')})`);
    return { ok: false, via: 'error', event: null };
  }

  // Résumé IA de chaque thème (« de quoi parle cette narrative ? »). Un seul appel pour les thèmes pas encore expliqués.
  async explain(themes, now = Date.now()) {
    for (const [k, v] of this.explained) if (now - v.at > EXPLAIN_TTL) this.explained.delete(k);
    const todo = themes.filter((t) => !this.explained.has(t.label));
    if (this.groqs.length && todo.length) {
      const user = todo.map((t, i) => [
        `Theme ${i}: "${t.label}"${t.words.length > 1 ? ` (also: ${t.words.filter((w) => w !== t.label).join(', ')})` : ''}, ${t.n} tokens in ${t.window} by ${t.creators} creators, ${t.distinctDescs} distinct descriptions`,
        ...t.sample.map((x, j) => `- [${j}] ${Math.round((x.count / t.n) * 100)}% of the tokens (${x.count}), e.g. $${x.symbol} "${x.name}" : ${x.desc.slice(0, 250)}`),
        ...(t.news?.length ? t.news.map((n, j) => `- headline ${j}: ${n.title}`) : ['- no headline found']),
      ].join('\n')).join('\n\n');
      const errors = [];
      for (const groq of this.groqs) {
      if (groq.pausedUntil > now) continue; // quota épuisé récemment : on passe au modèle suivant
      try {
        this.stats.aiRequests++;
        const { data } = await groq.jsonCompletion({ system: EXPLAIN_SYSTEM, user, schema: EXPLAIN_SCHEMA, schemaName: 'narratives', estimatedTokens: 4000, reasoningEffort: 'medium', maxTokens: 6000 });
        for (const r of data.themes) {
          const t = todo[r.id];
          if (t && r.narrative) {
            const related = (t.news ?? []).filter((_, j) => r.related_news.includes(j)).map((n) => n.title);
            // Part des tokens du thème couverts par les descriptions « sur le sujet » (une description recopiée compte autant de fois).
            const covered = t.sample.filter((_, j) => r.on_subject.includes(j)).reduce((a, x) => a + x.count, 0);
            const clear = r.kind === 'topic' && covered / t.n >= C.minSubjectShare;
            this.explained.set(t.label, { clear, kind: r.kind, subject: r.subject.trim(), share: Math.round((covered / t.n) * 100), narrative: r.narrative.trim().slice(0, 300), confidence: r.confidence, related, at: now });
          }
        }
        errors.length = 0;
        break;
      } catch (err) {
        errors.push(`${groq.model} : ${String(err.message).slice(0, 120)}`);
        if (err.status === 429 || /\b429\b/.test(err.message)) groq.pausedUntil = now + 15 * 60_000;
      }
      }
      if (errors.length) log.warn(`Radar de narratives : résumé IA en échec (${errors.join(' | ')})`);
    }
    for (const t of themes) {
      const e = this.explained.get(t.label);
      if (e) t.explain = { clear: e.clear, kind: e.kind, subject: e.subject, share: e.share, narrative: e.narrative, confidence: e.confidence };
      // Actus : celles que l'IA juge liées ; sans IA, les 2 premières trouvées par mot-clé.
      if (t.news) t.news = (e ? t.news.filter((n) => e.related.includes(n.title)) : t.news).slice(0, 2);
    }
  }

  async run(now = Date.now()) {
    const themes = await this.compute(now);
    this.stats.runs++;
    this.last = { at: new Date(now), themes };
    if (!themes.length) return this.#updateFond(themes, now);

    const at = new Date(now);
    const existing = new Map((await this.col.find({ _id: { $in: themes.map((t) => t.label) } }).toArray()).map((d) => [d._id, d]));
    await this.col.bulkWrite(themes.map((t) => ({
      updateOne: {
        filter: { _id: t.label },
        update: {
          $setOnInsert: { firstSeenAt: at },
          $set: { lastSeenAt: at, words: t.words, explain: t.explain ?? null, last: { window: t.window, n: t.n, creators: t.creators, lift: t.lift, money: t.money }, expireAt: new Date(now + C.retentionDays * 86_400_000) },
          $push: { history: { $each: [{ at, window: t.window, n: t.n, creators: t.creators, lift: t.lift, x2: t.money.x2, ageMin: t.ageMin, lastN: t.lastN, prevN: t.prevN }], $slice: -100 } },
        },
        upsert: true,
      },
    })), { ordered: false });

    // Signaux : chaque narrative où l'attention se concentre est enregistrée (validée par une actu ou non), avec un instantané
    // de son leader ; npm run narratives:results mesure ensuite ce qui s'est passé. Une narrative = un signal (nid) :
    // une détection qui partage beaucoup de tokens ou le même sujet qu'un signal des dernières 24 h reprend son nid.
    // Seules les narratives confirmées (concentration + actu) sont alertées, et démarrent un suivi en temps réel.
    const A = C.alert;
    const day = new Date(now).toISOString().slice(0, 10);
    const recent = await this.signals.find({ at: { $gte: new Date(now - 24 * 3600_000) } }, { projection: { nid: 1, mints: 1, subject: 1, alerted: 1, at: 1 } }).sort({ at: -1 }).toArray();
    const alertsToday = await this.signals.countDocuments({ alerted: true, day });
    let sentNow = 0;
    for (const t of themes.filter((x) => x.concentrated)) {
      const same = recent.filter((s) => sameNarrative(s, t));
      const nid = same[0]?.nid ?? randomUUID().slice(0, 8);
      t.nid = nid;
      const alreadyAlerted = same.some((s) => s.alerted);
      const lastSignal = same[0]?.at?.getTime() ?? 0;
      // Déjà alertée : rien de plus. Déjà enregistrée sans alerte : on n'enregistre à nouveau que si elle vient d'être confirmée.
      if (alreadyAlerted) continue;
      if (same.length && !t.confirmed && now - lastSignal < A.cooldownHours * 3600_000) continue;
      const activeWatches = this.live ? this.live.active().length : 0;
      let alerted = false;
      if (t.confirmed && A.enabled && this.telegram && alertsToday + sentNow < A.maxPerDay && activeWatches < C.confirm.maxActive) {
        try {
          const watchId = this.live ? await this.live.watch(t, now) : null;
          await this.telegram.sendMessage(formatTheme(t, { alert: true, watchId }));
          alerted = true;
          sentNow++;
          this.stats.alerts++;
          log.notice(`🔥 Narrative confirmée : « ${t.explain?.subject || t.label} » (${Math.round(t.share * 100)} % des nouveaux tokens, ${t.recentCreators} créateurs, actu : ${t.validation?.via})`);
        } catch (err) {
          log.warn(`Radar de narratives, alerte « ${t.label} » : ${err.message}`);
        }
      }
      const doc = {
        nid, label: t.label, subject: t.explain?.subject ?? null, words: t.words, mints: t.mints, at, day,
        young: true, confirmed: t.confirmed, alerted, validation: t.validation ?? null,
        share: t.share, recentCount: t.recentCount, recentCreators: t.recentCreators, totalRecent: t.totalRecent,
        window: t.window, n: t.n, creators: t.creators, lift: t.lift, ageMin: t.ageMin, ageCapped: t.ageCapped, lastN: t.lastN, prevN: t.prevN,
        leader: t.leader ? { mint: t.leader.mint, symbol: t.leader.symbol, name: t.leader.name, createdAt: t.leader.createdAt, maxX: t.leader.maxX, lastX: t.leader.lastX, maxAtMin: t.leader.maxAtMin } : null,
        expireAt: new Date(now + C.signalRetentionDays * 86_400_000),
      };
      await this.signals.insertOne(doc);
      recent.unshift(doc);
      await this.col.updateOne({ _id: t.label }, { $set: { lastSignalAt: at, ...(alerted ? { lastAlertAt: at } : {}) } });
    }
    await this.#updateFond(themes, now);
  }

  // Narratives de fond (src/narratives/fond.js) : registre, mesure, vagues, alertes.
  async #updateFond(themes, now) {
    if (!this.fond) return;
    try {
      await this.fond.update(themes, now);
    } catch (err) {
      this.fond.stats.errors++;
      log.warn(`Narratives de fond : ${err.message}`);
    }
  }
}

// Part des tokens dont le texte contient le lien donné par l'IA (tous ses mots d'au moins 3 caractères, sinon le lien entier).
function linkCoverage(link, texts = []) {
  const l = String(link ?? '').toLowerCase().trim();
  if (!l || !texts.length) return 0;
  const ws = l.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  const hit = (x) => (ws.length ? ws.every((w) => x.includes(w)) : x.includes(l));
  return texts.filter(hit).length / texts.length;
}

// Retire les références de citation de l'outil de recherche (« 【11†L5-L9】 »).
const cleanCite = (s) => String(s ?? '').replace(/【[^】]*】/g, '').trim();

// Même narrative ? Même sujet (IA), ou une grande part de tokens en commun (thème calculé ou signal enregistré).
function sameNarrative(a, b) {
  const sa = String(a.explain?.subject ?? a.subject ?? '').toLowerCase().trim();
  const sb = String(b.explain?.subject ?? b.subject ?? '').toLowerCase().trim();
  if (sa && sa === sb) return true;
  const A = new Set(a.mints || []);
  const B = b.mints || [];
  if (!A.size || !B.length) return false;
  const inter = B.filter((m) => A.has(m)).length;
  return inter / Math.min(A.size, B.length) >= C.mergeMintOverlap;
}

const fx = (x) => (x == null ? '?' : `×${x.toFixed(2)}`);
const age = (min) => (min < 60 ? `${min} min` : min < 1440 ? `${(min / 60).toFixed(1).replace('.0', '')} h` : `${(min / 1440).toFixed(1).replace('.0', '')} j`);
const minutesAgo = (d) => Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60_000));
const CONF = { high: '', medium: ' (lecture probable)', low: ' (hypothèse)' };

export function formatTheme(t, { alert = false, watchId = null } = {}) {
  const lines = [];
  // Titre : le sujet trouvé par l'IA dans les descriptions ; les mots repérés par le comptage entre parenthèses.
  const title = t.explain?.subject || t.label;
  const level = t.confirmed ? '🔥' : t.concentrated ? '⏳' : '🌱';
  lines.push(`${alert ? '🔥 <b>Narrative confirmée</b> : ' : `${level} `}<b>${esc(title)}</b> (mots : ${esc(t.words.slice(0, 5).join(', '))})`);
  if (!alert) {
    lines.push(t.confirmed ? '🔥 Confirmée : l\'attention se concentre et une actu l\'explique'
      : t.concentrated ? '⏳ L\'attention se concentre, mais aucune actu ne la confirme : pas d\'alerte'
        : '🌱 En formation : pas encore assez concentrée pour une alerte');
  }
  if (t.share != null) lines.push(`📊 ${(t.share * 100).toFixed(1)} % des nouveaux tokens sur ${C.confirm.windowMin} min (${t.recentCount}/${t.totalRecent}) · ${t.recentCreators} créateurs différents`);
  lines.push(`${t.n} tokens sur ${t.window} par ${t.creators} créateurs · ×${t.lift} par rapport aux 24 h d'avant (${t.base} tokens)` +
    (t.other ? ` · sur ${t.other.window} : ${t.other.n} tokens` : ''));
  if (t.ageMin != null) {
    const young = t.ageMin <= C.confirm.maxAgeMin && !t.ageCapped;
    lines.push(`${young ? '🌱' : '🍂'} née il y a ${t.ageCapped ? 'plus de ' : ''}${age(t.ageMin)}${young ? '' : ' (tardive : les premiers tokens ont sans doute fait leur sommet)'}` +
      ` · ${C.momentumMin} dernières min : ${t.lastN} token(s), avant : ${t.prevN} ${t.accelerating ? '🔼' : t.alive ? '➡️' : '🔽'}`);
  }
  if (t.explain) lines.push(`🧠 <i>${esc(t.explain.narrative)}</i>${CONF[t.explain.confidence] ?? ''}`);
  const m = t.money;
  if (m) lines.push(`💰 ${m.traded}/${m.studied} échangés · ${m.x2} ont fait ×2 · ${m.x5} ×5 · ${m.buys5m} achats sur leurs 5 premières min`);
  const v = t.validation;
  if (t.news?.length) for (const n of t.news) lines.push(`${v?.via === 'sources' ? '✅' : '📰'} Actu (nos sources) : ${esc(n.title).slice(0, 100)}${n.score != null ? ` (${Math.round(n.score)}/100)` : ''}`);
  else if (v?.via === 'web' && v.ok) lines.push(`✅ Actu trouvée par recherche web${v.link ? ` (lien : ${esc(v.link)}, dans ${v.linkShare ?? '?'} % des tokens)` : ''} : ${esc(v.event)}${v.date ? ` (${esc(v.date)})` : ''}${v.source ? ` · ${esc(v.source)}` : ''}`);
  else if (v?.via === 'web' && v.rejectedLink) lines.push(`❌ Actu écartée : « ${esc(v.link)} » n'apparaît que dans ${v.linkShare} % des tokens (${esc(v.event)})`);
  else if (v?.via === 'web') lines.push(`❌ Aucune actu récente ne l'explique (recherche web)${v.event ? ` : ${esc(v.event)}` : ''}`);
  else if (v?.via === 'budget') lines.push('⏳ Actu non vérifiée : limite de recherches web du jour atteinte');
  else if (v?.via === 'error') lines.push('⏳ Actu non vérifiée : recherche web en échec, nouvel essai au prochain calcul');
  else lines.push('📰 aucune actu trouvée dans nos sources');
  if (t.recent?.length) lines.push('🆕 Derniers tokens :');
  for (const b of t.recent || []) {
    lines.push(`• <b>$${esc(b.symbol)}</b> ${esc(b.name).slice(0, 30)} · créé il y a ${age(minutesAgo(b.createdAt))} · max ${fx(b.maxX)} · actuel ${fx(b.lastX)}` +
      `\n  📝 ${esc(b.desc.length > 140 ? `${b.desc.slice(0, 140)}…` : b.desc)}` +
      `\n  <code>${esc(b.mint)}</code>`);
  }
  if (t.top) lines.push(`🏆 Meilleur jusqu'ici : <b>$${esc(t.top.symbol)}</b> ${esc(t.top.name).slice(0, 30)} · max ${fx(t.top.maxX)} · actuel ${fx(t.top.lastX)} · créé il y a ${age(minutesAgo(t.top.createdAt))}`);
  if (watchId) lines.push(`📡 Suivi en temps réel <b>${watchId}</b> : chaque nouveau token de cette narrative arrive ici pendant ${C.live.maxHours} h · arrêter : /stop_${watchId}`);
  return lines.join('\n');
}

export function formatRadar(themes, at) {
  if (!themes.length) return `🧭 <b>Radar de narratives</b>\nAucune narrative en ce moment${at ? ` (calcul de ${at.toISOString().slice(11, 16)} UTC)` : ''}.`;
  const head = `🧭 <b>Radar de narratives</b> : ${themes.filter((t) => t.confirmed).length} confirmée(s), ${themes.filter((t) => t.concentrated && !t.confirmed).length} concentrée(s), ${themes.filter((t) => !t.concentrated).length} en formation${at ? ` (calcul de ${at.toISOString().slice(11, 16)} UTC)` : ''}`;
  return [head, ...themes.map((t) => formatTheme(t))].join('\n\n');
}
