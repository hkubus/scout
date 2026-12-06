import { bumpEpoch, catalogVersion, checkpointDb, config, describeConfig, incrementalVacuum, openDb, optimizeDb, readEpoch, shrinkMemory, validateConfig, type DB } from "./index";
import { classifyPending, clearRepostIndex, spentToday, type ClassifyOptions, type ClassifyResult } from "./classify";
import { compactObservations, pruneHistory } from "./compact";
import { isLocalClassifierAvailable, unloadLocalClassifier } from "./localClassifier";
import { runSweep, type SweepResult } from "./crawler";
import { acquireWorkerLock, defaultLockPath, type WorkerLock } from "./lock";
import { formatDuration, log } from "./log";
import { idleBackoffMs, msUntilNextMarketDay, msUntilNextSweep, nextSweepAt, sleep } from "./schedule";
import { pendingCount } from "./status";
import { computeStats } from "./computeStats";

/** The work the daemon schedules; injectable so tests can run it without OLX or Jev. */
export type DaemonDeps = {
  /** `signal` aborts on stop: the sweep ends at its next request and closes its row as interrupted. */
  runSweep: (db: DB, opts: { subcats?: string[]; signal?: AbortSignal }) => Promise<Pick<SweepResult, "sweepId" | "status">>;
  classifyPending: (db: DB, opts: ClassifyOptions) => Promise<ClassifyResult>;
  computeStats: (db: DB) => unknown;
  optimize: (db: DB) => void;
  pendingCount: (db: DB) => number;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const defaultDeps: DaemonDeps = {
  runSweep: (db, opts) => runSweep(db, opts),
  classifyPending,
  computeStats,
  optimize: optimizeDb,
  pendingCount,
  now: () => Date.now(),
  sleep,
};

export type DaemonOptions = {
  deps?: Partial<DaemonDeps>;
  /** Extra way to stop the daemon (signal handlers call `stop`). */
  signal?: AbortSignal;
  /** Leave the DB connection open on shutdown (tests that keep using it). */
  keepDbOpen?: boolean;
  /** `undefined` (default) takes the pid lock; `null` disables it (tests). */
  lock?: WorkerLock | null;
  /** How long in-flight work may finish on stop (default config.shutdownGraceMs). */
  graceMs?: number;
  /** Classify only listings from these subcategories. */
  subcats?: string[];
};

export type DaemonHandle = {
  /** Resolves once every loop has stopped and the DB has been tidied up. */
  done: Promise<void>;
  /** Stop gracefully (idempotent); resolves when the shutdown finished. */
  stop(reason?: string): Promise<void>;
  isSweeping(): boolean;
  signal: AbortSignal;
};

// ---------------------------------------------------------------------------
// Sweep bookkeeping

export type SweepSummary = { id: number; status: string; startedAt: string; error: string | null };

const SWEEP_COLUMNS = "id, status, started_at AS startedAt, error";

function lastSweep(db: DB): SweepSummary | null {
  return db.$client.query<SweepSummary, []>(`SELECT ${SWEEP_COLUMNS} FROM sweeps ORDER BY id DESC LIMIT 1`).get() ?? null;
}

function runningSweep(db: DB): SweepSummary | null {
  return db.$client.query<SweepSummary, []>(`SELECT ${SWEEP_COLUMNS} FROM sweeps WHERE status = 'running' ORDER BY id DESC LIMIT 1`).get() ?? null;
}

/** Close a sweep row that no live process is working on any more. */
export function markSweepInterrupted(db: DB, sweepId: number, reason = "interrupted", now = Date.now()): boolean {
  const r = db.$client
    .query("UPDATE sweeps SET status = 'interrupted', error = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .run(reason, new Date(now).toISOString(), sweepId);
  if (r.changes > 0) bumpEpoch(db.$client); // the dashboard stops showing a running sweep
  return r.changes > 0;
}

/**
 * A crash (OOM, kill -9, a closed laptop) leaves the last sweep at status 'running' forever,
 * which makes the dashboard claim a sweep is in progress and stops the scheduler from starting
 * a new one. Rows older than `olderThanMs` (default 0 — we hold the worker lock, so nothing else
 * can be sweeping) are closed as interrupted.
 */
export function recoverRunningSweeps(
  db: DB,
  opts: { olderThanMs?: number; now?: number; reason?: string } = {},
): { recovered: number; active: number } {
  const now = opts.now ?? Date.now();
  const olderThanMs = opts.olderThanMs ?? 0;
  const rows = db.$client.query<SweepSummary, []>(`SELECT ${SWEEP_COLUMNS} FROM sweeps WHERE status = 'running'`).all();
  let recovered = 0;
  let active = 0;
  for (const r of rows) {
    const age = now - Date.parse(r.startedAt);
    if (!Number.isFinite(age) || age >= olderThanMs) {
      const reason = opts.reason ?? `interrupted — no worker was running (recovered after ${formatDuration(Math.max(0, age))})`;
      if (markSweepInterrupted(db, r.id, reason, now)) {
        recovered++;
        log.warn("sweep recovered as interrupted", { sweep: r.id, startedAt: r.startedAt, ranFor: formatDuration(Math.max(0, age)) });
      }
    } else active++;
  }
  return { recovered, active };
}

// ---------------------------------------------------------------------------
// Daemon

/**
 * Long-running worker: a periodic full sweep (spaced from the *start* of the previous attempt,
 * so a slow sweep doesn't drift the schedule), a continuous Jev loop bounded by the daily budget,
 * and periodic stats refreshes.
 *
 * Every loop is isolated and supervised: a crash inside one is logged and the loop is restarted
 * with backoff, so a broken classifier can't stop the crawler (or vice versa).
 */
export function startDaemon(db: DB, opts: DaemonOptions = {}): DaemonHandle {
  const deps: DaemonDeps = { ...defaultDeps, ...opts.deps };
  const ac = new AbortController();
  const lock = opts.lock ?? null;
  const counters = { sweeps: 0, classified: 0, failedClassifications: 0, restarts: 0 };

  let stopping: Promise<void> | null = null;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((res) => (resolveDone = res));
  let sweepTask: Promise<unknown> | null = null;
  let classifyTask: Promise<unknown> | null = null;
  let currentSweepId: number | null = null;
  let lastStatsAt = 0;

  const statsSoon = (force = false) => {
    if (!force && deps.now() - lastStatsAt < 10 * 60_000) return;
    lastStatsAt = deps.now();
    const t = log.timer("stats");
    try {
      log.info("stats refreshed", { result: deps.computeStats(db), ms: Number(t.ms().toFixed(1)) });
    } catch (e) {
      t.fail("stats refresh failed", e);
    }
  };

  /** Run one loop until abort, restarting it with backoff if it throws something uncaught. */
  const supervise = async (name: string, fn: () => Promise<void>) => {
    while (!ac.signal.aborted) {
      try {
        await fn();
        return; // clean exit: only happens on abort
      } catch (e) {
        counters.restarts++;
        const backoff = idleBackoffMs(counters.restarts);
        log.error(`${name} loop crashed — restarting`, { backoffMs: backoff, error: (e as Error)?.message ?? String(e) });
        await deps.sleep(backoff, ac.signal);
      }
    }
  };

  const sweepLoop = async () => {
    let failures = 0;
    while (!ac.signal.aborted) {
      // A row left at 'running' means another process owns a sweep (a one-off `bun run sweep`):
      // never run two sweeps at once, wait for it.
      const other = runningSweep(db);
      if (other) {
        log.warn("sweep: another sweep is already running, waiting", {
          sweep: other.id,
          startedAt: other.startedAt,
          age: formatDuration(Math.max(0, deps.now() - Date.parse(other.startedAt))),
        });
        await deps.sleep(5 * 60_000, ac.signal);
        continue;
      }
      const last = lastSweep(db);
      const lastAttempt = last ? { startedAt: Date.parse(last.startedAt), status: last.status } : null;
      const due = msUntilNextSweep(lastAttempt, { intervalHours: config.sweepIntervalHours, now: deps.now() });
      if (due > 0) {
        const at = new Date(nextSweepAt(lastAttempt, { intervalHours: config.sweepIntervalHours, now: deps.now() })).toISOString();
        log.info("sweep: waiting for the next one", { nextIn: formatDuration(due), nextAt: at });
        await deps.sleep(due, ac.signal);
        continue;
      }

      const timer = log.timer("sweep");
      let ok = false;
      sweepTask = (async () => {
        try {
          const r = await deps.runSweep(db, { subcats: opts.subcats, signal: ac.signal });
          currentSweepId = r.sweepId;
          counters.sweeps++;
          ok = true;
          timer.done("sweep finished", { sweep: r.sweepId, status: r.status });
        } catch (e) {
          timer.fail("sweep crashed", e);
        }
      })();
      await sweepTask;
      sweepTask = null;
      currentSweepId = null;
      if (ac.signal.aborted) break; // stopped mid-sweep: no stats run or maintenance on the way out
      if (!ok) {
        // A sweep that failed before it could record itself would otherwise be retried in a
        // tight loop: back off like any other idle/failing loop.
        failures++;
        const backoff = idleBackoffMs(failures);
        log.warn("sweep: failed, retrying later", { backoffMs: backoff, failures });
        await deps.sleep(backoff, ac.signal);
        continue;
      }
      failures = 0;
      statsSoon(true); // always recompute stats after a sweep
      try {
        const pruned = pruneHistory(db, { apply: true, maxBatches: 25 });
        if (pruned.deadClassifications || pruned.oldJevCalls) {
          log.info("post-sweep prune", {
            deadClassifications: pruned.deadClassifications,
            oldJevCalls: pruned.oldJevCalls,
            complete: pruned.complete,
            ms: pruned.ms,
          });
        }
        const compacted = compactObservations(db, { apply: true, maxBatches: 25 });
        if (compacted.compacted) {
          log.info("post-sweep compact", { compacted: compacted.compacted, complete: compacted.complete, ms: compacted.ms });
        }
        incrementalVacuum(db, 2000);
        deps.optimize(db);
        if (!checkpointDb(db)) log.debug("wal checkpoint deferred (a reader held the WAL)");
        shrinkMemory(db);
      } catch (e) {
        log.warn("post-sweep maintenance failed", { error: (e as Error)?.message ?? String(e) });
      }
    }
  };

  const classifyLoop = async () => {
    let idle = 0;
    let warnedNoKey = false;
    let lastIdleKey: string | null = null;
    let lastIdleAt = 0;
    const customClassify = opts.deps?.classifyPending !== undefined;
    const releaseIdleMemory = async () => {
      clearRepostIndex(db);
      await unloadLocalClassifier();
      shrinkMemory(db);
    };
    while (!ac.signal.aborted) {
      if (!config.openrouterKey && !isLocalClassifierAvailable()) {
        if (!warnedNoKey) {
          log.warn("classification disabled — OPENROUTER_API_KEY is not set and no local ONNX model found");
          warnedNoKey = true;
        }
        await releaseIdleMemory();
        await deps.sleep(10 * 60_000, ac.signal);
        continue;
      }
      // When already idle and neither the DB epoch nor catalog changed, skip scanning
      // listings every 5 minutes (still re-check every 30 min for 24h failure retries).
      if (!customClassify && idle > 0 && lastIdleKey !== null) {
        const currentKey = `${readEpoch(db.$client).epoch}|${catalogVersion()}`;
        if (currentKey === lastIdleKey && deps.now() - lastIdleAt < 30 * 60_000) {
          await deps.sleep(idleBackoffMs(idle), ac.signal);
          continue;
        }
      }
      let r: ClassifyResult;
      const task = (async () => deps.classifyPending(db, { limit: 400, subcats: opts.subcats, signal: ac.signal }))();
      classifyTask = task;
      try {
        r = await task;
        counters.classified += r.processed;
        counters.failedClassifications += r.failed;
      } catch (e) {
        counters.failedClassifications++;
        idle++;
        log.error("classify batch failed", { backoffMs: idleBackoffMs(idle), error: (e as Error)?.message ?? String(e) });
        await deps.sleep(idleBackoffMs(idle), ac.signal);
        continue;
      } finally {
        classifyTask = null;
      }

      if (r.stoppedBy === "signal") return;
      if (r.stoppedBy === "budget") {
        // The cap resets at midnight Europe/Warsaw: release model/index RAM before sleeping.
        await releaseIdleMemory();
        const ms = msUntilNextMarketDay(deps.now()) + 60_000;
        log.warn("jev: daily budget reached — pausing classification", {
          spent: Number(spentToday(db).toFixed(4)),
          cap: config.jevDailyCapUsd,
          resumeIn: formatDuration(ms),
        });
        await deps.sleep(ms, ac.signal);
        idle = 0;
        lastIdleKey = null;
        continue;
      }
      if (r.stoppedBy === "auth") {
        await releaseIdleMemory();
        log.error("jev: authentication/billing problem — pausing classification for 30m");
        await deps.sleep(30 * 60_000, ac.signal);
        continue;
      }
      if (r.processed === 0) {
        idle++;
        lastIdleKey = `${readEpoch(db.$client).epoch}|${catalogVersion()}`;
        lastIdleAt = deps.now();
        // Queue drained: release ONNX session, RepostIndex, and SQLite cache pages until next sweep.
        if (idle === 1) await releaseIdleMemory();
        await deps.sleep(idleBackoffMs(idle), ac.signal); // backpressure: no busy loop on an empty queue
      } else {
        idle = 0;
        lastIdleKey = null;
        statsSoon();
        await deps.sleep(250, ac.signal); // let the DB breathe between batches
      }
    }
  };

  const heartbeatLoop = async () => {
    let lastOptimizeAt = deps.now();
    /** Keep the planner statistics fresh as the DB grows (cheap: `PRAGMA optimize` is a no-op when nothing changed). */
    const maybeOptimize = () => {
      if (config.dbOptimizeMinutes <= 0) return;
      if (deps.now() - lastOptimizeAt < config.dbOptimizeMinutes * 60_000) return;
      lastOptimizeAt = deps.now();
      const t = log.timer("db optimize");
      try {
        deps.optimize(db);
        t.done("planner statistics refreshed");
      } catch (e) {
        t.fail("planner statistics refresh failed", e);
      }
    };
    const minutes = config.heartbeatMinutes;
    if (minutes <= 0) {
      log.debug("heartbeat disabled");
      await new Promise<void>((res) => ac.signal.addEventListener("abort", () => res(), { once: true }));
      return;
    }
    while (!ac.signal.aborted) {
      await deps.sleep(minutes * 60_000, ac.signal);
      if (ac.signal.aborted) return;
      try {
        const sweep = runningSweep(db);
        log.info("heartbeat", {
          pending: deps.pendingCount(db),
          spentToday: Number(spentToday(db).toFixed(4)),
          cap: config.jevDailyCapUsd,
          sweeping: !!sweep,
          ...(sweep ? { sweep: sweep.id, sweepFor: formatDuration(deps.now() - Date.parse(sweep.startedAt)) } : {}),
          classified: counters.classified,
          failures: counters.failedClassifications,
        });
      } catch (e) {
        log.warn("heartbeat failed", { error: (e as Error)?.message ?? String(e) });
      }
      maybeOptimize();
    }
  };

  const loops = [supervise("sweep", sweepLoop), supervise("classify", classifyLoop), supervise("heartbeat", heartbeatLoop)];

  const shutdown = (reason: string): Promise<void> => {
    stopping ??= (async () => {
      try {
        const graceMs = Math.max(0, opts.graceMs ?? config.shutdownGraceMs);
        log.warn("shutting down — finishing the current work", { reason, grace: formatDuration(graceMs) });
        ac.abort();
        const inFlight = [sweepTask, classifyTask].filter((t): t is Promise<unknown> => !!t);
        if (inFlight.length) {
          const outcome = await Promise.race([
            Promise.allSettled(inFlight).then(() => "done" as const),
            new Promise<"timeout">((res) => setTimeout(() => res("timeout"), graceMs).unref()),
          ]);
          if (outcome === "timeout") log.warn("grace period elapsed — interrupting in-flight work", { grace: formatDuration(graceMs) });
        }
        // The abort above makes the sweep stop at its next request and close its own row. One that
        // did not get there within the grace (a page still being written) is closed here, so the
        // next start doesn't believe a sweep is in progress; its open transaction rolls back with
        // the process.
        const abandoned = sweepTask ? (currentSweepId ?? runningSweep(db)?.id ?? null) : null;
        if (abandoned !== null && markSweepInterrupted(db, abandoned, `interrupted — worker stopped (${reason})`)) {
          log.warn("sweep marked interrupted", { sweep: abandoned });
        }
        const settleMs = Math.max(250, Math.min(2_000, graceMs));
        await Promise.race([Promise.allSettled(loops), new Promise((res) => setTimeout(res, settleMs).unref())]);
        if (!opts.keepDbOpen) {
          try {
            checkpointDb(db);
            optimizeDb(db);
          } catch (e) {
            log.debug("shutdown maintenance failed", { error: (e as Error)?.message ?? String(e) });
          }
          try {
            db.$client.close();
          } catch {
            /* already closed */
          }
        }
        lock?.release();
        log.info("worker stopped", { sweeps: counters.sweeps, classified: counters.classified, restarts: counters.restarts });
      } catch (e) {
        log.error("shutdown failed", { error: (e as Error)?.message ?? String(e) });
      } finally {
        resolveDone(); // never leave `done` pending
      }
    })();
    return stopping;
  };

  // A loop that ends on its own (e.g. the classify loop) also shuts everything down.
  void Promise.allSettled(loops).then(() => void shutdown("loops ended"));

  const stop = (reason = "requested"): Promise<void> => {
    if (!stopping && !ac.signal.aborted) ac.abort();
    return shutdown(reason);
  };

  opts.signal?.addEventListener("abort", () => void stop("signal"), { once: true });

  return { done, stop, isSweeping: () => sweepTask !== null, signal: ac.signal };
}

// ---------------------------------------------------------------------------
// Entry points

function configProblems(): string[] {
  return validateConfig()
    .filter((i) => i.level === "error")
    .map((i) => `${i.key}: ${i.message}`);
}

function installSignalHandlers(stop: (reason: string) => void): void {
  let signals = 0;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      signals++;
      if (signals === 1) {
        log.warn(`${sig} received — shutting down (again to force)`);
        stop(sig);
      } else {
        log.error(`${sig} received again — exiting now`);
        process.exit(1);
      }
    });
  }
}

