import {
  addMarketDays,
  bumpEpoch,
  COND_GROUP_SQL,
  config,
  groupQuantiles,
  isoNow,
  marketDay,
  marketDayRange,
  marketWindow,
  type DB,
} from "./index";

/**
 * Days-on-market distributions are long-tailed by nature (a relisted item can sit for months), so
 * they get a much looser fence than prices: only listings that are out by more than k = 3 IQRs in
 * log space are cut. Prices use config.statsTrimK (1.5, i.e. Tukey's fence).
 */
const DOM_TRIM_K = 3;

/**
 * Days before today whose sold side is re-derived on every run. A listing marked sold and then
 * seen again is only "un-sold" by the next sweep or two, so re-deriving two days is enough to make
 * the sell-through history self-healing; older days are left exactly as they were recorded.
 */
export const SOLD_HEAL_DAYS = 2;

/**
 * Days before today whose new-listing counts (new_n) are re-derived on every run from each
 * listing's publication time, the rule today's row uses. main's worker counted first sightings,
 * so every day it wrote kept that count: its first sweep's day showed the whole catalogue as new
 * (new_n == active_n, ~54k against ~800 a day). The Supply chart shows 21 days and /api/v1 serves
 * the stored history, so 30 days heals every day that is still in view. Only rows a day already
 * has are rewritten. A listing counts on the day it was posted whatever happened to it since
 * (active, a probable sale, reposted, expired or gone), so once healed a day's count moves only
 * when a listing's labels do (a correction, Jev's answer), never because a listing left.
 */
export const NEW_HEAL_DAYS = 30;

/** Percentiles are not published below this many observations. */
const askMinN = () => Math.max(1, config.statsMinN);
const soldMinN = () => Math.max(1, config.statsMinN);

type Row = {
  subcat: string;
  status: string;
  product_key: string | null;
  cond_group: string;
  excluded: number;
  unit_price: number | null;
  days_on_market: number | null;
  is_new: number;
  /** 1 when the ad itself was published after the crawler started watching (the observed cohort). */
  cohort: number;
  sold_today: number;
  /** Julian day of the publication time (created_time, else first_seen_at). */
  created_jd: number | null;
  /** 0 for a sale older than the price window, read only for the new-listing heal. */
  in_window: number;
};

type Bucket = { subcat: string; ask: number[]; sold: number[]; dom: number[]; newN: number };

type ProductRow = {
  productKey: string;
  condGroup: string;
  subcat: string;
  activeN: number;
  newN: number;
  soldN: number;
  askP25: number | null;
  askMedian: number | null;
  askP75: number | null;
  soldMedian: number | null;
  medianDaysOnMarket: number | null;
  /** Post-trim sample sizes behind the quartiles (activeN / soldN count every listing). */
  askKeptN: number;
  soldKeptN: number;
};

type SubcatRow = { subcat: string; activeN: number; newN: number; soldN: number; medianDaysOnMarket: number | null };

type BaselineRow = {
  productKey: string;
  condGroup: string;
  subcat: string;
  windowDays: number;
  askN: number;
  askP25: number | null;
  askMedian: number | null;
  askP75: number | null;
  soldN: number;
  soldP25: number | null;
  soldMedian: number | null;
  soldP75: number | null;
  medianDaysToSell: number | null;
  askKeptN: number;
  soldKeptN: number;
};

export type StatsResult = {
  day: string;
  /** [firstDay, lastDay] of the sold-price window that feeds the baselines. */
  window: string;
  products: number;
  baselines: number;
  subcats: number;
  /** Rows actually written; 0 on a re-run over unchanged data. */
  written: { productDaily: number; subcatDaily: number; baselines: number };
  /** Outlier trimming over the 30-day baselines sample: groups touched and observations cut. */
  trimmed: { groups: number; values: number };
  /**
   * Correction of the sold side of the previous days. `unattributed` counts sales that would
   * belong to a (day, product) row that no longer exists and is therefore not re-inserted: the
   * supply and asking prices of a past day cannot be reconstructed from today's state.
   */
  healed: {
    days: string[];
    productDaily: number;
    subcatDaily: number;
    unattributed: number;
    /** Past days whose new_n was re-derived (NEW_HEAL_DAYS), and the rows whose new_n it changed. */
    newDays: number;
    newProductDaily: number;
    newSubcatDaily: number;
  };
  /**
   * Start of the first sweep that covered a subcategory completely. Only ads created after it give
   * an unbiased time-to-sell (see `domValue`); null on a database without a finished sweep.
   */
  cohortFrom: string | null;
  /**
   * The data epoch after this run; null when it wrote nothing. stats_version / stats_at move with it
   * only when a published figure changed, not when a run merely filled in the post-trim counts of
   * rows written before migration 0004.
   */
  epoch: number | null;
};

