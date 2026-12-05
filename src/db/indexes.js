// Index créés au démarrage (idempotent : sans effet s'ils existent déjà).
export async function ensureIndexes(db) {
  const tokens = db.collection('tokens');
  await Promise.all([
    tokens.createIndex({ mint: 1 }, { unique: true }),
    // TTL : MongoDB supprime le document quand expireAt est dépassé.
    // Un token devenu candidat garde son document : on retire simplement expireAt ($unset).
    tokens.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
    tokens.createIndex({ createdAt: -1 }),
    tokens.createIndex({ symbolNorm: 1, createdAt: -1 }),
    tokens.createIndex({ symbolLeet: 1, createdAt: -1 }),
    tokens.createIndex({ words: 1, createdAt: -1 }),
    tokens.createIndex({ creator: 1 }),
    tokens.createIndex({ metadataStatus: 1, createdAt: 1 }),
  ]);

  // Périodes où le collecteur était déconnecté : des tokens ont pu être manqués.
  await db.collection('collector_gaps').createIndex({ from: -1 });
}
