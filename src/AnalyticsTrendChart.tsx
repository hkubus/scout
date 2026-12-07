import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { dayMonth, formatDate } from "./format";
import type { WatchAnalytics } from "./types";

const formatPln = (value: number | null) =>
  value === null ? "Learning" : `${value.toLocaleString("pl-PL")} zł`;

export function formatAnalyticsPrice(value: number | null) {
  return value === null ? "—" : formatPln(value);
}

export function formatAnalyticsDate(value: string | null) {
  if (!value) return "—";
  let date: Date;
  if (value.includes("T")) {
    date = new Date(value);
  } else {
    const parts = value.split("-").map(Number);
    date = parts.length === 3 && parts.every(Number.isFinite)
      ? new Date(parts[0], parts[1] - 1, parts[2])
      : new Date(value);
  }
  return formatDate(dayMonth, date);
}

/**
 * Shared daily price-trend chart (median line + shaded p25–p75 band) with
 * interactive hover, touch, and keyboard tooltip.
 * `referenceMedian` optionally draws a dashed horizontal reference line —
 * used by research trend dialogs for the probable-sale median.
 */
export function AnalyticsTrendChart({ analytics, referenceMedian = null }: { analytics: Pick<WatchAnalytics, "watchName" | "points">; referenceMedian?: number | null }) {
  const [activePlotted, setActivePlotted] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const width = 760;
  const height = 250;
  const padding = { top: 18, right: 18, bottom: 28, left: 48 };
  const plotted = analytics.points
    .map((point, index) => ({ point, index }))
    .filter(({ point }) => point.medianPrice !== null);
  if (!plotted.length) {
    return <div className="analytics-chart-empty">Not enough observations to draw a trend yet.</div>;
  }
  const values = plotted.flatMap(({ point }) => [point.lowerPrice, point.medianPrice, point.upperPrice]).filter((value): value is number => value !== null);
  const domainValues = referenceMedian !== null && referenceMedian !== undefined && Number.isFinite(referenceMedian) ? [...values, referenceMedian] : values;
  const rawMin = Math.min(...domainValues);
  const rawMax = Math.max(...domainValues);
  const spread = rawMax - rawMin;
  const min = spread ? rawMin : Math.max(0, rawMin - Math.max(rawMin * 0.05, 1));
  const max = spread ? rawMax : rawMax + Math.max(rawMax * 0.05, 1);
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const x = (index: number) => padding.left + (analytics.points.length === 1 ? 0.5 : index / (analytics.points.length - 1)) * plotWidth;
  const y = (value: number) => padding.top + ((max - value) / (max - min || 1)) * plotHeight;
  const upperPath = plotted.map(({ point, index }) => `${x(index)},${y(point.upperPrice ?? point.medianPrice!)}`).join(" ");
  const lowerPath = plotted.slice().reverse().map(({ point, index }) => `${x(index)},${y(point.lowerPrice ?? point.medianPrice!)}`).join(" ");
  const medianPath = plotted.map(({ point, index }) => `${x(index)},${y(point.medianPrice!)}`).join(" ");
  const labelPoints = analytics.points.length > 2 ? [analytics.points[0], analytics.points[Math.floor((analytics.points.length - 1) / 2)], analytics.points[analytics.points.length - 1]] : analytics.points;
  const showReference = referenceMedian !== null && referenceMedian !== undefined && Number.isFinite(referenceMedian);

  const pickNearest = (clientX: number) => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * width;
    if (svgX < padding.left - 16 || svgX > width - padding.right + 16) {
      setActivePlotted(null);
      return;
    }
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < plotted.length; i += 1) {
      const dist = Math.abs(x(plotted[i].index) - svgX);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setActivePlotted((current) => (current === best ? current : best));
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => pickNearest(event.clientX);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => pickNearest(event.clientX);
  const onPointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse") setActivePlotted(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (activePlotted !== null) {
        event.preventDefault();
        event.stopPropagation();
        setActivePlotted(null);
      }
      return;
    }
    const cur = activePlotted ?? -1;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setActivePlotted(Math.min(plotted.length - 1, cur + 1));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setActivePlotted(cur <= 0 ? 0 : cur - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActivePlotted(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActivePlotted(plotted.length - 1);
    }
  };

  const activeEntry = activePlotted !== null && activePlotted < plotted.length ? plotted[activePlotted] : null;
  const activeX = activeEntry ? x(activeEntry.index) : 0;
  const activeY = activeEntry ? y(activeEntry.point.medianPrice!) : 0;
  const tipLeftPct = activeEntry ? Math.min(84, Math.max(16, (activeX / width) * 100)) : 50;
  const tipTopPct = activeEntry ? (activeY / height) * 100 : 0;
  const tipBelow = activeEntry ? activeY < 76 : false;

  return (
    <>
      <div
        ref={wrapRef}
        className="chart analytics-chart-wrap"
        tabIndex={0}
        role="group"
        aria-roledescription="chart"
        aria-label={`${analytics.watchName} median price trend. Hover, tap, or use arrow keys to inspect daily prices.`}
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerLeave={onPointerLeave}
        onBlur={() => setActivePlotted(null)}
        onKeyDown={onKeyDown}
      >
        <svg className="analytics-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${analytics.watchName} median price trend`}>
          <title>{analytics.watchName} price trend</title>
          {[0, 0.5, 1].map((ratio) => {
            const value = max - (max - min) * ratio;
            return (
              <g key={ratio}>
                <line x1={padding.left} x2={width - padding.right} y1={y(value)} y2={y(value)} className="analytics-grid-line" />
                <text x={padding.left - 9} y={y(value) + 4} textAnchor="end" className="analytics-axis-label">{Math.round(value).toLocaleString("pl-PL")}</text>
              </g>
            );
          })}
          <path d={`M ${upperPath} ${lowerPath} Z`} className="analytics-band" />
          <polyline points={medianPath} className="analytics-line" />
          {showReference ? <line x1={padding.left} x2={width - padding.right} y1={y(referenceMedian as number)} y2={y(referenceMedian as number)} className="analytics-reference-line" /> : null}
          {activeEntry ? (
            <line x1={activeX} x2={activeX} y1={padding.top} y2={height - padding.bottom} className="chart-cursor" />
          ) : null}
          {plotted.map(({ point, index }, plottedIndex) => {
            const isActive = activePlotted === plottedIndex;
            return (
              <circle
                key={`${point.date}-${index}`}
                cx={x(index)}
                cy={y(point.medianPrice!)}
                r={isActive ? 5.5 : 3.5}
                className={`analytics-point${isActive ? " analytics-point--active" : ""}`}
              >
                <title>{`${formatAnalyticsDate(point.date)} · ${formatAnalyticsPrice(point.medianPrice)}`}</title>
              </circle>
            );
          })}
        </svg>
        {activeEntry ? (
          <div
            className={`tip${tipBelow ? " tip--below" : ""}`}
            style={{ left: `${tipLeftPct}%`, top: `${tipTopPct}%` }}
            role="status"
          >
            <strong>{formatAnalyticsDate(activeEntry.point.date)}</strong>
            <div>Median: {formatAnalyticsPrice(activeEntry.point.medianPrice)}</div>
            {activeEntry.point.lowerPrice !== null && activeEntry.point.upperPrice !== null ? (
              <div className="tip-sub">
                Middle 50%: {activeEntry.point.lowerPrice.toLocaleString("pl-PL")}–{formatAnalyticsPrice(activeEntry.point.upperPrice)}
              </div>
            ) : null}
            <div className="tip-sub">
              {activeEntry.point.listingCount} {activeEntry.point.listingCount === 1 ? "listing" : "listings"}
            </div>
          </div>
        ) : null}
      </div>
      <div className="analytics-chart-labels">
        {labelPoints.map((point) => <span key={point.date}>{formatAnalyticsDate(point.date)}</span>)}
      </div>
    </>
  );
}
