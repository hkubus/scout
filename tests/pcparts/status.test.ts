import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { SUBCAT_BY_SLUG, config, marketDay, openDb, type DB } from "../../server/pcparts";
import * as schema from "../../server/pcparts";
import { pendingListings } from "../../server/pcparts/classify";
import { bar, collectStatus, formatStatus, pendingCount, sweepProgress } from "../../server/pcparts/status";

function seed(db: DB) {
  const row = (id: number, subcat: string, opts: Partial<{ status: string; priceValue: number | null; priceType: string; soldAt: string }> = {}) => ({
    id,
    url: `https://www.olx.pl/d/oferta/x-${id}.html`,
    title: `RTX 3080 #${id}`,
    description: "Sprawna karta",
    categoryId: SUBCAT_BY_SLUG.get(subcat)!.id,
    subcat,
    priceValue: opts.priceValue === undefined ? 1500 + id : opts.priceValue,
    priceType: opts.priceType ?? "price",
    params: "[]",
    photos: "[]",
    raw: "{}",
    contentHash: `h${id}`,
    changeHash: `c${id}`,
    firstSeenAt: "2026-11-20T10:00:00.000Z",
    lastSeenAt: "2026-11-23T10:00:00.000Z",
    lastSweepId: 1,
    status: opts.status ?? "active",
    soldAt: opts.soldAt ?? null,
  });
  db.insert(schema.listings)
    .values([
      row(1, "gpu"),
      row(2, "gpu"),
      row(3, "cpu"),
      row(4, "ram", { priceType: "exchange" }), // swaps never queue for Jev
      row(5, "gpu", { status: "sold", soldAt: "2026-11-22T10:00:00.000Z" }),
      row(6, "psu", { status: "gone" }),
    ])
    .run();
  db.insert(schema.classifications)
    .values({ listingId: 1, model: "m", catalogVersion: "v", contentHash: "h1", productKey: "gpu:rtx-3080", condition: "used_working", usedPhotos: true, needsReview: false })
    .run();
  db.insert(schema.sweeps)
    .values({ startedAt: "2026-11-23T06:00:00.000Z", finishedAt: "2026-11-23T07:00:00.000Z", status: "ok", requests: 2340, offersSeen: 4120, newCount: 210, changedCount: 12, soldCount: 180 })
    .run();
  db.insert(schema.jevCalls)
    .values([
      { day: marketDay(), pass: "text", ok: true, cost: 0.25 },
      { day: marketDay(), pass: "photos", ok: false, cost: 0.1, status: 500 },
      { day: "2000-01-01", pass: "text", ok: true, cost: 9.99 },
    ])
    .run();
}

const now = Date.parse("2026-11-23T08:03:00.000Z");

