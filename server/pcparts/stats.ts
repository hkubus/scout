export function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/** Unrounded quantile; see quantileSorted. */
function rawQuantile(sorted: readonly number[], p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  // Clamp so p = NaN / out of range cannot produce NaN or undefined indexes.
  const pp = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0.5;
  // Type-7 (R default, Excel PERCENTILE.INC, numpy default): idx = (n - 1) * p, linear
  // interpolation between the neighbouring order statistics. n = 4, p = 0.5 gives the mean
  // of the two middle values; n = 1 gives that single value.
  const idx = (n - 1) * pp;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return a + (b - a) * (idx - lo);
}

/** Ordered quantile (p in 0..1) of an ascending-sorted array, rounded to grosze; null when empty. */
export function quantileSorted(sorted: readonly number[], p: number): number | null {
  const q = rawQuantile(sorted, p);
  return q === null ? null : round2(q);
}

/** Linear-interpolated percentile (p in 0..1) of an unsorted array; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return null;
  return quantileSorted(clean.sort(ascending), p);
}

/** Several percentiles of one array, with a single sort. */
export function percentiles(values: readonly number[], ps: readonly number[]): (number | null)[] {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return ps.map(() => null);
  clean.sort(ascending);
  return ps.map((p) => quantileSorted(clean, p));
}

export const median = (v: readonly number[]) => percentile(v, 0.5);

const ascending = (a: number, b: number) => a - b;

/** First index whose value is >= target in an ascending-sorted array. */
function lowerBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index whose value is > target in an ascending-sorted array. */
function upperBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export type TrimOptions = {
  /**
   * Tukey fence multiplier, applied in log space. 1.5 = the classic "far out" fence,
   * 3 = only very extreme values. 0 (or negative) disables trimming.
   */
  k?: number;
  /** Groups with fewer values than this are returned untouched: an IQR of 3 points is noise. */
  minN?: number;
  /** Values below this are dropped whatever the fences say (0 disables the floor). */
  minValue?: number;
};

export type TrimResult = {
  /** Surviving values, ascending. */
  values: number[];
  /** How many values were kept (== values.length). */
  keptN: number;
  /** How many values the fences cut. */
  droppedN: number;
  /** Fences in price (not log) space, or null when the group was not trimmed. */
  fences: { low: number; high: number } | null;
  /** Why the fences look the way they do. */
  rule: "off" | "small" | "flat" | "iqr";
};

/**
 * Drop price outliers from one product × condition group with Tukey fences computed in log space.
 *
 * Prices are multiplicative, so an IQR on `log(price)` behaves far better than on raw złoty: one
 * `1 zł` or `99 999 zł` listing next to a group of 800–1200 zł asks lands outside the fence and is
 * cut, while the same listing in linear space would barely move the fence at all. The fences are
 * deliberately generous (k = 1.5 in log space ≈ ×4 around the core of the distribution), so only
 * listings that no longer describe the same product are removed.
 *
 * Groups where at least half of the observations share one price have IQR = 0; the fences are
 * meaningless there, so nothing is trimmed (rule "flat"). Groups below `minN` observations are
 * returned untouched as well (rule "small").
 */
export function trimOutliers(values: readonly number[], opts: TrimOptions = {}): TrimResult {
  const k = opts.k ?? 1.5;
  const minN = opts.minN ?? 5;
  const minValue = opts.minValue ?? 0;
  const clean = values.filter((v) => Number.isFinite(v) && v > 0).sort(ascending);
  const floor = minValue > 0 ? Math.log(minValue) : -Infinity;
  // `clean` is ascending and log is monotonic, so `logs` is ascending too: one sort serves both
  // the quartiles and the binary-search fence lookups.
  const logs = clean.map(Math.log);
  const untrimmed = (rule: TrimResult["rule"]): TrimResult => {
    const from = Number.isFinite(floor) ? lowerBound(logs, floor) : 0;
    const kept = clean.slice(from);
    return { values: kept, keptN: kept.length, droppedN: clean.length - kept.length, fences: null, rule };
  };
  if (k <= 0) return untrimmed("off");
  if (clean.length < Math.max(3, minN)) return untrimmed("small");

  const q1 = rawQuantile(logs, 0.25)!;
  const q3 = rawQuantile(logs, 0.75)!;
  const iqr = q3 - q1;
  // At least half of the group asking the same price (typical for accessories and single-capacity
  // memory) makes the IQR zero and the fences meaningless. Nothing is trimmed then: that shared
  // price is the median anyway, whatever the few stragglers say.
  if (iqr <= 1e-9) return untrimmed("flat");
  const low = q1 - k * iqr;
  const high = q3 + k * iqr;
  const rule: TrimResult["rule"] = "iqr";

  // Everything below the floor (if any) plus everything outside the fences is cut.
  const from = lowerBound(logs, Number.isFinite(floor) ? Math.max(low, floor) : low);
  const to = upperBound(logs, high);
  const kept = clean.slice(from, Math.max(from, to));
  if (!kept.length) return untrimmed("small"); // fences would erase the group: keep it whole
  return {
    values: kept,
    keptN: kept.length,
    droppedN: clean.length - kept.length,
    fences: { low: round2(Math.exp(low)), high: round2(Math.exp(high)) },
    rule,
  };
}

