try { process.loadEnvFile('.env'); } catch { /* pas de .env */ }

const env = process.env;

export const config = {
  mongo: {
    uri: env.MONGODB_URI,
    db: env.MONGODB_DB || 'track_meme',
  },
  pumpportal: {
    url: 'wss://pumpportal.fun/api/data',
    // Sans message pendant ce délai, on considère la connexion morte et on reconnecte.
    silenceTimeoutMs: 90_000,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 60_000,
  },
  metadata: {
    concurrency: 5,
    timeoutMs: 8_000,
    // Les métadonnées peuvent mettre quelques secondes à se propager : on réessaie.
    retryDelaysMs: [3_000, 10_000, 30_000],
    // ipfs.io limite vite : passerelles de secours avec le même CID.
    fallbackGateways: ['https://gateway.pinata.cloud/ipfs/', 'https://ipfs.filebase.io/ipfs/'],
  },
  tokens: {
    // Un token sans match est supprimé automatiquement (index TTL) après ce délai.
    ttlHours: 48,
  },
  statsIntervalMs: Number(process.env.STATS_INTERVAL_MS) || 60_000,
};
