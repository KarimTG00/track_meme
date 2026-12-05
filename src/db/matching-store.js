// Stockage de l'étape 4 : candidats (sujet x token) et alertes à envoyer (étape 5).
const CANDIDATE_TTL_DAYS = 7;

export class MongoMatchingStore {
  constructor(db) {
    this.candidates = db.collection('candidates');
    this.alerts = db.collection('alerts');
    this.tokens = db.collection('tokens');
  }

  static async ensureIndexes(db) {
    await db.collection('candidates').createIndexes([
      { key: { expireAt: 1 }, expireAfterSeconds: 0 },
      { key: { storyId: 1, final: -1 } },
      { key: { updatedAt: -1 } },
    ]);
    await db.collection('alerts').createIndexes([
      { key: { status: 1, createdAt: 1 } },
      { key: { createdAt: -1 } },
      { key: { storyId: 1, createdAt: -1 } },
    ]);
  }

  // docs : candidats évalués d'un ou plusieurs sujets. Une seule requête groupée.
  async saveCandidates(docs) {
    if (!docs.length) return;
    const now = new Date();
    await this.candidates.bulkWrite(
      docs.map((d) => ({
        updateOne: {
          filter: { _id: `${d.storyId}:${d.mint}` },
          update: {
            $set: { ...d, updatedAt: now, expireAt: new Date(now.getTime() + CANDIDATE_TTL_DAYS * 86_400_000) },
            $setOnInsert: { firstSeenAt: now },
            $max: { bestFinal: d.final, bestBuys5m: d.market?.buys5m ?? 0 },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  async lastAlertForStory(storyId) {
    return this.alerts.findOne({ storyId }, { sort: { createdAt: -1 } });
  }

  // Crée l'alerte si elle n'existe pas encore (une par sujet et token). Renvoie true si créée.
  async createAlert(alert) {
    try {
      await this.alerts.insertOne({ ...alert, status: 'pending_send', createdAt: new Date() });
    } catch (err) {
      if (err.code === 11000) return false;
      throw err;
    }
    // Le token alerté est conservé au-delà des 48 h (suivi des résultats, étape 6).
    await this.tokens.updateOne({ mint: alert.mint }, { $unset: { expireAt: '' }, $set: { alerted: true } });
    return true;
  }
}

export class DryRunMatchingStore {
  constructor() { this.alertsByStory = new Map(); this.created = []; }
  async saveCandidates() {}
  async lastAlertForStory(storyId) { return this.alertsByStory.get(storyId) ?? null; }
  async createAlert(alert) {
    if (this.created.some((a) => a._id === alert._id)) return false;
    const doc = { ...alert, status: 'dry_run', createdAt: new Date() };
    this.created.push(doc);
    this.alertsByStory.set(alert.storyId, doc);
    return true;
  }
}
