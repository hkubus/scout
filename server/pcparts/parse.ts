import { createHash } from "node:crypto";
import { SUBCAT_BY_ID, type NewListing } from "./index";
import type { OlxOffer } from "./olx";

export type ParsedPrice = {
  /** Amount in `currency`; 0 for swap/free listings, null when the seller named no price. */
  value: number | null;
  currency: string | null;
  /** price | arranged | exchange | free | budget | none (OLX's price param `type`). */
  type: string;
  negotiable: boolean;
  previous: number | null;
};

function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  // OLX occasionally ships numbers as strings; don't turn them into nulls.
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const PRICE_KINDS = new Set(["price", "arranged", "exchange", "free", "budget", "none"]);

/**
 * OLX sends `{value, type, currency, negotiable, arranged, budget, previous_value, label}`.
 * `type` is authoritative: `exchange`/`free` carry value 0, `arranged` carries a real amount
 * plus `negotiable: true`. Older/partial payloads only have the label ("Zamienię", "Za darmo"),
 * so fall back to that when the type is missing.
 */
export function parsePrice(o: OlxOffer): ParsedPrice {
  const p = o.params?.find((x) => x.key === "price");
  const v = (p && typeof p.value === "object" && p.value !== null ? p.value : {}) as Record<string, unknown>;
  const value = toNumber(v.value);
  const declared = typeof v.type === "string" ? v.type.toLowerCase() : null;
  let type = declared && PRICE_KINDS.has(declared) ? declared : null;
  if (type === null) {
    const label = String(v.label ?? "");
    if (/zamieni|exchange/i.test(label)) type = "exchange";
    else if (/darmo|gratis|free/i.test(label)) type = "free";
    else if (/szukam|kupi[ęe]/i.test(label) || v.budget === true) type = "budget";
    else type = value === null ? "none" : "price";
  }
  return {
    value,
    currency: typeof v.currency === "string" ? v.currency : null,
    type,
    // `arranged` is OLX's "price to be agreed", so it is negotiable by definition.
    negotiable: v.negotiable === true || v.arranged === true,
    previous: toNumber(v.previous_value),
  };
}

function paramValueKey(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    const k = v.key ?? v.label;
    if (typeof k === "string") return k;
  }
  return null;
}

/** Non-price params flattened to key -> value key (e.g. state -> used). */
export function paramMap(o: OlxOffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of o.params ?? []) {
    if (!p || p.key === "price" || typeof p.key !== "string") continue;
    const k = paramValueKey(p.value);
    if (k !== null) out[p.key] = k;
  }
  return out;
}

export function paramLabels(o: OlxOffer): { key: string; name: string; label: string }[] {
  return (o.params ?? [])
    .filter((p) => p && p.key !== "price")
    .map((p) => {
      const v = (p.value ?? {}) as Record<string, unknown>;
      const label = v.label ?? v.key;
      return { key: p.key, name: String(p.name ?? ""), label: typeof label === "string" ? label : String(label ?? "") };
    });
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  ndash: "–",
  mdash: "—",
  oacute: "ó",
  aacute: "á",
  eacute: "é",
  iexcl: "¡",
  euro: "€",
  zloty: "zł",
  deg: "°",
  sup2: "²",
  sup3: "³",
};

/** Decode named and numeric (&#39; / &#x27;) character references, once. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,10});/g, (match, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * OLX descriptions are HTML-ish (`<br />`, entities, CRLF). Jev reads this text, so decode it
 * properly: `&#039;` used to survive as literal junk and CRLF leaked into the classifier prompt.
 *
 * Deliberately no re-flowing of spacing: `contentHash` decides Jev re-classification, and
 * collapsing runs of spaces would re-classify ~17k untouched listings. Only real junk changes.
 */
