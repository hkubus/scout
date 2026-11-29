import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "./index";

export type LockHolder = { pid: number; startedAt: string };

export type WorkerLock = LockHolder & { path: string; release(): void };

export type AcquireResult = { ok: true; lock: WorkerLock } | { ok: false; holder: LockHolder | null; path: string };

export function defaultLockPath(dbPath = config.dbPath): string {
  return join(dirname(dbPath), "worker.lock");
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as { code?: string }).code === "EPERM";
  }
}

function readHolder(path: string): LockHolder | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LockHolder>;
    return typeof raw.pid === "number" ? { pid: raw.pid, startedAt: raw.startedAt ?? "" } : null;
  } catch {
    return null;
  }
}

/**
 * Take an exclusive lock file for the worker that owns this DB. Only one process may crawl (two
 * workers would sweep over each other and double the OLX traffic); the lock is a pid file, and a
 * lock left behind by a dead process is taken over automatically.
 */
export function acquireWorkerLock(
  path = defaultLockPath(),
  opts: { pid?: number; isAlive?: (pid: number) => boolean; now?: number } = {},
): AcquireResult {
  const pid = opts.pid ?? process.pid;
  const alive = opts.isAlive ?? pidAlive;
  const take = (): AcquireResult => {
    try {
      const fd = openSync(path, "wx");
      try {
        const holder: LockHolder = { pid, startedAt: new Date(opts.now ?? Date.now()).toISOString() };
        writeSync(fd, JSON.stringify(holder));
        return {
          ok: true,
          lock: {
            ...holder,
            path,
            release: () => {
              // Only remove the file if it is still ours.
              const current = readHolder(path);
              if (!current || current.pid === pid) {
                try {
                  unlinkSync(path);
                } catch {
                  /* already gone */
                }
              }
            },
          },
        };
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      if ((e as { code?: string }).code === "EEXIST") return { ok: false, holder: readHolder(path), path };
      throw e;
    }
  };

  const first = take();
  if (first.ok) return first;
  const holder = first.holder;
  if (holder && alive(holder.pid)) return first;
  // Stale: the previous worker died without cleaning up.
  try {
    unlinkSync(path);
  } catch {
    /* raced with another process; the retry below reports it */
  }
  return take();
}

export function lockExists(path = defaultLockPath()): LockHolder | null {
  return existsSync(path) ? readHolder(path) : null;
}
