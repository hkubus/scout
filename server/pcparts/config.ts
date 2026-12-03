import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** Resolve the Scout repository root (parent of server/pcparts or dist-server). */
function detectRepoRoot(): string {
  const fromCwd = process.cwd();
  if (existsSync(join(fromCwd, "pcparts"))) return fromCwd;
  const twoUp = resolve(MODULE_DIR, "../..");
  if (existsSync(join(twoUp, "pcparts"))) return twoUp;
  const oneUp = resolve(MODULE_DIR, "..");
  if (existsSync(join(oneUp, "pcparts"))) return oneUp;
  return fromCwd;
}

export const REPO_ROOT = detectRepoRoot();

/** An env var that failed to parse. Collected so startup can report them all at once. */
export type ParseProblem = { key: string; value: string; want: string };
export type ConfigIssue = { level: "error" | "warn"; key: string; message: string };

type Env = Record<string, string | undefined>;

function envReader(env: Env, problems: ParseProblem[], baseDir: string) {
  return {
    num(name: string, fallback: number): number {
      const v = env[name];
      if (v === undefined || v === "") return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        problems.push({ key: name, value: v, want: "a number" });
        return fallback;
      }
      return n;
    },
    optNum(name: string): number | null {
      const v = env[name];
      if (v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        problems.push({ key: name, value: v, want: "a number" });
        return null;
      }
      return n;
    },
    bool(name: string, fallback: boolean): boolean {
      const v = env[name];
      if (v === undefined || v === "") return fallback;
      if (/^(1|true|yes|on)$/i.test(v.trim())) return true;
      if (/^(0|false|no|off)$/i.test(v.trim())) return false;
      problems.push({ key: name, value: v, want: "0 or 1" });
      return fallback;
    },
    path(name: string, fallback: string): string {
      const v = env[name]?.trim() || fallback;
      if (v.startsWith(":")) return v;
      return isAbsolute(v) ? v : join(baseDir, v);
    },
  };
}

/** The directory of DB_PATH, where the other data files live (`data/pcparts/` for an in-memory database). */
export function dataDirOf(dbPath: string, baseDir = REPO_ROOT): string {
  return dbPath.startsWith(":") ? join(baseDir, "data/pcparts") : dirname(dbPath);
}

/**
 * Where catalog additions live for an environment:
 * SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR when set, else `<dirname(DB_PATH)>/catalog-additions`.
 * Null when SCOUT_PCPARTS_CATALOG_DIR is set and SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR is not.
 */
export function catalogAdditionsDirFor(env: Env = process.env, baseDir = REPO_ROOT): string | null {
  const own = env.SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR?.trim();
  if (own) return isAbsolute(own) ? own : join(baseDir, own);
  if (env.SCOUT_PCPARTS_CATALOG_DIR?.trim()) return null;
  const dbPath = envReader(env, [], baseDir).path("SCOUT_PCPARTS_DB_PATH", "data/pcparts/pcparts.sqlite");
  return join(dataDirOf(dbPath, baseDir), "catalog-additions");
}

export function resolveMigrationsDir(env: Env = process.env): string {
  const override = env.SCOUT_PCPARTS_MIGRATIONS_DIR?.trim();
  if (override) return isAbsolute(override) ? override : resolve(process.cwd(), override);
  const candidates = [
    resolve(process.cwd(), "pcparts/migrations"),
    fileURLToPath(new URL("../../pcparts/migrations", import.meta.url)),
    fileURLToPath(new URL("../pcparts/migrations", import.meta.url)),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "meta/_journal.json"))) return dir;
  }
  return candidates[0]!;
}

