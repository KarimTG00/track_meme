// Capital réinvesti (règle de l'utilisateur, 2026-12-12) : un seul trade à la fois, avec toujours le même argent.
//   - trade gagnant : la moitié du gain s'ajoute à la mise suivante, l'autre moitié est mise de côté (plus jamais jouée) ;
//   - trade perdant : on continue avec la somme diminuée.
// Le capital est recalculé depuis les trades terminés : rien à tenir à jour, donc rien à perdre lors d'un redémarrage.
// resets : remises à un montant de départ [{ at, startSol }] (réel : /reel_on 0.1) ; restart : remise automatique quand
// le capital est épuisé (papier seulement, pour continuer à mesurer ; chaque remise est comptée dans `ruins`).
export function capitalOf(trades, { startSol, minSol, resets = [], restart = false }) {
  const s = { capital: startSol, aside: 0, injected: startSol, ruins: 0, n: 0 };
  const events = [
    ...resets.map((r) => ({ at: new Date(r.at).getTime(), startSol: r.startSol })),
    ...trades.map((t) => ({ at: new Date(t.closedAt).getTime(), pnl: t.pnlSol ?? -t.stakeSol })), // résultat illisible : compté comme perdu
  ].sort((a, b) => a.at - b.at);
  for (const e of events) {
    if (e.startSol != null) {
      s.injected += e.startSol - s.capital;
      s.capital = e.startSol;
      continue;
    }
    s.n++;
    if (e.pnl > 0) { s.capital += e.pnl / 2; s.aside += e.pnl / 2; } else s.capital = Math.max(0, s.capital + e.pnl);
    if (restart && s.capital < minSol) { s.ruins++; s.injected += startSol - s.capital; s.capital = startSol; }
  }
  return { ...s, empty: s.capital < minSol, net: s.capital + s.aside - s.injected };
}
