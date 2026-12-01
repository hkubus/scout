import test from "node:test";
import assert from "node:assert/strict";
import {
  computeFlipStats,
  daysBetween,
  filterFlipsByPeriod,
  flipRoi,
  formatMonthFull,
  formatMonthShort,
  formatPlnCompact,
  formatSignedPln,
  mean,
  median,
  parseIsoDayUtc,
  shiftIsoDay,
} from "../src/flipStats";
import { flipCost, flipNet } from "../src/profit";
import type { Flip } from "../src/types";

let nextId = 1;
function makeFlip(overrides: Partial<Flip> = {}): Flip {
  const id = overrides.id ?? nextId++;
  return {
    id,
    title: overrides.title ?? `Item ${id}`,
    listingKey: null,
    watchId: null,
    buyChannel: "OLX",
    boughtOn: "2026-09-01",
    buyPrice: 500,
    buyCosts: 0,
    listedOn: [],
    soldOn: null,
    saleChannel: null,
    salePrice: null,
    saleFee: null,
    saleCosts: null,
    delisted: [],
    note: "",
    createdAt: "2026-09-01T10:00:00Z",
    updatedAt: "2026-09-01T10:00:00Z",
    listing: null,
    photos: [],
    readyToList: false,
    listingChannels: [],
    listingRevisedAt: null,
    ...overrides,
  };
}

test("date and numeric helpers handle valid, leap, DST, and invalid dates safely", () => {
  assert.notEqual(parseIsoDayUtc("2026-09-15"), null);
  assert.equal(parseIsoDayUtc("2026-02-29"), null); // 2026 is not a leap year
  assert.notEqual(parseIsoDayUtc("2024-02-29"), null); // 2024 is a leap year
  assert.equal(parseIsoDayUtc("not-a-date"), null);
  assert.equal(parseIsoDayUtc(null), null);

  assert.equal(daysBetween("2026-09-01", "2026-09-01"), 0);
  assert.equal(daysBetween("2026-03-28", "2026-03-30"), 2); // crosses EU DST shift
  assert.equal(daysBetween("2026-09-10", "2026-09-05"), null);
  assert.equal(shiftIsoDay("2026-09-15", -14), "2026-09-01");

  assert.equal(median([]), null);
  assert.equal(median([10]), 10);
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([10, 40, 20, 30]), 25);
  assert.equal(mean([]), null);
  assert.equal(mean([10, 20, 30]), 20);
});

test("formatting helpers produce clean Polish-style strings with real minus signs", () => {
  assert.equal(formatMonthShort("2026-09", false), "wrz");
  assert.equal(formatMonthShort("2026-09", true), "wrz 26");
  assert.equal(formatMonthFull("2026-10"), "paź 2026");

  assert.equal(formatSignedPln(0), "0 zł");
  assert.equal(formatSignedPln(240), "+240 zł");
  assert.equal(formatSignedPln(-45.5), "−45,5 zł");
  assert.equal(formatSignedPln(null), "—");
  assert.equal(formatPlnCompact(1250), "1250 zł");
  assert.equal(formatPlnCompact(12500), "12 500 zł");
  assert.equal(formatPlnCompact(-12.5), "−12,5 zł");
});

test("empty flip list returns zeroed/null KPIs and empty series with no NaN", () => {
  const stats = computeFlipStats([]);
  assert.deepEqual(stats.kpis, {
    soldCount: 0,
    openCount: 0,
    totalRealizedProfit: 0,
    totalRevenue: 0,
    soldCost: 0,
    totalFeesAndSaleCosts: 0,
    openCost: 0,
    totalInvested: 0,
    overallRoi: null,
    avgProfit: null,
    medianProfit: null,
    profitableCount: 0,
    breakevenCount: 0,
    lossCount: 0,
    winRate: null,
    avgDaysToSell: null,
    medianDaysToSell: null,
    bestFlip: null,
    worstFlip: null,
  });
  assert.deepEqual(stats.cumulativeProfit, []);
  assert.deepEqual(stats.monthly, []);
  assert.deepEqual(stats.bySaleChannel, []);
  assert.deepEqual(stats.byBuyChannel, []);
  assert.deepEqual(stats.byCategoryOrWatch, []);
  assert.equal(stats.hasCategorized, false);
  assert.deepEqual(stats.profitDistribution, []);
  assert.deepEqual(stats.daysToSellDistribution, []);
  assert.deepEqual(stats.scatterPoints, []);
});

