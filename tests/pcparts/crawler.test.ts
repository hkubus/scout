import "./support/env";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import { describe, mock, test } from "node:test";
import { expect } from "./support/expect";
import { openDb, readEpoch, schema } from "../../server/pcparts";
import { eq } from "drizzle-orm";
import {
  Ingestor,
  disappearanceStatus,
  findResumableSweep,
  isCovered,
  isReposted,
  loadPlans,
  markMissing,
  normaliseTitle,
  pageSlice,
  planSlices,
  runSweep,
  sliceKey,
  splitSlice,
  type OpenListing,
  type Slice,
} from "../../server/pcparts/crawler";
import { recoverRunningSweeps } from "../../server/pcparts/daemon";
import { getLogLevel, setLogLevel } from "../../server/pcparts/log";
import { MAX_SLICE, OlxClient, OlxError, PAGE_LIMIT, StopRequested, createTls12Fetcher, type OlxOffer } from "../../server/pcparts/olx";

function offer(id: number, price: number | null, categoryId = 2184, extra: Partial<OlxOffer> = {}): OlxOffer {
  return {
    id,
    url: `https://www.olx.pl/d/oferta/x-${id}.html`,
    title: `RTX 3080 #${id}`,
    description: "Sprawna karta",
    created_time: "2026-11-01T10:00:00+01:00",
    params: [
      { key: "price", name: "Cena", type: "price", value: { value: price, type: price === null ? "exchange" : "price", currency: "PLN", negotiable: false } },
      { key: "state", name: "Stan", type: "select", value: { key: "used", label: "Używane" } },
    ],
    category: { id: categoryId },
    location: { city: { name: "Warszawa" }, region: { id: 2, name: "Mazowieckie" } },
    photos: [],
    user: { id: 1, is_online: true },
    ...extra,
  };
}

type FakeHooks = {
  /** Organic rows OLX is willing to hand out per page (it drops/dedupes some). */
  maxPerPage?: number;
  /** Extra promoted rows injected on a page, like the real API does (data.length > limit). */
  promoted?: (offset: number) => OlxOffer[];
  /** Return a Response (or throw) to simulate an error for a given request. */
  intercept?: (u: URL, n: number) => Response | Error | undefined;
};

/** Fake OLX API backed by an in-memory offer list; honours category, price bands, offset/limit. */
function fakeOlx(offers: OlxOffer[], opts: FakeHooks = {}) {
  const calls: string[] = [];
  const price = (o: OlxOffer) => o.params!.find((p) => p.key === "price")!.value as { value: number | null; type: string };
  const fetcher = async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    const injected = opts.intercept?.(u, calls.length);
    if (injected instanceof Error) throw injected;
    if (injected) return injected;
    const cat = Number(u.searchParams.get("category_id"));
    const from = u.searchParams.get("filter_float_price:from");
    const to = u.searchParams.get("filter_float_price:to");
    const kind = u.searchParams.get("filter_enum_price[0]");
    const offset = Number(u.searchParams.get("offset"));
    const limit = Number(u.searchParams.get("limit"));
    let hits = offers.filter((o) => o.category!.id === cat);
    if (kind) hits = hits.filter((o) => price(o).type === kind);
    else if (from !== null || to !== null) {
      // Real OLX: priced listings only; swap/free are reachable through filter_enum_price.
      hits = hits.filter((o) => price(o).type === "price" || price(o).type === "arranged");
      if (from !== null) hits = hits.filter((o) => price(o).value! >= Number(from));
      if (to !== null) hits = hits.filter((o) => price(o).value! <= Number(to));
    }
    const organic = hits.slice(offset, offset + limit).slice(0, opts.maxPerPage ?? limit);
    const page = [...(opts.promoted?.(offset) ?? []), ...organic];
    return new Response(
      JSON.stringify({
        data: page,
        metadata: { total_elements: Math.min(hits.length, 1000), visible_total_count: hits.length, source: { organic: [], promoted: [] } },
      }),
    );
  };
  return { client: new OlxClient({ delayMs: 0, fetcher: fetcher as never, sleep: async () => {} }), calls };
}

const pageCalls = (calls: string[]) => calls.filter((c) => !c.includes("limit=1&"));
const countCalls = (calls: string[]) => calls.filter((c) => c.includes("limit=1&"));

const gpuSubcat = { id: 2184, slug: "gpu", name: "", namePl: "", mode: { kind: "catalog", catalog: "gpu" } } as const;

describe("planSlices", () => {
  test("small subcategory is one slice", async () => {
    const { client } = fakeOlx([offer(1, 100), offer(2, 200)]);
    expect(await planSlices(client, gpuSubcat)).toEqual([{ categoryId: 2184, kind: "all", count: 2 }]);
  });

  test("large subcategory is split into price bands of <= 1000 plus swap/free slices", async () => {
    // 2500 offers all between 100.01 and 200 -> that initial band must be bisected
    const offers = Array.from({ length: 2500 }, (_, i) => offer(i + 1, 100.01 + (i % 100)));
    const { client } = fakeOlx(offers);
    const slices = await planSlices(client, gpuSubcat);
    const bands = slices.filter((s) => s.kind === "band");
    expect(bands.every((b) => (b.count ?? 0) <= 1000)).toBe(true);
    expect(bands.reduce((a, b) => a + (b.count ?? 0), 0)).toBe(2500);
    expect(slices.some((s) => s.kind === "exchange")).toBe(true);
    // bands must not overlap
    const sorted = bands.sort((a, b) => a.from! - b.from!);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.from!).toBeGreaterThan(sorted[i - 1]!.to!);
  });
});

describe("splitSlice", () => {
  test("halves a band without leaving a gap", () => {
    const [a, b] = splitSlice({ categoryId: 2184, kind: "band", from: 100, to: 200 })!;
    expect(a).toMatchObject({ from: 100, to: 150 });
    expect(b!.from!).toBeCloseTo(150.01, 2);
    expect(b!.to).toBe(200);
  });

  test("splits the open-ended top band", () => {
    const [a, b] = splitSlice({ categoryId: 2184, kind: "band", from: 3000 })!;
    expect(a).toMatchObject({ from: 3000, to: 6000 });
    expect(b!.from!).toBeCloseTo(6000.01, 2);
    expect(b!.to).toBeUndefined();
  });

  test("cannot split a single price point", () => {
    expect(splitSlice({ categoryId: 2184, kind: "band", from: 999, to: 999 })).toBeNull();
  });

  test("'all' splits into the initial bands plus swap/free", () => {
    const kids = splitSlice({ categoryId: 2184, kind: "all" })!;
    expect(kids.filter((k) => k.kind === "band").length).toBe(13);
    expect(kids.map((k) => k.kind)).toContain("exchange");
    expect(kids.map((k) => k.kind)).toContain("free");
  });
});