export type StatsOptions = {
  /** Days before today to re-derive the sold side for. Default SOLD_HEAL_DAYS, 0 disables. */
  healDays?: number;
  /** Days before today to re-derive new_n for. Default NEW_HEAL_DAYS, 0 disables. */
  newHealDays?: number;
};

const key = (productKey: string, condGroup: string) => `${productKey}|${condGroup}`;

/**
 * When the crawler started watching the market: the start of the first sweep that paged a
 * subcategory to the end (`status` ok/partial, non-empty coverage). A failed or empty sweep says
 * nothing about the market, and a resumed sweep keeps the id of the run it continues.
 *
 * Everything created before this instant was on the market — possibly for years, possibly already
 * half sold — before we saw it once, so its "days on market" is left-truncated: the market's fast
 * sellers are simply not in our data, and the survivors are. 73 % of the snapshot's listings were
 * already older than 30 days when first seen, so including them makes every time-to-sell figure
 * several times too long. Time-to-sell samples therefore only use ads created after this instant;
 * see `domValue`.
 */
export function observationStart(sqlite: DB["$client"]): string | null {
  const row = sqlite
    .query<{ started_at: string }, []>(
      `SELECT started_at FROM sweeps
        WHERE status IN ('ok', 'partial') AND coverage IS NOT NULL AND length(coverage) > 2
        ORDER BY started_at LIMIT 1`,
    )
    .get();
  return row?.started_at ?? null;
}

/**
 * Recompute today's product/subcat snapshots and the rolling baselines.
 *
 * Idempotent per market day: rows whose numbers did not change are left untouched (so the
 * daemon's periodic refresh costs nothing when nothing moved) and vanished combinations are
 * deleted, so a re-run always ends with exactly today's snapshot.
 *
 * Both price samples and the sold window are day-aligned (Europe/Warsaw), never "now - 30 * 24h":
 * two runs on the same market day see the same window.
 */