test("unsold-only inventory tracks open count and capital tied up without polluting realized metrics", () => {
  const flips = [
    makeFlip({ buyPrice: 800, buyCosts: 30 }),
    makeFlip({ buyPrice: 450, buyCosts: 15.5 }),
  ];
  const stats = computeFlipStats(flips);
  assert.equal(stats.kpis.openCount, 2);
  assert.equal(stats.kpis.openCost, 1295.5);
  assert.equal(stats.kpis.totalInvested, 1295.5);
  assert.equal(stats.kpis.soldCount, 0);
  assert.equal(stats.kpis.overallRoi, null);
  assert.equal(stats.kpis.winRate, null);
});

test("single sold flip handles 1-point series, negative profit, and zero-cost ROI safely", () => {
  const lossFlip = makeFlip({
    id: 42,
    title: "Damaged GPU",
    boughtOn: "2026-08-01",
    buyChannel: "Vinted",
    buyPrice: 400,
    buyCosts: 20,
    soldOn: "2026-08-11",
    saleChannel: "OLX",
    salePrice: 380,
    saleFee: 0,
    saleCosts: 15,
  });
  const stats = computeFlipStats([lossFlip]);
  assert.equal(stats.kpis.soldCount, 1);
  assert.equal(stats.kpis.totalRealizedProfit, -55);
  assert.equal(stats.kpis.soldCost, 420);
  assert.equal(stats.kpis.totalRevenue, 380);
  assert.equal(stats.kpis.totalFeesAndSaleCosts, 15);
  assert.ok(Math.abs((stats.kpis.overallRoi ?? 0) - (-55 / 420)) < 1e-9);
  assert.equal(stats.kpis.winRate, 0);
  assert.equal(stats.kpis.lossCount, 1);
  assert.equal(stats.kpis.avgDaysToSell, 10);
  assert.equal(stats.kpis.medianDaysToSell, 10);
  assert.equal(stats.kpis.bestFlip?.id, 42);
  assert.equal(stats.kpis.worstFlip?.id, 42);
  assert.equal(stats.cumulativeProfit.length, 1);
  assert.equal(stats.cumulativeProfit[0]!.cumulativeProfit, -55);
  assert.equal(stats.monthly.length, 1);
  assert.equal(stats.monthly[0]!.profit, -55);
  assert.equal(stats.monthly[0]!.count, 1);
  // Distributions wait for at least 3 sold flips.
  assert.deepEqual(stats.profitDistribution, []);
  assert.deepEqual(stats.daysToSellDistribution, []);

  // Zero-cost item should yield null ROI instead of Infinity/NaN.
  const freebie = makeFlip({
    buyPrice: 0,
    buyCosts: 0,
    boughtOn: "2026-08-01",
    soldOn: "2026-08-02",
    saleChannel: "OLX",
    salePrice: 150,
    saleFee: 0,
    saleCosts: 0,
  });
  assert.equal(flipRoi(freebie), null);
  const freeStats = computeFlipStats([freebie]);
  assert.equal(freeStats.kpis.overallRoi, null);
  assert.equal(freeStats.kpis.totalRealizedProfit, 150);
  assert.equal(freeStats.bySaleChannel[0]!.avgRoi, null);
});

