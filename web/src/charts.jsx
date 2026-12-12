import { useEffect, useRef, useState } from 'react';

// Largeur du conteneur, pour des graphiques qui suivent la taille de la page.
function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const niceStep = (span, n) => {
  const raw = span / n, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
};
const ticks = (lo, hi, n) => {
  const s = niceStep(hi - lo || 1, n), out = [];
  for (let v = Math.ceil(lo / s) * s; v <= hi + 1e-9; v += s) out.push(+v.toFixed(10));
  return out;
};

// Graphique en lignes : un seul axe, réticule et infobulle au survol, lignes de référence étiquetées,
// étiquettes directes en bout de ligne. series : [{ name, color, step, points: [{ x, y, ...extra }] }].
export function LineChart({ series, height = 240, xFmt, yFmt, refs = [], bands = [], tooltip, yMin, yMax, endLabels = true, markers = [] }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const all = series.flatMap((s) => s.points);
  if (!all.length) return <div ref={ref} className="chart-empty" style={{ height }}>Pas encore de données</div>;
  const M = { t: 12, r: endLabels ? 92 : 16, b: 26, l: 52 };
  const W = width - M.l - M.r, H = height - M.t - M.b;
  const xs = all.map((p) => p.x);
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x1 === x0) x1 = x0 + 1;
  const ys = [...all.map((p) => p.y), ...refs.map((r) => r.y)];
  let y0 = Math.min(yMin ?? Infinity, ...ys), y1 = Math.max(yMax ?? -Infinity, ...ys);
  const pad = (y1 - y0 || 1) * 0.08; y0 -= pad; y1 += pad;
  const X = (x) => M.l + ((x - x0) / (x1 - x0)) * W;
  const Y = (y) => M.t + (1 - (y - y0) / (y1 - y0)) * H;
  const path = (s) => s.points.map((p, i) => {
    if (i === 0) return `M${X(p.x)},${Y(p.y)}`;
    return s.step ? `H${X(p.x)}V${Y(p.y)}` : `L${X(p.x)},${Y(p.y)}`;
  }).join('');
  const yt = ticks(y0, y1, 4), xt = ticks(x0, x1, Math.max(2, Math.floor(W / 110)));

  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const x = x0 + ((px - M.l) / W) * (x1 - x0);
    const rows = series.map((s) => {
      let best = null;
      if (s.step) { for (const p of s.points) { if (p.x <= x) best = p; else break; } }
      else for (const p of s.points) if (!best || Math.abs(p.x - x) < Math.abs(best.x - x)) best = p;
      return best && { s, p: best };
    }).filter(Boolean);
    if (!rows.length) return setHover(null);
    const hx = series.some((s) => s.step) ? x : rows[0].p.x;
    setHover({ x: Math.min(x1, Math.max(x0, hx)), rows });
  };

  // Étiquettes de fin : écartées verticalement pour ne pas se chevaucher.
  const ends = endLabels ? series.filter((s) => s.points.length).map((s) => { const p = s.points.at(-1); return { s, y: Y(p.y), v: p.y }; }).sort((a, b) => a.y - b.y) : [];
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 30) ends[i].y = ends[i - 1].y + 30;

  return (
    <div ref={ref} className="chart" style={{ height }}>
      <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img">
        {bands.map((b, i) => <rect key={i} x={X(Math.max(x0, b.from))} width={Math.max(0, X(Math.min(x1, b.to)) - X(Math.max(x0, b.from)))} y={M.t} height={H} className="band" />)}
        {yt.map((v) => <g key={v}><line x1={M.l} x2={M.l + W} y1={Y(v)} y2={Y(v)} className={v === 0 ? 'axis' : 'grid'} /><text x={M.l - 8} y={Y(v)} dy="0.32em" textAnchor="end" className="tick">{yFmt(v)}</text></g>)}
        {xt.map((v) => <text key={v} x={X(v)} y={height - 6} textAnchor="middle" className="tick">{xFmt(v)}</text>)}
        {refs.map((r) => <g key={r.label}><line x1={M.l} x2={M.l + W} y1={Y(r.y)} y2={Y(r.y)} className={`ref ref-${r.kind}`} /><text x={M.l + W - 4} y={Y(r.y) - 5} textAnchor="end" className="ref-label">{r.label}</text></g>)}
        {series.map((s) => <path key={s.name} d={path(s)} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" />)}
        {markers.map((m, i) => <circle key={i} cx={X(m.x)} cy={Y(m.y)} r="5" fill={m.color} stroke="var(--surface)" strokeWidth="2" />)}
        {ends.map(({ s, y, v }) => <text key={s.name} x={M.l + W + 8} y={y} dy="0.32em" className="end-label"><tspan className="end-name">{s.name}</tspan><tspan x={M.l + W + 8} dy="1.2em">{yFmt(v)}</tspan></text>)}
        {hover && <g pointerEvents="none">
          <line x1={X(hover.x)} x2={X(hover.x)} y1={M.t} y2={M.t + H} className="crosshair" />
          {hover.rows.map(({ s, p }) => <circle key={s.name} cx={X(p.x)} cy={Y(p.y)} r="4.5" fill={s.color} stroke="var(--surface)" strokeWidth="2" />)}
        </g>}
      </svg>
      {hover && <div className="tooltip" style={{ left: Math.min(width - 190, X(hover.x) + 12), top: 8 }}>
        {tooltip ? tooltip(hover) : <>
          <div className="tt-title">{xFmt(hover.x)}</div>
          {hover.rows.map(({ s, p }) => <div key={s.name} className="tt-row"><i style={{ background: s.color }} />{s.name}<b>{yFmt(p.y)}</b></div>)}
        </>}
      </div>}
    </div>
  );
}

// Mini-courbe d'une position en cours, avec ses paliers (les deux premiers fixent l'échelle).
export function Spark({ values, levels = [], width = 220, height = 54 }) {
  if (!values?.length) return <svg width={width} height={height} />;
  const lo = Math.min(0, ...values) - 2, hi = Math.max(...levels.slice(0, 2), ...values) + 2;
  const X = (i) => (values.length < 2 ? width : (i / (values.length - 1)) * width);
  const Y = (v) => 3 + (1 - (v - lo) / (hi - lo)) * (height - 6);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${X(i)},${Y(v)}`).join('');
  return (
    <svg width={width} height={height} className="spark">
      {levels.filter((l) => l <= hi).map((l) => <line key={l} x1="0" x2={width} y1={Y(l)} y2={Y(l)} className={`ref ${l >= 0 ? 'ref-good' : 'ref-critical'}`} />)}
      <line x1="0" x2={width} y1={Y(0)} y2={Y(0)} className="axis" />
      <path d={d} fill="none" stroke="var(--series-1)" strokeWidth="2" strokeLinejoin="round" />
      <circle cx={X(values.length - 1)} cy={Y(values.at(-1))} r="4" fill="var(--series-1)" stroke="var(--surface)" strokeWidth="2" />
    </svg>
  );
}
