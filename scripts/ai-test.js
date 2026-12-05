// Teste l'analyse IA sur les sujets les mieux notés de la base, SANS rien enregistrer.
// Sert à vérifier à la main que les scores et tickers de l'IA sont sensés.
// Usage : npm run ai:test [-- --limit 12 --hours 6 --all]
//   --all : inclut les sujets sous le seuil de viralité (sinon : mêmes critères que le bot)
import { connectMongo, closeMongo } from '../src/db/mongo.js';
import { GroqClient } from '../src/ai/groq.js';
import { StoryAnalyzer } from '../src/ai/story-analyzer.js';
import { scoringConfig } from '../src/news/scoring.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const limit = arg('limit', 12);
const hours = arg('hours', 6);
const all = process.argv.includes('--all');

const db = await connectMongo();
const filter = { lastSeenAt: { $gte: new Date(Date.now() - hours * 3600_000) }, aiStatus: { $ne: 'duplicate' } };
if (!all) filter['scores.virality'] = { $gte: scoringConfig.ai.minVirality };
const stories = await db.collection('stories').find(filter).sort({ 'scores.codeTotal': -1 }).limit(limit).toArray();
await closeMongo();
if (!stories.length) {
  console.log('Aucun sujet ne correspond (essaie --all ou --hours 24).');
  process.exit(0);
}

const groq = new GroqClient();
const analyzer = new StoryAnalyzer({ clusterer: { stories: new Map() }, store: null }, groq);
const size = scoringConfig.ai.batchSize;
let tokens = 0;
console.log(`Analyse de ${stories.length} sujets par lots de ${size} (modèle ${groq.model})…\n`);

for (let i = 0; i < stories.length; i += size) {
  const batch = stories.slice(i, i + size);
  const { results, usage, ms } = await analyzer.analyze(batch, { write: false });
  tokens += usage.total_tokens ?? 0;
  for (const { story, ai, duplicateOf } of results) {
    const code = story.scores?.codeTotal ?? 0;
    if (duplicateOf) { console.log(`DOUBLON  « ${story.title} » = « ${duplicateOf.title} »\n`); continue; }
    const total = Math.round((code + ai.meme + ai.symbol + ai.celebrity) * 10) / 10;
    const hot = total >= scoringConfig.ai.hotThreshold && !ai.sensitive;
    console.log(`${hot ? '🔥' : '  '} ${String(total).padStart(5)}/100  code ${code}/45 + mème ${ai.meme}/30 + symbole ${ai.symbol}/15 + figure ${ai.celebrity}/10${ai.sensitive ? '  ⚠️ SENSIBLE' : ''}`);
    console.log(`   « ${story.title} »`);
    console.log(`   ${ai.summary}`);
    console.log(`   tickers : ${ai.tickers.join(', ')}   noms : ${ai.names.join(' / ')}`);
    console.log(`   mots-clés : ${ai.keywords.join(', ')}\n`);
  }
  console.log(`   (lot en ${ms} ms, ${usage.total_tokens} tokens)\n`);
}
console.log(`Total : ${tokens} tokens, ${Math.ceil(stories.length / size)} requêtes Groq.`);