test("multi-flip KPIs, cumulative series, monthly gap filling, breakdowns, and distributions are accurate", () => {
  const flips: Flip[] = [
    // Sale 1: Aug 5 (loss of -60 on cost 500)
    makeFlip({
      id: 1,
      title: "Sony XM4",
      watchId: "w-sony",
      buyChannel: "OLX",
      boughtOn: "2026-08-01",
      buyPrice: 480,
      buyCosts: 20,
      soldOn: "2026-08-05",
      saleChannel: "Allegro Lokalnie",
      salePrice: 460,
      saleFee: 20,
      saleCosts: 0,
    }),
    // Sale 2: Aug 5 same day (profit +210 on cost 1000)
    makeFlip({
      id: 2,
      title: "RTX 3070",
      watchId: "w-gpu",
      buyChannel: "Vinted",
      boughtOn: "2026-08-02",
      buyPrice: 970,
      buyCosts: 30,
      soldOn: "2026-08-05",
      saleChannel: "OLX",
      salePrice: 1210,
      saleFee: 0,
      saleCosts: 0,
    }),
    // Sale 3: Oct 10 (profit +300 on cost 1200, skips Sep -> gap month!)
    makeFlip({
      id: 3,
      title: "Steam Deck OLED",
      buyChannel: "OLX",
      boughtOn: "2026-09-25",
      buyPrice: 1180,
      buyCosts: 20,
      soldOn: "2026-10-10",
      saleChannel: "OLX",
      salePrice: 1520,
      saleFee: 0,
      saleCosts: 20,
      listing: {
        title: "Steam Deck OLED",
        description: "Nice",
        condition: "like-new",
        category: "Konsole",
        prices: {},
        basePrice: 1550,
      },
    }),
    // Sale 4: Oct 20 (break-even 0 on cost 300)
    makeFlip({
      id: 4,
      title: "RAM 32GB",
      buyChannel: "Allegro Lokalnie",
      boughtOn: "2026-10-20",
      buyPrice: 300,
      buyCosts: 0,
      soldOn: "2026-10-20",
      saleChannel: "Vinted",
      salePrice: 300,
      saleFee: 0,
      saleCosts: 0,
    }),
    // Open flip (unsold inventory)
    makeFlip({
      id: 5,
      title: "Kindle Paperwhite",
      buyChannel: "Vinted",
      boughtOn: "2026-10-22",
      buyPrice: 350,
      buyCosts: 25,
    }),
  ];

  // Sanity check against src/profit.ts directly
  const expectedNets = flips.slice(0, 4).map((f) => flipNet(f)!);
  assert.deepEqual(expectedNets, [-60, 210, 300, 0]);
  const expectedSoldCost = flips.slice(0, 4).reduce((s, f) => s + flipCost(f), 0);
  assert.equal(expectedSoldCost, 3000);

  const stats = computeFlipStats(flips, {
    watchNames: { "w-sony": "Sony WH-1000XM4", "w-gpu": "RTX 3070" },
  });

  // KPIs
  assert.equal(stats.kpis.soldCount, 4);
  assert.equal(stats.kpis.openCount, 1);
  assert.equal(stats.kpis.openCost, 375);
  assert.equal(stats.kpis.soldCost, 3000);
  assert.equal(stats.kpis.totalInvested, 3375);
  assert.equal(stats.kpis.totalRevenue, 3490);
  assert.equal(stats.kpis.totalFeesAndSaleCosts, 40);
  assert.equal(stats.kpis.totalRealizedProfit, 450);
  assert.ok(Math.abs((stats.kpis.overallRoi ?? 0) - 0.15) < 1e-9);
  assert.equal(stats.kpis.avgProfit, 112.5);
  assert.equal(stats.kpis.medianProfit, 105); // median of [-60, 0, 210, 300]
  assert.equal(stats.kpis.profitableCount, 2);
  assert.equal(stats.kpis.breakevenCount, 1);
  assert.equal(stats.kpis.lossCount, 1);
  assert.equal(stats.kpis.winRate, 0.5);
  // Days to sell: [4, 3, 15, 0] -> avg 5.5, median 3.5
  assert.equal(stats.kpis.avgDaysToSell, 5.5);
  assert.equal(stats.kpis.medianDaysToSell, 3.5);
  assert.equal(stats.kpis.bestFlip?.id, 3);
  assert.equal(stats.kpis.worstFlip?.id, 1);

  // Cumulative series groups the two Aug 5 sales into one point
  assert.deepEqual(stats.cumulativeProfit, [
    { date: "2026-08-05", dayProfit: 150, dayRevenue: 1670, dayCount: 2, cumulativeProfit: 150, cumulativeCount: 2 },
    { date: "2026-10-10", dayProfit: 300, dayRevenue: 1520, dayCount: 1, cumulativeProfit: 450, cumulativeCount: 3 },
    { date: "2026-10-20", dayProfit: 0, dayRevenue: 300, dayCount: 1, cumulativeProfit: 450, cumulativeCount: 4 },
  ]);

  // Monthly series fills 2026-09 gap with 0 profit / 0 count
  assert.deepEqual(
    stats.monthly.map((m) => ({ month: m.month, profit: m.profit, count: m.count })),
    [
      { month: "2026-08", profit: 150, count: 2 },
      { month: "2026-09", profit: 0, count: 0 },
      { month: "2026-10", profit: 300, count: 2 },
    ],
  );

  // Breakdown by sale channel sorted by profit desc
  assert.deepEqual(
    stats.bySaleChannel.map((r) => ({ label: r.label, profit: r.profit, count: r.count })),
    [
      { label: "OLX", profit: 510, count: 2 },
      { label: "Vinted", profit: 0, count: 1 },
      { label: "Allegro Lokalnie", profit: -60, count: 1 },
    ],
  );

  // Breakdown by watch / category resolves watch names, falls back to listing category, then Uncategorized
  assert.equal(stats.hasCategorized, true);
  assert.deepEqual(
    stats.byCategoryOrWatch.map((r) => ({ label: r.label, profit: r.profit, count: r.count })),
    [
      { label: "Konsole", profit: 300, count: 1 },
      { label: "RTX 3070", profit: 210, count: 1 },
      { label: "Uncategorized", profit: 0, count: 1 },
      { label: "Sony WH-1000XM4", profit: -60, count: 1 },
    ],
  );

  // Distributions cover every sold flip
  assert.equal(stats.profitDistribution.reduce((sum, b) => sum + b.count, 0), 4);
  assert.equal(stats.daysToSellDistribution.reduce((sum, b) => sum + b.count, 0), 4);
  const bucketMap = Object.fromEntries(stats.daysToSellDistribution.map((b) => [b.key, b.count]));
  assert.equal(bucketMap["0"], 1);
  assert.equal(bucketMap["1-3"], 1);
  assert.equal(bucketMap["4-7"], 1);
  assert.equal(bucketMap["15-30"], 1);
  assert.equal(stats.scatterPoints.length, 4);
  assert.deepEqual(stats.scatterPoints.map((p) => p.daysToSell), [0, 3, 4, 15]);
});

