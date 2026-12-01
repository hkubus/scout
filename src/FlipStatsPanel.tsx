import { useMemo, useState } from "react";
import {
  CumulativeProfitChart,
  DaysToSellHistogramChart,
  MonthlyProfitVolumeChart,
  ProfitHistogramChart,
  ProfitVsDaysScatterChart,
  SignedBreakdownBars,
} from "./charts/FlipCharts";
import { count, decimal, share, signed } from "./charts/format";
import {
  computeFlipStats,
  filterFlipsByPeriod,
  formatPlnCompact,
  formatSignedPln,
  type FlipStatsPeriod,
} from "./flipStats";
import type { Flip } from "./types";

const PERIOD_OPTIONS: ReadonlyArray<{ value: FlipStatsPeriod; label: string; title: string }> = [
  { value: "all", label: "All", title: "All time" },
  { value: "ytd", label: "YTD", title: "This calendar year" },
  { value: "90d", label: "90d", title: "Last 90 days" },
  { value: "30d", label: "30d", title: "Last 30 days" },
];

type BreakdownTab = "sale" | "buy" | "group";
type HoldView = "buckets" | "scatter";

const valueTone = (value: number | null) =>
  value === null || value === 0 ? "" : value > 0 ? "analytics-value--positive" : "analytics-value--negative";

