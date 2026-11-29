import { findEntry } from "./catalog";
import { SUBCAT_BY_SLUG, type Subcat, attrLabel, brandLabel, otherPartLabel } from "./subcats";

export const CONDITIONS = {
  new_sealed: "New, sealed / unopened",
  new_open: "New, opened / unused",
  used_working: "Used, fully working",
  used_issues: "Used with defects or issues",
  broken: "Broken / for parts",
} as const;
export type Condition = keyof typeof CONDITIONS;

export const COND_GROUPS = ["new", "used", "damaged"] as const;
export type CondGroup = (typeof COND_GROUPS)[number];

export function condGroup(c: string | null | undefined): CondGroup {
  if (c === "new_sealed" || c === "new_open") return "new";
  if (c === "used_issues" || c === "broken") return "damaged";
  return "used";
}

// ---------------------------------------------------------------------------
// olx-mode product names
//
// These keys are built out of OLX params, so they are slugs joined by dashes:
// "laptop-screen:15-15-9-1920x1080-original", "optical:blu-ray-external". Rendering those through a
// dumb "replace dashes with spaces" produced "15 15 9", "blu ray" and lowercase brands; every
// component gets a real label here instead. Old key strings (without the later components) still
// render: nothing is required beyond the parts a key actually has.

/** `Rodzaj` values OLX uses for laptop parts. */
const KIND_LABEL: Record<string, string> = { original: "original", substitute: "replacement" };

/** `Rodzaj napędu` values of the optical-drive subcategory. */
const OPTICAL_TYPES: Record<string, string> = {
  "dvd-drive": "DVD drive",
  "dvd-burner": "DVD burner",
  "cd-drive": "CD drive",
  "cd-burner": "CD burner",
  "cd-burner-with-dvd": "CD-RW/DVD combo drive",
  "blu-ray": "Blu-ray drive",
  other: "other optical drive",
  // the key builder writes this when the seller left `Rodzaj napędu` empty
  unstated: "Optical drive",
};

/** Diagonal buckets of the `Przekątna matrycy` param, with the size range each one means. */
const SCREEN_DIAGONALS: [string, string][] = [
  ["under-11", 'under 11"'],
  ["11-12-9", '11"–12.9"'],
  ["13-13-9", '13"–13.9"'],
  ["14-14-9", '14"–14.9"'],
  ["15-15-9", '15"–15.9"'],
  ["16-16-9", '16"–16.9"'],
  ["17-17-9", '17"–17.9"'],
  ["18-and-more", '18" and up'],
];

/** Short key parts that must stay uppercase when nothing else labels them. */
const KEY_ACRONYMS = new Set([
  "dvd", "cd", "ssd", "hdd", "nvme", "ram", "gpu", "cpu", "psu", "usb", "hdmi", "rgb", "atx",
  "itx", "lcd", "led", "hp", "ibm", "msi", "asus", "sdram", "ddr", "rtx", "gtx", "xeon",
]);

/** Readable text for a key part we have no label for: `dvd-rom` → "DVD ROM". */
function prettifySlug(slug: string): string {
  return slug
    .split(/[-\s]+/)
    .filter(Boolean)
    .map((p) => (KEY_ACRONYMS.has(p) ? p.toUpperCase() : p[0]!.toUpperCase() + p.slice(1)))
    .join(" ");
}

/** Split a trailing `-<part>` off when it is one of `parts`: the remainder and the part. */
function takeSuffix(rest: string, parts: readonly string[]): [string, string | null] {
  for (const p of parts) {
    if (rest === p) return ["", p];
    if (rest.endsWith(`-${p}`)) return [rest.slice(0, -(p.length + 1)), p];
  }
  return [rest, null];
}

/** Split a leading `<part>-` off when it is one of `parts`: the remainder and the part. */
function takePrefix(rest: string, parts: readonly string[]): [string, string | null] {
  for (const p of parts) {
    if (rest === p) return ["", p];
    if (rest.startsWith(`${p}-`)) return [rest.slice(p.length + 1), p];
  }
  return [rest, null];
}

