// Title → product resolution for API clients: which catalog product (GPU or CPU) a listing title
// names, how sure that is, and the runner-up candidates. Built on the matcher the worker uses
// (`titleMatchDetail`, VRAM tiebreak included), so an API answer and a waived review agree, except
// that the API also refuses a title that leads with another part (see `otherPartContext`).
import {
  CATALOG_TYPES,
  catalogVersion,
  entryModelOf,
  findEntry,
  MATCH_TEXT_MAX,
  normalizeText,
  productKeyFor,
  scoreEntries,
  titleMatchDetail,
  type CatalogType,
  type TitleMatchReason,
} from "./catalog";

/**
 * - `exact`: the title names one catalog product (`match` is set);
 * - `ambiguous`: it names a product family but not which one (a tie of variants, two models, a
 *   laptop part, or both a GPU and a CPU), or it leads with another part that names one (a cooler
 *   for a Ryzen, a board sold with an i5: `other_part_context`);
 * - `weak`: something scored, below the bar for a match;
 * - `none`: nothing in the catalog scored;
 * - `unsupported`: the subcategory has no title resolution (only gpu and cpu do).
 * `listing` is not produced here: the API uses it when it answers from a stored listing.
 */
export type ResolveConfidence = "exact" | "listing" | "ambiguous" | "weak" | "none" | "unsupported";

export type ResolveReason = TitleMatchReason | "multiple_types" | "other_part_context" | "unsupported_subcat";

export type ResolveCandidate = { key: string; name: string; subcat: CatalogType; score: number };

export type ResolveResult = {
  confidence: Exclude<ResolveConfidence, "listing">;
  reason: ResolveReason | null;
  /** Set only for `exact`. */
  match: ResolveCandidate | null;
  /**
   * Best first, at most `limit`, across every subcategory that was tried. With an `exact` match
   * the match comes first even when a variant has the same score (a VRAM tiebreak picks between
   * equal scores), so `candidates[0]` and `match` agree.
   */
  candidates: ResolveCandidate[];
  catalogVersion: string;
};

export type ResolveOptions = {
  /** Restrict to one subcategory slug; any slug but gpu/cpu answers `unsupported`. */
  subcat?: string | null;
  /** How many candidates to return (default 5, at most 25). */
  limit?: number;
  /**
   * `catalogVersion()`, when the caller already has it. Hashing the catalogs costs about as much
   * as matching a title, so a caller resolving many titles computes it once.
   */
  catalogVersion?: string;
};

/** The longest title the resolver accepts (the API refuses longer ones with a 400). */
export const RESOLVE_TITLE_MAX = 300;
export const RESOLVE_LIMIT_MAX = 25;

/** Scores are sums of fixed weights; three decimals keep them readable and stable in JSON. */
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const isCatalogType = (s: string): s is CatalogType => (CATALOG_TYPES as string[]).includes(s);

/**
 * Words a seller leads with when the listing is another part, or a bundle, that names a GPU or a
 * CPU: "Wentylator do MSI GTX 1050 Ti", "Płyta główna + i5-4590", "Pamięć RAM DDR3 1600MHz x 2",
 * "Zestaw i5 14600KF / B760", "Komputer Ryzen 5 2600X". Spelled as `otherPartContext` reads a
 * title: lowercase, no diacritics, ł as l. The catalogs hold only GPUs and CPUs, so without this a
 * RAM kit's "1600MHz x" scores as a Ryzen 5 1600X and a cooler as the CPU it fits.
 */
const OTHER_PART_WORDS = new Set([
  // memory
  "pamiec", "pamieci", "ram", "ramu", "ddr", "ddr2", "ddr3", "ddr4", "ddr5", "sodimm", "dimm",
  // cooling
  "chlodzenie", "chlodzenia", "cooler", "wentylator", "wentylatory", "wentylatorek", "wiatrak", "wiatraki", "radiator", "heatsink", "fan", "blok",
  // boards, power, cases, storage
  "plyta", "plyty", "plyte", "plytka", "motherboard", "mainboard", "zasilacz", "zasilacza", "psu", "obudowa", "obudowy", "case",
  "dysk", "dyski", "ssd", "hdd", "nvme",
  // accessories and other kinds of item
  "monitor", "kabel", "przejsciowka", "adapter", "riser", "uchwyt", "bateria", "matryca", "nagrywarka", "naped",
  // bundles and whole computers
  "zestaw", "komputer", "pc",
]);

/** Words for the catalog item itself: once one comes first, later part words are extras ("Procesor z chłodzeniem …"). */
const ITEM_WORDS = new Set(["procesor", "procesora", "procesory", "karta", "graficzna", "grafika"]);

