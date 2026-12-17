import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LineChart, Spark } from './charts.jsx';

// Variantes (config du bot) : couleur selon leur ordre dans la config, fixe quel que soit le filtre.
let VARS = new Map();
const setVariants = (list = []) => { VARS = new Map(list.map((v, i) => [v.id, { ...v, color: v.capital ? 'var(--text)' : `var(--series-${Math.min(i + 1, 8)})` }])); }; // capital réinvesti : encre, pas une 9e couleur
const PAGE = 20; // lignes d'historique affichées, et ajoutées par « Voir plus »
const vlabel = (id) => VARS.get(id)?.label ?? id;
const vcolor = (id) => VARS.get(id)?.color ?? 'var(--text-2)';
const rulesOf = (t) => t.rules ?? VARS.get(t.variant) ?? {};
const rulesText = (r) => [
  ...(r.ladderEvery ? [`${Math.round(r.ladderEvery.sell * 100)} % vendus tous les ${pct(r.ladderEvery.pct, 0)}`] : (r.ladder ?? []).map((l) => `${Math.round(l.sell * 100)} % vendus à ${pct(l.at, 0)}`)),
  r.trailFrom != null && `${r.ladder?.length ? 'reste' : 'tout'} vendu si recul de ${r.trail} pts après ${pct(r.trailFrom, 0)}`,
  r.takeProfitPct != null && `objectif ${pct(r.takeProfitPct, 0)}`,
  r.stopLossPct != null && `stop ${pct(-r.stopLossPct, 0)}`,
  r.noGradMin && `sortie sans graduation après ${r.noGradMin} min`,
  r.silenceMs && `achat ${r.entryDelaySec} s après la graduation, vente après ${(r.silenceMs / 1000).toFixed(1).replace('.', ',')} s sans échange sur le pool, ordres remplis en ${r.execSec} s`,
].filter(Boolean).join(' · ');
// Niveaux à tracer : paliers et éventuels objectif / stop.
const levels = (r, peak = 0) => [...(r.ladder ?? []).filter((l) => !r.ladderEvery || l.at <= Math.max(0, peak) + r.ladderEvery.pct).map((l) => ({ y: l.at, label: `palier ${pct(l.at, 0)}`, kind: 'good' })), ...(r.takeProfitPct != null ? [{ y: r.takeProfitPct, label: `objectif ${pct(r.takeProfitPct, 0)}`, kind: 'good' }] : []), ...(r.stopLossPct != null ? [{ y: -r.stopLossPct, label: `stop ${pct(-r.stopLossPct, 0)}`, kind: 'critical' }] : [])];
const pct = (x, d = 1) => (x == null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)} %`);
const sol = (x, d = 4) => (x == null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)} SOL`);
const short = (m) => `${m.slice(0, 4)}…${m.slice(-4)}`;
const time = (d) => new Date(d).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const dateTime = (d) => new Date(d).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const mins = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')}`; };

async function api(path) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

