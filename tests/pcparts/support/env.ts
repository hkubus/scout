import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * First import of every pcparts test file.
 * Clears SCOUT_PCPARTS_* env vars, points CATALOG_ADDITIONS_DIR at a clean temporary directory,
 * and replaces globalThis.fetch with a guard that throws on any unintended network request.
 */
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SCOUT_PCPARTS_")) delete process.env[key];
}

const tempAdditionsDir = mkdtempSync(join(tmpdir(), "scout-pcparts-additions-"));
process.env.SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR = tempAdditionsDir;
process.env.SCOUT_PCPARTS_LOCAL_ENABLED = "0";

process.on("exit", () => {
  try {
    rmSync(tempAdditionsDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error on exit
  }
});

export const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`network in tests: unexpected fetch(${String(input)})`);
}) as typeof fetch;
