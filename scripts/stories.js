// Affiche les sujets d'actu les mieux notés, pour vérifier le regroupement et les scores.
// Usage : npm run stories [-- --hours 6 --limit 20 --detail --analyzed]
//   --analyzed : seulement les sujets analysés par l'IA, triés par score final /100
import { connectMongo, closeMongo } from '../src/db/mongo.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const hours = arg('hours', 6);
const limit = arg('limit', 20);
const detail = process.argv.includes('--detail');
const analyzed = process.argv.includes('--analyzed');

const db = await connectMongo();
const stories = db.collection('stories');
const since = new Date(Date.now() - hours * 3600_000);

const [count, multi, top] = await Promise.all([
  stories.countDocuments({ lastSeenAt: { $gte: since } }),
  stories.countDocuments({ lastSeenAt: { $gte: since }, 'sources.1': { $exists: true } }),
  stories
    .find({ lastSeenAt: { $gte: since }, aiStatus: analyzed ? 'done' : { $ne: 'duplicate' } })
    .sort(analyzed ? { 'scores.total': -1 } : { 'scores.codeTotal': -1 })
    .limit(limit)
    .toArray(),
]);

const age = (d) => {
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};

console.log(`\n${count} sujets actifs sur ${hours} h, dont ${multi} couverts par plusieurs sources\n`);
for (const s of top) {
  const sc = s.scores || {};
  const p = sc.viralityParts || {};
  const parts = Object.entries(p).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(', ');
  const ai = s.ai && s.aiStatus === 'done' ? s.ai : null;
  const head = ai
    ? `${sc.hot ? '🔥' : '  '}${String(sc.total).padStart(5)}/100  fraîcheur ${sc.freshness}/20  viralité ${sc.virality}/25  mème ${ai.meme}/30  symbole ${ai.symbol}/15  figure ${ai.celebrity}/10${ai.sensitive ? '  ⚠️ sensible' : ''}`
    : `  ${String(sc.codeTotal ?? '?').padStart(5)}/45   fraîcheur ${sc.freshness}/20  viralité ${sc.virality}/25  (pas encore analysé par l'IA)`;
  console.log(head);
  if (parts) console.log(`        viralité : ${parts}`);
  console.log(`        « ${s.title} »`);
  console.log(`        depuis ${age(s.firstSeenAt)} · ${s.articleCount} articles · ${s.sources.length} sources : ${s.sources.join(', ')}` +
    (s.signals?.bskyBuzz15m ? ` · ${s.signals.bskyBuzz15m} posts Bluesky/15 min` : ''));
  if (ai) {
    console.log(`        ${ai.summary}`);
    console.log(`        tickers : ${ai.tickers.join(', ')}   mots-clés : ${ai.keywords.join(', ')}`);
  }
  if (detail) {
    for (const t of s.sampleTitles || []) console.log(`          - [${t.source}] ${t.title}`);
    console.log(`          termes : ${(s.terms || []).slice(0, 12).map((x) => `${x.t}×${x.n}`).join(', ')}`);
  }
}
await closeMongo();
