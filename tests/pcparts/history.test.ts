import "./support/env";
import { spawn } from "node:child_process";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPayloadKind, listingHistory, observationPayload, openDb, readEpoch, schema, type DB } from "../../server/pcparts";
import { eq } from "drizzle-orm";
import { compactObservations, expandObservations } from "../../server/pcparts/compact";
import { Ingestor, markMissing, type Slice } from "../../server/pcparts/crawler";
import type { OlxOffer } from "../../server/pcparts/olx";
import { CHANGE_HASH_PREFIX, changeHash } from "../../server/pcparts/parse";

const ALL: Slice[] = [{ categoryId: 2184, kind: "all" }];

function offer(id: number, price: number, extra: Partial<OlxOffer> = {}): OlxOffer {
  return {
    id,
    url: `https://www.olx.pl/d/oferta/x-${id}.html`,
    title: `RTX 3080 #${id}`,
    description: "Sprawna karta",
    created_time: "2026-11-01T10:00:00+01:00",
    params: [
      { key: "price", name: "Cena", type: "price", value: { value: price, type: "price", currency: "PLN", negotiable: false } },
      { key: "state", name: "Stan", type: "select", value: { key: "used", label: "Używane" } },
    ],
    category: { id: 2184 },
    location: { city: { name: "Warszawa" }, region: { id: 2, name: "Mazowieckie" } },
    photos: [{ id: 100 + id, link: `https://x/${id}/1;s={width}x{height}`, width: 640, height: 480, filename: "a" }],
    protect_phone: false,
    user: { id: id, is_online: true },
    ...extra,
  };
}

/**
 * A database plus the ground truth: every payload observation the crawler ever wrote, with the
 * exact bytes it was written from. `check()` proves each one still reads back the same.
 */
class World {
  db: DB = openDb(":memory:");
  clock = Date.parse("2026-11-01T10:00:00Z");
  /** observation id -> the offer JSON it was recorded from (null: a status row). */
  truth = new Map<number, string | null>();

  now = () => new Date(this.clock).toISOString();

  private sweep(): number {
    this.clock += 86_400_000;
    return this.db.insert(schema.sweeps).values({ startedAt: this.now(), status: "ok" }).returning().get().id;
  }

  private record(before: number, sent: Map<number, string>) {
    const rows = this.db.$client
      .query<{ id: number; listing_id: number; kind: string }, [number]>("SELECT id, listing_id, kind FROM observations WHERE id > ? ORDER BY id")
      .all(before);
    for (const r of rows) this.truth.set(r.id, isPayloadKind(r.kind) ? sent.get(r.listing_id)! : null);
  }

  private maxObs = () => this.db.$client.query<{ m: number | null }, []>("SELECT MAX(id) AS m FROM observations").get()!.m ?? 0;

  /** One sweep that sees exactly `offers`; everything else in the category is missed. */
  see(offers: OlxOffer[], opts: { markMissing?: boolean } = {}) {
    const before = this.maxObs();
    const id = this.sweep();
    const ing = new Ingestor(this.db, id, this.now);
    ing.ingest(offers);
    if (opts.markMissing !== false) markMissing(this.db, id, ALL, this.now);
    this.record(before, new Map(offers.map((o) => [o.id, JSON.stringify(o)])));
    return ing;
  }

  /** Every observation reads back exactly what was recorded, and the representation holds. */
  check() {
    const observed = this.db.$client.query<{ id: number }, []>("SELECT id FROM observations ORDER BY id").all();
    expect(observed.length).toBe(this.truth.size);
    for (const { id } of observed) {
      const o = observationPayload(this.db.$client, id)!;
      expect({ id, payload: o.payload }).toEqual({ id, payload: this.truth.get(id)! });
    }
    checkInvariant(this.db);
  }

  /** All histories, for before/after comparisons. */
  histories() {
    const ids = this.db.$client.query<{ id: number }, []>("SELECT id FROM listings ORDER BY id").all();
    return ids.map(({ id }) => listingHistory(this.db.$client, id));
  }
}

/** At most one payload observation per listing has raw = NULL, and it is the latest one. */
function checkInvariant(db: DB) {
  const bad = db.$client
    .query<{ listing_id: number; id: number }, []>(
      `SELECT o.listing_id, o.id FROM observations o
        WHERE o.raw IS NULL AND o.kind IN ('new','change','reappeared')
          AND o.id <> (SELECT MAX(x.id) FROM observations x WHERE x.listing_id = o.listing_id AND x.kind IN ('new','change','reappeared'))`,
    )
    .all();
  expect(bad).toEqual([]);
}

