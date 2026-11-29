import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { openDb, readEpoch, schema, type DB } from "../../server/pcparts";
import { formatRekeyReport, rekeyFallbackKeys } from "../../server/pcparts/rekey";

/** A stored offer as OLX ships it: params are `{key, value: {key, label}}`. */
function offer(id: number, params: [string, string, string][]) {
  return JSON.stringify({
    id,
    title: `offer ${id}`,
    params: params.map(([key, value, label]) => ({ key, value: { key: value, label } })),
  });
}

type Seed = {
  id: number;
  subcat: string;
  title?: string;
  /** Stored fallback key before the backfill. */
  key?: string | null;
  raw?: string;
};

function seed(db: DB, rows: Seed[]) {
  for (const r of rows) {
    db.insert(schema.listings)
      .values({
        id: r.id,
        url: `https://www.olx.pl/d/oferta/${r.id}`,
        title: r.title ?? `offer ${r.id}`,
        description: "",
        categoryId: 2185,
        subcat: r.subcat,
        priceValue: 100,
        priceCurrency: "PLN",
        priceType: "price",
        fallbackKey: r.key ?? null,
        params: "[]",
        photos: "[]",
        raw: r.raw ?? offer(r.id, []),
        contentHash: `h${r.id}`,
        changeHash: `c${r.id}`,
      })
      .run();
  }
}

const keyOf = (db: DB, id: number) =>
  db.$client.query<{ fallback_key: string | null }, [number]>("SELECT fallback_key FROM listings WHERE id = ?").get(id)!
    .fallback_key;

describe("rekey", () => {
  const screen = (id: number) =>
    offer(id, [
      ["matrixdiagonal_components_and_parts", "15-15-9", "15-15,9\""],
      ["batterytype_components_and_parts", "original", "Oryginał"],
      ["state", "used", "Używane"],
    ]);

  test("--dry-run reports what would change and writes nothing", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, subcat: "laptop-screen", key: "laptop-screen:15-15-9", raw: screen(1), title: 'Matryca 15,6" 1366x768' },
      { id: 2, subcat: "laptop-screen", key: null, raw: screen(2) },
    ]);
    const r = rekeyFallbackKeys(db, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.written).toBe(0);
    const sc = r.subcats.find((s) => s.subcat === "laptop-screen")!;
    expect(sc.rows).toBe(2);
    expect(sc.keyedBefore).toBe(1);
    expect(sc.keyedAfter).toBe(2);
    expect(sc.changed).toBe(2);
    expect(sc.gained).toBe(1);
    expect(sc.lost).toBe(0);
    // nothing was written
    expect(keyOf(db, 1)).toBe("laptop-screen:15-15-9");
    expect(keyOf(db, 2)).toBeNull();
    expect(formatRekeyReport(r)).toContain("nothing written");
  });

  test("a real run rewrites the stored keys and is idempotent", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, subcat: "laptop-screen", key: "laptop-screen:15-15-9", raw: screen(1), title: 'Matryca 15,6" 1366x768' },
      {
        id: 2,
        subcat: "optical",
        key: "optical:dvd-burner",
        raw: offer(2, [
          ["typeofdrive", "dvd-burner", "Nagrywarka DVD"],
          ["drivetype", "external", "Zewnętrzny"],
        ]),
      },
      { id: 3, subcat: "other", key: null, title: "Kingmax DDR-400 512MB" },
    ]);
    const epoch = readEpoch(db.$client).epoch;
    const first = rekeyFallbackKeys(db);
    expect(first.written).toBe(3);
    expect(readEpoch(db.$client).epoch).toBe(epoch + 3); // one per subcategory transaction that wrote
    expect(keyOf(db, 1)).toBe("laptop-screen:15-15-9-original-1366x768");
    expect(keyOf(db, 2)).toBe("optical:dvd-burner-external");
    expect(keyOf(db, 3)).toBe("other:ram");

    const second = rekeyFallbackKeys(db);
    expect(second.written).toBe(0);
    expect(readEpoch(db.$client).epoch).toBe(epoch + 3); // nothing written, nothing announced
    expect(second.totals.changed).toBe(0);
  });

  test("only the OLX-param subcategories are touched, and only the ones asked for", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, subcat: "optical", key: null, raw: offer(1, [["typeofdrive", "blu-ray", "Blu-ray"]]) },
      { id: 2, subcat: "gpu", key: null, raw: offer(2, []) },
    ]);
    const r = rekeyFallbackKeys(db, { subcats: ["optical"] });
    expect(r.subcats.map((s) => s.subcat)).toEqual(["optical"]);
    expect(keyOf(db, 1)).toBe("optical:blu-ray");
    expect(keyOf(db, 2)).toBeNull(); // Jev's subcategories keep their key
    // asking for a catalog subcategory does nothing at all
    expect(rekeyFallbackKeys(db, { subcats: ["gpu"] }).subcats).toEqual([]);
  });

  test("a listing with a broken raw offer keeps the key it has", () => {
    const db = openDb(":memory:");
    seed(db, [{ id: 1, subcat: "optical", key: "optical:blu-ray", raw: "{not json" }]);
    const r = rekeyFallbackKeys(db);
    expect(r.totals.skipped).toBe(1);
    expect(r.totals.changed).toBe(0);
    expect(keyOf(db, 1)).toBe("optical:blu-ray");
  });
});
