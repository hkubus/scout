import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  addMarketDays,
  catalogVersion,
  config,
  productName,
  round2,
  SUBCATS,
  SUBCAT_BY_SLUG,
  subcatOfKey,
  type DB,
} from "./index";
import { Freshness, type LocalPcpartsSource } from "./reference";

type BaselineRow = {
  product_key: string;
  cond_group: string;
  subcat: string;
  ask_n: number;
  ask_p25: number | null;
  ask_median: number | null;
  ask_p75: number | null;
  ask_kept_n: number | null;
  sold_n: number;
  sold_p25: number | null;
  sold_median: number | null;
  sold_p75: number | null;
  sold_kept_n: number | null;
  median_days_to_sell: number | null;
};

type DailyRow = {
  day: string;
  active_n: number;
  new_n: number;
  sold_n: number;
  ask_p25: number | null;
  ask_median: number | null;
  ask_p75: number | null;
  ask_kept_n: number | null;
  sold_median: number | null;
  median_days_on_market: number | null;
};

type SubcatDailyRow = {
  day: string;
  subcat: string;
  active_n: number;
  new_n: number;
  sold_n: number;
  median_days_on_market: number | null;
};

const COND_ENUM = z.enum(["used", "new", "damaged", "all"]);

function ratio4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function listingStatusCounts(db: DB): { active: number; sold: number; total: number } {
  const rows = db.$client
    .query<{ status: string; n: number }, []>("SELECT status, COUNT(*) AS n FROM listings GROUP BY status")
    .all();
  let active = 0;
  let sold = 0;
  let total = 0;
  for (const r of rows) {
    const n = Number(r.n ?? 0);
    total += n;
    if (r.status === "active") active = n;
    else if (r.status === "sold") sold = n;
  }
  return { active, sold, total };
}

function getPcpartsMeta(db: DB, fresh: Freshness) {
  const snap = fresh.snapshot();
  const meta = fresh.meta(snap, false);
  const counts = listingStatusCounts(db);
  const productsCount =
    db.$client.query<{ n: number }, []>("SELECT COUNT(DISTINCT product_key) AS n FROM baselines").get()?.n ?? 0;
  return {
    configured: true,
    meta,
    catalogVersion: catalogVersion(),
    latestSweep: snap.latest,
    dataSweeps: snap.dataSweeps,
    listingsActive: counts.active,
    listingsTotal: counts.total,
    productsCount: Number(productsCount),
    subcats: SUBCATS.map((s) => ({ slug: s.slug, name: s.name, lotPriced: Boolean(s.lotPriced) })),
  };
}

function getPcpartsMarket(db: DB, fresh: Freshness, cond: string) {
  const snap = fresh.snapshot();
  const meta = fresh.meta(snap, false);

  const topRows = db.$client
    .query<BaselineRow, [string]>(
      `SELECT product_key, cond_group, subcat, ask_n, ask_p25, ask_median, ask_p75, ask_kept_n,
              sold_n, sold_p25, sold_median, sold_p75, sold_kept_n, median_days_to_sell
         FROM baselines
        WHERE cond_group = ? AND ask_median IS NOT NULL AND COALESCE(ask_kept_n, ask_n) >= 4
        ORDER BY ask_n DESC
        LIMIT 25`,
    )
    .all(cond);

  const ladder = topRows.map((r) => ({
    key: r.product_key,
    name: productName(r.product_key),
    subcat: r.subcat,
    n: r.ask_kept_n ?? r.ask_n,
    p25: r.ask_p25,
    median: r.ask_median,
    p75: r.ask_p75,
    soldN: r.sold_n,
    soldMedian: r.sold_median,
  }));

  const latestDay = snap.latestDay;
  const subcatMix = latestDay
    ? db.$client
        .query<SubcatDailyRow, [string]>(
          `SELECT day, subcat, active_n, new_n, sold_n, median_days_on_market
             FROM subcat_daily
            WHERE day = ?
            ORDER BY active_n DESC`,
        )
        .all(latestDay)
        .map((r) => ({
          subcat: r.subcat,
          name: SUBCAT_BY_SLUG.get(r.subcat)?.name ?? r.subcat,
          activeN: r.active_n,
          newN: r.new_n,
          soldN: r.sold_n,
          medianDaysOnMarket: r.median_days_on_market,
        }))
    : [];

  const totals = listingStatusCounts(db);

  const dailyFlow = db.$client
    .query<{ day: string; active_n: number; new_n: number; sold_n: number }, []>(
      `SELECT day, SUM(active_n) AS active_n, SUM(new_n) AS new_n, SUM(sold_n) AS sold_n
         FROM subcat_daily
        GROUP BY day
        ORDER BY day DESC
        LIMIT 60`,
    )
    .all()
    .reverse()
    .map((r) => ({
      day: r.day,
      activeN: r.active_n,
      newN: r.new_n,
      soldN: r.sold_n,
    }));

  return {
    configured: true,
    meta,
    cond,
    totals: {
      activeListings: totals.active,
      probableSales: totals.sold,
      trackedProducts:
        db.$client.query<{ n: number }, []>("SELECT COUNT(DISTINCT product_key) AS n FROM baselines").get()?.n ?? 0,
    },
    ladder,
    subcatMix,
    dailyFlow,
  };
}

