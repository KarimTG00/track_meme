// Radar de narratives en lecture seule : thèmes qui accélèrent maintenant, et thèmes repérés ces derniers jours.
//   npm run narratives                -> calcul immédiat + historique des 3 derniers jours
//   npm run narratives -- --days 7
//   npm run narratives -- --no-ai     -> sans le résumé IA (sinon 1 requête Groq)
// N'envoie rien sur Telegram et n'écrit rien en base.
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { NarrativeRadar, formatTheme, radarConfig } = await import('../src/narratives/radar.js');
const { GroqClient } = await import('../src/ai/groq.js');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
};
const days = Number(arg('days', 3));
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const db = await connectMongo();
try {
  const t0 = Date.now();
  const groq = process.env.GROQ_API_KEY && !process.argv.includes('--no-ai') ? [radarConfig.aiModel, radarConfig.aiFallbackModel].filter(Boolean).map((model) => new GroqClient({ model })) : [];
  const radar = new NarrativeRadar(db, { groq });
  const themes = await radar.compute();
  console.log(`\n=== Radar de narratives : ${themes.length} thème(s) en accélération (calcul en ${((Date.now() - t0) / 1000).toFixed(1)} s) ===\n`);
  for (const t of themes) console.log(plain(formatTheme(t)) + '\n');
  if (radar.rejected?.length) {
    console.log(`--- Écartés (descriptions sans sujet précis commun) : ${radar.rejected.length} ---`);
    for (const r of radar.rejected) console.log(`✗ ${r.label} : ${r.why}`);
    console.log('');
  }

  const past = await db.collection('narratives')
    .find({ lastSeenAt: { $gte: new Date(Date.now() - days * 86_400_000) } })
    .sort({ firstSeenAt: -1 }).toArray();
  console.log(`=== Thèmes repérés sur ${days} jour(s) : ${past.length} ===`);
  for (const d of past) {
    const peak = (d.history ?? []).reduce((m, h) => (h.n > (m?.n ?? -1) ? h : m), null);
    console.log(
      `${d._id.padEnd(28)} vu de ${d.firstSeenAt.toISOString().slice(5, 16)} à ${d.lastSeenAt.toISOString().slice(5, 16)} UTC` +
      ` | pic ${peak?.n ?? '?'} tokens, ${peak?.creators ?? '?'} créateurs, ×${peak?.lift ?? '?'} (${peak?.window ?? '?'})` +
      ` | ×2 atteints ${d.last?.money?.x2 ?? 0}${d.lastAlertAt ? ' | alerté' : ''}`,
    );
  }
} finally {
  await closeMongo();
}
