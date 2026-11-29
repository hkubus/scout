import { bumpEpoch, SUBCAT_BY_SLUG, type DB, olxFallbackKey } from "./index";
import type { OlxOffer } from "./olx";
import { paramMap } from "./parse";

/**
 * Recompute `listings.fallback_key` for the OLX-param subcategories from the stored raw offer.
 *
 * Those five subcategories get their product key at crawl time (`offerToListing`), so a listing
 * only ever gets a better key when it is re-crawled — i.e. practically never, since the crawler
 * stores one row per offer and only rewrites it when the ad changes. This backfill recomputes the
 * key for every stored listing from the `raw` JSON it already carries: no network, no Jev, prices
 * and everything else untouched, and it can be re-run at any time (idempotent).
 *
 * `--dry-run` writes nothing and reports per subcategory what would change.
 */

type Row = { id: number; title: string; fallback_key: string | null; raw: string };

type Counts = {
  subcat: string;
  rows: number;
  /** Listings with a non-null key before / after. */
  keyedBefore: number;
  keyedAfter: number;
  /** Rows whose key string changes (including rows that gain or lose a key). */
  changed: number;
  gained: number;
  lost: number;
  /** Distinct key strings before / after. */
  keysBefore: number;
  keysAfter: number;
  /** Rows that could not be re-read (no raw offer / broken JSON); left alone. */
  skipped: number;
};

export type RekeyReport = {
  dryRun: boolean;
  written: number;
  totals: Omit<Counts, "subcat">;
  subcats: Counts[];
  /** A few real examples per subcategory: "<key> <= <title>". */
  samples: { subcat: string; lines: string[] }[];
  /** The most common key transitions per subcategory, "old -> new" with a count. */
  transitions: { subcat: string; lines: string[] }[];
};

export type RekeyOptions = {
  /** Report only, write nothing. */
  dryRun?: boolean;
  /** Restrict to these subcategory slugs (default: every olx-mode subcategory). */
  subcats?: string[];
};

const SAMPLE_LIMIT = 4;
const TRANSITION_LIMIT = 5;

/** Subcategories whose product key comes from OLX params (see subcats.ts, mode.kind = "olx"). */
export function olxKeyedSubcats(): string[] {
  return [...SUBCAT_BY_SLUG.values()].filter((s) => s.mode.kind === "olx").map((s) => s.slug);
}