export function readPcpartsConfig(env: Env = process.env, baseDir = REPO_ROOT) {
  const problems: ParseProblem[] = [];
  const { num, optNum, bool, path } = envReader(env, problems, baseDir);

  const cfg = {
    /** Dedicated OpenRouter key for pcparts classification. Never falls back to Scout's key. */
    openrouterKey: env.SCOUT_PCPARTS_OPENROUTER_API_KEY?.trim() ?? "",
    dbPath: path("SCOUT_PCPARTS_DB_PATH", "data/pcparts/pcparts.sqlite"),
    migrationsDir: resolveMigrationsDir(env),
    /** The GPU/CPU catalogs in git: read-only, unless SCOUT_PCPARTS_CATALOG_DIR is set. */
    catalogDir: path("SCOUT_PCPARTS_CATALOG_DIR", "pcparts/catalog"),
    /** Admin catalog additions (`<type>.json`), merged over catalogDir by every reader. */
    catalogAdditionsDir: catalogAdditionsDirFor(env, baseDir),
    /** Local INT8 ONNX classifier (auto-active when model.int8.onnx exists in localModelDir). */
    localEnabled: bool("SCOUT_PCPARTS_LOCAL_ENABLED", true),
    localModelDir: path("SCOUT_PCPARTS_LOCAL_MODEL_DIR", "pcparts/model"),
    localThreads: num("SCOUT_PCPARTS_LOCAL_THREADS", 4),
    localPkThreshold: optNum("SCOUT_PCPARTS_LOCAL_PK_THRESHOLD"),
    localCondThreshold: optNum("SCOUT_PCPARTS_LOCAL_COND_THRESHOLD"),
    localDefectGuard: optNum("SCOUT_PCPARTS_LOCAL_DEFECT_GUARD"),
    jevModel: env.SCOUT_PCPARTS_JEV_MODEL?.trim() || "typesafe/jev-1.14",
    jevDailyCapUsd: num("SCOUT_PCPARTS_JEV_DAILY_CAP_USD", 2),
    jevConcurrency: num("SCOUT_PCPARTS_JEV_CONCURRENCY", 4),
    jevTimeoutMs: num("SCOUT_PCPARTS_JEV_TIMEOUT_MS", 60_000),
    confThreshold: num("SCOUT_PCPARTS_CONF_THRESHOLD", 0.7),
    jevPhotos: bool("SCOUT_PCPARTS_JEV_PHOTOS", true),
    jevSkipDamaged: bool("SCOUT_PCPARTS_JEV_SKIP_DAMAGED", true),
    sweepIntervalHours: num("SCOUT_PCPARTS_SWEEP_INTERVAL_HOURS", 24),
    olxRequestDelayMs: num("SCOUT_PCPARTS_OLX_REQUEST_DELAY_MS", 2000),
    olxBaseUrl: env.SCOUT_PCPARTS_OLX_BASE_URL?.trim() || "https://www.olx.pl",
    excludeProb: num("SCOUT_PCPARTS_EXCLUDE_PROB", 0.5),
    soldAfterMisses: num("SCOUT_PCPARTS_SOLD_AFTER_MISSES", 2),
    statsWindowDays: num("SCOUT_PCPARTS_STATS_WINDOW_DAYS", 30),
    statsMinN: num("SCOUT_PCPARTS_STATS_MIN_N", 3),
    statsTrimK: num("SCOUT_PCPARTS_STATS_TRIM_K", 1.5),
    dbBusyTimeoutMs: num("SCOUT_PCPARTS_DB_BUSY_TIMEOUT_MS", 10_000),
    dbCacheKb: num("SCOUT_PCPARTS_DB_CACHE_KB", 65_536),
    dbMmapMb: num("SCOUT_PCPARTS_DB_MMAP_MB", 2047),
    dbWalAutocheckpoint: num("SCOUT_PCPARTS_DB_WAL_AUTOCHECKPOINT", 2_000),
    dbOptimizeMinutes: num("SCOUT_PCPARTS_DB_OPTIMIZE_MINUTES", 180),
    shutdownGraceMs: num("SCOUT_PCPARTS_SHUTDOWN_GRACE_SECONDS", 120) * 1_000,
    sweepLeaseMinutes: num("SCOUT_PCPARTS_SWEEP_LEASE_MINUTES", 90),
    heartbeatMinutes: num("SCOUT_PCPARTS_HEARTBEAT_MINUTES", 30),
    photoTimeoutMs: num("SCOUT_PCPARTS_PHOTO_TIMEOUT_MS", 15_000),
    photoMaxBytes: num("SCOUT_PCPARTS_PHOTO_MAX_BYTES", 3 * 1024 * 1024),
    photoConcurrency: num("SCOUT_PCPARTS_PHOTO_CONCURRENCY", 3),
  };

  return { config: cfg, problems };
}