export function computeStats(db: DB, now = new Date(), opts: StatsOptions = {}): StatsResult {
  const day = marketDay(now);
  const today = marketDayRange(day);
  const window = marketWindow(day, config.statsWindowDays);
  const sqlite = db.$client;
  // Off by a huge margin when no sweep has finished yet (an empty database, a test), which simply
  // disables the cohort filter instead of dropping every observation.
  const cohortFrom = observationStart(sqlite);
  const cohortCut = cohortFrom ?? "1970-01-01T00:00:00.000Z";
  const healDays = Math.max(0, Math.floor(opts.healDays ?? SOLD_HEAL_DAYS));
  const newHealDays = Math.max(0, Math.floor(opts.newHealDays ?? NEW_HEAL_DAYS));
  // The past days whose new_n is re-derived, oldest first, and their boundaries (plus today's start)
  // as julian days computed by SQLite, the way is_new compares them.
  const newDays: string[] = [];
  for (let back = newHealDays; back >= 1; back--) newDays.push(addMarketDays(day, -back));
  const julian = sqlite.query<{ j: number }, [string]>("SELECT julianday(?) AS j");
  const newBounds = [...newDays.map((d) => marketDayRange(d).from), today.from].map((iso) => julian.get(iso)!.j);
  // Sales older than the price window are read only for that: a listing published on a healed day
  // that sold later sold after that day began.
  const soldFrom = newDays.length && marketDayRange(newDays[0]!).from < window.from ? marketDayRange(newDays[0]!).from : window.from;
  // Listings that left without a sale (reposted, expired, gone) are read only for new_n too. One
  // published on a counted day (a healed day or today) was last seen after it was published, so
  // last_seen_at narrows them through its index; a day of slack covers clocks that disagree.
  const leftFrom = new Date(Date.parse(newDays.length ? marketDayRange(newDays[0]!).from : today.from) - 86400_000).toISOString();

  // One query, one pass. SQL classifies day membership by converting the ad's own publication time
  // (`created_time`, OLX writes it with a +01:00 offset, so string comparison is not safe) to a
  // julian day once per row and comparing it with the precomputed UTC boundaries:
  //  - is_new: the ad was *published* during this market day. Counting `first_seen_at` instead made
  //    the whole cold-start catalogue "new" on day one (new_n == active_n); an ad we merely
  //    discovered late is not new supply.
  //  - cohort: published after the crawler started watching, so its age is fully observed.
  //  - sold_today: the sale was recorded today.
  //  - in_window: active, or sold inside the price window. The rest (older sales, listings that
  //    left without a sale) only feeds new_n.
  const rowIter = sqlite
    .query<Row, [string, string, string, string, string, string, string, string]>(
      `SELECT subcat, status, product_key, excluded, unit_price, days_on_market, cond_group, created_jd,
              (created_jd >= julianday(?) AND created_jd < julianday(?)) AS is_new,
              (created_jd >= julianday(?)) AS cohort,
              (sold_at >= ? AND sold_at < ?) AS sold_today,
              (status = 'active' OR (status = 'sold' AND sold_at >= ?)) AS in_window
       FROM (
         SELECT l.subcat, l.status, l.product_key, l.excluded, l.unit_price, l.days_on_market, l.sold_at,
                (${COND_GROUP_SQL}) AS cond_group,
                julianday(COALESCE(l.created_time, l.first_seen_at)) AS created_jd
         FROM listing_effective l
         WHERE l.status = 'active' OR (l.status = 'sold' AND l.sold_at >= ?)
            OR (l.status IN ('reposted', 'expired', 'gone') AND l.last_seen_at >= ?)
       )`,
    )
    .iterate(today.from, today.to, cohortCut, today.from, today.to, window.from, soldFrom, leftFrom);

  const todayBuckets = new Map<string, Bucket>();
  const windowBuckets = new Map<string, Bucket>();
  const subcats = new Map<string, { active: number; newN: number; soldN: number; dom: number[] }>();
  let trimmedGroups = 0;
  let trimmedValues = 0;

  const bucket = (m: Map<string, Bucket>, k: string, subcat: string) => {
    let b = m.get(k);
    if (!b) m.set(k, (b = { subcat, ask: [], sold: [], dom: [], newN: 0 }));
    return b;
  };

  /**
   * Days on market for a time-to-sell sample, or null when the observation must be dropped.
   *
   * Rule: only ads published after the crawler started watching the market enter a
   * days-on-market / time-to-sell sample. For everything older we never saw the beginning of its
   * life, so its age is a lower bound that grows with the age of the database — the classic
   * left-truncation that made the medians meaningless (73 % of listings were already > 30 days old
   * when first seen). The cohort costs us the first weeks of sales data but every number in it is
   * a real, fully observed duration: ad published, then seen, then gone.
   */
  const domValue = (r: Row): number | null =>
    r.cohort === 1 && r.days_on_market !== null && r.days_on_market >= 0 ? r.days_on_market : null;

  // New listings per past day, by subcategory and by product (same filters as today's newN).
  const pastNewSubcat = newDays.map(() => new Map<string, number>());
  const pastNewProduct = newDays.map(() => new Map<string, number>());
  const pastDayOf = (jd: number | null): number => {
    if (jd === null || !(jd >= newBounds[0]!) || !(jd < newBounds[newBounds.length - 1]!)) return -1;
    let lo = 0;
    let hi = newDays.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (jd >= newBounds[mid]!) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const subcatOf = (subcat: string) => {
    let s = subcats.get(subcat);
    if (!s) subcats.set(subcat, (s = { active: 0, newN: 0, soldN: 0, dom: [] }));
    return s;
  };

  for (const r of rowIter) {
    // new_n, today's and the healed days': every listing published that day, whatever its status now.
    const priced = !!r.product_key && !r.excluded && r.unit_price !== null && r.unit_price > 0;
    const past = newDays.length ? pastDayOf(r.created_jd) : -1;
    if (past >= 0) {
      const bySubcat = pastNewSubcat[past]!;
      bySubcat.set(r.subcat, (bySubcat.get(r.subcat) ?? 0) + 1);
      if (priced) {
        const byProduct = pastNewProduct[past]!;
        for (const g of r.cond_group === "all" ? ["all"] : [r.cond_group, "all"]) byProduct.set(key(r.product_key!, g), (byProduct.get(key(r.product_key!, g)) ?? 0) + 1);
      }
    }
    if (r.is_new === 1) {
      subcatOf(r.subcat).newN++;
      if (priced) for (const g of r.cond_group === "all" ? ["all"] : [r.cond_group, "all"]) bucket(todayBuckets, key(r.product_key!, g), r.subcat).newN++;
    }
    if (r.in_window !== 1) continue;
    const soldToday = r.sold_today === 1;
    const dom = domValue(r);
    const s = subcatOf(r.subcat);
    if (r.status === "active") s.active++;
    if (soldToday) {
      s.soldN++;
      if (dom !== null) s.dom.push(dom);
    }

    const price = r.unit_price;
    if (!r.product_key || r.excluded || price === null || !(price > 0)) continue;
    const groups = r.cond_group === "all" ? ["all"] : [r.cond_group, "all"];
    for (const g of groups) {
      const k = key(r.product_key, g);
      const t = bucket(todayBuckets, k, r.subcat);
      const w = bucket(windowBuckets, k, r.subcat);
      if (r.status === "active") {
        t.ask.push(price);
        w.ask.push(price);
      } else {
        w.sold.push(price);
        if (dom !== null) w.dom.push(dom);
        if (soldToday) {
          t.sold.push(price);
          if (dom !== null) t.dom.push(dom);
        }
      }
    }
  }

  const trimK = config.statsTrimK;
  // Ask/sold percentiles: Tukey fences on log prices, one sort per group. `count` is set for the
  // baselines pass only, so the reported trim figures describe one sample, not both. `keptN` is the
  // sample the quartiles come from, stored next to them (ask_kept_n / sold_kept_n).
  const askStats = (ask: number[], count = false) => {
    const r = groupQuantiles(ask, [0.25, 0.5, 0.75], { k: trimK, minN: askMinN() });
    if (count && r.n > 0 && r.keptN < r.n) {
      trimmedGroups++;
      trimmedValues += r.n - r.keptN;
    }
    return r;
  };
  const soldStats = (sold: number[]) => groupQuantiles(sold, [0.25, 0.5, 0.75], { k: trimK, minN: soldMinN() });
  // Days on market: same idea, but a single (wider-fenced) median; a lone observation is still a
  // fact, so minN stays at 1 here.
  const domMedian = (dom: number[]) => groupQuantiles(dom, [0.5], { k: DOM_TRIM_K, minN: 1 }).q[0] ?? null;

  const computedAt = isoNow();
  const {
    insertProductDaily,
    deleteProductDaily,
    insertSubcatDaily,
    deleteSubcatDaily,
    upsertBaseline,
    deleteBaseline,
    updateProductSold,
    updateSubcatSold,
    updateProductNew,
    updateSubcatNew,
  } = statements(db);
  const productRows: ProductRow[] = [];
  for (const [k, b] of todayBuckets) {
    if (!b.ask.length && !b.sold.length && !b.newN) continue;
    const [productKey, cg] = k.split("|") as [string, string];
    const ask = askStats(b.ask);
    const sold = soldStats(b.sold);
    productRows.push({
      productKey,
      condGroup: cg,
      subcat: b.subcat,
      activeN: b.ask.length,
      newN: b.newN,
      soldN: b.sold.length,
      askP25: ask.q[0] ?? null,
      askMedian: ask.q[1] ?? null,
      askP75: ask.q[2] ?? null,
      soldMedian: sold.q[1] ?? null,
      medianDaysOnMarket: domMedian(b.dom),
      askKeptN: ask.keptN,
      soldKeptN: sold.keptN,
    });
  }

  const subcatRows: SubcatRow[] = [...subcats].map(([subcat, s]) => ({
    subcat,
    activeN: s.active,
    newN: s.newN,
    soldN: s.soldN,
    medianDaysOnMarket: domMedian(s.dom),
  }));

  const baselineRows: BaselineRow[] = [];
  for (const [k, b] of windowBuckets) {
    const [productKey, cg] = k.split("|") as [string, string];
    const ask = askStats(b.ask, true);
    const sold = soldStats(b.sold);
    baselineRows.push({
      productKey,
      condGroup: cg,
      subcat: b.subcat,
      windowDays: config.statsWindowDays,
      askN: b.ask.length,
      askP25: ask.q[0] ?? null,
      askMedian: ask.q[1] ?? null,
      askP75: ask.q[2] ?? null,
      soldN: b.sold.length,
      soldP25: sold.q[0] ?? null,
      soldMedian: sold.q[1] ?? null,
      soldP75: sold.q[2] ?? null,
      medianDaysToSell: domMedian(b.dom),
      askKeptN: ask.keptN,
      soldKeptN: sold.keptN,
    });
  }

  // One IMMEDIATE transaction, prepared statements, and only rows that actually changed.
  const healed = { days: [] as string[], productDaily: 0, subcatDaily: 0, unattributed: 0, newDays: newDays.length, newProductDaily: 0, newSubcatDaily: 0 };
  let epoch: number | null = null;
  const written = sqlite.transaction(() => {
    let productWrites = 0;
    let subcatWrites = 0;
    let baselineWrites = 0;
    // Writes that only filled in the post-trim counts (rows from before migration 0004): data, so
    // the epoch moves, but the published figures are as old as they were. `keptOnly` rows are also
    // in productWrites / baselineWrites (rows written); `keptPast` ones are past days' sold counts.
    let keptOnly = 0;
    let keptPast = 0;

    // --- product_daily (today) ------------------------------------------------
    const existingProduct = new Map<string, Record<string, unknown>>();
    for (const r of sqlite.query<Record<string, unknown>, [string]>("SELECT * FROM product_daily WHERE day = ?").all(day)) {
      existingProduct.set(key(r.product_key as string, r.cond_group as string), r);
    }
    for (const r of productRows) {
      const prev = existingProduct.get(key(r.productKey, r.condGroup));
      if (prev && sameValues(prev, r, PRODUCT_DAILY_COLUMNS)) {
        if (sameValues(prev, r, KEPT_COLUMNS)) {
          existingProduct.delete(key(r.productKey, r.condGroup));
          continue;
        }
        keptOnly++;
      }
      insertProductDaily.run(day, r.productKey, r.condGroup, r.subcat, r.activeN, r.newN, r.soldN, r.askP25, r.askMedian, r.askP75, r.soldMedian, r.medianDaysOnMarket, r.askKeptN, r.soldKeptN);
      existingProduct.delete(key(r.productKey, r.condGroup));
      productWrites++;
    }
    // Whatever is left over in the map no longer exists in today's snapshot.
    for (const k of existingProduct.keys()) {
      const [productKey, cg] = k.split("|") as [string, string];
      deleteProductDaily.run(day, productKey, cg);
      productWrites++;
    }

    // --- subcat_daily (today) -------------------------------------------------
    const existingSubcat = new Map<string, Record<string, unknown>>();
    for (const r of sqlite.query<Record<string, unknown>, [string]>("SELECT * FROM subcat_daily WHERE day = ?").all(day)) {
      existingSubcat.set(r.subcat as string, r);
    }
    for (const r of subcatRows) {
      const prev = existingSubcat.get(r.subcat);
      existingSubcat.delete(r.subcat);
      if (prev && sameValues(prev, r, SUBCAT_DAILY_COLUMNS)) continue;
      insertSubcatDaily.run(day, r.subcat, r.activeN, r.newN, r.soldN, r.medianDaysOnMarket);
      subcatWrites++;
    }
    for (const subcat of existingSubcat.keys()) {
      deleteSubcatDaily.run(day, subcat);
      subcatWrites++;
    }

    // --- the sold side of the previous days (self-healing) ---------------------
    // Each day's snapshot used to be written once and never revisited, so a listing that was
    // called sold and then appeared again kept its sale in that day's sell-through for ever
    // (the current-state numbers self-heal in the crawler, the time series did not). Only the
    // sold columns can be re-derived from today's state — active supply and asking prices are a
    // point-in-time fact — so those are the only ones rewritten here.
    for (let back = 1; back <= healDays; back++) {
      const d = addMarketDays(day, -back);
      const range = marketDayRange(d);
      healed.days.push(d);
      const soldRows = sqlite
        .query<HealRow, [string, string, string]>(HEAL_SQL)
        .all(range.from, range.to, cohortCut);

      const byProduct = new Map<string, { subcat: string; prices: number[]; dom: number[] }>();
      const bySubcat = new Map<string, { soldN: number; dom: number[] }>();
      for (const r of soldRows) {
        const sub = bySubcat.get(r.subcat) ?? { soldN: 0, dom: [] };
        sub.soldN++;
        if (r.cohort === 1 && r.days_on_market !== null && r.days_on_market >= 0) sub.dom.push(r.days_on_market);
        bySubcat.set(r.subcat, sub);
        const price = r.unit_price;
        if (!r.product_key || r.excluded || price === null || !(price > 0)) continue;
        for (const g of r.cond_group === "all" ? ["all"] : [r.cond_group, "all"]) {
          const k = key(r.product_key, g);
          const agg = byProduct.get(k) ?? { subcat: r.subcat, prices: [], dom: [] };
          agg.prices.push(price);
          if (r.cohort === 1 && r.days_on_market !== null && r.days_on_market >= 0) agg.dom.push(r.days_on_market);
          byProduct.set(k, agg);
        }
      }

      // Walk the rows the day actually has: a day whose only sale was taken back must end up with
      // sold_n = 0, which is exactly why this is driven by the stored rows and not by the sales.
      const existingP = new Map<string, Record<string, unknown>>();
      for (const r of sqlite.query<Record<string, unknown>, [string]>("SELECT * FROM product_daily WHERE day = ?").all(d)) {
        existingP.set(key(r.product_key as string, r.cond_group as string), r);
      }
      for (const [k, prev] of existingP) {
        const agg = byProduct.get(k);
        const [productKey, cg] = k.split("|") as [string, string];
        const soldN = agg?.prices.length ?? 0;
        const sold = agg && agg.prices.length ? soldStats(agg.prices) : null;
        const soldMedian = sold?.q[1] ?? null;
        const soldKeptN = sold?.keptN ?? 0;
        const medianDom = domMedian(agg?.dom ?? []);
        if (sameSold(prev, soldN, soldMedian, medianDom)) {
          // A row from before 0004 (NULL) keeps "not recorded" until its sold side really moves.
          if (prev.sold_kept_n === null || prev.sold_kept_n === undefined || Number(prev.sold_kept_n) === soldKeptN) continue;
          keptPast++;
        } else healed.productDaily++;
        updateProductSold.run(soldN, soldMedian, medianDom, soldKeptN, d, productKey, cg);
      }
      for (const k of byProduct.keys()) {
        // A sale for a product that has no row that day: its supply and asking prices are unknown,
        // and inventing a row with no supply would be worse than leaving the day as recorded.
        if (!existingP.has(k)) healed.unattributed++;
      }

      const existingS = new Map<string, Record<string, unknown>>();
      for (const r of sqlite.query<Record<string, unknown>, [string]>("SELECT * FROM subcat_daily WHERE day = ?").all(d)) {
        existingS.set(r.subcat as string, r);
      }
      for (const [sc, prev] of existingS) {
        const agg = bySubcat.get(sc);
        const soldN = agg?.soldN ?? 0;
        const medianDom = domMedian(agg?.dom ?? []);
        if (sameSold(prev, soldN, undefined, medianDom)) continue;
        updateSubcatSold.run(soldN, medianDom, d, sc);
        healed.subcatDaily++;
      }
    }

    // --- new listings of the previous days (self-healing) -------------------
    // new_n of a past day, re-derived from publication time on the rows the day has: a day main's
    // worker wrote counted first sightings instead. Unchanged rows are not written.
    if (newDays.length) {
      const pastProductRows = sqlite
        .query<{ day: string; product_key: string; cond_group: string; new_n: number }, [string, string]>(
          "SELECT day, product_key, cond_group, new_n FROM product_daily WHERE day >= ? AND day <= ?",
        )
        .all(newDays[0]!, newDays[newDays.length - 1]!);
      const pastSubcatRows = sqlite
        .query<{ day: string; subcat: string; new_n: number }, [string, string]>("SELECT day, subcat, new_n FROM subcat_daily WHERE day >= ? AND day <= ?")
        .all(newDays[0]!, newDays[newDays.length - 1]!);
      const index = new Map(newDays.map((d, i) => [d, i]));
      for (const r of pastProductRows) {
        const i = index.get(r.day);
        if (i === undefined) continue;
        const n = pastNewProduct[i]!.get(key(r.product_key, r.cond_group)) ?? 0;
        if (Number(r.new_n) === n) continue;
        updateProductNew.run(n, r.day, r.product_key, r.cond_group);
        healed.newProductDaily++;
      }
      for (const r of pastSubcatRows) {
        const i = index.get(r.day);
        if (i === undefined) continue;
        const n = pastNewSubcat[i]!.get(r.subcat) ?? 0;
        if (Number(r.new_n) === n) continue;
        updateSubcatNew.run(n, r.day, r.subcat);
        healed.newSubcatDaily++;
      }
    }

    // --- baselines (rolling window) ------------------------------------------
    const existingBaseline = new Map<string, Record<string, unknown>>();
    for (const r of sqlite.query<Record<string, unknown>, []>("SELECT * FROM baselines").all()) {
      existingBaseline.set(key(r.product_key as string, r.cond_group as string), r);
    }
    for (const r of baselineRows) {
      const k = key(r.productKey, r.condGroup);
      const prev = existingBaseline.get(k);
      existingBaseline.delete(k);
      // Same numbers -> keep the old computed_at: the values really are that old. Rows from before
      // migration 0004 only lack the post-trim counts: those are filled in under the old timestamp.
      let at = computedAt;
      if (prev && prev.window_days === r.windowDays && sameValues(prev, r, BASELINE_COLUMNS)) {
        if (sameValues(prev, r, KEPT_COLUMNS)) continue;
        at = String(prev.computed_at);
        keptOnly++;
      }
      upsertBaseline.run(r.productKey, r.condGroup, r.subcat, r.windowDays, r.askN, r.askP25, r.askMedian, r.askP75, r.soldN, r.soldP25, r.soldMedian, r.soldP75, r.medianDaysToSell, at, r.askKeptN, r.soldKeptN);
      baselineWrites++;
    }
    for (const prev of existingBaseline.values()) {
      deleteBaseline.run(prev.product_key as string, prev.cond_group as string);
      baselineWrites++;
    }

    // Readers key their caches on the data epoch; stats_version / stats_at tell API clients that
    // the published figures moved. Only a run that wrote something moves the epoch, and only one
    // that changed a figure (not just a post-trim count) moves the stats stamp.
    const figures = productWrites + subcatWrites + baselineWrites - keptOnly + healed.productDaily + healed.subcatDaily + healed.newProductDaily + healed.newSubcatDaily;
    if (figures > 0) epoch = bumpEpoch(sqlite, { stats: true, at: computedAt }).epoch;
    else if (keptOnly + keptPast > 0) epoch = bumpEpoch(sqlite).epoch;
    return { productDaily: productWrites, subcatDaily: subcatWrites, baselines: baselineWrites };
  }).immediate();

  return {
    day,
    window: window.fromDay === window.toDay ? window.toDay : `${window.fromDay}..${window.toDay}`,
    products: productRows.length,
    baselines: baselineRows.length,
    subcats: subcatRows.length,
    written,
    trimmed: { groups: trimmedGroups, values: trimmedValues },
    healed,
    cohortFrom,
    epoch,
  };
}

/** A sale that belongs to a past market day, re-read from the listings' current state. */
type HealRow = {
  subcat: string;
  product_key: string | null;
  cond_group: string;
  excluded: number;
  unit_price: number | null;
  days_on_market: number | null;
  cohort: number;
};

/** Parameters: ?1 day start, ?2 day end (exclusive), ?3 cohort cut — numbered, so the order is explicit. */
const HEAL_SQL = `SELECT subcat, product_key, excluded, unit_price, days_on_market,
       (${COND_GROUP_SQL}) AS cond_group,
       (julianday(COALESCE(created_time, first_seen_at)) >= julianday(?3)) AS cohort
  FROM listing_effective
 WHERE status = 'sold' AND sold_at >= ?1 AND sold_at < ?2`;

/** True when a day's stored sold figures already match the re-derived ones (counts aside). */
function sameSold(existing: Record<string, unknown>, soldN: number, soldMedian: number | null | undefined, medianDom: number | null): boolean {
  const same = (a: unknown, b: unknown) => (a === null || a === undefined ? b === null || b === undefined : (b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) <= 1e-9));
  if (!same(existing.sold_n, soldN)) return false;
  if (soldMedian !== undefined && !same(existing.sold_median, soldMedian)) return false;
  return same(existing.median_days_on_market, medianDom);
}

