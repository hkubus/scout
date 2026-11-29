import "./support/env";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveMigrationsDir } from "../../server/pcparts/config";
import { readMigrationJournal } from "../../server/pcparts/migrate";
import { SqliteDatabase } from "../../server/pcparts/sqlite";
import { expect } from "./support/expect";

const EXPECTED_MIGRATION_HASHES: Record<string, string> = {
  "0000_init.sql": "96a67f50ae9ac92f9266a092d769e748e2db34e258cfdce041b4aba5a582a280",
  "0001_odd_spectrum.sql": "3aeb101bb099ef9bd735a467e5132822850caccc5da5207cd416a463ecceb201",
  "0002_minor_jean_grey.sql": "6449fc5956fb2c354f3697eb9473f619fa55c6782bded95e97c78d649bba1144",
  "0003_deep_lady_bullseye.sql": "9e6f98de48ccdf7385e33bc92825504b2f21c333ea091efe57e7ba9e00713daa",
  "0004_adorable_mysterio.sql": "e4e25c962c57b85c3dbe06f377fe02d4aba0f81950b6e6ac1b63f3f5bb1a69d1",
  "0005_first_mac_gargan.sql": "19abfaded1052cb2876223e2fa25bde5925c4e34b7bda49d4a39fef211acfaa6",
  "0006_violet_wendell_vaughn.sql": "77d80b1dda3e086cf8bb01486e77ed12389814ddb65eb28219fa60623a351563",
  "meta/_journal.json": "d5026a18fe97ba0cbefa41912e2504631f72566e491bcc225d6b8d1008d7ef85",
};

describe("pcparts sqlite adapter", () => {
  test("get() returns null for missing rows and plain objects for hits", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    expect(db.query("SELECT * FROM t WHERE id = ?1").get(1)).toBeNull();
    db.query("INSERT INTO t (id, name) VALUES (?1, ?2)").run(1, "gpu");
    const row = db.query<{ id: number; name: string }>("SELECT * FROM t WHERE id = ?1").get(1);
    expect(row).toEqual({ id: 1, name: "gpu" });
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    db.close();
  });

  test("rejects booleans and undefined bind parameters", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE t (v INTEGER)");
    const st = db.prepare("INSERT INTO t (v) VALUES (?1)");
    expect(() => st.run(true)).toThrow();
    expect(() => st.run(undefined)).toThrow();
    db.close();
  });

  test("supports ?NNN params, RETURNING, values(), and iterate()", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE t (a INTEGER, b TEXT)");
    const ret = db
      .query<{ a: number; b: string }>("INSERT INTO t (a, b) VALUES (?2, ?1) RETURNING a, b")
      .get("hello", 42);
    expect(ret).toEqual({ a: 42, b: "hello" });

    const q = db.query<{ a: number; b: string }>("SELECT a, b FROM t");
    expect(q.values()).toEqual([[42, "hello"]]);
    // values() must not leave the statement stuck in array mode
    expect(q.all()).toEqual([{ a: 42, b: "hello" }]);
    expect([...q.iterate()]).toEqual([{ a: 42, b: "hello" }]);
    db.close();
  });

  test("supports nested transactions with SAVEPOINTs and argument forwarding", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    const add = (id: number) => db.query("INSERT INTO t (id) VALUES (?1)").run(id);

    const inner = db.transaction((id: number, fail: boolean) => {
      add(id);
      if (fail) throw new Error("inner fail");
      return id * 10;
    });

    const outer = db.transaction((base: number) => {
      add(base);
      expect(() => inner(base + 1, true)).toThrow("inner fail");
      return inner(base + 2, false);
    });

    expect(outer.immediate(10)).toBe(120);
    expect(db.query<{ id: number }>("SELECT id FROM t ORDER BY id").all()).toEqual([{ id: 10 }, { id: 12 }]);
    db.close();
  });
});

describe("pcparts migrations pin", () => {
  test("all 7 shipped migrations and _journal.json match olxdemon 5c16dd4 sha256", () => {
    const dir = resolveMigrationsDir();
    for (const [rel, expected] of Object.entries(EXPECTED_MIGRATION_HASHES)) {
      const actual = createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex");
      expect(actual).toBe(expected);
    }
    const journal = readMigrationJournal(dir);
    expect(journal.entries).toHaveLength(7);
    for (let i = 1; i < journal.entries.length; i++) {
      expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
    }
  });
});