const initial = readPcpartsConfig(process.env);
const parseProblems: ParseProblem[] = initial.problems;
export const config = initial.config;
export type Config = typeof config;

/**
 * Sanity-check the effective configuration. Returns every problem instead of throwing on the
 * first one, so a bad environment is fixed in one pass.
 */
export function validateConfig(
  opts: { needsOpenRouter?: boolean; cfg?: Config; problems?: readonly ParseProblem[] } = {},
): ConfigIssue[] {
  const cfg = opts.cfg ?? config;
  const probs = opts.problems ?? parseProblems;
  const issues: ConfigIssue[] = [];
  const err = (key: string, message: string) => issues.push({ level: "error", key, message });
  const warn = (key: string, message: string) => issues.push({ level: "warn", key, message });

  for (const p of probs) err(p.key, `"${p.value}" is not ${p.want} (see .env.example)`);

  const int = (key: string, v: number, min: number, max: number) => {
    if (!Number.isFinite(v) || !Number.isInteger(v)) err(key, `${v} must be a whole number`);
    else if (v < min || v > max) err(key, `${v} is out of range (${min}..${max})`);
  };
  const range = (key: string, v: number, min: number, max: number) => {
    if (!Number.isFinite(v) || v < min || v > max) err(key, `${v} is out of range (${min}..${max})`);
  };

  int("SCOUT_PCPARTS_LOCAL_THREADS", cfg.localThreads, 1, 32);
  if (cfg.localPkThreshold !== null) range("SCOUT_PCPARTS_LOCAL_PK_THRESHOLD", cfg.localPkThreshold, 0, 1);
  if (cfg.localCondThreshold !== null) range("SCOUT_PCPARTS_LOCAL_COND_THRESHOLD", cfg.localCondThreshold, 0, 1);
  if (cfg.localDefectGuard !== null) range("SCOUT_PCPARTS_LOCAL_DEFECT_GUARD", cfg.localDefectGuard, 0, 1);
  int("SCOUT_PCPARTS_JEV_CONCURRENCY", cfg.jevConcurrency, 1, 32);
  range("SCOUT_PCPARTS_JEV_DAILY_CAP_USD", cfg.jevDailyCapUsd, 0, 10_000);
  range("SCOUT_PCPARTS_JEV_TIMEOUT_MS", cfg.jevTimeoutMs, 1_000, 300_000);
  range("SCOUT_PCPARTS_CONF_THRESHOLD", cfg.confThreshold, 0.01, 1);
  range("SCOUT_PCPARTS_EXCLUDE_PROB", cfg.excludeProb, 0.01, 1);
  range("SCOUT_PCPARTS_SWEEP_INTERVAL_HOURS", cfg.sweepIntervalHours, 1 / 60, 24 * 30);
  range("SCOUT_PCPARTS_OLX_REQUEST_DELAY_MS", cfg.olxRequestDelayMs, 0, 60_000);
  int("SCOUT_PCPARTS_SOLD_AFTER_MISSES", cfg.soldAfterMisses, 1, 10);
  int("SCOUT_PCPARTS_STATS_WINDOW_DAYS", cfg.statsWindowDays, 1, 3650);
  int("SCOUT_PCPARTS_STATS_MIN_N", cfg.statsMinN, 1, 1000);
  range("SCOUT_PCPARTS_STATS_TRIM_K", cfg.statsTrimK, 0, 100);
  range("SCOUT_PCPARTS_SWEEP_LEASE_MINUTES", cfg.sweepLeaseMinutes, 1, 24 * 60);
  range("SCOUT_PCPARTS_SHUTDOWN_GRACE_SECONDS", cfg.shutdownGraceMs / 1_000, 0, 60 * 30);
  range("SCOUT_PCPARTS_DB_BUSY_TIMEOUT_MS", cfg.dbBusyTimeoutMs, 0, 10 * 60_000);
  range("SCOUT_PCPARTS_DB_CACHE_KB", cfg.dbCacheKb, -4 * 1024 * 1024, 4 * 1024 * 1024);
  range("SCOUT_PCPARTS_DB_MMAP_MB", cfg.dbMmapMb, 0, 2047);
  int("SCOUT_PCPARTS_DB_WAL_AUTOCHECKPOINT", cfg.dbWalAutocheckpoint, 0, 100_000);
  range("SCOUT_PCPARTS_DB_OPTIMIZE_MINUTES", cfg.dbOptimizeMinutes, 0, 24 * 60);
  range("SCOUT_PCPARTS_HEARTBEAT_MINUTES", cfg.heartbeatMinutes, 0, 24 * 60);
  int("SCOUT_PCPARTS_PHOTO_CONCURRENCY", cfg.photoConcurrency, 1, 16);
  range("SCOUT_PCPARTS_PHOTO_TIMEOUT_MS", cfg.photoTimeoutMs, 1_000, 120_000);
  range("SCOUT_PCPARTS_PHOTO_MAX_BYTES", cfg.photoMaxBytes, 64 * 1024, 32 * 1024 * 1024);

  const dbDir = cfg.dbPath.startsWith(":") ? null : cfg.dbPath.replace(/\/[^/]*$/, "");
  if (dbDir && !existsSync(dbDir)) warn("SCOUT_PCPARTS_DB_PATH", `${dbDir} does not exist yet — it will be created`);

  if (!cfg.openrouterKey) {
    if (opts.needsOpenRouter) {
      err(
        "SCOUT_PCPARTS_OPENROUTER_API_KEY",
        "not set — classification needs a dedicated OpenRouter key with the TypeSafe provider allowed (see .env.example)",
      );
    } else {
      warn("SCOUT_PCPARTS_OPENROUTER_API_KEY", "not set — classification disabled, sweeps still run");
    }
  }
  return issues;
}

