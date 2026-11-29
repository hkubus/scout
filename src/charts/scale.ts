/**
 * Chart maths: scales, ticks, paths, bar layout, histograms and the colour slot per
 * subcategory. Pure and DOM-free, so every rule here is unit tested; components/charts.tsx only
 * draws what these functions return.
 */

export type Scale = (v: number) => number;

/** A linear map from a domain to a pixel range. A flat domain maps to the middle of the range. */
export function linearScale([d0, d1]: [number, number], [r0, r1]: [number, number]): Scale {
  if (d1 === d0) return () => (r0 + r1) / 2;
  const k = (r1 - r0) / (d1 - d0);
  return (v) => r0 + (v - d0) * k;
}

/**
 * The y domain for a set of values: min to max, padded by `pad` of the span so the line never
 * touches the frame, and padded by ±5% of the value when every value is the same. With
 * `zero`, the domain starts at 0 (bars must).
 */
export function paddedExtent(values: (number | null | undefined)[], opts: { zero?: boolean; pad?: number } = {}): [number, number] {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!nums.length) return [0, 1];
  let lo = Math.min(...nums);
  let hi = Math.max(...nums);
  if (opts.zero) lo = Math.min(0, lo);
  if (hi === lo) {
    const d = Math.abs(hi) * 0.05 || 1;
    return opts.zero ? [lo, hi + d] : [lo - d, hi + d];
  }
  const pad = (hi - lo) * (opts.pad ?? 0.08);
  return [opts.zero ? lo : lo - pad, hi + pad];
}

/** The 1-2-2.5-5 step at or above `raw`. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.9999) ?? 10 * mag;
}

/** Round tick values from 0 to at least `max`. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0];
  const step = niceStep(max / count);
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

/**
 * Scout's three gridlines: a domain stretched to round numbers and its low, middle and high
 * ticks. Returns the widened domain so the lines land exactly on the labels.
 */
export function threeTicks([lo, hi]: [number, number]): { domain: [number, number]; ticks: number[] } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { domain: [0, 1], ticks: [0, 0.5, 1] };
  if (hi <= lo) hi = lo + (Math.abs(lo) * 0.1 || 1);
  const step = niceStep((hi - lo) / 2);
  const a = Math.floor(lo / step) * step;
  let b = a + 2 * step;
  if (b < hi) b = a + 2 * niceStep((hi - a) / 2);
  const mid = (a + b) / 2;
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  return { domain: [round(a), round(b)], ticks: [round(a), round(mid), round(b)] };
}

/** First, middle and last index: the x labels Scout prints under a time series. */
export function xLabelIndices(n: number): number[] {
  if (n <= 0) return [];
  if (n === 1) return [0];
  if (n === 2) return [0, 1];
  return [0, Math.floor((n - 1) / 2), n - 1];
}

