/**
 * `requantify` — recompute the unit count of every current classification from what is already in
 * the database (listing title + description, the stored Jev answers), with no API calls.
 *
 * Why it exists: `unit_price = price / MAX(quantity, 1)`, so a stored quantity is a factor on the
 * price. Jev alone gets it wrong in both directions (a "Zestaw 100 sztuk" answered as 1, a model
 * number answered as 2 units), and the mapping has changed since those rows were written. This
 * command re-derives every count with `reconcileQuantity` and reports what it would change.
 *
 * Guarantees:
 *  - no network: nothing here calls Jev or OLX.
 *  - manual corrections always win: a listing whose correction sets a quantity is never touched
 *    (the `listing_effective` view would ignore the column anyway).
 *  - `--dry-run` writes nothing and prints the same summary.
 */

import { bumpEpoch, config, groupQuantiles, SUBCAT_BY_SLUG, type DB } from "./index";
import { storedJevQuantity } from "./classify";
import { reconcileQuantity, type ReconcileReason } from "./lots";

export type RequantifyOptions = {
  /** Report only: no UPDATE is executed. */
  dryRun?: boolean;
  /** Cap the number of classifications examined (for a quick look). */
  limit?: number;
};

/** One row to rewrite: the classification id, its listing (for the price) and the two counts. */
type QuantityUpdate = { id: number; listingId: number; quantity: number | null; before: number | null };

export type MedianChange = {
  productKey: string;
  n: number;
  before: number | null;
  after: number | null;
};

export type RequantifyResult = {
  checked: number;
  /** rows whose stored quantity differs from the recomputed one */
  changed: number;
  raised: number;
  lowered: number;
  /** listings with a manual correction quantity: never touched */
  skippedCorrected: number;
  /** product keys whose ask median moves, biggest relative move first */
  medians: MedianChange[];
  byReason: Partial<Record<ReconcileReason, number>>;
  dryRun: boolean;
};

type Row = {
  id: number;
  listing_id: number;
  quantity: number | null;
  answers: string | null;
  subcat: string;
  title: string;
  description: string;
  price_value: number | null;
  correction_quantity: number | null;
};

export function requantifyAll(db: DB, opts: RequantifyOptions = {}): RequantifyResult {
  const dryRun = !!opts.dryRun;
  const where = opts.limit ? "LIMIT ?" : "";
  const sql = `
      SELECT c.id, c.listing_id, c.quantity, c.answers, l.subcat, l.title, l.description, l.price_value,
             r.quantity AS correction_quantity
      FROM classifications c
      JOIN listings l ON l.id = c.listing_id
      LEFT JOIN corrections r ON r.listing_id = l.id
      WHERE c.is_current = 1
      ORDER BY c.id
      ${where}`;
  const rows = opts.limit ? db.$client.query<Row, [number]>(sql).all(opts.limit) : db.$client.query<Row, []>(sql).all();

  const byReason: Partial<Record<ReconcileReason, number>> = {};
  const updates: QuantityUpdate[] = [];
  let checked = 0;
  let skippedCorrected = 0;

  for (const r of rows) {
    const sc = SUBCAT_BY_SLUG.get(r.subcat);
    // OLX-label-only subcategories have no Jev quantity at all: nothing to reconcile.
    if (!sc || sc.mode.kind === "olx") continue;
    checked++;
    if (r.correction_quantity !== null) {
      skippedCorrected++;
      continue;
    }
    const jev = storedJevQuantity(r.answers, sc);
    const next = reconcileQuantity({
      jevQuantity: jev,
      title: r.title,
      description: r.description,
      subcat: sc.slug,
      lotPriced: sc.lotPriced,
    });
    byReason[next.reason] = (byReason[next.reason] ?? 0) + 1;
    if (next.quantity === r.quantity) continue;
    updates.push({ id: r.id, listingId: r.listing_id, quantity: next.quantity, before: r.quantity });
  }

  const medians = medianChanges(db, updates);

  if (!dryRun && updates.length) {
    const upd = db.$client.prepare(`UPDATE classifications SET quantity = ? WHERE id = ?`);
    db.$client.transaction(() => {
      for (const u of updates) upd.run(u.quantity, u.id);
      bumpEpoch(db.$client); // unit prices moved
    })();
  }

  const raised = updates.filter((u) => (u.quantity ?? 1) > (u.before ?? 1)).length;
  return {
    checked,
    changed: updates.length,
    raised,
    lowered: updates.length - raised,
    skippedCorrected,
    medians,
    byReason,
    dryRun,
  };
}

