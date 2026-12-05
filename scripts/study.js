// Étude de tous les nouveaux tokens pump.fun suivis (collection token_study).
//   npm run study                         -> tokens créés sur les 7 derniers jours, dont l'issue est connue (24 h ou mort)
//   npm run study -- --days 30 --fee 2.5 --txcost 0.01
// Multiple = market cap / market cap à la création (après l'achat du créateur). Deux entrées comparées :
//   « création »  : acheter au prix de création (optimiste : les bots achètent dans le même bloc) ;
//   « 1re cote »  : acheter au premier prix vu sur DexScreener (~1 min après, plus réaliste).
// Le maximum est relevé toutes les 1 à 30 min : un pic très court peut échapper. Ce n'est pas un conseil d'investissement.
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { studyConfig } = await import('../src/study/token-study.js');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
};
const days = Number(arg('days', 7));
const feePct = Number(arg('fee', 2.5)); // frais aller-retour en % (pump.fun ~1,25 % à l'achat et à la vente)
const txCost = Number(arg('txcost', 0.01)); // coût fixe par transaction en $ (réseau + priorité)
const TH = studyConfig.thresholds;
const COLL = arg('collection', 'token_study'); // option de test uniquement

const db = await connectMongo();
const now = Date.now();
const all = await db.collection(COLL)
  .find({ createdAt: { $gte: new Date(now - days * 86_400_000) } }, { projection: { snaps: 0 } })
  .toArray();