/** Column lists used by the "did anything change?" comparison (key columns excluded). */
const PRODUCT_DAILY_COLUMNS = ["subcat", "active_n", "new_n", "sold_n", "ask_p25", "ask_median", "ask_p75", "sold_median", "median_days_on_market"] as const;
const SUBCAT_DAILY_COLUMNS = ["active_n", "new_n", "sold_n", "median_days_on_market"] as const;
const BASELINE_COLUMNS = ["subcat", "ask_n", "ask_p25", "ask_median", "ask_p75", "sold_n", "sold_p25", "sold_median", "sold_p75", "median_days_to_sell"] as const;
/** Bookkeeping next to the figures (product_daily and baselines): a change here alone does not make the figures newer. */
const KEPT_COLUMNS = ["ask_kept_n", "sold_kept_n"] as const;

type ColumnMap = { [k: string]: string | null; } & Record<string, unknown>;

/** True when every column in `columns` already holds the computed value. */
function sameValues(existing: Record<string, unknown>, computed: object, columns: readonly string[]): boolean {
  const src = computed as ColumnMap;
  for (const col of columns) {
    const want = src[camel(col)] ?? null;
    const have = existing[col] ?? null;
    if (typeof want === "number" || typeof have === "number") {
      if (want === null || have === null) {
        if (want !== have) return false;
        continue;
      }
      if (Math.abs(Number(want) - Number(have)) > 1e-9) return false;
    } else if (want !== have) return false;
  }
  return true;
}

