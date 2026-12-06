// Que se passe-t-il après un signal de narrative ? Deux stratégies mesurées :
//   A. le leader : acheter le meilleur token du thème au moment du signal ;
//   B. les copies (low cap) : acheter à leur création les nouveaux tokens du thème créés après le signal.
//   npm run narratives:results                       -> signaux des 7 derniers jours
//   npm run narratives:results -- --days 3 --hours 6 --fee 2.5 --txcost 0.01
//   npm run narratives:results -- --history          -> ajoute les thèmes déjà repérés avant les signaux (collection narratives),
//                                                       utile pour avoir des chiffres tout de suite (pas d'instantané du leader)
// Lecture seule. Multiples : ceux de l'étude des tokens (token_study). Ce n'est pas un conseil d'investissement.
process.loadEnvFile?.('.env');
const { connectMongo, closeMongo } = await import('../src/db/mongo.js');
const { descWords } = await import('../src/narratives/radar.js');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
};
const days = Number(arg('days', 7));
const hours = Number(arg('hours', 6)); // fenêtre des copies après le signal
const feePct = Number(arg('fee', 2.5)); // frais aller-retour en %
const txCost = Number(arg('txcost', 0.01)); // $ par transaction
const withHistory = process.argv.includes('--history');
const TPS = [2, 3, 5, 10];

