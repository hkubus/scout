/**
 * Hand-written SVG charts in Scout's style: three gridlines and no axis lines, 10 px muted labels,
 * first / middle / last dates under a time series, a --blue-soft band behind a 3 px --blue median.
 * The maths lives in charts/scale.ts (unit tested); this file only measures and draws.
 *
 * Every chart is one tab stop: arrow keys move through the points, Home / End jump, Escape
 * leaves, and the point under the pointer or cursor shows an HTML tooltip and is read out by a
 * polite live region. A Chart · Table toggle on the card (SectionCard) gives the same numbers as
 * a table.
 */
// Copied from olxdemon 5c16dd4 packages/web/client/components/charts.tsx; keep in sync until olxdemon is retired.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { compactPln, linePath, bandPath, barLayout, linearScale, logScale, paddedExtent, pointAt, pointXs, seriesClass, slotAt, subcatOf, SUBCAT_TAG, labelAnchors, thinLabels, threeTicks, xLabelIndices, compact } from "./scale";
import { LOW_SAMPLE } from "./format";

// --- frame --------------------------------------------------------------------------------

/** Live width of an element (ResizeObserver), so charts draw in real pixels. */
export function useWidth<T extends HTMLElement>(fallback = 640): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

export const CHART_MARGIN = { top: 10, right: 10, bottom: 24, left: 50 };
const M = CHART_MARGIN;

type Active = { i: number; via: "pointer" | "key" } | null;

/**
 * Shared interaction: one focusable wrapper, pointer → nearest index, arrows → next index, and a
 * tooltip positioned in the wrapper's pixel space.
 */
export function useChartCursor(n: number, toIndex: (px: number, plotW: number, py?: number, plotH?: number) => number, margin = M) {
  const [active, setActive] = useState<Active>(null);
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left - margin.left;
    const py = e.clientY - rect.top - margin.top;
    const plotW = rect.width - margin.left - margin.right;
    const plotH = rect.height - margin.top - margin.bottom;
    if (px < -8 || px > plotW + 8) return setActive((prev) => (prev === null ? prev : null));
    const i = toIndex(px, plotW, py, plotH);
    if (i >= 0) setActive((prev) => (prev?.i === i && prev.via === "pointer" ? prev : { i, via: "pointer" }));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!n) return;
    const cur = active?.i ?? -1;
    const map: Record<string, number> = { ArrowRight: cur + 1, ArrowDown: cur + 1, ArrowLeft: cur < 0 ? n - 1 : cur - 1, ArrowUp: cur < 0 ? n - 1 : cur - 1, Home: 0, End: n - 1 };
    if (e.key === "Escape") {
      // Clearing the point is this Escape's job; a drawer around the chart stays open.
      if (active) {
        e.preventDefault();
        setActive(null);
      }
      return;
    }
    if (!(e.key in map)) return;
    e.preventDefault();
    setActive({ i: Math.max(0, Math.min(n - 1, map[e.key]!)), via: "key" });
  };
  return { active, setActive, onPointerMove, onPointerLeave: () => setActive(null), onKeyDown, onBlur: () => setActive(null) };
}

export function ChartShell({
  label,
  height,
  children,
  tip,
  tipX,
  tipY,
  announce,
  cursor,
  wrapRef,
}: {
  label: string;
  height: number;
  children: ReactNode;
  tip: ReactNode;
  tipX: number;
  tipY: number;
  announce: string;
  cursor: ReturnType<typeof useChartCursor>;
  wrapRef: React.RefObject<HTMLDivElement | null>;
}) {
  const id = useId();
  return (
    <div
      ref={wrapRef}
      className="chart"
      style={{ height }}
      tabIndex={0}
      role="group"
      aria-roledescription="chart"
      aria-label={`${label}. Use the arrow keys to read the values.`}
      aria-describedby={id}
      onPointerMove={cursor.onPointerMove}
      onPointerLeave={cursor.onPointerLeave}
      onKeyDown={cursor.onKeyDown}
      onBlur={cursor.onBlur}
    >
      {children}
      {tip && (
        <div className={`tip${tipY < 60 ? " tip--below" : ""}`} style={{ left: tipX, top: tipY }} aria-hidden="true">
          {tip}
        </div>
      )}
      <span id={id} className="sr-only" aria-live="polite">
        {announce}
      </span>
    </div>
  );
}

