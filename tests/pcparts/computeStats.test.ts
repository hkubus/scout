import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { openDb, schema, type DB } from "../../server/pcparts";
import { eq } from "drizzle-orm";
import { readEpoch } from "../../server/pcparts";
import { NEW_HEAL_DAYS, SOLD_HEAL_DAYS, computeStats, observationStart } from "../../server/pcparts/computeStats";

/** 13:00 CET on market day 2026-11-23. */
const NOW = new Date("2026-11-23T12:00:00Z");
const DAY = "2026-11-23";

type Seed = {
  id: number;
  price: number | null;
  product?: string | null;
  /** Jev quantity (price is for N identical units). */
  qty?: number;
  condition?: string;
  subcat?: string;
  status?: "active" | "sold" | "expired" | "reposted" | "gone";
  soldAt?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  createdTime?: string | null;
  priceType?: string;
};

function seed(db: DB, rows: Seed[]) {
  for (const r of rows) {
    db.insert(schema.listings)
      .values({
        id: r.id,
        url: `https://www.olx.pl/d/oferta/${r.id}`,
        title: `listing ${r.id}`,
        description: "",
        categoryId: 2184,
        subcat: r.subcat ?? "gpu",
        priceValue: r.price,
        priceCurrency: "PLN",
        priceType: r.priceType ?? "price",
        params: "[]",
        photos: "[]",
        raw: "{}",
        contentHash: `h${r.id}`,
        changeHash: `c${r.id}`,
        firstSeenAt: r.firstSeenAt ?? "2026-11-01T10:00:00Z",
        lastSeenAt: r.lastSeenAt ?? "2026-11-22T10:00:00Z",
        createdTime: r.createdTime === undefined ? "2026-11-01T10:00:00Z" : r.createdTime,
        status: r.status ?? "active",
        soldAt: r.soldAt ?? null,
      })
      .run();
    if (r.product !== null) {
      db.insert(schema.classifications)
        .values({
          listingId: r.id,
          model: "test",
          catalogVersion: "1",
          contentHash: `h${r.id}`,
          productKey: r.product ?? "gpu:rtx-3080-10gb",
          productConf: 0.95,
          condition: r.condition ?? "used_working",
          conditionConf: 0.9,
          notSaleProb: 0.01,
          bundleProb: 0.01,
          quantity: r.qty ?? null,
          isCurrent: true,
        })
        .run();
    }
  }
}

/** A finished sweep, so `observationStart()` has something to point at. */
function seedSweep(db: DB, startedAt: string, status = "ok") {
  db.insert(schema.sweeps)
    .values({ startedAt, finishedAt: startedAt, status, coverage: JSON.stringify([{ categoryId: 2184, kind: "all" }]) })
    .run();
}

const subcatRow = (db: DB, subcat: string, day: string) =>
  db.$client
    .query<Record<string, number | null>, [string, string]>("SELECT * FROM subcat_daily WHERE day = ? AND subcat = ?")
    .get(day, subcat);

const row = (db: DB, productKey: string, condGroup: string, day = DAY) =>
  db.$client
    .query<Record<string, number | string | null>, [string, string, string]>(
      "SELECT * FROM product_daily WHERE day = ? AND product_key = ? AND cond_group = ?",
    )
    .get(day, productKey, condGroup);

const baseline = (db: DB, productKey: string, condGroup: string) =>
  db.$client
    .query<Record<string, number | string | null>, [string, string]>("SELECT * FROM baselines WHERE product_key = ? AND cond_group = ?")
    .get(productKey, condGroup);

