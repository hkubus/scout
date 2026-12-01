/**
 * Pure statistics and chart-series aggregations for the Flips ledger.
 * Uses Scout's existing profit helpers (`flipCost`, `flipNet`) and chart scale
 * primitives (`histogram`), with zero DOM or server dependencies.
 */

import { histogram } from "./charts/scale";
import { flipCost, flipNet, type FlipChannel } from "./profit";
import type { Flip } from "./types";

const DAY_MS = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const round2 = (value: number): number => Math.round(value * 100) / 100 + 0;
const round1 = (value: number): number => Math.round(value * 10) / 10 + 0;

export type FlipStatsPeriod = "all" | "ytd" | "90d" | "30d";

export interface FlipHighlight {
  id: number;
  title: string;
  net: number;
  roi: number | null;
  cost: number;
  salePrice: number;
  soldOn: string;
  saleChannel: FlipChannel | null;
  daysToSell: number | null;
}

export interface FlipKpis {
  soldCount: number;
  openCount: number;
  /** Sum of realized net profit across sold flips (PLN). */
  totalRealizedProfit: number;
  /** Sum of gross sale prices across sold flips (PLN). */
  totalRevenue: number;
  /** Sum of purchase cost (`buyPrice + buyCosts`) of sold flips (PLN). */
  soldCost: number;
  /** Sum of platform fees and selling costs of sold flips (PLN). */
  totalFeesAndSaleCosts: number;
  /** Capital currently tied up in unsold flips (`sum(flipCost)`). */
  openCost: number;
  /** Total capital deployed across sold and unsold flips (`soldCost + openCost`). */
  totalInvested: number;
  /** Realized ROI ratio (`totalRealizedProfit / soldCost`), or null when `soldCost <= 0`. */
  overallRoi: number | null;
  avgProfit: number | null;
  medianProfit: number | null;
  profitableCount: number;
  breakevenCount: number;
  lossCount: number;
  /** Fraction of sold flips with `net > 0` (0..1), or null when no sold flips exist. */
  winRate: number | null;
  avgDaysToSell: number | null;
  medianDaysToSell: number | null;
  bestFlip: FlipHighlight | null;
  worstFlip: FlipHighlight | null;
}

export interface CumulativeProfitPoint {
  date: string;
  dayProfit: number;
  dayRevenue: number;
  dayCount: number;
  cumulativeProfit: number;
  cumulativeCount: number;
}

export interface MonthlyFlipPoint {
  /** YYYY-MM */
  month: string;
  profit: number;
  revenue: number;
  cost: number;
  count: number;
  roi: number | null;
}

export interface BreakdownRow {
  key: string;
  label: string;
  count: number;
  profit: number;
  revenue: number;
  cost: number;
  avgProfit: number;
  /** Weighted ROI (`profit / cost`), or null when `cost <= 0`. */
  avgRoi: number | null;
  /** Share of flips in this bucket with `net > 0` (0..1). */
  winRate: number;
  medianDaysToSell: number | null;
}

export interface ProfitBucket {
  key: string;
  lo: number;
  hi: number;
  count: number;
  share: number;
  /** True when the entire bucket is at or below 0 zł. */
  negative: boolean;
  /** True when the bucket straddles 0 zł (`lo < 0 < hi`). */
  mixed: boolean;
}

export interface DaysToSellBucket {
  key: string;
  label: string;
  minDays: number;
  maxDays: number | null;
  count: number;
  share: number;
  avgProfit: number | null;
}

export interface ProfitDaysPoint {
  id: number;
  title: string;
  daysToSell: number;
  net: number;
  roi: number | null;
  soldOn: string;
  saleChannel: FlipChannel | null;
}

export interface FlipStats {
  kpis: FlipKpis;
  cumulativeProfit: CumulativeProfitPoint[];
  monthly: MonthlyFlipPoint[];
  bySaleChannel: BreakdownRow[];
  byBuyChannel: BreakdownRow[];
  byCategoryOrWatch: BreakdownRow[];
  hasCategorized: boolean;
  profitDistribution: ProfitBucket[];
  daysToSellDistribution: DaysToSellBucket[];
  scatterPoints: ProfitDaysPoint[];
}

/** Parse a `YYYY-MM-DD` calendar date as UTC midnight; null on malformed or impossible dates. */
export function parseIsoDayUtc(day: string | null | undefined): number | null {
  if (!day) return null;
  const match = ISO_DAY_RE.exec(day.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const ms = Date.UTC(year, month - 1, date);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    return null;
  }
  return ms;
}