/** SVG path through the points; a null value breaks the line instead of inventing a value. */
export function linePath(xs: number[], ys: (number | null)[]): string {
  let d = "";
  let pen = false;
  for (let i = 0; i < xs.length; i++) {
    const y = ys[i];
    if (y === null || y === undefined || !Number.isFinite(y)) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${round1(xs[i]!)} ${round1(y)}`;
    pen = true;
  }
  return d;
}

/**
 * A closed band between a low and a high series (the middle 50% shading). Runs of points with
 * both values become separate polygons, so a gap in the data is a gap in the band.
 */
export function bandPath(xs: number[], lows: (number | null)[], highs: (number | null)[]): string {
  const runs: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const ok = isNum(lows[i]) && isNum(highs[i]);
    if (ok) run.push(i);
    if ((!ok || i === xs.length - 1) && run.length) {
      runs.push(run);
      run = [];
    }
  }
  return runs
    .map((r) => {
      const top = r.map((i) => `${round1(xs[i]!)} ${round1(highs[i]!)}`);
      const bottom = [...r].reverse().map((i) => `${round1(xs[i]!)} ${round1(lows[i]!)}`);
      return `M${top.join("L")}L${bottom.join("L")}Z`;
    })
    .join("");
}

/** x positions for `n` evenly spaced points across a plot, with the ends on the edges. */
export function pointXs(n: number, x0: number, x1: number): number[] {
  if (n <= 0) return [];
  if (n === 1) return [(x0 + x1) / 2];
  return Array.from({ length: n }, (_, i) => x0 + ((x1 - x0) * i) / (n - 1));
}

/**
 * Bar slots: `n` categories across `width`, each with `groups` bars side by side. The gap
 * between categories is a share of the slot and never below one pixel.
 */
export function barLayout(n: number, width: number, groups = 1, gapShare = 0.28): { slot: number; bar: number; x: (i: number, g?: number) => number; center: (i: number) => number } {
  const slot = n > 0 ? width / n : width;
  const gap = Math.max(1, slot * (n > 40 ? 0.18 : gapShare));
  const inner = Math.max(1, slot - gap);
  const bar = Math.max(1, (inner - (groups - 1) * Math.min(2, inner * 0.06)) / groups);
  const innerGap = groups > 1 ? (inner - bar * groups) / (groups - 1) : 0;
  return {
    slot,
    bar,
    x: (i, g = 0) => i * slot + gap / 2 + g * (bar + innerGap),
    center: (i) => i * slot + slot / 2,
  };
}

/** Which of `n` evenly spaced slots a pointer at `px` (0…width) is over. */
export function slotAt(px: number, width: number, n: number): number {
  if (n <= 0 || width <= 0) return -1;
  return Math.max(0, Math.min(n - 1, Math.floor((px / width) * n)));
}

/** Nearest of `n` evenly spaced points (ends on the edges) to a pointer at `px`. */
export function pointAt(px: number, width: number, n: number): number {
  if (n <= 0 || width <= 0) return -1;
  if (n === 1) return 0;
  return Math.max(0, Math.min(n - 1, Math.round((px / width) * (n - 1))));
}

export type Bucket = { lo: number; hi: number; n: number };

/**
 * Histogram of prices: p5–p95 split into about `target` buckets of a round width, with the
 * outliers folded into the end buckets so every value is counted.
 */
export function histogram(values: number[], target = 12): Bucket[] {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return [];
  const lo = s[Math.floor(s.length * 0.05)]!;
  const hi = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!;
  if (hi <= lo) return [{ lo, hi: lo, n: s.length }];
  const step = niceStep((hi - lo) / target);
  const start = Math.floor(lo / step) * step;
  const last = Math.max(0, Math.ceil((hi - start) / step) - 1);
  const counts = new Array<number>(last + 1).fill(0);
  for (const v of s) counts[Math.min(Math.max(Math.floor((v - start) / step), 0), last)]!++;
  return counts.map((n, i) => ({ lo: start + i * step, hi: start + (i + 1) * step, n }));
}

/** Week over week: the last 7 values against the 7 before; null without two full weeks. */
export function weekOverWeek(values: number[]): { last: number; prev: number; delta: number | null } {
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const last = sum(values.slice(-7));
  if (values.length < 14) return { last, prev: 0, delta: null };
  const prev = sum(values.slice(-14, -7));
  return { last, prev, delta: prev > 0 ? last / prev - 1 : null };
}

/** Trailing mean over `window` points; null until the window is full, so the line never guesses. */
export function trailingMean(values: number[], window = 7): (number | null)[] {
  if (window < 2) return values.map((v) => v);
  return values.map((_, i) => {
    if (i < window - 1) return null;
    let sum = 0;
    for (let j = i - window + 1; j <= i; j++) sum += values[j] ?? 0;
    return sum / window;
  });
}

/** Keep the `max` biggest rows and fold the rest into one tail row ("Other (6 regions)"). */
export function collapseTail<T extends { n: number }>(rows: T[], max: number): { rows: T[]; tail?: { n: number; count: number } } {
  if (rows.length <= max) return { rows };
  const rest = rows.slice(max);
  return { rows: rows.slice(0, max), tail: { n: rest.reduce((a, r) => a + r.n, 0), count: rest.length } };
}

/**
 * Log-scale axis for prices that span orders of magnitude (a 100 zł GT 710 next to a 28k zł
 * RTX 5090): equal distances are equal ratios, so every product's spread stays readable.
 */
export function logScale(min: number, max: number) {
  const lo0 = Math.max(1, Number.isFinite(min) ? min : 1);
  const hi0 = Math.max(lo0 * 1.5, Number.isFinite(max) ? max : lo0 * 1.5);
  const decades = Math.log10(hi0 / lo0);
  const mults = decades <= 1.2 ? [1, 1.5, 2, 3, 5, 7] : decades <= 3 ? [1, 2, 5] : [1, 3];
  const cands: number[] = [];
  for (let e = Math.floor(Math.log10(lo0)) - 1; e <= Math.ceil(Math.log10(hi0)) + 1; e++) for (const m of mults) cands.push(m * 10 ** e);
  const lo = [...cands].reverse().find((c) => c <= lo0) ?? lo0;
  const hi = cands.find((c) => c >= hi0) ?? hi0;
  const pos = (v: number) => (Math.log(Math.min(hi, Math.max(lo, v))) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  return { ticks: cands.filter((c) => c >= lo && c <= hi), pos, lo, hi };
}

/** How a tick label sits on its tick: centred, or starting / ending at it near an edge. */
export type LabelAnchor = "start" | "middle" | "end";

/**
 * Centre each label on its tick, unless that would push it past an end of the plot; then pin it
 * to that end. HTML axes (the price ladder) render labels this way so none is clipped.
 */
export function labelAnchors(positions: number[], widths: number[], plotPx: number): LabelAnchor[] {
  return positions.map((p, i) => {
    const x = p * plotPx;
    const half = (widths[i] ?? 0) / 2;
    return x - half < 0 ? "start" : x + half > plotPx ? "end" : "middle";
  });
}

/**
 * Which of a set of labels, positioned 0…1 along an axis, fit without touching. Greedy from the
 * left; the last label always survives because it is the one the eye looks for. Pass the anchors
 * the labels are drawn with, or every label is taken as centred on its tick.
 */
export function thinLabels(positions: number[], widths: number[], plotPx: number, gap = 6, anchors?: LabelAnchor[]): number[] {
  const span = (i: number): [number, number] => {
    const x = (positions[i] ?? 0) * plotPx;
    const w = widths[i] ?? 0;
    const a = anchors?.[i] ?? "middle";
    return a === "start" ? [x, x + w] : a === "end" ? [x - w, x] : [x - w / 2, x + w / 2];
  };
  const kept: number[] = [];
  let prevRight = -Infinity;
  for (let i = 0; i < positions.length; i++) {
    const [left, right] = span(i);
    if (left >= prevRight + gap) {
      kept.push(i);
      prevRight = right;
    }
  }
  const last = positions.length - 1;
  if (last >= 0 && kept[kept.length - 1] !== last) {
    const lastLeft = span(last)[0];
    while (kept.length) {
      if (span(kept[kept.length - 1]!)[1] < lastLeft - gap) break;
      kept.pop();
    }
    kept.push(last);
  }
  return kept;
}

// --- colour follows the entity ------------------------------------------------------------

/**
 * A stable palette slot per subcategory, so "RAM" is the same colour in the ladder, a legend
 * and next month. The eight big subcategories get the eight categorical slots; everything else
 * shares the neutral "other" colour and always carries a text tag, so colour is never the only cue.
 */
export const SUBCAT_SERIES: Record<string, number> = { gpu: 0, cpu: 1, ram: 2, psu: 3, mobo: 4, disk: 5, cooling: 6, case: 7 };

export type SeriesSlot = number | "other";

export function subcatSeries(slug: string | null | undefined): SeriesSlot {
  return slug && slug in SUBCAT_SERIES ? SUBCAT_SERIES[slug]! : "other";
}

/** The class that sets `--c` to the subcategory's colour. */
export function seriesClass(slug: string | null | undefined): string {
  return `viz-c${subcatSeries(slug)}`;
}

/** Short tag for the ladder's subcategory column. */
export const SUBCAT_TAG: Record<string, string> = {
  gpu: "GPU",
  cpu: "CPU",
  ram: "RAM",
  psu: "PSU",
  mobo: "MOBO",
  disk: "DISK",
  cooling: "COOL",
  case: "CASE",
  optical: "ODD",
  "laptop-battery": "BATT",
  "laptop-keyboard": "KB",
  "laptop-screen": "LCD",
  other: "OTHER",
};

/** The subcategory slug of a product key ("gpu:rtx-3080" → "gpu"). */
export function subcatOf(key: string): string {
  return key.split(":")[0] ?? "";
}

/** Product names repeat the subcategory ("Laptop keyboards: hp …"); drop it when it is redundant. */
export function stripSubcatPrefix(name: string, subcatName?: string | null): string {
  if (!subcatName) return name;
  const prefix = `${subcatName}: `;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

// --- axis labels ---------------------------------------------------------------------------

const plNum = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 0 });

/** Compact axis label in the dashboard's short forms: 950, 1,5k, 20k, 1,2M (no Polish "tys."). */
export function compact(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs < 1000) return plNum.format(Math.round(n));
  const [v, unit] = abs < 1_000_000 ? [n / 1000, "k"] : [n / 1_000_000, "M"];
  return `${String(Math.round(v * 10) / 10).replace(".", ",")}${unit}`;
}

export const compactPln = (n: number) => `${compact(n)} zł`;

const isNum = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
const round1 = (v: number) => Math.round(v * 10) / 10;