export type GroupQuantiles = {
  /** Observations in the group (after dropping non-finite values). */
  n: number;
  /** Observations left after trimming. */
  keptN: number;
  /** The requested quantiles, null when the group is too small to publish. */
  q: (number | null)[];
};

export type QuantileOptions = TrimOptions & {
  /**
   * Publish percentiles only from this many observations on. Below it every quantile comes back
   * null: a "median" of one or two listings is a listing, not a market price.
   */
  minN?: number;
};

/**
 * One pass over one product × condition group: optional outlier trimming, then all requested
 * quantiles from a single sort, plus the minimum-sample-size gate.
 */
export function groupQuantiles(values: readonly number[], ps: readonly number[], opts: QuantileOptions = {}): GroupQuantiles {
  const { k, minN: trimMinN, minValue } = opts;
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return { n: 0, keptN: 0, q: ps.map(() => null) };
  const minN = opts.minN ?? 1;
  const trimmed = trimOutliers(clean, { k, minN: trimMinN, minValue });
  if (clean.length < minN || trimmed.keptN < minN) return { n: clean.length, keptN: trimmed.keptN, q: ps.map(() => null) };
  return { n: clean.length, keptN: trimmed.keptN, q: ps.map((p) => quantileSorted(trimmed.values, p)) };
}

// ---------------------------------------------------------------------------
// Market days (Europe/Warsaw) and window boundaries
// ---------------------------------------------------------------------------

/** `YYYY-MM-DD` in Europe/Warsaw (OLX's market day). One cached formatter: this runs per listing. */
const WARSAW_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const WARSAW_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function marketDay(d: Date = new Date()): string {
  return WARSAW_DAY.format(d);
}

/** Millisecond offset of Europe/Warsaw at instant `t` (3600_000 winter, 7200_000 summer). */
function warsawOffsetMs(t: number): number {
  const second = Math.floor(t / 1000) * 1000;
  const part: Record<string, number> = {};
  for (const p of WARSAW_PARTS.formatToParts(new Date(second))) {
    if (p.type !== "literal") part[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
  return asUtc - second;
}

/** UTC instant at which the market day `day` (YYYY-MM-DD) starts in Europe/Warsaw. */
export function marketDayStart(day: string): Date {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const midnightUtc = Date.UTC(y, m - 1, d);
  // Subtract the local offset; re-check once because the offset itself depends on the instant.
  const offset = warsawOffsetMs(midnightUtc - warsawOffsetMs(midnightUtc));
  return new Date(midnightUtc - offset);
}

/** `day` shifted by whole calendar days (safe across DST: the arithmetic is on the date only). */
export function addMarketDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** Half-open [start, end) UTC ISO instants of market day `day`. */
export function marketDayRange(day: string): { from: string; to: string } {
  return { from: marketDayStart(day).toISOString(), to: marketDayStart(addMarketDays(day, 1)).toISOString() };
}

/**
 * Half-open UTC ISO range covering the last `days` market days, ending with (and including) `day`.
 * Day-aligned on purpose: a rolling `now - 30 * 24h` window slides during the day, so two runs on
 * the same market day would publish different baselines for the same data.
 */
export function marketWindow(day: string, days: number): { fromDay: string; toDay: string; from: string; to: string } {
  const fromDay = addMarketDays(day, -(Math.max(1, Math.floor(days)) - 1));
  return { fromDay, toDay: day, from: marketDayStart(fromDay).toISOString(), to: marketDayStart(addMarketDays(day, 1)).toISOString() };
}

export function isoNow() {
  return new Date().toISOString();
}