export function FlipStatsPanel({
  flips,
  watchNames,
  today,
}: {
  flips: readonly Flip[];
  watchNames: ReadonlyMap<string, string>;
  today: string;
}) {
  const [period, setPeriod] = useState<FlipStatsPeriod>("all");
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>("sale");
  const [holdView, setHoldView] = useState<HoldView>("buckets");

  const filteredFlips = useMemo(() => filterFlipsByPeriod(flips, period, today), [flips, period, today]);
  const stats = useMemo(() => computeFlipStats(filteredFlips, { watchNames }), [filteredFlips, watchNames]);
  const { kpis } = stats;

  const periodLabel = PERIOD_OPTIONS.find((opt) => opt.value === period)?.title ?? "All time";
  const breakdownRows =
    breakdownTab === "sale" ? stats.bySaleChannel :
    breakdownTab === "buy" ? stats.byBuyChannel :
    stats.byCategoryOrWatch;

  const breakdownSub =
    breakdownTab === "sale"
      ? "Realized net profit, volume, and ROI by sale marketplace."
      : breakdownTab === "buy"
        ? "Realized net profit, volume, and ROI by purchase channel."
        : stats.hasCategorized
          ? "Realized net profit, volume, and ROI by linked watch or listing category."
          : "Link flips to a watch or set a listing category to break down profit by item type.";

  const winBreakdownText = kpis.soldCount === 0
    ? "no sales yet"
    : [
        `${kpis.profitableCount} ${kpis.profitableCount === 1 ? "win" : "wins"}`,
        kpis.breakevenCount ? `${kpis.breakevenCount} even` : null,
        `${kpis.lossCount} ${kpis.lossCount === 1 ? "loss" : "losses"}`,
      ].filter(Boolean).join(" · ");

  const worstShown = kpis.soldCount >= 2 ? kpis.worstFlip : null;

  return (
    <div className="flips-stats" aria-label="Flip statistics and charts">
      <div className="analytics-toolbar flips-stats-toolbar">
        <span>
          {periodLabel} · {count(kpis.soldCount)} sold · {count(kpis.openCount)} in stock
          {kpis.totalFeesAndSaleCosts > 0 ? ` · ${formatPlnCompact(kpis.totalFeesAndSaleCosts)} fees & selling costs` : ""}
        </span>
        <div className="analytics-range-options" role="group" aria-label="Statistics time range">
          {PERIOD_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.title}
              aria-pressed={period === option.value}
              className={period === option.value ? "analytics-range-option analytics-range-option--active" : "analytics-range-option"}
              onClick={() => setPeriod(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="analytics-stat-grid flips-kpi-grid">
        <div className="analytics-stat">
          <span>Realized profit</span>
          <strong className={`num ${valueTone(kpis.soldCount ? kpis.totalRealizedProfit : null)}`}>
            {kpis.soldCount ? formatSignedPln(kpis.totalRealizedProfit) : "0 zł"}
          </strong>
          <small>
            {kpis.soldCount
              ? `revenue ${formatPlnCompact(kpis.totalRevenue)} · cost ${formatPlnCompact(kpis.soldCost)}`
              : "no completed sales"}
          </small>
        </div>

        <div className="analytics-stat">
          <span>Overall ROI</span>
          <strong className={`num ${valueTone(kpis.overallRoi)}`}>
            {kpis.overallRoi !== null ? signed(kpis.overallRoi) : "—"}
          </strong>
          <small>
            {kpis.soldCost > 0 ? `on ${formatPlnCompact(kpis.soldCost)} sold cost` : "needs positive cost basis"}
          </small>
        </div>

        <div className="analytics-stat">
          <span>Avg / median profit</span>
          <strong className={`num ${valueTone(kpis.avgProfit)}`}>
            {kpis.avgProfit !== null ? formatSignedPln(kpis.avgProfit) : "—"}
          </strong>
          <small>
            {kpis.medianProfit !== null ? `median ${formatSignedPln(kpis.medianProfit)} per flip` : "no sales yet"}
          </small>
        </div>

        <div className="analytics-stat">
          <span>Win rate</span>
          <strong className={`num ${kpis.winRate === null ? "" : kpis.winRate >= 0.5 ? "analytics-value--positive" : "analytics-value--negative"}`}>
            {kpis.winRate !== null ? share(kpis.winRate, 0) : "—"}
          </strong>
          <small>{winBreakdownText}</small>
        </div>

        <div className="analytics-stat">
          <span>Days to sell</span>
          <strong className="num">
            {kpis.medianDaysToSell !== null ? `${decimal(kpis.medianDaysToSell, 1)} d` : "—"}
          </strong>
          <small>
            {kpis.avgDaysToSell !== null ? `median · avg ${decimal(kpis.avgDaysToSell, 1)} d` : "no sales yet"}
          </small>
        </div>

        <div className="analytics-stat">
          <span>Active inventory</span>
          <strong className="num">{count(kpis.openCount)}</strong>
          <small>
            {formatPlnCompact(kpis.openCost)} tied up · {formatPlnCompact(kpis.totalInvested)} total invested
          </small>
        </div>

        <div className="analytics-stat" title={kpis.bestFlip ? `${kpis.bestFlip.title} · sold ${kpis.bestFlip.soldOn}` : undefined}>
          <span>Best flip</span>
          <strong className={`num ${valueTone(kpis.bestFlip?.net ?? null)}`}>
            {kpis.bestFlip ? formatSignedPln(kpis.bestFlip.net) : "—"}
          </strong>
          <small className="flips-kpi-ellipsis">
            {kpis.bestFlip
              ? `${kpis.bestFlip.title}${kpis.bestFlip.roi !== null ? ` (${signed(kpis.bestFlip.roi)})` : ""}`
              : "no sales yet"}
          </small>
        </div>

        <div className="analytics-stat" title={worstShown ? `${worstShown.title} · sold ${worstShown.soldOn}` : undefined}>
          <span>Worst flip</span>
          <strong className={`num ${valueTone(worstShown?.net ?? null)}`}>
            {worstShown ? formatSignedPln(worstShown.net) : "—"}
          </strong>
          <small className="flips-kpi-ellipsis">
            {worstShown
              ? `${worstShown.title}${worstShown.roi !== null ? ` (${signed(worstShown.roi)})` : ""}`
              : kpis.soldCount === 1
                ? "needs 2+ sales"
                : "no sales yet"}
          </small>
        </div>
      </div>

      <div className="pcparts-grid flips-charts-grid">
        <section className="pcparts-card pcparts-card--full">
          <div className="flips-card-header">
            <div>
              <h3>Cumulative realized profit</h3>
              <p className="pcparts-card-sub">Running net profit after purchase costs, platform fees, and selling costs.</p>
            </div>
          </div>
          <CumulativeProfitChart points={stats.cumulativeProfit} />
        </section>

        <section className="pcparts-card">
          <div className="flips-card-header">
            <div>
              <h3>Monthly profit &amp; volume</h3>
              <p className="pcparts-card-sub">Net profit per month with completed flip count aligned below.</p>
            </div>
          </div>
          <MonthlyProfitVolumeChart months={stats.monthly} />
        </section>

        <section className="pcparts-card">
          <div className="flips-card-header">
            <div>
              <h3>Performance breakdown</h3>
              <p className="pcparts-card-sub">{breakdownSub}</p>
            </div>
            <div className="segmented flips-card-segmented" role="group" aria-label="Breakdown dimension">
              <button
                type="button"
                aria-pressed={breakdownTab === "sale"}
                className={breakdownTab === "sale" ? "segmented-option segmented-option--active" : "segmented-option"}
                onClick={() => setBreakdownTab("sale")}
              >
                Sold on
              </button>
              <button
                type="button"
                aria-pressed={breakdownTab === "buy"}
                className={breakdownTab === "buy" ? "segmented-option segmented-option--active" : "segmented-option"}
                onClick={() => setBreakdownTab("buy")}
              >
                Bought on
              </button>
              <button
                type="button"
                aria-pressed={breakdownTab === "group"}
                className={breakdownTab === "group" ? "segmented-option segmented-option--active" : "segmented-option"}
                onClick={() => setBreakdownTab("group")}
              >
                Watch / cat
              </button>
            </div>
          </div>
          <SignedBreakdownBars rows={breakdownRows} />
        </section>

        <section className="pcparts-card">
          <div className="flips-card-header">
            <div>
              <h3>Profit distribution</h3>
              <p className="pcparts-card-sub">Distribution of realized net profit across sold flips.</p>
            </div>
          </div>
          <ProfitHistogramChart buckets={stats.profitDistribution} soldCount={kpis.soldCount} />
        </section>

        <section className="pcparts-card">
          <div className="flips-card-header">
            <div>
              <h3>Days to sell</h3>
              <p className="pcparts-card-sub">
                {holdView === "buckets"
                  ? "Turnover speed from purchase date to sale date."
                  : "Each sold flip plotted by hold duration and realized net profit."}
              </p>
            </div>
            <div className="segmented flips-card-segmented" role="group" aria-label="Hold time chart mode">
              <button
                type="button"
                aria-pressed={holdView === "buckets"}
                className={holdView === "buckets" ? "segmented-option segmented-option--active" : "segmented-option"}
                onClick={() => setHoldView("buckets")}
              >
                Buckets
              </button>
              <button
                type="button"
                aria-pressed={holdView === "scatter"}
                className={holdView === "scatter" ? "segmented-option segmented-option--active" : "segmented-option"}
                onClick={() => setHoldView("scatter")}
              >
                Profit vs. days
              </button>
            </div>
          </div>
          {holdView === "buckets" ? (
            <DaysToSellHistogramChart buckets={stats.daysToSellDistribution} validCount={stats.scatterPoints.length} />
          ) : (
            <ProfitVsDaysScatterChart points={stats.scatterPoints} />
          )}
        </section>
      </div>
    </div>
  );
}
