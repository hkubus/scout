#!/usr/bin/env bun
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { SUBCATS, assertConfig, config, openDb, validateConfig, type DB } from "./index";
import { classifyPending, rescoreAll } from "./classify";
import { compactObservations, expandObservations, fmtBytes, formatCompactReport, formatExpandReport, planExpand, planVacuum, vacuumDb } from "./compact";
import { runSweep } from "./crawler";
import { runDaemon, runOnce } from "./daemon";
import { acquireWorkerLock, defaultLockPath, type WorkerLock } from "./lock";
import { log } from "./log";
import { formatRekeyReport, rekeyFallbackKeys } from "./rekey";
import { formatRequantify, requantifyAll } from "./requantify";
import { printStatus } from "./status";
import { computeStats } from "./computeStats";

const EXIT_USAGE = 2;

type Values = Record<string, string | boolean | string[] | undefined>;

type Command = {
  summary: string;
  usage: string;
  /** Extra help lines (examples, notes). */
  details?: string[];
  options: ParseArgsOptionsConfig;
  /** Integer options, validated right after parsing (a usage error, not a runtime one). */
  intOptions?: Record<string, { min?: number; max?: number }>;
  needsOpenRouter?: boolean;
  /** Warn about a missing OPENROUTER_API_KEY (only matters for classification commands). */
  showConfigWarnings?: boolean;
  /**
   * The command may create DB_PATH when nothing is there (it crawls, so it fills it). Every other
   * command refuses: run against the wrong path, it would make and migrate an empty database and
   * report zeros as if that were the real one.
   */
  createsDb?: boolean;
  run(values: Values, db: () => DB): Promise<void>;
};

const subcatNote = `subcats: ${SUBCATS.map((s) => s.slug).join(" ")}`;

