import { accessSync, constants, existsSync, statSync, statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PAYLOAD_KINDS_SQL, bumpEpoch, checkpointDb, type DB } from "./index";

/**
 * `bun run compact`: convert observations written before payloads were stored once.
 *
 * Older code copied the full offer JSON into every observation, so the latest payload observation
 * of a listing was a byte-for-byte duplicate of `listings.raw` (178 MiB on the snapshot). Under the
 * current representation (core observations.ts) that row keeps `raw = NULL` and resolves to
 * `listings.raw`; this rewrites old rows to it. Nothing else is touched:
 *  - only the latest payload observation (new / change / reappeared) of a listing is a candidate,
 *    and only when its bytes equal `listings.raw` exactly — every other payload stays as stored;
 *  - a latest observation whose bytes differ (old code rewrote `listings.raw` on every sweep, so
 *    18 649 of the snapshot's listings differ from it in volatile fields such as `user`) is left
 *    alone: it is history, not a duplicate.
 *
 * Crash-safe and resumable: listings are walked in id order, each batch is one IMMEDIATE
 * transaction that re-checks its candidates, and the conversion is idempotent — an interrupted run
 * is finished by running it again. Dry-run by default.
 */

export type CompactOptions = {
  /** Write. Without it the run only reports what it would do. */
  apply?: boolean;
  /** Listings walked per transaction (default 2 000: ~7 MB of payload compared, well under a second). */
  batchListings?: number;
  /** Stop after this many batches (tests: a run that crashes between two batches). */
  maxBatches?: number;
  onBatch?: (p: CompactProgress) => void;
};

export type CompactProgress = { batches: number; lastListingId: number; compacted: number; bytes: number };

export type CompactResult = {
  apply: boolean;
  /** Listings walked. */
  listings: number;
  /** Latest payload observations that duplicate `listings.raw` (would be / were set to NULL). */
  candidates: number;
  /** Their payload bytes (`octet_length`): what the rows shrink by. The file only shrinks on VACUUM. */
  bytes: number;
  /** Rows written (0 on a dry run). */
  compacted: number;
  /** Latest payload observations already stored once. */
  alreadyCompact: number;
  /** Latest payload observations whose bytes differ from `listings.raw`: kept as they are. */
  divergent: number;
  /** Listings without any payload observation (should not happen; reported, never touched). */
  withoutPayload: number;
  batches: number;
  /** False when `maxBatches` stopped the walk early. */
  complete: boolean;
  ms: number;
  /** The data epoch after the run, when it wrote something. */
  epoch: number | null;
};

type BatchRow = {
  listings: number;
  candidates: number | null;
  bytes: number | null;
  already: number | null;
  divergent: number | null;
  without: number | null;
};

/** The latest payload observation of listing alias `l`. */
const LATEST = `(SELECT MAX(x.id) FROM observations x WHERE x.listing_id = l.id AND x.kind IN ${PAYLOAD_KINDS_SQL})`;

const RANGE_SQL = `SELECT MAX(id) AS hi, COUNT(*) AS n FROM (SELECT id FROM listings WHERE id > ?1 ORDER BY id LIMIT ?2)`;

const CLASSIFY_SQL = `SELECT COUNT(*) AS listings,
       SUM(o.id IS NOT NULL AND o.raw IS NOT NULL AND o.raw = l.raw) AS candidates,
       SUM(CASE WHEN o.raw IS NOT NULL AND o.raw = l.raw THEN octet_length(o.raw) ELSE 0 END) AS bytes,
       SUM(o.id IS NOT NULL AND o.raw IS NULL) AS already,
       SUM(o.id IS NOT NULL AND o.raw IS NOT NULL AND (l.raw IS NULL OR o.raw <> l.raw)) AS divergent,
       SUM(o.id IS NULL) AS without
  FROM listings l
  LEFT JOIN observations o ON o.id = ${LATEST}
 WHERE l.id > ?1 AND l.id <= ?2`;

const APPLY_SQL = `UPDATE observations SET raw = NULL
 WHERE id IN (
   SELECT o.id FROM listings l JOIN observations o ON o.id = ${LATEST}
    WHERE l.id > ?1 AND l.id <= ?2 AND o.raw IS NOT NULL AND o.raw = l.raw
 )`;

