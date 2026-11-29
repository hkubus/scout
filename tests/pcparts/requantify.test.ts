import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { openDb, readEpoch, schema, type DB } from "../../server/pcparts";
import { storedJevQuantity } from "../../server/pcparts/classify";
import { SUBCAT_BY_SLUG } from "../../server/pcparts";
import { formatRequantify, requantifyAll } from "../../server/pcparts/requantify";

/** Jev's stored quantity answer (1..10 levels, index-based). */
function quantityAnswer(units: number): string {
  const index = Math.min(units, 10) - 1;
  const probs: Record<string, number> = {};
  for (let i = 0; i < 10; i++) probs[String(i)] = i === index ? 0.99 : 0.01 / 9;
  return JSON.stringify({ text: { quantity: { type: "score", score: index, probabilities: probs } } });
}

type Seed = {
  id: number;
  title: string;
  description?: string;
  subcat?: string;
  price?: number;
  /** the quantity Jev answered */
  jev?: number | null;
  /** the quantity already stored in classifications */
  stored: number | null;
  /** a manual correction quantity (wins over everything) */
  correction?: number | null;
  product?: string;
  status?: string;
};

function seed(db: DB, rows: Seed[]) {
  for (const r of rows) {
    db.insert(schema.listings)
      .values({
        id: r.id,
        url: `https://www.olx.pl/d/oferta/${r.id}`,
        title: r.title,
        description: r.description ?? "",
        categoryId: 2184,
        subcat: r.subcat ?? "disk",
        priceValue: r.price ?? 100,
        priceCurrency: "PLN",
        priceType: "price",
        params: "[]",
        photos: "[]",
        raw: "{}",
        contentHash: `h${r.id}`,
        changeHash: `c${r.id}`,
        firstSeenAt: "2026-11-01T10:00:00Z",
        lastSeenAt: "2026-11-22T10:00:00Z",
        status: r.status ?? "active",
      })
      .run();
    db.insert(schema.classifications)
      .values({
        listingId: r.id,
        model: "test",
        catalogVersion: "1",
        contentHash: `h${r.id}`,
        productKey: r.product ?? "disk:hdd35-1tb",
        productConf: 0.95,
        condition: "used_working",
        conditionConf: 0.9,
        notSaleProb: 0.01,
        bundleProb: 0.01,
        quantity: r.stored,
        quantityConf: 0.9,
        answers: r.jev === null || r.jev === undefined ? "{}" : quantityAnswer(r.jev),
        isCurrent: true,
      })
      .run();
    if (r.correction !== undefined && r.correction !== null) {
      db.insert(schema.corrections).values({ listingId: r.id, quantity: r.correction, reviewedAt: "2026-11-20T10:00:00Z" }).run();
    }
  }
}

const quantityOf = (db: DB, id: number) =>
  db.$client.query<{ quantity: number | null }, [number]>("SELECT quantity FROM classifications WHERE listing_id = ? AND is_current = 1").get(id)!
    .quantity;

describe("storedJevQuantity", () => {
  test("reads the stored answer back as units", () => {
    const gpu = SUBCAT_BY_SLUG.get("gpu")!;
    expect(storedJevQuantity(quantityAnswer(3), gpu)).toBe(3);
  });

  test("lot-priced subcategories never asked, so the answer is null", () => {
    const ram = SUBCAT_BY_SLUG.get("ram")!;
    expect(storedJevQuantity(quantityAnswer(4), ram)).toBeNull();
  });

  test("garbage answers do not throw", () => {
    expect(storedJevQuantity("{not json", SUBCAT_BY_SLUG.get("gpu")!)).toBeNull();
    expect(storedJevQuantity(null, SUBCAT_BY_SLUG.get("gpu")!)).toBeNull();
  });
});

