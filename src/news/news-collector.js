// Orchestration de l'étape 2 : interroge les sources, enregistre les articles, les regroupe en sujets,
// mesure la viralité (dont le buzz Bluesky) et recalcule les scores chaque minute.
// Les écritures sont groupées par interrogation de source (≈ 3 requêtes MongoDB au lieu d'une par article).
import { readFileSync } from 'node:fs';
import { ObjectId } from 'mongodb';
import { FETCHERS } from './fetchers.js';
import { articleTerms, DocFreq } from './text.js';
import { Clusterer } from './clusterer.js';
import { computeScores, scoringConfig } from './scoring.js';
import { BlueskyBuzz } from './bluesky-buzz.js';
import { articleId, termsToArray } from '../db/news-store.js';
import { log } from '../lib/logger.js';
import { normalizeText } from '../lib/normalize.js';

const sourcesConfig = JSON.parse(readFileSync(new URL('../../config/sources.json', import.meta.url), 'utf8'));
// Ces sources décrivent ce qui est tendance *maintenant* : pas de filtre d'âge.
const LIVE_TYPES = new Set(['google_trends', 'bluesky_trends']);
const NUMERIC_SIGNALS = ['googleTrendsTraffic', 'googleNewsRelated', 'bskyTrendPosts', 'hnScore', 'hnComments'];
const STORY_TTL_MS = 7 * 86400_000;

export class NewsCollector {
  constructor(store, { buzz = true } = {}) {
    this.store = store;
    this.df = new DocFreq(48);
    this.clusterer = new Clusterer(this.df);
    this.buzz = buzz ? new BlueskyBuzz(this.clusterer) : null;
    this.sources = sourcesConfig.sources.filter((s) => s.enabled !== false);
    this.maxAgeMs = sourcesConfig.maxArticleAgeHours * 3600_000;
    this.queue = Promise.resolve(); // traitement séquentiel : évite deux sujets en double
    this.timers = [];
    this.stats = { fetched: 0, newArticles: 0, tooOld: 0, newStories: 0, attached: 0, republished: 0, errors: 0 };
    this.sourceStats = new Map(this.sources.map((s) => [s.name, { ok: 0, fail: 0, lastError: null, newArticles: 0 }]));
  }