/**
 * `bun run worker`: take the worker lock, recover whatever a crash left behind, then run the
 * daemon until SIGINT/SIGTERM. A second signal exits immediately.
 */
export async function runDaemon(db: DB = openDb(), opts: DaemonOptions = {}): Promise<void> {
  const problems = configProblems();
  if (problems.length) throw new Error(`invalid configuration:\n${problems.map((p) => `  • ${p}`).join("\n")}`);

  let lock: WorkerLock | null;
  if (opts.lock === undefined) {
    const acquired = acquireWorkerLock(defaultLockPath());
    if (!acquired.ok) {
      const who = acquired.holder ? `pid ${acquired.holder.pid} (since ${acquired.holder.startedAt})` : "another process";
      throw new Error(`another worker is already running: ${who} — lock ${acquired.path}. Stop it first.`);
    }
    lock = acquired.lock;
  } else lock = opts.lock;

  // We hold the lock, so nobody else can be sweeping: a 'running' row is from a dead process.
  recoverRunningSweeps(db, { olderThanMs: 0, reason: "interrupted — worker restarted" });
  log.info("worker up", { config: describeConfig() });
  for (const w of validateConfig().filter((i) => i.level === "warn")) log.warn(`config: ${w.key}`, { message: w.message });

  const handle = startDaemon(db, { ...opts, lock });
  installSignalHandlers((reason) => void handle.stop(reason));
  await handle.done;
}

