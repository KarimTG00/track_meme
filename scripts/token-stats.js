// Statistiques sur les tokens enregistrés : volume par heure, qualité des métadonnées,
// trous de collecte, tickers les plus clonés. Usage : npm run stats [-- --hours 24]
import { connectMongo, closeMongo } from '../src/db/mongo.js';

const hIdx = process.argv.indexOf('--hours');
const hours = hIdx > 0 ? Number(process.argv[hIdx + 1]) : 24;
const since = new Date(Date.now() - hours * 3600_000);

const db = await connectMongo();
const tokens = db.collection('tokens');

const [span] = await tokens.aggregate([
  { $match: { createdAt: { $gte: since } } },
  { $group: { _id: null, first: { $min: '$createdAt' }, last: { $max: '$createdAt' } } },
]).toArray();

const [total, byStatus, perHour, clones, withLinks, gaps, devs] = await Promise.all([
  tokens.countDocuments({ createdAt: { $gte: since } }),
  tokens.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$metadataStatus', n: { $sum: 1 } } }]).toArray(),
  tokens.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d %H:00', date: '$createdAt' } }, n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]).toArray(),
  tokens.aggregate([
    { $match: { createdAt: { $gte: since }, symbolNorm: { $ne: '' } } },
    { $group: { _id: '$symbolNorm', n: { $sum: 1 } } },
    { $sort: { n: -1 } }, { $limit: 15 },
  ]).toArray(),
  tokens.aggregate([
    { $match: { createdAt: { $gte: since }, metadataStatus: 'ok' } },
    { $group: {
      _id: null,
      twitter: { $sum: { $cond: [{ $ifNull: ['$metadata.twitter', false] }, 1, 0] } },
      telegram: { $sum: { $cond: [{ $ifNull: ['$metadata.telegram', false] }, 1, 0] } },
      website: { $sum: { $cond: [{ $ifNull: ['$metadata.website', false] }, 1, 0] } },
      description: { $sum: { $cond: [{ $ifNull: ['$metadata.description', false] }, 1, 0] } },
      n: { $sum: 1 },
    } },
  ]).toArray(),
  db.collection('collector_gaps').find({ from: { $gte: since } }).sort({ from: -1 }).toArray(),
  tokens.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: '$creator', n: { $sum: 1 } } },
    { $match: { n: { $gte: 5 } } }, { $sort: { n: -1 } }, { $limit: 5 },
  ]).toArray(),
]);

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)} %` : '-');
// Rythme calculé sur la durée réellement couverte par les données, pas sur la fenêtre demandée.
const spanH = span ? Math.max((span.last - span.first) / 3600_000, 1 / 60) : 0;

console.log(`\n=== Tokens sur les ${hours} dernières heures ===`);
console.log(`Total : ${total} sur ${spanH >= 1 ? `${spanH.toFixed(1)} h` : `${Math.round(spanH * 60)} min`} de données` +
  (spanH ? `  (~${Math.round(total / spanH)}/heure, ~${Math.round((total / spanH) * 24)}/jour)` : ''));
if (spanH && spanH < 1) console.log('  (moins d\'une heure de données : estimation très approximative)');
console.log(`Métadonnées : ${byStatus.map((s) => `${s._id} ${s.n} (${pct(s.n, total)})`).join(', ')}`);
if (withLinks[0]) {
  const l = withLinks[0];
  console.log(`Parmi les métadonnées OK : description ${pct(l.description, l.n)}, X ${pct(l.twitter, l.n)}, Telegram ${pct(l.telegram, l.n)}, site ${pct(l.website, l.n)}`);
}

console.log('\nPar heure :');
const max = Math.max(...perHour.map((h) => h.n), 1);
for (const h of perHour) console.log(`  ${h._id}  ${String(h.n).padStart(5)}  ${'█'.repeat(Math.round((h.n / max) * 40))}`);

console.log('\nTickers les plus clonés :');
console.log('  ' + clones.map((c) => `${c._id}×${c.n}`).join('  '));

console.log('\nCréateurs les plus prolifiques (≥ 5 tokens) :');
console.log('  ' + (devs.map((d) => `${d._id?.slice(0, 8)}…×${d.n}`).join('  ') || 'aucun'));

console.log(`\nTrous de collecte : ${gaps.length}`);
for (const g of gaps.slice(0, 10)) console.log(`  ${g.from.toISOString()}  ${Math.round(g.durationMs / 1000)} s`);

await closeMongo();