function olxProductName(sc: Subcat, slug: string, rest: string): string {
  switch (slug) {
    case "optical": {
      // "<type>[-<internal|external>]"
      const [type, mount] = takeSuffix(rest, ["internal", "external"]);
      const label = type ? (OPTICAL_TYPES[type] ?? prettifySlug(type)) : "Optical drive";
      return mount ? `${label} (${mount})` : label;
    }
    case "laptop-screen": {
      // "<diagonal>[-<original|substitute>][-<1920x1080>]"
      let body = rest;
      let res: string | null = null;
      const m = /^(.*)-(\d{3,4}x\d{3,4})$/.exec(body);
      if (m) {
        body = m[1]!;
        res = m[2]!.replace("x", "×");
      }
      const [diagSlug, kind] = takeSuffix(body, ["original", "substitute"]);
      const diag = SCREEN_DIAGONALS.find(([k]) => k === diagSlug)?.[1] ?? prettifySlug(diagSlug || "size unknown");
      const name = res ? `${diag} laptop screen (${res})` : `${diag} laptop screen`;
      return kind ? `${name}, ${KIND_LABEL[kind] ?? kind}` : name;
    }
    case "laptop-keyboard": {
      // "<original|substitute>[-<brand>]" (older keys: just "<brand>")
      const [brand, kind] = takePrefix(rest, ["original", "substitute"]);
      const name = brand && brand !== "other" ? `${brandLabel(brand)} laptop keyboard` : "Laptop keyboard";
      return kind ? `${name}, ${KIND_LABEL[kind] ?? kind}` : name;
    }
    case "laptop-battery": {
      // "<brand>[-<original|substitute>]"
      const [brand, kind] = takeSuffix(rest, ["original", "substitute"]);
      const name =
        brand === "others" || brand === "other" || !brand
          ? "Laptop battery (other brands)"
          : `${brandLabel(brand)} laptop battery`;
      return kind ? `${name}, ${KIND_LABEL[kind] ?? kind}` : name;
    }
    case "other":
      return rest === "other" ? `${sc.name}: other items` : `${otherPartLabel(rest)} (in ${sc.name})`;
    default:
      // An olx-mode key part we have no label for: still better than raw dashes.
      return rest ? prettifySlug(rest) : sc.name;
  }
}

/** Human label for a product key, e.g. "gpu:rtx-3080-10gb" -> "NVIDIA GeForce RTX 3080 10GB". */
export function productName(key: string | null | undefined): string {
  if (!key) return "Unidentified";
  const entry = findEntry(key);
  if (entry) return entry.name;
  const [slug, rest = ""] = key.split(":") as [string, string | undefined];
  const sc = SUBCAT_BY_SLUG.get(slug);
  if (!sc) return key;
  if (rest === "other" && sc.mode.kind === "attrs" && sc.mode.offTypeAttr) return `${sc.name}: other items (not counted)`;
  switch (slug) {
    case "ram": {
      const [gen, form, cap] = rest.split("-");
      return `${gen === "retro" ? attrLabel("ram", "ram_gen", "other") : gen?.toUpperCase()} ${form === "sodimm" ? "SO-DIMM" : form === "server" ? "Server RDIMM" : "DIMM"} ${attrLabel("ram", "ram_total", cap ?? "")}`;
    }
    case "psu": {
      if (rest === "laptop" || rest === "server") return attrLabel("psu", "psu_kind", rest);
      const [, watt, cert] = rest.split("-");
      const certText = cert === "unstated" ? "80 PLUS not stated" : cert === "none" ? "no 80 PLUS" : attrLabel("psu", "psu_cert", cert ?? "");
      return `ATX PSU ${attrLabel("psu", "psu_watt", watt ?? "")}, ${certText}`;
    }
    case "mobo":
      return rest === "laptop" ? "Laptop motherboard" : `${attrLabel("mobo", "mobo_chipset", rest)} motherboard`;
    case "disk": {
      const i = rest.lastIndexOf("-");
      const t = rest.slice(0, i);
      const c = rest.slice(i + 1);
      return `${attrLabel("disk", "disk_type", t)} — ${attrLabel("disk", "disk_cap", c)}`;
    }
    case "cooling":
      return attrLabel("cooling", "cool_type", rest);
    case "case":
      return attrLabel("case", "case_form", rest);
    default:
      if (sc.mode.kind === "olx") return olxProductName(sc, slug, rest);
      return `${sc.name}: ${rest.replace(/-/g, " ")}`;
  }
}

export function subcatOfKey(key: string): string {
  return key.split(":")[0] ?? "";
}

/**
 * The shape of a product key, one definition for the dashboard API and /api/v1 (whose OpenAPI
 * pattern it is), so a key one accepts the other does too: `<subcat slug>:<rest>`, lowercase, at
 * most 121 characters. Every key builder stays inside this alphabet: catalog ids are `[a-z0-9-]`
 * (productKeyFor), attribute keys join option keys like `450_550w` or `ssd_nvme`, OLX-param keys
 * are slugify() output. `.` is allowed for future keys; anything else (`+`, a second `:`, spaces,
 * uppercase, `/`, `%`) is a malformed request. Whether the subcategory exists is the caller's check.
 */
export const PRODUCT_KEY_RE = /^[a-z0-9-]{2,20}:[a-z0-9_.-]{1,100}$/;

export function isProductKeyShape(key: string): boolean {
  return PRODUCT_KEY_RE.test(key);
}
