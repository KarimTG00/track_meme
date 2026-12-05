// Bilan des résultats (étape 6) : que sont devenus les tokens alertés, et les témoins non alertés ?
//   npm run results                  -> 7 derniers jours
//   npm run results -- --days 30 --list 30
// Multiple = market cap / market cap au départ (×2 = le prix a doublé). Maximum relevé toutes les 5 min (approximation).
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { multiple } = await import('../src/tracking/tracker.js');
const { matchingConfig } = await import('../src/matching/token-search.js');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
};
const days = Number(arg('days', 7));
const listN = Number(arg('list', 15));
const CPS = Object.keys(matchingConfig.tracking.checkpointsMinutes);

const db = await connectMongo();
const docs = await db.collection('tracking').find({ startedAt: { $gte: new Date(Date.now() - days * 86_400_000) } }).sort({ startedAt: -1 }).toArray();

const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (xs, f) => (xs.length ? `${Math.round((xs.filter(f).length / xs.length) * 100)} %` : '-');
const fx = (x) => (x == null ? '   -  ' : `×${x.toFixed(2)}`.padStart(6));
const maxX = (d) => multiple(d.maxMc, d.entryMc);

function summary(label, group) {
  if (!group.length) return console.log(`${label} : aucun`);
  const done = group.filter((d) => d.status === 'done').length;
  console.log(`${label} : ${group.length} (${done} terminés, ${group.length - done} en cours)`);
  for (const cp of CPS) {
    const xs = group.map((d) => d.checkpoints?.[cp]?.x).filter((x) => x != null);
    if (!xs.length) continue;
    console.log(`   ${cp.padEnd(4)} n=${String(xs.length).padStart(3)}  médiane ${fx(median(xs))}  en hausse ${pct(xs, (x) => x >= 1).padStart(5)}  ×2+ ${pct(xs, (x) => x >= 2).padStart(5)}  divisé par 2 ${pct(xs, (x) => x < 0.5).padStart(5)}`);
  }
  const mx = group.map(maxX).filter((x) => x != null);
  console.log(`   max  n=${String(mx.length).padStart(3)}  médiane ${fx(median(mx))}  ×2+ ${pct(mx, (x) => x >= 2)}  ×5+ ${pct(mx, (x) => x >= 5)}  ×10+ ${pct(mx, (x) => x >= 10)}`);
}

console.log(`\nSuivi des ${days} derniers jours : ${docs.length} token(s)\n`);
const alerts = docs.filter((d) => d.kind === 'alert');
const shadows = docs.filter((d) => d.kind === 'shadow');
summary('🎯 Alertes', alerts);
console.log('');
summary('👀 Témoins (meilleur candidat de chaque sujet, alerté ou non)', shadows);

// Les témoins par tranche de score et par critère, pour régler les seuils.
console.log('\nTémoins par tranche de score final :');
for (const [lo, hi] of [[60, 101], [45, 60], [30, 45]]) summary(`   ${lo}-${hi === 101 ? 100 : hi - 1}`, shadows.filter((d) => d.final >= lo && d.final < hi));
console.log('\nTémoins selon le sujet :');
summary('   sujet chaud', shadows.filter((d) => d.storyHot));
summary('   sujet non chaud', shadows.filter((d) => !d.storyHot));
console.log('\nTémoins selon le verdict IA :');
for (const v of ['yes', 'uncertain', null]) summary(`   ${v ?? 'non vérifié'}`, shadows.filter((d) => d.verdict === v));

if (listN > 0 && docs.length) {
  console.log(`\n${Math.min(listN, docs.length)} derniers suivis :`);
  console.log(`   type     score  token            MC départ   ${CPS.map((c) => c.padStart(6)).join(' ')}    max   sujet`);
  for (const d of docs.slice(0, listN)) {
    const cps = CPS.map((c) => fx(d.checkpoints?.[c]?.x)).join(' ');
    const mc = `${Math.round(d.entryMc).toLocaleString('fr-FR')} $`.padStart(11);
    console.log(`   ${d.kind === 'alert' ? '🎯 alerte' : '👀 témoin'} ${String(d.final).padStart(3)}  ${(`$${d.symbol}`).slice(0, 15).padEnd(15)} ${mc}  ${cps} ${fx(maxX(d))}  ${d.storyTitle.slice(0, 45)}`);
    console.log(`                  ${d.mint}`);
  }
}
await closeMongo();
process.exit(0);
