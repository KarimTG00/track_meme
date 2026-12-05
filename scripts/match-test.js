// Teste le matching (étape 4) sur les vrais sujets analysés, sans rien écrire (sauf le compteur d'usage Groq).
//   npm run match:test                       -> sujets analysés des 6 dernières heures avec score >= watch.minTotal
//   npm run match:test -- --all --hours 24   -> tous les sujets analysés des 24 h
//   npm run match:test -- --limit 5 --no-verify
//   npm run match:test -- --terms=moo,deng,hippo   -> sujet fictif avec ces tickers/mots (test de la chaîne)
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { matchingConfig } = await import('../src/matching/token-search.js');
const { evaluateStory, pickAlert } = await import('../src/matching/matcher.js');
const { MarketData } = await import('../src/matching/market.js');
const { SafetyChecker } = await import('../src/matching/safety.js');
const { CandidateVerifier } = await import('../src/matching/verifier.js');
const { GroqClient, MongoUsageStore } = await import('../src/ai/groq.js');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i > -1) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=')[1] : def;
};
const hours = Number(arg('hours', matchingConfig.watch.hours));
const limit = Number(arg('limit', 10));
const ALL = process.argv.includes('--all');
const terms = arg('terms', null);

const db = await connectMongo();
const usageStore = new MongoUsageStore(db);
const verifier = process.argv.includes('--no-verify') || !process.env.GROQ_API_KEY ? null : new CandidateVerifier(new GroqClient({ usageStore }), { usageStore });
const deps = { tokensCol: db.collection('tokens'), market: new MarketData(), safety: new SafetyChecker({ tokensCol: db.collection('tokens') }), verifier };

let stories;
if (terms) {
  const list = terms.split(',').map((t) => t.trim()).filter(Boolean);
  stories = [{ _id: 'test', title: `Sujet fictif : ${list.join(', ')}`, firstSeenAt: new Date(), scores: { total: 80, hot: true }, ai: { tickers: list.map((t) => t.toUpperCase()), names: [], keywords: list.map((t) => t.toLowerCase()), summary_fr: 'Sujet de test.' } }];
} else {
  stories = await db.collection('stories')
    .find({ aiStatus: 'done', firstSeenAt: { $gte: new Date(Date.now() - hours * 3600_000) }, ...(ALL ? {} : { 'scores.total': { $gte: matchingConfig.watch.minTotal } }) })
    .sort({ 'scores.total': -1 })
    .limit(limit)
    .toArray();
}
console.log(`${stories.length} sujet(s) à tester${verifier ? '' : ' (sans vérification IA)'}\n`);

const fmt = (x) => (x == null ? '-' : Math.round(x).toLocaleString('fr-FR'));
for (const story of stories) {
  const t0 = Date.now();
  const results = await evaluateStory(story, deps);
  console.log(`■ ${story.scores?.total ?? '?'}/100${story.scores?.hot ? ' 🔥' : ''} « ${story.title.slice(0, 80)} »  [${(story.ai?.tickers || []).join(', ')}]  ${Date.now() - t0} ms`);
  if (!results.length) console.log('   aucun token correspondant');
  for (const r of results.slice(0, 6)) {
    const m = r.market;
    const s = r.safety;
    console.log(`   ${String(r.final).padStart(3)}/100 ${r.eliminated.length ? '✗' : '✓'} $${r.token.symbol} « ${r.token.name.slice(0, 40)} »  corresp. ${r.matchScore} (${r.reasons.join(' ; ')})`);
    console.log(`        parts ${JSON.stringify(r.parts)} | ${m ? `achats/ventes 5 min ${m.buys5m}/${m.sells5m}, vol 5 min ${fmt(m.vol5m)} $, accél. ${m.acceleration.toFixed(1)}, MC ${fmt(m.marketCap)} $` : 'pas sur DexScreener'}`);
    if (s) console.log(`        sécurité : top10 ${s.holders?.top10Pct ?? '?'} %, créateur ${s.devPct ?? '?'} %, ${s.creatorTokens48h ?? '?'} tokens du créateur en 48 h, RugCheck ${s.rugcheck?.score ?? s.rugcheck?.error ?? '?'}`);
    if (r.verdict) console.log(`        IA : ${r.verdict.verdict} (${r.verdict.reason})`);
    if (r.eliminated.length) console.log(`        éliminé : ${r.eliminated.join(' ; ')}`);
    if (r.warnings.length) console.log(`        attention : ${r.warnings.join(' ; ')}`);
  }
  const alert = pickAlert(story, results);
  if (alert) console.log(`   🎯 alerte : $${alert.token.symbol} (${alert.final}/100)`);
  console.log('');
}
console.log(`DexScreener ${deps.market.stats.requests} requêtes | sécurité ${deps.safety.stats.checks} vérifs | IA ${verifier?.stats.requests ?? 0} requêtes`);
await closeMongo();
process.exit(0);