const commands: Record<string, Command> = {
  daemon: {
    summary: "run the scheduler in the foreground (daily sweep + Jev + stats)",
    usage: "daemon",
    details: [
      "Takes the worker lock (data/worker.lock), so a second daemon refuses to start.",
      "SIGINT/SIGTERM stop it gracefully; a second signal exits immediately.",
    ],
    options: { subcat: { type: "string", multiple: true, short: "s" } },
    showConfigWarnings: true,
    createsDb: true,
    run: async (values, db) => {
      await runDaemon(db(), { subcats: values.subcat as string[] | undefined });
      process.exit(0); // the daemon's connection is already closed; don't linger on pending work
    },
  },
  full: {
    summary: "one complete pass now: sweep + classify in parallel, then stats",
    usage: "full [options]",
    details: ["The initial backfill. Needs OPENROUTER_API_KEY; skips Jev when it isn't set."],
    options: {
      subcat: { type: "string", multiple: true, short: "s" },
      "no-photos": { type: "boolean" },
      force: { type: "boolean" },
    },
    showConfigWarnings: true,
    createsDb: true,
    run: async (values, db) => {
      const lock = await takeLock({ force: !!values.force, forceFlag: true });
      try {
        await runOnce(db(), {
          subcats: values.subcat as string[] | undefined,
          photos: values["no-photos"] ? false : undefined,
          lock,
        });
        printStatus(db());
      } finally {
        lock?.release();
      }
    },
  },
  sweep: {
    summary: "run one sweep now",
    usage: "sweep [-s <subcat>]… [--max-pages N] [--force]",
    details: [
      "Pages every price slice of every subcategory, so a full sweep is many requests.",
      "--max-pages is for testing: slices cut short are not marked covered.",
      subcatNote,
    ],
    options: {
      subcat: { type: "string", multiple: true, short: "s" },
      "max-pages": { type: "string" },
      force: { type: "boolean" },
    },
    intOptions: { "max-pages": { min: 1, max: 10_000 } },
    createsDb: true,
    run: async (values, db) => {
      const lock = await takeLock({ force: !!values.force, forceFlag: true });
      try {
        const r = await runSweep(db(), {
          subcats: values.subcat as string[] | undefined,
          maxPagesPerSlice: intFlag(values, "max-pages", { min: 1 }),
        });
        log.info("sweep result", { sweep: r.sweepId, status: r.status, requests: r.requests, seen: r.offersSeen, new: r.newCount, probableSales: r.soldCount });
        computeStats(db());
        printStatus(db());
      } finally {
        lock?.release();
      }
    },
  },
  classify: {
    summary: "classify pending listings with Jev",
    usage: "classify [-n <limit>] [-s <subcat>]… [--no-photos]",
    details: ["Bounded by JEV_DAILY_CAP_USD for the current Europe/Warsaw day.", subcatNote],
    options: {
      subcat: { type: "string", multiple: true, short: "s" },
      limit: { type: "string", short: "n" },
      "no-photos": { type: "boolean" },
    },
    intOptions: { limit: { min: 1 } },
    needsOpenRouter: true,
    showConfigWarnings: true,
    run: async (values, db) => {
      const r = await classifyPending(db(), {
        limit: intFlag(values, "limit", { min: 1 }),
        subcats: values.subcat as string[] | undefined,
        photos: values["no-photos"] ? false : undefined, // default: JEV_PHOTOS
      });
      log.info("classify result", { ...r, cost: Number(r.cost.toFixed(4)) });
      computeStats(db());
      printStatus(db());
    },
  },
  rescore: {
    summary: "re-derive labels from stored Jev answers (free), then stats",
    usage: "rescore",
    details: ["No API calls: re-runs the answer→label mapping over every current classification."],
    options: {},
    run: async (_values, db) => {
      const r = rescoreAll(db());
      log.info("rescore result", r);
      computeStats(db());
      printStatus(db());
    },
  },
  requantify: {
    summary: "recompute unit counts from stored titles + Jev answers (free)",
    usage: "requantify [--dry-run]",
    details: [
      "No API calls: re-derives how many units one price buys and reports the change.",
      "A manual correction quantity always wins; a --dry-run writes nothing.",
    ],
    options: { "dry-run": { type: "boolean" } },
    run: async (values, db) => {
      const r = requantifyAll(db(), { dryRun: !!values["dry-run"] });
      console.log(formatRequantify(r));
      if (r.dryRun || !r.changed) return;
      // Unit prices just moved, so the daily series has to be rebuilt from them.
      computeStats(db());
      printStatus(db());
    },
  },
  stats: {
    summary: "recompute daily stats + baselines",
    usage: "stats",
    options: {},
    run: async (_values, db) => {
      const r = computeStats(db());
      console.log(JSON.stringify(r, null, 2));
    },
  },
  rekey: {
    summary: "recompute the OLX-param product keys from the stored offers (no network, no Jev)",
    usage: "rekey [--dry-run] [-s <subcat>]…",
    details: [
      "optical, laptop-battery, laptop-keyboard, laptop-screen and other get their key from OLX params,",
      "so a listing only improves when it is re-crawled. This recomputes it from the raw offer stored",
      "with each listing. --dry-run writes nothing and reports what would change.",
      subcatNote,
    ],
    options: { "dry-run": { type: "boolean" }, subcat: { type: "string", multiple: true, short: "s" } },
    run: async (values, db) => {
      const r = rekeyFallbackKeys(db(), { dryRun: !!values["dry-run"], subcats: values.subcat as string[] | undefined });
      console.log(formatRekeyReport(r));
      if (!r.dryRun && r.written) computeStats(db());
    },
  },
  compact: {
    summary: "store each observation payload once and reclaim the space (dry run unless --apply)",
    usage: "compact [--apply [--vacuum]] [--expand [--apply]] [--batch <n>]",
    details: [
      "Old rows kept a byte-for-byte copy of the listing's current offer JSON in its latest",
      "observation; this converts them to the stored-once form (every payload stays readable).",
      "The dry run is read-only and safe next to the worker. --apply takes the worker lock and",
      "refuses while the worker runs; it commits in batches, so an interrupted run is finished by",
      "running it again. --vacuum then rebuilds the file to give the space back to the disk, only",
      "when there is room for two copies of the database (WAL + temporary copy).",
      "--expand does the reverse: every observation holds its own payload again. Run it with",
      "--apply before starting an older worker on this database (it would lose payloads) or before",
      "reading observations.raw with your own SQL.",
    ],
    options: { apply: { type: "boolean" }, vacuum: { type: "boolean" }, expand: { type: "boolean" }, batch: { type: "string" } },
    intOptions: { batch: { min: 1, max: 100_000 } },
    run: async (values, db) => {
      const apply = !!values.apply;
      const batch = values.batch === undefined ? undefined : Number(values.batch);
      if (values.expand) {
        if (values.vacuum) throw new UsageError("--expand and --vacuum don't go together (expanding grows the file)");
        if (apply) {
          // Check for room before taking the lock or writing anything.
          const plan = planExpand(config.dbPath, expandObservations(db(), { batchListings: batch }).bytes);
          if (!plan.ok) throw new Error(`not expanding: ${plan.reason}`);
        }
        const lock = apply ? await takeLock() : null;
        try {
          console.log(formatExpandReport(expandObservations(db(), { apply, batchListings: batch })));
        } finally {
          lock?.release();
        }
        return;
      }
      if (values.vacuum && !apply) throw new UsageError("--vacuum needs --apply (a dry run writes nothing)");
      // Check for room before taking the lock or writing anything.
      if (values.vacuum) {
        const plan = planVacuum(config.dbPath);
        if (!plan.ok) throw new Error(`not vacuuming: ${plan.reason} — free some space or run without --vacuum`);
      }
      const lock = apply ? await takeLock() : null;
      try {
        const r = compactObservations(db(), { apply, batchListings: batch });
        console.log(formatCompactReport(r));
        if (values.vacuum) {
          const v = vacuumDb(db(), config.dbPath);
          console.log(`vacuum: ${fmtBytes(v.beforeBytes)} -> ${fmtBytes(v.afterBytes)} in ${(v.ms / 1000).toFixed(1)} s`);
        }
      } finally {
        lock?.release();
      }
    },
  },
  status: {
    summary: "queues, sweep progress/ETA, Jev spend and DB size",
    usage: "status [--json]",
    details: [
      "Read-only. Safe to run next to the worker and the web server.",
      "Reads DB_PATH, and refuses when no database is there (it never creates one).",
    ],
    options: { json: { type: "boolean" } },
    run: async (values, db) => {
      printStatus(db(), { json: !!values.json });
    },
  },
};

