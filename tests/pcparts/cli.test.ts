import "./support/env";
import { spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { expect } from "./support/expect";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb } from "../../server/pcparts";

const dir = mkdtempSync(join(tmpdir(), "scout-pcparts-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const REPO = resolve(new URL("../..", import.meta.url).pathname);
const CLI_RUNNER = `import("./server/pcparts/cli.ts").then(m => m.main(process.argv.slice(1)).then(c => { process.exitCode = c; }))`;

function cli(...args: string[]) {
  return cliWith({}, ...args);
}

function cliWith(env: Record<string, string>, ...args: string[]) {
  const mapped: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    mapped[k === "DB_PATH" ? "SCOUT_PCPARTS_DB_PATH" : k] = v;
  }
  const p = spawnSync(process.execPath, ["--import", "tsx", "-e", CLI_RUNNER, ...args], {
    cwd: REPO,
    env: {
      ...process.env,
      SCOUT_PCPARTS_DB_PATH: join(dir, "pcparts.sqlite"),
      SCOUT_PCPARTS_OPENROUTER_API_KEY: "",
      DEBUG: "",
      ...mapped,
    },
    encoding: "utf8",
  });
  return { code: p.status ?? 1, out: p.stdout ?? "", err: p.stderr ?? "" };
}

describe("cli help", () => {
  test("no arguments prints the command list", () => {
    const r = cli();
    expect(r.code).toBe(0);
    expect(r.out).toContain("olxdemon worker");
    expect(r.out).toContain("commands:");
    for (const c of ["daemon", "full", "sweep", "classify", "rescore", "stats", "status"]) expect(r.out).toContain(c);
    expect(r.out).toContain("--help");
  });

  test("--help and `help <command>` show per-command options", () => {
    expect(cli("--help").code).toBe(0);
    const status = cli("status", "--help");
    expect(status.code).toBe(0);
    expect(status.out).toContain("usage: status [--json]");
    expect(status.out).toContain("--json");
    const help = cli("help", "sweep");
    expect(help.code).toBe(0);
    expect(help.out).toContain("--max-pages");
    expect(help.out).toContain("subcats:");
  });

  test("help for an unknown command is a usage error", () => {
    const r = cli("help", "nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain('unknown command "nope"');
  });
});

describe("cli argument errors", () => {
  test("unknown command suggests the closest one", () => {
    const r = cli("stat");
    expect(r.code).toBe(2);
    expect(r.err).toContain('unknown command "stat"');
    expect(r.err).toContain('did you mean "stat');
    expect(r.err).toContain("commands:");
  });

  test("unknown option names the command and points at its help", () => {
    const r = cli("status", "--nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option --nope");
    expect(r.err).toContain("bun run status -- --help");
    expect(r.out).toBe("");
  });

  test("an option of another command is rejected too", () => {
    const r = cli("status", "--max-pages", "2");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option --max-pages");
  });

  test("unexpected positional arguments are rejected", () => {
    const r = cli("status", "now");
    expect(r.code).toBe(2);
    expect(r.err).toContain('unexpected argument "now"');
  });

  test("numeric options are validated before doing any work", () => {
    const r = cli("sweep", "--max-pages", "abc");
    expect(r.code).toBe(2);
    expect(r.err).toContain('--max-pages expects a whole number, got "abc"');
    expect(cli("classify", "-n", "0").code).toBe(2);
  });

  test("unknown subcategories list the valid ones", () => {
    const r = cli("sweep", "-s", "graphics");
    expect(r.code).toBe(2);
    expect(r.err).toContain('unknown subcategory "graphics"');
    expect(r.err).toContain("gpu");
    expect(r.err).toContain("cpu");
  });
});

describe("cli configuration", () => {
  test("classify explains that it needs an OpenRouter key", () => {
    const r = cli("classify");
    expect(r.code).toBe(1);
    expect(r.err).toContain("SCOUT_PCPARTS_OPENROUTER_API_KEY");
    expect(r.err).toContain("invalid pcparts configuration");
  });

  test("bad values report the variable name and a hint", () => {
    const p = spawnSync(process.execPath, ["--import", "tsx", "-e", CLI_RUNNER, "status"], {
      cwd: REPO,
      env: {
        ...process.env,
        SCOUT_PCPARTS_DB_PATH: join(dir, "pcparts.sqlite"),
        SCOUT_PCPARTS_SOLD_AFTER_MISSES: "eighty",
        SCOUT_PCPARTS_JEV_CONCURRENCY: "0",
      },
      encoding: "utf8",
    });
    expect(p.status).toBe(1);
    const err = p.stderr ?? "";
    expect(err).toContain("SCOUT_PCPARTS_SOLD_AFTER_MISSES");
    expect(err).toContain("SCOUT_PCPARTS_JEV_CONCURRENCY");
  });
});

describe("cli commands", () => {
  before(() => {
    // The worker made this database; the commands below only read or fix it up.
    openDb(join(dir, "pcparts.sqlite")).$client.close();
  });

  test("status renders the report and --json the same numbers", () => {
    const text = cli("status");
    expect(text.code).toBe(0);
    expect(text.out).toContain("olxdemon status");
    expect(text.out).toContain("none yet");

    const json = cli("status", "--json");
    expect(json.code).toBe(0);
    const snap = JSON.parse(json.out);
    expect(snap.listings).toEqual({ total: 0, active: 0, sold: 0, expired: 0, reposted: 0, gone: 0, other: 0 });
    expect(snap.classify.pending).toBe(0);
    expect(snap.jev.cap).toBeGreaterThan(0);
    expect(snap.db.journalMode).toBe("wal");
  });

  test("compact is a dry run by default; --vacuum needs --apply; --apply refuses while a worker runs", () => {
    const dry = cli("compact");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("dry run");
    expect(dry.out).toContain("would free");

    const vac = cli("compact", "--vacuum");
    expect(vac.code).toBe(2);
    expect(vac.err).toContain("--vacuum needs --apply");

    // A live worker holds the lock (this test process stands in for it).
    const lock = join(dir, "worker.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    try {
      const busy = cli("compact", "--apply");
      expect(busy.code).toBe(1);
      expect(busy.err).toContain("another worker is already running");
      // compact has no --force, so the hint must not offer one.
      expect(busy.err).not.toContain("--force");
      expect(busy.err).toContain("stop the worker (`systemctl stop olxdemon-worker`, or Ctrl-C the daemon) and retry");
      // sweep has one: there the hint offers it (and nothing is crawled, the lock check comes first).
      // (Pointed at a closed local port anyway, so a broken lock check can never reach olx.pl.)
      const sweep = cliWith({ OLX_BASE_URL: "http://127.0.0.1:9", OLX_MAX_RETRIES: "0" }, "sweep", "--max-pages", "1");
      expect(sweep.code).toBe(1);
      expect(sweep.err).toContain("pass --force if you are sure it is idle");
    } finally {
      rmSync(lock, { force: true });
    }

    const applied = cli("compact", "--apply", "--batch", "500");
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("rows converted");
    expect(existsSync(lock)).toBe(false); // released
  });

  test("compact --expand is a dry run by default, refuses --vacuum and a running worker", () => {
    const dry = cli("compact", "--expand");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("compact --expand: dry run");
    expect(dry.out).toContain("would add");

    const vac = cli("compact", "--expand", "--apply", "--vacuum");
    expect(vac.code).toBe(2);
    expect(vac.err).toContain("--expand and --vacuum");

    const lock = join(dir, "worker.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    try {
      const busy = cli("compact", "--expand", "--apply");
      expect(busy.code).toBe(1);
      expect(busy.err).toContain("another worker is already running");
    } finally {
      rmSync(lock, { force: true });
    }

    const applied = cli("compact", "--expand", "--apply");
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("rows expanded");
    expect(existsSync(lock)).toBe(false);
  });

  test("stats runs on an empty DB", () => {
    const r = cli("stats");
    expect(r.code).toBe(0);
    expect(r.out).toContain("{");
  });
});

describe("cli and the web settings", () => {
  test("a bad WEB_* value does not stop a worker command (the web server refuses it itself)", () => {
    const r = cliWith({ WEB_RATE_LIMIT: "0", WEB_PUBLIC: "ture", WEB_CACHE_MIN_MS: "soon" }, "status", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).listings.total).toBe(0);
  });
});

describe("cli without a database", () => {
  // A systemd install keeps olx.db in /var/lib/olxdemon; `bun run status` in the checkout without
  // DB_PATH used to create (and migrate) an empty ./data/olx.db and report zeros as if it were real.
  const missing = join(dir, "elsewhere", "olx.db");
  for (const args of [["status"], ["status", "--json"], ["stats"], ["requantify", "--dry-run"], ["rekey", "--dry-run"], ["compact"], ["rescore"]]) {
    test(`${args.join(" ")} refuses instead of creating one`, () => {
      const r = cliWith({ DB_PATH: missing }, ...args);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`no database at ${missing}; set SCOUT_PCPARTS_DB_PATH`);
      expect(r.out).toBe("");
      expect(existsSync(join(dir, "elsewhere"))).toBe(false);
    });
  }
});
