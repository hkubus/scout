/**
 * Lot counts: how many identical units one stated price buys.
 *
 * The `quantity` column feeds `unit_price = price / MAX(quantity, 1)` in `listing_effective`, so a
 * wrong count moves a listing's price by a factor of the count. Two failure modes show up in the
 * production data and this module exists to fix both:
 *
 *  1. "Zestaw 100 sztuk Dysk Toshiba 18TB" at 99 000 zł stored as quantity 1 → the median for that
 *     disk is 100x too high.
 *  2. "Karta graficzna 2 MX400" / "GeForce 9800 GT" stored as quantity 2 → the price is halved
 *     because a model number looked like a count.
 *
 * The extractor is deliberately conservative: a count needs an explicit count word ("szt", "sztuk",
 * "pcs", "komplet N", "zestaw N"), a part noun after a number ("3 wentylatory", "2 dyski"), a
 * Polish/English number word ("dwie sztuki", "two fans") or a multiplier with a part noun ("2x
 * zasilacz"). Spec-ish tokens are not counts: "2x8GB" RAM kits, "x16" PCIe lanes, "2x HDMI", "2x
 * 8-pin", "4x SATA", "1920x1080", "3x 140mm". Whether the price is per piece ("cena za sztukę",
 * "zł/szt", "na sztuki", "posiadam 10 sztuk") is checked first, because it makes the count 1 no
 * matter which number the title carries.
 *
 * `reconcileQuantity` layers the deterministic rule on top of Jev's answer (see its doc comment).
 */

// ---------------------------------------------------------------------------
// Text normalisation

/** Lowercase, unify the characters sellers actually use, collapse whitespace. */
export function normalizeLotText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/[\u00d7\u2715\u2716]/g, "x")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Vocabulary

/** "N szt", "2szt.", "4sztuki", "10 sztuk", "1 sztukę", "5 pcs". */
const UNIT_WORD = String.raw`szt(?:\.|uk\w*|(?![a-z]))|pcs?(?![a-z])|st(?![a-z])`;

/** Adjectives that may sit between a multiplier and its noun ("2x nowy zasilacz"). */
const ADJECTIVE = String.raw`nowy|nowa|nowe|nowych|nowych|używany|uzywany|używane|uzywane|sprawny|sprawne|oryginalny|oryginalne|originał|czarny|czarne|biały|bialy|białe|biale|oem`;

/** Kit words that turn the following number into a unit count: "komplet 4", "zestaw 100", "3-pack". */
const KIT_WORD = String.raw`komplet|kpl\.?|zestaw|zestawik|pakiet|paczka|pack|pak|set`;

/** A letter that continues a word, including Polish diacritics (a noun match must end here). */
const NOT_LETTER = String.raw`(?![a-z\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c])`;

/**
 * Part nouns, only in the forms a count uses: nominative/accusative/genitive plural, or the
 * singular after "1". Instrumental/locative forms ("z 2 wentylatorami", "na 3 dyskach") describe a
 * single item rather than a lot, so they are absent on purpose.
 */
