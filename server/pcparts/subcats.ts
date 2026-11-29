/**
 * olx.pl "Elektronika › Komputery › Podzespoły i części" (category 1845) and how
 * each leaf subcategory is labelled.
 *
 *  - catalog: Jev picks a product from a curated catalog (GPU, CPU)
 *  - attrs:   Jev answers attribute choice questions; product key = attribute combo
 *  - olx:     no Jev; product key derived from OLX's own seller-entered params
 */

export const ROOT_CATEGORY_ID = 1845;

export type AttrQuestion = {
  key: string;
  /** The question Jev answers. */
  instructions: string;
  /**
   * option key -> the text Jev reads: the option plus whatever guidance it needs to pick the right
   * one ("420 W and 430 W units belong here"). Model-facing only: a changed word changes
   * classifications, so worker/test/prompts.test.ts pins it. Must contain "unknown".
   */
  options: Record<string, string>;
  /**
   * option key -> the short label people see (product names, the dashboard, /api/v1), without the
   * classifier's guidance. Exactly the keys of `options`.
   */
  labels: Record<string, string>;
};

/**
 * What an olx-mode key builder may use besides the OLX params. Several of these subcategories
 * only ever state the product in the title: 34 of 232 laptop-keyboard ads fill the `Marka` param,
 * and the `other` bucket has no product params at all.
 */
export type OlxKeyContext = { title?: string };

export type SubcatMode =
  | { kind: "catalog"; catalog: "gpu" | "cpu" }
  | {
      kind: "attrs";
      attrs: AttrQuestion[];
      /** Build the product key from attribute values; return null if not identifiable. */
      key: (v: Record<string, string>) => string | null;
      /**
       * Attribute whose "other" answer means the item isn't this kind of part at all (cables,
       * UPSes, case panels…). Those get the key `<slug>:other` and are left out of price stats.
       */
      offTypeAttr?: string;
    }
  | { kind: "olx"; key: (params: Record<string, string>, ctx?: OlxKeyContext) => string | null };

export type Subcat = {
  id: number;
  slug: string;
  name: string;
  namePl: string;
  mode: SubcatMode;
  /** Price always covers the whole lot (e.g. RAM: total capacity is an attribute), so don't divide by units. */
  lotPriced?: boolean;
};

const unknown = "Not stated and not inferable from the listing.";
/** The display label of every attribute's "unknown" option. */
const unknownLabel = "Not stated";

const RAM_ATTRS: AttrQuestion[] = [
  {
    key: "ram_gen",
    instructions: "Which memory generation is the RAM being sold?",
    options: {
      ddr2: "DDR2",
      ddr3: "DDR3 or DDR3L",
      ddr4: "DDR4",
      ddr5: "DDR5",
      other: "Older memory (DDR1/DDR, SDRAM, RDRAM)",
      unknown,
    },
    labels: { ddr2: "DDR2", ddr3: "DDR3", ddr4: "DDR4", ddr5: "DDR5", other: "Pre-DDR2", unknown: unknownLabel },
  },
  {
    key: "ram_form",
    instructions: "Which module form factor is the RAM?",
    options: {
      dimm: "Desktop DIMM (unbuffered, non-ECC or UDIMM ECC)",
      sodimm: "Laptop SO-DIMM",
      server: "Server memory: registered/buffered (RDIMM, LRDIMM, FB-DIMM)",
      unknown,
    },
    labels: { dimm: "Desktop DIMM", sodimm: "Laptop SO-DIMM", server: "Server RDIMM", unknown: unknownLabel },
  },
  {
    key: "ram_total",
    instructions:
      "What is the total memory capacity sold for the stated price? Add up every module included (e.g. 2 sticks of 4 GB = 8 GB; 3 sticks of 4 GB DDR3 or 2 sticks of 6 GB are 12 GB). If the seller has several separately priced modules in stock, count only one.",
    options: {
      le_2gb: "2 GB or less",
      "4gb": "4 GB",
      "8gb": "8 GB",
      "12gb": "12 GB",
      "16gb": "16 GB",
      "24gb": "24 GB",
      "32gb": "32 GB",
      "48gb": "48 GB",
      "64gb": "64 GB",
      "96gb": "96 GB",
      ge_128gb: "128 GB or more",
      unknown,
    },
    labels: {
      le_2gb: "2 GB or less",
      "4gb": "4 GB",
      "8gb": "8 GB",
      "12gb": "12 GB",
      "16gb": "16 GB",
      "24gb": "24 GB",
      "32gb": "32 GB",
      "48gb": "48 GB",
      "64gb": "64 GB",
      "96gb": "96 GB",
      ge_128gb: "128 GB or more",
      unknown: unknownLabel,
    },
  },
];