function getPcpartsProducts(
  db: DB,
  fresh: Freshness,
  opts: { subcat?: string; cond: string; q?: string; limit: number },
) {
  const snap = fresh.snapshot();
  const meta = fresh.meta(snap, false);

  const where: string[] = ["cond_group = ?"];
  const params: (string | number)[] = [opts.cond];
  if (opts.subcat) {
    where.push("subcat = ?");
    params.push(opts.subcat);
  }

  const rows = db.$client
    .query<BaselineRow>(
      `SELECT product_key, cond_group, subcat, ask_n, ask_p25, ask_median, ask_p75, ask_kept_n,
              sold_n, sold_p25, sold_median, sold_p75, sold_kept_n, median_days_to_sell
         FROM baselines
        WHERE ${where.join(" AND ")}
        ORDER BY ask_n DESC`,
    )
    .all(...params);

  const qLower = opts.q?.trim().toLowerCase() ?? "";
  const filtered = qLower
    ? rows.filter(
        (r) =>
          r.product_key.toLowerCase().includes(qLower) ||
          productName(r.product_key).toLowerCase().includes(qLower),
      )
    : rows;

  const latestDay = snap.latestDay;
  const day7 = latestDay ? (snap.statsDays.find((d) => d <= addMarketDays(latestDay, -7)) ?? null) : null;
  const past7 = new Map<string, number>();
  if (day7) {
    const pRows = db.$client
      .query<{ product_key: string; ask_median: number | null; active_n: number }, [string, string]>(
        `SELECT product_key, ask_median, active_n FROM product_daily WHERE day = ? AND cond_group = ? AND active_n >= 3 AND ask_median IS NOT NULL`,
      )
      .all(day7, opts.cond);
    for (const p of pRows) {
      if (p.ask_median && p.ask_median > 0) past7.set(p.product_key, p.ask_median);
    }
  }

  const items = filtered.slice(0, opts.limit).map((r) => {
    const prev = past7.get(r.product_key);
    const change7d =
      prev && r.ask_median && (r.ask_kept_n ?? r.ask_n) >= 3 ? ratio4(r.ask_median / prev - 1) : null;
    return {
      key: r.product_key,
      name: productName(r.product_key),
      subcat: r.subcat,
      condGroup: r.cond_group,
      askN: r.ask_n,
      askKeptN: r.ask_kept_n ?? r.ask_n,
      askP25: r.ask_p25,
      askMedian: r.ask_median,
      askP75: r.ask_p75,
      soldN: r.sold_n,
      soldMedian: r.sold_median,
      medianDaysToSell: r.median_days_to_sell,
      change7d,
    };
  });

  return {
    configured: true,
    meta,
    total: filtered.length,
    items,
  };
}