const median = (xs) => {
  const v = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)} %` : '-');
const fx = (x) => (x == null ? '-' : `×${x.toFixed(2)}`);
const money = (avg) => `${(avg * 100).toFixed(1).padStart(6)} $ (${avg >= 1 ? '+' : ''}${((avg - 1) * 100).toFixed(1)} %)`;
// 1 $ misé : valeur rendue après frais
const net = (x) => x * (1 - feePct / 100) - 2 * txCost;

const db = await connectMongo();
try {
  const since = new Date(Date.now() - days * 86_400_000);
  const signals = (await db.collection('narrative_signals').find({ at: { $gte: since } }).sort({ at: 1 }).toArray())
    .map((s) => ({ ...s, source: 'signal' }));
  if (withHistory) {
    const seen = new Set(signals.map((s) => s.label));
    const hist = await db.collection('narratives').find({ firstSeenAt: { $gte: since } }).toArray();
    for (const h of hist) if (!seen.has(h._id)) signals.push({ label: h._id, subject: h.explain?.subject ?? null, words: h.words, at: h.firstSeenAt, young: null, leader: null, source: 'historique' });
  }
  if (!signals.length) {
    console.log(`Aucun signal sur ${days} jour(s). Les signaux sont enregistrés par le radar sur Railway (collection narrative_signals) ; essayer -- --history.`);
    process.exit(0);
  }

  const study = db.collection('token_study');
  const rows = [];
  for (const sg of signals) {
    const need = Math.min(2, sg.words.length);
    const end = new Date(Math.min(Date.now(), sg.at.getTime() + hours * 3600_000));
    // Copies : tokens créés après le signal qui contiennent au moins 2 mots du thème (nom, ticker ou description).
    const cands = await db.collection('tokens')
      .find({ createdAt: { $gt: sg.at, $lte: end }, pool: 'pump' }, { projection: { mint: 1, words: 1, 'metadata.description': 1 } })
      .toArray();
    const copies = cands.filter((t) => {
      const ws = new Set([...(t.words || []), ...descWords(t.metadata?.description)]);
      return sg.words.filter((w) => ws.has(w)).length >= need;
    });
    const ids = [...copies.map((c) => c.mint), ...(sg.leader ? [sg.leader.mint] : [])];
    const sd = new Map((await study.find({ _id: { $in: ids } }, { projection: { maxX: 1, lastX: 1, status: 1, badPrice: 1 } }).toArray()).map((d) => [d._id, d]));
    const copyDocs = copies.map((c) => sd.get(c.mint)).filter((d) => d && !d.badPrice && d.maxX < 1e5);

    // Leader : nouveau sommet après le signal ? (connu seulement si le maximum a dépassé celui du signal)
    let leader = null;
    if (sg.leader?.lastX) {
      const now = sd.get(sg.leader.mint);
      if (now) {
        const newHigh = now.maxX > sg.leader.maxX * 1.001;
        leader = {
          newHigh,
          bestAfter: newHigh ? now.maxX / sg.leader.lastX : null, // maximum après le signal, depuis le prix du signal
          nowRel: (now.lastX ?? 0) / sg.leader.lastX,
          fromPeak: sg.leader.lastX / sg.leader.maxX, // où était le leader par rapport à son sommet au moment du signal
        };
      }
    }
    rows.push({ sg, copies: copyDocs, leader, watching: Date.now() - sg.at.getTime() < hours * 3600_000 });
  }

  // Stratégie sur une liste de [maximum relatif, valeur finale relative] : vendre à ×tp si atteint, sinon garder.
  const strat = (pairs, tp) => (pairs.length ? pairs.reduce((a, [mx, end]) => a + net(tp != null && mx >= tp ? tp : end), 0) / pairs.length : null);
  const finalX = (d) => (d.status === 'never_traded' ? 1 : d.lastX ?? 1);

  const groups = [
    ['🔥 confirmées (concentrées + actu, alertables)', (r) => r.sg.confirmed === true],
    ['⏳ concentrées sans actu', (r) => r.sg.confirmed === false],
    ['anciens signaux : jeunes en accélération', (r) => r.sg.confirmed == null && r.sg.young === true],
    ['anciens signaux : tardifs ou qui ralentissent', (r) => r.sg.confirmed == null && r.sg.young === false],
    ...(withHistory ? [['historique (avant les signaux)', (r) => r.sg.source === 'historique']] : []),
  ];
  console.log(`\n=== Après un signal de narrative (${signals.length} signaux sur ${days} j, copies sur ${hours} h, frais ${feePct} % + ${txCost} $ par transaction) ===`);
  console.log('Multiples relevés par l\'étude des tokens. Signaux de moins de ' + hours + ' h : résultats encore provisoires.');
  for (const [name, f] of groups) {
    const g = rows.filter(f);
    if (!g.length) continue;
    console.log(`\n--- ${name} : ${g.length} signal(s) ---`);
    // A. Leader
    const L = g.map((r) => r.leader).filter(Boolean);
    if (L.length) {
      console.log(`A. Leader acheté au signal (${L.length}) :`);
      console.log(`   nouveau sommet après le signal : ${pct(L.filter((l) => l.newHigh).length, L.length)} · médiane maintenant ${fx(median(L.map((l) => l.nowRel)))} · au signal il était à ${fx(median(L.map((l) => l.fromPeak)))} de son sommet (médiane)`);
      // TP touché seulement si on sait que le maximum après le signal l'a dépassé (estimation prudente).
      const pairs = L.map((l) => [l.bestAfter ?? 0, l.nowRel]);
      console.log(`   100 $ répartis : garder ${money(strat(pairs, null))} · ${TPS.map((tp) => `vendre à ×${tp} ${money(strat(pairs, tp)).trim()}`).join(' · ')}`);
    } else {
      console.log('A. Leader : pas d\'instantané (signaux historiques ou leader sans cote).');
    }
    // B. Copies
    const C = g.flatMap((r) => r.copies);
    if (C.length) {
      console.log(`B. Copies achetées à leur création (${C.length} tokens, ${(C.length / g.length).toFixed(1)} par signal) :`);
      console.log(`   ×2 ${pct(C.filter((d) => d.maxX >= 2).length, C.length)} · ×5 ${pct(C.filter((d) => d.maxX >= 5).length, C.length)} · ×10 ${pct(C.filter((d) => d.maxX >= 10).length, C.length)} · meilleur ${fx(Math.max(...C.map((d) => d.maxX)))} · jamais échangés ${pct(C.filter((d) => d.status === 'never_traded').length, C.length)}`);
      const pairs = C.map((d) => [d.maxX, finalX(d)]);
      console.log(`   1 $ par copie : garder ${money(strat(pairs, null))} · ${TPS.map((tp) => `vendre à ×${tp} ${money(strat(pairs, tp)).trim()}`).join(' · ')}`);
    } else {
      console.log('B. Copies : aucune copie suivie après ces signaux.');
    }
  }

  console.log('\n--- Détail ---');
  for (const r of rows.slice(-30).reverse()) {
    const s = r.sg;
    const tag = s.source === 'historique' ? '📜' : s.alerted ? '🔔' : s.confirmed ? '🔥' : s.confirmed === false ? '⏳' : s.young ? '🌱' : '🍂';
    const l = r.leader ? `leader $${s.leader.symbol} ${r.leader.newHigh ? `nouveau sommet ${fx(r.leader.bestAfter)}` : 'pas de nouveau sommet'}, maintenant ${fx(r.leader.nowRel)}` : 'leader -';
    const c = r.copies.length ? `${r.copies.length} copies, ×2 ${pct(r.copies.filter((d) => d.maxX >= 2).length, r.copies.length)}, meilleure ${fx(Math.max(...r.copies.map((d) => d.maxX)))}` : '0 copie';
    console.log(`${tag} ${s.at.toISOString().slice(5, 16)} ${(s.subject || s.label).slice(0, 34).padEnd(34)} ${s.ageMin != null ? `née ${s.ageMin} min` : ''} | ${l} | ${c}${r.watching ? ' (en cours)' : ''}`);
  }
  console.log('\n🧭 alerté · 🌱 jeune non alerté (limite horaire) · 🍂 tardif · 📜 historique. Ce n\'est pas un conseil d\'investissement.');
} finally {
  await closeMongo();
}