const PSU_ATTRS: AttrQuestion[] = [
  {
    key: "psu_kind",
    instructions: "What kind of power supply is being sold?",
    options: {
      atx: "Desktop PC power supply unit (ATX, SFX, TFX)",
      laptop: "Laptop / notebook charger or AC adapter",
      server: "Server or mining PSU, PSU breakout boards",
      other: "Something else: cables, modular cables only, UPS, other adapters",
      unknown,
    },
    labels: { atx: "Desktop PSU", laptop: "Laptop charger", server: "Server or mining PSU", other: "Other items", unknown: unknownLabel },
  },
  {
    key: "psu_watt",
    instructions: "What is the rated wattage of the power supply?",
    options: {
      // The scale must leave no gaps: a 430 W Corsair CX430 or a 1099 W unit is
      // far too common to fall between two buckets.
      le_400w: "400 W or less (420 W and 430 W units belong here)",
      "450_550w": "450 to 599 W",
      "600_700w": "600 to 749 W",
      "750_850w": "750 to 899 W",
      "900_1000w": "900 to 1099 W",
      ge_1100w: "1100 W or more",
      unknown,
    },
    labels: {
      // The bucket holds everything under the next one's 450 W (the option text sends 420 W and
      // 430 W units here), so the label names that edge rather than the key's 400 W.
      le_400w: "449 W or less",
      "450_550w": "450 to 599 W",
      "600_700w": "600 to 749 W",
      "750_850w": "750 to 899 W",
      "900_1000w": "900 to 1099 W",
      ge_1100w: "1100 W or more",
      unknown: unknownLabel,
    },
  },
  {
    key: "psu_cert",
    instructions: "Which 80 PLUS efficiency certification does the power supply have?",
    options: {
      none: "No 80 PLUS certification (or 80 PLUS White/Standard)",
      bronze: "80 PLUS Bronze",
      silver: "80 PLUS Silver",
      gold: "80 PLUS Gold",
      platinum: "80 PLUS Platinum",
      titanium: "80 PLUS Titanium",
      unknown,
    },
    labels: {
      none: "No 80 PLUS",
      bronze: "80 PLUS Bronze",
      silver: "80 PLUS Silver",
      gold: "80 PLUS Gold",
      platinum: "80 PLUS Platinum",
      titanium: "80 PLUS Titanium",
      unknown: unknownLabel,
    },
  },
];

const CHIPSETS = [
  // Vintage desktops that OLX sells in volume and that had no bucket at all
  "g31", "g41", "g43", "p35", "p45", "x38", "x48", "p55", "h55", "q35", "945g", "965p", "915p",
  // Server / workstation boards: common enough to deserve their own price segment
  "server",
  // AMD AM4 / AM5
  "a320", "b350", "x370", "b450", "x470", "a520", "b550", "x570",
  "a620", "b650", "b650e", "x670", "x670e", "b840", "b850", "x870", "x870e",
  // Intel LGA1151/1200/1700/1851
  "h110", "b150", "h170", "z170", "b250", "h270", "z270",
  "h310", "b360", "b365", "h370", "z370", "z390",
  "h410", "b460", "h470", "z490", "h510", "b560", "h570", "z590",
  "h610", "b660", "h670", "z690", "b760", "h770", "z790",
  "h810", "b860", "z890",
  // Older Intel
  "h61", "b75", "h77", "z68", "z77", "p67", "h67", "h81", "b85", "h87", "z87", "h97", "z97",
  "x58", "x79", "x99", "x299",
  // Older AMD
  "am3_970", "am3_990", "fm2_a88x",
  // Older AMD sockets, which are a different market from AM3/AM3+
  "am2_770", "nforce", "sis",
];

/** Display labels of the chipset buckets that are not one chipset (the rest are the chipset's name). */
const CHIPSET_LABELS: Record<string, string> = {
  am3_970: "AMD 970 or 760G",
  am3_990: "AMD 990FX or 990X",
  fm2_a88x: "AMD A55 to A88X",
  am2_770: "AMD 770 to 790X",
  nforce: "NVIDIA nForce",
  sis: "SiS or VIA",
  server: "Server or workstation",
};

const MOBO_ATTRS: AttrQuestion[] = [
  {
    key: "mobo_chipset",
    instructions:
      "Which chipset does the motherboard use? Infer it from the model name (e.g. 'MSI B550-A PRO' is B550, 'ASUS PRIME Z790-P' is Z790). " +
      "A laptop, all-in-one, tablet, industrial or appliance motherboard has no desktop chipset: answer 'laptop' for those, not 'other'.",
    options: {
      ...Object.fromEntries(
        CHIPSETS.map((c) => [
          c,
          c === "am3_970"
            ? "AMD 970 / 760G (AM3/AM3+)"
            : c === "am3_990"
              ? "AMD 990FX / 990X (AM3+)"
              : c === "fm2_a88x"
                ? "AMD A55-A88X (FM1/FM2/FM2+)"
                : c === "am2_770"
                  ? "AMD 770 / 780G / 790X / nForce 500-700 (AM2/AM2+)"
                  : c === "nforce"
                    ? "NVIDIA nForce / MCP chipset (LGA775/AM2, GeForce 6100-8300 boards)"
                    : c === "sis"
                      ? "SiS or VIA chipset (very old, socket 478/462/754)"
                      : c === "server"
                        ? "Server or workstation chipset"
                        : `${c.toUpperCase()} chipset`,
        ]),
      ),
      laptop: "Laptop, all-in-one, tablet or appliance motherboard (no desktop chipset model)",
      other: "Another desktop chipset not listed (embedded, very old)",
      unknown,
    },
    labels: {
      ...Object.fromEntries(CHIPSETS.map((c) => [c, CHIPSET_LABELS[c] ?? c.toUpperCase()])),
      laptop: "Laptop or all-in-one",
      other: "Other desktop chipset",
      unknown: unknownLabel,
    },
  },
  {
    key: "mobo_form",
    instructions: "What is the motherboard form factor?",
    options: {
      atx: "ATX",
      matx: "Micro-ATX (mATX)",
      itx: "Mini-ITX",
      eatx: "E-ATX or larger",
      other: "Laptop, proprietary OEM or other",
      unknown,
    },
    labels: { atx: "ATX", matx: "Micro-ATX", itx: "Mini-ITX", eatx: "E-ATX or larger", other: "Other (laptop, OEM)", unknown: unknownLabel },
  },
];