function getPcpartsProductDetail(db: DB, fresh: Freshness, key: string, cond: string) {
  const snap = fresh.snapshot();
  const meta = fresh.meta(snap, false);

  const bands = db.$client
    .query<BaselineRow, [string]>(
      `SELECT product_key, cond_group, subcat, ask_n, ask_p25, ask_median, ask_p75, ask_kept_n,
              sold_n, sold_p25, sold_median, sold_p75, sold_kept_n, median_days_to_sell
         FROM baselines
        WHERE product_key = ?`,
    )
    .all(key);

  const trend = db.$client
    .query<DailyRow, [string, string]>(
      `SELECT day, active_n, new_n, sold_n, ask_p25, ask_median, ask_p75, ask_kept_n, sold_median, median_days_on_market
         FROM product_daily
        WHERE product_key = ? AND cond_group = ?
        ORDER BY day ASC
        LIMIT 180`,
    )
    .all(key, cond)
    .map((r) => ({
      day: r.day,
      activeN: r.active_n,
      newN: r.new_n,
      soldN: r.sold_n,
      p25: r.ask_p25,
      median: r.ask_median,
      p75: r.ask_p75,
      soldMedian: r.sold_median,
    }));

  // Active unit prices for the histogram using indexed prefilter
  const activePrices = db.$client
    .query<{ unit_price: number }, [string, string, string]>(
      `WITH cand(id) AS (
         SELECT listing_id FROM classifications WHERE is_current = 1 AND product_key = ?1
         UNION
         SELECT id FROM listings WHERE fallback_key = ?2
         UNION
         SELECT listing_id FROM corrections WHERE product_key = ?3
       )
       SELECT e.unit_price
         FROM cand
         JOIN listing_effective e ON e.id = cand.id
        WHERE e.status = 'active' AND e.excluded = 0 AND e.product_key = ?1
          AND e.unit_price IS NOT NULL AND e.unit_price > 0`,
    )
    .all(key, key, key)
    .map((r) => round2(r.unit_price));

  const subcat = subcatOfKey(key);
  return {
    configured: true,
    meta,
    product: {
      key,
      name: productName(key),
      subcat,
      subcatName: SUBCAT_BY_SLUG.get(subcat)?.name ?? subcat,
      lotPriced: Boolean(SUBCAT_BY_SLUG.get(subcat)?.lotPriced),
    },
    cond,
    windowDays: config.statsWindowDays,
    bands: Object.fromEntries(
      bands.map((b) => [
        b.cond_group,
        {
          askN: b.ask_n,
          askKeptN: b.ask_kept_n ?? b.ask_n,
          askP25: b.ask_p25,
          askMedian: b.ask_median,
          askP75: b.ask_p75,
          soldN: b.sold_n,
          soldKeptN: b.sold_kept_n ?? b.sold_n,
          soldP25: b.sold_p25,
          soldMedian: b.sold_median,
          soldP75: b.sold_p75,
          medianDaysToSell: b.median_days_to_sell,
        },
      ]),
    ),
    trend,
    activePrices,
  };
}

function getPcpartsSupply(db: DB, fresh: Freshness, subcat?: string) {
  const snap = fresh.snapshot();
  const meta = fresh.meta(snap, false);

  const series = subcat
    ? db.$client
        .query<{ day: string; active_n: number; new_n: number; sold_n: number; median_days_on_market: number | null }, [string]>(
          `SELECT day, active_n, new_n, sold_n, median_days_on_market
             FROM subcat_daily
            WHERE subcat = ?
            ORDER BY day DESC
            LIMIT 90`,
        )
        .all(subcat)
        .reverse()
    : db.$client
        .query<{ day: string; active_n: number; new_n: number; sold_n: number; median_days_on_market: number | null }, []>(
          `SELECT day, SUM(active_n) AS active_n, SUM(new_n) AS new_n, SUM(sold_n) AS sold_n,
                  AVG(median_days_on_market) AS median_days_on_market
             FROM subcat_daily
            GROUP BY day
            ORDER BY day DESC
            LIMIT 90`,
        )
        .all()
        .reverse();

  const latestDay = snap.latestDay;
  const bySubcat = latestDay
    ? db.$client
        .query<SubcatDailyRow, [string]>(
          `SELECT day, subcat, active_n, new_n, sold_n, median_days_on_market
             FROM subcat_daily
            WHERE day = ?
            ORDER BY active_n DESC`,
        )
        .all(latestDay)
        .map((r) => ({
          subcat: r.subcat,
          name: SUBCAT_BY_SLUG.get(r.subcat)?.name ?? r.subcat,
          activeN: r.active_n,
          newN: r.new_n,
          soldN: r.sold_n,
          medianDaysOnMarket: r.median_days_on_market,
        }))
    : [];

  return {
    configured: true,
    meta,
    subcat: subcat ?? null,
    series: series.map((r) => ({
      day: r.day,
      activeN: r.active_n,
      newN: r.new_n,
      soldN: r.sold_n,
      medianDaysOnMarket: r.median_days_on_market != null ? round2(r.median_days_on_market) : null,
    })),
    bySubcat,
  };
}

