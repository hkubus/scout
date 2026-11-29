import "./support/env";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  addCatalogEntry,
  CATALOG_TYPES,
  catalogAdditionsFile,
  catalogChangedAt,
  catalogNameKey,
  catalogVersion,
  candidatesFor,
  ensureCatalogEntry,
  findEntry,
  formatCatalog,
  loadCatalog,
  titleMatch,
  type CatalogType,
} from "../../server/pcparts/catalog";
import { catalogAdditionsDirFor, config, REPO_ROOT } from "../../server/pcparts/config";
import { productName } from "../../server/pcparts/products";
import { expect } from "./support/expect";

const TRACKED = join(REPO_ROOT, "pcparts/catalog");
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const trackedBefore = CATALOG_TYPES.map((t) => sha(join(TRACKED, `${t}.json`)));

const EXPECTED_CATALOG_HASHES: Record<CatalogType, string> = {
  cpu: "38ae11150e8f06ad55e4db07eb33a38cb5daffd2fc965e9062fda31cf4950857",
  gpu: "148b58c8c1233b8f88ac15484d69d37c62f16a8d7472b40dc23b7631ed046b5f",
};
const GOLDEN_CATALOG_VERSION = "ac0c6c3d2c";

const settable = config as { catalogDir: string; catalogAdditionsDir: string | null };
const original = { catalogDir: config.catalogDir, catalogAdditionsDir: config.catalogAdditionsDir };
let root = "";
let base = "";
let additions = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-pcparts-catalog-"));
  base = join(root, "base");
  additions = join(root, "data", "catalog-additions");
  cpSync(TRACKED, base, { recursive: true });
  settable.catalogDir = base;
  settable.catalogAdditionsDir = additions;
});
afterEach(() => {
  settable.catalogDir = original.catalogDir;
  settable.catalogAdditionsDir = original.catalogAdditionsDir;
  rmSync(root, { recursive: true, force: true });
});
after(() => {
  expect(CATALOG_TYPES.map((t) => sha(join(TRACKED, `${t}.json`)))).toEqual(trackedBefore);
});

const writeAdditions = (type: CatalogType, entries: object[]) => {
  mkdirSync(additions, { recursive: true });
  writeFileSync(join(additions, `${type}.json`), JSON.stringify({ type, entries }));
  const later = new Date(Date.now() + 5000);
  utimesSync(join(additions, `${type}.json`), later, later);
};
const afterStatInterval = () => delay(1050);

describe("catalog pins", () => {
  test("tracked catalog files match olxdemon 5c16dd4 sha256 and golden catalogVersion", () => {
    for (const type of CATALOG_TYPES) {
      expect(sha(join(TRACKED, `${type}.json`))).toBe(EXPECTED_CATALOG_HASHES[type]);
    }
    expect(catalogVersion()).toBe(GOLDEN_CATALOG_VERSION);
  });
});

