/**
 * Structured worker logging: one line per event, optional fields, timings, and a JSON mode for
 * piping into something that parses logs (`LOG_FORMAT=json`).
 *
 *   log.info("sweep started", { sweep: 7, subcats: ["gpu"] });
 *   // 2026-11-23 19:36:01.234 INFO  sweep started  sweep=7 subcats=["gpu"]
 *
 *   const t = log.timer("sweep ingest");
 *   …; t.done();           // … INFO  sweep ingest done  ms=1234
 *   …; t.fail("crashed", e);
 *
 * Levels: LOG_LEVEL=debug|info|warn|error (default info). Existing `log.info(string)` call sites
 * keep working unchanged.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type Fields = Record<string, unknown>;

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LABEL: Record<LogLevel, string> = { debug: "DEBUG", info: "INFO ", warn: "WARN ", error: "ERROR" };

function readLevel(): LogLevel {
  const v = (process.env.SCOUT_PCPARTS_LOG_LEVEL ?? "").toLowerCase();
  return v === "debug" || v === "warn" || v === "error" ? v : "info";
}

let level: LogLevel = readLevel();

export function setLogLevel(l: LogLevel): void {
  level = l;
}
export function getLogLevel(): LogLevel {
  return level;
}

/** `SCOUT_PCPARTS_LOG_FORMAT=json` emits newline-delimited JSON (one object per line). */
function jsonMode(): boolean {
  const v = (process.env.SCOUT_PCPARTS_LOG_FORMAT ?? "").toLowerCase();
  return v === "json" || v === "ndjson";
}

/** UTC timestamp with milliseconds, same width as the ISO parts so lines align. */
export function stamp(d: Date = new Date()): string {
  return d.toISOString().replace("T", " ").replace("Z", "");
}

const BARE = /^[\w./:@%+=,-]+$/;

function fmtValue(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "string") return BARE.test(v) ? v : JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (v instanceof Error) return JSON.stringify(`${v.name}: ${v.message}`);
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
}

/** `1.2s`, `4m 12s`, `1h 03m` — for humans, not for parsing. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const s = ms / 1_000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${String(h % 24).padStart(2, "0")}h`;
}

/**
 * A listing that left the market as `sold` is a probable sale: OLX publishes no transactions, so
 * nothing the worker prints calls it sold (the data keeps the stored status name).
 */
export function probableSales(n: number): string {
  return `${n.toLocaleString("en-US")} probable sale${n === 1 ? "" : "s"}`;
}

/** `618 MB`, `1.4 GB` — decimal units, like `ls -l`. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v < 10 && u > 0 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

function errorFields(err: unknown): Fields {
  if (err instanceof Error) {
    return { error: err.message, ...(err.stack && getLogLevel() === "debug" ? { stack: err.stack } : {}) };
  }
  return { error: String(err) };
}

function emit(out: "log" | "warn" | "error", lvl: LogLevel, msg: unknown, fields: Fields, base: Fields): void {
  if (RANK[lvl] < RANK[level]) return;
  const all = { ...base, ...fields };
  if (jsonMode()) {
    const rec: Fields = { ts: new Date().toISOString(), level: lvl, msg: String(msg) };
    for (const [k, v] of Object.entries(all)) rec[k] = v instanceof Error ? v.message : v;
    (out === "log" ? console.log : out === "warn" ? console.warn : console.error)(JSON.stringify(rec));
    return;
  }
  let line = `${stamp()} ${LABEL[lvl]} ${String(msg)}`;
  for (const [k, v] of Object.entries(all)) {
    if (v === undefined) continue;
    line += ` ${k}=${fmtValue(v)}`;
  }
  (out === "log" ? console.log : out === "warn" ? console.warn : console.error)(line);
}

export type Timer = {
  /** Milliseconds elapsed so far. */
  ms(): number;
  /** Log at info with `ms` (and any extra fields); returns the elapsed milliseconds. */
  done(msg?: string, extra?: Fields): number;
  /** Log at error with `ms`, the error, and any extra fields; returns the elapsed milliseconds. */
  fail(msg: string, err: unknown, extra?: Fields): number;
};

export type Logger = {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  /** Same logger with fields merged into every record (e.g. `{ scope: "daemon" }`). */
  child(base: Fields): Logger;
  timer(label: string, base?: Fields): Timer;
  level: LogLevel;
  formatDuration: typeof formatDuration;
  formatBytes: typeof formatBytes;
};

function makeLogger(base: Fields): Logger {
  const at = (lvl: LogLevel) => (msg: string, fields?: Fields) =>
    emit(lvl === "warn" ? "warn" : lvl === "error" ? "error" : "log", lvl, msg, fields ?? {}, base);
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: (more) => makeLogger({ ...base, ...more }),
    timer: (label, timerBase = {}) => {
      const t0 = performance.now();
      const ms = () => performance.now() - t0;
      const elapsed = () => Number(ms().toFixed(1));
      return {
        ms,
        done: (msg = `${label} done`, extra = {}) => {
          logger.info(msg, { ...timerBase, ...extra, ms: elapsed() });
          return elapsed();
        },
        fail: (msg, err, extra = {}) => {
          logger.error(msg, { ...timerBase, ...extra, ...errorFields(err), ms: elapsed() });
          return elapsed();
        },
      };
    },
    get level() {
      return level;
    },
    formatDuration,
    formatBytes,
  };
  return logger;
}

export const log: Logger = makeLogger({});
