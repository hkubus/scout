import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm";
import { SQLiteBunSession } from "drizzle-orm/bun-sqlite/session";
import { BaseSQLiteDatabase, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { config } from "./config";
import { readMigrationJournal, runDrizzleMigrations } from "./migrate";
import * as schema from "./schema";
import { isBusyError, SqliteDatabase } from "./sqlite";
import { OFF_TYPE_KEYS } from "./subcats";

export { isBusyError };

export type DB = BaseSQLiteDatabase<"sync", unknown, typeof schema> & { $client: SqliteDatabase };

/**
 * Effective labels per listing: manual correction > current Jev classification > OLX params.
 * `excluded` = listing must not count in price stats (off-type items always, whatever the correction says).
 */
function effectiveViewSql(excludeProb: number) {
  return `
CREATE VIEW listing_effective AS
SELECT
  l.id, l.url, l.title, l.subcat, l.category_id, l.status, l.price_value, l.price_type,
  l.negotiable, l.business, l.region_name, l.city_name, l.created_time, l.first_seen_at,
  l.last_seen_at, l.sold_at, l.photo_count, l.olx_state, l.missed_sweeps, l.previous_price,
  c.id AS cls_id,
  c.product_key AS jev_product_key, c.product_conf, c.product_note,
  c.condition AS jev_condition, c.condition_conf,
  c.not_sale_prob, c.bundle_prob, c.quantity AS jev_quantity, c.warranty_prob,
  c.needs_review, c.used_photos, c.attrs,
  r.listing_id IS NOT NULL AS corrected,
  COALESCE(r.product_key, c.product_key, l.fallback_key) AS product_key,
  COALESCE(r.condition, c.condition,
    CASE l.olx_state WHEN 'new' THEN 'new_open' WHEN 'used' THEN 'used_working' WHEN 'damaged' THEN 'broken' END
  ) AS condition,
  COALESCE(r.quantity, c.quantity, 1) AS quantity,
  CASE
    WHEN COALESCE(r.product_key, c.product_key) IN (${OFF_TYPE_KEYS.map((k) => `'${k}'`).join(", ")}) THEN 1
    WHEN r.exclude IS NOT NULL THEN r.exclude
    WHEN l.price_value IS NULL OR l.price_value <= 1 THEN 1
    WHEN l.price_type IN ('exchange', 'free') THEN 1
    WHEN c.not_sale_prob >= ${excludeProb} THEN 1
    WHEN c.bundle_prob >= ${excludeProb} THEN 1
    ELSE 0
  END AS excluded,
  l.price_value / MAX(COALESCE(r.quantity, c.quantity, 1), 1) AS unit_price,
  julianday(l.last_seen_at) - julianday(COALESCE(l.created_time, l.first_seen_at)) AS days_on_market
FROM listings l
LEFT JOIN classifications c ON c.listing_id = l.id AND c.is_current = 1
LEFT JOIN corrections r ON r.listing_id = l.id`;
}

export const COND_GROUP_SQL = `CASE
  WHEN condition IN ('new_sealed','new_open') THEN 'new'
  WHEN condition IN ('used_issues','broken') THEN 'damaged'
  ELSE 'used' END`;

export type OpenDbOptions = {
  /** Open read-only: no migrations, no view rebuild, no write lock. Fails loudly when schema is stale. */
  readOnly?: boolean;
  /** Rebuild the view / re-run migrations even when the schema looks current. */
  force?: boolean;
  busyTimeoutMs?: number;
  /** Page cache in KiB; negative values mean KiB (`PRAGMA cache_size = -N`). */
  cacheKb?: number;
  /** Override mmap_size in MiB (e.g. readers may cap at 256 MiB). */
  mmapMb?: number;
  /** Refuse to create the file if missing. */
  mustExist?: boolean;
  /** Where the "upgraded the schema" line goes (default: stderr, so `--json` output stays clean). */
  log?: (line: string) => void;
  /** Override migrations directory (defaults to config.migrationsDir). */
  migrationsDir?: string;
};

function createDrizzleDb(sqlite: SqliteDatabase): DB {
  const dialect = new SQLiteSyncDialect();
  const { tables, tableNamesMap } = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
  const schemaCfg = { fullSchema: schema, schema: tables, tableNamesMap };
  const session = new SQLiteBunSession(sqlite as never, dialect, schemaCfg);
  const db = new BaseSQLiteDatabase("sync", dialect, session, schemaCfg) as unknown as DB;
  db.$client = sqlite;
  return db;
}

// ---------------------------------------------------------------------------
// Pragmas

function pragmaValue(sqlite: SqliteDatabase, name: string): unknown {
  const row = sqlite.query<Record<string, unknown>>(`PRAGMA ${name}`).get();
  return row ? Object.values(row)[0] : undefined;
}

export function applyPragmas(sqlite: SqliteDatabase, opts: OpenDbOptions = {}): void {
  const busy = Math.max(0, Math.round(opts.busyTimeoutMs ?? config.dbBusyTimeoutMs));
  sqlite.exec(`PRAGMA busy_timeout = ${busy};`);
  if (!opts.readOnly) {
    const mode = String(pragmaValue(sqlite, "journal_mode") ?? "").toLowerCase();
    if (mode !== "wal") sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA synchronous = NORMAL;");
    sqlite.exec(`PRAGMA wal_autocheckpoint = ${Math.max(0, Math.round(config.dbWalAutocheckpoint))};`);
  }
  const cacheKb = Math.round(opts.cacheKb ?? config.dbCacheKb);
  if (cacheKb !== 0) sqlite.exec(`PRAGMA cache_size = ${cacheKb > 0 ? -cacheKb : cacheKb};`);
  sqlite.exec("PRAGMA temp_store = MEMORY;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const mmap = Math.round((opts.mmapMb ?? config.dbMmapMb) * 1024 * 1024);
  if (mmap > 0) sqlite.exec(`PRAGMA mmap_size = ${mmap};`);
}

// ---------------------------------------------------------------------------
// Schema: migrations + the effective-listing view

const normalizeSql = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;\s*$/, "");

function migrationCount(migrationsDir = config.migrationsDir): number {
  const journal = readMigrationJournal(migrationsDir);
  return journal.entries?.length ?? 0;
}

function appliedMigrations(sqlite: SqliteDatabase): number | null {
  const has = sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
  if (!has) return null;
  return Number((sqlite.query<{ n: number }>("SELECT COUNT(*) AS n FROM __drizzle_migrations").get())!.n);
}

/** Is the schema (migrations + view) already what this build expects? Read-only. */
export function schemaState(
  sqlite: SqliteDatabase,
  migrationsDir = config.migrationsDir,
): { migrations: number; applied: number | null; viewCurrent: boolean } {
  const view = sqlite
    .query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'listing_effective'")
    .get();
  return {
    migrations: migrationCount(migrationsDir),
    applied: appliedMigrations(sqlite),
    viewCurrent: !!view && normalizeSql(view.sql) === normalizeSql(effectiveViewSql(config.excludeProb)),
  };
}

/** The one line an operator sees when a start upgrades an existing database. */
export function migrationLogLine(path: string, before: number, after: number, ms: number): string {
  const n = after - before;
  return `[db] upgraded ${path}: applied ${n} migration${n === 1 ? "" : "s"} (${before} -> ${after}) in ${(ms / 1000).toFixed(1)} s`;
}

const PERF_INDEXES: ReadonlyArray<{ name: string; sql: string }> = [
  {
    name: "jev_calls_failed_at",
    sql: "CREATE INDEX IF NOT EXISTS `jev_calls_failed_at` ON `jev_calls` (`at`, `listing_id`) WHERE `ok` = 0;",
  },
  {
    name: "classifications_current_id",
    sql: "CREATE INDEX IF NOT EXISTS `classifications_current_id` ON `classifications` (`id`) WHERE `is_current` = 1;",
  },
  {
    name: "baselines_cond_subcat_ask",
    sql: "CREATE INDEX IF NOT EXISTS `baselines_cond_subcat_ask` ON `baselines` (`cond_group`, `subcat`, `ask_n` DESC);",
  },
  {
    name: "baselines_cond_ask",
    sql: "CREATE INDEX IF NOT EXISTS `baselines_cond_ask` ON `baselines` (`cond_group`, `ask_n` DESC);",
  },
  {
    name: "product_daily_key_cond_day",
    sql: "CREATE INDEX IF NOT EXISTS `product_daily_key_cond_day` ON `product_daily` (`product_key`, `cond_group`, `day`);",
  },
  {
    name: "subcat_daily_subcat_day",
    sql: "CREATE INDEX IF NOT EXISTS `subcat_daily_subcat_day` ON `subcat_daily` (`subcat`, `day`);",
  },
  {
    name: "listings_status_user",
    sql: "CREATE INDEX IF NOT EXISTS `listings_status_user` ON `listings` (`status`, `user_id`) WHERE `status` = 'active';",
  },
  {
    name: "corrections_product_key",
    sql: "CREATE INDEX IF NOT EXISTS `corrections_product_key` ON `corrections` (`product_key`) WHERE `product_key` IS NOT NULL;",
  },
  {
    name: "observations_listing_payload_id",
    sql: "CREATE INDEX IF NOT EXISTS `observations_listing_payload_id` ON `observations` (`listing_id`, `id` DESC) WHERE `kind` IN ('new', 'change', 'reappeared');",
  },
  {
    name: "listings_url_token",
    sql: "CREATE INDEX IF NOT EXISTS `listings_url_token` ON `listings` (substr(`url`, instr(`url`, '-ID') + 3)) WHERE instr(`url`, '-ID') > 0;",
  },
];

function missingPerfIndexes(sqlite: SqliteDatabase): ReadonlyArray<{ name: string; sql: string }> {
  const existing = new Set(
    sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name),
  );
  return PERF_INDEXES.filter((idx) => !existing.has(idx.name));
}

