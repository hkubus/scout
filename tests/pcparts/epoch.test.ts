import "./support/env";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { resolveMigrationsDir } from "../../server/pcparts/config";
import { openDb } from "../../server/pcparts/db";
import { NO_EPOCH, bumpEpoch, readEpoch } from "../../server/pcparts/epoch";
import { SqliteDatabase } from "../../server/pcparts/sqlite";
import { expect } from "./support/expect";

const dir = mkdtempSync(join(tmpdir(), "scout-pcparts-epoch-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("data epoch", () => {
  test("a fresh database starts at epoch 1 with no stats run", () => {
    const db = openDb(":memory:");
    const e = readEpoch(db.$client);
    expect(e.epoch).toBe(1);
    expect(e.statsVersion).toBe(0);
    expect(e.statsAt).toBeNull();
    expect(e.at).not.toBe("");
    db.$client.close();
  });

  test("bumpEpoch moves epoch; stats: true also moves stats_version and stats_at", () => {
    const db = openDb(":memory:");
    const a = readEpoch(db.$client);
    const b = bumpEpoch(db.$client);
    expect(b.epoch).toBe(a.epoch + 1);
    expect(b.statsVersion).toBe(a.statsVersion);
    expect(b.statsAt).toBe(a.statsAt);
    const c = bumpEpoch(db.$client, { stats: true, at: "2026-11-28T10:00:00.000Z" });
    expect(c).toEqual({ epoch: a.epoch + 2, statsVersion: a.statsVersion + 1, statsAt: "2026-11-28T10:00:00.000Z", at: "2026-11-28T10:00:00.000Z" });
    expect(readEpoch(db.$client)).toEqual(c);
    const d = bumpEpoch(db.$client, { at: "2026-11-28T11:00:00.000Z" });
    expect(d.statsAt).toBe("2026-11-28T10:00:00.000Z");
    expect(d.at).toBe("2026-11-28T11:00:00.000Z");
    db.$client.close();
  });

  test("a bump inside a rolled-back transaction leaves the epoch alone", () => {
    const db = openDb(":memory:");
    const before = readEpoch(db.$client);
    expect(() =>
      db.$client.transaction(() => {
        bumpEpoch(db.$client);
        throw new Error("boom");
      })(),
    ).toThrow("boom");
    expect(readEpoch(db.$client)).toEqual(before);
    db.$client.close();
  });

  test("the row is recreated if it was deleted", () => {
    const db = openDb(":memory:");
    db.$client.exec("DELETE FROM data_epoch");
    expect(readEpoch(db.$client)).toEqual(NO_EPOCH);
    expect(bumpEpoch(db.$client).epoch).toBe(1);
    db.$client.close();
  });

  test("only one row can exist", () => {
    const db = openDb(":memory:");
    expect(() => db.$client.exec("INSERT INTO data_epoch (id, epoch) VALUES (2, 5)")).toThrow(/CHECK/);
    db.$client.close();
  });

  test("works on a read-only connection and sees the writer's bumps", () => {
    const path = join(dir, "ro.db");
    const writer = openDb(path);
    const ro = openDb(path, { readOnly: true });
    const first = readEpoch(ro.$client);
    expect(first.epoch).toBe(readEpoch(writer.$client).epoch);
    bumpEpoch(writer.$client);
    expect(readEpoch(ro.$client).epoch).toBe(first.epoch + 1);
    expect(() => bumpEpoch(ro.$client)).toThrow();
    ro.$client.close();
    writer.$client.close();
  });

  test("a database without the table (not migrated to 0004) reads as zeros", () => {
    const path = join(dir, "old.db");
    const raw = new SqliteDatabase(path, { create: true });
    raw.exec("CREATE TABLE listings (id INTEGER PRIMARY KEY)");
    raw.close();
    const ro = new SqliteDatabase(path, { readonly: true });
    expect(readEpoch(ro)).toEqual(NO_EPOCH);
    expect(readEpoch(ro)).toEqual(NO_EPOCH);
    ro.close();
  });

  test("an upgraded database with baselines seeds stats_version 1 and stats_at", () => {
    const db = openDb(":memory:");
    db.$client.exec("DELETE FROM data_epoch");
    db.$client.exec(
      `INSERT INTO baselines (product_key, cond_group, subcat, window_days, ask_n, sold_n, computed_at)
       VALUES ('gpu:x', 'all', 'gpu', 30, 3, 0, '2026-11-20T00:00:00.000Z')`,
    );
    const seed = readFileSync(join(resolveMigrationsDir(), "0004_adorable_mysterio.sql"), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .find((s) => s.startsWith("INSERT INTO `data_epoch`"));
    expect(seed).toBeTruthy();
    db.$client.exec(seed!);
    const e = readEpoch(db.$client);
    expect(e.epoch).toBe(1);
    expect(e.statsVersion).toBe(1);
    expect(e.statsAt).toBe("2026-11-20T00:00:00.000Z");
    db.$client.close();
  });
});