describe("computeStats", () => {
  test("today's snapshot drops a 90 000 zł listing from a ~1 000 zł GPU group", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1020 },
      { id: 3, price: 1050 },
      { id: 4, price: 1080 },
      { id: 5, price: 1100 },
      { id: 6, price: 90000 },
    ]);
    const res = computeStats(db, NOW);
    expect(res.day).toBe(DAY);
    expect(res.window).toBe("2026-10-25..2026-11-23");
    expect(res.trimmed.groups).toBeGreaterThan(0);

    const used = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(used.active_n).toBe(6); // the count stays honest: 6 listings are up
    expect(used.ask_median).toBe(1050); // a plain median would read 1 065
    expect(used.ask_p25).toBe(1020);
    expect(used.ask_p75).toBe(1080); // a plain p75 would read 45 550
    expect(used.new_n).toBe(0);
    expect(used.sold_n).toBe(0);

    const all = row(db, "gpu:rtx-3080-10gb", "all")!;
    expect(all.ask_median).toBe(1050);
  });

  test("percentiles stay null for groups below the minimum sample size", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 500, product: "gpu:rtx-3070-8gb" },
      { id: 2, price: 4000, product: "gpu:rtx-3070-8gb" },
    ]);
    computeStats(db, NOW);
    const r = row(db, "gpu:rtx-3070-8gb", "used")!;
    expect(r.active_n).toBe(2);
    expect(r.ask_median).toBeNull();
    expect(r.ask_p25).toBeNull();
    expect(r.ask_p75).toBeNull();
    // ... and it is therefore not in the price ladder either (market.ts filters on ask_median)
    expect(baseline(db, "gpu:rtx-3070-8gb", "used")!.ask_median).toBeNull();
  });

  test("price is divided by the number of identical units", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 2000, qty: 2 }, // 2 × 1 000 zł
      { id: 2, price: 1000 },
      { id: 3, price: 1000 },
    ]);
    computeStats(db, NOW);
    const r = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(r.active_n).toBe(3);
    expect(r.ask_median).toBe(1000);
  });

  test("excluded listings count as supply but never as prices", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1, product: null }, // ≤ 1 zł: excluded
      { id: 3, price: 500, priceType: "exchange" }, // swap: excluded
    ]);
    computeStats(db, NOW);
    const r = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(r.active_n).toBe(1); // still counted as supply
    expect(r.ask_median).toBeNull(); // but a single ask is not a market price
    const sub = db.$client
      .query<Record<string, number>, [string, string]>("SELECT * FROM subcat_daily WHERE day = ? AND subcat = ?")
      .get(DAY, "gpu")!;
    expect(sub.active_n).toBe(3);
  });

  test("sold listings land in the day snapshot and in the rolling baselines", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100 },
      { id: 3, price: 1200 },
      {
        id: 4,
        price: 1150,
        status: "sold",
        soldAt: "2026-11-23T08:00:00Z",
        firstSeenAt: "2026-11-10T10:00:00Z",
        createdTime: "2026-11-10T10:00:00Z",
        lastSeenAt: "2026-11-15T10:00:00Z", // 5 days on market
      },
    ]);
    computeStats(db, NOW);
    const r = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(r.sold_n).toBe(1);
    expect(r.sold_median).toBeNull(); // one sale is not a sold price yet (minN = 3)
    expect(r.median_days_on_market).toBe(5); // a single observation is still a fact

    const b = baseline(db, "gpu:rtx-3080-10gb", "used")!;
    expect(b.ask_n).toBe(3);
    expect(b.ask_median).toBe(1100);
    expect(b.sold_n).toBe(1);
    expect(b.sold_median).toBeNull();
    expect(b.sold_p25).toBeNull();
    expect(b.median_days_to_sell).toBe(5);
    expect(b.window_days).toBe(30);
  });

  test("a re-run over unchanged data writes nothing, a changed day is rewritten", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100 },
      { id: 3, price: 1200 },
    ]);
    const first = computeStats(db, NOW);
    expect(first.written.productDaily).toBeGreaterThan(0);
    expect(first.written.baselines).toBeGreaterThan(0);

    const second = computeStats(db, NOW);
    expect(second.written).toEqual({ productDaily: 0, subcatDaily: 0, baselines: 0 });

    // A new listing changes today's numbers -> only that day is rewritten.
    seed(db, [{ id: 4, price: 3000, firstSeenAt: "2026-11-23T06:00:00Z", createdTime: "2026-11-23T06:00:00Z" }]);
    const third = computeStats(db, NOW);
    expect(third.written.productDaily).toBeGreaterThan(0);
    const r = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(r.active_n).toBe(4);
    expect(r.new_n).toBe(1); // only the listing published today counts as new
  });

  test("a listing that disappeared from the day is deleted from the snapshot", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100 },
      { id: 3, price: 1200, product: "gpu:rtx-3070-8gb" },
    ]);
    computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3070-8gb", "used")).not.toBeNull();
    db.$client.exec("DELETE FROM listings WHERE id = 3; DELETE FROM classifications WHERE listing_id = 3;");
    computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3070-8gb", "used")).toBeNull();
  });

  test("market day is Europe/Warsaw: 23:30 UTC is already the next day", () => {
    const db = openDb(":memory:");
    seed(db, [{ id: 1, price: 1000, firstSeenAt: "2026-11-23T23:30:00Z", createdTime: "2026-11-23T23:30:00Z" }]);
    const res = computeStats(db, new Date("2026-11-23T23:30:00Z"));
    expect(res.day).toBe("2026-11-24");
    const r = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-24")!;
    expect(r.active_n).toBe(1);
    expect(r.ask_median).toBeNull(); // single listing: below minN
    const daily = db.$client
      .query<Record<string, number>, [string, string]>("SELECT * FROM subcat_daily WHERE day = ? AND subcat = ?")
      .get("2026-11-24", "gpu")!;
    expect(daily.new_n).toBe(1);
    expect(daily.active_n).toBe(1);
  });

  test("sold outside the 30-day window is ignored, inside it counts", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      {
        id: 2,
        price: 900,
        status: "sold",
        soldAt: "2026-10-01T10:00:00Z", // before the 2026-10-24T22:00 window start
        createdTime: "2026-09-20T10:00:00Z",
        lastSeenAt: "2026-09-25T10:00:00Z",
      },
      {
        id: 3,
        price: 950,
        status: "sold",
        soldAt: "2026-10-25T10:00:00Z", // first day of the window
        createdTime: "2026-10-20T10:00:00Z",
        lastSeenAt: "2026-10-24T10:00:00Z",
      },
    ]);
    const res = computeStats(db, NOW);
    expect(res.day).toBe(DAY);
    const b = baseline(db, "gpu:rtx-3080-10gb", "used")!;
    expect(b.sold_n).toBe(1); // only the in-window sale
    expect(b.median_days_to_sell).toBe(4);
    // the out-of-window sale must not leak into the sample either
    expect(b.sold_median).toBeNull();
  });
});