/** Whole calendar days from `start` to `end`, or null when invalid or `end < start`. */
export function daysBetween(start: string | null | undefined, end: string | null | undefined): number | null {
  const startMs = parseIsoDayUtc(start);
  const endMs = parseIsoDayUtc(end);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  return Math.round((endMs - startMs) / DAY_MS);
}

/** Shift a `YYYY-MM-DD` date by `deltaDays` in UTC. */
export function shiftIsoDay(day: string, deltaDays: number): string | null {
  const ms = parseIsoDayUtc(day);
  if (ms === null || !Number.isFinite(deltaDays)) return null;
  const d = new Date(ms + Math.trunc(deltaDays) * DAY_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function median(values: readonly number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mean(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return null;
  return finite.reduce((sum, v) => sum + v, 0) / finite.length;
}

/** Per-flip ROI ratio (`net / cost`), or null while unsold or when cost <= 0. */
export function flipRoi(flip: Pick<Flip, "buyPrice" | "buyCosts" | "salePrice" | "saleFee" | "saleCosts">): number | null {
  const net = flipNet(flip);
  if (net === null) return null;
  const cost = flipCost(flip);
  return cost > 0 ? net / cost : null;
}

/**
 * Filter flips to a stats period by `soldOn`. Open (unsold) flips are always
 * preserved so active inventory count and tied-up capital stay accurate.
 */
export function filterFlipsByPeriod(flips: readonly Flip[], period: FlipStatsPeriod, today: string): Flip[] {
  if (period === "all") return [...flips];
  const todayMs = parseIsoDayUtc(today);
  if (todayMs === null) return [...flips];
  const todayYear = today.slice(0, 4);
  const cutoffMs =
    period === "30d" ? todayMs - 29 * DAY_MS :
    period === "90d" ? todayMs - 89 * DAY_MS :
    null;

  return flips.filter((flip) => {
    if (!flip.soldOn || flip.salePrice === null) return true;
    if (period === "ytd") return flip.soldOn.slice(0, 4) === todayYear;
    const soldMs = parseIsoDayUtc(flip.soldOn);
    return soldMs !== null && cutoffMs !== null && soldMs >= cutoffMs;
  });
}

const MONTH_SHORT_PL = ["sty", "lut", "mar", "kwi", "maj", "cze", "lip", "sie", "wrz", "paź", "lis", "gru"] as const;

/** Format `YYYY-MM` as Polish short month ("wrz" or "wrz 26"). */
export function formatMonthShort(yyyyMm: string, includeYear = true): string {
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) return yyyyMm;
  const monthIdx = Number(match[2]) - 1;
  const name = MONTH_SHORT_PL[monthIdx];
  if (!name) return yyyyMm;
  return includeYear ? `${name} ${match[1]!.slice(2)}` : name;
}

/** Format `YYYY-MM` for tooltips ("wrz 2026"). */
export function formatMonthFull(yyyyMm: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) return yyyyMm;
  const monthIdx = Number(match[2]) - 1;
  const name = MONTH_SHORT_PL[monthIdx];
  if (!name) return yyyyMm;
  return `${name} ${match[1]}`;
}

const plnInt = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 0 });
const plnDec = new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const normSpaces = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");

/** Format signed PLN with a real minus sign (`+240 zł`, `−45,5 zł`, `0 zł`). */
export function formatSignedPln(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = round2(value);
  if (rounded === 0) return "0 zł";
  const abs = Math.abs(rounded);
  const formatted = normSpaces(abs >= 100 && Number.isInteger(abs) ? plnInt.format(abs) : plnDec.format(abs));
  return `${rounded < 0 ? "−" : "+"}${formatted} zł`;
}

/** Format plain PLN cleanly (`1 240 zł`, `45,5 zł`, `0 zł`). */
export function formatPlnCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = round2(value);
  if (rounded === 0) return "0 zł";
  const abs = Math.abs(rounded);
  const formatted = normSpaces(abs >= 100 && Number.isInteger(abs) ? plnInt.format(abs) : plnDec.format(abs));
  return `${rounded < 0 ? "−" : ""}${formatted} zł`;
}

interface SoldEntry {
  flip: Flip;
  soldOn: string;
  cost: number;
  salePrice: number;
  feesAndCosts: number;
  net: number;
  roi: number | null;
  daysToSell: number | null;
}

