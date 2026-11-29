import { marketDay } from "./index";

/** The bits of a sweep row the scheduler needs. */
export type SweepAttempt = { startedAt: number; status: string };

export type SweepScheduleOptions = {
  intervalHours: number;
  /** Delay before retrying a sweep that was not fully ok (default 30 min). */
  retryMinutes?: number;
  now?: number;
};

/**
 * When the next sweep should start, as epoch milliseconds.
 *
 * Spacing is measured from the *start* of the previous attempt, not from when it finished, so a
 * slow sweep doesn't push the whole schedule later ("drift"). A sweep that failed or was
 * interrupted is retried after a short delay instead of a full interval.
 */
export function nextSweepAt(last: SweepAttempt | null, opts: SweepScheduleOptions): number {
  const now = opts.now ?? Date.now();
  const interval = opts.intervalHours * 3_600_000;
  if (!last || !Number.isFinite(last.startedAt)) return now;
  if (last.status === "ok" || last.status === "partial") return last.startedAt + interval;
  const retry = Math.min(interval, (opts.retryMinutes ?? 30) * 60_000);
  return last.startedAt + retry;
}

/** Milliseconds until the next sweep (0 when overdue). */
export function msUntilNextSweep(last: SweepAttempt | null, opts: SweepScheduleOptions): number {
  const now = opts.now ?? Date.now();
  return Math.max(0, nextSweepAt(last, opts) - now);
}

/**
 * Milliseconds until the Jev budget day rolls over (midnight Europe/Warsaw), so a worker that
 * hit the daily cap sleeps instead of re-checking every few minutes. Binary search because the
 * Warsaw offset moves with DST.
 */
export function msUntilNextMarketDay(now: number = Date.now(), day: (d: Date) => string = marketDay): number {
  const today = day(new Date(now));
  let lo = 0;
  let hi = 26 * 3_600_000;
  if (day(new Date(now + hi)) === today) return hi;
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (day(new Date(now + mid)) === today) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * Backoff for a loop that found nothing to do (or kept failing): 30 s, 1 min, 2 min, 5 min, then
 * stay at 5 min. `idle` is the number of consecutive idle rounds.
 */
export function idleBackoffMs(idle: number): number {
  const steps = [30_000, 60_000, 120_000, 300_000];
  return steps[Math.min(Math.max(idle, 1), steps.length) - 1]!;
}

/**
 * Sleep in short slices so SIGINT/SIGTERM is noticed quickly, and re-check a moving deadline.
 * Each slice removes its abort listener when it ends: the daemon's signal lives as long as the
 * process, and a day's wait for the next sweep is 17 280 slices.
 */
export async function sleep(ms: number, signal?: AbortSignal, sliceMs = 5_000, now: () => number = Date.now): Promise<void> {
  const until = now() + ms;
  while (!signal?.aborted) {
    const left = until - now();
    if (left <= 0) return;
    await new Promise<void>((res) => {
      const done = () => {
        clearTimeout(t);
        signal?.removeEventListener("abort", done);
        res();
      };
      const t = setTimeout(done, Math.min(left, sliceMs));
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}
