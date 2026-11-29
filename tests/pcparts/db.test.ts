import "./support/env";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { resolveMigrationsDir } from "../../server/pcparts/config";
import {
  applyPragmas,
  checkpointDb,
  dbFileInfo,
  ensureSchema,
  isBusyError,
  migrationLogLine,
  openDb,
  optimizeDb,
  schemaState,
} from "../../server/pcparts/db";
import { runDrizzleMigrations } from "../../server/pcparts/migrate";
import * as schema from "../../server/pcparts/schema";
import { SqliteDatabase } from "../../server/pcparts/sqlite";
import { expect } from "./support/expect";

const dir = mkdtempSync(join(tmpdir(), "scout-pcparts-db-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const tempPath = (name: string) => join(dir, `${name}.db`);

function olderDb(name: string): string {
  const migrations = resolveMigrationsDir();
  const upTo3 = join(dir, `migrations-0003-${name}`);
  mkdirSync(join(upTo3, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(0, 4);
  writeFileSync(join(upTo3, "meta/_journal.json"), JSON.stringify(journal));
  for (const e of journal.entries) cpSync(join(migrations, `${e.tag}.sql`), join(upTo3, `${e.tag}.sql`));
  const path = tempPath(name);
  const old = new SqliteDatabase(path, { create: true });
  old.exec("PRAGMA journal_mode = WAL;");
  runDrizzleMigrations(old, upTo3);
  old.close();
  return path;
}

describe("openDb pragmas", () => {
  test("applies the pragmas the shared DB relies on", () => {
    const db = openDb(tempPath("pragmas"));
    const p = (name: string) => Object.values(db.$client.query<Record<string, unknown>>(`PRAGMA ${name}`).get()!)[0];
    expect(p("journal_mode")).toBe("wal");
    expect(p("synchronous")).toBe(1); // NORMAL
    expect(p("busy_timeout")).toBeGreaterThan(0);
    expect(p("temp_store")).toBe(2); // MEMORY
    expect(p("foreign_keys")).toBe(1);
    expect(p("cache_size")).toBeLessThan(0); // negative = KiB
    expect(p("wal_autocheckpoint")).toBeGreaterThan(0);
    expect(p("mmap_size")).toBeGreaterThan(0);
    db.$client.close();
  });

  test(":memory: still migrates and has the effective view", () => {
    const db = openDb(":memory:");
    const view = db.$client.query("SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'listing_effective'").get();
    expect(view).toBeTruthy();
    expect(schemaState(db.$client)).toEqual({ migrations: 7, applied: 7, viewCurrent: true });
    db.$client.close();
  });

  test("a read-only connection refuses writes and pending migrations, but still reads", () => {
    const path = tempPath("reader");
    const writer = openDb(path);
    const db = openDb(path, { readOnly: true });
    expect(db.$client.query("SELECT COUNT(*) AS n FROM listings").get()).toEqual({ n: 0 });
    expect(() => db.$client.exec("INSERT INTO sweeps DEFAULT VALUES")).toThrow(/readonly|read-only/i);
    db.$client.close();
    writer.$client.close();

    const oldPath = olderDb("ro-pending");
    expect(() => openDb(oldPath, { readOnly: true })).toThrow(/needs an update/);
  });
});

describe("schema maintenance", () => {
  test("reopening an up-to-date DB takes no write lock", () => {
    const path = tempPath("nowrite");
    openDb(path).$client.close();
    const other = new SqliteDatabase(path);
    other.exec("PRAGMA busy_timeout = 0;");
    other.exec("BEGIN IMMEDIATE");
    try {
      const t = performance.now();
      const db = openDb(path, { busyTimeoutMs: 5_000 });
      const elapsed = performance.now() - t;
      expect(elapsed).toBeLessThan(1_000);
      expect(db.$client.query("SELECT COUNT(*) AS n FROM listing_effective").get()).toEqual({ n: 0 });
      db.$client.close();
    } finally {
      other.exec("COMMIT");
      other.close();
    }
  });

  test("a stale view is recreated, and a locked DB gives a readable error", () => {
    const path = tempPath("stale");
    const db = openDb(path);
    db.$client.exec("DROP VIEW listing_effective");
    db.$client.exec("CREATE VIEW listing_effective AS SELECT 1 AS x");
    expect(schemaState(db.$client).viewCurrent).toBe(false);
    db.$client.close();

    const blocked = new SqliteDatabase(path);
    blocked.exec("PRAGMA busy_timeout = 0;");
    blocked.exec("BEGIN IMMEDIATE");
    try {
      expect(() => openDb(path, { busyTimeoutMs: 50 })).toThrow(/locked by another process.*DB_BUSY_TIMEOUT_MS/s);
    } finally {
      blocked.exec("COMMIT");
      blocked.close();
    }

    const fixed = openDb(path);
    expect(schemaState(fixed.$client).viewCurrent).toBe(true);
    fixed.$client.close();
  });

  test("only one current classification per listing is allowed", () => {
    const db = openDb(":memory:");
    const cls = (id: number, isCurrent: boolean) =>
      db
        .insert(schema.classifications)
        .values({ listingId: id, model: "m", catalogVersion: "v", contentHash: "h", isCurrent } as never)
        .run();
    cls(1, false);
    cls(1, true);
    expect(() => cls(1, true)).toThrow(/UNIQUE constraint failed/);
    expect(
      db.$client
        .query("SELECT COUNT(*) n FROM (SELECT listing_id FROM classifications WHERE is_current = 1 GROUP BY 1 HAVING COUNT(*) > 1)")
        .get(),
    ).toEqual({ n: 0 });
    db.$client.close();
  });

  test("a migration that really fails still throws", () => {
    const path = tempPath("broken");
    const sqlite = new SqliteDatabase(path, { create: true });
    applyPragmas(sqlite);
    sqlite.exec("CREATE TABLE data_epoch (x)");
    expect(() => ensureSchema({ $client: sqlite } as never, sqlite)).toThrow(/data_epoch/);
    sqlite.close();
  });

  test("isBusyError recognises SQLite lock errors", () => {
    expect(isBusyError({ code: "SQLITE_BUSY", message: "x" })).toBe(true);
    expect(isBusyError({ errcode: 5, message: "x" })).toBe(true);
    expect(isBusyError({ errcode: 6, message: "x" })).toBe(true);
    expect(isBusyError(new Error("database is locked"))).toBe(true);
    expect(isBusyError(new Error("no such table"))).toBe(false);
    const wrapped = new Error("Failed to run the query", { cause: { code: "SQLITE_BUSY", message: "x" } });
    expect(isBusyError(wrapped)).toBe(true);
    expect(isBusyError(new Error("outer", { cause: new Error("middle", { cause: new Error("database is locked") }) }))).toBe(true);
    expect(isBusyError(null)).toBe(false);
  });

  test("an upgrade behind another process's write lock says so clearly", () => {
    const path = olderDb("upgrade-locked");
    const blocked = new SqliteDatabase(path);
    blocked.exec("PRAGMA busy_timeout = 0;");
    blocked.exec("BEGIN IMMEDIATE");
    try {
      expect(() => openDb(path, { busyTimeoutMs: 50, log: () => {} })).toThrow(/is locked by another process \(is the worker mid-sweep\?\)/);
    } finally {
      blocked.exec("COMMIT");
      blocked.close();
    }
  });

  test("upgrading an existing database logs one line; a new one stays quiet", () => {
    const lines: string[] = [];
    openDb(olderDb("upgrade-log"), { log: (l) => lines.push(l) }).$client.close();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[db\] upgraded .*upgrade-log\.db: applied 3 migrations \(4 -> 7\) in \d+\.\d s$/);
    openDb(tempPath("fresh-quiet"), { log: (l) => lines.push(l) }).$client.close();
    openDb(":memory:", { log: (l) => lines.push(l) }).$client.close();
    expect(lines).toHaveLength(1);
    expect(migrationLogLine("/x/pcparts.sqlite", 6, 7, 420)).toBe("[db] upgraded /x/pcparts.sqlite: applied 1 migration (6 -> 7) in 0.4 s");
  });

  test("mustExist refuses to create a database where none is", () => {
    const path = join(dir, "nowhere", "pcparts.sqlite");
    expect(() => openDb(path, { mustExist: true })).toThrow(/^no database at .*nowhere\/pcparts\.sqlite; set SCOUT_PCPARTS_DB_PATH/);
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
    const made = tempPath("exists");
    openDb(made).$client.close();
    const db = openDb(made, { mustExist: true });
    expect(schemaState(db.$client).viewCurrent).toBe(true);
    db.$client.close();
    expect(() => openDb(":memory:", { mustExist: true }).$client.close()).not.toThrow();
  });
});

describe("maintenance helpers", () => {
  test("optimizeDb runs cleanly", () => {
    const db = openDb(tempPath("optimize"));
    db.insert(schema.listings)
      .values({ id: 1, url: "u", title: "t", categoryId: 1, subcat: "gpu", raw: "{}", contentHash: "h", changeHash: "c" })
      .run();
    expect(() => optimizeDb(db)).not.toThrow();
    const t = performance.now();
    optimizeDb(db);
    expect(performance.now() - t).toBeLessThan(500);
    db.$client.close();
  });

  test("checkpointDb folds the WAL back into the main file", () => {
    const path = tempPath("checkpoint");
    const db = openDb(path);
    for (let i = 1; i <= 200; i++) {
      db.insert(schema.listings)
        .values({ id: i, url: `u${i}`, title: `t${i}`, description: "x".repeat(500), categoryId: 1, subcat: "gpu", raw: "{}", contentHash: "h", changeHash: "c" })
        .run();
    }
    expect(dbFileInfo(db, path).walBytes).toBeGreaterThan(0);
    expect(checkpointDb(db, "TRUNCATE")).toBe(true);
    expect(dbFileInfo(db, path).walBytes).toBe(0);
    db.$client.close();
  });

  test("dbFileInfo reports the on-disk footprint", () => {
    const path = tempPath("info");
    const db = openDb(path);
    const info = dbFileInfo(db, path);
    expect(info.path).toBe(path);
    expect(info.bytes).toBeGreaterThan(0);
    expect(info.pageSize).toBe(4096);
    expect(info.pageCount).toBeGreaterThan(0);
    expect(info.journalMode).toBe("wal");
    expect(info.cacheKb).toBeGreaterThan(0);
    db.$client.close();
  });
});