const DAYS_BUCKET_DEFS: ReadonlyArray<{ key: string; label: string; minDays: number; maxDays: number | null }> = [
  { key: "0", label: "0d", minDays: 0, maxDays: 0 },
  { key: "1-3", label: "1–3d", minDays: 1, maxDays: 3 },
  { key: "4-7", label: "4–7d", minDays: 4, maxDays: 7 },
  { key: "8-14", label: "8–14d", minDays: 8, maxDays: 14 },
  { key: "15-30", label: "15–30d", minDays: 15, maxDays: 30 },
  { key: "31-60", label: "31–60d", minDays: 31, maxDays: 60 },
  { key: "60+", label: "60d+", minDays: 61, maxDays: null },
];

function nextMonth(yyyyMm: string): string {
  const [y, m] = yyyyMm.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

function monthSpan(first: string, last: string): number {
  const [y1, m1] = first.split("-").map(Number);
  const [y2, m2] = last.split("-").map(Number);
  return (y2 - y1) * 12 + (m2 - m1) + 1;
}

function buildBreakdown(entries: readonly SoldEntry[], pickGroup: (entry: SoldEntry) => { key: string; label: string }): BreakdownRow[] {
  const groups = new Map<string, { label: string; items: SoldEntry[] }>();
  for (const entry of entries) {
    const { key, label } = pickGroup(entry);
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(entry);
    } else {
      groups.set(key, { label, items: [entry] });
    }
  }

  return [...groups.entries()]
    .map(([key, { label, items }]): BreakdownRow => {
      const count = items.length;
      const profit = round2(items.reduce((sum, item) => sum + item.net, 0));
      const revenue = round2(items.reduce((sum, item) => sum + item.salePrice, 0));
      const cost = round2(items.reduce((sum, item) => sum + item.cost, 0));
      const profitable = items.filter((item) => item.net > 0).length;
      const validDays = items.map((item) => item.daysToSell).filter((d): d is number => d !== null);
      const medDays = median(validDays);
      return {
        key,
        label,
        count,
        profit,
        revenue,
        cost,
        avgProfit: round2(profit / count),
        avgRoi: cost > 0 ? profit / cost : null,
        winRate: profitable / count,
        medianDaysToSell: medDays === null ? null : round1(medDays),
      };
    })
    .sort((a, b) => b.profit - a.profit || b.count - a.count || a.label.localeCompare(b.label));
}