/** Turn a database into what the old code left behind: every payload observation holds its bytes. */
function toOldRepresentation(db: DB) {
  db.$client.exec(`UPDATE observations SET raw = (SELECT l.raw FROM listings l WHERE l.id = observations.listing_id)
    WHERE raw IS NULL AND kind IN ('new','change','reappeared')`);
}

const rawOf = (db: DB, id: number) => db.select({ raw: schema.listings.raw }).from(schema.listings).where(eq(schema.listings.id, id)).get()!.raw;

describe("change hash v3", () => {
  test("protect_phone and OLX's re-issued photo ids are not a change; a new photo link is", () => {
    const a = offer(1, 100);
    expect(changeHash(a).startsWith("v3.")).toBe(true);
    expect(CHANGE_HASH_PREFIX).toBe("v3.");
    expect(changeHash({ ...a, protect_phone: true })).toBe(changeHash(a));
    expect(changeHash({ ...a, photos: [{ ...a.photos![0]!, id: 999 }] })).toBe(changeHash(a));
    expect(changeHash({ ...a, photos: [{ ...a.photos![0]!, link: "https://x/other" }] })).not.toBe(changeHash(a));
    expect(changeHash({ ...a, photos: [...a.photos!, { id: 5, link: "https://x/2", width: 1, height: 1, filename: "b" }] })).not.toBe(changeHash(a));
  });

  test("a protect_phone toggle or a photo id re-issue writes no observation", () => {
    const w = new World();
    w.see([offer(1, 100)]);
    const ing = w.see([offer(1, 100, { protect_phone: true, photos: [{ id: 7, link: "https://x/1/1;s={width}x{height}", width: 640, height: 480, filename: "a" }] })]);
    expect(ing.changedCount).toBe(0);
    expect(w.truth.size).toBe(1);
    w.check();
  });

  test("a v2 row is re-baselined silently when its stored payload has not really changed", () => {
    const w = new World();
    const a = offer(1, 100);
    w.see([a]);
    // What a v2 database looks like: same payload, an older-scheme hash.
    w.db.$client.exec("UPDATE listings SET change_hash = 'v2.0123456789abcdef'");
    const ing = w.see([{ ...a, protect_phone: true, user: { id: 1, is_online: false } }]);
    expect(ing.changedCount).toBe(0);
    expect(w.truth.size).toBe(1); // no observation for 54k upgraded rows
    const row = w.db.select().from(schema.listings).get()!;
    expect(row.changeHash).toBe(changeHash(a));
    expect(row.raw).toBe(JSON.stringify(a)); // untouched
    w.check();
  });

  test("a v2 row with a real edit in the upgrade sweep records the change (it used to be dropped)", () => {
    const w = new World();
    const a = offer(1, 100);
    w.see([a]);
    w.db.$client.exec("UPDATE listings SET change_hash = 'v2.0123456789abcdef'");
    const ing = w.see([offer(1, 80)]);
    expect(ing.changedCount).toBe(1);
    const kinds = listingHistory(w.db.$client, 1).map((o) => [o.kind, o.priceValue]);
    expect(kinds).toEqual([
      ["new", 100],
      ["change", 80],
    ]);
    expect(w.db.select().from(schema.listings).get()!.changeHash.startsWith("v3.")).toBe(true);
    w.check();
  });

  test("an upgrade-sweep page waits for another writer instead of failing with SQLITE_BUSY", async () => {
    // Re-hashing an older-scheme row reads `listings.raw` before the page's first write. In a
    // DEFERRED transaction that read makes the page a reader that must upgrade, and SQLite fails
    // such an upgrade at once (no busy wait) while another connection holds the write lock — an
    // admin correction or a manual `bun run stats` next to the hour-long upgrade sweep.
    const dir = mkdtempSync(join(tmpdir(), "olx-upgrade-busy-"));
    try {
      const path = join(dir, "olx.db");
      const db = openDb(path, { busyTimeoutMs: 10_000 });
      const a = offer(1, 100);
      const b = offer(2, 200);
      const sweep1 = db.insert(schema.sweeps).values({ startedAt: "2026-11-01T10:00:00Z", status: "ok" }).returning().get().id;
      new Ingestor(db, sweep1).ingest([a, b]);
      db.$client.exec("UPDATE listings SET change_hash = 'v2.0123456789abcdef'");
      const sweep2 = db.insert(schema.sweeps).values({ startedAt: "2026-11-02T10:00:00Z", status: "running" }).returning().get().id;

      // A second process takes the write lock and keeps it for a moment.
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite");
           const db = new DatabaseSync(process.argv[1]);
           db.exec("PRAGMA busy_timeout = 5000");
           db.exec("BEGIN IMMEDIATE");
           db.exec("INSERT INTO corrections (listing_id, product_key) VALUES (1, 'gpu:rtx-3080-10gb')");
           console.log("locked");
           setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);`,
          path,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const exited = new Promise<number | null>((resolve) => holder.once("exit", (code) => resolve(code)));
      let out = "";
      await new Promise<void>((resolve, reject) => {
        holder.stdout!.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("locked")) resolve();
        });
        holder.once("error", reject);
        holder.once("exit", () => resolve());
      });
      expect(out).toContain("locked");

      const ing = new Ingestor(db, sweep2);
      // One unchanged row and one real edit, both older-scheme: waits for the lock, then writes.
      ing.ingest([a, offer(2, 150)]);
      expect(await exited).toBe(0);
      expect(ing.changedCount).toBe(1);
      expect(listingHistory(db.$client, 2).map((o) => [o.kind, o.priceValue])).toEqual([
        ["new", 200],
        ["change", 150],
      ]);
      expect(db.$client.query("SELECT COUNT(*) AS n FROM corrections").get()).toEqual({ n: 1 });
      db.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("observation payloads are stored once and stay readable (P7)", () => {
  test("a new observation keeps raw NULL and reads the listing's payload", () => {
    const w = new World();
    w.see([offer(1, 100)]);
    const obs = w.db.select().from(schema.observations).all();
    expect(obs.map((o) => [o.kind, o.raw])).toEqual([["new", null]]);
    expect(listingHistory(w.db.$client, 1)[0]!.payload).toBe(rawOf(w.db, 1));
    w.check();
  });

  test("new -> change -> change -> missing -> sold -> reappeared -> change -> bump -> missing -> reappeared changed", () => {
    const w = new World();
    const steps: OlxOffer[][] = [
      [offer(1, 100)],
      [offer(1, 90)],
      [offer(1, 90, { title: "RTX 3080 #1 — okazja" })],
      [], // missed once
      [], // missed twice: sold
      [offer(1, 90, { title: "RTX 3080 #1 — okazja" })], // reappears unchanged
      [offer(1, 85, { title: "RTX 3080 #1 — okazja", description: "Sprawna, gwarancja" })],
      [offer(1, 85, { title: "RTX 3080 #1 — okazja", description: "Sprawna, gwarancja", protect_phone: true, user: { id: 1, is_online: false }, last_refresh_time: "2026-11-20T10:00:00+01:00" })], // volatile only
      [],
      [],
      [offer(1, 70, { title: "RTX 3080 #1", description: "Sprawna" })], // back with a new price
    ];
    for (const s of steps) {
      w.see(s);
      w.check();
    }
    const kinds = listingHistory(w.db.$client, 1).map((o) => o.kind);
    expect(kinds).toEqual(["new", "change", "change", "sold", "reappeared", "change", "sold", "reappeared"]);
    // Only the latest payload row points at listings.raw.
    const nulls = w.db.$client.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM observations WHERE raw IS NULL AND kind IN ('new','change','reappeared')").get()!.n;
    expect(nulls).toBe(1);
  });

  test("a deterministic random walk over 40 listings and 30 sweeps reads back every payload", () => {
    const w = new World();
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const state = new Map<number, OlxOffer>();
    for (let id = 1; id <= 40; id++) state.set(id, offer(id, 500 + id));
    for (let s = 0; s < 30; s++) {
      const seen: OlxOffer[] = [];
      for (const [id, o] of state) {
        const r = rnd();
        if (r < 0.15) continue; // not seen this sweep
        let next = o;
        if (r < 0.3) next = { ...o, params: offer(id, 300 + Math.floor(rnd() * 900)).params }; // price edit
        else if (r < 0.4) next = { ...o, title: `${o.title}!` }; // title edit
        else if (r < 0.5) next = { ...o, protect_phone: !o.protect_phone }; // volatile
        else if (r < 0.55) next = { ...o, photos: o.photos!.map((p) => ({ ...p, id: Math.floor(rnd() * 1e6) })) }; // volatile in v3
        else if (r < 0.6) next = { ...o, photos: [...o.photos!, { id: s, link: `https://x/${id}/${s}`, width: 1, height: 1, filename: "b" }] }; // real
        state.set(id, next);
        seen.push(next);
      }
      w.see(seen);
      if (s === 14) {
        // Halfway, compacting must not change a byte of history ...
        const before = w.histories();
        compactObservations(w.db, { apply: true, batchListings: 7 });
        expect(w.histories()).toEqual(before);
      }
      w.check();
    }
    const kinds = new Set(w.db.$client.query<{ kind: string }, []>("SELECT DISTINCT kind FROM observations").all().map((r) => r.kind));
    for (const k of ["new", "change", "sold", "reappeared"]) expect(kinds.has(k)).toBe(true);
  });
});