describe("cold start: new_n is publication, not discovery (P15)", () => {
  test("a bootstrapped catalogue is not 'new' on the first day", () => {
    const db = openDb(":memory:");
    // 40 ads the crawler only discovered today, but published years ago, plus two published today.
    seed(
      db,
      Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        price: 1000 + i,
        firstSeenAt: "2026-11-23T06:00:00Z", // discovered today
        createdTime: "2015-04-01T10:00:00Z", // published long ago
      })),
    );
    seed(db, [
      { id: 100, price: 1200, firstSeenAt: "2026-11-23T07:00:00Z", createdTime: "2026-11-23T07:00:00Z" },
      { id: 101, price: 1300, firstSeenAt: "2026-11-23T08:00:00Z", createdTime: "2026-11-23T08:00:00Z" },
    ]);
    computeStats(db, NOW);
    const sub = subcatRow(db, "gpu", DAY)!;
    expect(sub.active_n).toBe(42);
    // Before: every listing was "new" on day one (new_n == active_n == 42).
    expect(sub.new_n).toBe(2);
    const prod = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(prod.new_n).toBe(2);
  });

  test("OLX writes created_time with a +01:00 offset and it still lands on the right day", () => {
    const db = openDb(":memory:");
    seed(db, [
      // 22:30 UTC on the 22nd = 23:30 local: market day 2026-11-22. Compared as a string it would
      // sort after the day boundary (2026-11-22T23:00Z) and be filed under the 23rd.
      { id: 1, price: 1000, firstSeenAt: "2026-11-22T22:40:00Z", createdTime: "2026-11-22T23:30:00+01:00" },
    ]);
    computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3080-10gb", "used")!.new_n).toBe(0);
    computeStats(db, new Date("2026-11-22T12:00:00Z"));
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!.new_n).toBe(1);
  });
});

describe("time to sell only counts ads published while we were watching (P7)", () => {
  test("observationStart ignores failed and empty sweeps", () => {
    const db = openDb(":memory:");
    expect(observationStart(db.$client)).toBeNull();
    db.insert(schema.sweeps).values({ startedAt: "2026-10-01T00:00:00.000Z", status: "failed", coverage: JSON.stringify([{ categoryId: 2184, kind: "all" }]) }).run();
    db.insert(schema.sweeps).values({ startedAt: "2026-10-02T00:00:00.000Z", status: "partial", coverage: "[]" }).run();
    expect(observationStart(db.$client)).toBeNull();
    seedSweep(db, "2026-11-01T00:00:00.000Z");
    expect(observationStart(db.$client)).toBe("2026-11-01T00:00:00.000Z");
  });

  test("a sale of a listing that predates the crawl keeps its sold_n but no days-on-market", () => {
    const db = openDb(":memory:");
    seedSweep(db, "2026-11-01T00:00:00.000Z");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100 },
      { id: 3, price: 1200 },
      {
        id: 10, // published before we started: its age is left-truncated
        price: 1150,
        status: "sold",
        soldAt: "2026-11-23T08:00:00Z",
        firstSeenAt: "2026-11-01T00:10:00Z",
        createdTime: "2026-10-01T10:00:00Z",
        lastSeenAt: "2026-11-15T10:00:00Z", // would read as 45 days on market
      },
      {
        id: 11, // published while we were watching: fully observed
        price: 1160,
        status: "sold",
        soldAt: "2026-11-23T09:00:00Z",
        firstSeenAt: "2026-11-06T10:00:00Z",
        createdTime: "2026-11-05T10:00:00Z",
        lastSeenAt: "2026-11-20T10:00:00Z", // 15 days on market
      },
    ]);
    const res = computeStats(db, NOW);
    expect(res.cohortFrom).toBe("2026-11-01T00:00:00.000Z");

    const used = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(used.sold_n).toBe(2); // both sales are real
    expect(used.median_days_on_market).toBe(15); // ...but only the watched one has an age

    const b = baseline(db, "gpu:rtx-3080-10gb", "used")!;
    expect(b.sold_n).toBe(2);
    expect(b.median_days_to_sell).toBe(15);
    expect(subcatRow(db, "gpu", DAY)!.median_days_on_market).toBe(15);
  });

  test("without a finished sweep nothing is filtered (an empty database still reports)", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      {
        id: 2,
        price: 900,
        status: "sold",
        soldAt: "2026-11-23T08:00:00Z",
        createdTime: "2026-10-01T10:00:00Z",
        lastSeenAt: "2026-10-11T10:00:00Z",
      },
    ]);
    const res = computeStats(db, NOW);
    expect(res.cohortFrom).toBeNull();
    expect(row(db, "gpu:rtx-3080-10gb", "used")!.median_days_on_market).toBe(10);
  });
});