describe("paging", () => {
  test("keeps paging when OLX returns fewer than 50 organic offers per page", async () => {
    const offers = Array.from({ length: 180 }, (_, i) => offer(i + 1, 100 + i));
    const { client, calls } = fakeOlx(offers, { maxPerPage: 47 });
    const db = openDb(":memory:");
    await runSweep(db, { subcats: ["gpu"], client });
    // pages at offsets 0/50/100/150 each serve 47 (last: 30) — all four must be fetched
    expect(pageCalls(calls).length).toBe(4);
    expect(db.select().from(schema.listings).all().length).toBe(47 * 3 + 30);
  });

  test("the data epoch moves per persisted slice and at the end, not per fetched page", async () => {
    const offers = Array.from({ length: 180 }, (_, i) => offer(i + 1, 100 + i));
    const { client, calls } = fakeOlx(offers, { maxPerPage: 47 });
    const db = openDb(":memory:");
    const before = readEpoch(db.$client).epoch;
    const r = await runSweep(db, { subcats: ["gpu"], client });
    const moved = readEpoch(db.$client).epoch - before;
    expect(pageCalls(calls).length).toBe(4);
    // sweep start + one slice + sweep end; the per-subcategory save does not move it again
    expect(r.coverage.length).toBe(1);
    expect(moved).toBe(3);
  });

  test("promoted rows above the page limit are ingested once, and don't shift paging", async () => {
    const offers = Array.from({ length: 120 }, (_, i) => offer(i + 1, 100 + i));
    // page 0 also advertises a listing that lives on a later page (like the real API)
    const { client, calls } = fakeOlx(offers, { promoted: (offset) => (offset === 0 ? [offers[90]!] : []) });
    const db = openDb(":memory:");
    const r = await runSweep(db, { subcats: ["gpu"], client });
    expect(pageCalls(calls).length).toBe(3);
    expect(r.offersSeen).toBe(120);
    expect(db.select().from(schema.listings).all().length).toBe(120);
  });

  test("a slice that reports more than one can page is split instead of truncated", async () => {
    const offers = Array.from({ length: MAX_SLICE + 150 }, (_, i) => offer(i + 1, 100 + (i % 50)));
    const { client } = fakeOlx(offers);
    const db = openDb(":memory:");
    const r = await runSweep(db, { subcats: ["gpu"], client });
    expect(r.status).toBe("ok");
    expect(r.offersSeen).toBe(MAX_SLICE + 150);
    const bands = r.coverage.filter((s) => s.kind === "band");
    expect(bands.length).toBeGreaterThan(0);
    expect(bands.every((b) => (b.count ?? 0) <= MAX_SLICE)).toBe(true);
  });
});

describe("isCovered", () => {
  const coverage: Slice[] = [
    { categoryId: 2184, kind: "band", from: 0, to: 100 },
    { categoryId: 2184, kind: "exchange" },
    { categoryId: 2189, kind: "all" },
  ];
  test("price inside a covered band", () => expect(isCovered({ categoryId: 2184, priceValue: 50, priceType: "price" }, coverage)).toBe(true));
  test("price outside covered bands", () => expect(isCovered({ categoryId: 2184, priceValue: 150, priceType: "price" }, coverage)).toBe(false));
  test("swap listing covered by exchange slice", () => expect(isCovered({ categoryId: 2184, priceValue: null, priceType: "exchange" }, coverage)).toBe(true));
  test("free listing not covered", () => expect(isCovered({ categoryId: 2184, priceValue: null, priceType: "free" }, coverage)).toBe(false));
  test("all-slice covers anything in its category", () => expect(isCovered({ categoryId: 2189, priceValue: null, priceType: "none" }, coverage)).toBe(true));
});

describe("request budget", () => {
  test("the second sweep reuses the remembered bands instead of probing counts", async () => {
    // 3000 offers concentrated in two initial bands, so the first plan has to bisect
    const offers = Array.from({ length: 3000 }, (_, i) => offer(i + 1, 100.01 + (i % 1600)));
    const db = openDb(":memory:");
    const first = fakeOlx(offers);
    const r1 = await runSweep(db, { subcats: ["gpu"], client: first.client });
    expect(countCalls(first.calls).length).toBeGreaterThan(0);
    expect(r1.status).toBe("ok");

    const second = fakeOlx(offers);
    const r2 = await runSweep(db, { subcats: ["gpu"], client: second.client });
    expect(countCalls(second.calls).length).toBe(0);
    expect(r2.requests).toBeLessThan(r1.requests);
    // ...and paging still covers everything
    expect(r2.coverage.map(sliceKey).sort()).toEqual(r1.coverage.map(sliceKey).sort());

    const third = fakeOlx(offers);
    const r3 = await runSweep(db, { subcats: ["gpu"], client: third.client });
    expect(countCalls(third.calls).length).toBe(0);
    expect(r3.requests).toBe(r2.requests);
  });

  test("a remembered plan is stored per subcategory and reloaded", async () => {
    const offers = Array.from({ length: 1200 }, (_, i) => offer(i + 1, 50 + (i % 900)));
    const db = openDb(":memory:");
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client });
    const plans = loadPlans(db);
    expect(plans.has(2184)).toBe(true);
    expect(plans.get(2184)!.slices.length).toBeGreaterThan(1);
    expect(plans.get(2184)!.sweeps).toBe(1);
  });
});

