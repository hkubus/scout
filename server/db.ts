// Node 22+ exposes the small synchronous SQLite API used here. Keeping the
// database boundary synchronous makes each scheduler tick atomic and easy to
// resume after a home-server restart.
// @ts-ignore node:sqlite is present in the supported Node 22+ runtime.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { runNodeChild } from './nodeChild';

function prunePreMigrationBackups(absolutePath: string, keep = 5) {
  try {
    const dir = dirname(absolutePath);
    const base = absolutePath.split('/').at(-1) ?? '';
    if (!existsSync(dir) || !base) return;
    const stale = readdirSync(dir)
      .filter((file) => file.startsWith(`${base}.pre-`) && file.endsWith('.sqlite'))
      .map((file) => {
        const match = file.match(/\.pre-[^-]+-(\d+)-/);
        return { file, time: match ? Number(match[1]) : 0 };
      })
      .sort((a, b) => b.time - a.time);
    for (const entry of stale.slice(keep)) {
      try { unlinkSync(resolve(dir, entry.file)); } catch { /* best-effort */ }
    }
  } catch { /* pruning is best-effort */ }
}

export function openDatabase(databasePath = process.env.SCOUT_DB_PATH ?? './data/scout.sqlite') {
  try { process.umask(0o077); } catch { /* permissions are best-effort on non-POSIX runtimes */ }
  const absolutePath = resolve(databasePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  try { chmodSync(dirname(absolutePath), 0o700); } catch { /* permissions are best-effort on non-POSIX filesystems */ }
  const existedBeforeOpen = existsSync(absolutePath) && statSync(absolutePath).size > 0;
  const db = new DatabaseSync(absolutePath);
  try { db.exec('PRAGMA busy_timeout = 5000;'); } catch { /* best-effort for concurrent writers */ }
  // Enable incremental auto_vacuum on fresh databases before any table is created
  // so deleted history pages can be returned to the OS without a full VACUUM.
  if (!existedBeforeOpen) {
    try { db.exec('PRAGMA auto_vacuum = INCREMENTAL;'); } catch { /* best-effort */ }
  }
  try { chmodSync(absolutePath, 0o600); } catch { /* permissions are best-effort on non-POSIX filesystems */ }
  const candidateMigrationDirs = [resolve(process.cwd(), 'migrations'), resolve(new URL('.', import.meta.url).pathname, '../migrations')];
  const migrationDirectory = candidateMigrationDirs.find((dir) => existsSync(dir)) ?? resolve(process.cwd(), 'migrations');
  const migrationFiles = existsSync(migrationDirectory)
    ? readdirSync(migrationDirectory)
      .filter((file) => file.endsWith('.sql'))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    : [];

  // Older Scout databases already contain the migrations table and a row for
  // 001_init. New databases get the same row as part of the first migration.
  // Keep each file atomic so a failed upgrade can be retried safely.
  db.exec('PRAGMA foreign_keys = OFF;');
  const ensureLegacyColumns = () => {
    const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    if (hasTable('watches')) {
      const columns = new Set((db.prepare('PRAGMA table_info(watches)').all() as Array<{ name: string }>).map((column) => column.name));
      if (!columns.has('shipping_only')) db.exec('ALTER TABLE watches ADD COLUMN shipping_only INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('ai_relevance')) db.exec('ALTER TABLE watches ADD COLUMN ai_relevance INTEGER NOT NULL DEFAULT 1');
      if (!columns.has('min_price_pln')) db.exec('ALTER TABLE watches ADD COLUMN min_price_pln REAL');
      if (!columns.has('max_price_pln')) db.exec('ALTER TABLE watches ADD COLUMN max_price_pln REAL');
    }
    if (hasTable('listings')) {
      const columns = new Set((db.prepare('PRAGMA table_info(listings)').all() as Array<{ name: string }>).map((column) => column.name));
      if (!columns.has('shipping_available')) db.exec('ALTER TABLE listings ADD COLUMN shipping_available INTEGER');
      if (!columns.has('price_negotiable')) db.exec('ALTER TABLE listings ADD COLUMN price_negotiable INTEGER');
    }
    if (hasTable('market_watches')) {
      const columns = new Set((db.prepare('PRAGMA table_info(market_watches)').all() as Array<{ name: string }>).map((column) => column.name));
      if (!columns.has('included_terms')) db.exec("ALTER TABLE market_watches ADD COLUMN included_terms TEXT NOT NULL DEFAULT ''");
      if (!columns.has('excluded_terms')) db.exec("ALTER TABLE market_watches ADD COLUMN excluded_terms TEXT NOT NULL DEFAULT ''");
      if (!columns.has('location')) db.exec("ALTER TABLE market_watches ADD COLUMN location TEXT NOT NULL DEFAULT 'Polska'");
      if (!columns.has('condition')) db.exec("ALTER TABLE market_watches ADD COLUMN condition TEXT NOT NULL DEFAULT 'Any'");
      if (!columns.has('min_price_pln')) db.exec('ALTER TABLE market_watches ADD COLUMN min_price_pln REAL');
      if (!columns.has('max_price_pln')) db.exec('ALTER TABLE market_watches ADD COLUMN max_price_pln REAL');
      if (!columns.has('shipping_only')) db.exec('ALTER TABLE market_watches ADD COLUMN shipping_only INTEGER NOT NULL DEFAULT 0');
    }
  };
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migrations'").get()) {
    ensureLegacyColumns();
    const migrationColumns = new Set((db.prepare('PRAGMA table_info(migrations)').all() as Array<{ name: string }>).map((column) => column.name));
    if (!migrationColumns.has('checksum')) db.exec('ALTER TABLE migrations ADD COLUMN checksum TEXT');
  }
  let backedUpForUpgrade = false;
  for (const file of migrationFiles) {
    const id = file.replace(/\.sql$/i, '');
    const migrationPath = resolve(migrationDirectory, file);
    const checksum = createHash('sha256').update(readFileSync(migrationPath)).digest('hex');
    const applied = db.prepare('SELECT 1 AS applied FROM sqlite_master WHERE type = \'table\' AND name = \'migrations\'').get() as { applied?: number } | undefined;
    if (applied?.applied !== 1) {
      if (id !== '001_init') continue;
    } else {
      const existing = db.prepare('SELECT checksum FROM migrations WHERE id = ?').get(id) as { checksum?: string | null } | undefined;
      if (existing) {
        if (existing.checksum && existing.checksum !== checksum) throw new Error(`Migration checksum mismatch for ${id}`);
        if (!existing.checksum) db.prepare('UPDATE migrations SET checksum = ? WHERE id = ?').run(checksum, id);
        continue;
      }
    }

    if (existedBeforeOpen && !backedUpForUpgrade && process.env.SCOUT_SKIP_MIGRATION_BACKUP !== 'true') {
      prunePreMigrationBackups(absolutePath);
      const backupPath = `${absolutePath}.pre-${id}-${Date.now()}-${randomBytes(3).toString('hex')}.sqlite`;
      const escapedBackupPath = backupPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedBackupPath}'`);
      try { chmodSync(backupPath, 0o600); } catch { /* permissions are best-effort on non-POSIX filesystems */ }
      backedUpForUpgrade = true;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(readFileSync(migrationPath, 'utf8'));
      db.prepare('CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)').run();
      const migrationColumns = new Set((db.prepare('PRAGMA table_info(migrations)').all() as Array<{ name: string }>).map((column) => column.name));
      if (!migrationColumns.has('checksum')) db.exec('ALTER TABLE migrations ADD COLUMN checksum TEXT');
      db.prepare('INSERT OR IGNORE INTO migrations (id, applied_at, checksum) VALUES (?, ?, ?)').run(id, new Date().toISOString(), checksum);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original migration error */ }
      db.exec('PRAGMA foreign_keys = ON;');
      throw error;
    }
  }
  // WAL pairs with synchronous=NORMAL: commits skip the fsync (only an OS or
  // power failure can lose the last commits, which is acceptable for this
  // data) while crash-safe durability for the process is retained. temp_store
  // in MEMORY avoids disk spills for ORDER BY / GROUP BY / CTEs, and cache/mmap
  // are sized for a 2 GB RAM host sharing memory with the pcparts worker.
  const rawCacheKb = Number(process.env.SCOUT_DB_CACHE_KB ?? 32_768);
  const cacheKb = Number.isFinite(rawCacheKb) ? Math.max(2000, Math.min(262_144, Math.round(rawCacheKb))) : 32_768;
  const rawMmapMb = Number(process.env.SCOUT_DB_MMAP_MB ?? 128);
  const mmapMb = Number.isFinite(rawMmapMb) ? Math.max(0, Math.min(1024, Math.round(rawMmapMb))) : 128;
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -${cacheKb}; PRAGMA mmap_size = ${mmapMb * 1024 * 1024};`);
  // One-time compaction for legacy databases with heavy freelist bloat (e.g.
  // after observation compaction) and auto_vacuum=NONE: switches to INCREMENTAL
  // and reclaims dead pages once before the server begins listening.
  if (existedBeforeOpen && process.env.SCOUT_SKIP_STARTUP_VACUUM !== 'true') {
    try {
      const autoVacuum = Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0);
      const pageCount = Number((db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0);
      const freelistCount = Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);
      if (autoVacuum === 0 && freelistCount >= 10_000 && freelistCount * 4 >= pageCount) {
        db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
      } else if (autoVacuum === 2 && freelistCount >= 2_000) {
        db.exec('PRAGMA incremental_vacuum(4000);');
      }
    } catch { /* best-effort: never block startup if disk is tight */ }
  }
  try { chmodSync(`${absolutePath}-wal`, 0o600); chmodSync(`${absolutePath}-shm`, 0o600); } catch { /* files may not exist until the first write */ }
  db.exec(`CREATE TABLE IF NOT EXISTS marketplace_sessions (
    marketplace TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    storage_state_encrypted TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    last_error TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS notification_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_key TEXT NOT NULL,
    channel TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (listing_key, channel)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS scheduler_leases (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`);
  // Post-migration safety net: the ensure block above runs only when the
  // migrations table already existed, and the migrations themselves no longer
  // carry these columns for every path — re-check once for every database.
  ensureLegacyColumns();
  db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('default_interval', '5', new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('night_interval', '30', new Date().toISOString());
  if (db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'scans'").get()) {
    // The redundant IN lets the partial scans_unfinished index serve the lookup.
    db.prepare("UPDATE scans SET status = 'interrupted', completed_at = ?, error = COALESCE(error, 'Process restarted before scan completed') WHERE status IN ('running', 'interrupted') AND status = 'running'").run(new Date().toISOString());
  }
  if (db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'connector_runs'").get()) {
    // The connector run of every scan the restart cut short. 'interrupted' is
    // outside the ok/error outcomes that drive connector backoff, so a restart
    // neither starts nor breaks a failure streak.
    db.prepare("UPDATE connector_runs SET status = 'interrupted', finished_at = ?, message = COALESCE(message, '') || ' (interrupted: Scout restarted before the run finished)' WHERE status = 'running'").run(new Date().toISOString());
  }
  return db;
}

/**
 * Refresh SQLite's query-planner statistics for tables whose shape changed
 * significantly and return freed pages when incremental auto_vacuum is active.
 */
export function optimizeDatabase(db: any, options: { analysisLimit?: number; incrementalVacuumPages?: number } = {}) {
  try {
    const limit = Math.max(100, Math.round(options.analysisLimit ?? 400));
    db.exec(`PRAGMA analysis_limit = ${limit}; PRAGMA optimize;`);
  } catch { /* best-effort */ }
  const pages = Math.max(0, Math.round(options.incrementalVacuumPages ?? 0));
  if (pages > 0) {
    try {
      const autoVacuum = Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0);
      if (autoVacuum === 2) db.exec(`PRAGMA incremental_vacuum(${pages});`);
    } catch { /* best-effort */ }
  }
}

// Runs in a worker thread with its own connection. PASSIVE never waits on or
// blocks the main connection's readers and writers, and is a cheap no-op when
// every WAL frame is already backfilled. Plain CommonJS so it needs no build.
const CHECKPOINT_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
const statement = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
let timer;
let lastLog = 0;
let lastError = '';
// The WAL only resets when a write starts with every frame backfilled. While
// writes keep landing during checkpoints the log keeps growing, so chase it
// with short retries until it resets instead of leaving the main thread's
// safety-net checkpoint to fire.
const checkpoint = () => {
  clearTimeout(timer);
  let delay = workerData.intervalMs;
  try {
    const result = statement.get();
    if (result.log >= 1000 && result.log !== lastLog) delay = Math.min(delay, 100);
    lastLog = result.log;
    lastError = '';
  } catch (error) {
    // Report each distinct failure once rather than every interval.
    const message = String((error && error.message) || error);
    if (message !== lastError) parentPort.postMessage({ error: message });
    lastError = message;
  }
  timer = setTimeout(checkpoint, delay);
};
timer = setTimeout(checkpoint, workerData.intervalMs);
parentPort.on('message', (message) => {
  if (message === 'checkpoint') checkpoint();
  if (message === 'stop') { clearTimeout(timer); try { db.close(); } catch {} parentPort.close(); }
});
`;

export type WalCheckpointer = { checkpoint(): void; stop(): Promise<void> };

/**
 * Move WAL checkpoints off the event loop. SQLite's default auto-checkpoint
 * (1000 frames) runs inside whichever commit crosses the threshold, so every
 * few scans one commit on the main thread paid the page write-back and fsyncs.
 * A worker thread now checkpoints on a timer; the main connection keeps a
 * high auto-checkpoint only as a safety net, and journal_size_limit trims a
 * WAL inflated by a burst when it next resets. If the worker dies, the
 * default auto-checkpoint is restored. Returns null for a non-WAL database.
 */
export function startWalCheckpointer(db: any, options: { intervalMs?: number; onError?: (message: string) => void } = {}): WalCheckpointer | null {
  const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
  const main = (db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>).find((row) => row.name === 'main');
  if (journal?.journal_mode !== 'wal' || !main?.file) return null;
  const worker = new Worker(CHECKPOINT_WORKER, { eval: true, workerData: { path: main.file, intervalMs: options.intervalMs ?? 2_000 } });
  worker.unref();
  let stopping = false;
  let failed = false;
  const exited = new Promise<void>((done) => worker.once('exit', () => done()));
  const fallBack = (message: string) => {
    if (failed) return;
    failed = true;
    options.onError?.(`${message}; restored inline WAL auto-checkpoints`);
    try { db.exec('PRAGMA wal_autocheckpoint = 1000;'); } catch { /* the connection may already be closed */ }
  };
  worker.on('message', (message: { error?: string }) => { if (message?.error) options.onError?.(`WAL checkpoint failed: ${message.error}`); });
  worker.on('error', (error) => fallBack(`WAL checkpointer failed: ${error.message}`));
  worker.on('exit', (code) => { if (!stopping) fallBack(`WAL checkpointer exited with code ${code}`); });
  db.exec('PRAGMA wal_autocheckpoint = 10000; PRAGMA journal_size_limit = 67108864;');
  return {
    checkpoint: () => { if (!stopping && !failed) worker.postMessage('checkpoint'); },
    stop: async () => {
      if (stopping) return;
      stopping = true;
      worker.postMessage('stop');
      const timeout = setTimeout(() => { void worker.terminate(); }, 5_000);
      await exited;
      clearTimeout(timeout);
      try { db.exec('PRAGMA wal_autocheckpoint = 1000;'); } catch { /* best-effort */ }
    },
  };
}

export function seedDatabase(db: any, seed: { watches: Array<any>; listings: Array<any> }) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT COUNT(*) AS count FROM watches').get() as { count: number };
  if (Number(existing.count) > 0) return;
  const watchStmt = db.prepare(`INSERT INTO watches (id, name, query, included_terms, excluded_terms, location, condition, sources_json, exact_urls_json, interval_minutes, sensitivity, shipping_only, min_price_pln, max_price_pln, enabled, next_scan_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const watch of seed.watches) watchStmt.run(watch.id, watch.name, watch.query, watch.terms ?? '', watch.excluded ?? '', watch.location ?? 'Polska', watch.condition ?? 'Any', JSON.stringify(watch.sources ?? []), JSON.stringify(watch.exactUrls ?? []), watch.interval ?? 5, watch.sensitivity ?? 1, watch.shippingOnly ? 1 : 0, watch.minPrice ?? null, watch.maxPrice ?? null, watch.enabled ? 1 : 0, now, now, now);
  const listingStmt = db.prepare(`INSERT INTO listings (marketplace, listing_id, title, subtitle, price_pln, typical_pln, url, image_url, condition, location, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const listing of seed.listings) listingStmt.run(listing.marketplace, listing.id, listing.title, listing.subtitle ?? '', listing.price, listing.typical, listing.url, listing.image, listing.condition ?? '', listing.location ?? '', now, now);
}

// Runs in a child process (see runNodeChild): VACUUM INTO from its own
// read-only connection. In WAL mode the main connection keeps reading and
// writing meanwhile, where VACUUM INTO on it blocked the server 3-9 s.
const BACKUP_CHILD = `
const { DatabaseSync } = require('node:sqlite');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const job = JSON.parse(input);
  try {
    const source = new DatabaseSync(job.source, { readOnly: true });
    try {
      source.exec('PRAGMA busy_timeout = 5000');
      source.prepare('VACUUM INTO ?').run(job.target);
    } finally { source.close(); }
    process.stdout.write(JSON.stringify({ ok: true }));
  } catch (error) { process.stdout.write(JSON.stringify({ error: String(error && error.message || error) })); }
});
`;
const BACKUP_TIMEOUT_MS = 10 * 60_000;

/**
 * Write a compacted copy of the database beside it and keep the newest
 * `keep` copies. The copy is built in a child process so the event loop and
 * the main connection's writes carry on; only when no child process can be
 * started does it fall back to VACUUM INTO on `db`, which blocks until done.
 * (node:sqlite's backup() steps on the main connection itself and held up its
 * writes for seconds at a time, so it is not used.)
 */
export async function backupDatabase(db: any, databasePath = process.env.SCOUT_DB_PATH ?? './data/scout.sqlite', keep = 10, options: { timeoutMs?: number } = {}) {
  const absolutePath = resolve(databasePath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${absolutePath}.${stamp}-${randomBytes(3).toString('hex')}.backup.sqlite`;
  const remove = () => { for (const suffix of ['', '-journal']) { try { unlinkSync(`${backupPath}${suffix}`); } catch { /* already gone */ } } };
  // VACUUM INTO fills an existing empty file, so the copy is private from its first byte.
  writeFileSync(backupPath, '', { mode: 0o600, flag: 'wx' });
  try {
    const timeoutMs = options.timeoutMs ?? BACKUP_TIMEOUT_MS;
    let result: { ok?: boolean; error?: string } | null = null;
    try {
      result = await runNodeChild<{ ok?: boolean; error?: string }>(BACKUP_CHILD, { source: absolutePath, target: backupPath }, {
        timeoutMs,
        maxOutputBytes: 64 * 1024,
        errors: {
          timeout: () => new Error(`The backup took longer than ${Math.round(timeoutMs / 60_000)} minutes and was stopped`),
          tooLarge: () => new Error('The backup process answered with too much output'),
          noResult: () => new Error('The backup process ended without a result (out of memory or disk?)'),
        },
      });
    } catch (error) {
      // spawn() itself failed (no memory for a process, a missing binary): copy here instead.
      if (!(error instanceof Error && 'syscall' in error && String((error as { syscall?: unknown }).syscall).startsWith('spawn'))) throw error;
    }
    if (result?.error) throw new Error(`Could not back up the database: ${result.error}`);
    if (!result) db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  } catch (error) {
    remove();
    throw error;
  }
  try { chmodSync(backupPath, 0o600); } catch { /* permissions are best-effort on non-POSIX filesystems */ }
  pruneBackups(absolutePath, keep);
  return backupPath;
}

/** Keep the newest timestamped `<db>.<stamp>.backup.sqlite` copies so repeated backups cannot fill the disk. */
function pruneBackups(absolutePath: string, keep: number) {
  try {
    const dir = dirname(absolutePath);
    const base = absolutePath.split('/').at(-1) ?? '';
    const backups = readdirSync(dir)
      .filter((file) => file.startsWith(`${base}.`) && file.endsWith('.backup.sqlite'))
      .sort()
      .reverse();
    for (const stale of backups.slice(keep)) {
      try { unlinkSync(resolve(dir, stale)); } catch { /* best-effort */ }
    }
  } catch { /* pruning is best-effort */ }
}