const DISK_ATTRS: AttrQuestion[] = [
  {
    key: "disk_type",
    instructions: "What type of storage drive is being sold?",
    options: {
      hdd35: "Internal 3.5\" hard disk drive (HDD)",
      hdd25: "Internal 2.5\" hard disk drive (HDD)",
      ssd_sata: "SATA SSD (2.5\", mSATA or M.2 SATA)",
      ssd_nvme: "NVMe / PCIe M.2 SSD",
      ext_hdd: "External / portable USB hard drive",
      ext_ssd: "External / portable USB SSD",
      other: "Not a drive: enclosures, adapters, caddies, cables, flash drives, memory cards",
      unknown,
    },
    labels: {
      hdd35: '3.5" HDD',
      hdd25: '2.5" HDD',
      ssd_sata: "SATA SSD",
      ssd_nvme: "NVMe SSD",
      ext_hdd: "External HDD",
      ext_ssd: "External SSD",
      other: "Other items",
      unknown: unknownLabel,
    },
  },
  {
    key: "disk_cap",
    instructions: "What is the capacity of one drive?",
    options: {
      // Ranges are adjacent on purpose: every possible drive size lands in exactly
      // one bucket (a 400 GB or a 1.5 TB drive used to fall between two).
      le_80gb: "80 GB or less",
      "120_160gb": "81 to 180 GB",
      "240_320gb": "181 to 400 GB",
      "480_640gb": "401 to 640 GB",
      "750gb": "641 to 800 GB",
      "1tb": "801 GB to 1.1 TB",
      "2tb": "1.2 to 2.2 TB",
      "3tb": "2.3 to 3.4 TB",
      "4tb": "3.5 to 4.4 TB",
      "6tb": "4.5 to 6.4 TB",
      "8tb": "6.5 to 8.4 TB",
      "10_12tb": "8.5 to 12.4 TB",
      "14_16tb": "12.5 to 16.4 TB",
      ge_18tb: "16.5 TB or more",
      unknown,
    },
    labels: {
      le_80gb: "80 GB or less",
      "120_160gb": "81 to 180 GB",
      "240_320gb": "181 to 400 GB",
      "480_640gb": "401 to 640 GB",
      "750gb": "641 to 800 GB",
      "1tb": "801 GB to 1.1 TB",
      "2tb": "1.2 to 2.2 TB",
      "3tb": "2.3 to 3.4 TB",
      "4tb": "3.5 to 4.4 TB",
      "6tb": "4.5 to 6.4 TB",
      "8tb": "6.5 to 8.4 TB",
      "10_12tb": "8.5 to 12.4 TB",
      "14_16tb": "12.5 to 16.4 TB",
      ge_18tb: "16.5 TB or more",
      unknown: unknownLabel,
    },
  },
];

const COOL_ATTRS: AttrQuestion[] = [
  {
    key: "cool_type",
    instructions: "What kind of cooling product is being sold?",
    options: {
      air_cpu: "CPU air cooler (tower or top-down heatsink with fan)",
      aio_120: "All-in-one CPU liquid cooler, 120 mm radiator",
      aio_240: "All-in-one CPU liquid cooler, 240 mm radiator",
      aio_280: "All-in-one CPU liquid cooler, 280 mm radiator",
      aio_360: "All-in-one CPU liquid cooler, 360 mm radiator",
      aio_420: "All-in-one CPU liquid cooler, 420 mm radiator or larger",
      custom_loop: "Custom water-cooling parts: blocks, pumps, reservoirs, separate radiators, fittings",
      case_fans: "Case fans (single or packs)",
      gpu_cooler: "Graphics card cooler or GPU fans",
      paste_pads: "Thermal paste, thermal pads",
      other: "Something else (laptop coolers/cooling pads, fan controllers, other)",
      unknown,
    },
    labels: {
      air_cpu: "CPU air cooler",
      aio_120: "All-in-one liquid cooler, 120 mm",
      aio_240: "All-in-one liquid cooler, 240 mm",
      aio_280: "All-in-one liquid cooler, 280 mm",
      aio_360: "All-in-one liquid cooler, 360 mm",
      aio_420: "All-in-one liquid cooler, 420 mm or larger",
      custom_loop: "Custom water-cooling parts",
      case_fans: "Case fans",
      gpu_cooler: "Graphics card coolers and fans",
      paste_pads: "Thermal paste and pads",
      other: "Other items",
      unknown: unknownLabel,
    },
  },
];