export function registerPcpartsRoutes(app: FastifyInstance, source: LocalPcpartsSource | null): void {
  const unavailable = () => ({
    configured: Boolean(source),
    available: false,
    error: source ? source.status().lastError ?? "PC-parts database unavailable" : null,
  });

  // Epoch-keyed response cache: pcparts data only changes when the worker bumps data_epoch/statsVersion.
  const routeCache = new Map<string, unknown>();
  let routeCacheVersion = "";
  const ROUTE_CACHE_MAX = 128;
  const cached = <T>(key: string, compute: () => T): T => {
    const version = source?.cacheKey() ?? "";
    if (version !== routeCacheVersion) {
      routeCache.clear();
      routeCacheVersion = version;
    }
    if (routeCache.has(key)) {
      const value = routeCache.get(key) as T;
      routeCache.delete(key);
      routeCache.set(key, value);
      return value;
    }
    const value = compute();
    if (routeCache.size >= ROUTE_CACHE_MAX) {
      const oldest = routeCache.keys().next().value;
      if (oldest !== undefined) routeCache.delete(oldest);
    }
    routeCache.set(key, value);
    return value;
  };
  const freshnessFor = (db: DB) => source?.freshness ?? new Freshness(db);

  app.get("/api/pcparts/meta", async () => {
    const db = source?.database;
    if (!db) return unavailable();
    return cached("meta", () => ({ available: true, ...getPcpartsMeta(db, freshnessFor(db)) }));
  });

  app.get("/api/pcparts/market", async (request, reply) => {
    const db = source?.database;
    if (!db) return unavailable();
    const parsed = z.object({ cond: COND_ENUM.default("used") }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid cond parameter" });
    return cached(`market:${parsed.data.cond}`, () => ({
      available: true,
      ...getPcpartsMarket(db, freshnessFor(db), parsed.data.cond),
    }));
  });

  app.get("/api/pcparts/products", async (request, reply) => {
    const db = source?.database;
    if (!db) return unavailable();
    const parsed = z
      .object({
        subcat: z.string().trim().max(40).optional(),
        cond: COND_ENUM.default("used"),
        q: z.string().trim().max(120).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(150),
      })
      .safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid query parameters" });
    const { subcat, cond, q, limit } = parsed.data;
    return cached(`products:${subcat ?? ""}:${cond}:${q ?? ""}:${limit}`, () => ({
      available: true,
      ...getPcpartsProducts(db, freshnessFor(db), parsed.data),
    }));
  });

  app.get("/api/pcparts/products/:key", async (request, reply) => {
    const db = source?.database;
    if (!db) return unavailable();
    const params = z.object({ key: z.string().trim().min(2).max(160) }).safeParse(request.params);
    const query = z.object({ cond: COND_ENUM.default("used") }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid product key or cond" });
    return cached(`product:${params.data.key}:${query.data.cond}`, () => ({
      available: true,
      ...getPcpartsProductDetail(db, freshnessFor(db), params.data.key, query.data.cond),
    }));
  });

  app.get("/api/pcparts/supply", async (request, reply) => {
    const db = source?.database;
    if (!db) return unavailable();
    const parsed = z.object({ subcat: z.string().trim().max(40).optional() }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid subcat parameter" });
    const subcat = parsed.data.subcat || undefined;
    return cached(`supply:${subcat ?? ""}`, () => ({
      available: true,
      ...getPcpartsSupply(db, freshnessFor(db), subcat),
    }));
  });
}