describe("status snapshot", () => {
  test("counts listings, classifications, spend and the last sweep", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = collectStatus(db, { now, dbPath: ":memory:" });
    expect(s.listings).toEqual({ total: 6, active: 4, sold: 1, expired: 0, reposted: 0, gone: 1, other: 0 });
    expect(s.classify.classified).toBe(1);
    expect(s.classify.withPhotos).toBe(1);
    expect(s.sweep.last).toMatchObject({ id: 1, status: "ok", requests: 2340, offersSeen: 4120, newCount: 210, soldCount: 180 });
    expect(s.sweep.last!.durationMs).toBe(3_600_000);
    expect(s.sweep.last!.agoMs).toBe(3_780_000); // finished at 07:00, now 08:03
    expect(s.listings.total).toBeGreaterThan(s.listings.active);
  });

  test("today's spend ignores other days and is compared with the cap", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = collectStatus(db, { now, dbPath: ":memory:" });
    expect(s.jev.day).toBe(marketDay());
    expect(s.jev.spent).toBeCloseTo(0.35, 5);
    expect(s.jev.cap).toBe(config.jevDailyCapUsd);
    expect(s.jev.calls).toBe(2);
    expect(s.jev.failed).toBe(1);
    expect(s.jev.avgCost).toBeCloseTo(0.175, 5);
  });

  test("next sweep is one interval after the last one started", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = collectStatus(db, { now, dbPath: ":memory:" });
    const expected = Date.parse("2026-11-23T06:00:00.000Z") + config.sweepIntervalHours * 3_600_000;
    expect(s.sweep.nextAt).toBe(expected);
    expect(s.sweep.nextInMs).toBe(expected - now);
  });

  test("a running sweep reports slice progress and an ETA", () => {
    const db = openDb(":memory:");
    seed(db);
    const startedAt = "2026-11-23T07:00:00.000Z";
    db.insert(schema.sweeps)
      .values({
        startedAt,
        status: "running",
        stats: JSON.stringify({ gpu: { slices: 10, covered: 5, expected: 400 }, cpu: { slices: 10, covered: 5, expected: 200 } }),
      })
      .run();
    const s = collectStatus(db, { now: Date.parse("2026-11-23T07:10:00.000Z"), dbPath: ":memory:" });
    expect(s.sweep.running).not.toBeNull();
    expect(s.sweep.running!.elapsedMs).toBe(600_000);
    expect(s.sweep.running!.progress).toMatchObject({ slicesDone: 10, slicesTotal: 20, offersExpected: 600 });
    expect(s.sweep.running!.progress.pct).toBe(0.5);
    expect(s.sweep.running!.progress.etaMs).toBe(600_000); // 10 min for half → 10 min left
    expect(s.sweep.nextAt).toBeNull(); // nothing to schedule while one runs
  });

  test("the pending count matches what the classifier would actually pick", () => {
    const db = openDb(":memory:");
    seed(db);
    expect(pendingCount(db)).toBe(pendingListings(db).length);
    // gpu 2 and cpu 3 are pending (1 is classified, 4 is a swap, 5 is sold, 6 is an OLX-param subcat)
    expect(pendingCount(db)).toBe(2);
  });
});

describe("status rendering", () => {
  test("progress bars", () => {
    expect(bar(0, 10)).toBe("[------------]");
    expect(bar(5, 10)).toBe("[######------]");
    expect(bar(10, 10)).toBe("[############]");
    expect(bar(1, 0)).toBe("[------------]");
  });

  test("sweepProgress tolerates a row without stats", () => {
    expect(sweepProgress("", 1000)).toMatchObject({ slicesDone: 0, slicesTotal: 0, pct: 0, etaMs: null });
    expect(sweepProgress("{}", 1000)).toMatchObject({ slicesDone: 0, slicesTotal: 0 });
    expect(sweepProgress("not json", 1000).pct).toBe(0);
  });

  test("the report shows the queue, spend bar, last sweep and next ETA", () => {
    const db = openDb(":memory:");
    seed(db);
    const text = formatStatus(collectStatus(db, { now, dbPath: "/tmp/olx.db" }));
    expect(text).toContain("olxdemon status");
    expect(text).toContain("/tmp/olx.db");
    expect(text).toContain("2 pending");
    expect(text).toContain("1 classified");
    expect(text).toContain("need review");
    expect(text).toContain("$0.3500 / $2");
    expect(text).toContain("[");
    expect(text).toContain("#1 ok");
    expect(text).toContain("took 1h 00m");
    expect(text).toContain("next sweep");
    expect(text).toContain("gpu 2");
  });

  test("calls the listings that left the market probable sales, never sold", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = collectStatus(db, { now, dbPath: "/tmp/olx.db" });
    const text = formatStatus(s);
    expect(text).toContain("4 active (66.7%) · 1 probable sale · 0 expired"); // listing 5
    expect(text).toContain("gpu 2 (1 probable sale)");
    expect(text).toContain("12 changed · 180 probable sales · 2,340 requests"); // the last sweep
    expect(text).not.toMatch(/\bsold\b/);
    // The data keeps the stored status name: `--json` and monitoring read these keys.
    expect(s.listings.sold).toBe(1);
    expect(s.sweep.last!.soldCount).toBe(180);
  });

  test("a fresh DB says there are no sweeps yet instead of printing nulls", () => {
    const db = openDb(":memory:");
    const text = formatStatus(collectStatus(db, { now, dbPath: ":memory:" }));
    expect(text).toContain("none yet");
    expect(text).not.toContain("null");
  });
});