const CASE_ATTRS: AttrQuestion[] = [
  {
    key: "case_form",
    instructions: "What size / type of computer case is being sold?",
    options: {
      full_tower: "Full tower (E-ATX/XL-ATX)",
      mid_tower: "Mid tower (ATX)",
      mini_tower: "Mini tower / micro-ATX case",
      itx_sff: "Mini-ITX or small form factor case",
      server: "Server / rack case",
      other: "Not a case: case parts, panels, front I/O, accessories",
      unknown,
    },
    labels: {
      full_tower: "Full tower (E-ATX)",
      mid_tower: "Mid tower (ATX)",
      mini_tower: "Mini tower (micro-ATX)",
      itx_sff: "Small form factor (Mini-ITX)",
      server: "Server or rack case",
      other: "Other items",
      unknown: unknownLabel,
    },
  },
];

const known = (v: string | undefined) => (v && v !== "unknown" && v !== "other" ? v : null);

// ---------------------------------------------------------------------------
// olx-mode helpers: optical, laptop-battery, laptop-keyboard, laptop-screen, other
//
// OLX takes a few structured params for these subcategories and sellers fill them in unevenly.
// The keys below are built from whatever is actually there — a param when the seller set it, the
// title when the param is empty — and every extra component is appended, so a key written before
// an upgrade (e.g. `laptop-screen:15-15-9`) stays valid and keeps rendering (see productName).

/** Lowercase, diacritics stripped text for whole-word matching in titles. */
function foldText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** OLX param that says whether a laptop part is an original pull or a replacement part. */
const KIND_PARAM = "batterytype_components_and_parts";

/** `original` / `substitute`, when OLX (i.e. the seller) says so. */
function partKind(p: Record<string, string>): "original" | "substitute" | null {
  const v = p[KIND_PARAM];
  return v === "original" || v === "substitute" ? v : null;
}

/** Optical drives: OLX's `Typ napędu` — internal desktop drive vs external USB drive. */
function driveMount(p: Record<string, string>): "internal" | "external" | null {
  const v = p.drivetype;
  return v === "internal" || v === "external" ? v : null;
}

export type Brand = { slug: string; label: string; aliases: string[] };

/**
 * Laptop makers, for reading the maker out of a title.
 *
 * A few unmistakable product lines (ThinkPad, EliteBook, MacBook, Aspire…) are aliases; anything
 * that two makers share is left out on purpose, because a wrong brand is worse than no brand.
 * `slug` matches the values OLX itself uses in the `Marka` / `Bateria do laptopów` params.
 */
export const LAPTOP_BRANDS: Brand[] = [
  { slug: "lenovo", label: "Lenovo", aliases: ["lenovo", "lenowo", "thinkpad", "ideapad", "legion", "yoga"] },
  { slug: "hp", label: "HP", aliases: ["hp", "hewlett", "compaq", "pavilion", "probook", "elitebook", "envy", "omen"] },
  { slug: "dell", label: "Dell", aliases: ["dell", "alienware", "inspiron", "vostro", "latitude", "precision", "xps"] },
  { slug: "apple", label: "Apple", aliases: ["apple", "macbook", "mac book", "imac", "macintosh"] },
  { slug: "asus", label: "ASUS", aliases: ["asus", "asustek", "zenbook", "vivobook"] },
  { slug: "acer", label: "Acer", aliases: ["acer", "aspire", "extensa", "travelmate", "predator"] },
  { slug: "toshiba", label: "Toshiba", aliases: ["toshiba", "satellite", "dynabook", "qosmio"] },
  { slug: "samsung", label: "Samsung", aliases: ["samsung"] },
  { slug: "sony", label: "Sony", aliases: ["sony", "vaio"] },
  { slug: "fujitsu", label: "Fujitsu", aliases: ["fujitsu", "siemens"] },
  { slug: "msi", label: "MSI", aliases: ["msi"] },
  { slug: "huawei", label: "Huawei", aliases: ["huawei", "honor"] },
  { slug: "microsoft", label: "Microsoft", aliases: ["microsoft", "surface"] },
  { slug: "ibm", label: "IBM", aliases: ["ibm"] },
  { slug: "medion", label: "Medion", aliases: ["medion"] },
  { slug: "gigabyte", label: "Gigabyte", aliases: ["gigabyte", "aorus"] },
  { slug: "clevo", label: "Clevo", aliases: ["clevo"] },
  { slug: "razer", label: "Razer", aliases: ["razer"] },
  { slug: "xiaomi", label: "Xiaomi", aliases: ["xiaomi", "redmibook"] },
  { slug: "lg", label: "LG", aliases: ["lg"] },
];

