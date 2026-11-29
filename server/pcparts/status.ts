import { catalogChangedAt, catalogVersion, config, dbFileInfo, marketDay, SUBCAT_BY_SLUG, type DB } from "./index";
import { CATALOG_SETTLE_MS, JEV_SUBCATS, spentToday } from "./classify";
import { formatBytes, formatDuration, probableSales } from "./log";
import { nextSweepAt } from "./schedule";

export type SweepRow = {
  id: number;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  requests: number;
  offersSeen: number;
  newCount: number;
  changedCount: number;
  soldCount: number;
  stats: string;
  error: string | null;
};

export type SweepProgress = {
  /** Slices fully paged so far, summed over subcategories. */
  slicesDone: number;
  slicesTotal: number;
  offersExpected: number;
  pct: number;
  /** Remaining time at the rate observed so far, null until one slice is done. */
  etaMs: number | null;
};

export type StatusSnapshot = {
  at: string;
  db: ReturnType<typeof dbFileInfo>;
  listings: { total: number; active: number; sold: number; expired: number; reposted: number; gone: number; other: number };
  subcats: { slug: string; name: string; active: number; sold: number }[];
  classify: { pending: number; classified: number; needReview: number; withPhotos: number; withoutProduct: number };
  jev: { day: string; spent: number; cap: number; calls: number; failed: number; avgCost: number | null };
  sweep: {
    last: (SweepRow & { durationMs: number | null; agoMs: number | null }) | null;
    running: (SweepRow & { elapsedMs: number; progress: SweepProgress }) | null;
    recent: (SweepRow & { durationMs: number | null })[];
    nextAt: number | null;
    nextInMs: number | null;
  };
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Sum the per-subcategory slice counters a sweep persists while it runs. */
export function sweepProgress(statsJson: string, elapsedMs: number): SweepProgress {
  let slices = 0;
  let covered = 0;
  let expected = 0;
  try {
    const stats = JSON.parse(statsJson || "{}") as Record<string, { slices?: number; covered?: number; expected?: number }>;
    for (const s of Object.values(stats)) {
      slices += s.slices ?? 0;
      covered += s.covered ?? 0;
      expected += s.expected ?? 0;
    }
  } catch {
    /* a half-written row: no progress to show */
  }
  const pct = slices ? covered / slices : 0;
  const etaMs = covered > 0 && slices > covered && elapsedMs > 0 ? (elapsedMs / covered) * (slices - covered) : null;
  return { slicesDone: covered, slicesTotal: slices, offersExpected: expected, pct, etaMs };
}

/**
 * Cheap count of listings waiting for Jev, so `bun run status` doesn't load the pending rows
 * themselves (that is thousands of full listings including raw JSON). Mirrors the predicate in
 * classify.ts; `status` and the classifier agree (there is a test for that).
 */
export function pendingCount(db: DB): number {
  if (!JEV_SUBCATS.length) return 0;
  const settled = Date.now() - catalogChangedAt() > CATALOG_SETTLE_MS;
  const ver = settled ? catalogVersion() : null;
  const placeholders = JEV_SUBCATS.map(() => "?").join(",");
  const row = db.$client
    .query<{ n: number }, (string | number | null)[]>(`
      SELECT COUNT(*) n FROM listings l
      LEFT JOIN classifications c ON c.listing_id = l.id AND c.is_current = 1
      LEFT JOIN corrections r ON r.listing_id = l.id
      -- the classifier asks the same question per listing; aggregating once is ~30% cheaper here
      LEFT JOIN (SELECT listing_id, COUNT(*) n FROM jev_calls
                 WHERE ok = 0 AND at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day') GROUP BY listing_id) j
        ON j.listing_id = l.id
      WHERE l.status = 'active' AND l.subcat IN (${placeholders})
        AND l.price_value > 1 AND l.price_type NOT IN ('exchange', 'free')
        AND (? = 0 OR l.olx_state IS NULL OR l.olx_state != 'damaged')
        AND (
          c.id IS NULL
          OR c.content_hash != l.content_hash
          OR (? IS NOT NULL AND c.catalog_version != ? AND l.subcat IN ('gpu','cpu') AND r.product_key IS NULL
              AND (c.product_key IS NULL OR c.product_conf < ?)
              AND COALESCE(c.not_sale_prob, 0) < ? AND COALESCE(c.bundle_prob, 0) < ?)
        )
        AND COALESCE(j.n, 0) < 3`)
    .get(
      ...JEV_SUBCATS,
      config.jevSkipDamaged ? 1 : 0,
      ver,
      ver,
      config.confThreshold,
      config.excludeProb,
      config.excludeProb,
    );
  return row?.n ?? 0;
}

/** Everything `bun run status` shows, as data (so `--json` and monitoring get the same numbers). */
export function collectStatus(db: DB, opts: { now?: number; dbPath?: string } = {}): StatusSnapshot {
  const now = opts.now ?? Date.now();
  const q = <T>(sql: string, ...p: (string | number | null)[]) => db.$client.query<T, (string | number | null)[]>(sql).all(...p);

  const counts = q<{ subcat: string; status: string; n: number }>("SELECT subcat, status, COUNT(*) n FROM listings GROUP BY subcat, status");
  const listings = { total: 0, active: 0, sold: 0, expired: 0, reposted: 0, gone: 0, other: 0 };
  const bySub = new Map<string, { active: number; sold: number }>();
  for (const c of counts) {
    listings.total += c.n;
    if (c.status === "active") listings.active += c.n;
    else if (c.status === "sold") listings.sold += c.n;
    // Not sales: OLX's own expiry and a re-list from the same seller (see crawler.markMissing).
    else if (c.status === "expired") listings.expired += c.n;
    else if (c.status === "reposted") listings.reposted += c.n;
    else if (c.status === "gone") listings.gone += c.n;
    else listings.other += c.n;
    const s = bySub.get(c.subcat) ?? { active: 0, sold: 0 };
    if (c.status === "active") s.active += c.n;
    if (c.status === "sold") s.sold += c.n;
    bySub.set(c.subcat, s);
  }

  const cls = db.$client
    .query<{ classified: number; review: number; photos: number; noProduct: number }, []>(
      `SELECT COUNT(*) classified, COALESCE(SUM(needs_review),0) review, COALESCE(SUM(used_photos),0) photos,
              COALESCE(SUM(c.product_key IS NULL),0) noProduct
       FROM classifications c JOIN listings l ON l.id = c.listing_id AND l.status = 'active'
       LEFT JOIN corrections r ON r.listing_id = c.listing_id
       WHERE c.is_current = 1 AND r.listing_id IS NULL`,
    )
    .get();

  const day = marketDay();
  const jev = db.$client
    .query<{ calls: number; failed: number; cost: number }, [string]>(
      "SELECT COUNT(*) calls, COALESCE(SUM(ok = 0),0) failed, COALESCE(SUM(cost),0) cost FROM jev_calls WHERE day = ?",
    )
    .get(day);

  const sweepRows = q<SweepRow>(
    `SELECT id, status, started_at AS startedAt, finished_at AS finishedAt, requests, offers_seen AS offersSeen,
            new_count AS newCount, changed_count AS changedCount, sold_count AS soldCount, stats, error
     FROM sweeps ORDER BY id DESC LIMIT 5`,
  );
  const withDuration = sweepRows.map((s) => ({
    ...s,
    durationMs: s.finishedAt ? Math.max(0, Date.parse(s.finishedAt) - Date.parse(s.startedAt)) : null,
  }));
  const [first] = withDuration;
  const last = first && first.status !== "running" ? { ...first, agoMs: first.finishedAt ? Math.max(0, now - Date.parse(first.finishedAt)) : null } : null;
  const runningRow = withDuration.find((s) => s.status === "running") ?? null;
  const running = runningRow
    ? { ...runningRow, elapsedMs: Math.max(0, now - Date.parse(runningRow.startedAt)), progress: sweepProgress(runningRow.stats, Math.max(0, now - Date.parse(runningRow.startedAt))) }
    : null;

  // The scheduler spaces sweeps from the start of the previous attempt, whatever its outcome.
  const lastAttempt = sweepRows[0] ? { startedAt: Date.parse(sweepRows[0].startedAt), status: sweepRows[0].status } : null;
  const nextAt = running ? null : nextSweepAt(lastAttempt, { intervalHours: config.sweepIntervalHours, now });

  const spent = spentToday(db, day);
  return {
    at: new Date(now).toISOString(),
    db: dbFileInfo(db, opts.dbPath),
    listings,
    subcats: [...bySub]
      .map(([slug, v]) => ({ slug, name: SUBCAT_BY_SLUG.get(slug)?.name ?? slug, active: v.active, sold: v.sold }))
      .sort((a, b) => b.active - a.active),
    classify: {
      pending: pendingCount(db),
      classified: cls?.classified ?? 0,
      needReview: cls?.review ?? 0,
      withPhotos: cls?.photos ?? 0,
      withoutProduct: cls?.noProduct ?? 0,
    },
    jev: { day, spent, cap: config.jevDailyCapUsd, calls: jev?.calls ?? 0, failed: jev?.failed ?? 0, avgCost: jev && jev.calls ? jev.cost / jev.calls : null },
    sweep: {
      last,
      running,
      recent: withDuration.slice(0, 5),
      nextAt,
      nextInMs: nextAt === null ? null : Math.max(0, nextAt - now),
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering

const num = (n: number) => n.toLocaleString("en-US");
const pct = (n: number, d: number) => (d > 0 ? `${round1((n / d) * 100)}%` : "–");

/** `[####------] 41.2%` */
export function bar(part: number, whole: number, width = 12): string {
  if (!(whole > 0)) return `[${"-".repeat(width)}]`;
  const filled = Math.max(0, Math.min(width, Math.round((part / whole) * width)));
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

const utcStamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function ago(ms: number | null): string {
  return ms === null ? "?" : ms < 1_000 ? "just now" : `${formatDuration(ms)} ago`;
}

/** Human-readable multi-line report. Kept separate from collectStatus so it is easy to test. */
export function formatStatus(s: StatusSnapshot): string {
  const lines: string[] = [];
  const row = (label: string, value: string) => lines.push(`${label.padEnd(11)}${value}`);

  lines.push(`olxdemon status · ${s.at.replace("T", " ").slice(0, 16)} UTC`);
  lines.push("");

  const file = s.db;
  row(
    "database",
    `${file.path} · ${formatBytes(file.bytes)}${file.walBytes ? ` (+${formatBytes(file.walBytes)} wal)` : ""} · ${file.journalMode.toUpperCase()}` +
      ` · cache ${formatBytes(file.cacheKb * 1024)} · mmap ${file.mmapBytes ? formatBytes(file.mmapBytes) : "off"}`,
  );
  row("", `${num(file.pageCount)} pages × ${formatBytes(file.pageSize)} · ${num(file.freePages)} free`);

  const l = s.listings;
  row(
    "listings",
    `${num(l.total)} tracked · ${num(l.active)} active (${pct(l.active, l.total)}) · ${probableSales(l.sold)} · ` +
      `${num(l.expired)} expired · ${num(l.reposted)} reposted · ${num(l.gone)} gone`,
  );
  const top = s.subcats.filter((c) => c.active > 0).slice(0, 5);
  if (top.length) row("", top.map((c) => `${c.slug} ${num(c.active)}${c.sold ? ` (${probableSales(c.sold)})` : ""}`).join(" · "));

  const c = s.classify;
  row(
    "classify",
    `${num(c.pending)} pending · ${num(c.classified)} classified (${pct(c.classified, l.active)} of active) · ${num(c.needReview)} need review`,
  );
  row("", `${num(c.withPhotos)} used photos · ${num(c.withoutProduct)} without a product`);

  const j = s.jev;
  const barText = j.cap > 0 ? ` ${bar(j.spent, j.cap)} ${pct(j.spent, j.cap)}` : "";
  row(
    "jev today",
    `$${j.spent.toFixed(4)} / $${j.cap}${barText} · ${num(j.calls)} calls · ${num(j.failed)} failed` +
      (j.avgCost !== null ? ` · $${j.avgCost.toFixed(4)}/call` : ""),
  );

  if (s.sweep.running) {
    const r = s.sweep.running;
    const p = r.progress;
    row(
      "sweep",
      `#${r.id} running for ${formatDuration(r.elapsedMs)} · slices ${num(p.slicesDone)}/${num(p.slicesTotal)} (${pct(p.slicesDone, p.slicesTotal)})` +
        (p.etaMs !== null ? ` · eta ${formatDuration(p.etaMs)}` : "") +
        ` · ${num(r.requests)} requests, ${num(r.offersSeen)} offers so far`,
    );
  } else if (s.sweep.last) {
    const sw = s.sweep.last;
    row(
      "last sweep",
      `#${sw.id} ${sw.status} · finished ${ago(sw.agoMs)} · took ${sw.durationMs !== null ? formatDuration(sw.durationMs) : "?"}` +
        ` · ${num(sw.offersSeen)} seen · ${num(sw.newCount)} new · ${num(sw.changedCount)} changed · ${probableSales(sw.soldCount)} · ${num(sw.requests)} requests`,
    );
    if (!s.sweep.running && s.sweep.nextAt !== null) {
      const due = s.sweep.nextInMs ?? 0;
      row("next sweep", due <= 0 ? "due now" : `in ${formatDuration(due)} (${utcStamp(s.sweep.nextAt)})`);
    }
  } else {
    row("sweeps", "none yet — run `bun run sweep`");
  }

  // A short history makes it obvious when sweeps are taking longer or failing.
  const history = s.sweep.recent.filter((r) => r.status !== "running").slice(0, 5);
  if (history.length > 1) {
    row("history", history.map((h) => `#${h.id} ${h.status} ${h.durationMs !== null ? formatDuration(h.durationMs) : "?"}`).join(" · "));
  }
  if (s.sweep.last?.error) row("", `last error: ${s.sweep.last.error.slice(0, 200)}`);
  return lines.join("\n");
}

/** Print the status report (or the JSON snapshot) and return it for callers that need numbers. */
export function printStatus(db: DB, opts: { json?: boolean; now?: number; dbPath?: string } = {}): StatusSnapshot {
  const snapshot = collectStatus(db, opts);
  if (opts.json) console.log(JSON.stringify(snapshot, null, 2));
  else console.log(formatStatus(snapshot));
  return snapshot;
}