// Issue connue : suivi terminé, ou plus de 24 h de recul.
const done = all.filter((d) => d.status !== 'active' || now - d.createdAt.getTime() >= 86_400_000);
const snaps = new Map((await db.collection(COLL)
  .find({ _id: { $in: done.map((d) => d._id) } }, { projection: { 'snaps.m1': 1, 'snaps.m5': 1 } }).toArray()).map((d) => [d._id, d.snaps]));

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(n / d < 0.01 ? 3 : 1)} %` : '-');
const median = (xs) => {
  const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmt = (x, d = 1) => (x == null ? '-' : x.toFixed(d));
const inN = (p, n = 100) => 1 - (1 - p) ** n;
const maxFromFirst = (d) => (d.firstX > 0 ? d.maxX / d.firstX : null);

console.log(`\nÉtude des nouveaux tokens pump.fun : ${days} derniers jours`);
console.log(`${all.length} tokens suivis, dont ${done.length} avec une issue connue (les autres ont moins de 24 h).`);
if (!done.length) { console.log('Pas encore assez de recul : relance dans 24 h.'); await closeMongo(); process.exit(0); }
const by = (s) => done.filter((d) => d.status === s).length;
const traded = done.filter((d) => d.firstSeenAt);
console.log(`Statuts : morts ${by('dead')}, jamais échangés ${by('never_traded')}, suivis 24 h ${by('done')}, encore actifs ${by('active')} | échangés au moins une fois ${pct(traded.length, done.length)} | migrés hors pump.fun ${pct(done.filter((d) => d.graduated).length, done.length)}`);

// 1. Taux de réussite
console.log('\n1) Part des tokens qui atteignent chaque palier (maximum observé)');
console.log('   palier   | entrée création            | entrée 1re cote (~1 min)   | délai médian | au moins 1 sur 100 tokens');
for (const t of TH) {
  const a = done.filter((d) => d.maxX >= t).length;
  const b = traded.filter((d) => maxFromFirst(d) >= t).length;
  const delay = median(done.filter((d) => d.reached?.[`x${t}`] != null).map((d) => d.reached[`x${t}`]));
  const p = a / done.length;
  console.log(`   ×${String(t).padEnd(7)}| ${String(a).padStart(6)} = ${pct(a, done.length).padEnd(9)}       | ${String(b).padStart(6)} = ${pct(b, traded.length).padEnd(9)}       | ${delay == null ? '-' : `${delay} min`.padEnd(8)}     | ${(inN(p) * 100).toFixed(1)} %${a < 5 ? ` (seulement ${a} cas : peu fiable)` : ''}`);
}

// 2. Stratégies : 1 $ sur chaque token, entrée à la création puis à la 1re cote
console.log(`\n2) Si on met 1 $ sur chaque token (frais ${feePct} % aller-retour + ${txCost} $ par transaction)`);
console.log('   Prise de profit à ×N : on vend à ×N si le maximum l\'atteint, sinon on garde jusqu\'à la fin du suivi (souvent ~0).');
const finalX = (d) => (d.status === 'never_traded' ? 1 : d.lastX ?? 1);
const strategies = [['garder jusqu\'à la fin', null], ...[2, 5, 10, 100].map((t) => [`vendre à ×${t}`, t])];
for (const [label, entry] of [['entrée création', 'creation'], ['entrée 1re cote', 'first']]) {
  const pool = entry === 'creation' ? done : traded;
  console.log(`   ${label} (${pool.length} tokens) :`);
  for (const [name, tp] of strategies) {
    let total = 0;
    for (const d of pool) {
      const base = entry === 'creation' ? 1 : d.firstX;
      const maxRel = d.maxX / base;
      const endRel = finalX(d) / base;
      const value = tp != null && maxRel >= tp ? tp : endRel;
      total += value * (1 - feePct / 100) - 2 * txCost;
    }
    const avg = total / pool.length;
    console.log(`     ${name.padEnd(24)} 100 $ misés -> ${(avg * 100).toFixed(1).padStart(7)} $  (${avg >= 1 ? '+' : ''}${((avg - 1) * 100).toFixed(1)} %)`);
  }
}

// 3. Caractéristiques des gagnants
const W = 10;
const winners = done.filter((d) => d.maxX >= W);
const others = done.filter((d) => d.maxX < W && d.firstSeenAt);
console.log(`\n3) Caractéristiques : tokens ×${W} et plus (${winners.length}) contre les autres tokens échangés (${others.length})`);
const feats = [
  ['holders à 5 min (hors curve, max 19)', (d) => d.holders?.m5?.n],
  ['part du plus gros holder à 5 min (%)', (d) => d.holders?.m5?.top1Pct],
  ['part des 10 plus gros à 5 min (%)', (d) => d.holders?.m5?.top10Pct],
  ['part du créateur à la création (%)', (d) => d.devPct],
  ['achats sur 5 min, à 1 min', (d) => snaps.get(d._id)?.m1?.b],
  ['achats sur 5 min, à 5 min', (d) => snaps.get(d._id)?.m5?.b],
  ['volume 5 min à 5 min ($)', (d) => snaps.get(d._id)?.m5?.v],
  ['multiple le plus bas dans les 15 min', (d) => d.minX15],
  ['multiple le plus bas avant le maximum', (d) => d.minXBeforeMax],
  ['délai du maximum (min)', (d) => d.maxAtMin],
];
console.log(`   ${'critère (médiane)'.padEnd(42)} ×${W}+     autres`);
for (const [label, f] of feats) console.log(`   ${label.padEnd(42)} ${fmt(median(winners.map(f)), 2).padStart(7)}  ${fmt(median(others.map(f)), 2).padStart(8)}`);
const share = (g, f) => pct(g.filter(f).length, g.length);
console.log(`   ${'avec Twitter, Telegram ou site'.padEnd(42)} ${share(winners, (d) => d.social?.twitter || d.social?.telegram || d.social?.website).padStart(7)}  ${share(others, (d) => d.social?.twitter || d.social?.telegram || d.social?.website).padStart(8)}`);
console.log(`   ${'crash sous ×0,7 avant le maximum'.padEnd(42)} ${share(winners, (d) => d.minXBeforeMax < 0.7).padStart(7)}  ${share(others, (d) => d.minXBeforeMax < 0.7).padStart(8)}`);
console.log(`   ${'migrés hors pump.fun'.padEnd(42)} ${share(winners, (d) => d.graduated).padStart(7)}  ${share(others, (d) => d.graduated).padStart(8)}`);

// 4. Taux de ×10 par tranche de critère, pour repérer des filtres utiles
console.log(`\n4) Part de ×${W}+ selon les premiers signes (tokens échangés)`);
const buckets = (label, f, edges) => {
  console.log(`   ${label}`);
  for (let i = 0; i < edges.length; i++) {
    const lo = edges[i];
    const hi = edges[i + 1] ?? Infinity;
    const g = traded.filter((d) => { const v = f(d); return v != null && v >= lo && v < hi; });
    if (!g.length) continue;
    const w = g.filter((d) => d.maxX >= W).length;
    console.log(`     ${`${lo}${hi === Infinity ? '+' : `-${hi}`}`.padEnd(10)} ${String(g.length).padStart(6)} tokens  ×${W}+ : ${pct(w, g.length)}`);
  }
};
buckets('holders à 5 min', (d) => d.holders?.m5?.n, [0, 3, 6, 10, 15, 19]);
buckets('plus gros holder à 5 min (%)', (d) => d.holders?.m5?.top1Pct, [0, 2, 4, 8, 15]);
buckets('part du créateur (%)', (d) => d.devPct, [0, 1, 3, 6, 10, 20]);
buckets('achats sur 5 min, à 5 min', (d) => snaps.get(d._id)?.m5?.b, [0, 5, 15, 30, 60, 120]);
buckets('multiple à la 1re cote', (d) => d.firstX, [0, 0.9, 1.1, 1.5, 2, 4]);

console.log('\nRappels : un pic entre deux relevés peut échapper ; les paliers rares (×100, ×1000) demandent des semaines de données.');
await closeMongo();
process.exit(0);
