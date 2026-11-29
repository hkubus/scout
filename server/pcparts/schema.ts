import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;

/** One full crawl of the PC-parts section. */
export const sweeps = sqliteTable("sweeps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startedAt: text("started_at").notNull().default(now),
  finishedAt: text("finished_at"),
  /** running | ok | partial | failed */
  status: text("status").notNull().default("running"),
  requests: integer("requests").notNull().default(0),
  offersSeen: integer("offers_seen").notNull().default(0),
  newCount: integer("new_count").notNull().default(0),
  changedCount: integer("changed_count").notNull().default(0),
  soldCount: integer("sold_count").notNull().default(0),
  /** JSON array of coverage keys (see crawler/coverage) for slices fully enumerated. */
  coverage: text("coverage").notNull().default("[]"),
  /** JSON: per-subcategory slice stats */
  stats: text("stats").notNull().default("{}"),
  error: text("error"),
});

/** Latest known state of every OLX offer we've ever seen. */
export const listings = sqliteTable(
  "listings",
  {
    id: integer("id").primaryKey(), // OLX offer id
    url: text("url").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    categoryId: integer("category_id").notNull(),
    subcat: text("subcat").notNull(),
    priceValue: real("price_value"),
    priceCurrency: text("price_currency"),
    /** price | arranged | exchange | free | budget | none */
    priceType: text("price_type").notNull().default("price"),
    negotiable: integer("negotiable", { mode: "boolean" }).notNull().default(false),
    previousPrice: real("previous_price"),
    /** OLX seller-declared state param: used | new | damaged | null */
    olxState: text("olx_state"),
    /** Product key derived from OLX params only (for subcats Jev doesn't handle). */
    fallbackKey: text("fallback_key"),
    params: text("params").notNull().default("[]"),
    business: integer("business", { mode: "boolean" }).notNull().default(false),
    userId: integer("user_id"),
    regionId: integer("region_id"),
    regionName: text("region_name"),
    cityName: text("city_name"),
    photoCount: integer("photo_count").notNull().default(0),
    photos: text("photos").notNull().default("[]"),
    createdTime: text("created_time"),
    lastRefreshTime: text("last_refresh_time"),
    validToTime: text("valid_to_time"),
    /** Full latest raw offer JSON (including seller block). */
    raw: text("raw").notNull(),
    /** Hash of title+description+price — drives Jev re-classification. */
    contentHash: text("content_hash").notNull(),
    /** Hash of the non-volatile raw fields — drives observation rows. */
    changeHash: text("change_hash").notNull(),
    firstSeenAt: text("first_seen_at").notNull().default(now),
    lastSeenAt: text("last_seen_at").notNull().default(now),
    lastSweepId: integer("last_sweep_id"),
    missedSweeps: integer("missed_sweeps").notNull().default(0),
    /** active | sold */
    status: text("status").notNull().default("active"),
    /** When the sold status was assigned (sweep time). Sale is assumed around last_seen_at. */
    soldAt: text("sold_at"),
  },
  (t) => [
    index("listings_subcat_status").on(t.subcat, t.status),
    index("listings_status_last_seen").on(t.status, t.lastSeenAt),
    index("listings_content_hash").on(t.contentHash),
    // The dashboard sorts one status (usually "active") by one of these, with a LIMIT, through the
    // listing_effective view. Without the index SQLite reads all ~54k fat rows (raw JSON is in the
    // same row) and sorts them in a temp b-tree — ~150 ms per explorer request. With it the same
    // query walks the index and stops after page size rows (~0.2 ms).
    index("listings_status_first_seen").on(t.status, t.firstSeenAt),
    index("listings_status_price").on(t.status, t.priceValue),
    index("listings_status_sold_at").on(t.status, t.soldAt),
    // Per-product lookups resolve the effective key through COALESCE(correction, Jev, fallback_key),
    // which no index can serve. Callers prefilter ids by each source instead; this is the OLX-param
    // source (the five olx-mode subcategories), the classifications one is below.
    index("listings_fallback_key").on(t.fallbackKey).where(sql`fallback_key IS NOT NULL`),
    // Lookups by the token in an OLX URL (`…-ID<token>.html`, /api/v1/listings/lookup): the token is
    // not the offer id (only ~76% of them base-62-decode to it), so it is matched against the stored
    // URL. Query with exactly this expression (URL_TOKEN_SQL) and the value `<token>.html`; without
    // the index (a read-only connection on an older file) the same query is a table scan.
    index("listings_url_token").on(sql`substr(${t.url}, instr(${t.url}, '-ID') + 3)`),
    // Covering index of the web's active-set snapshot (SNAPSHOT_SQL in packages/web/src/snapshot.ts):
    // exactly the listings columns that query reads through listing_effective for active rows. The
    // snapshot is rebuilt after every data change, and without this it reads the fat rows (raw JSON
    // lives in the same row), ~490 MB of pages per build on the real data instead of ~8 MB. A column
    // that query starts to read must be added here, or the plan silently falls back to the rows
    // (test/plans.test.ts checks it).
    index("listings_status_snapshot").on(
      t.status,
      t.subcat,
      t.business,
      t.createdTime,
      t.firstSeenAt,
      t.regionName,
      t.priceValue,
      t.previousPrice,
      t.priceType,
      t.olxState,
      t.fallbackKey,
    ),
  ],
);