const PART_NOUNS = [
  // fans / cooling
  "wentylatory", "wentylatorów", "wentylatorow", "wentylator", "wentylatorki", "wentylatorków",
  "wiatraki", "wiatraków", "wiatrak",
  "radiatory", "radiatorów", "radiator", "chłodnice", "chlodnice", "chłodnic", "chlodnic",
  "chłodzeń", "chlodzen", "chłodzenie", "chlodzenie", "pompka", "pompki", "bloki", "blok",
  // storage
  // No bare "ssd"/"hdd": in a case or enclosure listing ("8x HDD, 2x SSD") they are bays.
  "dyski", "dysków", "dyskow", "dysk", "napędy", "napedy", "napęd", "naped",
  // power
  "zasilacze", "zasilaczy", "zasilacz", "ładowarki", "ladowarki", "ładowarek", "ladowarek",
  "ładowarka", "ladowarka", "upsy", "upsów", "ups",
  // compute
  "procesory", "procesorów", "procesorow", "procesor", "karty", "kart", "karta",
  "płyty", "płyt", "plyty", "plyt", "płyta", "plyta", "mobo", "kości", "kosci", "kość", "kosc",
  "moduły", "modułów", "modulow", "moduł", "modul", "pamięci", "pamieci", "pamięć", "pamiec",
  // cases / accessories / cables
  "obudowy", "obudów", "obudow", "obudowa", "klawiatury", "klawiatur", "klawiatura",
  "kable", "kabli", "kabel", "przewody", "przewodów", "przewodow", "przewód", "przewod",
  "adaptery", "adapterów", "adapter", "przejściówki", "przejsciowki", "przejściówek",
  "kontrolery", "kontrolerów", "kontroler", "sanki", "sanek", "śruby", "sruba", "śrub", "srub",
  "opaski", "opasek", "podkładki", "podkladek",
];
const PART_NOUN_ALT = [...PART_NOUNS].sort((a, b) => b.length - a.length).join("|");

/** Polish number words that act as a count. "kilka"/"parę" are missing on purpose: they are vague. */
const PL_NUMBERS: Record<string, number> = {
  dwa: 2, dwie: 2, "dwóch": 2, dwoch: 2, dwoje: 2,
  trzy: 3, trzech: 3, troje: 3,
  cztery: 4, czterech: 4, czworo: 4,
  "pięć": 5, piec: 5, "pięciu": 5, pieciu: 5,
  "sześć": 6, szesc: 6, "sześciu": 6, szesciu: 6,
  siedem: 7, siedmiu: 7,
  osiem: 8, osmiu: 8, "ośmiu": 8,
  "dziewięć": 9, dziewiec: 9, "dziewięciu": 9,
  "dziesięć": 10, dziesiec: 10, "dziesięciu": 10,
  "jedenaście": 11, jedenascie: 11,
  "dwanaście": 12, dwanascie: 12,
  "trzynaście": 13, trzynascie: 13,
  "czternaście": 14, czternascie: 14,
  "piętnaście": 15, pietnascie: 15,
  "szesnaście": 16, szesnascie: 16,
  "para": 2, "parę": 2, pare: 2,
};
const PL_NUMBER_ALT = Object.keys(PL_NUMBERS).sort((a, b) => b.length - a.length).join("|");

// No "ten": it is the Polish demonstrative ("ten zasilacz") and would turn every listing into 10.
const EN_NUMBERS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, twelve: 12, pair: 2,
};
const EN_NUMBER_ALT = Object.keys(EN_NUMBERS).sort((a, b) => b.length - a.length).join("|");

// ---------------------------------------------------------------------------
// Signals

/**
 * - `unit_word` — "3 szt", "2sztuki", "10 sztuk" (the strongest signal there is)
 * - `kit_word`  — "komplet 4", "zestaw 100", "3-pack", "pack of 4"
 * - `counter`   — "2x zasilacz", "4 x dysk"
 * - `plural`    — "3 wentylatory", "2 dyski" (a count, but also how fans on a card are described)
 * - `word`      — "dwie sztuki", "trzy procesory", "two fans"
 */
export type LotSignalKind = "unit_word" | "kit_word" | "counter" | "plural" | "word";

export type LotHit = {
  count: number;
  kind: LotSignalKind;
  confidence: number;
  /** Text around the match, for the audit trail. */
  evidence: string;
  /** Offset of the match in the normalised text, so the window check can look around it. */
  index: number;
  /** A per-piece or stock phrase covers this hit, so it does not describe the lot. */
  suppressed: boolean;
};

export type LotCount = {
  /** Units one price buys: 1 when the text says "per piece", > 1 when it states a lot, else 1. */
  count: number;
  /** 0 when nothing was found; ≥ 0.6 only for an explicit title statement. */
  confidence: number;
  /** The text fragment the count came from, or null. Reported for audits and review. */
  evidence: string | null;
  /** Where the evidence came from. */
  source: "title" | "description" | null;
  /** The text explicitly prices a single piece ("cena za sztukę", "zł/szt", "na sztuki"). */
  perPiece: boolean;
  /** The count is a stock level ("posiadam 10 sztuk"), so the price buys one. */
  stockOnly: boolean;
  /** Every count-looking hit before arbitration (exposed for tests and analysis). */
  hits: LotHit[];
};

