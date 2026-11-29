import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { bumpEpoch, config, fillSupersededPayload, isoNow, schema, SUBCATS, type DB, type Listing, type Subcat, type Sweep } from "./index";
import { log, probableSales } from "./log";
import {
  MAX_OFFSET,
  MAX_SLICE,
  OlxClient,
  OlxError,
  PAGE_LIMIT,
  SLICE_CAP,
  StopRequested,
  envNum,
  type OffersResponse,
  type OfferQuery,
  type OlxOffer,
} from "./olx";
import { CHANGE_HASH_PREFIX, changeHash, isTrackedOffer, offerToListing } from "./parse";

const { listings, observations, sweeps } = schema;

/** A query that partitions a subcategory. Coverage = the slices that were fully paged. */
export type Slice = {
  categoryId: number;
  kind: "all" | "band" | "exchange" | "free";
  from?: number;
  /** inclusive; undefined = open-ended */
  to?: number;
  count?: number;
};

/** Initial price bands (PLN); bands above SLICE_CAP get bisected. */
export const INITIAL_BOUNDS = [0, 20, 50, 100, 200, 350, 500, 750, 1000, 1500, 2000, 3000, 5000];

/** The plan a sweep used for a subcategory, kept in `sweeps.stats` so the next sweep can reuse it. */
export type SlicePlan = { slices: Slice[]; sweeps: number };

type SubcatStats = { slices: number; covered: number; expected: number; plan?: SlicePlan };

/**
 * Bands only ever split, never merge, so a plan is re-derived from scratch now and then
 * (a handful of probing requests once a week instead of once a day).
 */
export const PLAN_REFRESH_SWEEPS = envNum("SCOUT_PCPARTS_OLX_PLAN_REFRESH_SWEEPS", 7);
/** Don't adopt a sweep that a live process may still be running. */
const RESUME_MIN_AGE_MS = envNum("SCOUT_PCPARTS_OLX_RESUME_MIN_AGE_MINUTES", 5) * 60_000;
/** ...and don't adopt one that died weeks ago: its "seen" data is stale. */
const RESUME_MAX_AGE_MS = envNum("SCOUT_PCPARTS_OLX_RESUME_MAX_AGE_HOURS", 12) * 3600_000;

export function sliceQuery(s: Slice): Omit<OfferQuery, "offset" | "limit"> {
  const q: Omit<OfferQuery, "offset" | "limit"> = { category_id: s.categoryId };
  if (s.kind === "band") {
    q.priceFrom = s.from;
    if (s.to !== undefined) q.priceTo = s.to;
  }
  if (s.kind === "exchange" || s.kind === "free") q.priceKind = s.kind;
  return q;
}

export function sliceLabel(s: Slice) {
  if (s.kind === "band") return `${s.categoryId} ${s.from}–${s.to ?? "∞"} PLN`;
  return `${s.categoryId} ${s.kind}`;
}

/** Identity of a slice across sweeps (counts drift, ranges don't). */
export function sliceKey(s: Slice): string {
  return `${s.categoryId}|${s.kind}|${s.from ?? ""}|${s.to ?? ""}`;
}

