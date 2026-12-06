/**
 * Number and time formatting for the analytics pages, on top of lib.ts's `pln` / `int` / `pct` /
 * `ago`. Pure, so it is unit tested. Real minus signs, Polish digit grouping and decimal comma,
 * Polish dates (as Scout writes them), English words.
 */

const plnFmt = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 0 });
const plnFmt1 = new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 0, maximumFractionDigits: 1 });
const isNum = (n: number | null | undefined): n is number => n !== null && n !== undefined && Number.isFinite(n);
/** Same digit grouping as lib.ts's `pln` / `int`: Intl's no-break spaces become plain spaces. */
const norm = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
/** Fixed decimals with the Polish comma, like `pct` and `money`: 3,2. */
export const decimal = (n: number, digits = 1) => n.toFixed(digits).replace(".", ",");

/** Money, one decimal only where it matters (a 6.5 zł cable should not read as 7 zł). */
export function money(n: number | null | undefined): string {
  if (!isNum(n)) return "—";
  return `${norm(Math.abs(n) < 100 ? plnFmt1.format(n) : plnFmt.format(n))} zł`;
}

export function count(n: number | null | undefined): string {
  return isNum(n) ? norm(plnFmt.format(n)) : "—";
}

/** Signed percentage with a real minus sign: −4,2%, +1,8%. */
export function signed(value: number | null | undefined, digits = 1): string {
  if (!isNum(value)) return "—";
  const v = value * 100;
  const abs = Math.abs(v).toFixed(digits);
  if (Number(abs) === 0) return `${decimal(0, digits)}%`;
  return `${v < 0 ? "−" : "+"}${abs.replace(".", ",")}%`;
}

export function share(n: number | null | undefined, digits = 0): string {
  return isNum(n) ? `${decimal(n * 100, digits)}%` : "—";
}

/** Human duration: 6 h, 3,2 days, 4 months, 2,1 years. */
export function duration(days: number | null | undefined): string {
  if (!isNum(days)) return "—";
  if (days < 1 / 24) return "under an hour";
  if (days < 1) return `${Math.round(days * 24)} h`;
  if (days < 60) return `${days < 10 ? decimal(days) : Math.round(days)} days`;
  if (days < 730) return `${Math.round(days / 30.4)} months`;
  return `${decimal(days / 365)} years`;
}

/** Median listing age on the KPI tiles (Market and Supply say it the same way): 47 days, 3 months, 1,2 years. */
export function medianAge(days: number | null | undefined): string {
  if (!isNum(days)) return "—";
  if (days < 1) return "under a day";
  if (days < 60) return `${Math.round(days)} days`;
  if (days < 730) return `${Math.round(days / 30.4)} months`;
  return `${decimal(days / 365)} years`;
}

/** Short day count for dense cells: 6 h, 3,2 d, 41 d. */
export function shortDays(days: number | null | undefined): string {
  if (!isNum(days)) return "—";
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} h`;
  return `${days < 10 ? decimal(days) : Math.round(days)} d`;
}

/** Listing age: exact under two months, then "4 months" / "4,2 years". */
export function age(value: number | null | undefined): string {
  if (!isNum(value)) return "—";
  return value < 60 ? shortDays(value) : duration(value);
}

const whenFmt = new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Absolute date and time, for tooltips: "3 paź 2026, 14:05". */
export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return whenFmt.format(ms);
}

const axisDayFmt = new Intl.DateTimeFormat("pl-PL", { day: "2-digit", month: "short", timeZone: "UTC" });
const tipDayFmt = new Intl.DateTimeFormat("pl-PL", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

/** Polish short day label for chart axes, as Scout writes them: "03 paź". */
export function axisDay(isoDay: string): string {
  const ms = Date.parse(isoDay.length === 10 ? `${isoDay}T12:00:00Z` : isoDay);
  if (!Number.isFinite(ms)) return isoDay;
  return axisDayFmt.format(ms).replace(/\.$/, "");
}

/** The day in full for tooltips, the axis label plus the year: "03 paź 2026". */
export function tipDay(isoDay: string): string {
  const ms = Date.parse(isoDay.length === 10 ? `${isoDay}T12:00:00Z` : isoDay);
  if (!Number.isFinite(ms)) return isoDay;
  return tipDayFmt.format(ms);
}

/** House rule: fewer than five listings is a hint, not a price. */
export const LOW_SAMPLE = 5;

/** True when a group has ads but the API withheld the percentiles for a small sample. */
export const tooFew = (n: number | null | undefined, median: number | null | undefined) => (n ?? 0) > 0 && (median === null || median === undefined);
