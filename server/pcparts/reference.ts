import {
  addMarketDays,
  catalogChangedAt,
  catalogVersion,
  COND_GROUP_SQL,
  config,
  findEntry,
  OFF_TYPE_KEYS,
  openDb,
  productName,
  readEpoch,
  RESOLVE_TITLE_MAX,
  resolveTitle,
  round2,
  SUBCAT_BY_SLUG,
  subcatOfKey,
  type DB,
  type EpochState,
} from "./index";
import type { ExternalPriceFigure, ExternalPriceSettings } from "../../src/types";

export const API_VERSION = "1.0.0";
export const TIMEZONE = "Europe/Warsaw";
export const CURRENCY = "PLN";
export const DEFAULT_MIN_SAMPLES = 4;
export const READY_PROBABLE_SALE = 10;
export const READY_ASKING = 30;

export const ASKING_NOTE = "Asking prices, not completed sales.";
export const PROBABLE_SALE_NOTE =
  "Probable-sale bands use the last asking price of listings that disappeared, not confirmed sale prices.";
export const LOT_NOTE = "RAM prices are per listed kit; the product describes the kit's total capacity.";
export const BASIS_PROBABLE_SALE = "probable-sale band";
export const BASIS_ASKING = "asking prices of active listings";

export type CondParam = "new" | "used" | "damaged" | "all";
export type ProbableSalesState = "learning" | "partial_window" | "ready";
export type Position = "below_p25" | "p25_to_median" | "median_to_p75" | "above_p75";

export type Band = {
  samples: number;
  samplesBasis: "after_trim" | "before_trim";
  listings: number;
  p25: number | null;
  median: number | null;
  p75: number | null;
};

