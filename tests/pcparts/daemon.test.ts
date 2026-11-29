import "./support/env";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "./support/expect";
import { isoNow, openDb, readEpoch, schema, type DB } from "../../server/pcparts";
import { markSweepInterrupted, recoverRunningSweeps, startDaemon, type DaemonDeps, type DaemonHandle } from "../../server/pcparts/daemon";
import { setLogLevel } from "../../server/pcparts/log";

setLogLevel("error"); // the daemon is chatty; tests assert behaviour, not log lines

const clockStart = Date.parse("2026-11-23T10:00:00.000Z");

function insertSweep(db: DB, opts: { startedAt: string; status?: string; finishedAt?: string | null }) {
  return db.insert(schema.sweeps).values({ startedAt: opts.startedAt, status: opts.status ?? "running", finishedAt: opts.finishedAt ?? null }).returning().get();
}

function sweepStatus(db: DB, id: number): string {
  return (db.$client.query<{ status: string }, [number]>("SELECT status FROM sweeps WHERE id = ?").get(id) as { status: string }).status;
}

/** Fake clock: every `sleep` advances it, so loops run at (simulated) full speed. */
function fakeDeps(over: Partial<DaemonDeps> = {}) {
  const state = { clock: clockStart, sleeps: [] as number[], handle: null as DaemonHandle | null };
  const deps: DaemonDeps = {
    runSweep: async () => ({ sweepId: 1, status: "ok" }),
    classifyPending: async () => ({ processed: 0, failed: 0, photoPasses: 0, review: 0, cost: 0, reused: 0 }),
    computeStats: () => ({ ok: true }),
    optimize: () => {},
    pendingCount: () => 0,
    now: () => state.clock,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      state.clock += ms;
      // Yield a macrotask: a promise that resolves in the microtask queue would starve timers.
      await new Promise<void>((res) => setTimeout(res, 0));
    },
    ...over,
  };
  return { deps, state };
}

describe("sweep recovery after a crash", () => {
  test("a 'running' row from a dead process is closed as interrupted", () => {
    const db = openDb(":memory:");
    const stale = insertSweep(db, { startedAt: new Date(clockStart - 2 * 3_600_000).toISOString() });
    const done = insertSweep(db, { startedAt: new Date(clockStart - 3 * 3_600_000).toISOString(), status: "ok", finishedAt: new Date(clockStart - 2 * 3_600_000).toISOString() });

    const epoch = readEpoch(db.$client).epoch;
    const r = recoverRunningSweeps(db, { now: clockStart });
    expect(r).toEqual({ recovered: 1, active: 0 });
    expect(readEpoch(db.$client).epoch).toBe(epoch + 1); // the dashboard stops showing it as running
    expect(sweepStatus(db, stale.id)).toBe("interrupted");
    expect(sweepStatus(db, done.id)).toBe("ok");
    const row = db.$client.query<{ finished_at: string; error: string }, [number]>("SELECT finished_at, error FROM sweeps WHERE id = ?").get(stale.id)!;
    expect(row.finished_at).toBe(new Date(clockStart).toISOString());
    expect(row.error).toContain("interrupted");
  });

  test("a recent row is left alone when a lease is given (another process may own it)", () => {
    const db = openDb(":memory:");
    const fresh = insertSweep(db, { startedAt: new Date(clockStart - 60_000).toISOString() });
    expect(recoverRunningSweeps(db, { now: clockStart, olderThanMs: 30 * 60_000 })).toEqual({ recovered: 0, active: 1 });
    expect(sweepStatus(db, fresh.id)).toBe("running");
  });

  test("only 'running' rows can be marked interrupted", () => {
    const db = openDb(":memory:");
    const ok = insertSweep(db, { startedAt: isoNow(), status: "ok", finishedAt: isoNow() });
    const epoch = readEpoch(db.$client).epoch;
    expect(markSweepInterrupted(db, ok.id, "nope")).toBe(false);
    expect(readEpoch(db.$client).epoch).toBe(epoch);
    expect(sweepStatus(db, ok.id)).toBe("ok");
  });
});