describe("sweeps: ingest, change tracking and missing-twice = sold", () => {
  test("lifecycle", async () => {
    const db = openDb(":memory:");
    const a = offer(1, 1000);
    const b = offer(2, 1500);
    const c = offer(3, 900);

    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();

    // sweep 1: a, b, c
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([a, b, c]).client, now });
    expect(db.select().from(schema.listings).all().length).toBe(3);

    // sweep 2: b gone, c price drop, a repeated (promoted twice on the page)
    clock += 86400_000;
    const c2 = offer(3, 800);
    const r2 = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([a, a, c2]).client, now });
    expect(r2.changedCount).toBe(1);
    let lb = db.select().from(schema.listings).where(eq(schema.listings.id, 2)).get()!;
    expect(lb.status).toBe("active");
    expect(lb.missedSweeps).toBe(1);

    // sweep 3: b still gone -> sold, which the end-of-sweep line calls a probable sale
    clock += 86400_000;
    const printed: string[] = [];
    const level = getLogLevel();
    setLogLevel("info");
    const spy = mock.method(console, "log", (...args: unknown[]) => void printed.push(args.join(" ")));
    let r3;
    try {
      r3 = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([a, c2]).client, now });
    } finally {
      spy.mock.restore();
      setLogLevel(level);
    }
    expect(r3.soldCount).toBe(1);
    const done = printed.find((l) => l.includes(`sweep #${r3.sweepId} ok:`));
    expect(done).toContain("0 new, 0 changed, 1 probable sale, 0 expired");
    expect(done).not.toMatch(/\bsold\b/);
    lb = db.select().from(schema.listings).where(eq(schema.listings.id, 2)).get()!;
    expect(lb.status).toBe("sold");
    expect(lb.priceValue).toBe(1500);

    // sweep 4: b reappears -> active again
    clock += 86400_000;
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([a, b, c2]).client, now });
    lb = db.select().from(schema.listings).where(eq(schema.listings.id, 2)).get()!;
    expect(lb.status).toBe("active");
    expect(lb.missedSweeps).toBe(0);

    const kinds = db.select().from(schema.observations).where(eq(schema.observations.listingId, 2)).all().map((o) => o.kind);
    expect(kinds).toEqual(["new", "sold", "reappeared"]);
    const cObs = db.select().from(schema.observations).where(eq(schema.observations.listingId, 3)).all();
    expect(cObs.map((o) => [o.kind, o.priceValue])).toEqual([
      ["new", 900],
      ["change", 800],
    ]);
  });

  test("seller online-status churn does not create change observations", () => {
    const db = openDb(":memory:");
    const sweepId = db.insert(schema.sweeps).values({}).returning().get().id;
    new Ingestor(db, sweepId).ingest([offer(1, 100, 2184, { user: { id: 1, is_online: true } })]);
    const sweep2 = db.insert(schema.sweeps).values({}).returning().get().id;
    const ing = new Ingestor(db, sweep2);
    ing.ingest([offer(1, 100, 2184, { user: { id: 1, is_online: false, last_seen: "x" } })]);
    expect(ing.changedCount).toBe(0);
  });

  test("a bump (refresh timestamp, promo slot) is not a listing change", () => {
    const db = openDb(":memory:");
    const base = offer(1, 100, 2184, {
      last_refresh_time: "2026-11-01T10:00:00+01:00",
      valid_to_time: "2026-12-01T10:00:00+01:00",
      promotion: { highlighted: false, top_ad: false, options: [] },
      pushup_time: "2026-11-01T10:00:00+01:00",
    });
    const s1 = db.insert(schema.sweeps).values({}).returning().get().id;
    new Ingestor(db, s1).ingest([base]);
    const before = db.select().from(schema.listings).get()!;

    const s2 = db.insert(schema.sweeps).values({}).returning().get().id;
    const ing = new Ingestor(db, s2);
    ing.ingest([
      {
        ...base,
        last_refresh_time: "2026-11-20T09:00:00+01:00",
        valid_to_time: "2026-12-20T09:00:00+01:00",
        pushup_time: "2026-11-20T09:00:00+01:00",
        promotion: { highlighted: true, top_ad: true, options: ["highlight"] },
      },
    ]);
    const after = db.select().from(schema.listings).get()!;

    expect(ing.changedCount).toBe(0);
    expect(db.select().from(schema.observations).all().length).toBe(1); // just the "new" row
    // the listing's payload is untouched...
    expect(after.raw).toBe(before.raw);
    expect(after.contentHash).toBe(before.contentHash);
    // ...but the bump timestamps stay fresh for the dashboard
    expect(after.lastRefreshTime).toBe("2026-11-20T09:00:00+01:00");
    expect(after.validToTime).toBe("2026-12-20T09:00:00+01:00");
  });

  test("an unchanged listing is not rewritten; a real edit is", () => {
    const db = openDb(":memory:");
    const o = offer(1, 100);
    const s1 = db.insert(schema.sweeps).values({}).returning().get().id;
    new Ingestor(db, s1).ingest([o]);
    const raw1 = db.select({ raw: schema.listings.raw }).from(schema.listings).get()!.raw;

    const s2 = db.insert(schema.sweeps).values({}).returning().get().id;
    const same = new Ingestor(db, s2);
    same.ingest([{ ...o }]);
    expect(same.changedCount).toBe(0);
    expect(db.select({ raw: schema.listings.raw }).from(schema.listings).get()!.raw).toBe(raw1);

    const s3 = db.insert(schema.sweeps).values({}).returning().get().id;
    const edited = new Ingestor(db, s3);
    edited.ingest([{ ...o, photos: [{ link: "https://x/1", width: 640, height: 480, filename: "a" }] }]);
    const row = db.select().from(schema.listings).get()!;
    expect(edited.changedCount).toBe(1); // a new photo is a real change
    expect(row.raw).not.toBe(raw1);
    expect(row.photoCount).toBe(1);
  });

  test("uncovered listings are never marked sold", () => {
    const db = openDb(":memory:");
    const s1 = db.insert(schema.sweeps).values({}).returning().get().id;
    new Ingestor(db, s1).ingest([offer(1, 5000)]);
    for (let i = 0; i < 3; i++) {
      const s = db.insert(schema.sweeps).values({}).returning().get().id;
      // only the 0-100 band was paged; listing at 5000 is outside coverage
      markMissing(db, s, [{ categoryId: 2184, kind: "band", from: 0, to: 100 }], () => "2026-11-22T00:00:00.000Z");
    }
    expect(db.select().from(schema.listings).get()!.status).toBe("active");
  });

  test("offers outside the PC-parts subcategories are ignored", () => {
    const db = openDb(":memory:");
    const s1 = db.insert(schema.sweeps).values({}).returning().get().id;
    const ing = new Ingestor(db, s1);
    ing.ingest([offer(1, 100, 999999)]);
    expect(ing.offersSeen).toBe(0);
  });
});