const BRAND_MATCHERS = LAPTOP_BRANDS.map((b) => ({
  slug: b.slug,
  re: new RegExp(`\\b(?:${b.aliases.map((a) => a.replace(/\s+/g, "\\s+")).join("|")})\\b`),
}));

/**
 * The one laptop maker named in a title, or null.
 *
 * A title that names two different makers ("klawiatura do Lenovo / Dell / HP") gets no brand —
 * we cannot tell which one it fits, and a wrong key is worse than an unkeyed listing.
 */
export function brandFromTitle(title: string | undefined): string | null {
  const text = foldText(title ?? "");
  if (!text) return null;
  const found: string[] = [];
  for (const m of BRAND_MATCHERS) if (m.re.test(text)) found.push(m.slug);
  return found.length === 1 ? found[0]! : null;
}

/** Brand of a laptop part: the OLX param when set, otherwise the title. */
function laptopBrand(p: Record<string, string>, ctx: OlxKeyContext | undefined, param: string): string | null {
  const raw = p[param];
  const fromParam = raw && raw !== "other" ? slugify(raw) : null;
  return fromParam || brandFromTitle(ctx?.title);
}

/** Panel resolutions worth telling apart; anything else in a title is ignored. */
const PANEL_RESOLUTIONS = new Set([
  "1280x800",
  "1366x768",
  "1440x900",
  "1600x900",
  "1680x1050",
  "1920x1080",
  "1920x1200",
  "2048x1152",
  "2256x1504",
  "2560x1440",
  "2560x1600",
  "2880x1800",
  "3000x2000",
  "3200x1800",
  "3840x2160",
]);

/** Abbreviations sellers use instead of "1920x1080". Most specific first. */
const RES_TOKENS: [RegExp, string][] = [
  [/\b(4k|uhd)\b/, "3840x2160"],
  [/\b(qhd|wqhd)\b/, "2560x1440"],
  [/\b(wsxga\+|wsxga)\b/, "1680x1050"],
  [/\b(wuxga)\b/, "1920x1200"],
  [/\b(wxga)\b/, "1280x800"],
  [/\b(fhd|full\s*hd|fullhd)\b/, "1920x1080"],
  [/\b(hd)\b/, "1366x768"],
];

/**
 * Panel resolution from a laptop-screen title, e.g. `1366x768`, or null.
 *
 * Only an explicit `A x B` pair or an unambiguous abbreviation counts, and a title that names two
 * different resolutions gets nothing: a 15" bucket mixing 768p panels with 4K panels is the bug
 * this exists to fix, so guessing is not an option.
 */
export function screenResFromTitle(title: string | undefined): string | null {
  const text = foldText(title ?? "");
  if (!text) return null;
  const explicit = new Set<string>();
  for (const m of text.matchAll(/\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/g)) {
    const res = `${m[1]}x${m[2]}`;
    if (PANEL_RESOLUTIONS.has(res)) explicit.add(res);
  }
  if (explicit.size > 1) return null;
  const written = explicit.size === 1 ? [...explicit][0]! : null;
  // A spelled-out resolution wins ("15,6 Full HD"), unless the title also prints something else.
  const abbreviated = RES_TOKENS.find(([re]) => re.test(text))?.[1] ?? null;
  if (written && abbreviated && written !== abbreviated) return null;
  return written ?? abbreviated;
}

/**
 * Types that `other` listings can be recognised as from the title alone. The bucket has no product
 * params at all (5.0k ads, 0% priceable), so these are coarse on purpose: enough to count and to
 * price at a rough level, never an attempt at a model.
 */
export const OTHER_PART_TYPES: { type: string; label: string }[] = [
  { type: "gpu", label: "Graphics card" },
  { type: "cpu", label: "Processor" },
  { type: "ram", label: "RAM" },
  { type: "disk", label: "Hard drive / SSD" },
  { type: "cooling", label: "Cooling" },
  { type: "psu", label: "Power supply" },
  { type: "case", label: "Case" },
];

/**
 * Words that name the part. `type` null means "recognised, but not one of the types we key":
 * it only suppresses a key, so "Ryzen 9 + DDR4 + płyta itx" (a bundle) stays unkeyed instead of
 * being counted as RAM.
 */
const OTHER_PART_RULES: { type: string | null; re: RegExp }[] = [
  { type: "gpu", re: /\b(kart[aey]?\s+graficzn\w*|kart\w*\s+graf\w*|gpu)\b/ },
  { type: "cpu", re: /\b(procesor\w*|prock\w*|cpu)\b/ },
  { type: "ram", re: /\b(ram|ddr[2345]?|sdram)\b|\bpamie[cć]\s+(ram|operacyjn\w*)/ },
  { type: "disk", re: /\b(dysk\w*|dyskow|ssd|hdd|nvme)\b/ },
  { type: "cooling", re: /\b(chlodzeni\w*|cooler\w*|wentylator\w*|wiatrak\w*|wiatracz\w*|termopad\w*)\b/ },
  { type: "psu", re: /\b(zasilacz\w*|psu)\b/ },
  { type: "case", re: /\b(obudow\w*|case)\b/ },
  { type: null, re: /\b(plyt[aey]\s+glown\w*|mobo|mainboard)\b/ },
];