// Vente à la demande : un premier appui arme le bouton, le second confirme (5 s pour se décider).
function SellButton({ t, kind, onDone }) {
  const [step, setStep] = useState('idle');
  const [error, setError] = useState(null);
  useEffect(() => { if (step !== 'confirm') return undefined; const x = setTimeout(() => setStep('idle'), 5000); return () => clearTimeout(x); }, [step]);
  if (!['pending', 'buying', 'open', 'out'].includes(t.status)) return <span className="muted small">{t.status === 'rebuying' ? 'rachat en cours…' : 'vente en cours…'}</span>;
  const waiting = t.status === 'pending';
  const click = async (e) => {
    e.stopPropagation();
    if (step === 'idle') { setError(null); setStep('confirm'); return; }
    if (step !== 'confirm') return;
    setStep('sending');
    try {
      const r = await fetch('/api/sell', { method: 'POST', headers: { 'content-type': 'application/json', 'x-track-meme': '1' }, body: JSON.stringify({ id: t.id, kind }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erreur ${r.status}`);
      setStep('sent');
      onDone?.();
    } catch (err) { setError(err.message); setStep('idle'); }
  };
  const label = { idle: waiting ? "Annuler l'achat" : 'Vendre', confirm: waiting ? "Confirmer l'annulation" : `Confirmer la vente${kind === 'real' ? ' réelle' : ''}`, sending: 'Envoi…', sent: 'Demande envoyée' }[step];
  return <span className="sell"><button type="button" className={`sell-btn ${step === 'confirm' ? 'armed' : ''}`} onClick={click} disabled={step === 'sending' || step === 'sent'}>{label}</button>{error && <span className="neg small" role="alert">{error}</span>}</span>;
}

// Réglage du réel activé ou coupé en un clic, appliqué tout de suite (position en cours comprise) :
// vente automatique à l'objectif, rachat après une vente sur silence.
function Toggle({ value, url, fem = false, onDone, children }) {
  const [on, setOn] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => { if (!busy) setOn(value); }, [value, busy]);
  const click = async () => {
    setBusy(true); setError(null);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-track-meme': '1' }, body: JSON.stringify({ on: !on }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erreur ${r.status}`);
      setOn(j.on);
      onDone?.();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <div className="takeprofit">
      <span>{children} : <span className={on ? 'live' : 'muted'}>● {on ? 'activé' : 'désactivé'}{fem ? 'e' : ''}</span></span>
      <button type="button" className="sell-btn" aria-pressed={on} onClick={click} disabled={busy}>{busy ? 'Envoi…' : on ? 'Désactiver' : 'Activer'}</button>
      {error && <span className="neg small" role="alert">{error}</span>}
    </div>
  );
}

// Trading réel : capital, position en cours (avec vente à la demande) et derniers trades.
function Real({ real, now, onDone }) {
  if (!real || (!real.ready && !real.recent.length)) return null;
  const m = real.money;
  const label = { pending: 'achat à venir', buying: 'achat envoyé', open: 'en position', selling: 'vente en cours', out: 'vendu sur silence, rachat possible', rebuying: 'rachat envoyé' };
  return (
    <section className="card real">
      <h2>Trading réel <span className={real.on ? 'live' : 'muted'}>● {real.on ? 'actif' : 'arrêté (/reel_on sur Telegram)'}</span></h2>
      <div className="tiles small">
        <Tile label="Capital en jeu" value={`${m.capital.toFixed(4)} SOL`} sub="mise du prochain trade" />
        <Tile label="Mis de côté" value={`${m.aside.toFixed(4)} SOL`} sub="moitié des gains, plus jouée" />
        <Tile label="Résultat net" value={<span className={m.net >= 0 ? 'pos' : 'neg'}>{sol(m.net)}</span>} sub={`${m.n} trade${m.n > 1 ? 's' : ''}, frais compris`} />
      </div>
      {real.takeProfitPct != null && <Toggle value={real.takeProfitOn} url="/api/takeprofit" fem onDone={onDone}>Vente automatique à <b>+{real.takeProfitPct} %</b></Toggle>}
      {real.reentryMax != null && <Toggle value={real.reentryOn} url="/api/reentry" onDone={onDone}>Rachat si la flotte reprend après une vente sur silence (<b>{real.reentryMax} fois</b> au plus)</Toggle>}
      <div className="open-grid">
        {real.open.map((t) => (
          <div key={t.id} className="position">
            <div className="pos-head"><span className="strategy">{label[t.status] ?? t.status}</span><code>{short(t.mint)}</code><span className="muted">{t.factory}</span></div>
            {t.openedAt && <><div className="pos-main"><Result v={t.lastPct} big /><span className="muted">token au plus haut {pct(t.peakPct)}</span></div>{t.spark.length > 1 && <Spark values={t.spark} levels={[]} />}</>}
            <div className="pos-foot"><span>{t.stakeSol.toFixed(4)} SOL{t.leftPct < 100 ? ` · ${t.leftPct} % en jeu, ${t.realizedSol.toFixed(4)} SOL encaissés` : ''}</span><span>{t.openedAt ? mins(now - new Date(t.openedAt).getTime()) : ''}</span></div>
            <SellButton t={t} kind="real" onDone={onDone} />
          </div>
        ))}
      </div>
      {!real.open.length && <p className="muted">Aucune position réelle en cours.</p>}
      {real.recent.length > 0 && <div className="table-wrap"><table>
        <thead><tr><th>Vente</th><th>Token</th><th>Usine</th><th className="num">Mise</th><th className="num">Résultat</th><th className="num">SOL</th><th className="num">Délai de vente</th><th>Raison</th></tr></thead>
        <tbody>{real.recent.map((t) => <tr key={t.id}><td>{dateTime(t.closedAt)}</td><td><code>{short(t.mint)}</code></td><td>{t.factory}</td><td className="num">{t.stakeSol.toFixed(3)}</td><td className="num"><Result v={t.pnlPct} /></td><td className="num">{sol(t.pnlSol)}</td><td className="num">{t.sellMs == null ? '–' : `${(t.sellMs / 1000).toFixed(1).replace('.', ',')} s`}</td><td className="reason">{t.exitReason}{t.reentries ? ` · ${t.reentries} rachat${t.reentries > 1 ? 's' : ''}` : ''}</td></tr>)}</tbody>
      </table></div>}
    </section>
  );
}

// Tokens pump.fun des créateurs suivis : papier et réel côte à côte (mise fixe), positions réelles en cours, derniers trades.
const PUMP_MODES = [{ id: 'paper', label: 'Papier', color: 'var(--series-1)' }, { id: 'real', label: 'Réel', color: 'var(--series-2)' }];
const secs = (ms) => (ms == null ? '–' : `${(ms / 1000).toFixed(1).replace('.', ',')} s`);
const fr = (x) => String(x).replace('.', ',');
// Nombre de positions pump réelles simultanées : − / +, appliqué tout de suite (au prochain token).
function MaxOpen({ value, limit, onDone }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = async (n) => {
    setBusy(true); setError(null);
    try {
      const r = await fetch('/api/pump/maxopen', { method: 'POST', headers: { 'content-type': 'application/json', 'x-track-meme': '1' }, body: JSON.stringify({ n }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erreur ${r.status}`);
      onDone?.();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <div className="takeprofit">
      <span>Positions réelles simultanées au plus :</span>
      <span className="stepper">
        <button type="button" className="sell-btn" aria-label="Une position de moins" onClick={() => set(value - 1)} disabled={busy || value <= 1}>−</button>
        <b aria-live="polite">{value}</b>
        <button type="button" className="sell-btn" aria-label="Une position de plus" onClick={() => set(value + 1)} disabled={busy || value >= limit}>+</button>
      </span>
      <span className="muted small">appliqué au prochain token, de 1 à {limit}</span>
      {error && <span className="neg small" role="alert">{error}</span>}
    </div>
  );
}

function Pump() {
  const [days, setDays] = useState('1');
  const [mode, setMode] = useState('all'); // papier et réel, papier seulement ou réel seulement
  const [data, setData] = useState(null);
  const [shown, setShown] = useState(PAGE);
  const [now, setNow] = useState(Date.now());
  const load = useCallback(() => api(`/api/pump?days=${days}`).then(setData).catch(() => {}), [days]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => setShown(PAGE), [days, mode]);
  if (!data?.enabled) return null;
  const C = data.config;
  const modes = PUMP_MODES.filter((m) => mode === 'all' || m.id === mode);
  const by = (id) => data.trades.filter((t) => t.mode === id);
  const trades = mode === 'all' ? data.trades : by(mode);
  const tile = (m) => {
    const list = by(m.id), done = list.filter((t) => !t.failedBuy), x = stats(list), tp = done.filter((t) => t.takeProfit).length;
    return <Tile key={m.id} label={<><i className="dot" style={{ background: m.color }} />{m.label}</>} value={<span className={x.pnl >= 0 ? 'pos' : 'neg'}>{sol(x.pnl, 4)}</span>}
      sub={list.length ? `${done.length} trade${done.length > 1 ? 's' : ''} · ${done.filter((t) => t.pnlSol > 0).length} gagnants (${done.length ? Math.round((100 * done.filter((t) => t.pnlSol > 0).length) / done.length) : 0} %) · ${tp} à ×${fr(C.takeProfitX)} · ${pct(x.stake ? (x.pnl / x.stake) * 100 : 0)} des mises${list.length > done.length ? ` · ${list.length - done.length} achat(s) raté(s)` : ''}` : 'aucun trade sur la période'} />;
  };
  const series = modes.map((m) => {
    const list = by(m.id).sort((a, b) => new Date(a.closedAt) - new Date(b.closedAt));
    let acc = 0;
    const points = list.length ? [{ x: new Date(list[0].createdAt ?? list[0].closedAt).getTime(), y: 0 }] : [];
    for (const t of list) { acc += t.pnlSol ?? 0; points.push({ x: new Date(t.closedAt).getTime(), y: acc, t }); }
    return { name: m.label, color: m.color, step: true, points };
  }).filter((x) => x.points.length);
  const label = { pending: 'achat à venir', buying: 'achat envoyé', open: 'en position', selling: 'vente en cours' };
  const rows = trades.slice(0, shown);
  return (
    <section className="card pump">
      <div className="history-head">
        <h2>Tokens pump.fun · {data.creators.map((c) => <code key={c} title={c}>{c.slice(0, 6)}…</code>)} <span className={data.real.on ? 'live' : 'muted'}>● réel {data.real.on ? `actif, ${data.real.stakeSol} SOL par token` : 'arrêté (/pump_on sur Telegram)'}</span></h2>
        <div className="filters">
          <select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Papier ou réel">
            <option value="all">Papier et réel</option><option value="paper">Papier seulement</option><option value="real">Réel seulement</option>
          </select>
          <select value={days} onChange={(e) => setDays(e.target.value)} aria-label="Période du bilan pump">
            <option value="1">24 h</option><option value="7">7 jours</option><option value="30">30 jours</option><option value="90">90 jours</option>
          </select>
        </div>
      </div>
      <p className="muted small rules">Achat à la création, vente dès que le prix atteint ×{fr(C.takeProfitX)} le prix payé ou après {fr(C.maxHoldSec)} s · mise fixe ({C.stakeSol} SOL en papier), gains non réinvestis · pourboires Sender + Jito ({fr(C.tipLamports / 1e9)} SOL par ordre) déduits, papier compris · papier : prix connu {fr(C.paperLatencyMs / 1000)} s après le signal</p>
      <div className="tiles small">
        {modes.map(tile)}
        <Tile label="Positions réelles en cours" value={data.open.length} sub={`${C.maxOpen} au plus · arrêt après ${C.maxDailyLossSol} SOL de perte sur 24 h`} />
      </div>
      <MaxOpen value={C.maxOpen} limit={C.maxOpenLimit} onDone={load} />
      {data.open.length > 0 && <div className="open-grid">
        {data.open.map((t) => (
          <div key={t.id} className="position">
            <div className="pos-head"><span className="strategy">{label[t.status] ?? t.status}{t.sellFailed ? ' · vente à refaire' : ''}</span><code>{short(t.mint)}</code></div>
            <div className="pos-foot"><span>{t.stakeSol} SOL{t.buyMs != null ? ` · achat passé en ${secs(t.buyMs)}` : ''}</span><span>{t.openedAt ? secs(now - new Date(t.openedAt).getTime()) : ''}</span></div>
            <SellButton t={t} kind="pump" onDone={load} />
          </div>
        ))}
      </div>}
      {series.length > 0 && <>
        <h3>Résultat cumulé (SOL)</h3>
        <LineChart series={series} height={200} endLabels={series.length <= 2} xFmt={(x) => dateTime(x)} yFmt={(y) => `${y >= 0 ? '+' : '−'}${Math.abs(y).toFixed(3)}`}
          tooltip={(h) => <><div className="tt-title">{dateTime(h.x)}</div>{h.rows.map(({ s: x, p }) => <div key={x.name} className="tt-row"><i style={{ background: x.color }} />{x.name}<b>{sol(p.y, 4)}</b></div>)}</>} />
        <div className="legend">{series.map((x) => <span key={x.name}><i style={{ background: x.color }} />{x.name}</span>)}</div>
      </>}
      <div className="table-wrap"><table>
        <thead><tr><th>Vente</th><th>Token</th><th>Mode</th><th className="num">Résultat</th><th className="num">SOL</th><th className="num">Achat</th><th className="num">Gardé</th><th>Raison</th></tr></thead>
        <tbody>
          {rows.map((t) => <tr key={t.id}>
            <td>{dateTime(t.closedAt)}</td>
            <td><a href={`https://pump.fun/coin/${t.mint}`} target="_blank" rel="noreferrer"><code>{short(t.mint)}</code></a></td>
            <td><i className="dot" style={{ background: t.mode === 'real' ? 'var(--series-2)' : 'var(--series-1)' }} />{t.mode === 'real' ? 'Réel' : 'Papier'}</td>
            <td className="num"><Result v={t.pnlPct} /></td>
            <td className="num">{sol(t.pnlSol)}</td>
            <td className="num">{secs(t.mode === 'real' ? t.buyMs : t.entryDelayMs)}</td>
            <td className="num">{secs(t.holdMs)}</td>
            <td className="reason">{t.exitReason}</td>
          </tr>)}
          {!rows.length && <tr><td colSpan="8" className="muted">Aucun trade terminé sur cette période.</td></tr>}
        </tbody>
      </table></div>
      {trades.length > 0 && <div className="more">
        <span className="muted small">{rows.length} trade{rows.length > 1 ? 's' : ''} affiché{rows.length > 1 ? 's' : ''} sur {trades.length}</span>
        {trades.length > shown && <button type="button" className="sell-btn" onClick={() => setShown((n) => n + PAGE)}>{`Voir ${PAGE} trades de plus`}</button>}
      </div>}
    </section>
  );
}

// Résultat d'un trade : icône + signe + couleur d'état (jamais la couleur seule).
function Result({ v, big }) {
  if (v == null) return <span className="muted">–</span>;
  const good = v > 0;
  return <span className={`result ${good ? 'good' : 'bad'} ${big ? 'big' : ''}`}><span aria-hidden>{good ? '▲' : '▼'}</span>{pct(v)}</span>;
}

function Tile({ label, value, sub }) {
  return <div className="tile"><div className="tile-label">{label}</div><div className="tile-value">{value}</div>{sub && <div className="tile-sub">{sub}</div>}</div>;
}

function stats(trades) {
  const n = trades.length, wins = trades.filter((t) => t.pnlSol > 0).length;
  const pnl = trades.reduce((a, t) => a + (t.pnlSol ?? 0), 0);
  const stake = trades.reduce((a, t) => a + (t.stakeSol ?? 0), 0);
  const rugs = trades.filter((t) => t.rug).length;
  return { n, wins, pnl, stake, rugs, rate: n ? (wins / n) * 100 : 0 };
}

function Summary({ trades, config, open }) {
  const variants = config?.variants ?? [];
  const all = stats(trades);
  return (
    <section className="tiles">
      <Tile label="Résultat total" value={<span className={all.pnl >= 0 ? 'pos' : 'neg'}>{sol(all.pnl, 3)}</span>} sub={`${all.n} trades · ${pct(all.stake ? (all.pnl / all.stake) * 100 : 0)} des mises`} />
      {variants.map((v) => {
        const x = stats(trades.filter((t) => t.variant === v.id));
        return <Tile key={v.id} label={<><i className="dot" style={{ background: vcolor(v.id) }} />{v.label}</>} value={<span className={x.pnl >= 0 ? 'pos' : 'neg'}>{sol(x.pnl, 3)}</span>} sub={`${x.n} trades · ${x.wins} gagnants (${x.rate.toFixed(0)} %) · ${x.rugs} rug${x.rugs > 1 ? 's' : ''}`} />;
      })}
      <Tile label="Positions en cours" value={open.length} sub={config ? `mise ${config.stakeSol} SOL par variante` : ''} />
    </section>
  );
}

function Cumulative({ trades, variants }) {
  const series = variants.map((v) => {
    const list = trades.filter((t) => t.variant === v.id).sort((a, b) => new Date(a.closedAt) - new Date(b.closedAt));
    let acc = 0;
    const points = list.length ? [{ x: new Date(list[0].openedAt ?? list[0].closedAt).getTime(), y: 0 }] : [];
    for (const t of list) { acc += t.pnlSol; points.push({ x: new Date(t.closedAt).getTime(), y: acc, t }); }
    return { name: v.label, color: vcolor(v.id), step: true, points };
  }).filter((s) => s.points.length);
  return (
    <section className="card">
      <h2>Résultat cumulé par variante (SOL)</h2>
      <LineChart series={series} height={260} endLabels={series.length <= 4} xFmt={(x) => dateTime(x)} yFmt={(y) => `${y >= 0 ? '+' : '−'}${Math.abs(y).toFixed(2)}`}
        refs={[]} tooltip={(h) => <>
          <div className="tt-title">{dateTime(h.x)}</div>
          {h.rows.map(({ s, p }) => <div key={s.name} className="tt-row"><i style={{ background: s.color }} />{s.name}<b>{sol(p.y, 3)}</b></div>)}
        </>} />
      <div className="legend">{series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</div>
    </section>
  );
}

function OpenPositions({ open, now, onSelect, onDone }) {
  return (
    <section className="card">
      <h2>Positions en cours <span className="live" aria-label="mise à jour en direct">● direct</span></h2>
      {!open.length && <p className="muted">Aucune position ouverte. Une position s'ouvre après la graduation d'un token des usines {[...new Set([...VARS.values()].flatMap((v) => v.factories ?? []))].join(', ')}.</p>}
      <div className="open-grid">
        {open.map((t) => (
          <div key={t.id} className="position clickable" role="button" tabIndex={0} onClick={() => onSelect(t.id)} onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && onSelect(t.id)}>
            <div className="pos-head">
              <span className="strategy"><i className="dot" style={{ background: vcolor(t.variant) }} />{t.label ?? vlabel(t.variant)}</span>
              <code>{short(t.mint)}</code>
              <span className="muted">{t.factory}</span>
            </div>
            {t.status === 'pending' ? <p className="muted">Achat en attente du prochain relevé…</p> : <>
              <div className="pos-main"><Result v={t.lastPct} big /><span className="muted">token au plus haut {pct(t.peakPct)}</span></div>
              <Spark values={t.spark} levels={levels(rulesOf(t), t.peakPct).map((l) => l.y)} />
              <div className="pos-foot"><span>{t.status === 'closing' ? 'vente en cours…' : t.status === 'out' ? `vendu sur silence, rachat si la flotte reprend (${(t.reentries ?? 0) + 1}/${t.reentryMax ?? 2})` : t.phase ?? ''}{t.leftPct < 100 ? ` · ${t.leftPct} % en jeu, ${t.realizedSol.toFixed(3)} SOL encaissés` : ''}</span><span>{mins(now - new Date(t.openedAt).getTime())}</span></div>
            </>}
            <SellButton t={t} kind="paper" onDone={onDone} />
          </div>
        ))}
      </div>
    </section>
  );
}

function History({ trades, rows, more, loading, onMore, onSelect, filters, setFilters, factories, variants }) {
  const set = (k) => (e) => setFilters({ ...filters, [k]: e.target.value });
  const shown = trades.filter((t) => (filters.variant === 'all' || t.variant === filters.variant) && (filters.factory === 'all' || t.factory === filters.factory));
  const x = stats(shown);
  return (
    <section className="card">
      <div className="history-head">
        <h2>Historique</h2>
        <div className="filters">
          <select value={filters.days} onChange={set('days')} aria-label="Période">
            <option value="1">24 h</option><option value="7">7 jours</option><option value="30">30 jours</option><option value="90">90 jours</option>
          </select>
          <select value={filters.variant} onChange={set('variant')} aria-label="Variante">
            <option value="all">Toutes les variantes</option>{variants.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
          </select>
          <select value={filters.factory} onChange={set('factory')} aria-label="Usine">
            <option value="all">Toutes les usines</option>{factories.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        </div>
      </div>
      <p className="muted small">{x.n} trades · {x.wins} gagnants ({x.rate.toFixed(0)} %) · {x.rugs} rugs · <b className={x.pnl >= 0 ? 'pos' : 'neg'}>{sol(x.pnl, 3)}</b></p>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Vente</th><th>Token</th><th>Usine</th><th>Variante</th><th className="num">Résultat</th><th className="num">SOL</th><th className="num">Token au plus haut</th><th className="num">Durée</th><th>Raison</th></tr></thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} onClick={() => onSelect(t.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onSelect(t.id)}>
                <td>{dateTime(t.closedAt)}</td>
                <td><code>{short(t.mint)}</code></td>
                <td>{t.factory}</td>
                <td><i className="dot" style={{ background: vcolor(t.variant) }} />{vlabel(t.variant)}</td>
                <td className="num"><Result v={t.pnlPct} /></td>
                <td className="num">{sol(t.pnlSol)}</td>
                <td className="num">{pct(t.peakPct)}</td>
                <td className="num">{t.holdMin?.toFixed(1)} min</td>
                <td className="reason">{t.exitReason}</td>
              </tr>
            ))}
            {!rows.length && !loading && <tr><td colSpan="9" className="muted">Aucun trade terminé sur cette période.</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > 0 && <div className="more">
        <span className="muted small" aria-live="polite">{rows.length} trade{rows.length > 1 ? 's' : ''} affiché{rows.length > 1 ? 's' : ''} sur {Math.max(x.n, rows.length)}</span>
        {more && <button type="button" className="sell-btn" onClick={onMore} disabled={loading}>{loading ? 'Chargement…' : `Voir ${PAGE} trades de plus`}</button>}
      </div>}
    </section>
  );
}

function Detail({ id, onClose, live, onDone }) {
  const [t, setT] = useState(null);
  useEffect(() => {
    let stop = false;
    const load = () => api(`/api/trade/${encodeURIComponent(id)}`).then((x) => !stop && setT(x)).catch(() => {});
    load();
    const timer = live ? setInterval(load, 2000) : null;
    return () => { stop = true; clearInterval(timer); };
  }, [id, live]);
  useEffect(() => { const k = (e) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  const start = t?.openedAt ? new Date(t.openedAt).getTime() : 0;
  const pts = (t?.series ?? []).map((p) => ({ x: (p.t - start) / 60000, y: p.p, ph: p.ph }));
  // Zones « pool final » (après la graduation) en fond.
  const bands = [];
  for (let i = 0; i < pts.length; i++) if (pts[i].ph === 'f' && (i === 0 || pts[i - 1].ph !== 'f')) { let j = i; while (j + 1 < pts.length && pts[j + 1].ph !== 'c') j++; bands.push({ from: pts[i].x, to: pts[j].x }); }
  const last = pts.at(-1);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Détail du trade">
        <button className="close" onClick={onClose} aria-label="Fermer">×</button>
        {!t ? <p className="muted">Chargement…</p> : <>
          <h2><i className="dot" style={{ background: vcolor(t.variant) }} />{vlabel(t.variant)} · usine {t.factory}</h2>
          <p className="muted small rules">Entrée à la {t.strategy === 'creation' ? 'création (sur la courbe)' : 'graduation (pool final)'} · {rulesText(rulesOf(t))}</p>
          <p className="mint"><code>{t.mint}</code> <a href={`https://dexscreener.com/solana/${t.mint}`} target="_blank" rel="noreferrer">DexScreener ↗</a> <a href={`https://solscan.io/token/${t.mint}`} target="_blank" rel="noreferrer">Solscan ↗</a></p>
          <div className="tiles small">
            <Tile label={t.status === 'closed' ? 'Résultat' : 'Valeur actuelle'} value={<Result v={t.status === 'closed' ? t.pnlPct : t.lastPct} big />} sub={t.status === 'closed' ? sol(t.pnlSol) : t.status} />
            <Tile label="Token au plus haut" value={pct(t.peakPct)} sub="position entière, frais compris" />
            <Tile label="Achat" value={t.openedAt ? time(t.openedAt) : '–'} sub={t.entryPhase ?? ''} />
            <Tile label={t.status === 'closed' ? 'Durée' : 'Depuis'} value={t.status === 'closed' ? `${t.holdMin?.toFixed(1)} min` : t.openedAt ? mins(Date.now() - start) : '–'} sub={t.exitReason ?? ''} />
          </div>
          {t.status !== 'closed' && t.status !== 'cancelled' && <p><SellButton t={t} kind="paper" onDone={onDone} /></p>}
          <h3>Hausse du token pour la position entière achetée, en % de la mise (frais et impact de prix compris). Les paliers et le suiveur se déclenchent sur cette courbe ; le résultat réel tient compte des ventes partielles.</h3>
          <LineChart series={[{ name: 'position', color: vcolor(t.variant), points: pts }]} height={280} endLabels={false}
            xFmt={(x) => `${x.toFixed(1)} min`} yFmt={(y) => pct(y, 0)} bands={bands}
            refs={levels(rulesOf(t), t.peakPct)}
            markers={[...(t.sells ?? []).map((x) => { const near = pts.reduce((b, p) => (Math.abs(p.x - (x.t - start) / 60000) < Math.abs(b.x - (x.t - start) / 60000) ? p : b), pts[0]); return near && { x: near.x, y: near.y, color: 'var(--good)' }; }).filter(Boolean), ...(last && t.status === 'closed' ? [{ x: last.x, y: last.y, color: last.y > 0 ? 'var(--good)' : 'var(--critical)' }] : [])]}
            tooltip={(h) => { const p = h.rows[0].p; return <><div className="tt-title">{p.x.toFixed(2)} min après l'achat</div><div className="tt-row">{p.ph === 'c' ? 'sur la courbe' : p.ph === 'f' ? 'pool final' : 'vente'}<b>{pct(p.y)}</b></div></>; }} />
          {(t.sells ?? []).length > 0 && <p className="muted small">Ventes partielles (points verts) : {t.sells.map((x) => `${Math.round(x.frac * 100)} % au palier ${x.label} (${x.sol.toFixed(4)} SOL)`).join(' · ')}</p>}
          {t.silence && <p className="muted small">Signal : {(t.silence.quietMs / 1000).toFixed(1)} s sans échange. {t.silence.resumed ? 'Les échanges ont repris ensuite : faux signal.' : t.silence.leadMs != null ? `La liquidité a été retirée ${(t.silence.leadMs / 1000).toFixed(1)} s après le signal.` : 'Retrait pas vu pendant l\'écoute.'}</p>}
          {bands.length > 0 && <p className="muted small"><span className="band-key" /> zone grisée : pool final (après la graduation)</p>}
        </>}
      </div>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [selected, setSelected] = useState(null);
  const [filters, setFiltersRaw] = useState({ days: '7', variant: 'all', factory: 'all' });
  const [limit, setLimit] = useState(PAGE);
  const [page, setPage] = useState({ trades: [], more: false });
  const [loading, setLoading] = useState(true);
  const setFilters = (f) => { setFiltersRaw(f); setLimit(PAGE); }; // nouveau filtre : on repart des 20 derniers
  const last = useRef(0);

  const loadState = useCallback(() => api('/api/state').then((s) => { setVariants(s.config?.variants); setState(s); setError(null); }).catch((e) => setError(e.message)), []);
  const loadHistory = useCallback(() => api(`/api/history?days=${filters.days}`).then((h) => setHistory(h.trades)).catch((e) => setError(e.message)), [filters.days]);
  // Lignes affichées ; une réponse en retard (ancien filtre) est ignorée.
  const loadPage = useCallback(() => {
    const n = ++last.current;
    return api(`/api/trades?${new URLSearchParams({ ...filters, limit })}`).then((p) => { if (n === last.current) setPage(p); }).catch((e) => setError(e.message)).finally(() => { if (n === last.current) setLoading(false); });
  }, [filters, limit]);
  useEffect(() => { setLoading(true); loadPage(); const t = setInterval(loadPage, 15000); return () => clearInterval(t); }, [loadPage]);
  useEffect(() => { loadState(); const t = setInterval(loadState, 2000); return () => clearInterval(t); }, [loadState]);
  useEffect(() => { loadHistory(); const t = setInterval(loadHistory, 15000); return () => clearInterval(t); }, [loadHistory]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  // Une position qui disparaît des positions en cours vient d'être vendue : recharger l'historique.
  const openIds = (state?.open ?? []).map((t) => t.id).join();
  useEffect(() => { loadHistory(); loadPage(); }, [openIds]); // eslint-disable-line

  const factories = useMemo(() => [...new Set(history.map((t) => t.factory))].sort(), [history]);
  const open = state?.open ?? [];
  const isOpen = open.some((t) => t.id === selected);

  return (
    <div className="app">
      <header>
        <h1>Paper trading · usines à tokens</h1>
        <span className="muted small">Positions simulées sur les prix on-chain{state?.real?.ready ? ', et trading réel' : ', sans argent'}{error ? <b className="neg"> · connexion perdue ({error})</b> : ''}</span>
      </header>
      <Summary trades={history} config={state?.config} open={open} />
      {state && <Real real={state.real} now={now} onDone={loadState} />}
      <Pump />
      {state && <OpenPositions open={open} now={now} onSelect={setSelected} onDone={loadState} />}
      <Cumulative trades={history} variants={state?.config?.variants ?? []} />
      <History trades={history} rows={page.trades} more={page.more} loading={loading} onMore={() => setLimit((n) => n + PAGE)} onSelect={setSelected} filters={filters} setFilters={setFilters} factories={factories} variants={state?.config?.variants ?? []} />
      {selected && <Detail id={selected} live={isOpen} onDone={loadState} onClose={() => setSelected(null)} />}
    </div>
  );
}