test("monthly gap-fill cap avoids exploding on multi-year sparse data", () => {
  const flips = [
    makeFlip({ boughtOn: "2021-01-01", soldOn: "2021-01-10", saleChannel: "OLX", buyPrice: 100, salePrice: 150 }),
    makeFlip({ boughtOn: "2026-10-01", soldOn: "2026-10-10", saleChannel: "OLX", buyPrice: 100, salePrice: 200 }),
  ];
  const stats = computeFlipStats(flips);
  assert.deepEqual(stats.monthly.map((m) => m.month), ["2021-01", "2026-10"]);
});

test("filterFlipsByPeriod filters sold flips while always keeping open inventory", () => {
  const flips = [
    makeFlip({ id: 1, boughtOn: "2025-11-01", soldOn: "2025-11-15", saleChannel: "OLX", buyPrice: 100, salePrice: 150 }),
    makeFlip({ id: 2, boughtOn: "2026-02-01", soldOn: "2026-02-10", saleChannel: "OLX", buyPrice: 100, salePrice: 160 }),
    makeFlip({ id: 3, boughtOn: "2026-08-20", soldOn: "2026-09-01", saleChannel: "OLX", buyPrice: 100, salePrice: 170 }),
    makeFlip({ id: 4, boughtOn: "2026-10-15", soldOn: "2026-10-25", saleChannel: "OLX", buyPrice: 100, salePrice: 180 }),
    makeFlip({ id: 5, boughtOn: "2026-01-05", soldOn: null, salePrice: null, buyPrice: 250 }),
  ];
  const today = "2026-11-01";
  assert.deepEqual(filterFlipsByPeriod(flips, "all", today).map((f) => f.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(filterFlipsByPeriod(flips, "ytd", today).map((f) => f.id), [2, 3, 4, 5]);
  assert.deepEqual(filterFlipsByPeriod(flips, "90d", today).map((f) => f.id), [3, 4, 5]);
  assert.deepEqual(filterFlipsByPeriod(flips, "30d", today).map((f) => f.id), [4, 5]);
});

test("identical profits across 3+ flips produce a single valid histogram bucket", () => {
  const flips = [1, 2, 3].map((i) =>
    makeFlip({
      id: i,
      boughtOn: "2026-09-01",
      soldOn: `2026-09-0${i + 1}`,
      saleChannel: "OLX",
      buyPrice: 200,
      salePrice: 300,
    }),
  );
  const stats = computeFlipStats(flips);
  assert.equal(stats.profitDistribution.length, 1);
  assert.equal(stats.profitDistribution[0]!.lo, 100);
  assert.equal(stats.profitDistribution[0]!.hi, 100);
  assert.equal(stats.profitDistribution[0]!.count, 3);
  assert.equal(stats.profitDistribution[0]!.negative, false);
});