// ---------------------------------------------------------------------------
// Help + errors

const program = "olxdemon worker";

function generalHelp(): string {
  const width = Math.max(...Object.keys(commands).map((c) => c.length));
  const lines = [
    `${program} — crawl olx.pl PC parts, classify listings with Jev, keep stats fresh`,
    "",
    "usage: bun run <command> [options]",
    "       bun packages/worker/src/cli.ts <command> [options]",
    "",
    "commands:",
    ...Object.entries(commands).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`),
    "",
    "options:",
    "  -h, --help    show this help, or the help of one command (`bun run status -- --help`)",
    "",
    "Run `bun run <command> -- --help` for options of a single command.",
    "Configuration comes from .env / the environment (see .env.example).",
  ];
  return lines.join("\n");
}

function commandHelp(name: string): string {
  const c = commands[name]!;
  const lines = [`${program} ${c.summary}`, "", `usage: ${c.usage}`, ""];
  const opts = Object.entries(c.options);
  if (opts.length) {
    lines.push("options:");
    for (const [key, o] of opts) {
      const flag = `${o.short ? `-${o.short}, ` : "    "}--${key}${o.type === "string" ? " <value>" : ""}`;
      lines.push(`  ${flag.padEnd(24)} ${optionHelp(key)}`);
    }
  } else {
    lines.push("no options");
  }
  if (c.details?.length) lines.push("", ...c.details.map((d) => `  ${d}`));
  return lines.join("\n");
}

function optionHelp(key: string): string {
  const help: Record<string, string> = {
    subcat: "only this subcategory (repeatable)",
    "max-pages": "stop after N pages per slice (testing)",
    limit: "classify at most N listings",
    "no-photos": "skip the photo fallback pass",
    force: "ignore the worker lock (only if the other worker is idle)",
    json: "machine-readable JSON instead of the report",
    "dry-run": "report only, write nothing",
    apply: "write (the default is a dry run)",
    vacuum: "rebuild the file afterwards to return the space to the disk",
    expand: "the reverse: give every observation its own payload again",
    batch: "listings per transaction (default 2000)",
  };
  return help[key] ?? "";
}

class UsageError extends Error {}

/** Turn a parseArgs error into something a human can act on. */
function usageError(e: unknown, cmd: string): UsageError {
  const err = e as { code?: string; message?: string };
  const msg = err.message ?? String(e);
  if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const opt = msg.match(/'(-{1,2}[^']+)'/)?.[1] ?? msg;
    return new UsageError(`unknown option ${opt} for \`${cmd}\` — see \`bun run ${cmd} -- --help\``);
  }
  if (err.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    const arg = msg.match(/'([^']+)'/)?.[1] ?? msg;
    return new UsageError(`unexpected argument "${arg}" — \`${cmd}\` takes no positional arguments`);
  }
  if (err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return new UsageError(msg.replace(/^.*?: /, ""));
  return new UsageError(msg);
}

/** Integer option with range checking, so `--limit 5x` fails with a clear message. */
function intFlag(values: Values, name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new UsageError(`--${name} expects a whole number, got "${raw}"`);
  if (opts.min !== undefined && n < opts.min) throw new UsageError(`--${name} must be at least ${opts.min} (got ${n})`);
  if (opts.max !== undefined && n > opts.max) throw new UsageError(`--${name} must be at most ${opts.max} (got ${n})`);
  return n;
}