  async start() {
    await this.#warmUp();
    // Premier passage : on récupère tout, on alimente les fréquences de termes, puis on regroupe.
    const firstRound = await Promise.all(this.sources.map(async (s) => [s, await this.#fetch(s)]));
    for (const [, raws] of firstRound) for (const r of raws) this.df.add(articleTerms(r));
    for (const [s, raws] of firstRound) await this.#handleBatch(s, raws, { countDf: false });
    log.info(`Actus : premier passage terminé, ${this.clusterer.stories.size} sujets actifs`);
    await this.#rescore();

    for (const s of this.sources) this.timers.push(setInterval(() => this.#poll(s), s.intervalSec * 1000));
    this.timers.push(setInterval(() => this.#rescore().catch((e) => log.error('rescore', e.message)), 60_000));
    this.buzz?.start();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.buzz?.stop();
  }

  // Au redémarrage : recharge les sujets actifs et les fréquences de termes depuis la base.
  async #warmUp() {
    const since = new Date(Date.now() - scoringConfig.clustering.activeHours * 3600_000);
    for (const a of await this.store.loadRecentArticleTerms(new Date(Date.now() - 48 * 3600_000))) {
      this.df.add(a.terms || [], a.fetchedAt);
    }
    for (const s of await this.store.loadActiveStories(since)) {
      if (s.aiStatus === 'duplicate') continue; // fusionné dans un autre sujet
      this.clusterer.addStory({
        id: s._id,
        title: s.title,
        titleSourceType: s.titleSourceType,
        titleTerms: new Set(s.titleTerms || []),
        titleKeys: new Set(s.titleKeys || []),
        terms: new Map((s.terms || []).map(({ t, n }) => [t, n])),
        articleCount: s.articleCount,
        firstSeenAt: s.firstSeenAt,
        lastSeenAt: s.lastSeenAt,
        sources: new Set(s.sources || []),
        articleTimes: (s.articleTimes || []).map((d) => new Date(d)),
        signals: s.signals || {},
        scores: s.scores,
        ai: s.ai,
        aiStatus: s.aiStatus ?? 'pending',
        aiCount: s.aiCount ?? 0,
      });
    }
    if (this.clusterer.stories.size) log.info(`Actus : ${this.clusterer.stories.size} sujets actifs rechargés`);
  }

  async #fetch(src) {
    const st = this.sourceStats.get(src.name);
    try {
      const raws = await FETCHERS[src.type](src);
      st.ok++;
      if (st.lastError) log.notice(`Source « ${src.name} » de nouveau OK`);
      st.lastError = null;
      st.failingSince = null;
      this.stats.fetched += raws.length;
      return raws.filter((r) => r.title);
    } catch (err) {
      st.fail++;
      st.lastError = err.message;
      this.stats.errors++;
      // Un seul avertissement au début de la panne, puis un rappel toutes les 30 min (sinon la console sature).
      const now = Date.now();
      if (!st.failingSince || now - (st.lastWarnAt ?? 0) >= 30 * 60_000) {
        log.warn(`Source « ${src.name} » en échec${st.failingSince ? ` depuis ${Math.round((now - st.failingSince) / 60_000)} min` : ''} : ${err.message}`);
        st.lastWarnAt = now;
      }
      st.failingSince ??= now;
      return [];
    }
  }

  #poll(src) {
    this.queue = this.queue
      .then(async () => this.#handleBatch(src, await this.#fetch(src)))
      .catch((e) => log.error(`Traitement « ${src.name} »`, e.message));
    return this.queue;
  }

  // Traite tous les articles d'une interrogation de source.
  async #handleBatch(src, raws, { countDf = true } = {}) {
    const now = new Date();
    // Les rubriques Google News partagent les mêmes identifiants : une seule « source » pour le dédoublonnage.
    const group = src.type === 'google_news' ? 'google_news' : src.name;

    const docs = [];
    const seenIds = new Set();
    for (const raw of raws) {
      if (!LIVE_TYPES.has(src.type) && raw.publishedAt && now - raw.publishedAt > this.maxAgeMs) {
        this.stats.tooOld++;
        continue;
      }
      const _id = articleId(group, raw.key);
      if (seenIds.has(_id)) continue;
      seenIds.add(_id);
      docs.push({
        _id,
        source: src.name,
        sourceType: src.type,
        title: raw.title,
        url: raw.url,
        summary: raw.summary,
        publishedAt: raw.publishedAt,
        fetchedAt: now,
        terms: articleTerms(raw),
        titleTerms: articleTerms({ title: raw.title }),
        titleKey: `${group}|${normalizeText(raw.title)}`,
        signals: Object.fromEntries(Object.entries(raw.signals || {}).filter(([, v]) => v !== null && v !== undefined)),
      });
    }
    if (!docs.length) return;

    const existing = await this.store.findExistingArticles(docs.map((d) => d._id));
    const storyOps = [];
    const signalUpdates = [];
    const newArticles = [];

    for (const doc of docs) {
      if (existing.has(doc._id)) {
        // Article déjà vu : ses signaux (trafic, posts, score HN) ont pu monter.
        signalUpdates.push({ id: doc._id, signals: doc.signals });
        const storyId = existing.get(doc._id);
        if (storyId) {
          const op = this.#bumpSignals(storyId, doc.signals);
          if (op) storyOps.push(op);
        }
        continue;
      }
      if (countDf) this.df.add(doc.terms, now);
      this.stats.newArticles++;
      this.sourceStats.get(src.name).newArticles++;

      const firstSeen = doc.publishedAt && doc.publishedAt < now ? doc.publishedAt : now;
      const match = this.clusterer.match(doc.terms, doc.titleTerms);
      if (match && match.story.titleKeys?.has(doc.titleKey)) {
        // Même titre déjà reçu de la même source (republication) : lié au sujet sans être recompté.
        doc.storyId = match.story.id;
        this.stats.republished++;
      } else if (match) {
        storyOps.push(this.#attach(match.story, doc, src, firstSeen));
      } else {
        storyOps.push(this.#createStory(doc, src, firstSeen));
      }
      const { titleTerms, titleKey, ...stored } = doc;
      newArticles.push(stored);
    }

    // Sujets d'abord : un article ne pointe jamais vers un sujet absent.
    await this.store.writeStories(storyOps);
    await this.store.insertArticles(newArticles);
    await this.store.updateArticleSignals(signalUpdates);
  }

  #createStory(doc, src, firstSeen) {
    const story = {
      id: new ObjectId(),
      title: doc.title,
      titleSourceType: src.type,
      titleTerms: new Set(doc.titleTerms),
      titleKeys: new Set([doc.titleKey]),
      terms: new Map(doc.terms.map((t) => [t, 1])),
      articleCount: 1,
      firstSeenAt: firstSeen,
      lastSeenAt: doc.fetchedAt,
      sources: new Set([src.name]),
      // Heure de publication (et non de récupération) : sinon tout le premier passage compterait comme « dernière heure ».
      articleTimes: [firstSeen],
      signals: { ...doc.signals },
      aiStatus: 'pending',
      aiCount: 0,
    };
    story.scores = computeScores(story);
    this.clusterer.addStory(story);
    doc.storyId = story.id;
    this.stats.newStories++;
    return {
      insertOne: {
        document: {
          _id: story.id,
          title: story.title,
          titleSourceType: story.titleSourceType,
          titleTerms: [...story.titleTerms],
          titleKeys: [doc.titleKey],
          terms: termsToArray(story.terms),
          articleCount: 1,
          firstSeenAt: story.firstSeenAt,
          lastSeenAt: story.lastSeenAt,
          sources: [src.name],
          sourceTypes: [src.type],
          articleTimes: story.articleTimes,
          sampleTitles: [{ source: src.name, title: doc.title, url: doc.url }],
          signals: story.signals,
          scores: story.scores,
          aiStatus: 'pending', // étape 3 : l'IA analysera les sujets assez chauds
          expireAt: new Date(Date.now() + STORY_TTL_MS),
        },
      },
    };
  }

  #attach(story, doc, src, firstSeen) {
    this.clusterer.attach(story, doc.terms, doc.titleTerms);
    story.titleKeys.add(doc.titleKey);
    story.lastSeenAt = doc.fetchedAt;
    story.sources.add(src.name);
    story.articleTimes.push(firstSeen);
    story.articleTimes = story.articleTimes.slice(-50);
    if (firstSeen < new Date(story.firstSeenAt)) story.firstSeenAt = firstSeen;
    doc.storyId = story.id;
    this.stats.attached++;

    const set = {
      lastSeenAt: story.lastSeenAt,
      terms: termsToArray(story.terms),
      titleTerms: [...story.titleTerms].slice(0, 150),
      titleKeys: [...story.titleKeys].slice(-60),
      expireAt: new Date(Date.now() + STORY_TTL_MS),
    };
    // Un titre de recherche Google Trends (« fort hood ») est remplacé par un vrai titre d'article.
    if (story.titleSourceType === 'google_trends' && src.type !== 'google_trends') {
      story.title = set.title = doc.title;
      story.titleSourceType = set.titleSourceType = src.type;
      // L'IA avait analysé une simple recherche (« 76ers ») : on lui redonne le vrai titre.
      if (story.aiStatus === 'done' && (story.aiCount ?? 0) < scoringConfig.ai.maxAnalysesPerStory) {
        story.aiStatus = set.aiStatus = 'pending';
      }
    }
    const max = {};
    for (const k of NUMERIC_SIGNALS) {
      if (typeof doc.signals[k] === 'number' && doc.signals[k] > (story.signals[k] ?? -1)) {
        story.signals[k] = doc.signals[k];
        max[`signals.${k}`] = doc.signals[k];
      }
    }
    if (doc.signals.category) set['signals.category'] = story.signals.category = doc.signals.category;

    return {
      updateOne: {
        filter: { _id: story.id },
        update: {
          $set: set,
          $inc: { articleCount: 1 },
          $addToSet: { sources: src.name, sourceTypes: src.type },
          $push: {
            articleTimes: { $each: [firstSeen], $slice: -50 },
            sampleTitles: { $each: [{ source: src.name, title: doc.title, url: doc.url }], $slice: -10 },
          },
          $min: { firstSeenAt: story.firstSeenAt },
          ...(Object.keys(max).length ? { $max: max } : {}),
        },
      },
    };
  }

  #bumpSignals(storyId, signals) {
    const story = this.clusterer.stories.get(String(storyId));
    const max = {};
    for (const k of NUMERIC_SIGNALS) {
      if (typeof signals[k] !== 'number') continue;
      if (story && signals[k] <= (story.signals[k] ?? -1)) continue;
      max[`signals.${k}`] = signals[k];
      if (story) story.signals[k] = signals[k];
    }
    return Object.keys(max).length ? { updateOne: { filter: { _id: storyId }, update: { $max: max } } } : null;
  }

  async #rescore() {
    this.clusterer.prune();
    const now = Date.now();
    const items = [];
    for (const s of this.clusterer.stories.values()) {
      if (this.buzz) s.signals.bskyBuzz15m = this.buzz.buzz15m(String(s.id));
      s.scores = computeScores(s, now);
      items.push({ id: s.id, scores: s.scores, buzz: s.signals.bskyBuzz15m ?? 0 });
    }
    await this.store.saveScores(items);
  }

  // Fusionne `source` dans `target` (doublon signalé par l'IA) : termes, sources, signaux, articles.
  async mergeStories(target, source) {
    for (const [t, n] of source.terms) target.terms.set(t, (target.terms.get(t) ?? 0) + n);
    for (const t of source.titleTerms ?? []) target.titleTerms.add(t);
    for (const k of source.titleKeys ?? []) target.titleKeys.add(k);
    this.clusterer.remove(source);
    this.clusterer.remove(target);
    this.clusterer.addStory(target); // réindexe avec les nouveaux termes
    target.articleCount += source.articleCount;
    for (const s of source.sources) target.sources.add(s);
    target.articleTimes = [...target.articleTimes, ...source.articleTimes].sort((a, b) => a - b).slice(-50);
    if (new Date(source.firstSeenAt) < new Date(target.firstSeenAt)) target.firstSeenAt = source.firstSeenAt;
    const max = {};
    for (const k of NUMERIC_SIGNALS) {
      if (typeof source.signals[k] === 'number' && source.signals[k] > (target.signals[k] ?? -1)) {
        target.signals[k] = max[`signals.${k}`] = source.signals[k];
      }
    }
    target.scores = computeScores(target);
    source.aiStatus = 'duplicate';
    await this.store.mergeStories(target, source, max);
    log.info(`Sujets fusionnés : « ${source.title} » → « ${target.title} »`);
  }

  // Sujets les mieux notés (pour les logs) : score final /100 s'il existe, sinon score du code.
  top(n = 5) {
    const key = (s) => s.scores.total ?? s.scores.codeTotal;
    return [...this.clusterer.stories.values()].sort((a, b) => key(b) - key(a)).slice(0, n);
  }
}
