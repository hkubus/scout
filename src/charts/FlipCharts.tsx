/**
 * SVG charts for the Flips stats view, built on Scout's shared chart kit
 * (`Charts.tsx`, `scale.ts`, `format.ts`) and CSS tokens.
 *
 * Every chart handles empty, 1-point, flat, and negative-profit data safely
 * with zero SVG NaN or layout overflow.
 */

import { useId, useMemo, type ReactNode } from "react";
import { marketplaceColors } from "../data";
import {
  formatMonthFull,
  formatMonthShort,
  formatPlnCompact,
  formatSignedPln,
  type BreakdownRow,
  type CumulativeProfitPoint,
  type DaysToSellBucket,
  type MonthlyFlipPoint,
  type ProfitBucket,
  type ProfitDaysPoint,
} from "../flipStats";
import type { Marketplace } from "../types";
import {
  BarChart,
  ChartEmpty,
  ChartShell,
  Legend,
  XLabels,
  YGrid,
  tipLeft,
  useChartCursor,
  useWidth,
  type BarDatum,
} from "./Charts";
import { axisDay, count, share, signed, tipDay } from "./format";
import { barLayout, compact, compactPln, linePath, linearScale, paddedExtent, pointAt, pointXs, slotAt, threeTicks, xLabelIndices } from "./scale";

const FLIP_MARGIN = { top: 12, right: 12, bottom: 24, left: 56 };
const HIST_MARGIN = { top: 10, right: 10, bottom: 24, left: 42 };

const clamp = (value: number, lo: number, hi: number) => {
  if (!Number.isFinite(value)) return lo;
  return Math.max(lo, Math.min(hi, value));
};
const round1 = (value: number) => Math.round(value * 10) / 10;

const compactSignedPln = (n: number) => {
  if (!Number.isFinite(n)) return "—";
  if (n === 0) return "0 zł";
  return n < 0 ? `−${compactPln(Math.abs(n))}` : compactPln(n);
};

const channelDotColor = (label: string): string | null =>
  label in marketplaceColors ? marketplaceColors[label as Marketplace] : null;

// --- Cumulative realized profit (area + line) -------------------------------------------