/**
 * One complete pass: sweep (all or some subcats) while classifying what it ingests, then drain
 * the Jev queue and compute stats. Used for the initial backfill.
 */
export async function runOnce(
  db: DB = openDb(),
  opts: { subcats?: string[]; photos?: boolean; lock?: WorkerLock | null } = {},
): Promise<{ processed: number; failed: number; photoPasses: number; review: number; cost: number; stoppedBy?: string }> {
  const problems = configProblems();
  if (problems.length) throw new Error(`invalid configuration:\n${problems.map((p) => `  • ${p}`).join("\n")}`);

  let lock: WorkerLock | null;
  if (opts.lock === undefined) {
    const acquired = acquireWorkerLock(defaultLockPath());
    if (!acquired.ok) {
      const who = acquired.holder ? `pid ${acquired.holder.pid}` : "another process";
      throw new Error(`another worker is already running: ${who} — stop it first`);
    }
    lock = acquired.lock;
  } else lock = opts.lock;

  const ac = new AbortController();
  let interrupted = false;
  const onSignal = () => {
    if (ac.signal.aborted) {
      log.error("exiting now");
      lock?.release();
      process.exit(1);
    }
    log.warn("stopping after the current batch… (again to force)");
    ac.abort();
    interrupted = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  recoverRunningSweeps(db, { olderThanMs: 0, reason: "interrupted — full run started" });
  const photos = opts.photos ?? config.jevPhotos;
  log.info("full run starting", { photos, cap: config.jevDailyCapUsd, subcats: opts.subcats ?? "all" });

  const total = { processed: 0, failed: 0, photoPasses: 0, review: 0, cost: 0 };
  let stoppedBy: string | undefined;
  const sweepTimer = log.timer("sweep");
  let sweepDone = false;
  const sweep = runSweep(db, { subcats: opts.subcats, signal: ac.signal })
    .then((r) => sweepTimer.done("sweep finished", { sweep: r.sweepId, status: r.status }))
    .catch((e) => sweepTimer.fail("sweep crashed", e))
    .finally(() => (sweepDone = true));

  while (!ac.signal.aborted && config.openrouterKey) {
    const lastPass = sweepDone; // sweep finished before this batch started: nothing new will arrive
    const r = await classifyPending(db, { limit: 400, subcats: opts.subcats, photos, signal: ac.signal });
    for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r[k];
    if (r.stoppedBy) {
      stoppedBy = r.stoppedBy === "signal" ? "signal" : r.stoppedBy;
      break;
    }
    if (r.processed === 0) {
      if (lastPass) break;
      await new Promise((res) => setTimeout(res, 20_000)); // let the sweep ingest more
    }
  }
  if (interrupted) {
    // The abort stops the sweep at its next request; give it the grace period to finish the page
    // it is writing, then close its row and exit rather than wait for a crawl that can take an hour.
    log.warn("stopping — waiting for the sweep to finish its current page", { grace: formatDuration(config.shutdownGraceMs) });
    const outcome = await Promise.race([
      sweep.then(() => "done" as const),
      new Promise<"timeout">((res) => setTimeout(() => res("timeout"), Math.max(0, config.shutdownGraceMs))),
    ]);
    if (outcome === "timeout") {
      const running = runningSweep(db);
      const marked = running ? markSweepInterrupted(db, running.id, "interrupted — full run stopped by a signal") : false;
      try {
        optimizeDb(db);
        checkpointDb(db);
      } catch (e) {
        log.warn("maintenance failed", { error: (e as Error)?.message ?? String(e) });
      }
      lock?.release();
      log.warn("full run interrupted — exiting", { sweep: running?.id ?? null, marked, classified: total.processed });
      process.exit(0);
    }
  }
  await sweep;
  log.info("full run done", {
    ...total,
    cost: Number(total.cost.toFixed(4)),
    stoppedBy: stoppedBy ?? (interrupted ? "signal" : "queue empty"),
  });
  const statsTimer = log.timer("stats");
  try {
    log.info("stats refreshed", { result: computeStats(db), ms: Number(statsTimer.ms().toFixed(1)) });
  } catch (e) {
    statsTimer.fail("stats refresh failed", e);
  }
  try {
    optimizeDb(db);
    checkpointDb(db);
  } catch (e) {
    log.warn("maintenance failed", { error: (e as Error)?.message ?? String(e) });
  }
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  lock?.release();
  return { ...total, stoppedBy: stoppedBy ?? (interrupted ? "signal" : undefined) };
}