export function ensureSchema(_db: DB, sqlite: SqliteDatabase, opts: OpenDbOptions = {}): void {
  const migrationsDir = opts.migrationsDir ?? config.migrationsDir;
  const state = schemaState(sqlite, migrationsDir);
  const pending = state.applied === null || state.applied < state.migrations;
  const viewStale = opts.force || !state.viewCurrent;
  const missingIdx = opts.readOnly ? [] : missingPerfIndexes(sqlite);
  if (!pending && !viewStale && !missingIdx.length) return;

  if (opts.readOnly) {
    const what = pending
      ? `schema is at migration ${state.applied ?? 0}/${state.migrations}`
      : "listing_effective view is out of date";
    throw new Error(
      `database ${sqlite.filename || config.dbPath} needs an update (${what}) but was opened read-only; run \`npm run pcparts -- status\` once with the worker stopped`,
    );
  }
  try {
    if (pending) {
      const t = performance.now();
      runDrizzleMigrations(sqlite, migrationsDir);
      const after = schemaState(sqlite, migrationsDir).applied ?? 0;
      if (state.applied && after > state.applied) {
        (opts.log ?? console.warn)(migrationLogLine(sqlite.filename || config.dbPath, state.applied, after, performance.now() - t));
      }
    }
    if (opts.force || !schemaState(sqlite, migrationsDir).viewCurrent) {
      const sql = effectiveViewSql(config.excludeProb);
      sqlite
        .transaction(() => {
          sqlite.exec("DROP VIEW IF EXISTS listing_effective;");
          sqlite.exec(sql);
        })
        .immediate();
    }
    const toCreate = pending ? missingPerfIndexes(sqlite) : missingIdx;
    if (toCreate.length) {
      sqlite
        .transaction(() => {
          for (const idx of toCreate) sqlite.exec(idx.sql);
        })
        .immediate();
    }
  } catch (e) {
    if (!isBusyError(e)) throw e;
    throw new Error(
      `database ${sqlite.filename || config.dbPath} is locked by another process (is the worker mid-sweep?); ` +
        `waited ${Math.round((opts.busyTimeoutMs ?? config.dbBusyTimeoutMs) / 1000)}s. Retry, or raise SCOUT_PCPARTS_DB_BUSY_TIMEOUT_MS`,
    );
  }
}

