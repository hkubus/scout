// `compact --apply --vacuum`: the room is checked in the directory VACUUM's temporary copy really
// goes to, including when that directory is set in .env.
import "./support/env";
import { after, describe, test } from "node:test";
import { expect } from "./support/expect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type DB } from "../../server/pcparts";
import { planVacuum, vacuumDb } from "../../server/pcparts/compact";

const dir = mkdtempSync(join(tmpdir(), "scout-pcparts-vacuum-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function setup(name: string) {
  const path = join(dir, `${name}.db`);
  const db = openDb(path);
  const s = db.$client;
  s.exec("CREATE TABLE filler(id INTEGER PRIMARY KEY, b BLOB)");
  const ins = s.prepare("INSERT INTO filler(b) VALUES (randomblob(4000))");
  s.transaction(() => {
    for (let i = 0; i < 600; i++) ins.run();
  })();
  s.exec("DELETE FROM filler WHERE id % 2 = 0");
  const tempDir = join(dir, `${name}-tmp`);
  mkdirSync(tempDir);
  const env: Record<string, string | undefined> = { SQLITE_TMPDIR: tempDir };
  return { db, path, tempDir, env };
}

const tempStoreDir = (db: DB) => db.$client.query<{ temp_store_directory: string }, []>("PRAGMA temp_store_directory").get()?.temp_store_directory ?? null;

/** Record SQLite's temp directory at the moment VACUUM runs; `ignore` drops matching statements. */
function spyExec(db: DB, ignore?: RegExp) {
  const s = db.$client;
  const exec = s.exec.bind(s);
  const seen: { vacuumIn?: string | null; ran: string[] } = { ran: [] };
  s.exec = ((sql: string) => {
    if (ignore?.test(sql)) return undefined;
    if (/^VACUUM\b/.test(sql)) seen.vacuumIn = tempStoreDir(db);
    seen.ran.push(sql);
    return exec(sql);
  }) as typeof s.exec;
  return seen;
}

describe("vacuum", () => {
  // SQLite reads SQLITE_TMPDIR from the C environment, which a value from .env never reaches: the
  // room used to be checked in that directory while the copy went to /var/tmp.
  test("puts the temporary copy where it checked for room, a directory set in .env included", () => {
    const { db, path, tempDir, env } = setup("dotenv");
    expect(planVacuum(path, env).tempDir).toBe(tempDir);
    const seen = spyExec(db);
    const r = vacuumDb(db, path, env);
    expect(seen.vacuumIn).toBe(tempDir);
    expect(r.afterBytes).toBeLessThan(r.beforeBytes);
    // and the process's setting is SQLite's own choice again afterwards
    expect(tempStoreDir(db)).toBeNull();
    db.$client.close();
  });

  test("refuses, and leaves SQLite's setting alone, where SQLite cannot be pointed at that directory", () => {
    const { db, path, tempDir, env } = setup("ignored");
    const seen = spyExec(db, /^PRAGMA temp_store_directory = '.+'/);
    expect(() => vacuumDb(db, path, env)).toThrow(`its copy might not go to ${tempDir}`);
    expect(seen.ran.some((sql) => /^VACUUM\b/.test(sql))).toBe(false);
    expect(tempStoreDir(db)).toBeNull();
    db.$client.close();
  });
});