function lookupWatchName(
  watchId: string | null,
  watchNames?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string | null {
  if (!watchId || !watchNames) return null;
  if (watchNames instanceof Map) return watchNames.get(watchId)?.trim() || null;
  const value = (watchNames as Readonly<Record<string, string>>)[watchId];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export interface ComputeFlipStatsOptions {
  watchNames?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Fill zero-activity months between first and last sale up to this span (default 36). */
  maxGapMonths?: number;
}

export function computeFlipStats(flips: readonly Flip[], options: ComputeFlipStatsOptions = {}): FlipStats {
  const maxGapMonths = options.maxGapMonths ?? 36;
  const openFlips: Flip[] = [];
  const soldEntries: SoldEntry[] = [];

  for (const flip of flips) {
    if (!flip.soldOn || flip.salePrice === null || !Number.isFinite(flip.salePrice)) {
      openFlips.push(flip);
      continue;
    }
    const net = flipNet(flip);
    if (net === null || !Number.isFinite(net)) {
      openFlips.push(flip);
      continue;
    }
    const cost = flipCost(flip);
    const feesAndCosts = round2((flip.saleFee ?? 0) + (flip.saleCosts ?? 0));
    soldEntries.push({
      flip,
      soldOn: flip.soldOn,
      cost,
      salePrice: round2(flip.salePrice),
      feesAndCosts,
      net,
      roi: cost > 0 ? net / cost : null,
      daysToSell: daysBetween(flip.boughtOn, flip.soldOn),
    });
  }

  const openCount = openFlips.length;
  const openCost = round2(openFlips.reduce((sum, flip) => sum + flipCost(flip), 0));
  const soldCount = soldEntries.length;
  const totalRealizedProfit = round2(soldEntries.reduce((sum, entry) => sum + entry.net, 0));
  const totalRevenue = round2(soldEntries.reduce((sum, entry) => sum + entry.salePrice, 0));
  const soldCost = round2(soldEntries.reduce((sum, entry) => sum + entry.cost, 0));
  const totalFeesAndSaleCosts = round2(soldEntries.reduce((sum, entry) => sum + entry.feesAndCosts, 0));
  const totalInvested = round2(soldCost + openCost);
  const overallRoi = soldCost > 0 ? totalRealizedProfit / soldCost : null;

  const nets = soldEntries.map((entry) => entry.net);
  const avgProfitRaw = mean(nets);
  const medianProfitRaw = median(nets);

  let profitableCount = 0;
  let breakevenCount = 0;
  let lossCount = 0;
  for (const entry of soldEntries) {
    if (entry.net > 0) profitableCount++;
    else if (entry.net < 0) lossCount++;
    else breakevenCount++;
  }
  const winRate = soldCount > 0 ? profitableCount / soldCount : null;

  const validDays = soldEntries.map((entry) => entry.daysToSell).filter((d): d is number => d !== null);
  const avgDaysRaw = mean(validDays);
  const medianDaysRaw = median(validDays);

  const toHighlight = (entry: SoldEntry): FlipHighlight => ({
    id: entry.flip.id,
    title: entry.flip.title,
    net: entry.net,
    roi: entry.roi,
    cost: entry.cost,
    salePrice: entry.salePrice,
    soldOn: entry.soldOn,
    saleChannel: entry.flip.saleChannel,
    daysToSell: entry.daysToSell,
  });

  const rankedByNet = [...soldEntries].sort((a, b) =>
    b.net - a.net ||
    (b.roi ?? -Infinity) - (a.roi ?? -Infinity) ||
    b.soldOn.localeCompare(a.soldOn) ||
    a.flip.id - b.flip.id,
  );
  const bestFlip = rankedByNet.length ? toHighlight(rankedByNet[0]!) : null;
  const worstFlip = rankedByNet.length ? toHighlight(rankedByNet[rankedByNet.length - 1]!) : null;

  // --- Cumulative profit series (aggregated by sale day, chronological) ---
  const byDay = new Map<string, { profit: number; revenue: number; count: number }>();
  for (const entry of soldEntries) {
    if (parseIsoDayUtc(entry.soldOn) === null) continue;
    const prev = byDay.get(entry.soldOn);
    if (prev) {
      prev.profit = round2(prev.profit + entry.net);
      prev.revenue = round2(prev.revenue + entry.salePrice);
      prev.count += 1;
    } else {
      byDay.set(entry.soldOn, { profit: entry.net, revenue: entry.salePrice, count: 1 });
    }
  }
  let runningProfit = 0;
  let runningCount = 0;
  const cumulativeProfit: CumulativeProfitPoint[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, day]) => {
      runningProfit = round2(runningProfit + day.profit);
      runningCount += day.count;
      return {
        date,
        dayProfit: day.profit,
        dayRevenue: day.revenue,
        dayCount: day.count,
        cumulativeProfit: runningProfit,
        cumulativeCount: runningCount,
      };
    });

  // --- Monthly realized profit & volume ---
  const byMonth = new Map<string, { profit: number; revenue: number; cost: number; count: number }>();
  for (const entry of soldEntries) {
    if (parseIsoDayUtc(entry.soldOn) === null) continue;
    const month = entry.soldOn.slice(0, 7);
    const prev = byMonth.get(month);
    if (prev) {
      prev.profit = round2(prev.profit + entry.net);
      prev.revenue = round2(prev.revenue + entry.salePrice);
      prev.cost = round2(prev.cost + entry.cost);
      prev.count += 1;
    } else {
      byMonth.set(month, { profit: entry.net, revenue: entry.salePrice, cost: entry.cost, count: 1 });
    }
  }
  const monthKeys = [...byMonth.keys()].sort();
  const monthly: MonthlyFlipPoint[] = [];
  if (monthKeys.length) {
    const firstMonth = monthKeys[0]!;
    const lastMonth = monthKeys[monthKeys.length - 1]!;
    const fillGaps = monthSpan(firstMonth, lastMonth) <= maxGapMonths;
    const orderedMonths: string[] = [];
    if (fillGaps) {
      let cur = firstMonth;
      while (cur <= lastMonth) {
        orderedMonths.push(cur);
        cur = nextMonth(cur);
      }
    } else {
      orderedMonths.push(...monthKeys);
    }
    for (const month of orderedMonths) {
      const m = byMonth.get(month);
      if (m) {
        monthly.push({
          month,
          profit: m.profit,
          revenue: m.revenue,
          cost: m.cost,
          count: m.count,
          roi: m.cost > 0 ? m.profit / m.cost : null,
        });
      } else {
        monthly.push({ month, profit: 0, revenue: 0, cost: 0, count: 0, roi: null });
      }
    }
  }

  // --- Breakdowns ---
  const bySaleChannel = buildBreakdown(soldEntries, (entry) => {
    const channel = entry.flip.saleChannel ?? "Other";
    return { key: channel, label: channel };
  });

  const byBuyChannel = buildBreakdown(soldEntries, (entry) => {
    const channel = entry.flip.buyChannel ?? "Other";
    return { key: channel, label: channel };
  });

  let hasCategorized = false;
  const byCategoryOrWatch = buildBreakdown(soldEntries, (entry) => {
    const watchName = lookupWatchName(entry.flip.watchId, options.watchNames);
    if (watchName) {
      hasCategorized = true;
      return { key: `watch:${entry.flip.watchId}`, label: watchName };
    }
    const category = entry.flip.listing?.category?.trim();
    if (category) {
      hasCategorized = true;
      return { key: `cat:${category.toLowerCase()}`, label: category };
    }
    if (entry.flip.watchId) {
      hasCategorized = true;
      return { key: `watch:${entry.flip.watchId}`, label: entry.flip.watchId };
    }
    return { key: "uncategorized", label: "Uncategorized" };
  });

  // --- Profit distribution (when >= 3 sold flips) ---
  let profitDistribution: ProfitBucket[] = [];
  if (soldCount >= 3) {
    const targetBuckets = Math.min(8, Math.max(4, Math.round(Math.sqrt(soldCount) * 2)));
    const rawBuckets = histogram(nets, targetBuckets);
    profitDistribution = rawBuckets.map((bucket, index) => {
      const lo = round2(bucket.lo);
      const hi = round2(bucket.hi);
      const negative = hi <= 0 && lo <= 0;
      const mixed = lo < 0 && hi > 0;
      return {
        key: `${lo}-${hi}-${index}`,
        lo,
        hi,
        count: bucket.n,
        share: bucket.n / soldCount,
        negative,
        mixed,
      };
    });
  }

  // --- Days-to-sell distribution (when >= 3 sold flips with valid days) ---
  let daysToSellDistribution: DaysToSellBucket[] = [];
  if (validDays.length >= 3) {
    const validEntries = soldEntries.filter((entry) => entry.daysToSell !== null);
    daysToSellDistribution = DAYS_BUCKET_DEFS.map((def) => {
      const inBucket = validEntries.filter((entry) => {
        const d = entry.daysToSell!;
        return d >= def.minDays && (def.maxDays === null || d <= def.maxDays);
      });
      const avgP = inBucket.length ? round2(inBucket.reduce((sum, e) => sum + e.net, 0) / inBucket.length) : null;
      return {
        key: def.key,
        label: def.label,
        minDays: def.minDays,
        maxDays: def.maxDays,
        count: inBucket.length,
        share: inBucket.length / validEntries.length,
        avgProfit: avgP,
      };
    });
  }

  // --- Profit vs. days scatter points ---
  const scatterPoints: ProfitDaysPoint[] = soldEntries
    .filter((entry) => entry.daysToSell !== null)
    .map((entry) => ({
      id: entry.flip.id,
      title: entry.flip.title,
      daysToSell: entry.daysToSell!,
      net: entry.net,
      roi: entry.roi,
      soldOn: entry.soldOn,
      saleChannel: entry.flip.saleChannel,
    }))
    .sort((a, b) => a.daysToSell - b.daysToSell || b.net - a.net || a.id - b.id);

  return {
    kpis: {
      soldCount,
      openCount,
      totalRealizedProfit,
      totalRevenue,
      soldCost,
      totalFeesAndSaleCosts,
      openCost,
      totalInvested,
      overallRoi,
      avgProfit: avgProfitRaw === null ? null : round2(avgProfitRaw),
      medianProfit: medianProfitRaw === null ? null : round2(medianProfitRaw),
      profitableCount,
      breakevenCount,
      lossCount,
      winRate,
      avgDaysToSell: avgDaysRaw === null ? null : round1(avgDaysRaw),
      medianDaysToSell: medianDaysRaw === null ? null : round1(medianDaysRaw),
      bestFlip,
      worstFlip,
    },
    cumulativeProfit,
    monthly,
    bySaleChannel,
    byBuyChannel,
    byCategoryOrWatch,
    hasCategorized,
    profitDistribution,
    daysToSellDistribution,
    scatterPoints,
  };
}