// ---------------------------------------------------------------------------
// Opening

let cached: DB | undefined;

export function openDb(path = config.dbPath, opts: OpenDbOptions = {}): DB {
  const cacheable = path === config.dbPath && path !== ":memory:";
  if (cached && cacheable && !opts.force && !opts.readOnly) return cached;
  if (opts.readOnly) {
    if (path === ":memory:" || !existsSync(path)) throw new Error(`cannot open ${path} read-only: no such database`);
  } else if (opts.mustExist && path !== ":memory:" && !existsSync(path)) {
    throw new Error(
      `no database at ${path}; set SCOUT_PCPARTS_DB_PATH to the worker's database (a sweep, \`npm run pcparts -- full\` or the worker creates a new one)`,
    );
  } else if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const existedBeforeOpen = path !== ":memory:" && existsSync(path) && statSync(path).size > 0;
  const sqlite = new SqliteDatabase(path, opts.readOnly ? { readonly: true } : { create: true });
  try {
    if (!opts.readOnly && path !== ":memory:" && !existedBeforeOpen) {
      try {
        sqlite.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      } catch {
        // best-effort on fresh databases
      }
    }
    applyPragmas(sqlite, opts);
    const db = createDrizzleDb(sqlite);
    ensureSchema(db, sqlite, opts);
    if (cacheable && !opts.readOnly) cached = db;
    return db;
  } catch (err) {
    sqlite.close();
    throw err;
  }
}

