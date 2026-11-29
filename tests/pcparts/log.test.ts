import "./support/env";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "./support/expect";
import { formatBytes, formatDuration, getLogLevel, log, setLogLevel, stamp } from "../../server/pcparts/log";

type Captured = { out: string[]; err: string[] };

function capture(): Captured {
  const captured: Captured = { out: [], err: [] };
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => void captured.out.push(a.join(" "));
  console.warn = (...a: unknown[]) => void captured.err.push(a.join(" "));
  console.error = (...a: unknown[]) => void captured.err.push(a.join(" "));
  (captured as Captured & { restore: () => void }).restore = () => Object.assign(console, orig);
  return captured;
}

let cap: Captured & { restore: () => void };
const level = getLogLevel();
const json = process.env.SCOUT_PCPARTS_LOG_FORMAT;

beforeEach(() => {
  cap = capture() as Captured & { restore: () => void };
  delete process.env.SCOUT_PCPARTS_LOG_FORMAT;
  setLogLevel("info");
});
afterEach(() => {
  cap.restore();
  setLogLevel(level);
  if (json === undefined) delete process.env.SCOUT_PCPARTS_LOG_FORMAT;
  else process.env.SCOUT_PCPARTS_LOG_FORMAT = json;
});

describe("log", () => {
  test("one line: timestamp, level, message", () => {
    log.info("worker up");
    expect(cap.out).toHaveLength(1);
    expect(cap.out[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO {2}worker up$/);
  });

  test("fields are appended as key=value, quoted only when needed", () => {
    log.info("sweep started", { sweep: 7, subcats: ["gpu", "cpu"], note: "two words" });
    expect(cap.out[0]).toContain("sweep=7");
    expect(cap.out[0]).toContain('subcats=["gpu","cpu"]');
    expect(cap.out[0]).toContain('note="two words"');
  });

  test("warn and error go to stderr, debug is below the default level", () => {
    log.warn("careful");
    log.error("broken", { error: "boom" });
    log.debug("noise");
    expect(cap.err).toHaveLength(2);
    expect(cap.err[0]).toContain("WARN");
    expect(cap.err[1]).toContain("ERROR");
    expect(cap.out).toHaveLength(0);
  });

  test("LOG_LEVEL=debug lets debug records through; child loggers carry fields", () => {
    setLogLevel("debug");
    log.child({ scope: "daemon" }).debug("loop tick");
    expect(cap.out[0]).toContain("DEBUG");
    expect(cap.out[0]).toContain("scope=daemon");
  });

  test("json format is one object per line", () => {
    process.env.SCOUT_PCPARTS_LOG_FORMAT = "json";
    log.warn("careful", { sweep: 3 });
    const rec = JSON.parse(cap.err[0]!);
    expect(rec).toMatchObject({ level: "warn", msg: "careful", sweep: 3 });
    expect(typeof rec.ts).toBe("string");
  });

  test("timers log the elapsed milliseconds", async () => {
    const t = log.timer("ingest");
    await delay(20);
    const ms = t.done("ingest finished", { offers: 50 });
    expect(ms).toBeGreaterThanOrEqual(15);
    expect(cap.out[0]).toContain("ingest finished");
    expect(cap.out[0]).toContain("offers=50");
    expect(cap.out[0]).toMatch(/ms=\d/);
  });

  test("a failing timer logs the error at error level", () => {
    log.timer("sweep").fail("sweep crashed", new Error("boom"));
    expect(cap.err[0]).toContain("ERROR");
    expect(cap.err[0]).toContain('error=boom');
  });
});

describe("formatting", () => {
  test("durations are human readable", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1200)).toBe("1.2s");
    expect(formatDuration(59_000)).toBe("59s");
    expect(formatDuration(252_000)).toBe("4m 12s");
    expect(formatDuration(3_780_000)).toBe("1h 03m");
    expect(formatDuration(90 * 3_600_000)).toBe("3d 18h");
  });

  test("sizes use decimal units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(4096)).toBe("4.1 kB");
    expect(formatBytes(624_037_888)).toBe("624 MB");
    expect(formatBytes(1_500_000_000)).toBe("1.5 GB");
  });

  test("stamp is a UTC timestamp with milliseconds", () => {
    expect(stamp(new Date("2026-11-23T19:36:01.234Z"))).toBe("2026-11-23 19:36:01.234");
  });
});