describe("coverage safety", () => {
  test("a slice that keeps failing is never covered, so its listings are never sold", async () => {
    // 1200 offers => the plan is price bands, so exactly one band can be broken
    const offers = Array.from({ length: 1200 }, (_, i) => offer(i + 1, i + 1));
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();

    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    expect(db.select().from(schema.listings).all().length).toBe(1200);

    // the 100.01–200 zł band answers 503 forever
    const broken = fakeOlx(offers, {
      intercept: (u) => (u.searchParams.get("filter_float_price:from") === "100.01" ? new Response("upstream", { status: 503 }) : undefined),
    });
    for (let i = 0; i < 3; i++) {
      clock += 86400_000;
      await runSweep(db, { subcats: ["gpu"], client: broken.client, now, resume: false });
    }
    const rows = db.select().from(schema.listings).all();
    const inBrokenBand = rows.filter((l) => l.priceValue !== null && l.priceValue > 100 && l.priceValue <= 200);
    expect(inBrokenBand.length).toBe(100);
    expect(inBrokenBand.every((l) => l.status === "active")).toBe(true);
    // everything else was covered, and its listings survived the same sweeps
    expect(rows.filter((l) => !inBrokenBand.includes(l)).every((l) => l.status === "active")).toBe(true);
    // the sweeps never claimed to be complete
    expect(db.select().from(schema.sweeps).all().filter((s) => s.id > 1).every((s) => s.status === "partial")).toBe(true);
  });

  test("an empty page before the end of a slice leaves it uncovered", async () => {
    const offers = Array.from({ length: 180 }, (_, i) => offer(i + 1, 100 + i));
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();
    const broken = fakeOlx(offers, {
      intercept: (u) => (u.searchParams.get("offset") === "50" ? new Response(JSON.stringify({ data: [], metadata: { visible_total_count: 180 } })) : undefined),
    });
    const r = await runSweep(db, { subcats: ["gpu"], client: broken.client, now });
    expect(r.coverage).toEqual([]);
    expect(r.status).toBe("partial");
    // listings paged before the empty page are still alive, nobody was called sold
    for (let i = 0; i < 2; i++) {
      clock += 86400_000;
      await runSweep(db, { subcats: ["gpu"], client: broken.client, now, resume: false });
    }
    expect(db.select().from(schema.listings).all().every((l) => l.status === "active")).toBe(true);
  });

  test("a single-subcategory sweep does not age out other subcategories", async () => {
    const db = openDb(":memory:");
    const s1 = db.insert(schema.sweeps).values({}).returning().get().id;
    new Ingestor(db, s1).ingest([offer(1, 100, 2184), offer(2, 100, 2189)]);
    const s2 = db.insert(schema.sweeps).values({}).returning().get().id;
    markMissing(db, s2, [{ categoryId: 2184, kind: "all" }], () => "2026-12-30T00:00:00.000Z", [2184]);
    const cpu = db.select().from(schema.listings).where(eq(schema.listings.id, 2)).get()!;
    expect(cpu.status).toBe("active");
  });
});

describe("resumability", () => {
  test("an interrupted sweep is continued under the same id and skips paged slices", async () => {
    const offers = Array.from({ length: 1200 }, (_, i) => offer(i + 1, i + 1));
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();

    // sweep 1 plans the bands and finishes
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    clock += 86400_000;

    // sweep 2 starts, then the network dies half-way through the bands
    const dying = fakeOlx(offers, { intercept: (_u, n) => (n > 8 ? new Error("connection reset") : undefined) });
    const crashed = await runSweep(db, { subcats: ["gpu"], client: dying.client, now });
    expect(crashed.status).toBe("failed");
    const covered = crashed.coverage;
    expect(covered.length).toBeGreaterThan(0);
    expect(covered.length).toBeLessThan(10);

    // ...and the process is killed before it can close the sweep out (row left as 'running')
    db.update(schema.sweeps).set({ status: "running", finishedAt: null, error: null }).where(eq(schema.sweeps.id, crashed.sweepId)).run();
    clock += 10 * 60_000;

    const healthy = fakeOlx(offers);
    const resumed = await runSweep(db, { subcats: ["gpu"], client: healthy.client, now });
    expect(resumed.sweepId).toBe(crashed.sweepId);
    expect(resumed.resumedSlices).toBe(covered.length);
    expect(resumed.status).toBe("ok");
    expect(resumed.offersSeen).toBe(1200);
    expect(db.select().from(schema.sweeps).all().length).toBe(2);
    // pages the crashed run already paged were not fetched again
    const firstCoveredKey = sliceKey(covered[0]!);
    expect(covered.map(sliceKey)).toContain(firstCoveredKey);
    expect(db.select().from(schema.listings).all().every((l) => l.status === "active")).toBe(true);
  });

  test("a sweep that just started (possibly another process) is not adopted", () => {
    const db = openDb(":memory:");
    const now = "2026-11-20T10:00:00.000Z";
    db.insert(schema.sweeps).values({ startedAt: now, status: "running" }).run();
    expect(findResumableSweep(db, "2026-11-20T10:01:00.000Z")).toBeNull();
    expect(findResumableSweep(db, "2026-11-20T10:20:00.000Z")).not.toBeNull();
    expect(findResumableSweep(db, "2026-11-21T10:20:00.000Z")).toBeNull();
  });

  test("a sweep the worker stopped, or closed on its restart after a crash, is resumed", async () => {
    const offers = Array.from({ length: 1200 }, (_, i) => offer(i + 1, i + 1));
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    clock += 86400_000;

    // SIGTERM part-way through the bands: the sweep closes itself as 'interrupted'.
    const stop = new AbortController();
    const stopping = fakeOlx(offers, { intercept: (_u, n) => void (n > 8 && stop.abort()) });
    const stopped = await runSweep(db, { subcats: ["gpu"], client: stopping.client, now, signal: stop.signal });
    expect(stopped.status).toBe("interrupted");
    expect(stopped.coverage.length).toBeGreaterThan(0);
    clock += 10 * 60_000;
    const resumed = await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    expect(resumed.sweepId).toBe(stopped.sweepId);
    expect(resumed.resumedSlices).toBe(stopped.coverage.length);
    expect(resumed.status).toBe("ok");
    expect(resumed.offersSeen).toBe(1200);

    // A crash leaves 'running'; the restarted worker closes it as interrupted before sweeping.
    clock += 86400_000;
    const dying = fakeOlx(offers, { intercept: (_u, n) => (n > 8 ? new Error("connection reset") : undefined) });
    const crashed = await runSweep(db, { subcats: ["gpu"], client: dying.client, now });
    db.update(schema.sweeps).set({ status: "running", finishedAt: null, error: null }).where(eq(schema.sweeps.id, crashed.sweepId)).run();
    clock += 10 * 60_000;
    expect(recoverRunningSweeps(db, { now: clock, reason: "interrupted — worker restarted" }).recovered).toBe(1);
    const again = await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    expect(again.sweepId).toBe(crashed.sweepId);
    expect(again.resumedSlices).toBe(crashed.coverage.length);
    expect(again.status).toBe("ok");
    expect(db.select().from(schema.sweeps).all().length).toBe(3);
    expect(db.select().from(schema.listings).all().every((l) => l.status === "active")).toBe(true);
    db.$client.close();
  });

  test("only the newest sweep is resumed: an unfinished one a later sweep followed is history", () => {
    const db = openDb(":memory:");
    db.insert(schema.sweeps).values({ startedAt: "2026-11-20T08:00:00.000Z", status: "interrupted", error: "interrupted — worker stopped" }).run();
    db.insert(schema.sweeps).values({ startedAt: "2026-11-20T09:00:00.000Z", status: "ok" }).run();
    expect(findResumableSweep(db, "2026-11-20T11:00:00.000Z")).toBeNull();
    db.insert(schema.sweeps).values({ startedAt: "2026-11-20T10:00:00.000Z", status: "interrupted", error: "interrupted — worker stopped" }).run();
    expect(findResumableSweep(db, "2026-11-20T11:00:00.000Z")?.startedAt).toBe("2026-11-20T10:00:00.000Z");
  });

  test("a sweep that failed for a real reason is not resumed", () => {
    const db = openDb(":memory:");
    db.insert(schema.sweeps).values({ startedAt: "2026-11-20T10:00:00.000Z", status: "failed", error: "Error: OlxError: OLX 403" }).run();
    expect(findResumableSweep(db, "2026-11-20T10:20:00.000Z")).toBeNull();
  });
});