/** Forget the cached connection (tests, or after changing the config in-process). */
export function closeCachedDb(): void {
  cached?.$client.close();
  cached = undefined;
}

// ---------------------------------------------------------------------------
// Maintenance (writer only)

export function optimizeDb(db: DB, analysisLimit = 400): void {
  db.$client.exec(`PRAGMA analysis_limit = ${Math.max(1, Math.round(analysisLimit))};`);
  db.$client.exec("PRAGMA optimize;");
}

/** Release unused SQLite page-cache memory back to the allocator (ideal before idle sleeps). */
export function shrinkMemory(db: DB): void {
  try {
    db.$client.exec("PRAGMA shrink_memory;");
  } catch {
    // best-effort
  }
}

/** Return up to `pages` freelist pages to the OS when incremental auto_vacuum is enabled. */
export function incrementalVacuum(db: DB, pages = 2000): boolean {
  try {
    const mode = Number(pragmaValue(db.$client, "auto_vacuum") ?? 0);
    if (mode !== 2) return false;
    const n = Math.max(1, Math.round(pages));
    db.$client.exec(`PRAGMA incremental_vacuum(${n});`);
    return true;
  } catch (e) {
    if (isBusyError(e)) return false;
    throw e;
  }
}

export function checkpointDb(db: DB, mode: "PASSIVE" | "FULL" | "TRUNCATE" = "TRUNCATE"): boolean {
  try {
    const row = db.$client
      .query<{ busy: number; log: number; checkpointed: number }>(`PRAGMA wal_checkpoint(${mode})`)
      .get();
    return !row?.busy;
  } catch (e) {
    if (isBusyError(e)) return false;
    throw e;
  }
}

export type DbFileInfo = {
  path: string;
  bytes: number;
  walBytes: number;
  shmBytes: number;
  pageSize: number;
  pageCount: number;
  freePages: number;
  journalMode: string;
  cacheKb: number;
  mmapBytes: number;
};

const fileSize = (p: string) => (existsSync(p) ? statSync(p).size : 0);

export function dbFileInfo(db: DB, path = config.dbPath): DbFileInfo {
  const sqlite = db.$client;
  const n = (name: string) => Number(pragmaValue(sqlite, name) ?? 0);
  return {
    path,
    bytes: path === ":memory:" ? 0 : fileSize(path),
    walBytes: path === ":memory:" ? 0 : fileSize(`${path}-wal`),
    shmBytes: path === ":memory:" ? 0 : fileSize(`${path}-shm`),
    pageSize: n("page_size"),
    pageCount: n("page_count"),
    freePages: n("freelist_count"),
    journalMode: String(pragmaValue(sqlite, "journal_mode") ?? ""),
    cacheKb: Math.abs(n("cache_size")),
    mmapBytes: n("mmap_size"),
  };
}

export { schema };