export function rekeyFallbackKeys(db: DB, opts: RekeyOptions = {}): RekeyReport {
  const dryRun = opts.dryRun === true;
  const wanted = opts.subcats?.length ? opts.subcats : olxKeyedSubcats();
  const subcats = wanted.filter((s) => SUBCAT_BY_SLUG.get(s)?.mode.kind === "olx");
  const sqlite = db.$client;

  const report: RekeyReport = {
    dryRun,
    written: 0,
    totals: { rows: 0, keyedBefore: 0, keyedAfter: 0, changed: 0, gained: 0, lost: 0, keysBefore: 0, keysAfter: 0, skipped: 0 },
    subcats: [],
    samples: [],
    transitions: [],
  };

  // Distinct key strings are counted across all subcategories for the total row.
  const allKeysBefore = new Set<string>();
  const allKeysAfter = new Set<string>();

  const update = sqlite.query("UPDATE listings SET fallback_key = ? WHERE id = ?");
  const write = sqlite.transaction((rows: { id: number; key: string | null }[]) => {
    for (const r of rows) update.run(r.key, r.id);
    bumpEpoch(sqlite); // product keys moved
    return rows.length;
  });

  for (const subcat of subcats) {
    // One pass per subcategory, reading the raw offer (the params column holds labels, not keys).
    const rows = sqlite
      .query<Row, [string]>(`SELECT id, title, fallback_key, raw FROM listings WHERE subcat = ?`)
      .all(subcat);

    const counts: Counts = {
      subcat,
      rows: rows.length,
      keyedBefore: 0,
      keyedAfter: 0,
      changed: 0,
      gained: 0,
      lost: 0,
      keysBefore: 0,
      keysAfter: 0,
      skipped: 0,
    };
    const keysBefore = new Set<string>();
    const keysAfter = new Set<string>();
    const pending: { id: number; key: string | null }[] = [];
    const samples: string[] = [];
    const moves = new Map<string, number>();

    for (const row of rows) {
      if (row.fallback_key) {
        counts.keyedBefore++;
        keysBefore.add(row.fallback_key);
      }
      let params: Record<string, string>;
      try {
        params = paramMap(JSON.parse(row.raw) as OlxOffer);
      } catch {
        counts.skipped++;
        continue; // broken/empty raw: keep whatever is stored rather than dropping a key
      }
      const key = olxFallbackKey(subcat, params, row.title);
      const before = row.fallback_key;
      if (key) {
        counts.keyedAfter++;
        keysAfter.add(key);
      }
      if (key === before) continue;
      counts.changed++;
      if (!before && key) counts.gained++;
      if (before && !key) counts.lost++;
      const move = `${before ?? "(none)"} -> ${key ?? "(none)"}`;
      moves.set(move, (moves.get(move) ?? 0) + 1);
      if (!before && key && samples.length < SAMPLE_LIMIT) samples.push(`${key}  <=  ${row.title.slice(0, 72)}`);
      pending.push({ id: row.id, key });
    }

    for (const k of keysBefore) allKeysBefore.add(`${subcat}:${k}`);
    for (const k of keysAfter) allKeysAfter.add(`${subcat}:${k}`);
    counts.keysBefore = keysBefore.size;
    counts.keysAfter = keysAfter.size;
    report.subcats.push(counts);
    for (const k of Object.keys(counts) as (keyof Counts)[]) {
      if (k === "subcat") continue;
      (report.totals as Record<string, number>)[k] = ((report.totals as Record<string, number>)[k] ?? 0) + counts[k];
    }
    if (samples.length) report.samples.push({ subcat, lines: samples });
    const top = [...moves.entries()].sort((a, b) => b[1] - a[1]).slice(0, TRANSITION_LIMIT);
    if (top.length) report.transitions.push({ subcat, lines: top.map(([move, n]) => `${String(n).padStart(5)}  ${move}`) });

    if (!dryRun && pending.length) {
      // One transaction per subcategory: a 5k-row rewrite is ~10 ms, and a failure leaves nothing half-done.
      report.written += write(pending);
    }
  }

  report.totals.keysBefore = allKeysBefore.size;
  report.totals.keysAfter = allKeysAfter.size;
  return report;
}

export function formatRekeyReport(r: RekeyReport): string {
  const head = ["subcategory", "rows", "keyed before", "keyed after", "changed", "gained", "lost", "keys"];
  const table = r.subcats.map((c) => [
    c.subcat,
    String(c.rows),
    String(c.keyedBefore),
    String(c.keyedAfter),
    String(c.changed),
    String(c.gained),
    String(c.lost),
    `${c.keysBefore} -> ${c.keysAfter}`,
  ]);
  const t = r.totals;
  table.push(["total", String(t.rows), String(t.keyedBefore), String(t.keyedAfter), String(t.changed), String(t.gained), String(t.lost), `${t.keysBefore} -> ${t.keysAfter}`]);
  const widths = head.map((h, i) => Math.max(h.length, ...table.map((row) => row[i]!.length)));
  const line = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ");

  const out: string[] = [];
  out.push(r.dryRun ? "rekey --dry-run: nothing written" : `rekey: ${r.written} listing(s) updated`);
  out.push("");
  out.push(line(head));
  for (const row of table) out.push(line(row));
  if (t.skipped) out.push("", `${t.skipped} listing(s) skipped: no parsable raw offer stored`);
  for (const t2 of r.transitions) {
    out.push("", `${t2.subcat}: most common key changes`);
    for (const l of t2.lines) out.push(`  ${l}`);
  }
  for (const s of r.samples) {
    out.push("", `${s.subcat}: newly keyed (sample)`);
    for (const l of s.lines) out.push(`  ${l}`);
  }
  return out.join("\n");
}