/** Clamp a tooltip's anchor so a 200 px box stays inside the chart. */
export const tipLeft = (x: number, width: number) => Math.max(90, Math.min(width - 90, x));

export function YGrid({ ticks, y, width, format, left = M.left, right = M.right }: { ticks: number[]; y: (v: number) => number; width: number; format: (n: number) => string; left?: number; right?: number }) {
  return (
    <g>
      {ticks.map((t) => (
        <g key={t}>
          <line className="analytics-grid-line" x1={left} x2={width - right} y1={y(t)} y2={y(t)} />
          <text className="analytics-axis-label" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10}>
            {format(t)}
          </text>
        </g>
      ))}
    </g>
  );
}

export function XLabels({ labels, xs, height, all }: { labels: string[]; xs: number[]; height: number; all?: boolean }) {
  const idx = all ? labels.map((_, i) => i) : xLabelIndices(labels.length);
  const last = labels.length - 1;
  return (
    <g>
      {idx.map((i) => (
        <text
          key={i}
          className="analytics-axis-label"
          x={xs[i]}
          y={height - 6}
          fontSize={10}
          textAnchor={all || last === 0 ? "middle" : i === 0 ? "start" : i === last ? "end" : "middle"}
        >
          {labels[i]}
        </text>
      ))}
    </g>
  );
}

// --- trend: band + median (+ optional second series and reference) ----------------------

export type TrendPoint = { key: string; label: string; median: number | null; low?: number | null; high?: number | null; second?: number | null; tip?: ReactNode; say?: string };

/**
 * Time series of a median with its middle-50% band. `second` draws a second series in orange
 * (probable-sale prices next to asking prices); `reference` a dashed orange line.
 */