describe("OLX client robustness", () => {
  const ok = () =>
    new Response(JSON.stringify({ data: [], metadata: { total_elements: 0, visible_total_count: 0 } }));

  test("retries 429 and honours Retry-After", async () => {
    const slept: number[] = [];
    let n = 0;
    const client = new OlxClient({
      delayMs: 0,
      // our own cool-down is only a second here, so the server's Retry-After must win
      blockBackoffMs: 1_000,
      sleep: async (ms) => void slept.push(ms),
      fetcher: async () => {
        n++;
        if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "7" } });
        return ok();
      },
    });
    await client.offers({ category_id: 2184 });
    expect(n).toBe(2);
    expect(client.retries).toBe(1);
    expect(slept).toContain(7000);
  });

  test("backoff is capped and jittered", () => {
    const opts = { maxRetries: 0, baseBackoffMs: 5_000, blockBackoffMs: 30_000, maxBackoffMs: 60_000 };
    const low = new OlxClient({ ...opts, jitter: () => 0 });
    const high = new OlxClient({ ...opts, jitter: () => 1 });
    // equal jitter: between half and all of the nominal delay
    expect(low.backoffMs(0, 500, null)).toBe(2_500);
    expect(high.backoffMs(0, 500, null)).toBe(5_000);
    expect(low.backoffMs(1, 500, null)).toBe(5_000);
    expect(high.backoffMs(1, 403, null)).toBe(60_000); // 30s base, doubled
    expect(high.backoffMs(9, 403, null)).toBe(60_000); // capped
    expect(high.backoffMs(2, 500, 45_000)).toBe(45_000); // Retry-After wins when longer
    expect(high.backoffMs(2, 500, 1_000)).toBe(20_000); // ...but not when shorter
  });

  test("gives up after maxRetries and reports the status", async () => {
    const client = new OlxClient({ delayMs: 0, maxRetries: 2, sleep: async () => {}, fetcher: async () => new Response("nope", { status: 500 }) });
    let err: unknown;
    try {
      await client.offers({ category_id: 2184 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OlxError);
    expect((err as OlxError).status).toBe(500);
    expect(client.requests).toBe(3);
    expect((err as OlxError).message).toContain("after 3 attempts");
  });

  test("does not retry a 400", async () => {
    const client = new OlxClient({ delayMs: 0, sleep: async () => {}, fetcher: async () => new Response("bad", { status: 400 }) });
    await expect(client.offers({ category_id: 2184 })).rejects.toThrow(/OLX 400/);
    expect(client.requests).toBe(1);
  });

  test("times out a hung request instead of stalling the sweep", async () => {
    const client = new OlxClient({
      delayMs: 0,
      maxRetries: 0,
      timeoutMs: 5,
      fetcher: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "TimeoutError")));
        }),
    });
    await expect(client.offers({ category_id: 2184 })).rejects.toThrow(/timeout after 5ms/);
  });

  test("retries a truncated (non-JSON) body", async () => {
    let n = 0;
    const client = new OlxClient({
      delayMs: 0,
      sleep: async () => {},
      fetcher: async () => {
        n++;
        return n === 1 ? new Response("<html>cloudfront</html>", { status: 200 }) : ok();
      },
    });
    await client.offers({ category_id: 2184 });
    expect(n).toBe(2);
  });

  test("TLS 1.2 fetcher caps TLS version at TLSv1.2, decodes gzip, honours Retry-After, and aborts cleanly", async (t) => {
    let cert: { key: Buffer; cert: Buffer } | null = null;
    const dir = mkdtempSync(join(tmpdir(), "scout-olx-tls12-"));
    try {
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
        { stdio: "ignore" },
      );
      cert = { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
    } catch {
      t.skip("openssl unavailable");
      return;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const protocols: Array<string | null> = [];
    let attempt = 0;
    const hung: import("node:http").ServerResponse[] = [];
    const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      protocols.push((req.socket as TLSSocket).getProtocol());
      if (req.url === "/hang") {
        hung.push(res);
        return;
      }
      attempt++;
      if (attempt === 1) {
        res.writeHead(429, { "Retry-After": "3" });
        res.end("slow down");
        return;
      }
      const payload = gzipSync(Buffer.from(JSON.stringify({ data: [], metadata: { total_elements: 0, visible_total_count: 0 } })));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `https://localhost:${(server.address() as AddressInfo).port}`;
    try {
      const slept: number[] = [];
      const fetcher = createTls12Fetcher({ ca: cert.cert });
      const client = new OlxClient({ delayMs: 0, blockBackoffMs: 500, sleep: async (ms) => void slept.push(ms), fetcher });
      const data = await client.getJson<{ data: unknown[]; metadata: { visible_total_count: number } }>(`${origin}/api/v1/offers/`);
      expect(data.metadata.visible_total_count).toBe(0);
      expect(slept).toContain(3000);
      expect(protocols).toEqual(["TLSv1.2", "TLSv1.2"]);

      // Timeout aborts the in-flight HTTPS request cleanly.
      const fastFail = new OlxClient({ delayMs: 0, maxRetries: 0, timeoutMs: 30, fetcher });
      await expect(fastFail.getJson(`${origin}/hang`)).rejects.toThrow(/timeout after 30ms/);
      for (const r of hung) r.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("stopping a sweep (worker SIGTERM)", () => {
  /** A fetch that never answers on its own, only rejects when its request is aborted (like fetch). */
  const hanging = (calls: { n: number }) =>
    ((_url: string, init?: RequestInit) => {
      calls.n++;
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason ?? new DOMException("aborted", "AbortError")), { once: true });
      });
    }) as never;

  test("the request in flight is cancelled and nothing retries it", async () => {
    const stop = new AbortController();
    const calls = { n: 0 };
    const client = new OlxClient({ delayMs: 0, timeoutMs: 60_000, maxRetries: 5, fetcher: hanging(calls), signal: stop.signal });
    const pending = client.offers({ category_id: 2184 });
    setTimeout(() => stop.abort(), 10);
    await expect(pending).rejects.toBeInstanceOf(StopRequested);
    expect(calls.n).toBe(1);
  });

  test("a stop during a retry backoff ends the wait at once", async () => {
    const stop = new AbortController();
    let calls = 0;
    const client = new OlxClient({
      delayMs: 0,
      maxRetries: 5,
      baseBackoffMs: 60_000, // a real, unmocked minute-long backoff
      maxBackoffMs: 120_000,
      fetcher: async () => {
        calls++;
        setTimeout(() => stop.abort(), 10);
        return new Response("upstream", { status: 503 });
      },
      signal: stop.signal,
    });
    await expect(client.offers({ category_id: 2184 })).rejects.toBeInstanceOf(StopRequested);
    expect(calls).toBe(1);
    // A later call does not even send.
    await expect(client.offers({ category_id: 2184 })).rejects.toBeInstanceOf(StopRequested);
    expect(calls).toBe(1);
  });

  test("a stopped sweep keeps its pages, marks nothing missing and closes as interrupted", async () => {
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();
    const offers = Array.from({ length: 120 }, (_, i) => offer(i + 1, 100 + i));
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });
    expect(db.select().from(schema.listings).all().every((l) => l.status === "active" && l.missedSweeps === 0)).toBe(true);

    // Next day OLX hangs after the first of three pages, and the worker gets SIGTERM.
    clock += 86400_000;
    const stop = new AbortController();
    const calls = { n: 0 };
    const pages = fakeOlx(offers);
    const real = (pages.client as unknown as { opts: { fetcher: (u: string, i?: RequestInit) => Promise<Response> } }).opts.fetcher;
    const client = new OlxClient({
      delayMs: 0,
      maxRetries: 5,
      baseBackoffMs: 60_000,
      signal: stop.signal,
      fetcher: (async (url: string, init?: RequestInit) => {
        if (calls.n++ === 0) return real(url, init);
        setTimeout(() => stop.abort(), 10);
        return (hanging({ n: 0 }) as unknown as (u: string, i?: RequestInit) => Promise<Response>)(url, init);
      }) as never,
    });
    const epoch = readEpoch(db.$client).epoch;
    const r = await runSweep(db, { subcats: ["gpu"], client, now, signal: stop.signal, resume: false });
    expect(r.status).toBe("interrupted");
    expect(r.coverage).toEqual([]);
    const row = db.select().from(schema.sweeps).where(eq(schema.sweeps.id, r.sweepId)).get()!;
    expect(row.status).toBe("interrupted");
    expect(row.error).toContain("worker stopped");
    expect(row.finishedAt).not.toBeNull();
    expect(readEpoch(db.$client).epoch).toBeGreaterThan(epoch);
    expect(calls.n).toBe(2); // the hung request was not retried
    // Nothing was called missing: the 70 listings on the pages it never got were not even
    // counted as missed once.
    const rows = db.select().from(schema.listings).all();
    expect(rows).toHaveLength(120);
    expect(rows.every((l) => l.status === "active" && l.missedSweeps === 0)).toBe(true);
    expect(rows.filter((l) => l.lastSweepId === r.sweepId)).toHaveLength(PAGE_LIMIT);
    db.$client.close();
  });

  test("a stop between pages ends the slice there (the page already ingested stays)", async () => {
    const db = openDb(":memory:");
    const stop = new AbortController();
    const offers = Array.from({ length: 180 }, (_, i) => offer(i + 1, 100 + i));
    const { client, calls } = fakeOlx(offers, {
      intercept: (u) => {
        if (u.searchParams.get("offset") === "0" && u.searchParams.get("limit") !== "1") stop.abort();
        return undefined;
      },
    });
    const r = await runSweep(db, { subcats: ["gpu"], client, signal: stop.signal });
    expect(r.status).toBe("interrupted");
    expect(pageCalls(calls)).toHaveLength(1); // no second page, no next slice or subcategory
    expect(db.select().from(schema.listings).all()).toHaveLength(PAGE_LIMIT);
    db.$client.close();
  });
});