/**
 * History: one row whenever a listing is first seen, changes, sells or reappears.
 *
 * `raw` (kinds new | change | reappeared) is the offer payload at that observation. To avoid storing
 * every payload twice, the latest payload observation of a listing keeps `raw = NULL` while its
 * payload is the listing's current `listings.raw`; the crawler fills it in (same transaction) right
 * before `listings.raw` is superseded. Read payloads through `observationPayload()` (observations.ts),
 * never `raw` directly. Status kinds (sold | expired | reposted) carry no payload.
 */
export const observations = sqliteTable(
  "observations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    listingId: integer("listing_id").notNull(),
    sweepId: integer("sweep_id"),
    observedAt: text("observed_at").notNull().default(now),
    /** new | change | reappeared (payload kinds) | sold | expired | reposted (status kinds) */
    kind: text("kind").notNull(),
    priceValue: real("price_value"),
    title: text("title"),
    raw: text("raw"),
  },
  (t) => [index("observations_listing").on(t.listingId, t.observedAt)],
);

/** One Jev evaluation of a listing. The current one per listing has is_current = 1. */
export const classifications = sqliteTable(
  "classifications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    listingId: integer("listing_id").notNull(),
    createdAt: text("created_at").notNull().default(now),
    model: text("model").notNull(),
    catalogVersion: text("catalog_version").notNull(),
    contentHash: text("content_hash").notNull(),
    usedPhotos: integer("used_photos", { mode: "boolean" }).notNull().default(false),
    /** e.g. gpu:rtx-3080-10gb, ram:ddr4-dimm-16gb, or null when unidentified */
    productKey: text("product_key"),
    productConf: real("product_conf"),
    /** Why product is null: none | no_candidates | refusal | low_conf | unknown_attr */
    productNote: text("product_note"),
    /** new_sealed | new_open | used_working | used_issues | broken */
    condition: text("condition"),
    conditionConf: real("condition_conf"),
    notSaleProb: real("not_sale_prob"),
    bundleProb: real("bundle_prob"),
    quantity: integer("quantity"),
    quantityConf: real("quantity_conf"),
    warrantyProb: real("warranty_prob"),
    /** JSON: {attrKey: {value, conf}} for attribute subcats */
    attrs: text("attrs").notNull().default("{}"),
    /** JSON: raw Jev answers (text pass, and photo pass if any) */
    answers: text("answers").notNull().default("{}"),
    cost: real("cost").notNull().default(0),
    needsReview: integer("needs_review", { mode: "boolean" }).notNull().default(false),
    isCurrent: integer("is_current", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    index("classifications_listing_current").on(t.listingId, t.isCurrent),
    index("classifications_review").on(t.needsReview, t.isCurrent),
    // At most one current classification per listing. `listing_effective` LEFT JOINs
    // classifications ON is_current = 1, so a second current row would silently duplicate the
    // listing in every listing_effective scan (double-counted KPIs, duplicated explorer rows).
    // Verified 0 duplicate listing_ids on the 54k-row production snapshot before adding this.
    uniqueIndex("classifications_one_current").on(t.listingId).where(sql`is_current = 1`),
    // "Which listings does Jev currently call <product>?" without scanning every classification:
    // covering (listing_id included) for the per-product id prefilter of the web and API.
    index("classifications_current_product").on(t.productKey, t.listingId).where(sql`is_current = 1`),
    // The classifications half of the snapshot's covering plan (see listings_status_snapshot): the
    // join key plus every column listing_effective takes from the current classification for
    // SNAPSHOT_SQL. Not partial: the planner did not pick a `WHERE is_current = 1` variant.
    index("classifications_listing_snapshot").on(
      t.listingId,
      t.isCurrent,
      t.id,
      t.productKey,
      t.condition,
      t.quantity,
      t.notSaleProb,
      t.bundleProb,
      t.needsReview,
      t.usedPhotos,
    ),
  ],
);