/** Throws one readable Error listing every configuration problem. */
export function assertConfig(opts: { needsOpenRouter?: boolean; cfg?: Config; problems?: readonly ParseProblem[] } = {}): void {
  const errors = validateConfig(opts).filter((i) => i.level === "error");
  if (!errors.length) return;
  const lines = errors.map((i) => `  • ${i.key}: ${i.message}`);
  throw new Error(`invalid pcparts configuration (fix the environment):\n${lines.join("\n")}`);
}

/** One-line summary of the parts of the config an operator most often gets wrong. */
export function describeConfig(cfg: Config = config): string {
  const localReady = cfg.localEnabled && existsSync(join(cfg.localModelDir, "model.int8.onnx"));
  const bits = [
    `db ${cfg.dbPath}`,
    `sweep every ${formatHours(cfg.sweepIntervalHours)}`,
    localReady ? `local ONNX (${cfg.localModelDir}, ${cfg.localThreads}t)` : "local ONNX off",
    `Jev ${cfg.jevModel} (cap $${cfg.jevDailyCapUsd}/day, ${cfg.jevConcurrency} concurrent${cfg.jevPhotos ? ", photos" : ", text only"})`,
  ];
  if (!cfg.openrouterKey) {
    bits.push(localReady ? "no SCOUT_PCPARTS_OPENROUTER_API_KEY (Jev fallback off)" : "no SCOUT_PCPARTS_OPENROUTER_API_KEY (classification off)");
  }
  return bits.join(", ");
}

function formatHours(h: number): string {
  return h >= 1 ? `${Number(h.toFixed(2))}h` : `${Math.round(h * 60)}m`;
}