describe("the sold side of past days self-heals", () => {
  test("a sale that is taken back leaves yesterday's sell-through", () => {
    const db = openDb(":memory:");
    const yesterday = new Date("2026-11-22T12:00:00Z"); // market day 2026-11-22
    seed(db, [
      { id: 1, price: 1000 },
      {
        id: 2,
        price: 1100,
        status: "sold",
        soldAt: "2026-11-22T10:00:00Z",
        firstSeenAt: "2026-11-10T10:00:00Z",
        createdTime: "2026-11-10T10:00:00Z",
        lastSeenAt: "2026-11-18T10:00:00Z",
      },
    ]);
    computeStats(db, yesterday);
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!.sold_n).toBe(1);
    expect(subcatRow(db, "gpu", "2026-11-22")!.sold_n).toBe(1);

    // The listing comes back (sweep saw it again): the crawler clears sold_at ...
    db.update(schema.listings).set({ status: "active", soldAt: null }).where(eq(schema.listings.id, 2)).run();
    const res = computeStats(db, NOW);
    expect(res.healed.days).toContain("2026-11-22");
    expect(res.healed.productDaily).toBeGreaterThan(0);

    // ... so yesterday's sale count is corrected instead of staying forever.
    const y = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(y.sold_n).toBe(0);
    expect(y.sold_median).toBeNull();
    expect(y.median_days_on_market).toBeNull();
    expect(subcatRow(db, "gpu", "2026-11-22")!.sold_n).toBe(0);
    // The rest of that day is a point-in-time fact and is left alone.
    expect(y.active_n).toBe(1);
    expect(y.ask_median).toBeNull();
    expect(y.new_n).toBe(0);
  });

  test("a sale taken back leaves the day's other sales in place", () => {
    const db = openDb(":memory:");
    const sold = (id: number, price: number, soldAt: string): Seed => ({
      id,
      price,
      status: "sold",
      soldAt,
      firstSeenAt: "2026-11-10T10:00:00Z",
      createdTime: "2026-11-10T10:00:00Z",
      lastSeenAt: "2026-11-15T10:00:00Z",
    });
    seed(db, [sold(1, 1000, "2026-11-22T08:00:00Z"), sold(2, 1050, "2026-11-22T09:00:00Z"), sold(3, 1100, "2026-11-22T10:00:00Z"), sold(4, 1150, "2026-11-22T11:00:00Z")]);
    computeStats(db, new Date("2026-11-22T12:00:00Z"));
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!.sold_n).toBe(4);
    expect(subcatRow(db, "gpu", "2026-11-22")!.sold_n).toBe(4);

    db.update(schema.listings).set({ status: "active", soldAt: null }).where(eq(schema.listings.id, 4)).run();
    computeStats(db, NOW);
    // The heal query used to bind its parameters out of order and found no sales at all, so every
    // healed day was zeroed. Only the taken-back sale may go.
    const y = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(y.sold_n).toBe(3);
    expect(y.sold_median).toBe(1050);
    expect(y.median_days_on_market).toBe(5);
    expect(subcatRow(db, "gpu", "2026-11-22")!.sold_n).toBe(3);
    // ... and a second run finds nothing left to correct.
    expect(computeStats(db, NOW).healed.productDaily).toBe(0);
  });

  test("healing is idempotent: a second run writes nothing", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100, status: "sold", soldAt: "2026-11-22T10:00:00Z", createdTime: "2026-11-10T10:00:00Z", lastSeenAt: "2026-11-18T10:00:00Z" },
    ]);
    computeStats(db, new Date("2026-11-22T12:00:00Z"));
    // The first run on the new day writes today's snapshot; the second must find nothing to do,
    // including in the two days it heals.
    computeStats(db, NOW);
    const again = computeStats(db, NOW);
    expect(again.written).toEqual({ productDaily: 0, subcatDaily: 0, baselines: 0 });
    expect(again.healed.productDaily).toBe(0);
    expect(again.healed.subcatDaily).toBe(0);
  });

  test("SOLD_HEAL_DAYS and healDays bound how far back a correction reaches", () => {
    expect(SOLD_HEAL_DAYS).toBe(2);
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000 },
      { id: 2, price: 1100, status: "sold", soldAt: "2026-11-20T10:00:00Z", createdTime: "2026-11-10T10:00:00Z", lastSeenAt: "2026-11-18T10:00:00Z" },
    ]);
    computeStats(db, new Date("2026-11-20T12:00:00Z"));
    db.update(schema.listings).set({ status: "active", soldAt: null }).where(eq(schema.listings.id, 2)).run();
    // Three days back is outside the default window, so that day keeps its (now wrong) sale ...
    const skipped = computeStats(db, NOW);
    expect(skipped.healed.days).toEqual(["2026-11-22", "2026-11-21"]);
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-20")!.sold_n).toBe(1);
    // ... and an explicit, wider window does correct it.
    const wider = computeStats(db, NOW, { healDays: 5 });
    expect(wider.healed.days).toContain("2026-11-20");
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-20")!.sold_n).toBe(0);
  });
});

