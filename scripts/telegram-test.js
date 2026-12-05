// Aperçu (et envoi optionnel) d'une alerte Telegram construite à partir d'un vrai token.
//   npm run telegram:test                         -> aperçu console, rien n'est envoyé
//   npm run telegram:test -- --terms=fomo,gta6    -> choisit le token parmi ces tickers
//   npm run telegram:test -- --send               -> envoie le message de test sur Telegram (marqué TEST)
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { evaluateStory, candidateDoc } = await import('../src/matching/matcher.js');
const { MarketData } = await import('../src/matching/market.js');
const { SafetyChecker } = await import('../src/matching/safety.js');
const { formatAlert } = await import('../src/telegram/format.js');
const { TelegramClient } = await import('../src/telegram/client.js');

const termsArg = process.argv.find((a) => a.startsWith('--terms='))?.split('=')[1] ?? 'fomo';
const SEND = process.argv.includes('--send');
const list = termsArg.split(',').map((t) => t.trim()).filter(Boolean);

const db = await connectMongo();
const tokensCol = db.collection('tokens');
const story = {
  _id: 'test',
  title: `TEST : sujet fictif (${list.join(', ')})`,
  firstSeenAt: new Date(Date.now() - 25 * 60_000),
  sources: new Set(['Test']),
  scores: { total: 80, hot: true },
  ai: { tickers: list.map((t) => t.toUpperCase()), names: [], keywords: list.map((t) => t.toLowerCase()), summary_fr: 'Message de test du bot track_meme : ce token n\'est lié à aucune actu réelle.' },
};
const results = await evaluateStory(story, { tokensCol, market: new MarketData(), safety: new SafetyChecker({ tokensCol }), verifier: null });
const best = results.find((r) => r.market) ?? results[0];
if (!best) {
  console.log(`Aucun token trouvé pour ${list.join(', ')}. Essaie d'autres --terms.`);
} else {
  const alert = {
    storyTitle: story.title,
    storySummary: story.ai.summary_fr,
    storyScore: story.scores.total,
    storyUrl: null,
    storySources: [...story.sources],
    storyFirstSeenAt: story.firstSeenAt,
    ...candidateDoc(story, best),
  };
  const html = `🧪 <b>TEST</b> (pas une vraie alerte)\n\n${formatAlert(alert)}`;
  console.log('\n----- aperçu (HTML Telegram) -----\n' + html + '\n----------------------------------\n');
  if (SEND) {
    const msg = await new TelegramClient().sendMessage(html);
    console.log(`Envoyé sur Telegram (message ${msg.message_id}).`);
  } else {
    console.log('Rien envoyé. Ajoute -- --send pour recevoir ce message sur Telegram.');
  }
}
await closeMongo();
process.exit(0);
