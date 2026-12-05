// Stockage des articles et des sujets (stories). Toutes les écritures sont groupées (bulk).
import { createHash } from 'node:crypto';
import { log } from '../lib/logger.js';

export const articleId = (source, key) => createHash('sha1').update(`${source}|${key}`).digest('hex');

const ARTICLE_TTL_MS = 3 * 86400_000;

// Sérialise les termes d'un sujet (Map) pour Mongo : top 80 par fréquence.
export const termsToArray = (terms) => [...terms.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80).map(([t, n]) => ({ t, n }));

export class MongoNewsStore {
  constructor(db) {
    this.articles = db.collection('articles');
    this.stories = db.collection('stories');
  }

  static async ensureIndexes(db) {
    await Promise.all([
      db.collection('articles').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection('articles').createIndex({ fetchedAt: -1 }),
      db.collection('articles').createIndex({ storyId: 1 }),
      db.collection('stories').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection('stories').createIndex({ lastSeenAt: -1 }),
      db.collection('stories').createIndex({ 'scores.codeTotal': -1, lastSeenAt: -1 }),
      db.collection('stories').createIndex({ aiStatus: 1, 'scores.codeTotal': -1 }),
    ]);
  }

  // Map(id -> storyId) des articles déjà connus parmi `ids`.
  async findExistingArticles(ids) {
    const docs = await this.articles.find({ _id: { $in: ids } }, { projection: { storyId: 1 } }).toArray();
    return new Map(docs.map((d) => [d._id, d.storyId ?? null]));
  }

  async insertArticles(docs) {
    if (!docs.length) return;
    const expireAt = new Date(Date.now() + ARTICLE_TTL_MS);
    try {
      await this.articles.insertMany(docs.map((d) => ({ ...d, expireAt })), { ordered: false });
    } catch (err) {
      // Doublons possibles en cas de course : on les ignore, le reste est inséré.
      if (err.code !== 11000 && !err.writeErrors?.every((e) => e.code === 11000)) throw err;
    }
  }

  async updateArticleSignals(items) {
    if (!items.length) return;
    const now = new Date();
    await this.articles.bulkWrite(
      items.map(({ id, signals }) => ({ updateOne: { filter: { _id: id }, update: { $set: { signals, lastPolledAt: now } } } })),
      { ordered: false },
    );
  }

  // ops : opérations bulkWrite (insertOne de nouveaux sujets, updateOne de rattachements), dans l'ordre.
  async writeStories(ops) {
    if (ops.length) await this.stories.bulkWrite(ops, { ordered: true });
  }

  // Fusion d'un sujet en double dans un autre (décidée par l'IA).
  async mergeStories(target, source, maxSignals) {
    await this.stories.bulkWrite([
      {
        updateOne: {
          filter: { _id: target.id },
          update: {
            $set: {
              terms: termsToArray(target.terms),
              titleTerms: [...target.titleTerms].slice(0, 150),
              titleKeys: [...target.titleKeys].slice(-60),
              articleCount: target.articleCount,
              sources: [...target.sources],
              articleTimes: target.articleTimes,
              firstSeenAt: target.firstSeenAt,
              scores: target.scores,
              ...maxSignals,
            },
            $addToSet: { mergedFrom: source.id },
          },
        },
      },
      { updateOne: { filter: { _id: source.id }, update: { $set: { aiStatus: 'duplicate', duplicateOf: target.id, mergedAt: new Date() } } } },
    ]);
    await this.articles.updateMany({ storyId: source.id }, { $set: { storyId: target.id } });
  }

  async saveScores(items) {
    if (!items.length) return;
    await this.stories.bulkWrite(
      items.map(({ id, scores, buzz }) => ({ updateOne: { filter: { _id: id }, update: { $set: { scores, 'signals.bskyBuzz15m': buzz ?? 0 } } } })),
      { ordered: false },
    );
  }

  async loadActiveStories(since) {
    return this.stories.find({ lastSeenAt: { $gte: since } }).toArray();
  }

  async loadRecentArticleTerms(since) {
    return this.articles.find({ fetchedAt: { $gte: since } }, { projection: { terms: 1, fetchedAt: 1 } }).toArray();
  }
}

// Sans base : journalise les créations et rattachements de sujets.
export class DryRunNewsStore {
  constructor() { this.seen = new Map(); this.titles = new Map(); }
  async findExistingArticles(ids) {
    return new Map(ids.filter((id) => this.seen.has(id)).map((id) => [id, this.seen.get(id)]));
  }
  async insertArticles(docs) { for (const d of docs) this.seen.set(d._id, d.storyId ?? null); }
  async updateArticleSignals() {}
  async writeStories(ops) {
    for (const op of ops) {
      if (op.insertOne) {
        const s = op.insertOne.document;
        this.titles.set(String(s._id), s.title);
        log.info(`[dry] NOUVEAU SUJET « ${s.title} » (${s.sources[0]})`);
      } else if (op.updateOne?.update.$addToSet) {
        const u = op.updateOne.update;
        log.info(`[dry]   + « ${this.titles.get(String(op.updateOne.filter._id))} » ← [${u.$addToSet.sources}] « ${u.$push.sampleTitles.$each[0].title} »`);
      }
    }
  }
  async saveScores() {}
  async mergeStories() {}
  async loadActiveStories() { return []; }
  async loadRecentArticleTerms() { return []; }
}