describe("requantifyAll", () => {
  test("fixes a title lot stored as 1 and the model-number answer stored as 2", () => {
    const db = openDb(":memory:");
    seed(db, [
      // Jev answered 1, the title says 100 → 100 units
      { id: 1, title: "Zestaw 100 sztuk Dysk twardy Toshiba 18TB", price: 99000, jev: 1, stored: 1 },
      // Jev read the model number as 2 units → 1
      { id: 2, title: "Karta graficzna 2 MX400 64MB", price: 100, jev: 2, stored: 2 },
      // already right, nothing to do
      { id: 3, title: "Dysk WD 500GB 2 sztuki", price: 200, jev: 2, stored: 2 },
      // RAM: lot-priced, no unit count at all
      { id: 4, title: "Pamięć RAM DDR4 16GB 2x8GB", subcat: "ram", price: 300, jev: null, stored: null, product: "ram:ddr4-dimm-16gb" },
    ]);

    const epoch = readEpoch(db.$client).epoch;
    const res = requantifyAll(db, { dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(res.checked).toBe(4);
    expect(res.changed).toBe(2);
    expect(res.raised).toBe(1);
    expect(res.lowered).toBe(1);
    // dry run wrote nothing
    expect(quantityOf(db, 1)).toBe(1);
    expect(quantityOf(db, 2)).toBe(2);

    expect(readEpoch(db.$client).epoch).toBe(epoch); // a dry run announces nothing
    const applied = requantifyAll(db);
    expect(applied.changed).toBe(2);
    expect(readEpoch(db.$client).epoch).toBe(epoch + 1); // unit prices moved
    expect(quantityOf(db, 1)).toBe(100);
    expect(quantityOf(db, 2)).toBe(1);
    expect(quantityOf(db, 4)).toBeNull();
  });

  test("a manual correction quantity is never touched", () => {
    const db = openDb(":memory:");
    seed(db, [{ id: 5, title: "Zestaw 10 sztuk dysk SSD 500GB", price: 500, jev: 1, stored: 1, correction: 7 }]);
    const res = requantifyAll(db);
    expect(res.skippedCorrected).toBe(1);
    expect(res.changed).toBe(0);
    expect(quantityOf(db, 5)).toBe(1); // untouched; the view still shows the correction (7)
    const effective = db.$client.query<{ quantity: number; corrected: number }, [number]>("SELECT quantity, corrected FROM listing_effective WHERE id = ?").get(5)!;
    expect(effective.quantity).toBe(7);
    expect(effective.corrected).toBe(1);
  });

  test("is idempotent: a second run changes nothing", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 6, title: "Dyski HDD 4 sztuki 500GB", price: 400, jev: 1, stored: 1 },
      { id: 7, title: "Zasilacz Corsair RM750x", price: 300, jev: 3, stored: 3 },
    ]);
    requantifyAll(db);
    const epoch = readEpoch(db.$client).epoch;
    const second = requantifyAll(db);
    expect(second.changed).toBe(0);
    expect(readEpoch(db.$client).epoch).toBe(epoch);
  });

  test("reports the effect on product medians", () => {
    const db = openDb(":memory:");
    seed(db, [
      // three listings of the same product; one of them is a 10-unit lot priced ten times higher
      { id: 11, title: "Dysk SSD 1TB", price: 300, jev: 1, stored: 1, product: "disk:ssd_sata-1tb" },
      { id: 12, title: "Dysk SSD 1TB", price: 330, jev: 1, stored: 1, product: "disk:ssd_sata-1tb" },
      { id: 13, title: "Zestaw 10 sztuk Dysk SSD 1TB", price: 3000, jev: 1, stored: 1, product: "disk:ssd_sata-1tb" },
    ]);
    const res = requantifyAll(db, { dryRun: true });
    const m = res.medians.find((x) => x.productKey === "disk:ssd_sata-1tb");
    expect(m).toBeDefined();
    expect(m!.n).toBe(3);
    expect(m!.before).toBe(330);
    // ...but after the fix the lot's unit price is 300 zł and the median lands on it.
    expect(m!.after).toBe(300);

    requantifyAll(db);
    const after = db.$client
      .query<{ unit_price: number }, [number]>("SELECT unit_price FROM listing_effective WHERE id = ?")
      .get(13)!;
    expect(after.unit_price).toBe(300); // 3000 / 10
  });

  test("skips subcategories that are labelled from OLX params only", () => {
    const db = openDb(":memory:");
    seed(db, [{ id: 21, title: "Dysk SSD 2 sztuki", subcat: "optical", jev: 2, stored: 2, product: "optical:other" }]);
    const res = requantifyAll(db);
    expect(res.checked).toBe(0);
    expect(res.changed).toBe(0);
  });

  test("formatRequantify prints a summary a human can read", () => {
    const text = formatRequantify({
      checked: 10,
      changed: 2,
      raised: 1,
      lowered: 1,
      skippedCorrected: 1,
      medians: [{ productKey: "disk:hdd35-14_16tb", n: 18, before: 1524, after: 1424.5 }],
      byReason: { title_count: 1, jev_reset_no_evidence: 1 },
      dryRun: true,
    });
    expect(text).toContain("dry run");
    expect(text).toContain("quantity changed        : 2  (up 1, down 1)");
    expect(text).toContain("disk:hdd35-14_16tb");
    expect(text).toContain("1524.00 zł → 1424.50 zł");
  });
});