/**
 * Words that name an accessory, a holder, a connector, a package or a mixed lot instead of the
 * thing itself: "ramka matrycy", "konektor dysku", "śruba do dysku", "pudełko po zasilaczu",
 * "adapter do karty graficznej", "części komputerowe". A title matching any of them gets no key.
 */
const ACCESSORY_WORDS = new RegExp(
  `\\b(?:${[
    // cables and wiring
    "kabelk\\w*", "kabel", "kabl\\w*", "kabli", "kabla", "przewod\\w*", "okablowani\\w*", "tasm\\w*",
    // things that hold or connect the part
    "adapter\\w*", "przejsciow\\w*", "konektor\\w*", "zlacz\\w*", "zlacze", "gniazdo", "wtyk\\w*",
    "wtyczk\\w*", "sanki", "kieszen\\w*", "kieszeni\\w*", "koszyk\\w*", "szuflad\\w*", "ramk\\w*",
    "uchwyt\\w*", "klips\\w*", "wspornik\\w*", "wsparcie", "stelaz\\w*", "podstawk\\w*", "stojak\\w*",
    "mocowani\\w*", "riser", "mostek", "przystawk\\w*", "kit", "rozszerze\\w*", "podkladk\\w*",
    // accessories, packaging, small parts
    "zaslep\\w*", "srub\\w*", "zawias\\w*", "linka", "lince", "zamek", "czytnik\\w*", "glosnik\\w*",
    "kamer\\w*", "modul\\w*", "klawisz\\w*", "top\\s*case", "pudelk\\w*", "pudelko\\w*", "pudelek", "box",
    "akcesori\\w*", "etui", "czesc\\w*", "tapet\\w*", "foli\\w*", "naklejk\\w*", "talerz\\w*", "dyskietk\\w*",
    // multi-part lots, controllers and things sold as a set
    "zestaw\\w*", "komplet\\w*", "kpl", "podzespol\\w*", "kontroler\\w*", "macierz\\w*",
    "rozdzielacz\\w*", "panel", "stacja", "stacje", "rozlacznik\\w*", "wzmocnieni\\w*", "relokator\\w*",
    "zlom\\w*", "odzysk\\w*",
    // "karta pamięci" is a flash card, "karta sieciowa/dźwiękowa" a card of another kind
    "kart\\w*\\s+pamie\\w*", "kart\\w*\\s+sieciow\\w*", "kart\\w*\\s+dzwiekow\\w*", "kart\\w*\\s+muzyczn\\w*",
    "kart\\w*\\s+turbo", "karta\\s+sieciowa",
  ].join("|")})\\b`,
);

/** Ads that open with the whole machine ("Komputer stacjonarny … i5-4460") are not a part. */
const WHOLE_MACHINE_HEAD = /^(komputer|komp|pc|zestaw|zestawy)\b/;

/**
 * Two or more things in one ad ("i7 2600k + 16gb ram", "procesor oraz płyta"): the price is for
 * the bundle, not for one part, so no key.
 */
const BUNDLE_MARKER = /[+;]|\soraz\s|\si\s/;

/** Laptop language: "obudowa do laptopa" is a bottom housing, not a PC case. */
const LAPTOP_HINT =
  /\b(laptop\w*|notebook\w*|macbook|mac\s*book|chromebook|vivobook|thinkpad|ideapad|elitebook|probook|pavilion|aspire|extensa|latitude|vostro|inspiron|vaio|satellite|palmrest|klapa|matryc\w*|doln\w*|gorn\w*)\b/;

/** A title that opens with "karta"/"karty" describes a card, which for these types is an adapter. */
const CARD_HEAD = /^kart[aey]?\b/;

/**
 * How far into the title the part has to be named. In the ads that name a part late the head is
 * something else — a whole machine ("Dell XPS 420 … 4GB DDR3"), a card for the part or a bundle —
 * and those are exactly the ones we must not key.
 */
const HEAD_WINDOW = 24;

/** "do karty graficznej", "dla laptopa", "pod dysk": the ad is *for* that part, not that part. */
const FOR_PREPOSITION = /\b(do|dla|pod)\s+$/;

/**
 * Coarse part type of an `other` listing, from its title only: `gpu`, `cpu`, `ram`, `disk`,
 * `cooling`, `psu`, `case`, or null.
 *
 * Deterministic and conservative: a title that names no part, names an accessory, names two
 * different parts (a bundle) or names a part after "do"/"dla" gets null.
 */
