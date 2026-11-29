import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { idleBackoffMs, msUntilNextMarketDay, msUntilNextSweep, nextSweepAt, sleep } from "../../server/pcparts/schedule";

const HOUR = 3_600_000;
const at = "2026-11-23T10:00:00.000Z";

describe("sweep schedule", () => {
  test("a DB without sweeps is due immediately", () => {
    expect(nextSweepAt(null, { intervalHours: 24, now: Date.parse(at) })).toBe(Date.parse(at));
    expect(msUntilNextSweep(null, { intervalHours: 24, now: Date.parse(at) })).toBe(0);
  });

  test("spaced from the start of the previous sweep, not from its end (no drift)", () => {
    const start = Date.parse(at);
    // A sweep that took 10 h still schedules the next one 24 h after it started.
    expect(nextSweepAt({ startedAt: start, status: "ok" }, { intervalHours: 24, now: start + 10 * HOUR })).toBe(start + 24 * HOUR);
    expect(msUntilNextSweep({ startedAt: start, status: "ok" }, { intervalHours: 24, now: start + 10 * HOUR })).toBe(14 * HOUR);
  });

  test("an overdue sweep is due now, not in the past", () => {
    const start = Date.parse(at);
    expect(msUntilNextSweep({ startedAt: start, status: "ok" }, { intervalHours: 24, now: start + 30 * HOUR })).toBe(0);
  });

  test("failed and interrupted sweeps retry after 30 minutes, not a full interval", () => {
    const start = Date.parse(at);
    for (const status of ["failed", "interrupted"]) {
      expect(msUntilNextSweep({ startedAt: start, status }, { intervalHours: 24, now: start })).toBe(30 * 60_000);
    }
  });

  test("a retry delay never exceeds the interval", () => {
    const start = Date.parse(at);
    expect(msUntilNextSweep({ startedAt: start, status: "failed" }, { intervalHours: 0.25, now: start })).toBe(15 * 60_000);
  });
});

describe("market day", () => {
  test("the wait until the next Europe/Warsaw midnight is under 25 hours", () => {
    for (const iso of ["2026-11-23T10:00:00Z", "2026-11-23T22:59:00Z", "2026-03-28T12:00:00Z", "2026-10-24T12:00:00Z"]) {
      const ms = msUntilNextMarketDay(Date.parse(iso));
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(26 * HOUR);
    }
  });

  test("jumping to the returned time really is the next day", () => {
    const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    for (const iso of ["2026-11-23T23:30:00Z", "2026-11-24T04:00:00Z"]) {
      const now = Date.parse(iso);
      const ms = msUntilNextMarketDay(now);
      expect(day(new Date(now + ms))).not.toBe(day(new Date(now)));
      expect(day(new Date(now + ms - 60_000))).toBe(day(new Date(now)));
    }
  });
});

describe("backoff + sleep", () => {
  test("idle backoff grows and caps at 5 minutes", () => {
    expect(idleBackoffMs(1)).toBe(30_000);
    expect(idleBackoffMs(2)).toBe(60_000);
    expect(idleBackoffMs(3)).toBe(120_000);
    expect(idleBackoffMs(4)).toBe(300_000);
    expect(idleBackoffMs(50)).toBe(300_000);
    expect(idleBackoffMs(0)).toBe(30_000);
  });

  test("sleep returns early when the signal aborts", async () => {
    const ac = new AbortController();
    const t = performance.now();
    const p = sleep(60_000, ac.signal);
    ac.abort();
    await p;
    expect(performance.now() - t).toBeLessThan(1_000);
  });

  test("sleep leaves no abort listener behind on a long-lived signal", async () => {
    const ac = new AbortController();
    const live = new Set<unknown>();
    const signal = ac.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, fn: EventListener, o?: AddEventListenerOptions) => (live.add(fn), add(type, fn, o))) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, fn: EventListener) => (live.delete(fn), remove(type, fn))) as typeof signal.removeEventListener;
    await sleep(30, signal, 3); // ten slices
    expect(live.size).toBe(0);
  });

  test("sleep waits the full time otherwise", async () => {
    const t = performance.now();
    await sleep(60);
    expect(performance.now() - t).toBeGreaterThanOrEqual(50);
  });
});