/** snake_case column -> camelCase field of the computed row types. */
function camel(col: string): string {
  return col.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/*
 * Prepared statements. The hot path used to run ~4 000 freshly parsed drizzle INSERTs per
 * invocation; these are prepared once per process and reused inside the write transaction.
 */
const PREPARED = new WeakMap<DB, ReturnType<typeof prepare>>();

function prepare(db: DB) {
  const s = db.$client;
  return {
    insertProductDaily: s.prepare(
      `INSERT INTO product_daily (day, product_key, cond_group, subcat, active_n, new_n, sold_n, ask_p25, ask_median, ask_p75, sold_median, median_days_on_market, ask_kept_n, sold_kept_n)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, product_key, cond_group) DO UPDATE SET
         subcat = excluded.subcat, active_n = excluded.active_n, new_n = excluded.new_n, sold_n = excluded.sold_n,
         ask_p25 = excluded.ask_p25, ask_median = excluded.ask_median, ask_p75 = excluded.ask_p75,
         sold_median = excluded.sold_median, median_days_on_market = excluded.median_days_on_market,
         ask_kept_n = excluded.ask_kept_n, sold_kept_n = excluded.sold_kept_n`,
    ),
    deleteProductDaily: s.prepare("DELETE FROM product_daily WHERE day = ? AND product_key = ? AND cond_group = ?"),
    insertSubcatDaily: s.prepare(
      `INSERT INTO subcat_daily (day, subcat, active_n, new_n, sold_n, median_days_on_market) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, subcat) DO UPDATE SET
         active_n = excluded.active_n, new_n = excluded.new_n, sold_n = excluded.sold_n,
         median_days_on_market = excluded.median_days_on_market`,
    ),
    deleteSubcatDaily: s.prepare("DELETE FROM subcat_daily WHERE day = ? AND subcat = ?"),
    upsertBaseline: s.prepare(
      `INSERT INTO baselines (product_key, cond_group, subcat, window_days, ask_n, ask_p25, ask_median, ask_p75, sold_n, sold_p25, sold_median, sold_p75, median_days_to_sell, computed_at, ask_kept_n, sold_kept_n)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product_key, cond_group) DO UPDATE SET
         subcat = excluded.subcat, window_days = excluded.window_days, ask_n = excluded.ask_n,
         ask_p25 = excluded.ask_p25, ask_median = excluded.ask_median, ask_p75 = excluded.ask_p75,
         sold_n = excluded.sold_n, sold_p25 = excluded.sold_p25, sold_median = excluded.sold_median,
         sold_p75 = excluded.sold_p75, median_days_to_sell = excluded.median_days_to_sell, computed_at = excluded.computed_at,
         ask_kept_n = excluded.ask_kept_n, sold_kept_n = excluded.sold_kept_n`,
    ),
    deleteBaseline: s.prepare("DELETE FROM baselines WHERE product_key = ? AND cond_group = ?"),
    // Past days: the sold side only, on rows that already exist (see the heal loop above).
    updateProductSold: s.prepare(
      "UPDATE product_daily SET sold_n = ?, sold_median = ?, median_days_on_market = ?, sold_kept_n = ? WHERE day = ? AND product_key = ? AND cond_group = ?",
    ),
    updateSubcatSold: s.prepare("UPDATE subcat_daily SET sold_n = ?, median_days_on_market = ? WHERE day = ? AND subcat = ?"),
    // Past days: new_n only (see the new-listing heal).
    updateProductNew: s.prepare("UPDATE product_daily SET new_n = ? WHERE day = ? AND product_key = ? AND cond_group = ?"),
    updateSubcatNew: s.prepare("UPDATE subcat_daily SET new_n = ? WHERE day = ? AND subcat = ?"),
  };
}

function statements(db: DB) {
  let p = PREPARED.get(db);
  if (!p) PREPARED.set(db, (p = prepare(db)));
  return p;
}