/**
 * Whether the title names another part before the matched model: "Oryginalne chłodzenie AMD
 * Ryzen 5 7600" is a cooler. Measured on the 2026-11 snapshot (74,679 titles, no subcat): it
 * refuses 974 of the 1,464 exact matches on titles from other subcategories (boards with a CPU,
 * coolers, fans, RAM, bundles) and 3 of the 6,713 exact matches that agree with a counted GPU or
 * CPU listing's key (two lots, "Zestaw 10 sztuk procesorów …", and a card sold "NOWE
 * WENTYLATORY …"); counting listings left out of the bands, 58 of 7,279, mostly bundles.
 */
export function otherPartContext(title: string, type: CatalogType, entryId: string): boolean {
  const entry = findEntry(productKeyFor(type, entryId));
  if (!entry) return false;
  const num = entryModelOf(type, entry).num;
  const toks = normalizeText(title.slice(0, MATCH_TEXT_MAX))
    .replace(/ł/g, "l")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ");
  const mention = num ? new RegExp(`(?<![0-9])${num}(?![0-9])`) : /^(?:vii|titan)$/;
  const at = toks.findIndex((t) => mention.test(t));
  for (let i = 0; i < at; i++) {
    if (ITEM_WORDS.has(toks[i]!)) return false;
    if (OTHER_PART_WORDS.has(toks[i]!)) return true;
  }
  return false;
}

const confidenceOf = (reason: TitleMatchReason | null, id: string | null): ResolveResult["confidence"] => {
  if (id) return "exact";
  if (reason === "no_mentions") return "none";
  if (reason === "below_threshold") return "weak";
  return "ambiguous";
};

/** How bad a non-exact answer is, for picking the most informative one across two catalogs. */
const RANK: Record<ResolveResult["confidence"], number> = { exact: 0, ambiguous: 1, weak: 2, none: 3, unsupported: 4 };

/**
 * Resolve a listing title to a catalog product. Without `subcat` both catalogs are tried: one
 * exact match wins; an exact match in both (a whole-PC title such as "i5-12400F + RTX 3060")
 * is `ambiguous` / `multiple_types`, and a match the title introduces with another part is
 * `ambiguous` / `other_part_context`. Candidates come from `scoreEntries`, best first, with their
 * raw scores (relative weights, comparable only within one title).
 */
export function resolveTitle(title: string, opts: ResolveOptions = {}): ResolveResult {
  const limit = Math.max(0, Math.min(RESOLVE_LIMIT_MAX, Math.floor(opts.limit ?? 5)));
  const version = opts.catalogVersion ?? catalogVersion();
  const subcat = opts.subcat ?? null;
  if (subcat !== null && !isCatalogType(subcat))
    return { confidence: "unsupported", reason: "unsupported_subcat", match: null, candidates: [], catalogVersion: version };
  const types: CatalogType[] = subcat ? [subcat] : CATALOG_TYPES;

  const perType = types.map((type) => {
    const rawScored = scoreEntries(type, title);
    const detail = titleMatchDetail(type, title, rawScored);
    const scored = rawScored.map((s) => ({ type, s }));
    return { type, detail, scored, confidence: confidenceOf(detail.reason, detail.id) };
  });
  const toCandidate = (type: CatalogType, id: string, name: string, score: number): ResolveCandidate => ({
    key: productKeyFor(type, id),
    name,
    subcat: type,
    score: round3(score),
  });
  // Best first; equal scores keep catalog order and gpu before cpu (scoreEntries is already stable).
  const merged = perType
    .flatMap((t, ti) => t.scored.map((x, i) => ({ ...x, ti, i })))
    .sort((a, b) => b.s.score - a.s.score || a.ti - b.ti || a.i - b.i)
    .slice(0, limit)
    .map((x) => toCandidate(x.type, x.s.entry.id, x.s.entry.name, x.s.score));

  const exact = perType.filter((t) => t.detail.id !== null);
  if (exact.length > 1) return { confidence: "ambiguous", reason: "multiple_types", match: null, candidates: merged, catalogVersion: version };
  if (exact.length === 1) {
    const t = exact[0]!;
    if (otherPartContext(title, t.type, t.detail.id!))
      return { confidence: "ambiguous", reason: "other_part_context", match: null, candidates: merged, catalogVersion: version };
    const hit = t.scored.find((x) => x.s.entry.id === t.detail.id)!;
    const match = toCandidate(t.type, hit.s.entry.id, hit.s.entry.name, hit.s.score);
    const candidates = limit > 0 ? [match, ...merged.filter((c) => c.key !== match.key)].slice(0, limit) : [];
    return { confidence: "exact", reason: t.detail.reason, match, candidates, catalogVersion: version };
  }
  // No exact match anywhere: report the most specific refusal (ambiguous beats weak beats none),
  // and between two of the same kind the catalog whose best candidate scored higher.
  const top = (t: (typeof perType)[number]) => t.scored[0]?.s.score ?? 0;
  const best = [...perType].sort((a, b) => RANK[a.confidence] - RANK[b.confidence] || top(b) - top(a))[0]!;
  return { confidence: best.confidence, reason: best.detail.reason, match: null, candidates: merged, catalogVersion: version };
}