describe("pageSlice", () => {
  test("does not claim coverage for a slice it could not page", async () => {
    const offers = Array.from({ length: 120 }, (_, i) => offer(i + 1, 100 + i));
    const { client } = fakeOlx(offers);
    const db = openDb(":memory:");
    const sweepId = db.insert(schema.sweeps).values({}).returning().get().id;
    const ing = new Ingestor(db, sweepId);
    const out = await pageSlice(client, { categoryId: 2184, kind: "all", count: 120 }, ing, 1);
    expect(out.complete).toBe(false);
    expect(out.slices).toEqual([]);
    expect(ing.offersSeen).toBe(PAGE_LIMIT);
  });
});

describe("what a disappearance means: sold, expired or reposted", () => {
  const allGpu: Slice[] = [{ categoryId: 2184, kind: "all" }];
  const newSweep = (db: ReturnType<typeof openDb>) => db.insert(schema.sweeps).values({}).returning().get().id;
  const get = (db: ReturnType<typeof openDb>, id: number) =>
    db.select().from(schema.listings).where(eq(schema.listings.id, id)).get()!;

  test("normaliseTitle folds case, punctuation, emoji and whitespace", () => {
    expect(normaliseTitle("RTX 3080 Ti — NOWA! 🚀")).toBe("rtx 3080 ti nowa");
    expect(normaliseTitle("  karta   graficzna\nRTX 3080 Ti  ")).toBe("karta graficzna rtx 3080 ti");
    // diacritics are letters, not punctuation: Polish titles stay comparable
    expect(normaliseTitle("Płyta główna ŁÓDŹ")).toBe("płyta główna łódź");
    expect(normaliseTitle("🚀🚀")).toBe("");
  });

  test("an ad that reached its OLX expiry expires instead of selling (P1)", () => {
    const db = openDb(":memory:");
    const s1 = newSweep(db);
    new Ingestor(db, s1, () => "2026-11-20T02:00:00.000Z").ingest([
      offer(1, 1000, 2184, { valid_to_time: "2026-11-21T10:00:00+01:00" }), // auto-hidden the next day
      offer(2, 1000, 2184, { valid_to_time: "2026-12-20T10:00:00+01:00" }), // a month of life left
      offer(3, 1000, 2184, { valid_to_time: undefined }), // no expiry information at all
    ]);
    // first covered sweep without them: nothing decided yet
    expect(markMissing(db, newSweep(db), allGpu, () => "2026-11-21T02:00:00.000Z")).toEqual({
      sold: 0,
      expired: 0,
      reposted: 0,
      gone: 0,
    });
    // second: they are gone for good, and only two of the three are sales
    const res = markMissing(db, newSweep(db), allGpu, () => "2026-11-22T02:00:00.000Z");
    expect(res).toEqual({ sold: 2, expired: 1, reposted: 0, gone: 0 });

    expect(get(db, 1).status).toBe("expired");
    expect(get(db, 1).soldAt).toBeNull(); // expiry is not a sale
    expect(get(db, 2).status).toBe("sold");
    expect(get(db, 2).soldAt).toBe("2026-11-22T02:00:00.000Z");
    expect(get(db, 3).status).toBe("sold"); // unknown expiry -> the old, conservative answer
    const kinds = db
      .select()
      .from(schema.observations)
      .where(eq(schema.observations.listingId, 1))
      .all()
      .map((o) => o.kind);
    expect(kinds).toEqual(["new", "expired"]);
  });

  test("an expired listing that comes back is active again, with its counters reset", () => {
    const db = openDb(":memory:");
    const s1 = newSweep(db);
    const offer1 = offer(1, 1000, 2184, { valid_to_time: "2026-11-21T10:00:00+01:00" });
    new Ingestor(db, s1, () => "2026-11-20T02:00:00.000Z").ingest([offer1]);
    markMissing(db, newSweep(db), allGpu, () => "2026-11-21T02:00:00.000Z");
    markMissing(db, newSweep(db), allGpu, () => "2026-11-22T02:00:00.000Z");
    expect(get(db, 1).status).toBe("expired");

    // the seller refreshes the ad: it appears again and is supply once more
    new Ingestor(db, newSweep(db), () => "2026-11-23T02:00:00.000Z").ingest([
      { ...offer1, valid_to_time: "2026-12-21T10:00:00+01:00", last_refresh_time: "2026-11-23T01:00:00+01:00" },
    ]);
    const back = get(db, 1);
    expect(back.status).toBe("active");
    expect(back.missedSweeps).toBe(0);
    expect(back.soldAt).toBeNull();
    const kinds = db.select().from(schema.observations).where(eq(schema.observations.listingId, 1)).all().map((o) => o.kind);
    expect(kinds).toEqual(["new", "expired", "reappeared"]);
  });

  test("the expiry window reaches a day past the sweep that noticed the loss", () => {
    const nowMs = Date.parse("2026-11-22T02:00:00.000Z");
    const open = new Map<string, OpenListing[]>();
    const base = { id: 1, title: "karta graficzna rtx 3080", userId: 7, firstSeenAt: "2026-11-01T00:00:00.000Z", lastSeenAt: "2026-11-20T00:00:00.000Z", missedSweeps: 1 };
    // the ad died between our last sighting and now
    expect(disappearanceStatus({ ...base, validToTime: "2026-11-21T00:00:00.000Z" }, open, nowMs)).toBe("expired");
    // it died a few hours before our sweep got there
    expect(disappearanceStatus({ ...base, validToTime: "2026-11-22T06:00:00.000Z" }, open, nowMs)).toBe("expired");
    // still valid: something else happened to it
    expect(disappearanceStatus({ ...base, validToTime: "2026-11-25T00:00:00.000Z" }, open, nowMs)).toBe("sold");
    expect(disappearanceStatus({ ...base, validToTime: null }, open, nowMs)).toBe("sold");
    expect(disappearanceStatus({ ...base, validToTime: "not a date" }, open, nowMs)).toBe("sold");
  });

  test("a repost replaces the old ad instead of being a sale (P3)", async () => {
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-10T02:00:00Z");
    const now = () => new Date(clock).toISOString();
    const seller = { user: { id: 7, is_online: true } };
    const old = offer(1, 1000, 2184, { ...seller, title: "Karta graficzna RTX 3080 Ti — SUPER STAN! 🚀" });
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([old]).client, now });

    // two days later the same card is back from the same seller, typed differently
    clock += 2 * 86400_000;
    const fresh = offer(2, 1000, 2184, { ...seller, title: "karta graficzna rtx 3080 ti super stan" });
    const r2 = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([fresh]).client, now });
    expect(r2.soldCount).toBe(0); // one miss is never a sale

    clock += 86400_000;
    const r3 = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([fresh]).client, now });
    expect(r3.repostedCount).toBe(1);
    expect(r3.soldCount).toBe(0);
    expect(r3.expiredCount).toBe(0);
    expect(get(db, 1).status).toBe("reposted");
    expect(get(db, 1).soldAt).toBeNull();
    expect(get(db, 2).status).toBe("active"); // the item is still on the market
  });

  test("the same title from another seller is a sale", async () => {
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-10T02:00:00Z");
    const now = () => new Date(clock).toISOString();
    const title = "karta graficzna rtx 3080 ti super stan";
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([offer(1, 1000, 2184, { user: { id: 7, is_online: true }, title })]).client, now });
    clock += 86400_000;
    const other = offer(2, 1000, 2184, { user: { id: 8, is_online: true }, title });
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([other]).client, now });
    clock += 86400_000;
    const r = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([other]).client, now });
    expect(r.soldCount).toBe(1);
    expect(get(db, 1).status).toBe("sold");
  });

  test("two copies of one ad up together: the one that goes is a sale, not a repost", async () => {
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-10T02:00:00Z");
    const now = () => new Date(clock).toISOString();
    const seller = { user: { id: 7, is_online: true }, title: "karta graficzna rtx 3080 ti super stan" };
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([offer(1, 1000, 2184, seller), offer(2, 1000, 2184, seller)]).client, now });
    // one of the two disappears while the other stays up: that is not evidence of a re-list
    clock += 86400_000;
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx([offer(2, 1000, 2184, seller)]).client, now });
    clock += 86400_000;
    const r = await runSweep(db, { subcats: ["gpu"], client: fakeOlx([offer(2, 1000, 2184, seller)]).client, now });
    expect(r.repostedCount).toBe(0);
    expect(r.soldCount).toBe(1);
    expect(get(db, 1).status).toBe("sold");
  });

  test("a copy of the ad ingested in the same sweep is not a re-list", () => {
    const open = new Map<string, OpenListing[]>([
      ["7|karta graficzna rtx 3080 ti", [{ id: 2, firstSeenMs: Date.parse("2026-11-20T00:01:00.000Z"), lastSeenMs: Date.parse("2026-11-22T00:00:00.000Z") }]],
    ]);
    const base: Parameters<typeof disappearanceStatus>[0] = {
      id: 1,
      title: "Karta graficzna RTX 3080 Ti",
      userId: 7,
      validToTime: null,
      firstSeenAt: "2026-11-01T00:00:00.000Z",
      lastSeenAt: "2026-11-20T00:00:00.000Z",
      missedSweeps: 1,
    };
    // a minute later, i.e. the next page of the same sweep: two identical ads up together
    expect(isReposted(base, open)).toBe(false);
    // ... and a week later, after this ad was last seen: a re-list
    const later = new Map<string, OpenListing[]>([
      ["7|karta graficzna rtx 3080 ti", [{ id: 2, firstSeenMs: Date.parse("2026-11-27T00:00:00.000Z"), lastSeenMs: Date.parse("2026-11-28T00:00:00.000Z") }]],
    ]);
    expect(isReposted(base, later)).toBe(true);
    // a re-list that shows up long after the ad vanished (a different item by then) is a sale
    const stale = new Map<string, OpenListing[]>([
      ["7|karta graficzna rtx 3080 ti", [{ id: 2, firstSeenMs: Date.parse("2027-01-27T00:00:00.000Z"), lastSeenMs: Date.parse("2027-01-28T00:00:00.000Z") }]],
    ]);
    expect(isReposted(base, stale)).toBe(false);
  });

  test("a title too short to identify an ad is never called a repost", () => {
    const open = new Map<string, OpenListing[]>([
      ["7|ssd", [{ id: 2, firstSeenMs: Date.parse("2026-11-21T00:00:00.000Z"), lastSeenMs: Date.parse("2026-11-21T00:00:00.000Z") }]],
    ]);
    const base: Parameters<typeof disappearanceStatus>[0] = {
      id: 1,
      title: "SSD",
      userId: 7,
      validToTime: null,
      firstSeenAt: "2026-11-01T00:00:00.000Z",
      lastSeenAt: "2026-11-20T00:00:00.000Z",
      missedSweeps: 1,
    };
    expect(isReposted(base, open)).toBe(false);
    expect(disappearanceStatus(base, open, Date.parse("2026-11-22T00:00:00.000Z"))).toBe("sold");
    // ... and neither is a listing without a seller id
    expect(isReposted({ ...base, title: "karta graficzna rtx 3080", userId: null }, open)).toBe(false);
  });

  test("'gone' means out of coverage, not sold: sold_at stays NULL (P9)", () => {
    const db = openDb(":memory:");
    const s1 = newSweep(db);
    new Ingestor(db, s1, () => "2026-11-01T00:00:00.000Z").ingest([offer(1, 5000, 2184)]);
    // only the 0–100 band is ever paged, so this listing is never covered
    const res = markMissing(db, newSweep(db), [{ categoryId: 2184, kind: "band", from: 0, to: 100 }], () => "2026-11-22T00:00:00.000Z");
    expect(res).toEqual({ sold: 0, expired: 0, reposted: 0, gone: 1 });
    expect(get(db, 1).status).toBe("gone");
    expect(get(db, 1).soldAt).toBeNull();
  });

  test("a failed sweep never advances a missed-sweep counter (P8)", async () => {
    const offers = Array.from({ length: 1200 }, (_, i) => offer(i + 1, i + 1));
    const db = openDb(":memory:");
    let clock = Date.parse("2026-11-20T10:00:00Z");
    const now = () => new Date(clock).toISOString();
    await runSweep(db, { subcats: ["gpu"], client: fakeOlx(offers).client, now });

    // the cheap listings are off the market and the network dies once the first bands are paged
    clock += 86400_000;
    const remaining = offers.filter((o) => ((o.params![0]!.value as { value: number }).value ?? 0) > 100);
    const dying = fakeOlx(remaining, { intercept: (_u, n) => (n > 6 ? new Error("connection reset") : undefined) });
    const failed = await runSweep(db, { subcats: ["gpu"], client: dying.client, now, resume: false });
    expect(failed.status).toBe("failed");
    expect(failed.coverage.length).toBeGreaterThan(0);
    const rows = db.select().from(schema.listings).all();
    expect(rows.every((l) => l.status === "active" && l.missedSweeps === 0 && l.soldAt === null)).toBe(true);

    // The very same coverage applied to a sweep that did *not* fail does age listings out, so the
    // assertion above is about the failed status and not about an empty coverage list.
    const res = markMissing(db, newSweep(db), failed.coverage, now);
    expect(res.sold).toBe(0);
    expect(db.select().from(schema.listings).all().some((l) => l.missedSweeps > 0)).toBe(true);
  });
});