describe("daemon loops", () => {
  test("sweeps run one at a time and are spaced by the interval", async () => {
    const db = openDb(":memory:");
    let concurrent = 0;
    let maxConcurrent = 0;
    let count = 0;
    const starts: number[] = [];
    const { deps, state } = fakeDeps({
      runSweep: async (db) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        count++;
        starts.push(state.clock);
        const row = insertSweep(db, { startedAt: new Date(state.clock).toISOString(), status: "ok", finishedAt: new Date(state.clock).toISOString() });
        await delay(5); // a real sweep takes hours; the loop must still wait for it
        concurrent--;
        return { sweepId: row.id, status: "ok" as const };
      },
    });
    // Stop once three sweeps have happened.
    const baseSleep = deps.sleep;
    deps.sleep = async (ms, signal) => {
      await baseSleep(ms, signal);
      if (count >= 3) void state.handle?.stop("test");
    };

    state.handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    await state.handle.done;

    expect(count).toBe(3);
    expect(maxConcurrent).toBe(1);
    expect(db.$client.query("SELECT COUNT(*) AS n FROM sweeps").get()).toEqual({ n: 3 });
    // Each sweep starts a full interval (24 h) after the previous one, never sooner.
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(24 * 3_600_000);
  });

  test("a crashing sweep is retried instead of killing the loop", async () => {
    const db = openDb(":memory:");
    let attempts = 0;
    const { deps, state } = fakeDeps({
      runSweep: async () => {
        attempts++;
        throw new Error("OLX is down");
      },
    });
    const baseSleep = deps.sleep;
    deps.sleep = async (ms, signal) => {
      await baseSleep(ms, signal);
      if (attempts >= 3) void state.handle?.stop("test");
    };

    state.handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    await state.handle.done;
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(db.$client.query("SELECT COUNT(*) AS n FROM sweeps").get()).toEqual({ n: 0 }); // the fake never inserted a row
  });

  test("a sweep still running at shutdown is marked interrupted", async () => {
    const db = openDb(":memory:");
    let started: number | null = null;
    let release: () => void = () => {};
    let sweepStarted: () => void = () => {};
    const running = new Promise<void>((res) => (sweepStarted = res));
    const { deps, state } = fakeDeps({
      runSweep: (db) => {
        const row = insertSweep(db, { startedAt: new Date(state.clock).toISOString() });
        started = row.id;
        sweepStarted();
        // Ignores the stop signal and never finishes on its own: only the grace can end it.
        return new Promise((res) => (release = () => res({ sweepId: row.id, status: "ok" as const })));
      },
    });

    const handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    state.handle = handle;
    await running;
    expect(started).not.toBeNull();

    await handle.stop("SIGTERM");
    expect(sweepStatus(db, started!)).toBe("interrupted");
    const err = db.$client.query<{ error: string }, [number]>("SELECT error FROM sweeps WHERE id = ?").get(started!)!;
    expect(err.error).toContain("SIGTERM");
    release();
  });

  test("a stop cancels the sweep instead of waiting out the grace period", async () => {
    const db = openDb(":memory:");
    let sweepStarted: () => void = () => {};
    const running = new Promise<void>((res) => (sweepStarted = res));
    let stats = 0;
    let sawSignal = false;
    const { deps, state } = fakeDeps({
      computeStats: () => void stats++,
      // Like the real runSweep with OLX unreachable: retrying forever until the stop aborts it,
      // then closing its own row as interrupted.
      runSweep: (db, opts) => {
        const row = insertSweep(db, { startedAt: new Date(state.clock).toISOString() });
        sawSignal = opts.signal instanceof AbortSignal;
        sweepStarted();
        return new Promise((res) =>
          opts.signal!.addEventListener(
            "abort",
            () => {
              db.$client.query("UPDATE sweeps SET status = 'interrupted', error = 'interrupted — worker stopped' WHERE id = ?").run(row.id);
              res({ sweepId: row.id, status: "interrupted" as const });
            },
            { once: true },
          ),
        );
      },
    });
    const handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 600_000 });
    state.handle = handle;
    await running;
    expect(sawSignal).toBe(true);
    const outcome = await Promise.race([
      handle.stop("SIGTERM").then(() => "stopped" as const),
      new Promise<"still waiting">((res) => setTimeout(() => res("still waiting"), 5_000).unref()),
    ]);
    expect(outcome).toBe("stopped"); // not the ten-minute grace
    expect(stats).toBe(0); // no stats run on the way out
    expect(db.$client.query("SELECT status, error FROM sweeps").all()).toEqual([{ status: "interrupted", error: "interrupted — worker stopped" }]);
  });

  test("waiting for a sweep another process owns, rather than starting a second one", async () => {
    const db = openDb(":memory:");
    insertSweep(db, { startedAt: new Date(clockStart - 5 * 60_000).toISOString() }); // foreign running sweep
    let sweeps = 0;
    const { deps, state } = fakeDeps({
      runSweep: async () => {
        sweeps++;
        return { sweepId: 1, status: "ok" as const };
      },
    });
    const baseSleep = deps.sleep;
    deps.sleep = async (ms, signal) => {
      await baseSleep(ms, signal);
      if (state.sleeps.length >= 2) void state.handle?.stop("test");
    };

    state.handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    await state.handle.done;
    expect(sweeps).toBe(0);
    expect(state.sleeps[0]).toBe(5 * 60_000); // waits and retries instead of overlapping
  });

  test("classification stays off without a key and does not spin", async () => {
    const db = openDb(":memory:");
    const { deps, state } = fakeDeps({
      runSweep: async () => {
        const row = insertSweep(db, { startedAt: new Date(state.clock).toISOString(), status: "ok", finishedAt: new Date(state.clock).toISOString() });
        return { sweepId: row.id, status: "ok" as const };
      },
    });
    const baseSleep = deps.sleep;
    deps.sleep = async (ms, signal) => {
      await baseSleep(ms, signal);
      if (state.sleeps.length >= 6) void state.handle?.stop("test");
    };
    state.handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    await state.handle.done;
    expect(state.sleeps).toContain(10 * 60_000); // classify loop: idle wait, not a busy loop
  });

  test("stop() is idempotent and resolves done once", async () => {
    const db = openDb(":memory:");
    const { deps, state } = fakeDeps();
    const handle = startDaemon(db, { deps, lock: null, keepDbOpen: true, graceMs: 0 });
    state.handle = handle;
    const [a, b] = await Promise.all([handle.stop("one"), handle.stop("two")]);
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();
    await handle.done;
  });
});