describe("catalog additions", () => {
  test("an addition lands in the additions file and the tracked file stays byte-identical", () => {
    const baseBefore = readFileSync(join(base, "gpu.json"));
    const entry = addCatalogEntry("gpu", { id: "rtx-9999-test", name: "NVIDIA GeForce RTX 9999 Test", brand: "nvidia", family: "Added" });
    expect(entry.id).toBe("rtx-9999-test");
    expect(readFileSync(join(base, "gpu.json")).equals(baseBefore)).toBe(true);
    const file = join(additions, "gpu.json");
    expect(catalogAdditionsFile("gpu")).toBe(file);
    const written = JSON.parse(readFileSync(file, "utf8")) as { type: string; entries: { id: string }[] };
    expect(written).toEqual({ type: "gpu", entries: [entry] });
    expect(readFileSync(file, "utf8")).toBe(formatCatalog({ type: "gpu", entries: [entry] }));
    addCatalogEntry("gpu", { id: "rtx-9998-test", name: "NVIDIA GeForce RTX 9998 Test", brand: "nvidia", family: "Added" });
    expect((JSON.parse(readFileSync(file, "utf8")) as { entries: { id: string }[] }).entries.map((e) => e.id)).toEqual([
      "rtx-9999-test",
      "rtx-9998-test",
    ]);
    expect(readFileSync(join(base, "gpu.json")).equals(baseBefore)).toBe(true);
    expect(existsSync(join(additions, "cpu.json"))).toBe(false);
  });

  test("the additions file and its directory are the owner's alone, whatever the umask", () => {
    const old = process.umask(0o022);
    try {
      addCatalogEntry("cpu", { id: "core-i9-99999k-test", name: "Intel Core i9-99999K Test", brand: "intel", family: "Added" });
    } finally {
      process.umask(old);
    }
    expect(statSync(join(additions, "cpu.json")).mode & 0o777).toBe(0o600);
    expect(statSync(additions).mode & 0o777).toBe(0o700);
  });

  test("every reader sees the tracked entries plus the additions", () => {
    const count = loadCatalog("gpu").entries.length;
    addCatalogEntry("gpu", { id: "rtx-9999-test", name: "NVIDIA GeForce RTX 9999 Test", brand: "nvidia", family: "Added" });
    const merged = loadCatalog("gpu").entries;
    expect(merged.length).toBe(count + 1);
    expect(merged.at(-1)!.id).toBe("rtx-9999-test");
    expect(findEntry("gpu:rtx-9999-test")?.name).toBe("NVIDIA GeForce RTX 9999 Test");
    expect(findEntry("gpu:gtx-1070")?.name).toBe("NVIDIA GeForce GTX 1070");
    expect(productName("gpu:rtx-9999-test")).toBe("NVIDIA GeForce RTX 9999 Test");
    expect(candidatesFor("gpu", "Sprzedam RTX 9999 Test").map((e) => e.id)).toContain("rtx-9999-test");
    expect(titleMatch("gpu", "Karta NVIDIA GeForce RTX 9999 Test")).toBe("rtx-9999-test");
  });

  test("hand-written additions are read too, and a broken file is skipped, not served or overwritten", async () => {
    writeAdditions("gpu", [
      { id: "hand-added-test", name: "Hand Added Test", brand: "other", family: "Added" },
      { id: "Bad Id", name: "x" },
    ]);
    const warn = mock.method(console, "warn", () => {});
    try {
      await afterStatInterval();
      expect(findEntry("gpu:hand-added-test")?.name).toBe("Hand Added Test");
      expect(loadCatalog("gpu").entries.some((e) => e.id === "Bad Id")).toBe(false);

      writeFileSync(join(additions, "gpu.json"), "{ not json");
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(additions, "gpu.json"), later, later);
      await afterStatInterval();
      expect(findEntry("gpu:hand-added-test")).toBeUndefined();
      expect(findEntry("gpu:gtx-1070")?.name).toBe("NVIDIA GeForce GTX 1070");
      expect(() =>
        addCatalogEntry("gpu", { id: "rtx-9999-test", name: "NVIDIA GeForce RTX 9999 Test", brand: "nvidia", family: "Added" }),
      ).toThrow(/not a catalog file/);
      expect(readFileSync(join(additions, "gpu.json"), "utf8")).toBe("{ not json");
      expect(warn.mock.calls.map((c) => String(c.arguments[0])).join("\n")).toMatch(/not a catalog file/);
    } finally {
      warn.mock.restore();
    }
  });

  test("on an id clash the tracked entry wins, with one warning", async () => {
    writeAdditions("gpu", [
      { id: "gtx-1070", name: "Someone's GTX 1070", brand: "nvidia", family: "Added" },
      { id: "clash-free-test", name: "Clash Free Test", brand: "other", family: "Added" },
    ]);
    const warn = mock.method(console, "warn", () => {});
    try {
      await afterStatInterval();
      expect(findEntry("gpu:gtx-1070")?.name).toBe("NVIDIA GeForce GTX 1070");
      expect(loadCatalog("gpu").entries.filter((e) => e.id === "gtx-1070")).toHaveLength(1);
      expect(findEntry("gpu:clash-free-test")?.name).toBe("Clash Free Test");
      loadCatalog("gpu");
      const clashes = warn.mock.calls.filter((c) => /gtx-1070 is in both/.test(String(c.arguments[0])));
      expect(clashes).toHaveLength(1);
    } finally {
      warn.mock.restore();
    }
  });

  test("catalogVersion and catalogChangedAt move when either side changes", async () => {
    const plain = createHash("sha1");
    for (const t of CATALOG_TYPES) plain.update(readFileSync(join(base, `${t}.json`), "utf8"));
    const v0 = catalogVersion();
    expect(v0).toBe(plain.digest("hex").slice(0, 10));
    const t0 = catalogChangedAt();

    addCatalogEntry("gpu", { id: "rtx-9999-test", name: "NVIDIA GeForce RTX 9999 Test", brand: "nvidia", family: "Added" });
    const v1 = catalogVersion();
    expect(v1).not.toBe(v0);
    expect(catalogChangedAt()).toBeGreaterThanOrEqual(t0);
    expect(catalogChangedAt()).toBe(statSync(join(additions, "gpu.json")).mtimeMs);

    writeFileSync(join(base, "cpu.json"), readFileSync(join(base, "cpu.json"), "utf8") + "\n");
    const later = new Date(Date.now() + 20_000);
    utimesSync(join(base, "cpu.json"), later, later);
    await afterStatInterval();
    expect(catalogVersion()).not.toBe(v1);
    expect(catalogChangedAt()).toBe(later.getTime());
  });

  test("CATALOG_DIR set without CATALOG_ADDITIONS_DIR: additions go into its files", () => {
    settable.catalogAdditionsDir = null;
    expect(catalogAdditionsFile("gpu")).toBeNull();
    const before = loadCatalog("gpu").entries.length;
    addCatalogEntry("gpu", { id: "rtx-9999-test", name: "NVIDIA GeForce RTX 9999 Test", brand: "nvidia", family: "Added" });
    const file = JSON.parse(readFileSync(join(base, "gpu.json"), "utf8")) as { entries: { id: string }[] };
    expect(file.entries).toHaveLength(before + 1);
    expect(file.entries.at(-1)!.id).toBe("rtx-9999-test");
    expect(existsSync(additions)).toBe(false);
    expect(findEntry("gpu:rtx-9999-test")?.name).toBe("NVIDIA GeForce RTX 9999 Test");
  });

  test("only a known catalog type can become a file name", () => {
    for (const type of ["../gpu", "gpu/../../x", "GPU", "", "constructor"]) {
      expect(() => catalogAdditionsFile(type as CatalogType)).toThrow(/unknown catalog type/);
      expect(() => addCatalogEntry(type as CatalogType, { id: "x-test", name: "X", brand: "", family: "" })).toThrow(/unknown catalog type/);
    }
    expect(existsSync(additions)).toBe(false);
  });
});