export function compactObservations(db: DB, opts: CompactOptions = {}): CompactResult {
  const sqlite = db.$client;
  const apply = !!opts.apply;
  const batchListings = Math.max(1, Math.floor(opts.batchListings ?? 2000));
  const t0 = performance.now();
  const range = sqlite.query<{ hi: number | null; n: number }, [number, number]>(RANGE_SQL);
  const classify = sqlite.query<BatchRow, [number, number]>(CLASSIFY_SQL);
  const update = sqlite.query<unknown, [number, number]>(APPLY_SQL);
  const res: CompactResult = {
    apply,
    listings: 0,
    candidates: 0,
    bytes: 0,
    compacted: 0,
    alreadyCompact: 0,
    divergent: 0,
    withoutPayload: 0,
    batches: 0,
    complete: true,
    ms: 0,
    epoch: null,
  };

  const add = (r: BatchRow | null) => {
    if (!r) return;
    res.listings += r.listings;
    res.candidates += r.candidates ?? 0;
    res.bytes += r.bytes ?? 0;
    res.alreadyCompact += r.already ?? 0;
    res.divergent += r.divergent ?? 0;
    res.withoutPayload += r.without ?? 0;
  };

  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    if (opts.maxBatches !== undefined && res.batches >= opts.maxBatches) {
      res.complete = false;
      break;
    }
    const step = () => {
      const { hi, n } = range.get(after, batchListings) ?? { hi: null, n: 0 };
      if (hi === null || n === 0) return null;
      // Counted inside the same transaction as the write: what is reported is what was converted.
      const r = classify.get(after, hi);
      add(r);
      if (apply && (r?.candidates ?? 0) > 0) res.compacted += update.run(after, hi).changes;
      return hi;
    };
    const hi = apply ? sqlite.transaction(step).immediate() : step();
    if (hi === null) break;
    after = hi;
    res.batches++;
    opts.onBatch?.({ batches: res.batches, lastListingId: hi, compacted: res.compacted, bytes: res.bytes });
  }

  if (res.compacted > 0) {
    // Payloads read the same, but caches keyed on the epoch may hold row-level detail.
    res.epoch = bumpEpoch(sqlite).epoch;
    checkpointDb(db, "TRUNCATE");
  }
  res.ms = Math.round(performance.now() - t0);
  return res;
}

export type PruneHistoryOptions = {
  /** Actually delete rows; default false (dry-run report only). */
  apply?: boolean;
  /** Rows deleted per short transaction to keep WAL locks bounded (default 5000). */
  batchSize?: number;
  /** Stop after this many batches per table (default unlimited). */
  maxBatches?: number;
  /** Days of zero-cost local/reuse jev_calls rows to retain (default 7). */
  localCallKeepDays?: number;
  /** Days of paid/failed jev_calls rows to retain (default 30). */
  callKeepDays?: number;
};

export type PruneHistoryResult = {
  apply: boolean;
  deadClassifications: number;
  oldJevCalls: number;
  complete: boolean;
  ms: number;
};

/**
 * Prune superseded classification rows (`is_current = 0`) and old `jev_calls`
 * rows in bounded transactions so pcparts.sqlite does not grow without bound.
 * Keeps all current classifications (`is_current = 1`) and recent spend/failure logs.
 */
