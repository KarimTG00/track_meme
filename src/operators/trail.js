// Piste de l'argent : d'où vient le SOL d'un exécutant ? Une usine fait passer l'argent d'un token au suivant par
// quelques portefeuilles intermédiaires (2026-12-12 : 18 pistes sur 20 retrouvent un exécutant précédent de la même
// usine, en 3 à 10 étapes). Sert à reconnaître une usine suivie qui change de config et de bénéficiaire.
const MAX_HOPS = 12;
const MIN_SOL = 5; // une étape déplace presque tout le capital de l'usine (60 à 150 SOL)
const BUSY_TX = 400; // portefeuille très actif (plateforme d'échange, service) : la piste ne prouve plus rien

// Virements de SOL reçus par `wallet` dans une transaction (instructions principales et internes).
function received(tx, wallet) {
  const ix = [...(tx?.transaction?.message?.instructions ?? []), ...(tx?.meta?.innerInstructions ?? []).flatMap((x) => x.instructions)];
  return ix.filter((i) => i.program === 'system' && /^transfer/.test(i.parsed?.type ?? '') && i.parsed.info.destination === wallet && i.parsed.info.source !== wallet)
    .map((i) => ({ from: i.parsed.info.source, sol: i.parsed.info.lamports / 1e9, at: tx.blockTime }));
}

// Remonte depuis `wallet`. known(adresse) : lancement déjà enregistré de cet exécutant, ou null ; la remontée s'arrête
// au premier trouvé. Résultat : { origin, hops: [{ wallet, sol }], end: 'executor' | 'busy' | 'lost' | 'long' }.
export async function traceBack(wallet, { rpc, known, before = Infinity }) {
  const hops = [];
  const visited = new Set([wallet]);
  let cur = wallet, at = before;
  for (let h = 0; h < MAX_HOPS; h++) {
    const all = await rpc('getSignaturesForAddress', [cur, { limit: BUSY_TX, commitment: 'confirmed' }]) ?? [];
    if (all.length >= BUSY_TX) return { origin: null, hops, end: 'busy' };
    const past = all.filter((x) => !x.err && (x.blockTime ?? 0) <= at);
    const pick = past.length > 40 ? [...past.slice(0, 25), ...past.slice(-15)] : past;
    let best = null;
    for (let i = 0; i < pick.length; i += 4) {
      const txs = await Promise.all(pick.slice(i, i + 4).map((x) => rpc('getTransaction', [x.signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }])));
      for (const m of txs.flatMap((t) => received(t, cur))) if (m.sol >= MIN_SOL && m.at <= at && !visited.has(m.from) && (!best || m.sol > best.sol)) best = m;
    }
    if (!best) return { origin: null, hops, end: 'lost' };
    hops.push({ wallet: best.from, sol: best.sol });
    const origin = await known(best.from);
    if (origin) return { origin, hops, end: 'executor' };
    visited.add(best.from);
    cur = best.from; at = best.at;
  }
  return { origin: null, hops, end: 'long' };
}