export function TrendChart({
  points,
  height = 220,
  format,
  label,
  reference,
  secondDashed,
}: {
  points: TrendPoint[];
  height?: number;
  format: (n: number) => string;
  label: string;
  reference?: number | null;
  secondDashed?: boolean;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = points.length;
  const cursor = useChartCursor(n, (px, w) => pointAt(px, w, n));
  const g = useMemo(() => {
    const values = points.flatMap((p) => [p.median, p.low, p.high, p.second]);
    if (reference !== null && reference !== undefined) values.push(reference);
    const { domain, ticks } = threeTicks(paddedExtent(values, { pad: 0.04 }));
    const y = linearScale(domain, [height - M.bottom, M.top]);
    const xs = pointXs(n, M.left + 4, width - M.right - 4);
    const py = (v: number | null | undefined) => (v === null || v === undefined ? null : y(v));
    return {
      ticks,
      y,
      xs,
      band: bandPath(xs, points.map((p) => py(p.low)), points.map((p) => py(p.high))),
      median: linePath(xs, points.map((p) => py(p.median))),
      second: linePath(xs, points.map((p) => py(p.second))),
    };
  }, [points, reference, width, height, n]);
  const a = cursor.active ? points[cursor.active.i] : undefined;
  const ax = cursor.active ? g.xs[cursor.active.i]! : 0;
  const ay = a ? g.y(a.median ?? a.second ?? a.high ?? 0) : 0;
  return (
    <ChartShell
      wrapRef={ref}
      label={label}
      height={height}
      cursor={cursor}
      tip={a && (a.tip ?? `${a.label} · ${a.median === null ? "—" : format(a.median)}`)}
      tipX={tipLeft(ax, width)}
      tipY={ay}
      announce={a ? (a.say ?? `${a.label}: ${a.median === null ? "no data" : format(a.median)}`) : ""}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        <YGrid ticks={g.ticks} y={g.y} width={width} format={format} />
        {g.band && <path className="analytics-band" d={g.band} />}
        {reference !== null && reference !== undefined && <line className="analytics-reference-line" x1={M.left} x2={width - M.right} y1={g.y(reference)} y2={g.y(reference)} />}
        {g.second && <path className="chart-line chart-line--b" d={g.second} strokeDasharray={secondDashed ? "7 5" : undefined} />}
        <path className="analytics-line" d={g.median} />
        {n <= 45 &&
          points.map((p, i) =>
            p.median === null ? null : <circle key={p.key} className="analytics-point" cx={g.xs[i]} cy={g.y(p.median)} r={3.5} />,
          )}
        {cursor.active && (
          <>
            <line className="chart-cursor" x1={ax} x2={ax} y1={M.top} y2={height - M.bottom} />
            {a?.median !== null && a?.median !== undefined && <circle className="chart-dot" cx={ax} cy={g.y(a.median)} r={5} />}
            {a?.second !== null && a?.second !== undefined && <circle className="chart-dot chart-dot--b" cx={ax} cy={g.y(a.second)} r={5} />}
          </>
        )}
        <XLabels labels={points.map((p) => p.label)} xs={g.xs} height={height} />
      </svg>
    </ChartShell>
  );
}

// --- line (one or two plain series) -------------------------------------------------------

export type LinePoint = { key: string; label: string; value: number | null; tip?: ReactNode; say?: string };

export function LineChart({ points, height = 220, format, label, zero }: { points: LinePoint[]; height?: number; format: (n: number) => string; label: string; zero?: boolean }) {
  return <TrendChart points={points.map((p) => ({ key: p.key, label: p.label, median: p.value, tip: p.tip, say: p.say }))} height={height} format={format} label={label} reference={zero ? 0 : null} />;
}

// --- bars ---------------------------------------------------------------------------------

export type BarDatum = { key: string; label: string; value: number; second?: number; tip?: ReactNode; say?: string; muted?: boolean; series?: string };

/**
 * Vertical bars from zero. `second` makes grouped pairs (new listings and probable sales per day: blue and orange);
 * `overlay` draws a line over the bars (a 7-day average). `labels: "all"` prints every category
 * (age buckets); otherwise first, middle and last.
 */
export function BarChart({
  data,
  height = 220,
  format,
  label,
  overlay,
  labels = "ends",
  empty,
}: {
  data: BarDatum[];
  height?: number;
  format: (n: number) => string;
  label: string;
  overlay?: (number | null)[];
  labels?: "ends" | "all";
  empty?: ReactNode;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = data.length;
  const grouped = data.some((d) => d.second !== undefined);
  const plotW = Math.max(10, width - M.left - M.right);
  const cursor = useChartCursor(n, (px, w) => slotAt(px, w, n));
  const g = useMemo(() => {
    const values = data.flatMap((d) => [d.value, d.second ?? 0]);
    for (const v of overlay ?? []) if (v !== null) values.push(v);
    const { domain, ticks } = threeTicks(paddedExtent(values, { zero: true, pad: 0.02 }));
    const y = linearScale([0, domain[1]], [height - M.bottom, M.top]);
    const lay = barLayout(n, plotW, grouped ? 2 : 1);
    const centers = data.map((_, i) => M.left + lay.center(i));
    return { ticks: ticks[0] === 0 ? ticks : [0, ...ticks.slice(1)], y, lay, centers, overlay: overlay ? linePath(centers, overlay.map((v) => (v === null ? null : y(v)))) : "" };
  }, [data, overlay, height, n, plotW, grouped]);
  if (!n || data.every((d) => !d.value && !d.second)) return <div className="chart-empty">{empty ?? "Nothing to chart yet."}</div>;
  const a = cursor.active ? data[cursor.active.i] : undefined;
  const ax = cursor.active ? g.centers[cursor.active.i]! : 0;
  const top = a ? g.y(Math.max(a.value, a.second ?? 0)) : 0;
  const base = height - M.bottom;
  const allFit = labels === "all" && n * 44 <= plotW;
  return (
    <ChartShell
      wrapRef={ref}
      label={label}
      height={height}
      cursor={cursor}
      tip={a && (a.tip ?? `${a.label} · ${format(a.value)}`)}
      tipX={tipLeft(ax, width)}
      tipY={top}
      announce={a ? (a.say ?? `${a.label}: ${format(a.value)}`) : ""}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        <YGrid ticks={g.ticks} y={g.y} width={width} format={(v) => compact(v)} />
        <g className={cursor.active ? "chart-bars--dim" : undefined}>
          {data.map((d, i) => {
            const on = cursor.active?.i === i ? " is-active" : "";
            const h1 = Math.max(d.value > 0 ? 1 : 0, base - g.y(d.value));
            return (
              <g key={d.key} className={d.series}>
                <rect className={`chart-bar${d.muted ? " chart-bar--muted" : ""}${on}`} x={M.left + g.lay.x(i, 0)} y={base - h1} width={g.lay.bar} height={h1} rx={Math.min(3, g.lay.bar / 3)} />
                {grouped && (
                  <rect
                    className={`chart-bar chart-bar--b${on}`}
                    x={M.left + g.lay.x(i, 1)}
                    y={base - Math.max((d.second ?? 0) > 0 ? 1 : 0, base - g.y(d.second ?? 0))}
                    width={g.lay.bar}
                    height={Math.max((d.second ?? 0) > 0 ? 1 : 0, base - g.y(d.second ?? 0))}
                    rx={Math.min(3, g.lay.bar / 3)}
                  />
                )}
              </g>
            );
          })}
        </g>
        <line className="chart-baseline" x1={M.left} x2={width - M.right} y1={base} y2={base} />
        {g.overlay && <path className="chart-line chart-line--avg" d={g.overlay} />}
        {labels === "all" && !allFit ? (
          <XLabels labels={data.map((d) => d.label)} xs={g.centers} height={height} />
        ) : (
          <XLabels labels={data.map((d) => d.label)} xs={g.centers} height={height} all={labels === "all"} />
        )}
      </svg>
    </ChartShell>
  );
}

// --- sparkline ----------------------------------------------------------------------------

/** KPI sparkline, 96 × 28, last point marked. Decorative: the tile states the number. */
export function Sparkline({ values, width = 96, height = 28, label }: { values: number[]; width?: number; height?: number; label?: string }) {
  if (values.length < 2) return null;
  const [lo, hi] = paddedExtent(values, { pad: 0.1 });
  const y = linearScale([lo, hi], [height - 3, 3]);
  const xs = pointXs(values.length, 2, width - 3);
  return (
    <svg className="spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path className="spark-area" d={`${linePath(xs, values.map(y))} L${xs[xs.length - 1]},${height} L${xs[0]},${height} Z`} />
      <path d={linePath(xs, values.map(y))} />
      <circle cx={xs[xs.length - 1]} cy={y(values[values.length - 1]!)} r={2.5} />
    </svg>
  );
}

// --- horizontal bars ----------------------------------------------------------------------

export function HBars({ rows, format, total, labelWidth = 140, empty }: { rows: { key: string; label: string; value: number; title?: string; tail?: boolean; series?: string }[]; format: (n: number) => string; total?: number; labelWidth?: number; empty?: ReactNode }) {
  if (!rows.length) return <div className="chart-empty">{empty ?? "Nothing to show."}</div>;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <ul className="hbars" style={{ ["--label-w" as string]: `${labelWidth}px` }}>
      {rows.map((r) => (
        <li key={r.key} className={`hbar${r.tail ? " hbar--tail" : ""}${r.series ? ` ${r.series}` : ""}`} title={r.title}>
          <span>{r.label}</span>
          <span className="hbar-track" aria-hidden="true">
            <span style={{ width: `${Math.max(1, (r.value / max) * 100)}%` }} />
          </span>
          <span className="hbar-value">
            {format(r.value)}
            {total ? <small>{Math.round((r.value / total) * 100)}%</small> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

// --- price ladder -------------------------------------------------------------------------

export type LadderRow = { key: string; name: string; href: string; n: number; p25: number | null; median: number | null; p75: number | null; subcat?: string; subcatName?: string };

/**
 * Per product, the p25–p75 band of asking prices and the median dot, on a log scale. Thin rows
 * are dimmed and starred, because a median of two ads is an anecdote.
 */
export function Ladder({ rows, format, showTags = false }: { rows: LadderRow[]; format: (n: number) => string; showTags?: boolean }) {
  const [trackRef, trackWidth] = useWidth<HTMLSpanElement>(480);
  const lows = rows.map((r) => r.p25 ?? r.median).filter((v): v is number => v !== null && v > 0);
  const highs = rows.map((r) => r.p75 ?? r.median).filter((v): v is number => v !== null && v > 0);
  if (!rows.length || !lows.length) return <div className="chart-empty">No priced products for this filter yet.</div>;
  const { ticks, pos } = logScale(Math.min(...lows), Math.max(...highs));
  const x = (v: number) => `${pos(v) * 100}%`;
  const labels = ticks.map(compactPln);
  // Labels near an end are pinned to it (not centred), so thin them with the extents they are drawn with.
  const at = ticks.map(pos);
  const widths = labels.map((l) => l.length * 5.6 + 8);
  const plot = Math.max(120, trackWidth);
  const anchors = labelAnchors(at, widths, plot);
  const kept = thinLabels(at, widths, plot, 6, anchors);
  const lowCount = rows.filter((r) => r.n < LOW_SAMPLE).length;
  return (
    <div className={`ladder${showTags ? " ladder--tagged" : ""}`}>
      <div className="ladder-row ladder-row--axis" aria-hidden="true">
        {showTags && <span />}
        <span />
        <span className="ladder-track" ref={trackRef}>
          {kept.map((i) => (
            <span key={ticks[i]} className={`ladder-tick${anchors[i] === "start" ? " ladder-tick--first" : anchors[i] === "end" ? " ladder-tick--last" : ""}`} style={{ left: x(ticks[i]!) }}>
              {labels[i]}
            </span>
          ))}
        </span>
        <span className="num">Median</span>
        <span className="num ladder-ads">Listings</span>
      </div>
      {rows.map((r) => {
        const slug = r.subcat ?? subcatOf(r.key);
        const low = r.n < LOW_SAMPLE;
        return (
          <a
            key={r.key}
            className={`ladder-row hit ${seriesClass(slug)}${low ? " ladder-row--low" : ""}`}
            href={r.href}
            aria-label={`${r.name}${r.subcatName ? `, ${r.subcatName}` : ""}: median ${r.median === null ? "unknown" : format(r.median)}, middle half ${r.p25 === null ? "—" : format(r.p25)} to ${r.p75 === null ? "—" : format(r.p75)}, ${r.n} listings${low ? ", few listings" : ""}`}
          >
            {showTags && <span className="ladder-tag">{SUBCAT_TAG[slug] ?? slug.slice(0, 5).toUpperCase()}</span>}
            <span className="ladder-name" title={r.name}>
              {r.name}
            </span>
            <span className="ladder-track">
              {ticks.map((t) => (
                <span key={t} className="ladder-grid" style={{ left: x(t) }} />
              ))}
              {r.p25 !== null && r.p75 !== null && <span className="ladder-band" style={{ left: x(r.p25), width: `${(pos(r.p75) - pos(r.p25)) * 100}%` }} />}
              {r.median !== null && <span className="ladder-dot" style={{ left: x(r.median) }} />}
              <span className="tip" style={{ left: x(r.median ?? r.p25 ?? 0) }}>
                <strong>{r.name}</strong>
                <span className="tip-sub">
                  {r.subcatName ?? slug} · {r.n} {r.n === 1 ? "listing" : "listings"}
                </span>
                Median {r.median === null ? "—" : format(r.median)}
                <br />
                Middle half {r.p25 === null ? "—" : format(r.p25)} – {r.p75 === null ? "—" : format(r.p75)}
                {low && <span className="tip-warn">Few listings: a hint, not a price</span>}
              </span>
            </span>
            <span className="ladder-med">{r.median === null ? "—" : format(r.median)}</span>
            <span className="ladder-ads">
              {r.n}
              {low && <span aria-hidden="true">*</span>}
            </span>
          </a>
        );
      })}
      <p className="ladder-caption">
        Asking price, log scale: equal distances are equal ratios. Bar: the middle half of listings (p25–p75). Dot: the median.
        {lowCount > 0 && <> Rows marked * have fewer than {LOW_SAMPLE} listings.</>}
      </p>
    </div>
  );
}

// --- legend, empty, skeleton, deferred ----------------------------------------------------

export function Legend({ items }: { items: { label: ReactNode; shape?: "swatch" | "line" | "band" | "dash" | "dot"; className?: string; color?: string }[] }) {
  return (
    <div className="chart-legend">
      {items.map((it, i) => (
        <span key={i} className={`legend-item${it.shape && it.shape !== "swatch" ? ` legend-item--${it.shape}` : ""} ${it.className ?? ""}`}>
          <i aria-hidden="true" style={it.color ? { background: it.color } : undefined} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

export function ChartEmpty({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="chart-empty">
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

export function ChartSkeleton({ height = 220 }: { height?: number }) {
  return <span className="skel skel-block" style={{ height }} aria-hidden="true" />;
}

/** Render children only once the box nears the viewport (charts below the fold cost nothing). */
export function Deferred({ children, height = 220, margin = "400px" }: { children: ReactNode; height?: number; margin?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (shown) return;
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setShown(true);
          io.disconnect();
        }
      },
      { rootMargin: margin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [shown, margin]);
  return shown ? <>{children}</> : <div ref={ref} style={{ minHeight: height }} aria-hidden="true" />;
}