export type ExtractOptions = {
  /** Subcategory slug; only used to keep fan counts on a card or case out of the lot count. */
  subcat?: string | null;
  /** Price always covers the whole lot (RAM): the count is 1 by definition. */
  lotPriced?: boolean;
};

/** Confidence per signal, before the source discount. */
const SIGNAL_CONFIDENCE: Record<LotSignalKind, number> = {
  unit_word: 0.95,
  kit_word: 0.9,
  counter: 0.85,
  word: 0.8,
  plural: 0.7,
};

/** A description is seller boilerplate far more often than a title is. */
const DESCRIPTION_DISCOUNT = 0.55;

// ---------------------------------------------------------------------------
// Negative phrases

/** "cena za sztukę", "zł/szt", "na sztuki", "5 zł za szt", "per piece". */
const PER_PIECE_RES = [
  /(?:^|[\s(])za\s*(?:1\s*)?(?:jedn\w*\s*)?szt(?:uk\w*|\.|(?![a-z]))/,
  /\/\s*szt(?:uk\w*|\.|(?![a-z]))/,
  /\bcena\s*za\s*(?:1|jedn\w*)\s*szt/,
  /\b1\s*szt(?:uk\w*|\.|(?![a-z]))/,
  /\bna\s+sztuki\b/,
  /\b(?:per\s+(?:piece|unit)|each|apiece)\b/,
  /\bw\s+parach\b/,
  /\bcena\s+za\s+(?:jedną|jedna|sztukę|sztuke|szt)\b/,
];

/** "posiadam 10 sztuk", "mam jeszcze 5", "dostępne 20 szt", "posiadam ok 50 sztuk" — stock, not the lot. */
const STOCK_RES = [
  /\b(?:posiadam|posiadamy|mam|mamy|dostępn\w*|dostepn\w*|na\s+stanie|w\s+magazynie)\s*(?:jeszcze\s*|około\s*|okolo\s*|ok\.?\s*|ponad\s*|jakieś\s*|jakies\s*)?\d/,
];

/** "mam do sprzedania 4 dyski" is a lot, so that phrasing must not read as stock. */
const LOT_FRAMING_RE = /\b(?:do\s+sprzedania|na\s+sprzedaż|na\s+sprzedaz|sprzedam)\b/;

/** Vague quantities: a count word with no number buys one unit at an unknown price. */
const VAGUE_RE = /\b(?:kilka|kilkanaście|kilkanascie|kilkadziesiąt|kilkadziesiat|wiele|dużo|duzo|sporo|parę|pare)\s+(?:szt|sztuk|sztuki)/;

// ---------------------------------------------------------------------------
// Extraction

/** What follows "x": ports, sizes, bus widths — never a lot count. */
const SPEC_AFTER_X =
  /^\s*(?:\d|gb|mb|tb|ghz|mhz|mm|cm|pin|piny|pinów|hdmi|dp\b|displayport|dvi|vga|usb|type-?c|rj45|lan\b|jack|audio|sata|m\.2|nvme|pcie|pci-?e|pci\b|thunderbolt|argb|rgb|slot|ddr\d?|so-?dimm|dimm|channels?|lanes?|cores?|rdze\w*|wąt\w*|watk\w*)/;

/** "pcie x16", "pci-e 3.0 x4", "pci express x16", "lane x8": what follows is a bus width. */
const PCIE_BEFORE = /(?:pcie|pci-?e|pci\s*express|express|lane[s]?|sloti?|gniazd\w*)\s*x?\s*$/;

/**
 * A number glued to letters is part of a model or part number, not a count:
 * "LA90PM130 ładowarka", "i5 dysk", "LiFePO4 ups", "DDR5 płyta", "RJ45 zasilacz", "WS378", "k11",
 * "FW8002/05", "M.2 szt". "x" is the one exception ("x2 sztuki", "X5 sztuk").
 */
function insideModelToken(text: string, numAt: number, afterUnitWord = false, explicitCount = false): boolean {
  if (numAt <= 0) return false;
  const prev = text[numAt - 1]!;
  if (prev === "x") {
    // A standalone multiplier ("x2 sztuki", "X5 sztuk") is fine; "MX500" and "RX580" are models.
    return numAt >= 2 && !/[\s(:,]/.test(text[numAt - 2]!);
  }
  if (/[a-z\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c]/i.test(prev)) return true;
  if (/[\d.,\/-]/.test(prev)) {
    // "szt.8": the separator belongs to the count word itself. "m.2", "5,5", "CA-10", "8002/05":
    // a model number or a decimal.
    if (afterUnitWord && (prev === "." || prev === ",")) return false;
    // "650/4 sztuki": an explicit count word overrides the "8002/05 looks like a part number" rule.
    if (explicitCount && /[\/]/.test(prev)) return false;
    return numAt >= 2 && /\S/.test(text[numAt - 2]!);
  }
  return false;
}

/**
 * Guards run on a de-accented copy of the text before the number, so one pattern covers both
 * "obsługuje"/"obsluguje" and "podłączyć"/"podlaczyć".
 */
export function deaccent(text: string): string {
  return text.replace(/[ąàáä]/g, "a").replace(/[ćč]/g, "c").replace(/[ęèéë]/g, "e").replace(/ł/g, "l")
    .replace(/[ńñ]/g, "n").replace(/[óöò]/g, "o").replace(/[śš]/g, "s").replace(/[źżž]/g, "z").replace(/[üú]/g, "u");
}

/** "obudowa na 2 dyski", "można podłączyć 8 dysków", "do 4 kart": a capacity, not a lot. */
const SPEC_BEFORE =
  /(?:\bna|\bdo|\bdla|\bpod|\bmaks|\bmax|maksymalnie|obslug\w*|podlacz\w*|podlaczenie|wspiera|wsparcie)\s*$/;

/** A number directly followed by a size or a unit is a spec: "zestaw 360mm", "zestaw 8 x 4.8 Ghz". */
const SIZE_AFTER = /^\s*(?:mm|cm|gb|mb|tb|gib|kg|g\b|mhz|ghz|hz|dba|rpm|ml|w\b|v\b|a\b|zł|pln|%|pin|piny|bay|cal\w*|s\b|x\s*\d)/;

/**
 * A bare plural ("3 wentylatory") only counts when the number is in a counting position: at the
 * start of the text, after punctuation, or after a framing word. "Galaxy Fold 3 Obudowa" or
 * "supply eco 2 zasilacz" name a model, they do not sell three of anything.
 */
const FRAME_BEFORE =
  /(?:^|[(,:;|\/-]|sprzedam|sprzedaje|mam|mamy|posiadam|posiadamy|zestaw|zestawie|komplet|pakiet|nowe|nowy|nowa|uzywane|sprawne|testowane|tanio|oraz|plus|razem|szt|kpl|x)$/i;

function evidenceAt(text: string, index: number, length: number): string {
  return text.slice(Math.max(0, index - 14), Math.min(text.length, index + length + 14)).trim();
}

const LOT_UNIT_WORD_RE = new RegExp(String.raw`(?<![\d.,])(\d{1,4})\s*(?:x\s*)?(?:${UNIT_WORD})`, "g");
const LOT_KIT_WORD_RE = new RegExp(String.raw`(?:${KIT_WORD})\s*(?:po\s*|na\s*|of\s*)?(\d{1,4})(?![\d])`, "g");
const LOT_FOLLOWED_BY_UNIT_RE = new RegExp(String.raw`^\s*(?:${UNIT_WORD})`);
const LOT_PACK_RE = new RegExp(String.raw`(?<![\d.,])(\d{1,3})\s*-?\s*(?:pack|pak)(?![a-z])`, "g");
const LOT_UNIT_BACKWARDS_RE = new RegExp(String.raw`(?<![a-z])(?:szt\.?|sztuk\w*|pcs)\s*[:.]?\s*(\d{1,4})(?![\d])`, "g");
const LOT_MULTIPLIER_RE = new RegExp(String.raw`(?<![\d.,])(\d{1,3})\s*x\s*(?:of\s+)?(?:(?:${ADJECTIVE})\s+)?(?:${PART_NOUN_ALT})${NOT_LETTER}`, "g");
const LOT_PLURAL_RE = new RegExp(String.raw`(?<![\d.,])(\d{1,3})\s+(?:${PART_NOUN_ALT})${NOT_LETTER}`, "g");
const LOT_PL_WORD_RE = new RegExp(String.raw`(?<![a-z\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c])(${PL_NUMBER_ALT})\s+(?:razy\s+)?(?:[a-z0-9\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c][\w\u0105\u0107\u0119\u0142\u0144\u00f3\u015b\u017a\u017c-]*\s+){0,2}(?:${UNIT_WORD}|${PART_NOUN_ALT})${NOT_LETTER}`, "g");
const LOT_EN_WORD_RE = new RegExp(String.raw`(?<![a-z])(?:${EN_NUMBER_ALT})\s+(?:${UNIT_WORD}|${PART_NOUN_ALT})${NOT_LETTER}`, "g");

/** All count-looking hits in one piece of raw text. */
export function findLotHits(raw: string, preNormalized?: string): LotHit[] {
  const text = preNormalized ?? normalizeLotText(raw);
  const hits: LotHit[] = [];
  const numbers = (m: RegExpExecArray) => m.index + Math.max(0, m[0].search(/\d/));
  const push = (m: RegExpExecArray, kind: LotSignalKind, count: number, numAt = m.index, afterUnitWord = false) => {
    // Up to four digits are read ("Zestaw 1000 sztuk"); the result is clamped to MAX_LOT_COUNT.
    if (!Number.isFinite(count) || count < 2 || count > MAX_HIT_COUNT) return;
    // A bare plural is a weaker reading of the number: past 100 such a number is a part number
    // ("545 moduł zasilacz") far more often than a lot size. Only explicit count words go higher.
    if ((kind === "plural" || kind === "counter" || kind === "word") && count > MAX_BARE_COUNT) return;
    const explicit = kind === "unit_word" || kind === "kit_word";
    if (insideModelToken(text, numAt, afterUnitWord, explicit)) return;
    const before = deaccent(text.slice(Math.max(0, numAt - 24), numAt).trimEnd());
    if (SPEC_BEFORE.test(before)) return;
    const digits = String(count).length;
    if (SIZE_AFTER.test(text.slice(numAt + digits))) return;
    // Only an explicit count word or a multiplier may stand next to an arbitrary word; a bare
    // plural has to be in a counting position.
    if ((kind === "plural" || kind === "counter") && before !== "" && !FRAME_BEFORE.test(before)) return;
    hits.push({ count, kind, confidence: SIGNAL_CONFIDENCE[kind], evidence: evidenceAt(text, m.index, m[0].length), index: m.index, suppressed: false });
  };

  // 1. "N szt" / "N sztuk" / "N sztuki" / "5 pcs"
  for (const m of text.matchAll(LOT_UNIT_WORD_RE)) {
    push(m, "unit_word", Number(m[1]));
  }

  // 2. "komplet 4", "zestaw 100 sztuk", "pakiet 6", "3-pack", "pack of 4"
  for (const m of text.matchAll(LOT_KIT_WORD_RE)) {
    const numAt = numbers(m);
    // "Zestaw 775 płyta główna" is a socket, not 775 motherboards: without a count word right
    // after it, a kit number is only believable up to MAX_BARE_COUNT.
    const followedByCountWord = LOT_FOLLOWED_BY_UNIT_RE.test(text.slice(numAt + String(Number(m[1])).length));
    if (Number(m[1]) > MAX_BARE_COUNT && !followedByCountWord) continue;
    push(m, "kit_word", Number(m[1]), numAt);
  }
  for (const m of text.matchAll(LOT_PACK_RE)) {
    push(m, "kit_word", Number(m[1]));
  }
  // The same statement backwards: "szt 7", "Szt 6", "sztuk 2", "szt.8". Sellers write it both ways,
  // and the number is still just as explicit.
  for (const m of text.matchAll(LOT_UNIT_BACKWARDS_RE)) {
    const numAt = numbers(m);
    // "14 szt 8,8 kg": the number after a unit word is a weight, not a count.
    if (/^[.,]\d/.test(text.slice(numAt + String(Number(m[1])).length))) continue;
    push(m, "unit_word", Number(m[1]), numAt, true);
  }

  // 3. "2x zasilacz", "4 x dysk", "3x wentylatory", "2x nowy zasilacz": a multiplier in front of
  //    a part noun, at most one adjective in between.
  for (const m of text.matchAll(LOT_MULTIPLIER_RE)) {
    if (SPEC_AFTER_X.test(text.slice(m.index + m[0].length))) continue;
    if (PCIE_BEFORE.test(text.slice(Math.max(0, m.index - 16), m.index))) continue;
    push(m, "counter", Number(m[1]));
  }

  // 4. "3 wentylatory", "2 dyski", "7 procesorów": a number in front of a part noun.
  for (const m of text.matchAll(LOT_PLURAL_RE)) {
    if (PCIE_BEFORE.test(text.slice(Math.max(0, m.index - 16), m.index))) continue;
    push(m, "plural", Number(m[1]));
  }

  // 5. Polish and English number words: "dwie sztuki", "trzy procesory", "two fans", "dwa razy
  //    dysk", "dwa 140-milimetrowe wentylatory" (an adjective or two may sit in between).
  for (const m of text.matchAll(LOT_PL_WORD_RE)) {
    push(m, "word", PL_NUMBERS[m[1]!] ?? 0);
  }
  for (const m of text.matchAll(LOT_EN_WORD_RE)) {
    const word = /^[a-z]+/.exec(m[0])![0];
    push(m, "word", EN_NUMBERS[word] ?? 0);
  }

  return hits;
}

/**
 * Fan counts on a card or a case ("RTX 3070 3 wentylatory") describe the item, not a lot, so a bare
 * fan plural never counts as units outside the cooling subcategory.
 */
function isFanSpec(hit: LotHit, subcat: string | null | undefined): boolean {
  if (hit.kind === "unit_word" || hit.kind === "kit_word") return false;
  if (subcat === "cooling") return false;
  return /wentylator|wiatrak|\bfans?\b/.test(hit.evidence);
}

/** Mark hits covered by a "per piece" or stock phrase; those do not describe the lot. */
function markSuppressed(hits: LotHit[], normalized: string): LotHit[] {
  return hits.map((h) => {
    const window = normalized.slice(Math.max(0, h.index - 45), h.index + 45);
    const perPiece = PER_PIECE_RES.some((re) => re.test(window));
    const stock = !LOT_FRAMING_RE.test(window) && STOCK_RES.some((re) => re.test(window));
    return { ...h, suppressed: perPiece || stock };
  });
}

const EMPTY: LotCount = {
  count: 1,
  confidence: 0,
  evidence: null,
  source: null,
  perPiece: false,
  stockOnly: false,
  hits: [],
};

/**
 * The number of identical units one price buys, read from the title (strong) and the description
 * (weak). Returns 1 with `evidence: null` when the text states no count at all.
 */
export function extractLotCount(text: { title?: string | null; description?: string | null }, opts: ExtractOptions = {}): LotCount {
  const title = text.title ?? "";
  const description = text.description ?? "";
  if (opts.lotPriced) return { ...EMPTY, count: 1, confidence: 1 };

  const normTitle = normalizeLotText(title);
  const normDescription = normalizeLotText(description);

  const titleHits = markSuppressed(findLotHits(title, normTitle).filter((h) => !isFanSpec(h, opts.subcat)), normTitle);
  const descriptionHits = markSuppressed(findLotHits(description, normDescription).filter((h) => !isFanSpec(h, opts.subcat)), normDescription);
  const hits = [...titleHits, ...descriptionHits];

  // 1. The title prices a single piece: whatever number it also carries does not describe the lot.
  if (PER_PIECE_RES.some((re) => re.test(normTitle))) {
    return { ...EMPTY, confidence: 0.9, evidence: firstEvidence(PER_PIECE_RES, normTitle), source: "title", perPiece: true, hits };
  }

  // 2. The title says how many the seller has in stock, not what the price buys.
  const titleUsable = titleHits.filter((h) => !h.suppressed);
  if (!titleUsable.length && titleHits.length && STOCK_RES.some((re) => re.test(normTitle)) && !LOT_FRAMING_RE.test(normTitle)) {
    return { ...EMPTY, confidence: 0.8, evidence: titleHits[0]!.evidence, source: "title", stockOnly: true, hits };
  }

  // 3. A title count wins over everything else.
  const fromTitle = pick(titleUsable);
  if (fromTitle) {
    return { ...EMPTY, count: Math.min(fromTitle.count, MAX_LOT_COUNT), confidence: fromTitle.confidence, evidence: fromTitle.evidence, source: "title", hits };
  }

  // 4. The description is weaker evidence, but it can still fill an unstated count.
  if (PER_PIECE_RES.some((re) => re.test(normDescription))) {
    return { ...EMPTY, confidence: 0.6, evidence: firstEvidence(PER_PIECE_RES, normDescription), source: "description", perPiece: true, hits };
  }
  // A description count only counts when it is an explicit count word about the item the title
  // names: descriptions are full of accessory counts ("z 8 końcówkami", "3 wyjścia HDMI") and of
  // item specs ("dwa wentylatory" inside one AIO cooler) that are not lots.
  const fromDescription = pick(
    descriptionHits.filter(
      (h) => !h.suppressed && (h.kind === "unit_word" || h.kind === "kit_word") && evidenceNamesTitle(normTitle, h.evidence),
    ),
  );
  if (fromDescription) {
    return {
      ...EMPTY,
      count: Math.min(fromDescription.count, MAX_LOT_COUNT),
      confidence: Number((fromDescription.confidence * DESCRIPTION_DISCOUNT).toFixed(3)),
      evidence: fromDescription.evidence,
      source: "description",
      hits,
    };
  }

  if (VAGUE_RE.test(`${normTitle} ${normDescription}`)) {
    return { ...EMPTY, confidence: 0.3, evidence: "vague quantity", source: "title", stockOnly: true, hits };
  }
  return { ...EMPTY, hits };
}

function firstEvidence(res: RegExp[], text: string): string | null {
  for (const re of res) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
}

/**
 * Does a description count talk about the item the title names? "do sprzedania 27 sztuk zasilaczy"
 * under "Zasilacz Micro USB" does; "8 końcówek (8 sztuk)" or "3 wyjścia HDMI" under a single power
 * supply does not, and dividing that price by eight would be the same error as not dividing a lot.
 */
export function evidenceNamesTitle(title: string, evidence: string): boolean {
  const words = deaccent(normalizeLotText(evidence)).split(/[^a-z0-9]+/);
  const items = words.filter((w) => w.length >= 4 && PART_NOUNS.some((p) => p === w || sharesStem(w, p)));
  if (!items.length) return false;
  const titleWords = deaccent(normalizeLotText(title)).split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  return items.some((w) => titleWords.some((t) => sharesStem(w, t)));
}

/** "zasilacz"/"zasilaczy", "pamięć"/"pamięci": a shared stem of four characters is enough. */
function sharesStem(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length, 4);
  return n >= 4 && a.slice(0, n) === b.slice(0, n);
}

/**
 * One count out of several mentions. The strongest signal wins; among equals the most frequent
 * value wins, then the smaller one (a seller who writes "2 szt" and "3 szt" is selling two).
 */
function pick(hits: LotHit[]): LotHit | null {
  if (!hits.length) return null;
  const top = Math.max(...hits.map((h) => h.confidence));
  const best = hits.filter((h) => h.confidence === top);
  const byCount = new Map<number, number>();
  for (const h of best) byCount.set(h.count, (byCount.get(h.count) ?? 0) + 1);
  let winner = best[0]!;
  let winN = -1;
  for (const [count, n] of byCount) {
    if (n > winN || (n === winN && count < winner.count)) {
      winner = best.find((h) => h.count === count)!;
      winN = n;
    }
  }
  return winner;
}

// ---------------------------------------------------------------------------
// Arbitration against Jev's answer

export type ReconcileReason =
  | "unchanged"
  | "lot_priced"
  | "per_piece"
  | "stock_only"
  | "title_count"
  | "description_count"
  | "description_hint"
  | "jev_kept"
  | "jev_reset_no_evidence";

export type ReconcileInput = {
  /** Jev's answer already mapped to units (1..10), or null when it answered nothing. */
  jevQuantity: number | null;
  title?: string | null;
  description?: string | null;
  subcat?: string | null;
  lotPriced?: boolean;
};

export type ReconcileResult = {
  quantity: number | null;
  changed: boolean;
  reason: ReconcileReason;
  lot: LotCount;
};

export const MAX_LOT_COUNT = 999;

/** Largest number the scanner will even look at; anything above this is a part number. */
const MAX_HIT_COUNT = 9999;

/** A number without a count word is only believed up to this size (see `findLotHits`). */
export const MAX_BARE_COUNT = 100;

/**
 * Deterministic rule on top of Jev's quantity answer.
 *
 *  - lot-priced subcategories (RAM) never divide: the total-capacity attribute covers the kit.
 *  - an explicit per-piece phrase ("cena za sztukę") makes the price one unit, whatever the number.
 *  - a count the title states always wins, including over Jev's 1 and over a different Jev number.
 *  - a description-only count fills in a missing/1 answer but never overrides Jev's > 1.
 *  - no count anywhere + Jev > 1 → 1: that is the model-number hallucination ("2 MX400" → 2 units).
 *  - no text to look at → keep Jev's answer untouched (the pure answer→label mapping).
 */
export function reconcileQuantity(input: ReconcileInput): ReconcileResult {
  const jev = input.jevQuantity;
  const keep = (quantity: number | null, reason: ReconcileReason, lot: LotCount): ReconcileResult => ({
    quantity,
    changed: quantity !== jev,
    reason,
    lot,
  });

  if (input.lotPriced) {
    const q = jev !== null && jev <= 1 ? jev : 1;
    return keep(jev === null ? null : q, "lot_priced", { ...EMPTY, count: 1, confidence: 1 });
  }

  // No text: nothing to reconcile against, so leave the mapping alone.
  if (input.title === undefined && input.description === undefined) return keep(jev, "unchanged", EMPTY);

  const lot = extractLotCount(
    { title: input.title, description: input.description },
    { subcat: input.subcat, lotPriced: input.lotPriced },
  );

  if (lot.perPiece) return keep(1, "per_piece", lot);
  if (lot.stockOnly) return keep(1, "stock_only", lot);

  if (lot.count >= 2 && lot.source === "title") return keep(Math.min(lot.count, MAX_LOT_COUNT), "title_count", lot);
  if (lot.count >= 2 && lot.source === "description") {
    // Descriptions mention accessory and spec counts ("z 8 końcówkami", "dwa wentylatory" inside
    // one AIO cooler) far too often to divide a price on their own: they can confirm Jev's > 1,
    // never invent one.
    return keep(jev, jev !== null && jev > 1 ? "jev_kept" : "description_hint", lot);
  }

  if (jev !== null && jev > 1) return keep(1, "jev_reset_no_evidence", lot);
  return keep(jev, "unchanged", lot);
}