export function CumulativeProfitChart({
  points,
  height = 228,
}: {
  points: CumulativeProfitPoint[];
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const clipId = useId();
  const n = points.length;
  const cursor = useChartCursor(n, (px, w) => pointAt(px, w, n), FLIP_MARGIN);

  const g = useMemo(() => {
    const plotBottom = height - FLIP_MARGIN.bottom;
    const x0 = FLIP_MARGIN.left + 6;
    const x1 = Math.max(x0 + 10, width - FLIP_MARGIN.right - 6);
    const values = points.map((p) => p.cumulativeProfit);
    const { domain, ticks } = threeTicks(paddedExtent([...values, 0], { pad: 0.08 }));
    const y = linearScale(domain, [plotBottom, FLIP_MARGIN.top]);
    const y0 = clamp(y(0), FLIP_MARGIN.top, plotBottom);
    const xs = pointXs(n, x0, x1);
    const ys = points.map((p) => clamp(y(p.cumulativeProfit), FLIP_MARGIN.top, plotBottom));
    const line = linePath(xs, ys);
    const area = n >= 2 && line
      ? `${line} L${round1(xs[n - 1]!)} ${round1(y0)} L${round1(xs[0]!)} ${round1(y0)} Z`
      : "";
    return { ticks, y, y0, xs, ys, line, area, plotBottom };
  }, [points, width, height, n]);

  if (!n) {
    return (
      <ChartEmpty title="No sold flips yet">
        Mark a flip as sold to see your cumulative realized profit curve.
      </ChartEmpty>
    );
  }

  const active = cursor.active ? points[cursor.active.i] : undefined;
  const ax = cursor.active ? g.xs[cursor.active.i]! : 0;
  const ay = cursor.active ? g.ys[cursor.active.i]! : 0;
  const posClip = `${clipId}-pos`;
  const negClip = `${clipId}-neg`;
  const hasNegative = points.some((p) => p.cumulativeProfit < 0);
  const hasPositive = points.some((p) => p.cumulativeProfit > 0);

  return (
    <>
      <ChartShell
        wrapRef={ref}
        label="Cumulative realized profit over time"
        height={height}
        cursor={cursor}
        tip={active && (
          <>
            <strong>{tipDay(active.date)}</strong>
            <div>Total: <b className={active.cumulativeProfit >= 0 ? "result-positive" : "result-negative"}>{formatSignedPln(active.cumulativeProfit)}</b></div>
            <div className="tip-sub">
              Day: {formatSignedPln(active.dayProfit)} · {active.dayCount} {active.dayCount === 1 ? "flip" : "flips"}
            </div>
          </>
        )}
        tipX={tipLeft(ax, width)}
        tipY={ay}
        announce={active ? `${tipDay(active.date)}: cumulative ${formatSignedPln(active.cumulativeProfit)}, day ${formatSignedPln(active.dayProfit)} from ${active.dayCount} sold` : ""}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
          <defs>
            <clipPath id={posClip}>
              <rect x={0} y={0} width={Math.max(1, width)} height={Math.max(0, g.y0)} />
            </clipPath>
            <clipPath id={negClip}>
              <rect x={0} y={g.y0} width={Math.max(1, width)} height={Math.max(0, height - g.y0)} />
            </clipPath>
          </defs>
          <YGrid ticks={g.ticks} y={g.y} width={width} format={compactSignedPln} left={FLIP_MARGIN.left} right={FLIP_MARGIN.right} />
          <line className="chart-zero-line" x1={FLIP_MARGIN.left} x2={width - FLIP_MARGIN.right} y1={g.y0} y2={g.y0} />
          {g.area ? (
            <>
              <path className="flip-area flip-area--pos" d={g.area} clipPath={`url(#${posClip})`} />
              <path className="flip-area flip-area--neg" d={g.area} clipPath={`url(#${negClip})`} />
            </>
          ) : null}
          {n === 1 ? (
            <line
              className={points[0]!.cumulativeProfit >= 0 ? "flip-stem flip-stem--pos" : "flip-stem flip-stem--neg"}
              x1={g.xs[0]}
              x2={g.xs[0]}
              y1={g.y0}
              y2={g.ys[0]}
            />
          ) : (
            <>
              <path className="flip-line flip-line--pos" d={g.line} clipPath={`url(#${posClip})`} />
              <path className="flip-line flip-line--neg" d={g.line} clipPath={`url(#${negClip})`} />
            </>
          )}
          {n <= 45 && points.map((p, i) => (
            <circle
              key={p.date}
              className={p.cumulativeProfit >= 0 ? "flip-point flip-point--pos" : "flip-point flip-point--neg"}
              cx={g.xs[i]}
              cy={g.ys[i]}
              r={n === 1 ? 5 : 3.5}
            />
          ))}
          {cursor.active && active ? (
            <>
              <line className="chart-cursor" x1={ax} x2={ax} y1={FLIP_MARGIN.top} y2={g.plotBottom} />
              <circle
                className={active.cumulativeProfit >= 0 ? "flip-dot flip-dot--pos" : "flip-dot flip-dot--neg"}
                cx={ax}
                cy={ay}
                r={5.5}
              />
            </>
          ) : null}
          <XLabels labels={points.map((p) => axisDay(p.date))} xs={g.xs} height={height} />
        </svg>
      </ChartShell>
      <Legend
        items={[
          ...(hasPositive || !hasNegative ? [{ label: "Net profit", shape: "line" as const, color: "var(--green)" }] : []),
          ...(hasNegative ? [{ label: "Net loss", shape: "line" as const, color: "var(--orange)" }] : []),
          { label: "Break-even (0 zł)", shape: "dash" as const },
        ]}
      />
    </>
  );
}

// --- Monthly realized profit & flip volume (diverging profit bars + volume strip) -------

export function MonthlyProfitVolumeChart({
  months,
  height = 236,
}: {
  months: MonthlyFlipPoint[];
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = months.length;
  const cursor = useChartCursor(n, (px, w) => slotAt(px, w, n), FLIP_MARGIN);

  const sameYear = useMemo(() => {
    const years = new Set(months.map((m) => m.month.slice(0, 4)));
    return years.size <= 1;
  }, [months]);

  const g = useMemo(() => {
    const profitTop = FLIP_MARGIN.top;
    const profitBottom = Math.max(profitTop + 60, height - 86);
    const volTop = profitBottom + 16;
    const volBottom = height - FLIP_MARGIN.bottom - 4;
    const plotW = Math.max(10, width - FLIP_MARGIN.left - FLIP_MARGIN.right);
    const profits = months.map((m) => m.profit);
    const { domain, ticks } = threeTicks(paddedExtent([...profits, 0], { pad: 0.08 }));
    const yProfit = linearScale(domain, [profitBottom, profitTop]);
    const y0 = clamp(yProfit(0), profitTop, profitBottom);
    const maxVol = Math.max(...months.map((m) => m.count), 1);
    const yVol = linearScale([0, maxVol], [volBottom, volTop]);
    const lay = barLayout(n, plotW, 1, 0.28);
    const barW = Math.max(3, Math.min(40, lay.bar));
    const centers = months.map((_, i) => FLIP_MARGIN.left + lay.center(i));
    return { profitTop, profitBottom, volTop, volBottom, plotW, ticks, yProfit, y0, yVol, maxVol, barW, centers };
  }, [months, width, height, n]);

  if (!n) {
    return (
      <ChartEmpty title="No monthly sales yet">
        Monthly realized profit and flip volume appear once a flip is sold.
      </ChartEmpty>
    );
  }

  const active = cursor.active ? months[cursor.active.i] : undefined;
  const ax = cursor.active ? g.centers[cursor.active.i]! : 0;
  const ay = active
    ? (active.profit >= 0 ? clamp(g.yProfit(active.profit), g.profitTop, g.y0) : g.y0)
    : g.y0;
  const allFit = n * 48 <= g.plotW;
  const labels = months.map((m) => formatMonthShort(m.month, !sameYear));
  const hasNegative = months.some((m) => m.profit < 0);

  return (
    <>
      <ChartShell
        wrapRef={ref}
        label="Monthly realized profit and flip volume"
        height={height}
        cursor={cursor}
        tip={active && (
          <>
            <strong>{formatMonthFull(active.month)}</strong>
            <div>Net: <b className={active.profit >= 0 ? "result-positive" : "result-negative"}>{formatSignedPln(active.profit)}</b></div>
            <div className="tip-sub">
              {active.count} {active.count === 1 ? "flip sold" : "flips sold"}
              {active.count > 0 ? ` · ${formatPlnCompact(active.revenue)} rev` : ""}
              {active.roi !== null ? ` · ${signed(active.roi)} ROI` : ""}
            </div>
          </>
        )}
        tipX={tipLeft(ax, width)}
        tipY={ay}
        announce={active ? `${formatMonthFull(active.month)}: ${formatSignedPln(active.profit)}, ${active.count} flips sold` : ""}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
          <YGrid ticks={g.ticks} y={g.yProfit} width={width} format={compactSignedPln} left={FLIP_MARGIN.left} right={FLIP_MARGIN.right} />
          <g className={cursor.active ? "chart-bars--dim" : undefined}>
            {months.map((m, i) => {
              const cx = g.centers[i]!;
              const bx = cx - g.barW / 2;
              const on = cursor.active?.i === i ? " is-active" : "";
              const rx = Math.min(3, g.barW / 3);
              let profitRect: ReactNode = null;
              if (m.profit > 0) {
                const topY = clamp(g.yProfit(m.profit), g.profitTop, g.y0);
                const h = Math.max(2, g.y0 - topY);
                profitRect = <rect className={`chart-bar chart-bar--pos${on}`} x={bx} y={topY} width={g.barW} height={h} rx={rx} />;
              } else if (m.profit < 0) {
                const botY = clamp(g.yProfit(m.profit), g.y0, g.profitBottom);
                const h = Math.max(2, botY - g.y0);
                profitRect = <rect className={`chart-bar chart-bar--neg${on}`} x={bx} y={g.y0} width={g.barW} height={h} rx={rx} />;
              } else if (m.count > 0) {
                profitRect = <rect className={`chart-bar chart-bar--muted${on}`} x={bx} y={g.y0 - 1} width={g.barW} height={2} rx={1} />;
              }

              const volH = m.count > 0 ? Math.max(3, g.volBottom - clamp(g.yVol(m.count), g.volTop, g.volBottom)) : 0;
              return (
                <g key={m.month}>
                  {profitRect}
                  {volH > 0 ? (
                    <rect
                      className={`chart-bar chart-bar--vol${on}`}
                      x={bx}
                      y={g.volBottom - volH}
                      width={g.barW}
                      height={volH}
                      rx={Math.min(2, g.barW / 3)}
                    />
                  ) : null}
                </g>
              );
            })}
          </g>
          <line className="chart-baseline" x1={FLIP_MARGIN.left} x2={width - FLIP_MARGIN.right} y1={g.y0} y2={g.y0} />
          <text className="analytics-axis-label" x={FLIP_MARGIN.left - 8} y={(g.volTop + g.volBottom) / 2} dy="0.32em" textAnchor="end" fontSize={10}>
            Flips
          </text>
          <line className="chart-baseline" x1={FLIP_MARGIN.left} x2={width - FLIP_MARGIN.right} y1={g.volBottom} y2={g.volBottom} />
          <XLabels labels={labels} xs={g.centers} height={height} all={allFit} />
        </svg>
      </ChartShell>
      <Legend
        items={[
          { label: "Monthly profit", shape: "swatch", color: "var(--green)" },
          ...(hasNegative ? [{ label: "Monthly loss", shape: "swatch" as const, color: "var(--orange)" }] : []),
          { label: "Flips sold", shape: "swatch", color: "var(--blue)" },
        ]}
      />
    </>
  );
}

// --- Signed horizontal breakdown (marketplace / watch / category) -----------------------

export function SignedBreakdownBars({
  rows,
  empty,
}: {
  rows: BreakdownRow[];
  empty?: ReactNode;
}) {
  if (!rows.length) {
    return (
      <ChartEmpty title="No sold flips yet">
        {empty ?? "Breakdown by channel or watch appears once at least one flip is sold."}
      </ChartEmpty>
    );
  }

  const maxPos = Math.max(0, ...rows.map((r) => r.profit));
  const maxNeg = Math.max(0, ...rows.map((r) => -r.profit));
  const hasNeg = maxNeg > 0;
  const span = maxPos + maxNeg;
  const zeroPct = span > 0 ? (maxNeg / span) * 100 : 0;

  return (
    <div className="flip-breakdown">
      <div className="flip-breakdown-head" aria-hidden="true">
        <span>Group</span>
        <span />
        <span className="num">Profit</span>
        <span className="num">Sold</span>
        <span className="num">ROI</span>
      </div>
      <ul className="flip-breakdown-list">
        {rows.map((row) => {
          const dotColor = channelDotColor(row.label);
          let leftPct = zeroPct;
          let widthPct = 0;
          if (span > 0 && row.profit > 0) {
            leftPct = zeroPct;
            widthPct = Math.min(100 - zeroPct, Math.max(2, (row.profit / span) * 100));
          } else if (span > 0 && row.profit < 0) {
            widthPct = Math.min(zeroPct, Math.max(2, (-row.profit / span) * 100));
            leftPct = Math.max(0, zeroPct - widthPct);
          }
          const detailTitle = [
            `${row.label}: ${formatSignedPln(row.profit)} net across ${row.count} sold`,
            `Revenue ${formatPlnCompact(row.revenue)} · Cost ${formatPlnCompact(row.cost)}`,
            `Avg ${formatSignedPln(row.avgProfit)}/flip · Win rate ${share(row.winRate)}`,
            row.medianDaysToSell !== null ? `Median ${row.medianDaysToSell}d to sell` : null,
          ].filter(Boolean).join(" · ");

          return (
            <li key={row.key} className="flip-breakdown-row" title={detailTitle}>
              <span className="flip-breakdown-label">
                {dotColor ? <i style={{ background: dotColor }} aria-hidden="true" /> : null}
                <span>{row.label}</span>
              </span>
              <span className="flip-breakdown-track" aria-hidden="true">
                {hasNeg ? <span className="flip-breakdown-zero" style={{ left: `${zeroPct}%` }} /> : null}
                {widthPct > 0 ? (
                  <span
                    className={`flip-breakdown-fill ${row.profit >= 0 ? "flip-breakdown-fill--pos" : "flip-breakdown-fill--neg"}`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  />
                ) : null}
              </span>
              <strong className={`num ${row.profit > 0 ? "result-positive" : row.profit < 0 ? "result-negative" : ""}`}>
                {formatSignedPln(row.profit)}
              </strong>
              <span className="num flip-breakdown-meta">{count(row.count)}</span>
              <span className="num flip-breakdown-meta">{row.avgRoi !== null ? signed(row.avgRoi) : "—"}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// --- Profit distribution histogram ------------------------------------------------------

export function ProfitHistogramChart({
  buckets,
  soldCount,
  height = 200,
}: {
  buckets: ProfitBucket[];
  soldCount: number;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = buckets.length;
  const cursor = useChartCursor(n, (px, w) => slotAt(px, w, n), HIST_MARGIN);

  const g = useMemo(() => {
    const plotW = Math.max(10, width - HIST_MARGIN.left - HIST_MARGIN.right);
    const base = height - HIST_MARGIN.bottom;
    const values = buckets.map((b) => b.count);
    const { domain, ticks } = threeTicks(paddedExtent(values, { zero: true, pad: 0.05 }));
    const y = linearScale([0, domain[1]], [base, HIST_MARGIN.top]);
    const lay = barLayout(n, plotW, 1, 0.2);
    const barW = Math.max(4, Math.min(54, lay.bar));
    const centers = buckets.map((_, i) => HIST_MARGIN.left + lay.center(i));
    return {
      plotW,
      base,
      ticks: ticks[0] === 0 ? ticks : [0, ...ticks.slice(1)],
      y,
      barW,
      centers,
    };
  }, [buckets, width, height, n]);

  if (soldCount < 3 || !n) {
    return (
      <ChartEmpty title="Need at least 3 sold flips">
        Profit distribution appears once 3 or more flips are sold.
      </ChartEmpty>
    );
  }

  const active = cursor.active ? buckets[cursor.active.i] : undefined;
  const ax = cursor.active ? g.centers[cursor.active.i]! : 0;
  const topY = active ? clamp(g.y(active.count), HIST_MARGIN.top, g.base) : g.base;
  const allFit = n * 58 <= g.plotW;
  const labels = buckets.map((b) => (b.lo === b.hi ? compactSignedPln(b.lo) : compactSignedPln(b.lo)));
  const rangeText = (b: ProfitBucket) =>
    b.lo === b.hi ? formatSignedPln(b.lo) : `${formatSignedPln(b.lo)} to ${formatSignedPln(b.hi)}`;

  return (
    <>
      <ChartShell
        wrapRef={ref}
        label="Realized profit distribution"
        height={height}
        cursor={cursor}
        tip={active && (
          <>
            <strong>{rangeText(active)}</strong>
            <div className="tip-sub">
              {active.count} {active.count === 1 ? "flip" : "flips"} · {share(active.share)}
            </div>
          </>
        )}
        tipX={tipLeft(ax, width)}
        tipY={topY}
        announce={active ? `${rangeText(active)}: ${active.count} flips (${share(active.share)})` : ""}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
          <YGrid ticks={g.ticks} y={g.y} width={width} format={(v) => compact(v)} left={HIST_MARGIN.left} right={HIST_MARGIN.right} />
          <g className={cursor.active ? "chart-bars--dim" : undefined}>
            {buckets.map((b, i) => {
              const on = cursor.active?.i === i ? " is-active" : "";
              const h = b.count > 0 ? Math.max(2, g.base - clamp(g.y(b.count), HIST_MARGIN.top, g.base)) : 0;
              const tone = b.negative ? "chart-bar--neg" : b.mixed ? "chart-bar--mixed" : "chart-bar--pos";
              return (
                <rect
                  key={b.key}
                  className={`chart-bar ${tone}${on}`}
                  x={g.centers[i]! - g.barW / 2}
                  y={g.base - h}
                  width={g.barW}
                  height={h}
                  rx={Math.min(3, g.barW / 3)}
                />
              );
            })}
          </g>
          <line className="chart-baseline" x1={HIST_MARGIN.left} x2={width - HIST_MARGIN.right} y1={g.base} y2={g.base} />
          <XLabels labels={labels} xs={g.centers} height={height} all={allFit} />
        </svg>
      </ChartShell>
      <Legend
        items={[
          { label: "Profitable", shape: "swatch", color: "var(--green)" },
          ...(buckets.some((b) => b.mixed) ? [{ label: "Around break-even", shape: "swatch" as const, color: "var(--amber)" }] : []),
          ...(buckets.some((b) => b.negative) ? [{ label: "Loss", shape: "swatch" as const, color: "var(--orange)" }] : []),
        ]}
      />
    </>
  );
}

// --- Days-to-sell distribution (reusing BarChart) ---------------------------------------

export function DaysToSellHistogramChart({
  buckets,
  validCount,
  height = 200,
}: {
  buckets: DaysToSellBucket[];
  validCount: number;
  height?: number;
}) {
  const data: BarDatum[] = useMemo(
    () =>
      buckets.map((b) => ({
        key: b.key,
        label: b.label,
        value: b.count,
        tip: (
          <>
            <strong>{b.label} to sell</strong>
            <div className="tip-sub">
              {b.count} {b.count === 1 ? "flip" : "flips"} · {share(b.share)}
              {b.avgProfit !== null ? ` · avg ${formatSignedPln(b.avgProfit)}` : ""}
            </div>
          </>
        ),
        say: `${b.label} to sell: ${b.count} flips (${share(b.share)})`,
      })),
    [buckets],
  );

  if (validCount < 3 || !data.length) {
    return (
      <ChartEmpty title="Need at least 3 sold flips">
        Hold-time distribution appears once 3 or more sold flips have purchase and sale dates.
      </ChartEmpty>
    );
  }

  return (
    <BarChart
      data={data}
      format={(n) => count(n)}
      label="Days-to-sell distribution"
      labels="all"
      height={height}
    />
  );
}

// --- Profit vs. days-to-sell scatter plot -----------------------------------------------

export function ProfitVsDaysScatterChart({
  points,
  height = 200,
}: {
  points: ProfitDaysPoint[];
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const n = points.length;

  const g = useMemo(() => {
    const plotBottom = height - FLIP_MARGIN.bottom;
    const x0 = FLIP_MARGIN.left + 8;
    const x1 = Math.max(x0 + 10, width - FLIP_MARGIN.right - 8);
    const maxDays = Math.max(2, ...points.map((p) => p.daysToSell));
    const xTickInfo = threeTicks([0, maxDays]);
    const yTickInfo = threeTicks(paddedExtent([...points.map((p) => p.net), 0], { pad: 0.08 }));
    const x = linearScale(xTickInfo.domain, [x0, x1]);
    const y = linearScale(yTickInfo.domain, [plotBottom, FLIP_MARGIN.top]);
    const y0 = clamp(y(0), FLIP_MARGIN.top, plotBottom);
    const coords = points.map((p) => ({
      cx: clamp(x(p.daysToSell), x0, x1),
      cy: clamp(y(p.net), FLIP_MARGIN.top, plotBottom),
    }));
    return { plotBottom, xTicks: xTickInfo.ticks, yTicks: yTickInfo.ticks, x, y, y0, coords };
  }, [points, width, height]);

  const cursor = useChartCursor(
    n,
    (px, _plotW, py = 0) => {
      if (!n) return -1;
      const targetX = FLIP_MARGIN.left + px;
      const targetY = FLIP_MARGIN.top + py;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < g.coords.length; i++) {
        const dx = g.coords[i]!.cx - targetX;
        const dy = g.coords[i]!.cy - targetY;
        const dist = dx * dx + dy * dy;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      return bestIdx;
    },
    FLIP_MARGIN,
  );

  if (n < 3) {
    return (
      <ChartEmpty title="Need at least 3 sold flips">
        Profit vs. hold time appears once 3 or more sold flips have valid dates.
      </ChartEmpty>
    );
  }

  const active = cursor.active ? points[cursor.active.i] : undefined;
  const activeCoord = cursor.active ? g.coords[cursor.active.i] : undefined;
  const xLabelIdx = xLabelIndices(g.xTicks.length);

  return (
    <ChartShell
      wrapRef={ref}
      label="Profit versus days to sell"
      height={height}
      cursor={cursor}
      tip={active && (
        <>
          <strong>{active.title}</strong>
          <div>
            <b className={active.net >= 0 ? "result-positive" : "result-negative"}>{formatSignedPln(active.net)}</b>
            {active.roi !== null ? ` (${signed(active.roi)})` : ""} · {active.daysToSell}d
          </div>
          <div className="tip-sub">
            {tipDay(active.soldOn)}{active.saleChannel ? ` · ${active.saleChannel}` : ""}
          </div>
        </>
      )}
      tipX={tipLeft(activeCoord?.cx ?? 0, width)}
      tipY={activeCoord?.cy ?? 0}
      announce={active ? `${active.title}: ${formatSignedPln(active.net)} in ${active.daysToSell} days` : ""}
    >
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        <YGrid ticks={g.yTicks} y={g.y} width={width} format={compactSignedPln} left={FLIP_MARGIN.left} right={FLIP_MARGIN.right} />
        <line className="chart-zero-line" x1={FLIP_MARGIN.left} x2={width - FLIP_MARGIN.right} y1={g.y0} y2={g.y0} />
        <g className={cursor.active ? "flip-scatter--dim" : undefined}>
          {points.map((p, i) => {
            const coord = g.coords[i]!;
            const isActive = cursor.active?.i === i;
            const tone = p.net > 0 ? "flip-scatter-dot--pos" : p.net < 0 ? "flip-scatter-dot--neg" : "flip-scatter-dot--zero";
            return (
              <circle
                key={p.id}
                className={`flip-scatter-dot ${tone}${isActive ? " is-active" : ""}`}
                cx={coord.cx}
                cy={coord.cy}
                r={isActive ? 6 : 4.5}
              />
            );
          })}
        </g>
        {xLabelIdx.map((idx) => {
          const tick = g.xTicks[idx]!;
          return (
            <text
              key={tick}
              className="analytics-axis-label"
              x={g.x(tick)}
              y={height - 6}
              fontSize={10}
              textAnchor={idx === 0 ? "start" : idx === g.xTicks.length - 1 ? "end" : "middle"}
            >
              {Number.isInteger(tick) ? `${tick}d` : `${String(tick).replace(".", ",")}d`}
            </text>
          );
        })}
      </svg>
    </ChartShell>
  );
}
