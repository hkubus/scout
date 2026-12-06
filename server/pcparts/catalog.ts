import { createHash } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "./config";

export type CatalogType = "gpu" | "cpu";
export const CATALOG_TYPES: CatalogType[] = ["gpu", "cpu"];

export type CatalogEntry = {
  /** Unique within the catalog, [a-z0-9-], used as the Jev choice key. */
  id: string;
  name: string;
  brand: string;
  family: string;
  vram?: string;
  /** Model number + suffix used for the fuzzy shortlist (CPU). */
  match?: { num: string; suffix: string };
  /** Extra strings that should hit the shortlist (e.g. marketing names). */
  aliases?: string[];
};

export type Catalog = { type: CatalogType; entries: CatalogEntry[] };

/** Jev choice questions accept up to 255 options; keep one slot for "none". */
export const MAX_CHOICE_OPTIONS = 254;

// Where a catalog lives. The tracked files in `config.catalogDir` (packages/core/catalog) are the
// base and are never written; "Add a missing model" writes `<config.catalogAdditionsDir>/<type>.json`
// in the data directory instead, so a deployed checkout stays as git has it. Every reader below
// (findEntry, the shortlist, catalogVersion, the API) sees the base with the additions appended;
// on an id both have, the base entry wins. With CATALOG_DIR set and no CATALOG_ADDITIONS_DIR,
// `catalogAdditionsDir` is null and additions go into the base files, as before.

/** One catalog file as read; `mtimeMs` is null for an additions file that does not exist (yet). */
type FileState = { path: string; mtimeMs: number | null; raw: string; entries: CatalogEntry[] };
type Loaded = {
  base: FileState & { mtimeMs: number };
  /** Null in the legacy layout (additions are in the base file). */
  additions: FileState | null;
  /** Why the additions file could not be used (it is then read as empty and never overwritten). */
  additionsError: string | null;
  /** The newer of the two files' mtimes. */
  mtimeMs: number;
  statAt: number;
  catalog: Catalog;
};

const cache = new Map<CatalogType, Loaded>();

/**
 * How long a read trusts the files it read without a stat(). Lookups (findEntry, the matcher, the
 * API's dataVersion) run many times per request, so a hand edit of a catalog file shows within a
 * second; an addition made through this module drops the cache, so it shows at once.
 */
const STAT_EVERY_MS = 1000;

/** Additions files are the service's alone, like olx.db and the session store under the units. */
export const CATALOG_ADDITIONS_FILE_MODE = 0o600;
const CATALOG_ADDITIONS_DIR_MODE = 0o700;

/** The type, checked: it becomes a file name, so nothing but a known type may reach a path. */
function checkedType(type: string): CatalogType {
  if (!(CATALOG_TYPES as string[]).includes(type)) throw new Error(`unknown catalog type ${JSON.stringify(type).slice(0, 40)}`);
  return type as CatalogType;
}

const baseFile = (type: CatalogType) => join(config.catalogDir, `${checkedType(type)}.json`);

