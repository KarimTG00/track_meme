// Mise en forme HTML (Telegram) d'une alerte.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = (x) => {
  if (x == null || !Number.isFinite(x)) return '?';
  if (x >= 1e6) return `${(x / 1e6).toFixed(2)} M$`;
  if (x >= 1e3) return `${(x / 1e3).toFixed(1)} k$`;
  return `${Math.round(x)} $`;
};
const ago = (d, now = Date.now()) => {
  if (!d) return '?';
  const m = Math.round((now - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};
const VERDICT = { yes: '✅ lié à l\'actu', uncertain: '🤔 lien incertain', no: '❌ sans rapport' };

export function formatAlert(a, now = Date.now()) {
  const m = a.market || {};
  const s = a.safety || {};
  const lines = [];
  lines.push(`🎯 <b>$${esc(a.symbol)}</b> · ${esc(a.name)}`);
  lines.push(`Score <b>${a.final}/100</b> · sujet ${Math.round(a.storyScore ?? 0)}/100 🔥`);
  lines.push('');
  lines.push(`📰 <b>${esc(a.storyTitle)}</b>`);
  if (a.storySummary) lines.push(`<i>${esc(a.storySummary)}</i>`);
  const src = a.storySources?.length ? ` · ${a.storySources.length} source(s)` : '';
  lines.push(`Actu vue il y a ${ago(a.storyFirstSeenAt, now)}${src}${a.storyUrl ? ` · <a href="${esc(a.storyUrl)}">article</a>` : ''}`);
  lines.push('');
  lines.push(`📈 <b>Marché</b> (5 min)`);
  lines.push(`Achats/ventes ${m.buys5m ?? '?'}/${m.sells5m ?? '?'} · vol ${usd(m.vol5m)} · accél. ×${(m.acceleration ?? 0).toFixed(1)}`);
  // DexScreener ne donne pas de liquidité pour la bonding curve pump.fun (0) : affichée seulement après migration.
  const liq = m.liquidityUsd > 0 ? ` · liquidité ${usd(m.liquidityUsd)}` : '';
  lines.push(`Market cap ${usd(m.marketCap)}${liq} · token créé il y a ${ago(a.tokenCreatedAt, now)}`);
  lines.push('');
  lines.push(`🛡 <b>Sécurité</b>`);
  const sec = [
    `top 10 ${s.holders?.top10Pct ?? '?'} %`,
    `créateur ${s.devPct ?? '?'} %`,
    `${s.creatorTokens48h ?? '?'} token(s) du créateur en 48 h`,
    `RugCheck ${s.rugcheck?.score ?? '?'}`,
  ];
  lines.push(sec.join(' · '));
  const risks = (s.rugcheck?.risks || []).filter((r) => r.level !== 'info').map((r) => r.name);
  if (risks.length) lines.push(`⚠️ ${esc(risks.slice(0, 4).join(', '))}`);
  if (a.warnings?.length) lines.push(`⚠️ ${esc(a.warnings.join(' ; '))}`);
  lines.push('');
  lines.push(`🔗 Correspondance ${a.matchScore}/100 : ${esc((a.reasons || []).join(' ; '))}`);
  if (a.verdict) lines.push(`${VERDICT[a.verdict.verdict] ?? a.verdict.verdict} : ${esc(a.verdict.reason)}`);
  lines.push('');
  lines.push(`<code>${esc(a.mint)}</code>`);
  const links = [
    `<a href="https://pump.fun/coin/${esc(a.mint)}">pump.fun</a>`,
    `<a href="${esc(m.url || `https://dexscreener.com/solana/${a.mint}`)}">DexScreener</a>`,
    `<a href="https://rugcheck.xyz/tokens/${esc(a.mint)}">RugCheck</a>`,
  ];
  lines.push(links.join(' · '));
  lines.push('');
  lines.push('<i>Alerte automatique, pas un conseil d\'achat. Les memecoins sont très risqués.</i>');
  return lines.join('\n');
}