describe("new listings of past days self-heal", () => {
  // What main's worker wrote: every listing first seen that day counted as new (new_n == active_n).
  const oldStyleDay = (db: DB, day: string, productKey: string, n: number) => {
    db.$client.exec(`INSERT INTO product_daily (day, product_key, cond_group, subcat, active_n, new_n, sold_n) VALUES
      ('${day}', '${productKey}', 'used', 'gpu', ${n}, ${n}, 0), ('${day}', '${productKey}', 'all', 'gpu', ${n}, ${n}, 0)`);
    db.$client.exec(`INSERT OR REPLACE INTO subcat_daily (day, subcat, active_n, new_n, sold_n) VALUES ('${day}', 'gpu', ${n}, ${n}, 0)`);
  };

  test("a day that counted first sightings as new is re-derived from publication time", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000, createdTime: "2026-11-22T09:00:00Z", firstSeenAt: "2026-11-22T10:00:00Z" }, // posted that day
      { id: 2, price: 1100, createdTime: "2026-10-01T09:00:00Z", firstSeenAt: "2026-11-22T10:00:00Z" }, // only first seen then
      { id: 3, price: 1200, createdTime: "2026-11-22T09:30:00Z", firstSeenAt: "2026-11-22T10:00:00Z", product: null }, // posted, unidentified
      // posted that day and a probable sale since
      { id: 4, price: 900, status: "sold", soldAt: "2026-11-23T08:00:00Z", createdTime: "2026-11-22T11:00:00Z", firstSeenAt: "2026-11-22T12:00:00Z", lastSeenAt: "2026-11-22T12:00:00Z" },
      // posted 23:30 Warsaw time the day before (22:30 UTC on 2026-11-21): not that day's
      { id: 5, price: 1000, createdTime: "2026-11-21T23:30:00+01:00", firstSeenAt: "2026-11-22T10:00:00Z" },
    ]);
    oldStyleDay(db, "2026-11-22", "gpu:rtx-3080-10gb", 5);
    const start = readEpoch(db.$client);
    const res = computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!.new_n).toBe(2); // ids 1 and 4
    expect(row(db, "gpu:rtx-3080-10gb", "all", "2026-11-22")!.new_n).toBe(2);
    expect(subcatRow(db, "gpu", "2026-11-22")!.new_n).toBe(3); // the subcategory counts the unidentified one too
    // the rest of that day is as it was recorded
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!.active_n).toBe(5);
    expect(subcatRow(db, "gpu", "2026-11-22")!.active_n).toBe(5);
    expect(res.healed).toMatchObject({ newDays: NEW_HEAL_DAYS, newProductDaily: 2, newSubcatDaily: 1 });
    expect(readEpoch(db.$client).statsVersion).toBeGreaterThan(start.statsVersion);
    // healed once: a second run writes nothing and leaves the epoch alone
    const again = computeStats(db, NOW);
    expect(again.healed).toMatchObject({ newProductDaily: 0, newSubcatDaily: 0 });
    expect(again.epoch).toBeNull();
  });

  test("it reaches NEW_HEAL_DAYS back, sales older than the price window included, and no further", () => {
    expect(NEW_HEAL_DAYS).toBe(30);
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000, product: "gpu:old-test", createdTime: "2026-10-24T10:00:00Z", firstSeenAt: "2026-10-24T11:00:00Z" },
      // posted on the oldest healed day and sold the same day, before the 30-day price window began
      { id: 2, price: 1000, product: "gpu:gone-test", status: "sold", soldAt: "2026-10-24T20:00:00Z", createdTime: "2026-10-24T10:00:00Z", firstSeenAt: "2026-10-24T11:00:00Z", lastSeenAt: "2026-10-24T11:00:00Z" },
      { id: 3, price: 1000, product: "gpu:old-test", createdTime: "2026-10-23T10:00:00Z", firstSeenAt: "2026-10-23T11:00:00Z" },
    ]);
    oldStyleDay(db, "2026-10-24", "gpu:gone-test", 7); // 30 days before 2026-11-23
    oldStyleDay(db, "2026-10-23", "gpu:old-test", 7); // 31 days before
    computeStats(db, NOW);
    expect(row(db, "gpu:gone-test", "used", "2026-10-24")!.new_n).toBe(1);
    expect(subcatRow(db, "gpu", "2026-10-24")!.new_n).toBe(2);
    expect(row(db, "gpu:old-test", "used", "2026-10-23")!.new_n).toBe(7);
    expect(subcatRow(db, "gpu", "2026-10-23")!.new_n).toBe(7);
    // that old sale only fed the heal: it is not in the price window's sample
    expect(baseline(db, "gpu:gone-test", "used")).toBeNull();
    // newHealDays 0 turns the heal off
    oldStyleDay(db, "2026-11-22", "gpu:old-test", 9);
    expect(computeStats(db, NOW, { newHealDays: 0 }).healed).toMatchObject({ newDays: 0, newProductDaily: 0, newSubcatDaily: 0 });
    expect(row(db, "gpu:old-test", "used", "2026-11-22")!.new_n).toBe(9);
  });

  // A listing counts as new on the day it was posted, whatever happens to it later. The heal
  // used to read only active listings and recent probable sales, so every listing that later
  // left as reposted, expired or gone dropped out of its day again: older Supply bars and the
  // /api/v1 history sank day after day, and each run moved the stats epoch.
  test("a listing that leaves later as reposted, expired or gone stays new on its day", () => {
    const db = openDb(":memory:");
    const posted = (id: number, extra: Partial<Seed> = {}): Seed => ({ id, price: 1000, createdTime: "2026-11-20T09:00:00Z", firstSeenAt: "2026-11-20T10:00:00Z", lastSeenAt: "2026-11-21T10:00:00Z", ...extra });
    seed(db, [
      posted(1),
      posted(2),
      posted(3),
      posted(4),
      posted(5, { product: null }),
      // posted that day and already reposted before any run looked at the day
      posted(6, { status: "reposted" }),
    ]);
    oldStyleDay(db, "2026-11-20", "gpu:rtx-3080-10gb", 9);
    computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-20")!.new_n).toBe(5);
    expect(row(db, "gpu:rtx-3080-10gb", "all", "2026-11-20")!.new_n).toBe(5);
    expect(subcatRow(db, "gpu", "2026-11-20")!.new_n).toBe(6);

    // Three leave the market without a sale, one as a probable sale, and a day passes.
    const leave = db.$client.prepare("UPDATE listings SET status = ?, sold_at = ? WHERE id = ?");
    leave.run("reposted", null, 1);
    leave.run("expired", null, 2);
    leave.run("gone", null, 5);
    leave.run("sold", "2026-11-23T20:00:00Z", 3);
    const later = computeStats(db, new Date("2026-11-24T12:00:00Z"));
    expect(row(db, "gpu:rtx-3080-10gb", "used", "2026-11-20")!.new_n).toBe(5);
    expect(row(db, "gpu:rtx-3080-10gb", "all", "2026-11-20")!.new_n).toBe(5);
    expect(subcatRow(db, "gpu", "2026-11-20")!.new_n).toBe(6);
    expect(later.healed).toMatchObject({ newProductDaily: 0, newSubcatDaily: 0 });
  });

  test("today's count already includes a listing posted today that has left since", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 1000, createdTime: "2026-11-23T07:00:00Z", firstSeenAt: "2026-11-23T08:00:00Z", lastSeenAt: "2026-11-23T08:00:00Z" },
      { id: 2, price: 1000, status: "reposted", createdTime: "2026-11-23T07:30:00Z", firstSeenAt: "2026-11-23T08:00:00Z", lastSeenAt: "2026-11-23T08:00:00Z" },
      // left before today, posted long ago: not today's, and no row for it
      { id: 3, price: 1000, product: "gpu:old-test", status: "expired", createdTime: "2026-09-01T07:00:00Z", firstSeenAt: "2026-09-01T08:00:00Z", lastSeenAt: "2026-09-30T08:00:00Z" },
    ]);
    computeStats(db, NOW);
    expect(row(db, "gpu:rtx-3080-10gb", "used")).toMatchObject({ active_n: 1, new_n: 2 });
    expect(subcatRow(db, "gpu", DAY)).toMatchObject({ active_n: 1, new_n: 2 });
    expect(row(db, "gpu:old-test", "used")).toBeNull();
    // The day, re-derived tomorrow, keeps the same count.
    const next = computeStats(db, new Date("2026-11-24T12:00:00Z"));
    expect(row(db, "gpu:rtx-3080-10gb", "used")!.new_n).toBe(2);
    expect(next.healed).toMatchObject({ newProductDaily: 0, newSubcatDaily: 0 });
  });
});