/** The additions file of a type, or null when additions are written into the base file. */
export function catalogAdditionsFile(type: CatalogType): string | null {
  return config.catalogAdditionsDir === null ? null : join(config.catalogAdditionsDir, `${checkedType(type)}.json`);
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

const VALID_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function parseCatalogFile(type: CatalogType, raw: string): CatalogEntry[] {
  const parsed = JSON.parse(raw) as Partial<Catalog>;
  if (!parsed || !Array.isArray(parsed.entries)) throw new Error("no entries array");
  if (parsed.type !== undefined && parsed.type !== type) throw new Error(`type is ${JSON.stringify(parsed.type)}, not "${type}"`);
  return parsed.entries;
}

const warned = new Set<string>();
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[catalog] ${message}`);
}

/** Read the additions file; a missing file is no additions, a broken one is reported and skipped. */
function readAdditions(type: CatalogType, path: string, mtimeMs: number | null): { state: FileState; error: string | null } {
  if (mtimeMs === null) return { state: { path, mtimeMs, raw: "", entries: [] }, error: null };
  const raw = readFileSync(path, "utf8");
  try {
    const entries = parseCatalogFile(type, raw).filter((e) => {
      const ok = !!e && typeof e === "object" && typeof e.id === "string" && VALID_ID.test(e.id) && typeof e.name === "string" && !!e.name.trim();
      if (!ok) warnOnce(`bad-entry:${path}:${mtimeMs}:${JSON.stringify(e).slice(0, 80)}`, `${path}: skipped an entry without a valid id and name`);
      return ok;
    });
    return { state: { path, mtimeMs, raw, entries }, error: null };
  } catch (err) {
    const error = `${path} is not a catalog file (${err instanceof Error ? err.message : String(err)}); its additions are ignored until it is fixed`;
    warnOnce(`broken:${path}:${mtimeMs}`, error);
    return { state: { path, mtimeMs, raw: "", entries: [] }, error };
  }
}

/** Base entries, then the additions the base does not already have (the base wins an id clash). */
function merge(type: CatalogType, base: CatalogEntry[], additions: FileState | null): CatalogEntry[] {
  if (!additions?.entries.length) return base;
  const ids = new Set(base.map((e) => e.id));
  const out = base.slice();
  for (const e of additions.entries) {
    if (ids.has(e.id)) {
      warnOnce(`clash:${type}:${e.id}`, `${type} entry ${e.id} is in both ${baseFile(type)} and ${additions.path}; the first one is used`);
      continue;
    }
    ids.add(e.id);
    out.push(e);
  }
  return out;
}

function read(type: CatalogType): Loaded {
  const basePath = baseFile(type);
  const addPath = catalogAdditionsFile(type);
  const hit = cache.get(type);
  const now = Date.now();
  const samePaths = !!hit && hit.base.path === basePath && (hit.additions?.path ?? null) === addPath;
  if (hit && samePaths && now - hit.statAt < STAT_EVERY_MS) return hit;
  const baseMtime = statSync(basePath).mtimeMs;
  const addMtime = addPath === null ? null : mtimeOf(addPath);
  const sameAdditions = !!hit && (hit.additions?.mtimeMs ?? null) === addMtime;
  if (hit && samePaths && hit.base.mtimeMs === baseMtime && sameAdditions) {
    hit.statAt = now;
    return hit;
  }
  let base: Loaded["base"];
  if (hit && samePaths && hit.base.mtimeMs === baseMtime) base = hit.base;
  else {
    const raw = readFileSync(basePath, "utf8");
    base = { path: basePath, mtimeMs: baseMtime, raw, entries: parseCatalogFile(type, raw) };
  }
  let additions: FileState | null = null;
  let additionsError: string | null = null;
  if (addPath !== null) {
    if (hit?.additions && samePaths && sameAdditions) {
      additions = hit.additions;
      additionsError = hit.additionsError;
    } else ({ state: additions, error: additionsError } = readAdditions(type, addPath, addMtime));
  }
  const loaded: Loaded = {
    base,
    additions,
    additionsError,
    mtimeMs: Math.max(base.mtimeMs, additions?.mtimeMs ?? 0),
    statAt: now,
    catalog: { type, entries: merge(type, base.entries, additions) },
  };
  cache.set(type, loaded);
  return loaded;
}

/** The catalog every reader uses: the tracked entries plus the admin additions. */
export function loadCatalog(type: CatalogType): Catalog {
  return read(type).catalog;
}

/** When any catalog file (tracked or additions) last changed (ms epoch). */
export function catalogChangedAt(): number {
  return Math.max(...CATALOG_TYPES.map((t) => read(t).mtimeMs));
}

let versionMemo: { raws: string[]; version: string } | null = null;

/**
 * Changes whenever a catalog's content changes, tracked or added; stored on every classification.
 * Without additions it is the hash of the tracked files alone, exactly what it was before
 * additions existed, so an upgrade does not make every classification look out of date.
 */
export function catalogVersion(): string {
  const loaded = CATALOG_TYPES.map((t) => read(t));
  const raws = [
    ...loaded.map((l) => l.base.raw),
    ...loaded.map((l, i) => (l.additions?.entries.length ? `\0additions:${CATALOG_TYPES[i]}\0${l.additions.raw}` : "")),
  ];
  if (versionMemo && versionMemo.raws.every((r, i) => r === raws[i])) return versionMemo.version;
  const h = createHash("sha1");
  for (const r of raws) if (r) h.update(r);
  versionMemo = { raws, version: h.digest("hex").slice(0, 10) };
  return versionMemo.version;
}

export function productKeyFor(type: CatalogType, entryId: string) {
  return `${type}:${entryId}`;
}

export function findEntry(productKey: string): (CatalogEntry & { type: CatalogType }) | undefined {
  const [type, id] = productKey.split(":") as [string, string | undefined];
  if (!CATALOG_TYPES.includes(type as CatalogType) || !id) return undefined;
  const model = entryIndex(type as CatalogType).byId.get(id);
  return model ? { ...model.entry, type: type as CatalogType } : undefined;
}

/** One entry per line: diff-friendly and easy to hand-edit. */
export function formatCatalog(c: Catalog): string {
  const lines = c.entries.map((e) => "    " + JSON.stringify(e));
  return `{\n  "type": ${JSON.stringify(c.type)},\n  "entries": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

/** Write a catalog file whole: a temporary file, flushed, then renamed over the old one. */
function writeCatalogFile(path: string, c: Catalog, mode?: number) {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", mode ?? 0o666);
  try {
    writeSync(fd, formatCatalog(c));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // openSync's mode goes through the umask; the additions file is the service's alone whatever it is.
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/**
 * Append one entry: to the additions file, or to the base file in the legacy layout. Refuses to
 * replace an additions file it could not read, which would lose the entries in it.
 */
function appendEntry(type: CatalogType, entry: CatalogEntry) {
  const loaded = read(type);
  const addPath = catalogAdditionsFile(type);
  if (addPath === null) {
    writeCatalogFile(loaded.base.path, { type, entries: [...loaded.base.entries, entry] });
  } else {
    if (loaded.additionsError) throw new Error(loaded.additionsError);
    mkdirSync(dirname(addPath), { recursive: true, mode: CATALOG_ADDITIONS_DIR_MODE });
    writeCatalogFile(addPath, { type, entries: [...(loaded.additions?.entries ?? []), entry] }, CATALOG_ADDITIONS_FILE_MODE);
  }
  cache.delete(type);
}

/**
 * The model number and suffix at the end of a CPU name ("Core i5-12400F" -> 12400 / "f",
 * "Xeon E5-2680 v4" -> 2680 / "v4"). Whitespace is collapsed first so the pattern needs no
 * `\s*` runs: three adjacent ones around an optional "-" made the old pattern cubic on a long run
 * of spaces (an 800-char name took 319 ms, a 64 KB one hours). This one is linear.
 */
export function cpuNameMatch(name: string): { num: string; suffix: string } | null {
  const m = name.trim().replace(/\s+/g, " ").match(/(\d{3,5}) ?-? ?([a-z]{0,3}\d?[a-z]?)(?: (v\d))? ?$/i);
  return m ? { num: m[1]!, suffix: ((m[2] ?? "") + (m[3] ?? "")).toLowerCase() } : null;
}

function checkNewEntry(type: CatalogType, entry: CatalogEntry) {
  checkedType(type);
  if (!VALID_ID.test(entry.id)) throw new Error("id must match [a-z0-9-], max 63 chars");
  if (!entry.name.trim()) throw new Error("name required");
}

/**
 * A model name with case, accents, spacing and punctuation taken out, so "GeForce RTX 3060 Ti",
 * "geforce  rtx-3060ti" and "GeForce RTX 3060 Ti." are one key. Letters and digits of any script
 * are kept; a name with none gives "", which matches nothing. A "+" is part of the model ("9800
 * GTX+" is not the "9800 GTX", "Sempron 3000+" is how AMD spells that one), so it is kept as
 * "plus": dropping it made the base model unaddable next to its + variant.
 */
export function catalogNameKey(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/ł/g, "l")
    .replace(/\+/g, " plus ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export type EnsuredEntry = {
  entry: CatalogEntry;
  /** True when the catalog had the model already and nothing was written. */
  existed: boolean;
  /** What matched an existing entry: its name (as catalogNameKey), else its id; null for a new one. */
  matchedBy: "name" | "id" | null;
};

/**
 * Add an entry unless the merged catalog (tracked plus additions) already has the model: an entry
 * whose name has the same catalogNameKey, or else one with the same id. That entry is returned
 * as stored, and nothing is written. A second entry for one model would split its listings and
 * prices between two product keys. The check and the append are one synchronous step, so two
 * requests for one name in this process cannot both add it.
 */
export function ensureCatalogEntry(type: CatalogType, entry: CatalogEntry): EnsuredEntry {
  checkNewEntry(type, entry);
  const entries = loadCatalog(type).entries;
  const key = catalogNameKey(entry.name);
  const byName = key ? entries.find((e) => catalogNameKey(e.name) === key) : undefined;
  if (byName) return { entry: byName, existed: true, matchedBy: "name" };
  const byId = entries.find((e) => e.id === entry.id);
  if (byId) return { entry: byId, existed: true, matchedBy: "id" };
  return { entry: addCatalogEntry(type, entry), existed: false, matchedBy: null };
}

/** Append a new entry; throws if its id is taken (ensureCatalogEntry returns the existing one instead). */
export function addCatalogEntry(type: CatalogType, entry: CatalogEntry): CatalogEntry {
  checkNewEntry(type, entry);
  const c = loadCatalog(type);
  if (c.entries.some((e) => e.id === entry.id)) throw new Error(`id ${entry.id} already exists`);
  const clean: CatalogEntry = { id: entry.id, name: entry.name.trim(), brand: entry.brand || "other", family: entry.family || "Added" };
  if (entry.vram) clean.vram = entry.vram;
  if (entry.match?.num) clean.match = { num: entry.match.num, suffix: (entry.match.suffix ?? "").toLowerCase() };
  else if (type === "cpu") {
    const m = cpuNameMatch(entry.name);
    if (m) clean.match = m;
  }
  if (entry.aliases?.length) clean.aliases = entry.aliases;
  appendEntry(type, clean);
  return clean;
}

// ---------------------------------------------------------------------------
// Fuzzy shortlist: which catalog entries could this listing be about?
//
// Sellers write model names the way people speak: "rtx3060ti", "GTX 1660S",
// "i5-12400F", "Radeon RX Vega 56", "Celeron G540", "32GB GDDR6". Testing one
// regex per catalog entry over the whole text (the previous approach) got four
// things wrong: a glued letter made "G540" hit an i3-540, a plain number ranked
// a Ti card above the card the title named, fused spellings scored nothing at
// all, and 2-digit names (Vega 56) or no-number names (Radeon VII) never scored.
//
// Now both sides are read the same way:
//   1. a mention scanner pulls (family, glued prefix, number, suffix, VRAM) out
//      of the listing text;
//   2. every catalog entry is described as the same tuple from its id (canonical)
//      and name, once per catalog version;
//   3. scoring compares family, prefix letter, suffix and VRAM, so the variant
//      the title names ranks first and a different family with the same number
//      does not.
// Entries are indexed by number, so a call is one scan plus a few map lookups
// instead of one regex per entry per call.

/** Cyrillic letters that look like Latin ones, as sellers from the east write them. */
const CYRILLIC_LOOKALIKE = /[аесортухкімѕјΑΒΕΖΗΙΚΜΝΟΡΤΥΧ]/g;
const CYRILLIC_MAP: Record<string, string> = {
  а: "a", е: "e", с: "c", о: "o", р: "p", т: "t", у: "y", х: "x", к: "k", і: "i", м: "m", ѕ: "s", ј: "j",
  Α: "a", Β: "b", Ε: "e", Ζ: "z", Η: "h", Ι: "i", Κ: "k", Μ: "m", Ν: "n", Ο: "o", Ρ: "p", Τ: "t", Υ: "y", Χ: "x",
};

/**
 * Longest text the matcher reads (UTF-16 code units). A listing's title plus description stays
 * under 10 000 (the snapshot's longest description is 9 965 characters, its longest title 150), so
 * this never cuts a real listing; it keeps a caller's megabyte of text from costing more than one.
 */
export const MATCH_TEXT_MAX = 16_384;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** The first `max` code units of `s`, without cutting a surrogate pair in half. */
function head(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, isHighSurrogate(s.charCodeAt(max - 1)) ? max - 1 : max);
}

/** What the matcher reads of a caller's text. */
const matchText = (s: string) => head(s, MATCH_TEXT_MAX);

/**
 * NFKD, a slice at a time. Canonical reordering inside NFKD is quadratic in the length of a run of
 * combining marks of alternating classes ("a" followed by 20 000 of them took 270 ms, 80 000 took
 * 4.3 s). Decomposition is per code point, so a slice boundary can only change the order of the
 * marks in a run that spans it — which nothing here reads: U+0300–036F is stripped, and every other
 * mark is a word separator to the scanner and the alias, VRAM and laptop patterns.
 */
const NFKD_SLICE = 256;
function nfkd(s: string): string {
  if (s.length <= NFKD_SLICE) return s.normalize("NFKD");
  let out = "";
  for (let i = 0; i < s.length; ) {
    let end = Math.min(i + NFKD_SLICE, s.length);
    if (end < s.length && isHighSurrogate(s.charCodeAt(end - 1))) end--; // keep the pair together
    out += s.slice(i, end).normalize("NFKD");
    i = end;
  }
  return out;
}

/**
 * Lowercase, strip diacritics, drop markup and fold Cyrillic/Greek lookalikes. Linear in the length
 * of `s`: markup is `<...>` without a nested `<` (`<[^>]+>` rescanned to the end of the text from
 * every unclosed `<`: 64 KB of them took over a second), and NFKD runs in slices (see `nfkd`).
 */
export function normalizeText(s: string): string {
  return nfkd(s.toLowerCase().replace(CYRILLIC_LOOKALIKE, (c) => CYRILLIC_MAP[c] ?? c))
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/<[^<>]+>/g, " ");
}

/** Family words per product type: what the seller writes before the number. */
const GPU_FAMILIES: Record<string, string> = {
  rtx: "rtx", gtx: "gtx", gts: "gts", gt: "gt", hd: "hd", rx: "rx",
  r7: "r7", r9: "r9", arc: "arc", vega: "vega", titan: "titan", vii: "vii",
};

const CPU_FAMILIES: Record<string, string> = {
  i3: "i3", i5: "i5", i7: "i7", i9: "i9",
  pentium: "pentium", celeron: "celeron", xeon: "xeon",
  athlon: "athlon", sempron: "sempron", fx: "fx", opteron: "opteron",
  a4: "a4", a6: "a6", a8: "a8", a9: "a9", a10: "a10", a12: "a12",
  r3: "r3", r5: "r5", r7: "r7", r9: "r9",
  tr: "tr", trpro: "trpro", c2d: "c2d", c2q: "c2q",
  ultra3: "ultra3", ultra5: "ultra5", ultra7: "ultra7", ultra9: "ultra9",
};

const FAMILIES: Record<CatalogType, Record<string, string>> = { gpu: GPU_FAMILIES, cpu: CPU_FAMILIES };

/** Words that can follow a model number as its variant suffix. */
const SUFFIX_WORDS = new Set([
  "ti", "super", "xt", "xtx", "gre", "x", "x3d", "gt", "gts", "gto",
  "f", "k", "kf", "ks", "ke", "t", "g", "ge", "e", "wx", "hq", "mq", "qm", "u", "m", "h", "hk",
  "af", // AMD's "Ryzen 5 1600 AF" is its own SKU
  // no lone "s": in "i5 4570 s.1151" it means socket, and "1660S" is fused anyway
]);

/** Sellers' shorthand for a variant that has its own catalog entry. */
const SUFFIX_EQUIV: Record<string, string[]> = { s: ["super"], sup: ["super"] };

/**
 * Mobile part markers. A laptop chip is not the desktop chip with the same
 * number ("GTX 970M" is not a GTX 970, "i5-4210M" is not a desktop i5), so a
 * title may only claim a catalog entry when both agree on being mobile.
 */
const MOBILE_SUFFIX = new Set(["m", "mq", "hq", "qm", "um", "hk", "xm", "maxq"]);
const LAPTOP_CONTEXT = /\b(laptop|notebook|laptopie|laptopa|lapka|do laptopa|aio)\b/;

/** Quantities that look like a suffix but are not. */
const UNIT_SUFFIXES = new Set(["gb", "mb", "tb", "ghz", "mhz", "hz", "bit", "bits", "pin", "pins", "mm", "cm", "rpm", "gbps", "mbps", "nm", "kg", "cl", "fps", "w"]);

type Mention = {
  /** Family the number belongs to ("rtx", "i5", "pentium", …); "" when the text does not say. */
  fam: string;
  /** Letters glued to the number: "G540" -> "g", "Q6600" -> "q", "A770" -> "a". */
  pfx: string;
  num: string;
  /** Variant suffix: "ti", "super", "x3d", "kf", "mq", …; "" when the title is plain. */
  suf: string;
  /** VRAM in GB when the text states one next to the model. */
  vram: number | null;
};

const MENTION_RE = /^([a-z]{0,3})(\d{2,5})([a-z][a-z0-9]{0,4})?$/;

function decompose(tok: string): { pfx: string; num: string; suf: string } | null {
  const m = tok.match(MENTION_RE);
  if (!m) return null;
  const [, pfx, num, suf] = m as unknown as [string, string, string, string | undefined];
  if (num.length < 2) return null;
  const s = (suf ?? "").toLowerCase();
  if (!pfx && UNIT_SUFFIXES.has(s)) return null;
  return { pfx, num, suf: s };
}

/** Last resort for vendor part codes: the first 3-4 digit run inside a token. */
function bareDigits(tok: string): { pfx: string; num: string; suf: string } | null {
  const m = tok.match(/(?<![0-9])(\d{3,4})(?![0-9])/);
  return m ? { pfx: "", num: m[1]!, suf: "" } : null;
}

/** Split "rtx3060ti" / "i512400f" / "gtx1660s" into a known family and the rest. */
function splitFused(tok: string, fams: Record<string, string>): [string, string] | null {
  const m = tok.match(/^([a-z]{1,6})(\d.*)$/);
  if (!m) return null;
  const [, head, rest] = m as unknown as [string, string, string];
  for (let n = head.length; n >= 1; n--) {
    const fam = head.slice(0, n);
    if (!fams[fam]) continue;
    const tail = head.slice(n) + rest;
    if (!/^\d{2,5}/.test(tail)) continue;
    return [fams[fam]!, tail];
  }
  return null;
}

/**
 * Multi-word family names, read from the token stream: "ryzen 5", "core i5",
 * "core 2 quad", "radeon rx", "athlon x4", "pentium gold", "xeon e5".
 * Returns the family and how many tokens it spans, or null.
 */
function multiWordFamily(toks: string[], i: number, fams: Record<string, string>): { fam: string; consumed: number } | null {
  const t = toks[i]!;
  const n1 = toks[i + 1];
  const n2 = toks[i + 2];
  const num = (x: string | undefined, re: RegExp) => (x && re.test(x) ? x : null);
  switch (t) {
    case "ryzen":
      if (n1 === "threadripper") return n2 === "pro" ? { fam: "trpro", consumed: 3 } : { fam: "tr", consumed: 2 };
      if (num(n1, /^[3579]$/)) return { fam: `r${n1}`, consumed: 2 };
      return null;
    case "threadripper":
      return n1 === "pro" ? { fam: "trpro", consumed: 2 } : { fam: "tr", consumed: 1 };
    case "core":
      if (n1 === "ultra" && num(n2, /^[3579]$/)) return { fam: `ultra${n2}`, consumed: 3 };
      if (n1 === "i5" || n1 === "i3" || n1 === "i7" || n1 === "i9") return { fam: n1, consumed: 2 };
      if (num(n1, /^[3579]$/)) return { fam: `i${n1}`, consumed: 2 };
      return null;
    case "radeon":
      if (n1 === "rx") return { fam: "rx", consumed: 2 };
      if (n1 === "vii") return { fam: "vii", consumed: 2 };
      return { fam: "hd", consumed: 1 }; // "Radeon 5870" is an HD 5870
    case "geforce":
      if (n1 === "rtx" || n1 === "gtx" || n1 === "gt" || n1 === "gts") return { fam: fams[n1]!, consumed: 2 };
      return null;
    case "pentium":
    case "celeron":
    case "athlon":
      if (n1 === "gold" || n1 === "silver") return { fam: fams[t]!, consumed: 2 };
      if (t === "athlon" && num(n1, /^x[24]$/)) return { fam: fams.athlon!, consumed: 2 };
      return null;
    case "xeon":
      // "Xeon E5-2680" has a bare sub-family token; "Xeon E5620" carries the number.
      if (n1 && /^[ewx]\d{0,2}$/.test(n1)) return { fam: fams.xeon!, consumed: 2 };
      return null;
    default:
      return null;
  }
}

/**
 * Scan text for model mentions. The family word may come before the number
 * ("RTX 3060"), be fused with it ("rtx3060ti") or be absent ("3060 Ti").
 */
export function scanMentions(type: CatalogType, text: string): Mention[] {
  const fams = FAMILIES[type];
  const toks = normalizeText(matchText(text)).replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const out: Mention[] = [];
  let fam = "";
  let famAt = -99;

  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    // "Radeon VII", "TITAN RTX": top-end names with no number at all.
    if (tok === "vii" || tok === "titan") {
      out.push({ fam: fams[tok] ?? tok, pfx: "", num: "", suf: "", vram: null });
      fam = "";
      famAt = -99;
      continue;
    }
    const multi = multiWordFamily(toks, i, fams);
    if (multi) {
      // "Radeon VII", "Ryzen Threadripper": the phrase itself is the whole model.
      if (multi.fam === "vii" || multi.fam === "titan") {
        out.push({ fam: multi.fam, pfx: "", num: "", suf: "", vram: null });
        fam = "";
        famAt = -99;
      } else {
        fam = multi.fam;
        famAt = i;
      }
      i += multi.consumed - 1;
      continue;
    }
    const known = fams[tok];
    if (known) {
      fam = known;
      famAt = i;
      continue;
    }

    let body: { pfx: string; num: string; suf: string } | null = null;
    const fused = splitFused(tok, fams);
    if (fused) {
      fam = fused[0];
      famAt = i;
      body = decompose(fused[1]);
    } else if (fam && i - famAt <= 3) {
      body = decompose(tok) ?? bareDigits(tok);
    } else if (/\d{3,5}/.test(tok)) {
      // Numbers with no family word nearby still count ("MSI 3060 Ti"), and so do
      // vendor part codes ("GV-N970G1", "FD6300WMW6KHK") — both score lower.
      body = decompose(tok) ?? bareDigits(tok);
    }
    if (!body) continue;

    let suf = body.suf;
    // A following variant word: "3060 ti", "12400 f", "5600 x3d", "4070 ti super".
    // "v4" is a Xeon stepping; on a graphics card "V2" is only a board revision.
    for (let j = i + 1; j <= i + 2 && j < toks.length; j++) {
      const nxt = toks[j]!;
      if (!SUFFIX_WORDS.has(nxt) && !(type === "cpu" && /^v\d$/.test(nxt))) break;
      if (suf && suf.length + nxt.length > 7) break;
      suf += nxt;
      i = j;
    }
    // A nearby VRAM size: "3060 12 gb", "3060 12gb".
    let vram: number | null = null;
    for (let j = i + 1; j <= i + 2 && j < toks.length; j++) {
      const v = toks[j]!;
      const vm = v.match(/^(\d{1,2})(gb|g)$/);
      if (vm) { vram = Number(vm[1]); break; }
      if (v === "gb" && /^\d{1,2}$/.test(toks[j - 1]!)) { vram = Number(toks[j - 1]); break; }
    }
    // Old NVIDIA naming puts the family in the suffix: "9600 GT".
    let fam2 = fam;
    if (!fam2 && (suf === "gt" || suf === "gts" || suf === "gto")) fam2 = fams[suf === "gto" ? "gt" : suf] ?? "";
    out.push({ fam: fam2, pfx: body.pfx, num: body.num, suf, vram });
    fam = "";
    famAt = -99;
  }
  return out;
}

/** Catalog entry described the way the scanner describes a title. */
type EntryModel = {
  entry: CatalogEntry;
  pfx: string;
  num: string;
  suf: string;
  vram: number | null;
  /** Families that identify this entry in listing text. */
  fams: string[];
  /** Family + number, used to tell "same chip, other variant" from "other model". */
  chip: string;
};

/**
 * Derive a catalog entry's model tuple from its id, which is canonical
 * ("rtx-4070-ti-super", "pentium-g3240", "xeon-e5-2680v4"), falling back to the
 * explicit `match` field and then to its name.
 */
export function entryModelOf(type: CatalogType, e: CatalogEntry): EntryModel {
  const fams = FAMILIES[type];
  const tokens = e.id.split("-");
  const famList = tokens.filter((t) => fams[t]).map((t) => fams[t]!);
  let vram: number | null = e.vram ? Number.parseInt(e.vram, 10) : null;
  let rest = tokens.slice();

  // "rtx-3060-12gb": the trailing size is VRAM, not part of the model suffix.
  const last = rest.at(-1);
  if (last && /^\d{1,2}gb$/.test(last)) {
    vram ??= Number.parseInt(last, 10);
    rest = rest.slice(0, -1);
  }

  // The number token is neither a family word ("i5", "a10", "r5") nor a Xeon
  // sub-family ("e5"), and the VRAM size is not part of it either.
  const numIdx = rest.findIndex((t) => /\d/.test(t) && !fams[t] && !/^[ewx]\d{0,2}$/.test(t) && !/^\d{1,2}gb$/.test(t));
  if (numIdx >= 0) {
    const tok = rest[numIdx]!;
    const body = decompose(tok);
    if (body) {
      const suf = (body.suf + rest.slice(numIdx + 1).join("")).toLowerCase();
      const explicit = e.match;
      return {
        entry: e,
        pfx: body.pfx,
        num: explicit?.num ?? body.num,
        suf: (explicit?.suffix ?? suf).toLowerCase(),
        vram,
        fams: famList,
        chip: `${famList[0] ?? ""}${body.num}`,
      };
    }
  }

  // No number in the id ("vii", "titan-rtx"): the name is the model, and the
  // family must come from the name too — the id of "titan-rtx" also contains
  // "rtx", which would otherwise match every RTX listing.
  const named = scanMentions(type, e.name);
  const explicit = e.match;
  const nameFams = [...new Set(named.map((m) => m.fam).filter(Boolean))];
  return {
    entry: e,
    pfx: named[0]?.pfx ?? "",
    num: explicit?.num ?? named[0]?.num ?? "",
    suf: (explicit?.suffix ?? named[0]?.suf ?? "").toLowerCase(),
    vram: vram ?? named[0]?.vram ?? null,
    fams: nameFams,
    chip: `${nameFams[0] ?? famList[0] ?? ""}${explicit?.num ?? named[0]?.num ?? ""}`,
  };
}

type EntryIndex = {
  /** number -> entries carrying it */
  byNum: Map<string, EntryModel[]>;
  /** entries with no model number (Radeon VII, TITAN RTX) matched by name only */
  numberless: EntryModel[];
  /** numbered entries that declare marketing aliases */
  withAliases: EntryModel[];
  byId: Map<string, EntryModel>;
  /** catalog index order for deterministic tie-breaking */
  order: Map<string, number>;
};

/** Built once per catalog read (read() returns a new catalog object only when a file changed). */
const indexCache = new Map<CatalogType, { catalog: Catalog; index: EntryIndex }>();

function entryIndex(type: CatalogType): EntryIndex {
  const { catalog } = read(type);
  const hit = indexCache.get(type);
  if (hit && hit.catalog === catalog) return hit.index;
  const byNum = new Map<string, EntryModel[]>();
  const numberless: EntryModel[] = [];
  const withAliases: EntryModel[] = [];
  const byId = new Map<string, EntryModel>();
  const order = new Map<string, number>();
  catalog.entries.forEach((e, idx) => {
    const m = entryModelOf(type, e);
    byId.set(e.id, m);
    order.set(e.id, idx);
    if (!m.num) {
      numberless.push(m);
      return;
    }
    if (e.aliases?.length) withAliases.push(m);
    const list = byNum.get(m.num) ?? [];
    list.push(m);
    byNum.set(m.num, list);
  });
  const index: EntryIndex = { byNum, numberless, withAliases, byId, order };
  indexCache.set(type, { catalog, index });
  return index;
}

// Scoring weights. A match only needs to rank the right variant first and keep
// related variants on the shortlist; Jev does the final pick.
const W_NUM = 1;
const W_FAM = 2;
const W_FAM_MISS = -2;
const W_NO_FAM = -0.2;
const W_PFX = 1.2;
const W_PFX_MISS = -1.2;
const W_SUF = 1.5;
/** A Ti/Super/XT card is a different product, not a variant detail. */
const W_SUF_MISS = -1;
const W_UNSUF = 0.3;
const W_VRAM = 0.8;
const W_VRAM_MISS = -0.6;
const W_ALIAS = 2.5;
/**
 * Any entry whose number appears in the text stays on the shortlist. Part codes
 * ("GV-N970G1", "FD6300WMW6KHK") and same-number-different-family names earn
 * only this, so they are visible to Jev without ever outranking a real match.
 */
const W_FLOOR = 0.4;

/** Suffix forms that count as the same variant ("1660S" is a 1660 Super). */
function suffixAgrees(entrySuf: string, mentionSuf: string): boolean {
  if (entrySuf === mentionSuf) return true;
  return (SUFFIX_EQUIV[mentionSuf] ?? []).includes(entrySuf) || (SUFFIX_EQUIV[entrySuf] ?? []).includes(mentionSuf);
}

function scoreMention(m: EntryModel, mention: Mention): number {
  let s = W_NUM;
  if (m.fams.length && mention.fam) s += m.fams.includes(mention.fam) ? W_FAM : W_FAM_MISS;
  else if (!mention.fam) s += W_NO_FAM;

  if (m.pfx || mention.pfx) s += m.pfx === mention.pfx ? W_PFX : W_PFX_MISS;

  if (m.suf && mention.suf) s += suffixAgrees(m.suf, mention.suf) ? W_SUF + 0.1 * m.suf.length : W_SUF_MISS;
  else if (m.suf && !mention.suf) s += W_SUF_MISS; // title names a different variant
  else if (!m.suf && mention.suf) s += -0.3; // title names a suffix we do not have
  else s += W_UNSUF;

  // Memory size only separates entries that are otherwise the same card
  // ("RTX 3060 8GB" vs 12GB) — never the plain card from its Ti/Super sibling.
  const suffixConflict = !!m.suf && !!mention.suf && !suffixAgrees(m.suf, mention.suf);
  if (m.vram !== null && mention.vram !== null && !suffixConflict) {
    s += m.vram === mention.vram ? W_VRAM : W_VRAM_MISS;
  }
  // A Xeon's "v2".."v6" is its generation, a different chip on a different platform, not a
  // variant: "E5-1620 v3" is neither the E5-1620 v2 nor the plain (first-generation) E5-1620.
  // A title naming a generation the catalog lacks stays below exact, as a candidate.
  if (m.fams.includes("xeon") && /v\d$/.test(mention.suf) && xeonGen(m.suf) !== xeonGen(mention.suf)) {
    return Math.max(W_FLOOR, Math.min(s, EXACT_MIN - 0.5));
  }
  return Math.max(W_FLOOR, s);
}

/** "v3" -> "3"; no v suffix is the first generation. */
const xeonGen = (suf: string): string => /v(\d)$/.exec(suf)?.[1] ?? "1";

const aliasReCache = new Map<string, RegExp>();

/** Whole-word alias hit: "titan x" must not fire inside "titan xp". */
function hasAlias(e: CatalogEntry, norm: string): boolean {
  for (const a of e.aliases ?? []) {
    const key = normalizeText(a);
    if (!key) continue;
    let re = aliasReCache.get(key);
    if (!re) {
      re = new RegExp(`(?<![a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}(?![a-z0-9])`);
      aliasReCache.set(key, re);
    }
    if (re.test(norm)) return true;
  }
  return false;
}

export type ShortlistItem = { entry: CatalogEntry; score: number };

const mentionsCache = new Map<string, Mention[]>();
const MENTIONS_CACHE_MAX = 1000;
// Only memoize short title-sized strings; full listing descriptions (up to 16 KB)
// rarely repeat across calls and would otherwise pin tens of MB in V8 heap.
const MENTIONS_CACHE_MAX_LEN = 300;

function mentionsFor(type: CatalogType, text: string): Mention[] {
  if (text.length > MENTIONS_CACHE_MAX_LEN) return scanMentions(type, text);
  const key = `${type}\u0000${text}`;
  const hit = mentionsCache.get(key);
  if (hit) return hit;
  const ms = scanMentions(type, text);
  if (mentionsCache.size >= MENTIONS_CACHE_MAX) mentionsCache.clear();
  mentionsCache.set(key, ms);
  return ms;
}

/**
 * Score catalog entries against listing text. Returns every entry with score > 0
 * (the shortlist is a recall guarantee), best first.
 */
export function scoreEntries(type: CatalogType, fullText: string): ShortlistItem[] {
  const text = matchText(fullText);
  const index = entryIndex(type);
  const mentions = mentionsFor(type, text);
  const norm = normalizeText(text);
  const scores = new Map<string, number>();
  const bump = (id: string, score: number) => {
    const prev = scores.get(id);
    if (prev === undefined || score > prev) scores.set(id, score);
  };

  for (const m of mentions) {
    if (m.num) {
      for (const e of index.byNum.get(m.num) ?? []) bump(e.entry.id, scoreMention(e, m));
    }
    // Names with no number: "Radeon VII", "TITAN RTX".
    for (const e of index.numberless) {
      if (e.fams.some((f) => f === m.fam)) bump(e.entry.id, W_NUM + W_FAM);
    }
  }
  for (const e of index.numberless) if (hasAlias(e.entry, norm)) bump(e.entry.id, W_ALIAS);
  for (const e of index.withAliases) {
    // alias hits (marketing names) score even without a number mention
    if (hasAlias(e.entry, norm)) bump(e.entry.id, W_ALIAS);
  }

  const out: ShortlistItem[] = [];
  for (const [id, score] of scores) {
    if (score <= 0) continue;
    const entry = index.byId.get(id)!.entry;
    out.push({ entry, score });
  }
  // Catalog order breaks exact ties, so the same catalog always gives the same shortlist.
  const order = index.order;
  return out.sort((a, b) => b.score - a.score || (order.get(a.entry.id) ?? 0) - (order.get(b.entry.id) ?? 0));
}

/** Score at which a title is treated as naming a specific entry. */
export const EXACT_MIN = 2;

/**
 * Why `titleMatchDetail` returned what it did:
 * - null: the best match won outright;
 * - "vram_tiebreak": variants of one chip tied and the title states exactly one tied entry's VRAM;
 * - "no_mentions": no catalog entry scored at all;
 * - "below_threshold": the best score is under EXACT_MIN;
 * - "tie": two entries share the best score and no VRAM settles it;
 * - "mixed_models": the title also names another chip ("4070, zamienię na 5070 Ti");
 * - "mobile_or_laptop": a desktop entry in a laptop/mobile context.
 */
export type TitleMatchReason = "vram_tiebreak" | "no_mentions" | "below_threshold" | "tie" | "mixed_models" | "mobile_or_laptop";

export type TitleMatchDetail = { id: string | null; reason: TitleMatchReason | null };

/** A VRAM size stated anywhere in a title: "12GB", "12 gb", "8G" (not "1.5gb", not "12gbps"). */
const TITLE_VRAM = /(?<![\w.])(\d{1,2})\s?(?:gb|g)(?![\w])/g;

/**
 * The one catalog entry a listing title unambiguously names, if any, and why not otherwise.
 *
 * The best match must win outright and every other entry it names must be the same chip ("RTX 3060
 * 12GB" also hits the 8GB card; "4070, zamienię na 5070 Ti" does not). One exception settles a tie:
 * the mention scanner only reads a VRAM size within two tokens of the model number, so "RTX 3060
 * Windforce OC 12GB" ties the 8 and 12 GB cards. When every tied entry has a VRAM size and the
 * title states exactly one of them anywhere, that entry is the match (on the snapshot: 304 of 506
 * GPU ties resolved, 301 of 302 labelled ones agreeing with the effective key).
 */
export function titleMatchDetail(type: CatalogType, fullTitle: string, preScored?: ShortlistItem[]): TitleMatchDetail {
  const title = matchText(fullTitle);
  const scored = preScored ?? scoreEntries(type, title);
  if (!scored.length) return { id: null, reason: "no_mentions" };
  const exact = scored.filter((s) => s.score >= EXACT_MIN);
  const [top, second] = exact;
  if (!top) return { id: null, reason: "below_threshold" };
  const index = entryIndex(type);

  // Mobile parts are a different product from the desktop chip with the same
  // number, and the catalog only holds some of them: never claim one for the
  // other. Jev still sees both on the shortlist and decides.
  const mobileOrLaptop = (model: EntryModel | undefined) => {
    if (!model || MOBILE_SUFFIX.has(model.suf)) return false;
    if (scanMentions(type, title).some((m) => m.num === model.num && MOBILE_SUFFIX.has(m.suf))) return true;
    return LAPTOP_CONTEXT.test(normalizeText(title));
  };
  const sameChip = (model: EntryModel | undefined) => exact.every((s) => index.byId.get(s.entry.id)?.chip === model?.chip);

  let pick = top;
  let reason: TitleMatchReason | null = null;
  if (second && second.score >= top.score - 1e-9) {
    // "Laptop Lenovo RTX 3060 mobile" ties the desktop variants: the laptop context is the answer.
    if (mobileOrLaptop(index.byId.get(top.entry.id))) return { id: null, reason: "mobile_or_laptop" };
    const tied = exact.filter((s) => s.score >= top.score - 1e-9);
    const vrams = tied.map((s) => index.byId.get(s.entry.id)?.vram ?? null);
    if (vrams.some((v) => v === null)) return { id: null, reason: "tie" };
    const stated = new Set([...normalizeText(title).matchAll(TITLE_VRAM)].map((m) => Number(m[1])));
    const hits = tied.filter((_, i) => stated.has(vrams[i]!));
    if (hits.length !== 1) return { id: null, reason: "tie" };
    pick = hits[0]!;
    reason = "vram_tiebreak";
  }
  const model = index.byId.get(pick.entry.id);
  if (!sameChip(model)) return { id: null, reason: "mixed_models" };
  if (mobileOrLaptop(model)) return { id: null, reason: "mobile_or_laptop" };
  return { id: pick.entry.id, reason };
}

/** The entry id `titleMatchDetail` settles on, or null. */
export function titleMatch(type: CatalogType, title: string): string | null {
  return titleMatchDetail(type, title).id;
}

/** Shortlist size sent to Jev: every option costs input tokens on every call. */
export const SHORTLIST_MAX = 25;

/** Catalog entries the listing text could be about, best first; empty when nothing matches. */
export function candidatesFor(type: CatalogType, text: string, max = SHORTLIST_MAX): CatalogEntry[] {
  return scoreEntries(type, text)
    .slice(0, Math.min(max, MAX_CHOICE_OPTIONS))
    .map((s) => s.entry);
}