/**
 * How the ask median of the affected products moves. Uses the same trimming and minimum sample
 * size as `computeStats`, so the numbers read like the ones on the dashboard.
 */
export function medianChanges(db: DB, updates: QuantityUpdate[], limit = 10): MedianChange[] {
  if (!updates.length) return [];
  const nextById = new Map(updates.map((u) => [u.listingId, u.quantity ?? 1]));
  const keys = new Set<string>();
  for (let i = 0; i < updates.length; i += 400) {
    const ids = updates.slice(i, i + 400).map((u) => u.listingId);
    const found = db.$client
      .query<{ product_key: string }, number[]>(`SELECT product_key FROM listing_effective WHERE id IN (${ids.map(() => "?").join(",")}) AND product_key IS NOT NULL`)
      .all(...ids);
    for (const f of found) keys.add(f.product_key);
  }
  if (!keys.size) return [];

  const keyList = [...keys];
  const rows: { id: number; product_key: string; quantity: number; price: number; excluded: number; status: string }[] = [];
  for (let i = 0; i < keyList.length; i += 200) {
    const chunk = keyList.slice(i, i + 200);
    rows.push(
      ...db.$client
        .query<{ id: number; product_key: string; quantity: number; price: number; excluded: number; status: string }, (string | number)[]>(
          `SELECT id, product_key, quantity, price_value AS price, excluded, status
           FROM listing_effective
           WHERE product_key IN (${chunk.map(() => "?").join(",")})
             AND status = 'active' AND excluded = 0 AND price_value > 1`,
        )
        .all(...chunk),
    );
  }

  const before = new Map<string, number[]>();
  const after = new Map<string, number[]>();
  for (const r of rows) {
    const q = Math.max(r.quantity, 1);
    const next = nextById.get(r.id);
    const qAfter = Math.max(next ?? q, 1);
    (before.get(r.product_key) ?? before.set(r.product_key, []).get(r.product_key)!).push(r.price / q);
    (after.get(r.product_key) ?? after.set(r.product_key, []).get(r.product_key)!).push(r.price / qAfter);
  }

  const minN = Math.max(1, config.statsMinN);
  const out: MedianChange[] = [];
  for (const [productKey, values] of before) {
    const b = groupQuantiles(values, [0.5], { k: config.statsTrimK, minN }).q[0] ?? null;
    const a = groupQuantiles(after.get(productKey) ?? [], [0.5], { k: config.statsTrimK, minN }).q[0] ?? null;
    if (b === a) continue;
    out.push({ productKey, n: values.length, before: b, after: a });
  }
  // Biggest relative move first; a move from null to a number counts as the largest.
  const score = (m: MedianChange) => (m.before && m.after ? Math.abs(Math.log(m.after / m.before)) : 99);
  return out.sort((x, y) => score(y) - score(x)).slice(0, limit);
}

/** Human-readable report: what the command prints on stdout. */
export function formatRequantify(r: RequantifyResult): string {
  const lines: string[] = [];
  const pln = (v: number | null) => (v === null ? "—" : `${v.toFixed(2)} zł`);
  lines.push(`requantify${r.dryRun ? " (dry run: nothing written)" : ""}`);
  lines.push(`  classifications checked : ${r.checked}`);
  lines.push(`  quantity changed        : ${r.changed}  (up ${r.raised}, down ${r.lowered})`);
  if (r.skippedCorrected) lines.push(`  skipped (corrections)   : ${r.skippedCorrected} — a manual quantity always wins`);
  const reasons = Object.entries(r.byReason)
    .filter(([, n]) => n)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([k, n]) => `${k}=${n}`)
    .join(" ");
  if (reasons) lines.push(`  reasons                 : ${reasons}`);
  if (r.medians.length) {
    lines.push("", "  ask median per product (active, non-excluded):");
    for (const m of r.medians) lines.push(`    ${m.productKey.padEnd(28)} n=${String(m.n).padStart(3)}  ${pln(m.before)} → ${pln(m.after)}`);
  }
  return lines.join("\n");
}