export type BaselineRow = {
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

export type Meta = {
  apiVersion: string;
  dataVersion: string;
  asOf: string | null;
  statsAt: string | null;
  latestDay: string | null;
  stale: boolean;
  probableSales: ProbableSalesState;
  currency: typeof CURRENCY;
  timezone: typeof TIMEZONE;
};

export type SweepInfo = { id: number; status: string; startedAt: string; finishedAt: string | null; offersSeen: number };

export type Snapshot = {
  epoch: EpochState;
  catalog: string;
  latest: SweepInfo | null;
  dataSweeps: number;
  observationStart: string | null;
  latestDay: string | null;
  statsAt: string | null;
  statsDays: string[];
};

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const staleAfterMs = () => (2 * config.sweepIntervalHours + 2) * HOUR_MS;

export function iso(v: string | null | undefined): string | null {
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export class Freshness {
  private catalogMemo: { at: number; version: string } | null = null;
  private memo: { key: string; snap: Snapshot } | null = null;

  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  catalogVersion(): string {
    const at = catalogChangedAt();
    if (this.catalogMemo?.at !== at) this.catalogMemo = { at, version: catalogVersion() };
    return this.catalogMemo.version;
  }

  snapshot(): Snapshot {
    const epoch = readEpoch(this.db.$client);
    const catalog = this.catalogVersion();
    const key = `${epoch.epoch}|${epoch.statsVersion}|${catalog}`;
    if (epoch.epoch > 0 && this.memo?.key === key) return this.memo.snap;
    const snap = this.read(epoch, catalog);
    this.memo = epoch.epoch > 0 ? { key, snap } : null;
    return snap;
  }

  private read(epoch: EpochState, catalog: string): Snapshot {
    const q = this.db.$client;
    const latest = q
      .query<{ id: number; status: string; started_at: string; finished_at: string | null; offers_seen: number }, []>(
        `SELECT id, status, started_at, finished_at, offers_seen FROM sweeps
          WHERE status IN ('ok', 'partial') AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get();
    const dataSweeps =
      q.query<{ n: number }, []>("SELECT COUNT(*) n FROM sweeps WHERE status IN ('ok', 'partial')").get()?.n ?? 0;
    const observationStart =
      q
        .query<{ started_at: string }, []>(
          `SELECT started_at FROM sweeps
            WHERE status IN ('ok', 'partial') AND coverage IS NOT NULL AND length(coverage) > 2
            ORDER BY started_at LIMIT 1`,
        )
        .get()?.started_at ?? null;
    const statsDays = q
      .query<{ day: string }, []>(
        `WITH RECURSIVE d(day, n) AS (
           SELECT MAX(day), 1 FROM product_daily
           UNION ALL
           SELECT (SELECT MAX(day) FROM product_daily WHERE day < d.day), n + 1 FROM d WHERE d.day IS NOT NULL AND n < 400
         ) SELECT day FROM d WHERE day IS NOT NULL`,
      )
      .all()
      .map((r) => r.day);
    const statsAt =
      epoch.statsAt ?? q.query<{ at: string | null }, []>("SELECT MAX(computed_at) at FROM baselines").get()?.at ?? null;
    return {
      epoch,
      catalog,
      latest: latest
        ? {
            id: latest.id,
            status: latest.status,
            startedAt: iso(latest.started_at)!,
            finishedAt: iso(latest.finished_at),
            offersSeen: latest.offers_seen,
          }
        : null,
      dataSweeps,
      observationStart: iso(observationStart),
      latestDay: statsDays[0] ?? null,
      statsAt: iso(statsAt),
      statsDays,
    };
  }

  probableSales(snap: Snapshot): ProbableSalesState {
    if (snap.dataSweeps < config.soldAfterMisses + 1) return "learning";
    const asOf = snap.latest?.finishedAt ? Date.parse(snap.latest.finishedAt) : NaN;
    const start = snap.observationStart ? Date.parse(snap.observationStart) : NaN;
    if (!(asOf - start >= config.statsWindowDays * DAY_MS)) return "partial_window";
    return "ready";
  }

  meta(snap: Snapshot, live: boolean): Meta {
    const asOf = snap.latest?.finishedAt ?? null;
    const base = `${snap.latest?.id ?? 0}.${snap.epoch.statsVersion}.${snap.catalog}`;
    return {
      apiVersion: API_VERSION,
      dataVersion: live ? `${base}.${snap.epoch.epoch}` : base,
      asOf,
      statsAt: snap.statsAt,
      latestDay: snap.latestDay,
      stale: asOf === null || this.now() - Date.parse(asOf) > staleAfterMs(),
      probableSales: this.probableSales(snap),
      currency: CURRENCY,
      timezone: TIMEZONE,
    };
  }

  observationHours(snap: Snapshot): number | null {
    const asOf = snap.latest?.finishedAt;
    if (!asOf || !snap.observationStart) return null;
    return Math.max(0, Math.round(((Date.parse(asOf) - Date.parse(snap.observationStart)) / HOUR_MS) * 10) / 10);
  }
}

const BASELINE_COLS =
  "product_key, cond_group, subcat, ask_n, ask_p25, ask_median, ask_p75, ask_kept_n, sold_n, sold_p25, sold_median, sold_p75, sold_kept_n, median_days_to_sell";

const money = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : round2(v));
const ratio4 = (v: number) => Math.round(v * 10_000) / 10_000;
export const bandGate = (minSamples: number) => Math.max(config.statsMinN, minSamples);

export function band(
  n: number | null | undefined,
  kept: number | null | undefined,
  p25: number | null,
  median: number | null,
  p75: number | null,
  gate: number,
): Band {
  const listings = n ?? 0;
  const samples = kept ?? listings;
  const open = samples >= gate && median != null;
  return {
    samples,
    samplesBasis: kept != null ? "after_trim" : "before_trim",
    listings,
    p25: open ? money(p25) : null,
    median: open ? money(median) : null,
    p75: open ? money(p75) : null,
  };
}

export const EMPTY_BAND = (): Band => band(0, null, null, null, null, Infinity);

export function productKnown(db: DB, key: string): boolean {
  if (findEntry(key)) return true;
  const q = db.$client;
  return (
    q.query<{ x: number }, [string]>("SELECT 1 x FROM baselines WHERE product_key = ? LIMIT 1").get(key) != null ||
    q.query<{ x: number }, [string]>("SELECT 1 x FROM product_daily WHERE product_key = ? LIMIT 1").get(key) != null
  );
}

export function baselinesOf(db: DB, key: string): Map<string, BaselineRow> {
  const rows = db.$client
    .query<BaselineRow, [string]>(`SELECT ${BASELINE_COLS} FROM baselines WHERE product_key = ?`)
    .all(key);
  return new Map(rows.map((r) => [r.cond_group, r]));
}

export function baselineFor(db: DB, key: string, cond: string): BaselineRow | null {
  return db.$client
    .query<BaselineRow, [string, string]>(`SELECT ${BASELINE_COLS} FROM baselines WHERE product_key = ? AND cond_group = ?`)
    .get(key, cond);
}

export function position(
  price: number | null,
  b: { p25: number | null; median: number | null; p75: number | null },
): Position | null {
  if (price == null || b.median == null) return null;
  if (b.p25 != null && price < b.p25) return "below_p25";
  if (price < b.median) return "p25_to_median";
  if (b.p75 != null && price > b.p75) return "above_p75";
  return "median_to_p75";
}

// Listing reference parsing (matching olxdemon's parseRef)
const REF_MAX = 300;
const DIGITS = /^\d{1,15}$/;
const TOKEN = /^[A-Za-z0-9]{4,32}$/;
const BARE_TOKEN = /^[A-Za-z0-9]{4,24}$/;
const OLX_HOSTS = new Set(["olx.pl", "www.olx.pl", "m.olx.pl"]);
const URL_TOKEN_SQL = "substr(e.url, instr(e.url, '-ID') + 3)";

export type ListingRef = { by: "id"; id: number } | { by: "url_token"; token: string };

export function parseRef(raw: string): ListingRef | null {
  const ref = raw.trim();
  if (ref.length === 0 || ref.length > REF_MAX) return null;
  if (DIGITS.test(ref)) {
    const id = Number(ref);
    return Number.isSafeInteger(id) && id > 0 ? { by: "id", id } : null;
  }
  if (ref.slice(0, 4).toUpperCase() === "OLX:") {
    const rest = ref.slice(4).trim();
    if (DIGITS.test(rest)) {
      const id = Number(rest);
      return Number.isSafeInteger(id) && id > 0 ? { by: "id", id } : null;
    }
    return TOKEN.test(rest) ? { by: "url_token", token: rest } : null;
  }
  const lower = ref.slice(0, 8).toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    let url: URL;
    try {
      url = new URL(ref);
    } catch {
      return null;
    }
    if (!OLX_HOSTS.has(url.hostname.toLowerCase())) return null;
    const path = url.pathname;
    if (!(path.startsWith("/d/oferta/") || path.startsWith("/oferta/")) || !path.endsWith(".html")) return null;
    const at = path.indexOf("-ID");
    if (at < 0) return null;
    const token = path.slice(at + 3, -5);
    return TOKEN.test(token) ? { by: "url_token", token } : null;
  }
  if (BARE_TOKEN.test(ref) && /[A-Za-z]/.test(ref)) return { by: "url_token", token: ref };
  return null;
}

type ListingLookupRow = {
  id: number;
  product_key: string | null;
  cond_group: string;
  unit_price: number | null;
  price_value: number | null;
  price_type: string | null;
  excluded: number;
  manual_exclude: number | null;
};

function excludedReason(r: ListingLookupRow): string | null {
  if (!r.product_key) return "unidentified";
  if (r.excluded) {
    if (OFF_TYPE_KEYS.includes(r.product_key)) return "off_type";
    if (r.manual_exclude != null) return "other";
    if (r.price_value == null || r.price_value <= 1) return "unpriced";
    if (r.price_type === "exchange" || r.price_type === "free") return "swap_or_free";
    return "other";
  }
  return r.unit_price != null && r.unit_price > 0 ? null : "unpriced";
}

function lookupListingRow(db: DB, ref: ListingRef): ListingLookupRow | null {
  // Query listings + current classification + correction directly to avoid double-joining corrections.
  const select = `SELECT l.id,
      COALESCE(r.product_key, c.product_key, l.fallback_key) AS product_key,
      l.price_value / MAX(COALESCE(r.quantity, c.quantity, 1), 1) AS unit_price,
      l.price_value, l.price_type,
      CASE
        WHEN COALESCE(r.product_key, c.product_key) IN (${OFF_TYPE_KEYS.map((k) => `'${k}'`).join(", ")}) THEN 1
        WHEN r.exclude IS NOT NULL THEN r.exclude
        WHEN l.price_value IS NULL OR l.price_value <= 1 THEN 1
        WHEN l.price_type IN ('exchange', 'free') THEN 1
        WHEN c.not_sale_prob >= ${config.excludeProb} THEN 1
        WHEN c.bundle_prob >= ${config.excludeProb} THEN 1
        ELSE 0
      END AS excluded,
      r.exclude AS manual_exclude,
      CASE
        WHEN COALESCE(r.condition, c.condition, CASE l.olx_state WHEN 'new' THEN 'new_open' WHEN 'used' THEN 'used_working' WHEN 'damaged' THEN 'broken' END) IN ('new_sealed','new_open') THEN 'new'
        WHEN COALESCE(r.condition, c.condition, CASE l.olx_state WHEN 'new' THEN 'new_open' WHEN 'used' THEN 'used_working' WHEN 'damaged' THEN 'broken' END) IN ('used_issues','broken') THEN 'damaged'
        ELSE 'used'
      END AS cond_group
    FROM listings l
    LEFT JOIN classifications c ON c.listing_id = l.id AND c.is_current = 1
    LEFT JOIN corrections r ON r.listing_id = l.id`;
  if (ref.by === "id") {
    return db.$client.query<ListingLookupRow, [number]>(`${select} WHERE l.id = ?`).get(ref.id);
  }
  return db.$client
    .query<ListingLookupRow, [string]>(
      `${select} WHERE instr(l.url, '-ID') > 0 AND substr(l.url, instr(l.url, '-ID') + 3) = ? ORDER BY l.id DESC LIMIT 1`,
    )
    .get(`${ref.token}.html`);
}

const HIDE_FLAGS = new Set(["ambiguous", "other_part_context", "no_match", "unsupported_subcat", "unidentified", "thin"]);

export interface ExternalPriceRequest {
  listingKey?: string | null;
  title?: string | null;
  key?: string | null;
  price?: number | null;
}

export interface ExternalPriceLookupResult {
  external: ExternalPriceFigure | null;
  note: string | null;
}

export interface ExternalPriceSource {
  lookup(request: ExternalPriceRequest, signal?: AbortSignal): Promise<ExternalPriceLookupResult>;
  /** Optional synchronous lookup for local SQLite sources (used by resale/flips enrichment). */
  lookupSync?(request: ExternalPriceRequest): ExternalPriceLookupResult;
  /** Optional lightweight freshness token so callers can cache derived views safely. */
  cacheKey?(): string;
  status(): ExternalPriceSettings;
  close?(): void;
}

const LOOKUP_CACHE_MAX = 512;

/**
 * Local SQLite price reference backed directly by the pcparts database (no HTTP hop).
 * Implements the exact figure-selection, flag, and comparison rules of olxdemon `/api/v1/price-reference`.
 */
export class LocalPcpartsSource implements ExternalPriceSource {
  private readonly db: DB | null;
  private readonly fresh: Freshness | null;
  private readonly ownsDb: boolean;
  private readonly dbPath: string;
  private lastError: string | null;
  private lastOkAt: string | null = null;
  private readonly now: () => number;
  private lookupCacheVersion = "";
  private readonly lookupCache = new Map<string, ExternalPriceLookupResult>();

  constructor(opts: {
    db?: DB | null;
    dbPath?: string;
    ownsDb?: boolean;
    error?: string | null;
    now?: () => number;
  }) {
    this.db = opts.db ?? null;
    this.ownsDb = opts.ownsDb ?? false;
    this.dbPath = opts.dbPath ?? (opts.db?.$client.filename || "");
    this.lastError = opts.error ?? null;
    this.now = opts.now ?? Date.now;
    this.fresh = this.db ? new Freshness(this.db, this.now) : null;
  }

  /** Expose the underlying DB for read-only market routes (2.8). */
  get database(): DB | null {
    return this.db;
  }

  /** Reuse the memoized Freshness instance across HTTP routes instead of re-querying every request. */
  get freshness(): Freshness | null {
    return this.fresh;
  }

  cacheKey(): string {
    if (!this.db || !this.fresh) return "unavailable";
    try {
      const epoch = readEpoch(this.db.$client);
      if (epoch.epoch > 0) return `${epoch.epoch}|${epoch.statsVersion}|${this.fresh.catalogVersion()}`;
      const tc = Number(this.db.$client.query<{ tc: number }, []>("SELECT total_changes() AS tc").get()?.tc ?? 0);
      const dv = Number(this.db.$client.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0);
      return `0:${tc}:${dv}|${this.fresh.catalogVersion()}`;
    } catch {
      return "error";
    }
  }

  status(): ExternalPriceSettings {
    if (!this.db || !this.fresh) {
      return {
        configured: true,
        origin: null,
        tokenConfigured: false,
        state: "failing",
        lastOkAt: this.lastOkAt,
        lastError: this.lastError ?? "pcparts database unavailable",
        dataAsOf: null,
      };
    }
    try {
      const snap = this.fresh.snapshot();
      const meta = this.fresh.meta(snap, false);
      return {
        configured: true,
        origin: null,
        tokenConfigured: false,
        state: "local",
        lastOkAt: this.lastOkAt ?? new Date(this.now()).toISOString(),
        lastError: null,
        dataAsOf: meta.asOf,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.lastError = msg;
      return {
        configured: true,
        origin: null,
        tokenConfigured: false,
        state: "failing",
        lastOkAt: this.lastOkAt,
        lastError: msg,
        dataAsOf: null,
      };
    }
  }

  async lookup(request: ExternalPriceRequest): Promise<ExternalPriceLookupResult> {
    return this.lookupSync(request);
  }

  lookupSync(request: ExternalPriceRequest): ExternalPriceLookupResult {
    if (!this.db || !this.fresh) {
      return { external: null, note: this.lastError ?? "pcparts database unavailable" };
    }
    try {
      const version = this.cacheKey();
      const cacheable = version !== "error" && version !== "unavailable";
      if (cacheable && version !== this.lookupCacheVersion) {
        this.lookupCache.clear();
        this.lookupCacheVersion = version;
      }
      const reqKey = cacheable
        ? `${request.key?.trim() ?? ""}\u0000${request.listingKey?.trim() ?? ""}\u0000${request.title?.trim() ?? ""}\u0000${request.price ?? ""}`
        : "";
      if (cacheable) {
        const hit = this.lookupCache.get(reqKey);
        if (hit) {
          this.lookupCache.delete(reqKey);
          this.lookupCache.set(reqKey, hit);
          this.lastOkAt = new Date(this.now()).toISOString();
          this.lastError = null;
          return hit;
        }
      }
      const result = this.lookupInternal(request);
      if (cacheable) {
        if (this.lookupCache.size >= LOOKUP_CACHE_MAX) {
          const oldest = this.lookupCache.keys().next().value;
          if (oldest !== undefined) this.lookupCache.delete(oldest);
        }
        this.lookupCache.set(reqKey, result);
      }
      this.lastOkAt = new Date(this.now()).toISOString();
      this.lastError = null;
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.lastError = msg;
      return { external: null, note: `pcparts lookup failed: ${msg}`.slice(0, 300) };
    }
  }

  private lookupInternal(request: ExternalPriceRequest): ExternalPriceLookupResult {
    const db = this.db!;
    const fresh = this.fresh!;
    const snap = fresh.snapshot();
    const minSamples = DEFAULT_MIN_SAMPLES;
    const price =
      typeof request.price === "number" && Number.isFinite(request.price) && request.price > 0 ? request.price : null;

    // 1. Direct product key lookup
    if (request.key?.trim()) {
      const key = request.key.trim();
      if (!productKnown(db, key)) {
        return { external: null, note: `No product ${key}` };
      }
      const meta = fresh.meta(snap, false);
      return this.buildFigure(db, snap, meta, {
        lookup: "key",
        key,
        cond: "used",
        price,
        minSamples,
        extraFlags: [],
        excludedNote: null,
      });
    }

    // 2. OLX listing lookup (falls back to title if not found or unidentified)
    if (request.listingKey && request.listingKey.toUpperCase().startsWith("OLX:")) {
      const ref = parseRef(request.listingKey);
      if (ref) {
        const row = lookupListingRow(db, ref);
        if (row && row.product_key) {
          const meta = fresh.meta(snap, true);
          const cond = (["new", "used", "damaged", "all"].includes(row.cond_group) ? row.cond_group : "used") as CondParam;
          const reason = excludedReason(row);
          const effectivePrice = price ?? (row.unit_price && row.unit_price > 0 ? row.unit_price : null);
          return this.buildFigure(db, snap, meta, {
            lookup: "listing",
            key: row.product_key,
            cond,
            price: effectivePrice,
            minSamples,
            extraFlags: reason ? ["not_counted_listing"] : [],
            excludedNote: reason,
          });
        }
      }
    }

    // 3. Title resolution fallback
    const rawTitle = request.title?.trim().slice(0, RESOLVE_TITLE_MAX) ?? "";
    if (!rawTitle) {
      return { external: null, note: null };
    }
    const meta = fresh.meta(snap, false);
    const res = resolveTitle(rawTitle, { catalogVersion: snap.catalog });
    if (res.confidence === "exact" && res.match) {
      return this.buildFigure(db, snap, meta, {
        lookup: "title",
        key: res.match.key,
        cond: "used",
        price,
        minSamples,
        extraFlags: ["category_unknown"],
        excludedNote: null,
      });
    }

    if (res.confidence === "ambiguous") {
      if (res.reason === "other_part_context") {
        return {
          external: null,
          note: "The title leads with another part or a bundle; no typical price.",
        };
      }
      const names = res.candidates
        .slice(0, 3)
        .map((c) => c.name)
        .join(", ");
      return {
        external: null,
        note: names ? `Ambiguous title (candidates: ${names}).`.slice(0, 300) : "The title matches more than one product.",
      };
    }

    if (res.confidence === "unsupported") {
      return { external: null, note: "Titles resolve only to graphics cards and processors." };
    }

    return {
      external: null,
      note: "The title names no graphics card or processor clearly enough.",
    };
  }

  private buildFigure(
    db: DB,
    snap: Snapshot,
    meta: Meta,
    ctx: {
      lookup: "listing" | "title" | "key";
      key: string;
      cond: CondParam;
      price: number | null;
      minSamples: number;
      extraFlags: string[];
      excludedNote: string | null;
    },
  ): ExternalPriceLookupResult {
    const { key, cond, price, minSamples } = ctx;
    const gate = bandGate(minSamples);
    const row = baselineFor(db, key, cond);
    const asking = row ? band(row.ask_n, row.ask_kept_n, row.ask_p25, row.ask_median, row.ask_p75, gate) : EMPTY_BAND();
    const probableSale = row
      ? band(row.sold_n, row.sold_kept_n, row.sold_p25, row.sold_median, row.sold_p75, gate)
      : EMPTY_BAND();

    const usable = (b: Band) => b.samples >= minSamples && b.median != null && b.median > 0;
    const typicalSource: "probable-sale-band" | "research-asking" | null = usable(probableSale)
      ? "probable-sale-band"
      : usable(asking)
        ? "research-asking"
        : null;

    const flags: string[] = [];
    if (meta.probableSales === "learning") flags.push("probable_sales_learning");
    if (meta.probableSales === "partial_window") flags.push("probable_sales_partial_window");
    if (meta.stale) flags.push("stale");
    if (!typicalSource) flags.push("thin");
    for (const f of ctx.extraFlags) {
      if (!flags.includes(f)) flags.push(f);
    }

    const slug = subcatOfKey(key);
    const subcat = SUBCAT_BY_SLUG.get(slug);
    if (subcat?.lotPriced) flags.push("lot_priced");
    if (subcat?.mode.kind === "olx") flags.push("provisional_key");

    const name = productName(key);
    if (!typicalSource || flags.some((f) => HIDE_FLAGS.has(f))) {
      const note = `Fewer than ${minSamples} ${cond === "all" ? "" : `${cond} `}listings for ${name}; no typical price.`;
      return { external: null, note: note.slice(0, 300) };
    }

    const activeBand = typicalSource === "probable-sale-band" ? probableSale : asking;
    const ready =
      typicalSource === "probable-sale-band"
        ? activeBand.samples >= READY_PROBABLE_SALE
        : activeBand.samples >= READY_ASKING;
    const basis = typicalSource === "probable-sale-band" ? BASIS_PROBABLE_SALE : BASIS_ASKING;
    const typicalPrice = activeBand.median!;

    const comparison =
      price !== null && typicalPrice > 0
        ? {
            price,
            vsTypical: ratio4(price / typicalPrice - 1),
            position: position(price, activeBand),
            band: typicalSource === "probable-sale-band" ? ("probable_sale" as const) : ("asking" as const),
          }
        : null;

    const external: ExternalPriceFigure = {
      kind: "research",
      id: `${key}|${cond}`,
      name,
      variant: null,
      typicalPrice,
      p25: activeBand.p25,
      p75: activeBand.p75,
      samples: activeBand.samples,
      ready,
      basis,
      updatedAt: meta.asOf,
      source: "olxdemon",
      marketplace: "OLX",
      currency: "PLN",
      lookup: ctx.lookup,
      productKey: key,
      conditionGroup: cond,
      typicalSource,
      asOf: meta.asOf,
      stale: meta.stale,
      probableSales: meta.probableSales,
      dataVersion: meta.dataVersion,
      flags,
      comparison,
      url: `/pcparts?product=${encodeURIComponent(key)}`,
    };

    return { external, note: null };
  }

  close(): void {
    if (this.ownsDb && this.db) {
      this.db.$client.close();
    }
  }
}

export function createLocalPcpartsSourceFromEnv(
  env: Record<string, string | undefined> = process.env,
): LocalPcpartsSource | null {
  const dbPath = env.SCOUT_PCPARTS_DB_PATH?.trim();
  if (!dbPath) return null;
  try {
    const db = openDb(dbPath, {
      readOnly: true,
      mustExist: true,
      cacheKb: 16_384,
      mmapMb: 256,
    });
    return new LocalPcpartsSource({ db, dbPath, ownsDb: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return new LocalPcpartsSource({ db: null, dbPath, ownsDb: false, error: msg });
  }
}

export { addMarketDays };