/** Manual corrections from the review queue; override Jev labels. */
export const corrections = sqliteTable("corrections", {
  listingId: integer("listing_id").primaryKey(),
  productKey: text("product_key"),
  condition: text("condition"),
  /** null = no override, true/false = force exclude/include in stats */
  exclude: integer("exclude", { mode: "boolean" }),
  quantity: integer("quantity"),
  note: text("note"),
  reviewedAt: text("reviewed_at").notNull().default(now),
});

/** Every Jev API call, for the daily budget cap. */
export const jevCalls = sqliteTable(
  "jev_calls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: text("at").notNull().default(now),
    day: text("day").notNull(),
    listingId: integer("listing_id"),
    pass: text("pass").notNull(), // text | photos
    ok: integer("ok", { mode: "boolean" }).notNull(),
    status: integer("status"),
    cost: real("cost").notNull().default(0),
    inputTokens: integer("input_tokens"),
    error: text("error"),
  },
  (t) => [index("jev_calls_day").on(t.day), index("jev_calls_listing").on(t.listingId, t.ok, t.at)],
);

/** Daily snapshot per product + condition group, computed after each sweep. */
export const productDaily = sqliteTable(
  "product_daily",
  {
    day: text("day").notNull(),
    productKey: text("product_key").notNull(),
    condGroup: text("cond_group").notNull(), // new | used | damaged | all
    subcat: text("subcat").notNull(),
    activeN: integer("active_n").notNull(),
    newN: integer("new_n").notNull(),
    soldN: integer("sold_n").notNull(),
    askP25: real("ask_p25"),
    askMedian: real("ask_median"),
    askP75: real("ask_p75"),
    soldMedian: real("sold_median"),
    medianDaysOnMarket: real("median_days_on_market"),
    /**
     * Observations left after outlier trimming, i.e. the sample the ask quartiles / sold median were
     * computed from (`active_n` / `sold_n` count every listing). NULL on rows written before 0004.
     */
    askKeptN: integer("ask_kept_n"),
    soldKeptN: integer("sold_kept_n"),
  },
  (t) => [primaryKey({ columns: [t.day, t.productKey, t.condGroup] }), index("product_daily_key").on(t.productKey)],
);

/** Daily supply snapshot per subcategory. */
export const subcatDaily = sqliteTable(
  "subcat_daily",
  {
    day: text("day").notNull(),
    subcat: text("subcat").notNull(),
    activeN: integer("active_n").notNull(),
    newN: integer("new_n").notNull(),
    soldN: integer("sold_n").notNull(),
    medianDaysOnMarket: real("median_days_on_market"),
  },
  (t) => [primaryKey({ columns: [t.day, t.subcat] })],
);

/** Rolling per-product price baselines (30d) — the future Scout export source. */
export const baselines = sqliteTable(
  "baselines",
  {
    productKey: text("product_key").notNull(),
    condGroup: text("cond_group").notNull(),
    subcat: text("subcat").notNull(),
    windowDays: integer("window_days").notNull(),
    askN: integer("ask_n").notNull(),
    askP25: real("ask_p25"),
    askMedian: real("ask_median"),
    askP75: real("ask_p75"),
    soldN: integer("sold_n").notNull(),
    soldP25: real("sold_p25"),
    soldMedian: real("sold_median"),
    soldP75: real("sold_p75"),
    medianDaysToSell: real("median_days_to_sell"),
    computedAt: text("computed_at").notNull(),
    /** Post-trim sample sizes behind the quartiles (`ask_n` / `sold_n` are pre-trim). NULL before 0004. */
    askKeptN: integer("ask_kept_n"),
    soldKeptN: integer("sold_kept_n"),
  },
  (t) => [primaryKey({ columns: [t.productKey, t.condGroup] })],
);

/**
 * Single-row change counter for readers' caches (see epoch.ts). The worker bumps `epoch` at
 * semantic boundaries (a persisted sweep slice, a classification batch, a stats run that wrote rows,
 * a maintenance CLI), so a reader can tell "the data means something new" from "a commit happened".
 */
export const dataEpoch = sqliteTable(
  "data_epoch",
  {
    id: integer("id").primaryKey(),
    epoch: integer("epoch").notNull().default(0),
    /** Bumped together with `epoch` whenever computeStats wrote rows. */
    statsVersion: integer("stats_version").notNull().default(0),
    /** `computed_at` of the stats run that last wrote rows. */
    statsAt: text("stats_at"),
    /** When `epoch` last moved. */
    at: text("at").notNull().default(now),
  },
  (t) => [check("data_epoch_single_row", sql`${t.id} = 1`)],
);

export type Listing = typeof listings.$inferSelect;
export type NewListing = typeof listings.$inferInsert;
export type Classification = typeof classifications.$inferSelect;
export type NewClassification = typeof classifications.$inferInsert;
export type Sweep = typeof sweeps.$inferSelect;