describe("bun run compact", () => {
  /** A database the old code wrote: full payload on every observation, plus some later history. */
  function oldWorld() {
    const w = new World();
    w.see([offer(1, 100), offer(2, 200), offer(3, 300), offer(4, 400)]);
    w.see([offer(1, 90), offer(2, 200), offer(3, 300), offer(4, 400)]);
    w.see([offer(1, 90), offer(3, 300), offer(4, 400)]);
    w.see([offer(1, 90), offer(3, 300), offer(4, 400)]); // 2 is sold
    toOldRepresentation(w.db);
    // Old code also rewrote listings.raw on every sweep: listing 4's latest observation differs
    // from it by a volatile field. That observation is history, not a duplicate.
    w.db.$client.exec(`UPDATE listings SET raw = '${JSON.stringify(offer(4, 400, { protect_phone: true }))}' WHERE id = 4`);
    w.check();
    return w;
  }

  test("a dry run reports the duplicates and their bytes and writes nothing", () => {
    const w = oldWorld();
    const before = w.db.$client.query("SELECT id, raw FROM observations ORDER BY id").all();
    const epoch = readEpoch(w.db.$client).epoch;
    const r = compactObservations(w.db);
    expect(r.apply).toBe(false);
    expect(r.listings).toBe(4);
    expect(r.candidates).toBe(3); // 1, 2 and 3; not 4
    expect(r.divergent).toBe(1);
    expect(r.bytes).toBe([1, 2, 3].reduce((s, id) => s + Buffer.byteLength(rawOf(w.db, id)), 0));
    expect(r.compacted).toBe(0);
    expect(w.db.$client.query("SELECT id, raw FROM observations ORDER BY id").all()).toEqual(before);
    expect(readEpoch(w.db.$client).epoch).toBe(epoch);
  });

  test("--apply converts exactly the duplicates, every payload reads the same, a re-run is a no-op", () => {
    const w = oldWorld();
    const before = w.histories();
    const epoch = readEpoch(w.db.$client).epoch;
    const r = compactObservations(w.db, { apply: true, batchListings: 2 });
    expect(r.compacted).toBe(3);
    expect(r.batches).toBe(2);
    expect(r.complete).toBe(true);
    expect(readEpoch(w.db.$client).epoch).toBe(epoch + 1);
    expect(w.histories()).toEqual(before);
    w.check();
    const nullRows = w.db.$client
      .query<{ listing_id: number }, []>("SELECT listing_id FROM observations WHERE raw IS NULL AND kind IN ('new','change','reappeared') ORDER BY listing_id")
      .all()
      .map((x) => x.listing_id);
    expect(nullRows).toEqual([1, 2, 3]);

    const again = compactObservations(w.db, { apply: true });
    expect(again.compacted).toBe(0);
    expect(again.alreadyCompact).toBe(3);
    expect(again.epoch).toBeNull();
  });

  test("an interrupted run leaves a consistent database and the next run finishes it", () => {
    const w = oldWorld();
    const before = w.histories();
    const first = compactObservations(w.db, { apply: true, batchListings: 1, maxBatches: 2 });
    expect(first.complete).toBe(false);
    expect(first.compacted).toBe(2);
    expect(w.histories()).toEqual(before);
    w.check();
    const rest = compactObservations(w.db, { apply: true, batchListings: 1 });
    expect(rest.compacted).toBe(1);
    expect(w.histories()).toEqual(before);
    w.check();
  });

  test("history keeps growing correctly on top of compacted and old rows", () => {
    const w = oldWorld();
    compactObservations(w.db, { apply: true });
    // 1 and 4 change, 2 reappears, 3 stays.
    w.see([offer(1, 70), offer(2, 200), offer(3, 300), offer(4, 350)]);
    w.check();
    w.see([offer(1, 60), offer(2, 150), offer(3, 300), offer(4, 350)]);
    w.check();
    const before = w.histories();
    toOldRepresentation(w.db); // the old code writing in between, then another compact
    expect(w.histories()).toEqual(before);
    const r = compactObservations(w.db, { apply: true });
    expect(r.compacted).toBe(4);
    expect(w.histories()).toEqual(before);
    w.check();
  });
});