describe("one entry per model", () => {
  test("catalogNameKey ignores case, accents, spacing and punctuation, nothing else", () => {
    const k = catalogNameKey("NVIDIA GeForce RTX 3060 Ti");
    for (const same of [
      "nvidia geforce rtx 3060 ti",
      "NVIDIA  GeForce RTX-3060Ti.",
      " NVIDIA GeForce (RTX 3060 Ti) ",
      "NVIDIA GeForce RTX 3060 Tí",
    ]) {
      expect(catalogNameKey(same)).toBe(k);
    }
    expect(catalogNameKey("NVIDIA GeForce RTX 3060")).not.toBe(k);
    expect(catalogNameKey("Intel Core i5-12400F")).not.toBe(catalogNameKey("Intel Core i5-12400"));
    expect(catalogNameKey("Видеокарта ГТХ")).toBe("видеокартагтх");
    expect(catalogNameKey(" - ! ")).toBe("");
  });

  test("catalogNameKey keeps a + (as plus): it names another model", () => {
    const plus = catalogNameKey("NVIDIA GeForce 9800 GTX+");
    expect(catalogNameKey("NVIDIA GeForce 9800 GTX")).not.toBe(plus);
    for (const same of [
      "nvidia geforce 9800 gtx +",
      "NVIDIA GeForce 9800-GTX+.",
      "NVIDIA GeForce 9800 GTX plus",
      "NVIDIA GeForce 9800 GTX＋",
    ]) {
      expect(catalogNameKey(same)).toBe(plus);
    }
    expect(catalogNameKey("AMD Sempron 3000")).not.toBe(catalogNameKey("AMD Sempron 3000+"));
  });

  test("ensureCatalogEntry adds a base model next to its + variant, and finds a tracked + model by its name", () => {
    expect(ensureCatalogEntry("gpu", { id: "9800-gtx-plus-test", name: "NVIDIA GeForce 9800 GTX+ Test", brand: "", family: "" })).toMatchObject({
      existed: false,
      matchedBy: null,
    });
    expect(ensureCatalogEntry("gpu", { id: "9800-gtx-test", name: "NVIDIA GeForce 9800 GTX Test", brand: "", family: "" })).toMatchObject({
      entry: { id: "9800-gtx-test" },
      existed: false,
    });
    expect(ensureCatalogEntry("gpu", { id: "another-id-test", name: "nvidia geforce 9800 gtx+ test", brand: "", family: "" })).toMatchObject({
      entry: { id: "9800-gtx-plus-test" },
      existed: true,
      matchedBy: "name",
    });
    expect(ensureCatalogEntry("cpu", { id: "amd-sempron-3000-plus", name: "AMD Sempron 3000+", brand: "", family: "" })).toMatchObject({
      entry: { id: "sempron-3000" },
      existed: true,
      matchedBy: "name",
    });
  });

  test("ensureCatalogEntry returns a tracked or added entry with that name or id instead of a second one", () => {
    const tracked = ensureCatalogEntry("gpu", { id: "nvidia-geforce-gtx-1070", name: "nvidia geforce GTX-1070", brand: "", family: "" });
    expect(tracked).toEqual({ entry: loadCatalog("gpu").entries.find((e) => e.id === "gtx-1070")!, existed: true, matchedBy: "name" });
    expect(existsSync(additions)).toBe(false);

    const created = ensureCatalogEntry("cpu", { id: "intel-core-i9-99999k-test", name: "Intel Core i9-99999K Test", brand: "intel", family: "Added" });
    expect(created.existed).toBe(false);
    expect(created.matchedBy).toBeNull();
    const file = join(additions, "cpu.json");
    const written = readFileSync(file, "utf8");
    expect(ensureCatalogEntry("cpu", { id: "other-id-test", name: "intel core i9 99999k test", brand: "", family: "" })).toEqual({
      entry: created.entry,
      existed: true,
      matchedBy: "name",
    });
    expect(ensureCatalogEntry("cpu", { id: "intel-core-i9-99999k-test", name: "Different Name Test", brand: "", family: "" })).toEqual({
      entry: created.entry,
      existed: true,
      matchedBy: "id",
    });
    expect(readFileSync(file, "utf8")).toBe(written);
    expect(() => ensureCatalogEntry("cpu", { id: "", name: "!!!", brand: "", family: "" })).toThrow(/id must match/);
    expect(() => ensureCatalogEntry("cpu", { id: "Bad Id", name: "Intel Core i9-99999K Test", brand: "", family: "" })).toThrow(/id must match/);
  });

  test("in the legacy CATALOG_DIR layout too", () => {
    settable.catalogAdditionsDir = null;
    const before = readFileSync(join(base, "gpu.json"));
    expect(ensureCatalogEntry("gpu", { id: "x-test", name: "NVIDIA GeForce GTX 1070", brand: "", family: "" }).entry.id).toBe("gtx-1070");
    expect(readFileSync(join(base, "gpu.json")).equals(before)).toBe(true);
  });
});

