import "./support/env";
import { after, describe, test } from "node:test";
import { expect } from "./support/expect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorkerLock, defaultLockPath, lockExists } from "../../server/pcparts/lock";

const dir = mkdtempSync(join(tmpdir(), "olx-lock-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const lockPath = () => join(dir, `worker-${++n}.lock`);

describe("worker lock", () => {
  test("the first process takes it and writes its pid", () => {
    const path = lockPath();
    const r = acquireWorkerLock(path, { pid: 111 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: 111 });
    expect(lockExists(path)?.pid).toBe(111);
  });

  test("a second live worker is refused, with the holder reported", () => {
    const path = lockPath();
    expect(acquireWorkerLock(path, { pid: 111, isAlive: () => true }).ok).toBe(true);
    const second = acquireWorkerLock(path, { pid: 222, isAlive: () => true });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.holder).toMatchObject({ pid: 111 });
    expect(second.path).toBe(path);
  });

  test("a lock left by a dead process is taken over", () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 999_999, startedAt: "2026-01-01T00:00:00Z" }));
    const r = acquireWorkerLock(path, { pid: 42, isAlive: () => false });
    expect(r.ok).toBe(true);
    expect(lockExists(path)?.pid).toBe(42);
  });

  test("release removes the file only while we own it", () => {
    const path = lockPath();
    const r = acquireWorkerLock(path, { pid: 7, isAlive: () => true });
    if (!r.ok) throw new Error("expected the lock");
    r.lock.release();
    expect(existsSync(path)).toBe(false);

    const again = acquireWorkerLock(path, { pid: 7, isAlive: () => true });
    if (!again.ok) throw new Error("expected the lock");
    // Another process took over (should never happen for a live owner, but be defensive).
    writeFileSync(path, JSON.stringify({ pid: 8, startedAt: "2026-01-01T00:00:00Z" }));
    again.lock.release();
    expect(lockExists(path)?.pid).toBe(8);
  });

  test("the default location sits next to the DB file", () => {
    expect(defaultLockPath("/var/data/olx.db")).toBe("/var/data/worker.lock");
  });
});