/** Is a listing inside a fully-paged slice (so its absence means it's gone)? */
export function isCovered(l: Pick<Listing, "categoryId" | "priceValue" | "priceType">, coverage: Slice[]): boolean {
  return coverage.some((s) => {
    if (s.categoryId !== l.categoryId) return false;
    if (s.kind === "all") return true;
    if (s.kind === "exchange" || s.kind === "free") return l.priceType === s.kind;
    if (l.priceValue === null || l.priceValue === undefined) return false;
    return l.priceValue >= (s.from ?? 0) && (s.to === undefined || l.priceValue <= s.to);
  });
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function bandsFromBounds(categoryId: number): Slice[] {
  return INITIAL_BOUNDS.map((from, i) => {
    const next = INITIAL_BOUNDS[i + 1];
    return { categoryId, kind: "band" as const, from: i === 0 ? 0 : r2(from + 0.01), to: next };
  });
}

/**
 * Halve a slice that turned out to hold more offers than OLX lets us page (offset stops at 1000).
 * Returns null for a slice that can't be split any further (a single price point, or swap/free).
 */
export function splitSlice(s: Slice): Slice[] | null {
  if (s.kind === "all") {
    return [
      ...bandsFromBounds(s.categoryId),
      { categoryId: s.categoryId, kind: "exchange" },
      { categoryId: s.categoryId, kind: "free" },
    ];
  }
  if (s.kind !== "band") return null;
  const lo = s.from ?? 0;
  const hi = s.to ?? Math.max(lo * 2, 100);
  if (hi - lo < 0.02) return null;
  const mid = r2(s.to === undefined ? hi : lo + (hi - lo) / 2);
  if (mid <= lo) return null;
  return [
    { categoryId: s.categoryId, kind: "band", from: s.from, to: mid },
    { categoryId: s.categoryId, kind: "band", from: r2(mid + 0.01), to: s.to },
  ];
}

/**
 * Split a subcategory into slices of <= SLICE_CAP results each by probing OLX counts.
 * Only needed when no plan is remembered (first run, or the weekly re-plan): every following
 * sweep pages the remembered bands straight away, which is where ~20% of the requests go.
 */
export async function planSlices(client: OlxClient, sc: Subcat): Promise<Slice[]> {
  const total = await client.count({ category_id: sc.id });
  if (total <= SLICE_CAP) return [{ categoryId: sc.id, kind: "all", count: total }];

  const out: Slice[] = [];
  const queue = bandsFromBounds(sc.id);
  while (queue.length) {
    const b = queue.shift()!;
    b.count = await client.count(sliceQuery(b));
    if (b.count <= SLICE_CAP) {
      out.push(b);
      continue;
    }
    const halves = splitSlice(b);
    if (!halves) {
      log.warn(`slice ${sliceLabel(b)} has ${b.count} offers at a single price — will be truncated`);
      out.push({ ...b, count: b.count });
      continue;
    }
    queue.unshift(...halves);
  }
  out.push({ categoryId: sc.id, kind: "exchange" }, { categoryId: sc.id, kind: "free" });
  return out;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Remembered plans per subcategory id, newest sweep first (stale ones are dropped). */
export function loadPlans(db: DB, lookback = 6): Map<number, SlicePlan> {
  const rows = db
    .select({ stats: sweeps.stats })
    .from(sweeps)
    .orderBy(desc(sweeps.id))
    .limit(lookback)
    .all();
  const out = new Map<number, SlicePlan>();
  for (const row of rows) {
    const parsed = parseJson<Record<string, SubcatStats>>(row.stats, {});
    for (const st of Object.values(parsed)) {
      const plan = st?.plan;
      if (!plan || !Array.isArray(plan.slices) || plan.slices.length === 0) continue;
      const categoryId = plan.slices[0]?.categoryId;
      if (typeof categoryId !== "number" || out.has(categoryId)) continue;
      if ((plan.sweeps ?? 0) >= PLAN_REFRESH_SWEEPS) continue;
      out.set(categoryId, { slices: plan.slices, sweeps: plan.sweeps ?? 0 });
    }
  }
  return out;
}

/** A row lock is not available in SQLite WAL, so resuming assumes a single sweep at a time. */
export type SweepOptions = {
  subcats?: string[];
  /** Stop paging each slice after N pages (testing). Slices cut short are not covered. */
  maxPagesPerSlice?: number;
  client?: OlxClient;
  /** Override "now" (tests). */
  now?: () => string;
  /** Continue the interrupted sweep instead of starting a new one. */
  resume?: boolean;
  /** Ignore the remembered band plans and probe counts again. */
  replan?: boolean;
  /**
   * The worker's stop request. The sweep stops at the next page or request, keeps what it has
   * committed, skips the missing-listing pass and closes its row as `interrupted`. A client built
   * here gets the signal too (in-flight request and backoff waits); a passed-in `client` uses its own.
   */
  signal?: AbortSignal;
};

export type SweepResult = {
  sweepId: number;
  /** `interrupted`: stopped by `signal`; nothing was marked missing. */
  status: "ok" | "partial" | "failed" | "interrupted";
  requests: number;
  retries: number;
  offersSeen: number;
  newCount: number;
  changedCount: number;
  /** Listings that left the market and are counted as a sale. */
  soldCount: number;
  /** Listings that left the market at their OLX `valid_to_time` (not a sale). */
  expiredCount: number;
  /** Listings replaced by a newer ad of the same seller and title (not a sale). */
  repostedCount: number;
  /** Listings outside coverage and unseen for a week (not a sale). */
  goneCount: number;
  coverage: Slice[];
  /** Slices a resumed sweep skipped because it had already paged them. */
  resumedSlices: number;
};

export type PageOutcome = {
  /** Every slice in `slices` was paged to the end. */
  complete: boolean;
  /** The slimmest tiling of the requested slice that is fully covered (halves when it was split). */
  slices: Slice[];
};

type KnownRow = {
  changeHash: string;
  status: string;
  lastSweepId: number | null;
  lastRefreshTime: string | null;
  validToTime: string | null;
};

export class Ingestor {
  offersSeen = 0;
  newCount = 0;
  changedCount = 0;
  private known?: Map<number, KnownRow>;

  constructor(
    private db: DB,
    private sweepId: number,
    private now: () => string = isoNow,
  ) {}

  /**
   * One scan of `listings` per sweep (≈54k rows, a few MB) instead of a SELECT per offer.
   * Safe because the crawler is the only writer of `listings` while a sweep runs.
   */
  private index(): Map<number, KnownRow> {
    if (!this.known) {
      const rows = this.db
        .select({
          id: listings.id,
          changeHash: listings.changeHash,
          status: listings.status,
          lastSweepId: listings.lastSweepId,
          lastRefreshTime: listings.lastRefreshTime,
          validToTime: listings.validToTime,
        })
        .from(listings)
        .all();
      this.known = new Map(rows.map((r) => [r.id, r as KnownRow]));
    }
    return this.known;
  }

  /**
   * Was a row hashed by an older scheme really unchanged? Its stored hash can't be compared with
   * the current scheme, so the stored payload is re-hashed instead (one PK read per row, once per
   * row and upgrade). Comparing nothing would silently drop every real edit — a price change, a
   * new title — that happened to arrive in the upgrade sweep. null: no readable payload stored.
   */
  private storedHash(id: number): string | null {
    const row = this.db.$client.query<{ raw: string | null }, [number]>("SELECT raw FROM listings WHERE id = ?").get(id);
    if (!row?.raw) return null;
    try {
      return changeHash(JSON.parse(row.raw) as OlxOffer);
    } catch {
      return null;
    }
  }

  /**
   * Upsert one page of offers in a single transaction.
   *
   * Observation payloads are stored once (see core observations.ts): a new observation keeps
   * `raw = NULL` while its payload is the listing's current `raw`, and the previous one receives
   * the superseded payload just before `listings.raw` is overwritten.
   *
   * The transaction is IMMEDIATE: it takes the write lock up front, waiting `busy_timeout` for any
   * other writer. Re-hashing an older-scheme row (`storedHash`) reads before the first write, and
   * SQLite fails a DEFERRED read transaction's upgrade to a write at once — without waiting —
   * while another connection holds the lock (an admin correction, a manual `bun run stats`).
   */
  ingest(offers: OlxOffer[]) {
    if (offers.length === 0) return;
    const ts = this.now();
    const known = this.index();
    this.db.transaction((tx) => {
      for (const o of offers) {
        if (!isTrackedOffer(o) || typeof o.id !== "number") continue;
        const id = o.id;
        const prev = known.get(id);
        if (prev?.lastSweepId === this.sweepId) continue; // promoted repeat / overlapping slice
        const hash = changeHash(o);
        const lastRefreshTime = o.last_refresh_time ?? null;
        const validToTime = o.valid_to_time ?? null;
        this.offersSeen++;
        if (!prev) {
          const row = offerToListing(o, hash);
          if (!row) continue;
          tx.insert(listings)
            .values({ ...row, firstSeenAt: ts, lastSeenAt: ts, lastSweepId: this.sweepId })
            .run();
          // raw = NULL: the payload is the listing's current raw (stored once, in `listings`).
          tx.insert(observations)
            .values({ listingId: id, sweepId: this.sweepId, observedAt: ts, kind: "new", priceValue: row.priceValue, title: row.title, raw: null })
            .run();
          known.set(id, { changeHash: hash, status: "active", lastSweepId: this.sweepId, lastRefreshTime, validToTime });
          this.newCount++;
          continue;
        }
        // Rows hashed by an older scheme only get their hash refreshed (no observation) when the
        // stored payload hashes the same under the current scheme: otherwise one upgrade would
        // look like 54k simultaneous edits. A real edit is still recorded as one.
        let changed = prev.changeHash !== hash;
        let rebaseline = false;
        if (changed && !prev.changeHash.startsWith(CHANGE_HASH_PREFIX)) {
          const stored = this.storedHash(id);
          if (stored === null || stored === hash) {
            rebaseline = true;
            changed = false;
          }
        }
        if (prev.status !== "active" || changed) {
          const row = offerToListing(o, hash);
          if (!row) continue;
          const reappeared = prev.status !== "active";
          // The payload about to be overwritten moves into the observation that pointed at it.
          fillSupersededPayload(this.db.$client, id);
          tx.insert(observations)
            .values({
              listingId: id,
              sweepId: this.sweepId,
              observedAt: ts,
              kind: reappeared ? "reappeared" : "change",
              priceValue: row.priceValue,
              title: row.title,
              raw: null,
            })
            .run();
          if (!reappeared) this.changedCount++;
          tx.update(listings)
            .set({ ...row, lastSeenAt: ts, lastSweepId: this.sweepId, missedSweeps: 0, status: "active", soldAt: null })
            .where(eq(listings.id, id))
            .run();
        } else {
          // Unchanged listing: touching ~3.4 kB of raw JSON, description, params and photos every
          // day is pure write amplification. Only the bump timestamps can differ here, and only
          // when OLX refreshed the ad (see VOLATILE in parse.ts).
          const bumped = prev.lastRefreshTime !== lastRefreshTime || prev.validToTime !== validToTime;
          tx.update(listings)
            .set({
              lastSeenAt: ts,
              lastSweepId: this.sweepId,
              missedSweeps: 0,
              ...(bumped ? { lastRefreshTime, validToTime } : {}),
              ...(rebaseline ? { changeHash: hash } : {}),
            })
            .where(eq(listings.id, id))
            .run();
        }
        known.set(id, { changeHash: hash, status: "active", lastSweepId: this.sweepId, lastRefreshTime, validToTime });
      }
    }, { behavior: "immediate" });
  }
}

/**
 * How long after its `valid_to_time` a disappearance still counts as OLX's own 30-day auto-expiry.
 * The listing is marked when the *second* covered sweep misses it, which is up to a day after the
 * ad actually vanished, so the comparison is against the current sweep time with a day of slack.
 */
export const EXPIRY_GRACE_MS = envNum("SCOUT_PCPARTS_OLX_EXPIRY_GRACE_HOURS", 24) * 3_600_000;
/** An ad from the same seller with the same title appearing this soon after an ad vanished is its repost. */
export const REPOST_WINDOW_MS = envNum("SCOUT_PCPARTS_OLX_REPOST_WINDOW_DAYS", 14) * 86_400_000;
/**
 * ...and it has to appear at least this long after the old ad was last seen. Two ads that a seller
 * posted together are ingested minutes apart within one sweep, and calling those a repost would
 * hide a real sale (the snapshot has 1 437 such surplus copies, ~2.6 % of supply).
 */
export const REPOST_MIN_GAP_MS = envNum("SCOUT_PCPARTS_OLX_REPOST_MIN_GAP_HOURS", 2) * 3_600_000;
/**
 * Titles this short normalise to something too generic ("karta", "rtx 3080") to claim two ads from
 * one seller are the same offer, so they are never called a repost.
 */
const MIN_REPOST_TITLE_LEN = 8;

/**
 * The identity of "the same ad text": lowercase, diacritics kept, emoji/punctuation dropped and
 * whitespace collapsed. `RTX 3080 Ti — NOWA! 🚀` and `rtx 3080 ti nowa` collapse to the same key.
 */
export function normaliseTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** What a listing becomes once it is really gone from the market. Only "sold" is a sale. */
export type MissingStatus = "sold" | "expired" | "reposted" | "gone";

export type MissingResult = { sold: number; expired: number; reposted: number; gone: number };

export type MarkMissingOptions = {
  /**
   * Default true. A sweep that failed carries no evidence about what left the market: it must not
   * advance `missed_sweeps` and must not retire listings. Interruption is handled by resuming the
   * same sweep, so nothing is lost by being conservative here.
   */
  advance?: boolean;
};

export type OpenListing = { id: number; firstSeenMs: number; lastSeenMs: number };

/**
 * Currently-active ads per (seller, normalised title), for the handful of sellers that have a
 * listing reaching the sold threshold. Loaded on demand: one query per 400 sellers.
 */
function openAdsBySellerTitle(db: DB, userIds: number[]): Map<string, OpenListing[]> {
  const out = new Map<string, OpenListing[]>();
  for (let i = 0; i < userIds.length; i += 400) {
    const rows = db
      .select({ id: listings.id, userId: listings.userId, title: listings.title, firstSeenAt: listings.firstSeenAt, lastSeenAt: listings.lastSeenAt })
      .from(listings)
      .where(and(eq(listings.status, "active"), inArray(listings.userId, userIds.slice(i, i + 400))))
      .all();
    for (const r of rows) {
      if (r.userId === null) continue;
      const key = `${r.userId}|${normaliseTitle(r.title)}`;
      const list = out.get(key);
      const open = { id: r.id, firstSeenMs: Date.parse(r.firstSeenAt), lastSeenMs: Date.parse(r.lastSeenAt) };
      if (list) list.push(open);
      else out.set(key, [open]);
    }
  }
  return out;
}

type Vanishing = {
  id: number;
  title: string;
  userId: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  missedSweeps: number;
};

/**
 * Did this seller re-list the same ad? True when an ad of the same seller with the same normalised
 * title appeared between REPOST_MIN_GAP_MS and REPOST_WINDOW_MS after this one was last seen — so
 * two ads that were simply up together never qualify. Then the old ad was not sold, it was replaced.
 */
export function isReposted(l: Vanishing, open: Map<string, OpenListing[]>): boolean {
  if (l.userId === null) return false;
  const norm = normaliseTitle(l.title);
  if (norm.length < MIN_REPOST_TITLE_LEN) return false;
  const group = open.get(`${l.userId}|${norm}`);
  if (!group) return false;
  const lastSeenMs = Date.parse(l.lastSeenAt);
  return group.some((n) => {
    if (n.id === l.id) return false;
    const gap = n.firstSeenMs - lastSeenMs;
    return gap >= REPOST_MIN_GAP_MS && gap <= REPOST_WINDOW_MS;
  });
}

/**
 * Why a listing left the market. Conservative by design: `sold` is what every KPI counts, so every
 * cheaper explanation is checked first.
 *
 * 1. reposted — the same seller re-listed the same title right after this ad vanished
 *    (they deleted and re-posted it, the item is still on the market);
 * 2. expired  — the ad reached OLX's `valid_to_time` (last refresh + 30 days) and was hidden
 *    automatically, which is the most common way an ad disappears (it used to count as a "sale");
 * 3. sold     — none of the above.
 */
export function disappearanceStatus(
  l: Vanishing & { validToTime: string | null },
  open: Map<string, OpenListing[]>,
  nowMs: number,
): Exclude<MissingStatus, "gone"> {
  if (isReposted(l, open)) return "reposted";
  const validTo = l.validToTime === null ? NaN : Date.parse(l.validToTime);
  if (Number.isFinite(validTo) && validTo <= nowMs + EXPIRY_GRACE_MS) return "expired";
  return "sold";
}

/**
 * Listings that are gone from a fully covered slice for N sweeps in a row leave the market. Only
 * one of the four outcomes is a sale (see `disappearanceStatus`); `sold_at` is written for `sold`
 * and NULL for everything else, so no other status can leak into a price or a time-to-sell figure.
 *
 * `categoryIds` limits the scan to the subcategories this sweep looked at: a partial sweep
 * (`sweep -s gpu`) must not age out every other subcategory's listings.
 */
export function markMissing(
  db: DB,
  sweepId: number,
  coverage: Slice[],
  now: () => string = isoNow,
  categoryIds?: number[],
  opts: MarkMissingOptions = {},
): MissingResult {
  const result: MissingResult = { sold: 0, expired: 0, reposted: 0, gone: 0 };
  if (opts.advance === false) return result;
  const ts = now();
  const nowMs = Date.parse(ts);
  const staleBefore = new Date(nowMs - 7 * 86400_000).toISOString();
  const notSeen = or(isNull(listings.lastSweepId), ne(listings.lastSweepId, sweepId));
  const candidates = db
    .select({
      id: listings.id,
      categoryId: listings.categoryId,
      priceValue: listings.priceValue,
      priceType: listings.priceType,
      missedSweeps: listings.missedSweeps,
      lastSeenAt: listings.lastSeenAt,
      firstSeenAt: listings.firstSeenAt,
      title: listings.title,
      userId: listings.userId,
      validToTime: listings.validToTime,
    })
    .from(listings)
    .where(
      and(
        eq(listings.status, "active"),
        notSeen,
        ...(categoryIds?.length ? [inArray(listings.categoryId, categoryIds)] : []),
      ),
    )
    .all();

  const advancing: { id: number; missed: number }[] = [];
  const vanishing: typeof candidates = [];
  const retiring: typeof candidates = [];
  for (const l of candidates) {
    if (isCovered(l, coverage)) {
      const missed = l.missedSweeps + 1;
      if (missed >= config.soldAfterMisses) vanishing.push(l);
      else advancing.push({ id: l.id, missed });
    } else if (l.lastSeenAt < staleBefore) {
      // Never covered (e.g. a price type we can't slice) and unseen for a week: drop from supply.
      retiring.push(l);
    }
  }

  // Only sellers that actually have a listing leaving the market need their open ads loaded.
  const userIds = [...new Set(vanishing.map((l) => l.userId).filter((u): u is number => u !== null))];
  const open = userIds.length ? openAdsBySellerTitle(db, userIds) : new Map<string, OpenListing[]>();

  db.transaction((tx) => {
    for (const a of advancing) {
      tx.update(listings).set({ missedSweeps: a.missed }).where(eq(listings.id, a.id)).run();
    }
    for (const l of vanishing) {
      const status = disappearanceStatus(l, open, nowMs);
      tx.update(listings)
        .set({ missedSweeps: l.missedSweeps + 1, status, soldAt: status === "sold" ? ts : null })
        .where(eq(listings.id, l.id))
        .run();
      tx.insert(observations)
        .values({ listingId: l.id, sweepId, observedAt: ts, kind: status, priceValue: l.priceValue, title: l.title })
        .run();
      result[status]++;
    }
    for (const l of retiring) {
      // Not a sale: `gone` means "we cannot see this price band at all", so sold_at stays NULL.
      tx.update(listings).set({ status: "gone", soldAt: null }).where(eq(listings.id, l.id)).run();
      result.gone++;
    }
  });
  return result;
}

/**
 * The unfinished sweep we can carry on from: the newest sweep, if it never finished. A stopped
 * worker closes it as 'interrupted'; a crash leaves it 'running', and the restarted worker closes
 * it as 'interrupted' before it sweeps again. (Rows from older builds say `failed` with an
 * "interrupted" error.) An unfinished sweep that a later one followed is history: the listings
 * seen since carry the later sweep's id.
 */
export function findResumableSweep(db: DB, nowIso: string): Sweep | null {
  const nowMs = Date.parse(nowIso);
  const cutoff = new Date(nowMs - RESUME_MAX_AGE_MS).toISOString();
  const newest = new Date(nowMs - RESUME_MIN_AGE_MS).toISOString();
  const last = db.select().from(sweeps).orderBy(desc(sweeps.id)).limit(1).get();
  if (!last || !(last.startedAt > cutoff && last.startedAt < newest)) return null;
  const unfinished =
    last.status === "running" || last.status === "interrupted" || (last.status === "failed" && (last.error ?? "").startsWith("interrupted"));
  return unfinished ? last : null;
}

export async function runSweep(db: DB, opts: SweepOptions = {}): Promise<SweepResult> {
  const client = opts.client ?? new OlxClient({ signal: opts.signal });
  const stopping = () => opts.signal?.aborted === true;
  const now = opts.now ?? isoNow;
  const targets = SUBCATS.filter((s) => !opts.subcats?.length || opts.subcats.includes(s.slug));

  const resumed = opts.resume === false ? null : findResumableSweep(db, now());
  const sweep = resumed ?? db.insert(sweeps).values({ startedAt: now(), status: "running" }).returning().get();
  const coverage: Slice[] = resumed ? parseJson<Slice[]>(resumed.coverage, []) : [];
  const done = new Set(coverage.map(sliceKey));
  const stats: Record<string, SubcatStats> = resumed ? parseJson<Record<string, SubcatStats>>(resumed.stats, {}) : {};
  const plans = opts.replan ? new Map<number, SlicePlan>() : loadPlans(db);
  const ing = new Ingestor(db, sweep.id, now);
  let resumedSlices = 0;

  if (resumed) {
    // Keep the same sweep id: the listings it already ingested carry it as last_sweep_id, which is
    // exactly what stops markMissing() from calling them missing.
    client.requests = resumed.requests;
    ing.offersSeen = resumed.offersSeen;
    ing.newCount = resumed.newCount;
    ing.changedCount = resumed.changedCount;
    db.update(sweeps).set({ status: "running", finishedAt: null, error: null }).where(eq(sweeps.id, sweep.id)).run();
    log.info(`sweep #${sweep.id} resuming — ${coverage.length} slice(s) already paged, ${resumed.offersSeen} offers seen`);
  }
  bumpEpoch(db.$client); // "a sweep is running" is news for the dashboard

  let status: SweepResult["status"] = "ok";
  let error: string | null = null;
  let consecutiveFailures = 0;

  /**
   * Save progress. A persisted slice (and the end of the sweep) is also a data-epoch boundary:
   * readers drop their caches once per slice instead of once per fetched page.
   */
  const persist = (final = false, bump = true) =>
    db.$client.transaction(() => {
      db.update(sweeps)
        .set({
          requests: client.requests,
          offersSeen: ing.offersSeen,
          newCount: ing.newCount,
          changedCount: ing.changedCount,
          coverage: JSON.stringify(coverage),
          stats: JSON.stringify(stats),
          ...(final ? { finishedAt: now(), status, error } : {}),
        })
        .where(eq(sweeps.id, sweep.id))
        .run();
      if (bump) bumpEpoch(db.$client);
    })();

  log.info(`sweep #${sweep.id} started (${targets.map((t) => t.slug).join(", ")})`);
  try {
    for (const sc of targets) {
      if (stopping()) break;
      const remembered = plans.get(sc.id);
      let slices: Slice[];
      try {
        slices = remembered?.slices ?? (await planSlices(client, sc));
        consecutiveFailures = 0;
      } catch (e) {
        if (e instanceof StopRequested || stopping()) break;
        log.error(`planning ${sc.slug} failed: ${e}`);
        status = "partial";
        if (++consecutiveFailures >= 3) throw e;
        continue;
      }
      // The plan we hand to the next sweep: split bands when they were covered, parents when not.
      const effective: Slice[] = [];
      const st: SubcatStats = (stats[sc.slug] = {
        slices: slices.length,
        covered: 0,
        expected: slices.reduce((a, s) => a + (s.count ?? 0), 0),
      });
      log.info(`${sc.slug}: ${slices.length} slice(s), ~${st.expected} offers${remembered ? " (remembered plan)" : ""}`);
      for (const slice of slices) {
        if (done.has(sliceKey(slice))) {
          effective.push(slice);
          resumedSlices++;
          continue;
        }
        if (stopping()) break;
        try {
          const out = await pageSlice(client, slice, ing, opts.maxPagesPerSlice, opts.signal);
          consecutiveFailures = 0;
          for (const s of out.slices) {
            const key = sliceKey(s);
            if (done.has(key)) continue;
            done.add(key);
            coverage.push(s);
          }
          // A slice that had to be split is remembered as its halves; an incomplete one is not.
          effective.push(...(out.complete && out.slices.length ? out.slices : [slice]));
          if (!out.complete) status = "partial";
        } catch (e) {
          if (e instanceof StopRequested || stopping()) break;
          log.error(`slice ${sliceLabel(slice)} failed: ${e}`);
          status = "partial";
          effective.push(slice);
          const blocked = e instanceof OlxError && (e.status === 403 || e.status === 429);
          if (++consecutiveFailures >= (blocked ? 3 : 5)) throw e;
        }
        persist();
      }
      if (stopping()) break; // this subcategory's plan is incomplete: keep the remembered one
      st.slices = effective.length;
      st.covered = effective.filter((s) => done.has(sliceKey(s))).length;
      st.plan = { slices: effective, sweeps: (remembered?.sweeps ?? 0) + 1 };
      log.info(`${sc.slug}: done — ${ing.offersSeen} offers seen so far, ${client.requests} requests`);
      persist(false, false); // only the plan changed: the last slice already moved the epoch
    }
  } catch (e) {
    if (!(e instanceof StopRequested)) {
      status = "failed";
      error = String(e);
      log.error(`sweep #${sweep.id} aborted: ${e}`);
    }
  }

  if (stopping()) {
    // Stopped part-way: what was ingested stays, but the coverage is incomplete, so nothing is
    // called missing. The row is closed like the daemon closes an abandoned one.
    status = "interrupted";
    error = "interrupted — worker stopped";
    persist(true);
    log.warn(`sweep #${sweep.id} interrupted: ${ing.offersSeen} seen, ${client.requests} requests, ${coverage.length} slice(s) paged`);
    return {
      sweepId: sweep.id,
      status,
      requests: client.requests,
      retries: client.retries,
      offersSeen: ing.offersSeen,
      newCount: ing.newCount,
      changedCount: ing.changedCount,
      soldCount: 0,
      expiredCount: 0,
      repostedCount: 0,
      goneCount: 0,
      coverage,
      resumedSlices,
    };
  }

  // A failed sweep is not evidence that anything left the market.
  const { sold, expired, reposted, gone } = markMissing(
    db,
    sweep.id,
    coverage,
    now,
    targets.map((t) => t.id),
    { advance: status !== "failed" },
  );
  db.update(sweeps).set({ soldCount: sold }).where(eq(sweeps.id, sweep.id)).run();
  persist(true);
  log.info(
    `sweep #${sweep.id} ${status}: ${ing.offersSeen} seen, ${ing.newCount} new, ${ing.changedCount} changed, ` +
      `${probableSales(sold)}, ${expired} expired, ${reposted} reposted, ${gone} gone, ` +
      `${client.requests} requests (${client.retries} retried)` +
      (resumedSlices ? `, ${resumedSlices} slice(s) resumed` : ""),
  );
  return {
    sweepId: sweep.id,
    status,
    requests: client.requests,
    retries: client.retries,
    offersSeen: ing.offersSeen,
    newCount: ing.newCount,
    changedCount: ing.changedCount,
    soldCount: sold,
    expiredCount: expired,
    repostedCount: reposted,
    goneCount: gone,
    coverage,
    resumedSlices,
  };
}

/**
 * Page through one slice. Returns the slices that were enumerated completely.
 * A slice that fails part-way is *not* reported: partial coverage would make every listing we
 * did not get to look gone, and two such sweeps would mark it sold.
 */
export async function pageSlice(
  client: OlxClient,
  slice: Slice,
  ing: Ingestor,
  maxPages?: number,
  signal?: AbortSignal,
): Promise<PageOutcome> {
  const covered: Slice[] = [];
  const queue: Slice[] = [slice];
  while (queue.length > 0) {
    const s = queue.shift()!;
    let offset = 0;
    let pages = 0;
    let emptyRetried = false;
    for (;;) {
      // Stop between pages: the page just ingested is committed, the slice is not covered.
      if (signal?.aborted) throw new StopRequested();
      if (maxPages !== undefined && pages >= maxPages) return { complete: false, slices: covered };
      if (offset > MAX_OFFSET) {
        // Ran into OLX's offset ceiling with full pages: there may be more.
        log.warn(`slice ${sliceLabel(s)} hit the offset cap — not covered`);
        return { complete: false, slices: covered };
      }
      const r: OffersResponse = await client.offers({
        ...sliceQuery(s),
        offset,
        limit: PAGE_LIMIT,
        sort_by: "created_at:desc",
      });
      pages++;
      const total = r.metadata?.visible_total_count ?? 0;
      const data = r.data ?? [];
      if (offset === 0 && total > MAX_SLICE) {
        // Bigger than one pageable slice (it grew since it was planned): split it and carry on.
        ing.ingest(data);
        const halves = splitSlice(s);
        if (!halves) {
          log.warn(`slice ${sliceLabel(s)} has ${total} offers at one price — can't page it fully, not covered`);
          return { complete: false, slices: covered };
        }
        log.info(`slice ${sliceLabel(s)} holds ${total} > ${MAX_SLICE} offers — splitting`);
        queue.unshift(...halves);
        break;
      }
      if (data.length === 0 && offset + PAGE_LIMIT < total) {
        // An empty page before the end is a dropped response (WAF, dedupe), not the end of the
        // slice: re-ask once, then refuse to claim coverage rather than lose listings silently.
        if (!emptyRetried) {
          emptyRetried = true;
          continue;
        }
        log.warn(`empty page at offset ${offset} of ${sliceLabel(s)} — not covered`);
        return { complete: false, slices: covered };
      }
      ing.ingest(data);
      // Organic counts per page vary (OLX drops/dedupes some), so use the reported total.
      if (data.length === 0 || offset + PAGE_LIMIT >= total) {
        covered.push({ ...s, count: total });
        break;
      }
      offset += PAGE_LIMIT;
    }
  }
  return { complete: true, slices: covered };
}