/** Reject unknown subcategory slugs before crawling (the API would just return nothing). */
function checkSubcats(values: Values): void {
  const given = values.subcat as string[] | undefined;
  if (!given?.length) return;
  const valid = SUBCATS.map((s) => s.slug);
  const bad = given.filter((s) => !valid.includes(s));
  if (!bad.length) return;
  const hint = bad.map((b) => `"${b}"${suggest(b, valid) ? ` (did you mean "${suggest(b, valid)}"?)` : ""}`).join(", ");
  throw new UsageError(`unknown subcategor${bad.length > 1 ? "ies" : "y"} ${hint}\n  valid: ${valid.join(" ")}`);
}

function suggest(input: string, options: string[]): string | null {
  let best: string | null = null;
  let bestScore = Infinity;
  for (const o of options) {
    const d = distance(input.toLowerCase(), o.toLowerCase());
    if (d < bestScore) {
      bestScore = d;
      best = o;
    }
  }
  return bestScore <= 3 ? best : null;
}

/** Levenshtein distance (for "did you mean"). */
function distance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

/**
 * Take the worker lock unless `--force`, and explain who holds it otherwise. `forceFlag`: the
 * command has a --force option, so the message may offer it.
 */
async function takeLock(opts: { force?: boolean; forceFlag?: boolean } = {}): Promise<WorkerLock | null> {
  if (opts.force) {
    log.warn("--force: ignoring the worker lock — make sure no other worker is crawling");
    return null;
  }
  const r = acquireWorkerLock(defaultLockPath());
  if (r.ok) return r.lock;
  throw new Error(lockHeldMessage(r.holder, r.path, !!opts.forceFlag));
}

/** Who holds the worker lock and what to do about it (only offers --force where it exists). */
function lockHeldMessage(holder: { pid: number; startedAt: string } | null, path: string, forceFlag: boolean): string {
  const who = holder ? `pid ${holder.pid} since ${holder.startedAt}` : "an unknown process";
  const what = forceFlag
    ? "stop it, or pass --force if you are sure it is idle"
    : "stop the worker (`systemctl stop olxdemon-worker`, or Ctrl-C the daemon) and retry";
  return `another worker is already running (${who}, lock ${path}) — ${what}`;
}

// ---------------------------------------------------------------------------
// Main

async function main(argv: string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (!first || first === "help" || first === "--help" || first === "-h") {
    const target = first === "help" ? rest[0] : undefined;
    if (target && commands[target]) console.log(commandHelp(target));
    else if (target) {
      console.error(`error: unknown command "${target}"\n`);
      console.error(generalHelp());
      return EXIT_USAGE;
    } else console.log(generalHelp());
    return 0;
  }

  const cmd = commands[first];
  if (!cmd) {
    console.error(`error: unknown command "${first}"${suggest(first, Object.keys(commands)) ? ` (did you mean "${suggest(first, Object.keys(commands))}"?)` : ""}\n`);
    console.error(generalHelp());
    return EXIT_USAGE;
  }

  let values: Values = {};
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(commandHelp(first));
    return 0;
  }
  try {
    const parsed = parseArgs({ args: rest, options: cmd.options, allowPositionals: false, strict: true });
    values = parsed.values as Values;
    for (const [name, range] of Object.entries(cmd.intOptions ?? {})) intFlag(values, name, range);
    checkSubcats(values);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`error: ${e.message}`);
      return EXIT_USAGE;
    }
    const err = usageError(e, first);
    console.error(`error: ${err.message}`);
    return EXIT_USAGE;
  }

  // Config problems are reported once, with every bad value, before any work starts.
  assertConfig({ needsOpenRouter: cmd.needsOpenRouter });
  if (cmd.showConfigWarnings) {
    for (const w of validateConfig().filter((i) => i.level === "warn")) log.warn(`config: ${w.key}`, { message: w.message });
  }

  const opened: { db: DB | null } = { db: null };
  const db = () => (opened.db ??= openDb(config.dbPath, { mustExist: !cmd.createsDb }));
  try {
    await cmd.run(values, db);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`error: ${e.message}`);
      return EXIT_USAGE;
    }
    const msg = (e as Error)?.message ?? String(e);
    console.error(`error: ${msg}`);
    if (process.env.DEBUG) console.error((e as Error)?.stack);
    return 1;
  } finally {
    try {
      opened.db?.$client.close();
    } catch {
      /* already closed by the command (the daemon closes its own connection) */
    }
  }
}

export { distance, suggest, intFlag, main, checkSubcats, commandHelp, generalHelp, lockHeldMessage };