export function pruneHistory(db: DB, opts: PruneHistoryOptions = {}): PruneHistoryResult {
  const sqlite = db.$client;
  const apply = !!opts.apply;
  const batchSize = Math.max(100, Math.floor(opts.batchSize ?? 5000));
  const maxBatches = opts.maxBatches !== undefined ? Math.max(1, Math.floor(opts.maxBatches)) : Number.POSITIVE_INFINITY;
  const localDays = Math.max(1, Math.floor(opts.localCallKeepDays ?? 7));
  const callDays = Math.max(localDays, Math.floor(opts.callKeepDays ?? 30));
  const t0 = performance.now();

  const localCutoff = new Date(Date.now() - localDays * 86_400_000).toISOString().slice(0, 10);
  const callCutoff = new Date(Date.now() - callDays * 86_400_000).toISOString().slice(0, 10);

  if (!apply) {
    const deadClassifications =
      sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM classifications WHERE is_current = 0").get()?.n ?? 0;
    const oldJevCalls =
      sqlite
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM jev_calls WHERE day < ?1 OR (cost = 0 AND ok = 1 AND day < ?2)",
        )
        .get(callCutoff, localCutoff)?.n ?? 0;
    return { apply: false, deadClassifications, oldJevCalls, complete: true, ms: Math.round(performance.now() - t0) };
  }

  const delCls = sqlite.query<unknown, [number]>(
    "DELETE FROM classifications WHERE id IN (SELECT id FROM classifications WHERE is_current = 0 LIMIT ?)",
  );
  const delCalls = sqlite.query<unknown, [string, string, number]>(
    "DELETE FROM jev_calls WHERE id IN (SELECT id FROM jev_calls WHERE day < ?1 OR (cost = 0 AND ok = 1 AND day < ?2) LIMIT ?3)",
  );

  let deadClassifications = 0;
  let oldJevCalls = 0;
  let complete = true;

  for (let b = 0; b < maxBatches; b++) {
    const deleted = sqlite.transaction(() => delCls.run(batchSize).changes).immediate();
    deadClassifications += deleted;
    if (deleted < batchSize) break;
    if (b + 1 === maxBatches) complete = false;
  }

  for (let b = 0; b < maxBatches; b++) {
    const deleted = sqlite.transaction(() => delCalls.run(callCutoff, localCutoff, batchSize).changes).immediate();
    oldJevCalls += deleted;
    if (deleted < batchSize) break;
    if (b + 1 === maxBatches) complete = false;
  }

  if (deadClassifications > 0 || oldJevCalls > 0) {
    checkpointDb(db, "PASSIVE");
  }
  return { apply: true, deadClassifications, oldJevCalls, complete, ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------------------
// Expand: the reverse, before an older worker or raw-SQL readers get the database

/**
 * `bun run compact -- --expand`: write the payload back into every observation that keeps
 * `raw = NULL` (the latest payload observation of a listing), so each one holds its own bytes again.
 *
 * Older workers store the payload on every observation and overwrite `listings.raw` without saving
 * it first: run on a database this build has swept (or compacted), they would lose the latest
 * payload of every listing they see change. SQL that reads `observations.raw` directly sees NULL on
 * those rows too. After expanding, both work; this build keeps reading either form. Same batching,
 * crash safety and dry-run default as compacting.
 */
export type ExpandOptions = Omit<CompactOptions, "onBatch"> & { onBatch?: (p: { batches: number; lastListingId: number; expanded: number }) => void };

export type ExpandResult = {
  apply: boolean;
  /** Listings walked. */
  listings: number;
  /** Observations stored once (`raw = NULL`) that would be / were filled. */
  candidates: number;
  /** Payload bytes they gain (`octet_length` of `listings.raw`): roughly what the file grows by. */
  bytes: number;
  /** Rows written (0 on a dry run). */
  expanded: number;
  batches: number;
  complete: boolean;
  ms: number;
  epoch: number | null;
};

/** The stored-once rows of a batch: the latest payload observation, `raw = NULL`. */
const EXPAND_CANDIDATES = `FROM listings l JOIN observations o ON o.id = ${LATEST}
 WHERE l.id > ?1 AND l.id <= ?2 AND o.raw IS NULL AND l.raw IS NOT NULL`;

const EXPAND_COUNT_SQL = `SELECT (SELECT COUNT(*) FROM listings WHERE id > ?1 AND id <= ?2) AS listings,
       COUNT(*) AS candidates, SUM(octet_length(l.raw)) AS bytes ${EXPAND_CANDIDATES}`;

const EXPAND_SQL = `UPDATE observations SET raw = (SELECT l.raw FROM listings l WHERE l.id = observations.listing_id)
 WHERE id IN (SELECT o.id ${EXPAND_CANDIDATES})`;

export function expandObservations(db: DB, opts: ExpandOptions = {}): ExpandResult {
  const sqlite = db.$client;
  const apply = !!opts.apply;
  const batchListings = Math.max(1, Math.floor(opts.batchListings ?? 2000));
  const t0 = performance.now();
  const range = sqlite.query<{ hi: number | null; n: number }, [number, number]>(RANGE_SQL);
  const count = sqlite.query<{ listings: number; candidates: number; bytes: number | null }, [number, number]>(EXPAND_COUNT_SQL);
  const update = sqlite.query<unknown, [number, number]>(EXPAND_SQL);
  const res: ExpandResult = { apply, listings: 0, candidates: 0, bytes: 0, expanded: 0, batches: 0, complete: true, ms: 0, epoch: null };

  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    if (opts.maxBatches !== undefined && res.batches >= opts.maxBatches) {
      res.complete = false;
      break;
    }
    const step = () => {
      const { hi, n } = range.get(after, batchListings) ?? { hi: null, n: 0 };
      if (hi === null || n === 0) return null;
      const r = count.get(after, hi);
      res.listings += r?.listings ?? 0;
      res.candidates += r?.candidates ?? 0;
      res.bytes += r?.bytes ?? 0;
      if (apply && (r?.candidates ?? 0) > 0) res.expanded += update.run(after, hi).changes;
      return hi;
    };
    const hi = apply ? sqlite.transaction(step).immediate() : step();
    if (hi === null) break;
    after = hi;
    res.batches++;
    opts.onBatch?.({ batches: res.batches, lastListingId: hi, expanded: res.expanded });
  }

  if (res.expanded > 0) {
    res.epoch = bumpEpoch(sqlite).epoch;
    checkpointDb(db, "TRUNCATE");
  }
  res.ms = Math.round(performance.now() - t0);
  return res;
}