export function otherPartType(title: string | undefined): string | null {
  const text = foldText(title ?? "");
  if (!text || ACCESSORY_WORDS.test(text) || BUNDLE_MARKER.test(text) || WHOLE_MACHINE_HEAD.test(text)) return null;
  const hits = new Map<string, number>();
  for (const rule of OTHER_PART_RULES) {
    const re = new RegExp(rule.re.source, "g");
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 12), at);
      if (FOR_PREPOSITION.test(before)) continue;
      hits.set(rule.type ?? "other-part", at);
      break;
    }
  }
  // "chłodzenie procesora", "wentylator CPU": the CPU is what the cooler is for, not a second part.
  const coolAt = hits.get("cooling");
  const cpuAt = hits.get("cpu");
  if (coolAt !== undefined && cpuAt !== undefined && cpuAt > coolAt && cpuAt - coolAt <= HEAD_WINDOW) hits.delete("cpu");
  // Two parts named anywhere in the title ("Obudowa … płyta główna …") is a lot, not a part.
  if (hits.size !== 1) return null;
  const [[type, at]] = [...hits] as [[string, number]];
  // …and the one part has to be what the title is about, not something listed after the machine.
  if (at > HEAD_WINDOW) return null;
  if (type === "other-part") return null;
  // "Karta PCI-E na dyski NVME" / "karta procesorowa": a card for the part, not the part.
  if ((type === "disk" || type === "cpu") && CARD_HEAD.test(text)) return null;
  // Laptop housings (bottom covers, palmrests) are not PC cases: same word, other market.
  if (type === "case" && LAPTOP_HINT.test(text)) return null;
  return type;
}

/** Label for an `other:<type>` key part, for readable product names. */
export function otherPartLabel(type: string): string {
  return OTHER_PART_TYPES.find((t) => t.type === type)?.label ?? type;
}

/** Readable maker name for a brand slug (`hp` → "HP", `hp-compaq` → "HP / Compaq"). */
export function brandLabel(slug: string): string {
  const known = LAPTOP_BRANDS.find((b) => b.slug === slug);
  if (known) return known.label;
  if (slug === "others") return "other brands";
  if (slug === "hp-compaq") return "HP / Compaq";
  return slug
    .split("-")
    .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1) : p))
    .join(" / ");
}

