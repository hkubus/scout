import "./support/env";
import { join } from "node:path";
import { describe, test } from "node:test";
import { catalogAdditionsDirFor, config, readPcpartsConfig, REPO_ROOT, validateConfig } from "../../server/pcparts/config";
import { expect } from "./support/expect";

describe("pcparts config", () => {
  test("uses documented defaults when env is empty", () => {
    const { config: cfg, problems } = readPcpartsConfig({});
    expect(problems).toEqual([]);
    expect(cfg.dbPath).toBe(join(REPO_ROOT, "data/pcparts/pcparts.sqlite"));
    expect(cfg.openrouterKey).toBe("");
    expect(cfg.jevModel).toBe("typesafe/jev-1.14");
    expect(cfg.statsMinN).toBe(3);
    expect(cfg.statsTrimK).toBe(1.5);
    expect(cfg.soldAfterMisses).toBe(2);
    expect(cfg.confThreshold).toBe(0.7);
    expect(cfg.excludeProb).toBe(0.5);
    expect(cfg.jevDailyCapUsd).toBe(2);
    expect(cfg.sweepIntervalHours).toBe(24);
    expect(cfg.statsWindowDays).toBe(30);
    expect(cfg.olxRequestDelayMs).toBe(2000);
    expect(cfg.jevPhotos).toBe(true);
    expect(cfg.jevSkipDamaged).toBe(true);
  });

  test("never falls back to Scout's OpenRouter key or generic OPENROUTER_API_KEY", () => {
    const { config: cfg } = readPcpartsConfig({
      SCOUT_OPENROUTER_API_KEY: "scout-key",
      OPENROUTER_API_KEY: "generic-key",
    });
    expect(cfg.openrouterKey).toBe("");
    const issues = validateConfig({ needsOpenRouter: true, cfg, problems: [] });
    expect(issues.some((i) => i.level === "error" && i.key === "SCOUT_PCPARTS_OPENROUTER_API_KEY")).toBe(true);
  });

  test("reads SCOUT_PCPARTS_OPENROUTER_API_KEY when set", () => {
    const { config: cfg } = readPcpartsConfig({
      SCOUT_PCPARTS_OPENROUTER_API_KEY: "dedicated-key",
    });
    expect(cfg.openrouterKey).toBe("dedicated-key");
  });

  test("catalogAdditionsDirFor follows DB_PATH unless CATALOG_DIR overrides it", () => {
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_DB_PATH: "/var/lib/scout-pcparts/pcparts.sqlite" })).toBe(
      "/var/lib/scout-pcparts/catalog-additions",
    );
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_CATALOG_DIR: "/custom/catalog" })).toBeNull();
    expect(
      catalogAdditionsDirFor({
        SCOUT_PCPARTS_CATALOG_DIR: "/custom/catalog",
        SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR: "/custom/additions",
      }),
    ).toBe("/custom/additions");
  });

  test("records parse problems and out-of-range errors", () => {
    const { config: cfg, problems } = readPcpartsConfig({
      SCOUT_PCPARTS_JEV_CONCURRENCY: "not-a-number",
      SCOUT_PCPARTS_SOLD_AFTER_MISSES: "99",
    });
    expect(problems).toHaveLength(1);
    const issues = validateConfig({ cfg, problems });
    expect(issues.some((i) => i.level === "error" && i.key === "SCOUT_PCPARTS_JEV_CONCURRENCY")).toBe(true);
    expect(issues.some((i) => i.level === "error" && i.key === "SCOUT_PCPARTS_SOLD_AFTER_MISSES")).toBe(true);
  });

  test("test env preload clears SCOUT_PCPARTS_* and guards globalThis.fetch", async () => {
    expect(config.openrouterKey).toBe("");
    await expect(fetch("https://example.com")).rejects.toThrow(/network in tests/);
  });
});