describe("bun run compact -- --expand (before an older worker gets the database)", () => {
  /** A database this build wrote: the latest payload observation of every listing keeps raw NULL. */
  function newWorld() {
    const w = new World();
    w.see([offer(1, 100), offer(2, 200), offer(3, 300)]);
    w.see([offer(1, 90), offer(2, 200), offer(3, 300)]);
    w.see([offer(1, 90), offer(3, 300)]);
    w.see([offer(1, 90), offer(3, 300)]); // 2 is sold: its latest payload row is still NULL
    w.check();
    return w;
  }
  const nullPayloads = (db: DB) =>
    db.$client.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM observations WHERE raw IS NULL AND kind IN ('new','change','reappeared')").get()!.n;

  /** What the pre-P7 worker did on a change: a new observation with its payload, then overwrite listings.raw. */
  function olderWorkerSeesChange(w: World, o: OlxOffer) {
    const raw = JSON.stringify(o);
    const id = w.db.$client
      .query<{ id: number }, [number, string, string]>(
        "INSERT INTO observations (listing_id, observed_at, kind, price_value, title, raw) VALUES (?1, ?2, 'change', NULL, NULL, ?3) RETURNING id",
      )
      .get(o.id, w.now(), raw)!.id;
    w.db.$client.query("UPDATE listings SET raw = ?2 WHERE id = ?1").run(o.id, raw);
    w.truth.set(id, raw);
  }

  test("a dry run counts the stored-once rows and writes nothing", () => {
    const w = newWorld();
    const epoch = readEpoch(w.db.$client).epoch;
    const r = expandObservations(w.db);
    expect(r.apply).toBe(false);
    expect(r.listings).toBe(3);
    expect(r.candidates).toBe(3);
    expect(r.bytes).toBe([1, 2, 3].reduce((s, id) => s + Buffer.byteLength(rawOf(w.db, id)), 0));
    expect(r.expanded).toBe(0);
    expect(nullPayloads(w.db)).toBe(3);
    expect(readEpoch(w.db.$client).epoch).toBe(epoch);
  });

  test("--apply gives every observation its own payload, reads the same, and compact undoes it", () => {
    const w = newWorld();
    const before = w.histories();
    const epoch = readEpoch(w.db.$client).epoch;
    const r = expandObservations(w.db, { apply: true, batchListings: 2 });
    expect(r.expanded).toBe(3);
    expect(r.batches).toBe(2);
    expect(r.epoch).toBe(epoch + 1);
    expect(nullPayloads(w.db)).toBe(0);
    expect(w.histories()).toEqual(before);
    w.check();
    expect(expandObservations(w.db, { apply: true }).expanded).toBe(0);

    // This build keeps working on the expanded form, and compacting converts it back.
    w.see([offer(1, 80), offer(3, 300)]);
    w.check();
    const c = compactObservations(w.db, { apply: true });
    expect(c.compacted).toBe(2); // listings 2 and 3 (1's latest row is already stored once)
    w.check();
  });

  test("after expanding, an older worker's change loses nothing; without it the payload is gone", () => {
    const expanded = newWorld();
    expandObservations(expanded.db, { apply: true });
    olderWorkerSeesChange(expanded, offer(1, 60));
    expanded.check();

    const lossy = newWorld();
    const first = listingHistory(lossy.db.$client, 1).at(-1)!;
    expect(first.payload).toBe(JSON.stringify(offer(1, 90)));
    olderWorkerSeesChange(lossy, offer(1, 60));
    // The row that pointed at listings.raw now resolves to nothing: this is why --expand exists.
    expect(observationPayload(lossy.db.$client, first.id)!.payload).toBeNull();
  });

  test("an interrupted --apply is finished by the next run", () => {
    const w = newWorld();
    const before = w.histories();
    const first = expandObservations(w.db, { apply: true, batchListings: 1, maxBatches: 1 });
    expect(first.complete).toBe(false);
    expect(first.expanded).toBe(1);
    expect(w.histories()).toEqual(before);
    const rest = expandObservations(w.db, { apply: true, batchListings: 1 });
    expect(rest.expanded).toBe(2);
    expect(nullPayloads(w.db)).toBe(0);
    w.check();
  });
});