describe("where additions live", () => {
  test("next to the database by default, CATALOG_ADDITIONS_DIR when set, CATALOG_DIR's files when only that is set", () => {
    expect(catalogAdditionsDirFor({})).toBe(join(REPO_ROOT, "data/pcparts", "catalog-additions"));
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_DB_PATH: "/var/lib/scout-pcparts/pcparts.sqlite" })).toBe(
      "/var/lib/scout-pcparts/catalog-additions",
    );
    expect(
      catalogAdditionsDirFor({
        SCOUT_PCPARTS_DB_PATH: "/var/lib/scout-pcparts/pcparts.sqlite",
        SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR: "/srv/additions",
      }),
    ).toBe("/srv/additions");
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR: " extra/additions " })).toBe(join(REPO_ROOT, "extra/additions"));
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_CATALOG_DIR: "/srv/catalog" })).toBeNull();
    expect(
      catalogAdditionsDirFor({ SCOUT_PCPARTS_CATALOG_DIR: "/srv/catalog", SCOUT_PCPARTS_CATALOG_ADDITIONS_DIR: "/srv/additions" }),
    ).toBe("/srv/additions");
    expect(catalogAdditionsDirFor({ SCOUT_PCPARTS_CATALOG_DIR: "  " })).toBe(join(REPO_ROOT, "data/pcparts", "catalog-additions"));
  });
});