/** Room to expand: the rows grow by `bytes`, and the WAL holds them once more until the checkpoint. */
export function planExpand(dbPath: string, bytes: number): { ok: boolean; need: number; free: number; reason: string | null } {
  const free = freeBytes(dirname(resolve(dbPath)));
  const need = 2 * bytes;
  const reason = free < need ? `needs ${fmtBytes(need)} free next to the database, ${fmtBytes(free)} available` : null;
  return { ok: reason === null, need, free, reason };
}

export function formatExpandReport(r: ExpandResult): string {
  const lines = [
    r.apply ? "compact --expand: applied" : "compact --expand: dry run (pass --apply to write)",
    `  listings walked          ${r.listings}`,
    `  payloads stored once     ${r.candidates} (${fmtBytes(r.bytes)})`,
  ];
  if (r.apply) lines.push(`  rows expanded            ${r.expanded}`);
  else lines.push(`  would add                ${fmtBytes(r.bytes)} of row data`);
  if (!r.complete) lines.push("  stopped early: run it again to finish");
  lines.push(`  took                     ${(r.ms / 1000).toFixed(1)} s`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// VACUUM (opt-in, needs room)

export type VacuumPlan = {
  dbBytes: number;
  walBytes: number;
  /** Where SQLite writes the temporary copy (temp_store = FILE). */
  tempDir: string;
  /** Free bytes next to the database / in the temp directory. */
  dbFree: number;
  tempFree: number;
  /** Bytes VACUUM may need next to the database (and in tempDir when it is another filesystem). */
  needDb: number;
  needTemp: number;
  ok: boolean;
  reason: string | null;
};

/**
 * The directory VACUUM's temporary copy goes to: the first writable one of SQLITE_TMPDIR, TMPDIR,
 * /var/tmp, /usr/tmp, /tmp and ".", the order SQLite's unix VFS uses. SQLite itself would read
 * those two names from the C environment, which a value from `.env` never reaches, so vacuumDb
 * hands it this directory instead.
 */
export function sqliteTempDir(env: Record<string, string | undefined> = process.env): string {
  const candidates = [env.SQLITE_TMPDIR, env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp", "."];
  for (const d of candidates) {
    if (!d) continue;
    try {
      if (!statSync(d).isDirectory()) continue;
      accessSync(d, constants.W_OK | constants.X_OK);
      return resolve(d);
    } catch {
      /* next */
    }
  }
  return resolve(".");
}

const freeBytes = (dir: string) => {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};

/**
 * Can VACUUM run here? In WAL mode it writes a temporary copy of the database (temp_store = FILE)
 * and then the whole rebuilt database through the WAL before the checkpoint shrinks the file, so
 * the worst case is two extra database-sized files. Same filesystem: free >= 2 x DB; otherwise
 * free >= DB on each.
 */
export function planVacuum(dbPath: string, env: Record<string, string | undefined> = process.env): VacuumPlan {
  const size = (p: string) => (existsSync(p) ? statSync(p).size : 0);
  const dbBytes = size(dbPath);
  const walBytes = size(`${dbPath}-wal`);
  const tempDir = sqliteTempDir(env);
  const dbDir = dirname(resolve(dbPath));
  const sameFs = statSync(dbDir).dev === statSync(tempDir).dev;
  const dbFree = freeBytes(dbDir);
  const tempFree = sameFs ? dbFree : freeBytes(tempDir);
  const copy = dbBytes + walBytes;
  const needDb = sameFs ? 2 * copy : copy;
  const needTemp = sameFs ? 0 : copy;
  let reason: string | null = null;
  if (dbFree < needDb) reason = `needs ${fmtBytes(needDb)} free next to the database, ${fmtBytes(dbFree)} available`;
  else if (tempFree < needTemp) reason = `needs ${fmtBytes(needTemp)} free in ${tempDir}, ${fmtBytes(tempFree)} available`;
  return { dbBytes, walBytes, tempDir, dbFree, tempFree, needDb, needTemp, ok: reason === null, reason };
}

export type VacuumResult = { beforeBytes: number; afterBytes: number; ms: number };

/** Point SQLite's temporary files at `dir` ("" restores its own choice); true when it took it. */
function setSqliteTempDir(sqlite: DB["$client"], dir: string): boolean {
  sqlite.exec(`PRAGMA temp_store_directory = '${dir.replaceAll("'", "''")}'`);
  const now = sqlite.query<{ temp_store_directory: string }, []>("PRAGMA temp_store_directory").get()?.temp_store_directory ?? "";
  return now === dir;
}

/**
 * VACUUM + truncating checkpoint. Refuses (throws) when `planVacuum` says there is no room, or
 * when SQLite cannot be pointed at the directory it checked.
 */
export function vacuumDb(db: DB, dbPath: string, env: Record<string, string | undefined> = process.env): VacuumResult {
  const plan = planVacuum(dbPath, env);
  if (!plan.ok) throw new Error(`not vacuuming: ${plan.reason}`);
  const sqlite = db.$client;
  // SQLite would look up SQLITE_TMPDIR and TMPDIR in the C environment, and the .env loaders
  // (Bun's, config.ts's) only fill process.env: with the value in .env, the room was checked in
  // one directory and the copy went to /var/tmp. Hand it the directory that was checked. The
  // setting is the process's, so it is put back afterwards.
  if (!setSqliteTempDir(sqlite, plan.tempDir)) {
    setSqliteTempDir(sqlite, "");
    throw new Error(`not vacuuming: this SQLite ignores PRAGMA temp_store_directory, so its copy might not go to ${plan.tempDir}, where the room was checked`);
  }
  const t0 = performance.now();
  let beforeBytes: number;
  try {
    checkpointDb(db, "TRUNCATE");
    beforeBytes = statSync(dbPath).size;
    // The connection runs with temp_store = MEMORY; the copy of a 900 MB database belongs on disk.
    sqlite.exec("PRAGMA temp_store = FILE");
    try {
      sqlite.exec("VACUUM");
    } finally {
      sqlite.exec("PRAGMA temp_store = MEMORY");
    }
  } finally {
    setSqliteTempDir(sqlite, "");
  }
  checkpointDb(db, "TRUNCATE");
  return { beforeBytes, afterBytes: statSync(dbPath).size, ms: Math.round(performance.now() - t0) };
}

export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

export function formatCompactReport(r: CompactResult): string {
  const lines = [
    r.apply ? "compact: applied" : "compact: dry run (pass --apply to write)",
    `  listings walked          ${r.listings}`,
    `  duplicate payloads       ${r.candidates} (${fmtBytes(r.bytes)})`,
    `  already stored once      ${r.alreadyCompact}`,
    `  kept (differ from raw)   ${r.divergent}`,
  ];
  if (r.withoutPayload) lines.push(`  without a payload row    ${r.withoutPayload}`);
  if (r.apply) lines.push(`  rows converted           ${r.compacted}`);
  else lines.push(`  would free               ${fmtBytes(r.bytes)} of row data (the file shrinks on --vacuum)`);
  if (!r.complete) lines.push("  stopped early: run it again to finish");
  lines.push(`  took                     ${(r.ms / 1000).toFixed(1)} s`);
  return lines.join("\n");
}
