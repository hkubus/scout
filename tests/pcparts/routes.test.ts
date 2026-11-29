import "./support/env";
import Fastify from "fastify";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import { bumpEpoch, openDb, schema } from "../../server/pcparts";
import { LocalPcpartsSource } from "../../server/pcparts/reference";
import { registerPcpartsRoutes } from "../../server/pcparts/routes";
import { MarketReferenceView } from "../../src/MarketReferencePanel";
import { createConcurrencyQueue, ExternalTypicalChipView } from "../../src/WatchesPage";
import type { ExternalPriceFigure } from "../../src/types";
import { expect } from "./support/expect";

function makeSampleFigure(overrides: Partial<ExternalPriceFigure> = {}): ExternalPriceFigure {
  return {
    kind: "research",
    id: "gpu:rtx-3060-12gb|used",
    name: "NVIDIA GeForce RTX 3060 12GB",
    variant: null,
    typicalPrice: 1050,
    p25: 950,
    p75: 1150,
    samples: 38,
    ready: true,
    basis: "asking prices of active listings",
    updatedAt: "2026-11-29T20:00:00.000Z",
    source: "olxdemon",
    marketplace: "OLX",
    currency: "PLN",
    lookup: "title",
    productKey: "gpu:rtx-3060-12gb",
    conditionGroup: "used",
    typicalSource: "research-asking",
    asOf: "2026-11-29T20:00:00.000Z",
    stale: false,
    probableSales: "learning",
    dataVersion: "1.1.ac0c6c3d2c",
    flags: ["probable_sales_learning", "category_unknown"],
    comparison: { price: 900, vsTypical: -0.1429, position: "below_p25", band: "asking" },
    url: "/pcparts?product=gpu%3Artx-3060-12gb",
    ...overrides,
  };
}

describe("pcparts read-only API routes", () => {
  test("returns available:false when pcparts source is null", async () => {
    const app = Fastify();
    registerPcpartsRoutes(app, null);
    const res = await app.inject({ method: "GET", url: "/api/pcparts/meta" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: false, available: false, error: null });
    await app.close();
  });

  test("serves meta, market, products, product detail, and supply from a seeded pcparts DB", async () => {
    const db = openDb(":memory:");
    const asOf = "2026-11-29T20:00:00.000Z";
    db.insert(schema.sweeps)
      .values({ startedAt: "2026-11-29T19:00:00.000Z", finishedAt: asOf, status: "ok", offersSeen: 10, coverage: '["gpu"]' })
      .run();
    db.insert(schema.baselines)
      .values({
        productKey: "gpu:rtx-3060-12gb",
        condGroup: "used",
        subcat: "gpu",
        windowDays: 30,
        askN: 12,
        askKeptN: 10,
        askP25: 950,
        askMedian: 1050,
        askP75: 1150,
        soldN: 0,
        soldKeptN: 0,
        computedAt: asOf,
      })
      .run();
    db.insert(schema.productDaily)
      .values({
        day: "2026-11-29",
        productKey: "gpu:rtx-3060-12gb",
        condGroup: "used",
        subcat: "gpu",
        activeN: 12,
        newN: 3,
        soldN: 0,
        askP25: 950,
        askMedian: 1050,
        askP75: 1150,
        askKeptN: 10,
      })
      .run();
    db.insert(schema.subcatDaily)
      .values({ day: "2026-11-29", subcat: "gpu", activeN: 12, newN: 3, soldN: 0, medianDaysOnMarket: 5 })
      .run();
    bumpEpoch(db.$client, { stats: true, at: asOf });

    const source = new LocalPcpartsSource({ db, now: () => Date.parse("2026-11-29T21:00:00.000Z") });
    const app = Fastify();
    registerPcpartsRoutes(app, source);

    const meta = (await app.inject({ method: "GET", url: "/api/pcparts/meta" })).json();
    expect(meta.available).toBe(true);
    expect(meta.productsCount).toBe(1);

    const market = (await app.inject({ method: "GET", url: "/api/pcparts/market?cond=used" })).json();
    expect(market.available).toBe(true);
    expect(market.ladder).toHaveLength(1);
    expect(market.ladder[0].key).toBe("gpu:rtx-3060-12gb");

    const products = (await app.inject({ method: "GET", url: "/api/pcparts/products?subcat=gpu&q=3060" })).json();
    expect(products.total).toBe(1);
    expect(products.items[0].askMedian).toBe(1050);

    const detail = (await app.inject({ method: "GET", url: "/api/pcparts/products/gpu%3Artx-3060-12gb?cond=used" })).json();
    expect(detail.product.key).toBe("gpu:rtx-3060-12gb");
    expect(detail.trend).toHaveLength(1);

    const supply = (await app.inject({ method: "GET", url: "/api/pcparts/supply?subcat=gpu" })).json();
    expect(supply.series).toHaveLength(1);
    expect(supply.bySubcat[0].activeN).toBe(12);

    await app.close();
    db.$client.close();
  });
});

describe("MarketReferenceView and ExternalTypicalChipView", () => {
  test("renders median asking figure without the word sold, and hides when unconfigured", () => {
    const empty = renderToStaticMarkup(createElement(MarketReferenceView, { response: { configured: false, external: null, note: null } }));
    expect(empty).toBe("");

    const fig = makeSampleFigure({ flags: ["stale", "category_unknown"] });
    const html = renderToStaticMarkup(
      createElement(MarketReferenceView, { response: { configured: true, external: fig, note: null } }),
    );
    expect(html).toContain("Median asking");
    expect(html).toContain("olxdemon");
    expect(html).toContain("may be out of date");
    expect(html.toLowerCase()).not.toContain("sold");
  });

  test("ExternalTypicalChipView renders chip for figure and nothing for null", () => {
    expect(renderToStaticMarkup(createElement(ExternalTypicalChipView, { external: null }))).toBe("");
    const html = renderToStaticMarkup(createElement(ExternalTypicalChipView, { external: makeSampleFigure() }));
    expect(html).toContain("olxdemon");
    expect(html).toContain("1050");
  });

  test("concurrency queue runs at most 2 tasks in flight", async () => {
    const enqueue = createConcurrencyQueue(2);
    let inFlight = 0;
    let peak = 0;
    const tasks = Array.from({ length: 6 }, () =>
      enqueue(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
      }),
    );
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });
});
