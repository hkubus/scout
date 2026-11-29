import "./support/env";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { openDatabase } from "../../server/db";
import { ScoutService } from "../../server/service";
import { bumpEpoch, openDb, schema, type DB } from "../../server/pcparts";
import { createLocalPcpartsSourceFromEnv, LocalPcpartsSource, parseRef, position } from "../../server/pcparts/reference";
import { expect } from "./support/expect";

const dir = mkdtempSync(join(tmpdir(), "scout-pcparts-ref-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function seedPcpartsDb(db: DB, asOf = "2026-11-29T20:00:00.000Z") {
  db.insert(schema.sweeps)
    .values({
      startedAt: "2026-11-29T19:00:00.000Z",
      finishedAt: asOf,
      status: "ok",
      offersSeen: 100,
      coverage: JSON.stringify(["gpu:0-10000"]),
    })
    .run();
  db.insert(schema.baselines)
    .values([
      {
        productKey: "gpu:rtx-3060-12gb",
        condGroup: "used",
        subcat: "gpu",
        windowDays: 30,
        askN: 40,
        askKeptN: 38,
        askP25: 950,
        askMedian: 1050,
        askP75: 1150,
        soldN: 0,
        soldKeptN: 0,
        computedAt: asOf,
      },
      {
        productKey: "gpu:rtx-3070",
        condGroup: "used",
        subcat: "gpu",
        windowDays: 30,
        askN: 20,
        askKeptN: 18,
        askP25: 1200,
        askMedian: 1350,
        askP75: 1500,
        soldN: 12,
        soldKeptN: 11,
        soldP25: 1150,
        soldMedian: 1280,
        soldP75: 1400,
        computedAt: asOf,
      },
      {
        productKey: "gpu:rtx-4090",
        condGroup: "used",
        subcat: "gpu",
        windowDays: 30,
        askN: 3,
        askKeptN: 3,
        askP25: 6000,
        askMedian: 6500,
        askP75: 7000,
        soldN: 0,
        soldKeptN: 0,
        computedAt: asOf,
      },
    ])
    .run();
  db.insert(schema.listings)
    .values({
      id: 1082825195,
      url: "https://www.olx.pl/d/oferta/rtx-3060-12gb-CID99-ID1bhqiw.html",
      title: "Gigabyte GeForce RTX 3060 12GB",
      categoryId: 2184,
      subcat: "gpu",
      priceValue: 900,
      priceType: "price",
      olxState: "used",
      raw: "{}",
      contentHash: "h1",
      changeHash: "c1",
    })
    .run();
  db.insert(schema.classifications)
    .values({
      listingId: 1082825195,
      model: "typesafe/jev-1.14",
      catalogVersion: "v1",
      contentHash: "h1",
      productKey: "gpu:rtx-3060-12gb",
      condition: "used_working",
      quantity: 1,
      isCurrent: true,
    } as never)
    .run();
  bumpEpoch(db.$client, { stats: true, at: asOf });
}

describe("parseRef and position", () => {
  test("parses numeric OLX keys, tokens, and URLs", () => {
    expect(parseRef("OLX:1082825195")).toEqual({ by: "id", id: 1082825195 });
    expect(parseRef("OLX:1bhqiw")).toEqual({ by: "url_token", token: "1bhqiw" });
    expect(parseRef("https://www.olx.pl/d/oferta/rtx-3060-CID99-ID1bhqiw.html")).toEqual({ by: "url_token", token: "1bhqiw" });
    expect(parseRef("Vinted:12345")).toBeNull();
  });

  test("computes band position", () => {
    const b = { p25: 950, median: 1050, p75: 1150 };
    expect(position(900, b)).toBe("below_p25");
    expect(position(1000, b)).toBe("p25_to_median");
    expect(position(1100, b)).toBe("median_to_p75");
    expect(position(1200, b)).toBe("above_p75");
  });
});

describe("LocalPcpartsSource", () => {
  const fixedNow = () => Date.parse("2026-11-29T22:00:00.000Z");

  test("resolves by title, listing key, and product key with comparison and flags", async () => {
    const db = openDb(":memory:");
    seedPcpartsDb(db);
    const source = new LocalPcpartsSource({ db, now: fixedNow });

    // Title lookup (asking band, >=30 samples => ready=true)
    const byTitle = await source.lookup({ title: "Gigabyte GeForce RTX 3060 12GB", price: 900 });
    expect(byTitle.note).toBeNull();
    expect(byTitle.external).toMatchObject({
      source: "olxdemon",
      marketplace: "OLX",
      currency: "PLN",
      lookup: "title",
      productKey: "gpu:rtx-3060-12gb",
      conditionGroup: "used",
      typicalPrice: 1050,
      p25: 950,
      p75: 1150,
      samples: 38,
      ready: true,
      typicalSource: "research-asking",
      stale: false,
      probableSales: "learning",
      url: "/pcparts?product=gpu%3Artx-3060-12gb",
    });
    expect(byTitle.external!.flags).toContain("probable_sales_learning");
    expect(byTitle.external!.flags).toContain("category_unknown");
    expect(byTitle.external!.comparison).toEqual({
      price: 900,
      vsTypical: -0.1429,
      position: "below_p25",
      band: "asking",
    });

    // Listing lookup (OLX:id) uses the listing's own price when caller omits price
    const byListing = await source.lookup({ listingKey: "OLX:1082825195", title: "Fallback" });
    expect(byListing.external!.lookup).toBe("listing");
    expect(byListing.external!.comparison?.price).toBe(900);
    expect(byListing.external!.flags).not.toContain("category_unknown");

    // Listing not found falls back to title
    const fallback = await source.lookup({ listingKey: "OLX:999999999", title: "RTX 3070 Asus" });
    expect(fallback.external!.lookup).toBe("title");
    expect(fallback.external!.productKey).toBe("gpu:rtx-3070");
    expect(fallback.external!.typicalSource).toBe("probable-sale-band");
    expect(fallback.external!.typicalPrice).toBe(1280);
    expect(fallback.external!.ready).toBe(true);

    // Thin band (<4 samples) is hidden with olxdemon's note
    const thin = await source.lookup({ key: "gpu:rtx-4090" });
    expect(thin.external).toBeNull();
    expect(thin.note).toContain("Fewer than 4 used listings");

    // Ambiguous / other_part_context returns null with note
    const otherPart = await source.lookup({ title: "Chłodzenie wentylator do karty RTX 3060 12GB" });
    expect(otherPart.external).toBeNull();
    expect(otherPart.note).toContain("another part");

    expect(source.status()).toMatchObject({
      configured: true,
      state: "local",
      dataAsOf: "2026-11-29T20:00:00.000Z",
    });
    db.$client.close();
  });

  test("createLocalPcpartsSourceFromEnv handles unset, missing, and valid paths", () => {
    expect(createLocalPcpartsSourceFromEnv({})).toBeNull();

    const missing = createLocalPcpartsSourceFromEnv({ SCOUT_PCPARTS_DB_PATH: join(dir, "nope.sqlite") });
    expect(missing).not.toBeNull();
    expect(missing!.status().state).toBe("failing");

    const validPath = join(dir, "valid.sqlite");
    const writer = openDb(validPath);
    seedPcpartsDb(writer);
    writer.$client.close();

    const ok = createLocalPcpartsSourceFromEnv({ SCOUT_PCPARTS_DB_PATH: validPath });
    expect(ok).not.toBeNull();
    expect(ok!.status().state).toBe("local");
    ok!.close();
  });
});

describe("ScoutService.priceReferenceWithExternal", () => {
  test("off returns priceReference unchanged; on attaches external without changing best", async () => {
    const scoutDb = openDatabase(join(dir, "scout.sqlite"));
    const pcpartsDb = openDb(":memory:");
    seedPcpartsDb(pcpartsDb);
    const source = new LocalPcpartsSource({ db: pcpartsDb, now: () => Date.parse("2026-11-29T22:00:00.000Z") });

    const serviceOff = new ScoutService(scoutDb, () => {}, {});
    const serviceOn = new ScoutService(scoutDb, () => {}, { externalPrice: source });

    const syncRef = serviceOff.priceReference({ query: "RTX 3060 12GB" });
    const offRef = await serviceOff.priceReferenceWithExternal({ query: "RTX 3060 12GB" });
    expect(offRef).toEqual(syncRef);
    expect("external" in offRef).toBe(false);

    const onRef = await serviceOn.priceReferenceWithExternal({ query: "RTX 3060 12GB" });
    expect(onRef.best).toEqual(syncRef.best);
    expect(onRef.external?.typicalPrice).toBe(1050);

    // Non-OLX sources skip pcparts
    const vintedRef = await serviceOn.priceReferenceWithExternal({ query: "RTX 3060 12GB", sources: ["Vinted"] });
    expect(vintedRef.external).toBeNull();
    expect(vintedRef.notes.some((n) => n.includes("OLX only"))).toBe(true);

    // include: ['watch'] still asks pcparts when sources is absent
    const watchOnly = await serviceOn.priceReferenceWithExternal({ query: "RTX 3060 12GB", include: ["watch"] });
    expect(watchOnly.external?.typicalPrice).toBe(1050);

    // settings() exposes externalPrices status
    expect(serviceOff.settings().externalPrices.state).toBe("off");
    expect(serviceOn.settings().externalPrices.state).toBe("local");

    pcpartsDb.$client.close();
    scoutDb.close();
  });
});