describe("post-trim sample sizes and the data epoch (migration 0004)", () => {
  const outlierGroup: Seed[] = [
    { id: 1, price: 1000 },
    { id: 2, price: 1020 },
    { id: 3, price: 1050 },
    { id: 4, price: 1080 },
    { id: 5, price: 1100 },
    { id: 6, price: 90000 },
  ];

  test("ask_kept_n is the sample behind the quartiles, active_n still counts every listing", () => {
    const db = openDb(":memory:");
    seed(db, outlierGroup);
    computeStats(db, NOW);
    const used = row(db, "gpu:rtx-3080-10gb", "used")!;
    expect(used.active_n).toBe(6);
    expect(used.ask_kept_n).toBe(5); // the 90 000 zł listing is outside the fences
    expect(used.sold_kept_n).toBe(0);
    const b = baseline(db, "gpu:rtx-3080-10gb", "used")!;
    expect(b.ask_n).toBe(6);
    expect(b.ask_kept_n).toBe(5);
    expect(b.sold_kept_n).toBe(0);
  });

  test("a group below the minimum sample keeps its count but has no quartiles", () => {
    const db = openDb(":memory:");
    seed(db, [
      { id: 1, price: 500, product: "gpu:rtx-3070-8gb" },
      { id: 2, price: 4000, product: "gpu:rtx-3070-8gb" },
    ]);
    computeStats(db, NOW);
    const r = row(db, "gpu:rtx-3070-8gb", "used")!;
    expect(r.ask_median).toBeNull();
    expect(r.ask_kept_n).toBe(2);
  });

  test("sold_kept_n counts the sales behind sold_median and heals with it", () => {
    const db = openDb(":memory:");
    const sold = (id: number, price: number, soldAt: string): Seed => ({
      id,
      price,
      status: "sold",
      soldAt,
      firstSeenAt: "2026-11-10T10:00:00Z",
      createdTime: "2026-11-10T10:00:00Z",
      lastSeenAt: "2026-11-15T10:00:00Z",
    });
    seed(db, [sold(1, 1000, "2026-11-22T08:00:00Z"), sold(2, 1050, "2026-11-22T09:00:00Z"), sold(3, 1100, "2026-11-22T10:00:00Z"), sold(4, 1150, "2026-11-22T11:00:00Z")]);
    computeStats(db, new Date("2026-11-22T12:00:00Z"));
    const before = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(before.sold_n).toBe(4);
    expect(before.sold_kept_n).toBe(4);

    // One sale is taken back: healing rewrites the count behind the median as well.
    db.update(schema.listings).set({ status: "active", soldAt: null }).where(eq(schema.listings.id, 4)).run();
    computeStats(db, NOW);
    const after = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(after.sold_n).toBe(3);
    expect(after.sold_kept_n).toBe(3);
    expect(after.sold_median).toBe(1050);
  });

  test("a run that writes rows bumps epoch and stats_version, a no-op run moves nothing", () => {
    const db = openDb(":memory:");
    const start = readEpoch(db.$client);
    seed(db, outlierGroup);
    const first = computeStats(db, NOW);
    const e1 = readEpoch(db.$client);
    expect(e1.epoch).toBe(start.epoch + 1);
    expect(e1.statsVersion).toBe(start.statsVersion + 1);
    expect(e1.statsAt).toBe(String(baseline(db, "gpu:rtx-3080-10gb", "used")!.computed_at));
    expect(first.epoch).toBe(e1.epoch);

    const second = computeStats(db, new Date(NOW.getTime() + 60_000));
    expect(second.written).toEqual({ productDaily: 0, subcatDaily: 0, baselines: 0 });
    expect(second.epoch).toBeNull();
    expect(readEpoch(db.$client)).toEqual(e1);
  });

  test("the first run after 0004 fills the kept counts without announcing new figures", () => {
    const db = openDb(":memory:");
    const sold = (id: number, price: number, soldAt: string): Seed => ({
      id,
      price,
      status: "sold",
      soldAt,
      firstSeenAt: "2026-11-10T10:00:00Z",
      createdTime: "2026-11-10T10:00:00Z",
      lastSeenAt: "2026-11-15T10:00:00Z",
    });
    seed(db, [...outlierGroup, sold(11, 1000, "2026-11-22T08:00:00Z"), sold(12, 1050, "2026-11-22T09:00:00Z"), sold(13, 1100, "2026-11-22T10:00:00Z"), sold(14, 1150, "2026-11-22T11:00:00Z")]);
    computeStats(db, new Date("2026-11-22T12:00:00Z"));
    computeStats(db, NOW);
    // What an upgraded database looks like: every figure is there, the new columns are not.
    db.$client.exec("UPDATE product_daily SET ask_kept_n = NULL, sold_kept_n = NULL");
    db.$client.exec("UPDATE baselines SET ask_kept_n = NULL, sold_kept_n = NULL, computed_at = '2026-11-20T00:00:00.000Z'");
    const before = readEpoch(db.$client);

    const res = computeStats(db, new Date(NOW.getTime() + 3_600_000));
    expect(res.healed.productDaily).toBe(0); // no sold figure moved
    expect(res.healed.subcatDaily).toBe(0);
    const after = readEpoch(db.$client);
    expect(after.epoch).toBe(before.epoch + 1); // the new counts are data: caches refresh once
    expect(after.statsVersion).toBe(before.statsVersion); // ...but the published figures did not move
    expect(after.statsAt).toBe(before.statsAt);
    expect(res.epoch).toBe(after.epoch);
    // Today and the baselines are recomputed whole, so their counts are filled in; a past day keeps
    // NULL ("not recorded") until its sold side really changes.
    expect(row(db, "gpu:rtx-3080-10gb", "used")!.ask_kept_n).toBe(5);
    expect(baseline(db, "gpu:rtx-3080-10gb", "used")!.ask_kept_n).toBe(5);
    expect(baseline(db, "gpu:rtx-3080-10gb", "used")!.computed_at).toBe("2026-11-20T00:00:00.000Z");
    const past = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(past.sold_n).toBe(4);
    expect(past.sold_kept_n).toBeNull();

    const again = computeStats(db, new Date(NOW.getTime() + 7_200_000));
    expect(again.written).toEqual({ productDaily: 0, subcatDaily: 0, baselines: 0 });
    expect(again.epoch).toBeNull();

    // A real change to that day heals it, and fills its count with it.
    db.update(schema.listings).set({ status: "active", soldAt: null }).where(eq(schema.listings.id, 14)).run();
    const healed = computeStats(db, new Date(NOW.getTime() + 10_800_000));
    expect(healed.healed.productDaily).toBeGreaterThan(0);
    expect(readEpoch(db.$client).statsVersion).toBe(before.statsVersion + 1);
    const fixed = row(db, "gpu:rtx-3080-10gb", "used", "2026-11-22")!;
    expect(fixed.sold_n).toBe(3);
    expect(fixed.sold_kept_n).toBe(3);
  });

  test("a baseline from before 0004 gains its kept counts under its old computed_at", () => {
    const db = openDb(":memory:");
    seed(db, outlierGroup);
    computeStats(db, NOW);
    // What an upgraded database looks like: the figures are there, the new columns are not.
    db.$client.exec("UPDATE baselines SET ask_kept_n = NULL, sold_kept_n = NULL, computed_at = '2026-11-20T00:00:00.000Z'");
    const later = new Date(NOW.getTime() + 3_600_000);
    const res = computeStats(db, later);
    expect(res.written.baselines).toBeGreaterThan(0);
    const b = baseline(db, "gpu:rtx-3080-10gb", "used")!;
    expect(b.ask_kept_n).toBe(5);
    expect(b.computed_at).toBe("2026-11-20T00:00:00.000Z"); // the numbers did not get any newer
  });
});