export const SUBCATS: Subcat[] = [
  { id: 2184, slug: "gpu", name: "Graphics cards", namePl: "Karty graficzne", mode: { kind: "catalog", catalog: "gpu" } },
  { id: 2189, slug: "cpu", name: "Processors", namePl: "Procesory", mode: { kind: "catalog", catalog: "cpu" } },
  {
    id: 2187,
    slug: "ram",
    name: "RAM",
    namePl: "Pamięci RAM",
    lotPriced: true,
    mode: {
      kind: "attrs",
      attrs: RAM_ATTRS,
      key: (v) => {
        // "other" generation is a real (retro) market segment, so keep it as its own bucket
        const gen = v.ram_gen === "other" ? "retro" : known(v.ram_gen);
        const form = known(v.ram_form);
        const cap = known(v.ram_total);
        return gen && form && cap ? `ram:${gen}-${form}-${cap}` : null;
      },
    },
  },
  {
    id: 2190,
    slug: "psu",
    name: "Power supplies",
    namePl: "Zasilacze",
    mode: {
      kind: "attrs",
      attrs: PSU_ATTRS,
      offTypeAttr: "psu_kind",
      key: (v) => {
        if (v.psu_kind === "other") return "psu:other";
        const kind = known(v.psu_kind);
        if (!kind) return null;
        if (kind !== "atx") return `psu:${kind}`;
        const watt = known(v.psu_watt);
        // About half of all PSU ads never mention 80 PLUS; that's its own (cheaper) segment.
        const cert = v.psu_cert && v.psu_cert !== "unknown" ? v.psu_cert : "unstated";
        return watt ? `psu:atx-${watt}-${cert}` : null;
      },
    },
  },
  {
    id: 2188,
    slug: "mobo",
    name: "Motherboards",
    namePl: "Płyty główne",
    mode: {
      kind: "attrs",
      attrs: MOBO_ATTRS,
      key: (v) => {
        if (v.mobo_chipset === "laptop") return "mobo:laptop";
        const chip = known(v.mobo_chipset);
        return chip ? `mobo:${chip}` : null;
      },
    },
  },
  {
    id: 2182,
    slug: "disk",
    name: "Drives (HDD/SSD)",
    namePl: "Dyski",
    mode: {
      kind: "attrs",
      attrs: DISK_ATTRS,
      offTypeAttr: "disk_type",
      key: (v) => {
        if (v.disk_type === "other") return "disk:other";
        const t = known(v.disk_type);
        const c = known(v.disk_cap);
        return t && c ? `disk:${t}-${c}` : null;
      },
    },
  },
  {
    id: 3096,
    slug: "cooling",
    name: "Cooling",
    namePl: "Chłodzenie do komputerów",
    mode: {
      kind: "attrs",
      attrs: COOL_ATTRS,
      offTypeAttr: "cool_type",
      key: (v) => {
        if (v.cool_type === "other") return "cooling:other";
        const t = known(v.cool_type);
        return t ? `cooling:${t}` : null;
      },
    },
  },
  {
    id: 2186,
    slug: "case",
    name: "Cases",
    namePl: "Obudowy",
    mode: {
      kind: "attrs",
      attrs: CASE_ATTRS,
      offTypeAttr: "case_form",
      key: (v) => {
        if (v.case_form === "other") return "case:other";
        const t = known(v.case_form);
        return t ? `case:${t}` : null;
      },
    },
  },
  {
    id: 2185,
    slug: "optical",
    name: "Optical drives",
    namePl: "Napędy",
    mode: {
      kind: "olx",
      // Drive kind, plus internal vs external: one key used to span 5–1250 zł because a slimline
      // laptop DVD writer and a USB Blu-ray burner looked the same to the pricer.
      key: (p) => {
        const type = p.typeofdrive ? slugify(p.typeofdrive) : null;
        const mount = driveMount(p);
        if (!type && !mount) return null;
        return `optical:${[type ?? "unstated", mount].filter(Boolean).join("-")}`;
      },
    },
  },
  {
    id: 3097,
    slug: "laptop-battery",
    name: "Laptop batteries",
    namePl: "Baterie do laptopów",
    mode: {
      kind: "olx",
      // Brand from the param (which most sellers fill in), else from the title. The `Rodzaj`
      // param (original/replacement) is deliberately NOT part of the key: measured on the snapshot
      // it splits the 869 priced batteries into keys whose medians do not follow it (Lenovo
      // 70 zł original vs 95 zł replacement), while tripling the key count — no better pricing,
      // smaller samples. It stays available as an attribute if that changes.
      key: (p, ctx) => {
        const brand = laptopBrand(p, ctx, "batteryfits_components_and_parts");
        return brand ? `laptop-battery:${brand}` : null;
      },
    },
  },
  {
    id: 3098,
    slug: "laptop-keyboard",
    name: "Laptop keyboards",
    namePl: "Klawiatury do laptopów",
    mode: {
      kind: "olx",
      // Only 34 of 232 ads fill the `Marka` param, so keying on it alone left 85% unpriced.
      // `Rodzaj` (original/replacement) is filled in by 6 in 10, the maker is in the title.
      key: (p, ctx) => {
        const kind = partKind(p);
        const brand = laptopBrand(p, ctx, "brand");
        if (!kind && !brand) return null;
        return `laptop-keyboard:${[kind, brand].filter(Boolean).join("-")}`;
      },
    },
  },
  {
    id: 3099,
    slug: "laptop-screen",
    name: "Laptop screens",
    namePl: "Matryce do laptopów",
    mode: {
      kind: "olx",
      // Diagonal (param) + original/replacement (param) + resolution (title): one 15-15-9 bucket
      // mixed 768p pulls with 4K panels.
      key: (p, ctx) => {
        const diag = p.matrixdiagonal_components_and_parts ? slugify(p.matrixdiagonal_components_and_parts) : null;
        if (!diag) return null;
        const kind = partKind(p);
        const res = screenResFromTitle(ctx?.title);
        return `laptop-screen:${[diag, kind, res].filter(Boolean).join("-")}`;
      },
    },
  },
  {
    id: 2191,
    slug: "other",
    name: "Other parts",
    namePl: "Pozostałe",
    // No product params at all, so a conservative title rule set recognises the obvious PC parts
    // that end up here (a graphics card is countable even when the seller picked the wrong leaf).
    mode: { kind: "olx", key: (_p, ctx) => { const t = otherPartType(ctx?.title); return t ? `other:${t}` : null; } },
  },
];

export function slugify(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export const SUBCAT_BY_ID = new Map(SUBCATS.map((s) => [s.id, s]));
export const SUBCAT_BY_SLUG = new Map(SUBCATS.map((s) => [s.slug, s]));

/** Product keys of off-type items (see `offTypeAttr`): never counted in price stats. */
export const OFF_TYPE_KEYS = SUBCATS.flatMap((s) => (s.mode.kind === "attrs" && s.mode.offTypeAttr ? [`${s.slug}:other`] : []));

/**
 * Fallback product key of an olx-mode subcategory, from the OLX params and (where the params are
 * silent) the title. The one place to recompute a key outside the crawler, e.g. when backfilling.
 */
export function olxFallbackKey(subcatSlug: string, params: Record<string, string>, title?: string): string | null {
  const sc = SUBCAT_BY_SLUG.get(subcatSlug);
  return sc && sc.mode.kind === "olx" ? sc.mode.key(params, { title }) : null;
}

/** The display label of an attribute option (never Jev's text); the value itself when unknown. */
export function attrLabel(subcatSlug: string, attrKey: string, value: string): string {
  const sc = SUBCAT_BY_SLUG.get(subcatSlug);
  if (!sc || sc.mode.kind !== "attrs") return value;
  const q = sc.mode.attrs.find((a) => a.key === attrKey);
  return (q && Object.hasOwn(q.labels, value) ? q.labels[value] : undefined) ?? value;
}