export function cleanDescription(s: string | undefined): string {
  let out = (s ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
    .replace(/<(p|div|li|tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ");
  out = decodeEntities(out);
  // Some sellers double-encode ("&amp;#39;"): one more pass settles those.
  if (/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,10});/.test(out)) out = decodeEntities(out);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Fields that change without the listing changing. Bumps are the big one: OLX refreshes a
 * listing (`last_refresh_time`) and pushes its expiry out 30 days (`valid_to_time`) roughly
 * 2.4k times a day across the category, and the seller block churns with online status.
 * `protect_phone` (v3) is OLX toggling the phone-number gate: 24 % of the real changes on the
 * snapshot were that toggle alone, each costing a full row rewrite and a 3.4 kB observation.
 */
const VOLATILE = new Set([
  "protect_phone",
  "promotion",
  "promotions_applied",
  "user",
  "contact",
  "delivery",
  "safedeal",
  "pushup_time",
  "omnibus_pushup_time",
  "ad_activation_source",
  "last_refresh_time",
  "valid_to_time",
]);

/**
 * Version tag of the hash inputs. Rows written by an older scheme would otherwise all look
 * changed on the first sweep after an upgrade (54k "change" observations with a raw payload
 * each), so the crawler re-baselines a hash without this prefix instead (see Ingestor).
 *
 * v3: `protect_phone` is volatile and photos are hashed without OLX's photo `id`, which OLX
 * re-issues for the same image (2 702 of the snapshot's 3 017 photo changes kept every link).
 */
export const CHANGE_HASH_PREFIX = "v3.";

/** A photo as the change hash sees it: everything but OLX's re-issued numeric id. */
function stablePhotos(photos: unknown): unknown {
  if (!Array.isArray(photos)) return photos;
  return photos.map((p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) return p;
    const { id: _id, ...rest } = p as Record<string, unknown>;
    return rest;
  });
}

export function changeHash(o: OlxOffer): string {
  const stable: Record<string, unknown> = {};
  for (const k of Object.keys(o).sort()) {
    if (VOLATILE.has(k)) continue;
    stable[k] = k === "photos" ? stablePhotos(o[k]) : o[k];
  }
  return CHANGE_HASH_PREFIX + sha(JSON.stringify(stable));
}

/** What Jev judges. Price is left out on purpose: price drops are common and don't change the labels. */
export function contentHash(title: string, description: string): string {
  return sha(`${title}\u0000${description}`);
}

/** Is this offer from one of the leaf subcategories we track? (cheap check before hashing) */
export function isTrackedOffer(o: OlxOffer | null | undefined): boolean {
  const id = o?.category?.id;
  return typeof id === "number" && SUBCAT_BY_ID.has(id);
}

export type ListingRow = Omit<NewListing, "firstSeenAt" | "lastSeenAt" | "lastSweepId"> & { id: number };

/** `knownChangeHash` lets the crawler reuse the hash it already computed for change detection. */
export function offerToListing(o: OlxOffer, knownChangeHash?: string): ListingRow | null {
  const categoryId = toNumber(o?.category?.id);
  if (categoryId === null) return null;
  const sc = SUBCAT_BY_ID.get(categoryId);
  if (!sc) return null;
  const id = toNumber(o.id);
  // A row without an id can't be stored; the rest are NOT NULL, so don't let one odd payload
  // abort the whole sweep's transaction.
  if (id === null) return null;
  const title = typeof o.title === "string" ? o.title : "";
  const price = parsePrice(o);
  const params = paramMap(o);
  const description = cleanDescription(o.description);
  const photos = (o.photos ?? []).map((p) => ({ link: p.link, w: p.width, h: p.height }));
  return {
    id,
    url: typeof o.url === "string" ? o.url : "",
    title,
    description,
    categoryId,
    subcat: sc.slug,
    priceValue: price.value,
    priceCurrency: price.currency,
    priceType: price.type,
    negotiable: price.negotiable,
    previousPrice: price.previous,
    olxState: params.state ?? null,
    fallbackKey: sc.mode.kind === "olx" ? sc.mode.key(params, { title }) : null,
    params: JSON.stringify(paramLabels(o)),
    business: o.business === true,
    userId: typeof o.user?.id === "number" ? o.user.id : null,
    regionId: o.location?.region?.id ?? null,
    regionName: o.location?.region?.name ?? null,
    cityName: o.location?.city?.name ?? null,
    photoCount: photos.length,
    photos: JSON.stringify(photos),
    createdTime: o.created_time ?? null,
    lastRefreshTime: o.last_refresh_time ?? null,
    validToTime: o.valid_to_time ?? null,
    raw: JSON.stringify(o),
    contentHash: contentHash(title, description),
    changeHash: knownChangeHash ?? changeHash(o),
  };
}
