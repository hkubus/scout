import "./support/env";
import { afterEach, describe, mock, test } from "node:test";
import { expect } from "./support/expect";
import { eq } from "drizzle-orm";
import { SUBCAT_BY_SLUG, catalogChangedAt, catalogVersion, openDb, readEpoch, schema } from "../../server/pcparts";
import {
  CATALOG_SETTLE_MS,
  MODEL_DESC_LIMIT,
  RepostIndex,
  buildStateText,
  classifyListing,
  classifyPending,
  EPOCH_EVERY_CLASSIFICATIONS,
  cleanDescription,
  commonQuestions,
  interpret,
  isCatalogStale,
  olxStateGroup,
  partitionReposts,
  pendingListings,
  photoRetryKeys,
  productQuestion,
  priceCompatible,
  repostIndex,
  repostKey,
  reuseSource,
  setDecideFn,
  spentToday,
} from "../../server/pcparts/classify";
import {
  JevError,
  backoffMs,
  decide,
  errorMessage,
  parseRetryAfter,
  readScoreArgmax,
  validateDecisions,
  type Answer,
  type DecisionsResponse,
  type Question,
} from "../../server/pcparts/jev";
import { imageSize, targetSize } from "../../server/pcparts/photos";
import { parsePrice, cleanDescription as cleanOlxDescription } from "../../server/pcparts/parse";

const gpu = SUBCAT_BY_SLUG.get("gpu")!;
const ram = SUBCAT_BY_SLUG.get("ram")!;

const choice = (c: string, conf: number): Answer => ({ type: "choice", choice: c, confidence: conf, probabilities: { [c]: conf } });
const noul = (p: number): Answer => ({ type: "noul", noul: p });
const score = (probs: number[]): Answer => ({
  type: "score",
  score: probs.reduce((a, p, i) => a + p * i, 0),
  probabilities: Object.fromEntries(probs.map((p, i) => [String(i), p])),
});

const base = {
  condition: choice("used_working", 0.95),
  not_sale: noul(0.02),
  bundle: noul(0.05),
  quantity: score([0.97, 0.03]),
  warranty: noul(0.8),
};

describe("interpret", () => {
  test("confident catalog match", () => {
    const i = interpret(gpu, { ...base, product: choice("rtx-3080-10gb", 0.98) }, 0.7);
    expect(i.productKey).toBe("gpu:rtx-3080-10gb");
    expect(i.condition).toBe("used_working");
    expect(i.quantity).toBe(1);
    expect(i.needsReview).toBe(false);
  });

  test("'none' needs review", () => {
    const i = interpret(gpu, { ...base, product: choice("none", 0.9) }, 0.7);
    expect(i.productKey).toBeNull();
    expect(i.productNote).toBe("none");
    expect(i.needsReview).toBe(true);
  });

  test("low confidence is fine when Jev agrees with an unambiguous title", () => {
    const i = interpret(gpu, { ...base, product: choice("rtx-5090", 0.3) }, 0.7, "rtx-5090");
    expect(i.productKey).toBe("gpu:rtx-5090");
    expect(i.productNote).toBe("title_match");
    expect(i.needsReview).toBe(false);
    expect(photoRetryKeys(gpu, i, 0.7)).not.toContain("product");
    // disagreement with the title still goes to review
    expect(interpret(gpu, { ...base, product: choice("rtx-4090", 0.3) }, 0.7, "rtx-5090").needsReview).toBe(true);
  });

  test("low confidence product needs review", () => {
    const i = interpret(gpu, { ...base, product: choice("rtx-3080-10gb", 0.5) }, 0.7);
    expect(i.productKey).toBe("gpu:rtx-3080-10gb");
    expect(i.productNote).toBe("low_conf");
    expect(i.needsReview).toBe(true);
  });

  test("not-a-sale listings are excluded, not queued for review", () => {
    const i = interpret(gpu, { ...base, not_sale: noul(0.9), product: choice("none", 0.9) }, 0.7);
    expect(i.needsReview).toBe(false);
  });

  test("refusals read as unanswered", () => {
    const i = interpret(gpu, { ...base, condition: { type: "refusal" }, product: { type: "refusal" } }, 0.7);
    expect(i.condition).toBeNull();
    expect(i.productNote).toBe("refusal");
    expect(i.needsReview).toBe(true);
  });

  test("attribute subcategory builds a product key", () => {
    const i = interpret(ram, { ...base, ram_gen: choice("ddr4", 0.99), ram_form: choice("dimm", 0.95), ram_total: choice("16gb", 0.9) }, 0.7);
    expect(i.productKey).toBe("ram:ddr4-dimm-16gb");
    expect(i.needsReview).toBe(false);
  });

  test("off-type items (UPS in power supplies) get <slug>:other, no review unless unsure", () => {
    const psu = SUBCAT_BY_SLUG.get("psu")!;
    const ups = { ...base, psu_kind: choice("other", 0.95), psu_watt: choice("unknown", 0.4), psu_cert: choice("unknown", 0.5) };
    const i = interpret(psu, ups, 0.7);
    expect(i.productKey).toBe("psu:other");
    expect(i.productNote).toBe("off_type");
    expect(i.productConf).toBe(0.95); // watt/cert answers are moot
    expect(i.needsReview).toBe(false);
    expect(interpret(psu, { ...ups, psu_kind: choice("other", 0.5) }, 0.7).needsReview).toBe(true);
  });

  test("off-type keys are excluded from stats even if a correction says otherwise", () => {
    const db = openDb(":memory:");
    const listing = (id: number) => ({
      id, url: `u${id}`, title: "t", description: "", categoryId: 2190, subcat: "psu", priceValue: 100, priceType: "price",
      params: "[]", photos: "[]", raw: "{}", contentHash: "h", changeHash: "c",
      firstSeenAt: "2026-11-01T00:00:00Z", lastSeenAt: "2026-11-01T00:00:00Z", status: "active",
    });
    db.insert(schema.listings).values([listing(1), listing(2)] as never).run();
    const cls = (listingId: number, productKey: string) => ({ listingId, model: "m", catalogVersion: "v", contentHash: "h", productKey });
    db.insert(schema.classifications).values([cls(1, "psu:other"), cls(2, "psu:atx-450_550w-unstated")]).run();
    db.insert(schema.corrections).values({ listingId: 1, productKey: "psu:other", exclude: false }).run();
    const rows = db.$client.query("SELECT id, excluded FROM listing_effective ORDER BY id").all();
    expect(rows).toEqual([{ id: 1, excluded: 1 }, { id: 2, excluded: 0 }]);
  });

  test("unknown attribute -> no product, review, and retried with photos", () => {
    const i = interpret(ram, { ...base, ram_gen: choice("ddr4", 0.99), ram_form: choice("dimm", 0.95), ram_total: choice("unknown", 0.9) }, 0.7);
    expect(i.productKey).toBeNull();
    expect(i.needsReview).toBe(true);
    expect(photoRetryKeys(ram, i, 0.7)).toEqual(["ram_total"]);
  });

  test("quantity uses most likely level", () => {
    expect(readScoreArgmax(score([0.1, 0.2, 0.7]))?.index).toBe(2);
    const i = interpret(gpu, { ...base, quantity: score([0.1, 0.8, 0.1]), product: choice("rtx-3070", 0.9) }, 0.7);
    expect(i.quantity).toBe(2);
  });

  // The unit count is a divisor on the price, so the title's own count arbitrates Jev's answer.
  describe("quantity vs the listing text", () => {
    const answers = (units: number) => {
      const i = Math.min(units, 10) - 1;
      const probs = Array.from({ length: 10 }, (_, k) => (k === i ? 0.97 : 0.03 / 9));
      return { ...base, quantity: score(probs), product: choice("rtx-3070", 0.9) };
    };

    test("a title lot overrides Jev's 1", () => {
      const i = interpret(gpu, answers(1), 0.7, null, { title: "Zestaw 100 sztuk RTX 3070" });
      expect(i.quantity).toBe(100);
    });

    test("a model number read as a count is reset to 1", () => {
      const i = interpret(gpu, answers(2), 0.7, null, { title: "Karta graficzna 2 MX400 64MB" });
      expect(i.quantity).toBe(1);
    });

    test("without the text the mapping is untouched (rescore of old rows)", () => {
      expect(interpret(gpu, answers(2), 0.7).quantity).toBe(2);
    });

    test("a per-piece price is one unit", () => {
      const i = interpret(gpu, answers(6), 0.7, null, { title: "Karty graficzne RTX 3070, 800 zł/szt" });
      expect(i.quantity).toBe(1);
    });

    test("RAM stays per-lot even when the title counts modules", () => {
      const ramAnswers = { ...base, ram_gen: choice("ddr4", 0.99), ram_form: choice("dimm", 0.95), ram_total: choice("16gb", 0.9) };
      delete (ramAnswers as Record<string, unknown>).quantity;
      const i = interpret(ram, ramAnswers as typeof base, 0.7, null, { title: "Pamięć RAM DDR4 16GB (2x8GB)" });
      expect(i.quantity).toBeNull();
    });
  });
});

describe("condition confidence", () => {
  test("is judged at group level: sealed vs open box split is still confidently 'new'", () => {
    const cond: Answer = { type: "choice", choice: "new_sealed", confidence: 0.55, probabilities: { new_sealed: 0.55, new_open: 0.4, used_working: 0.05 } };
    const i = interpret(gpu, { ...base, condition: cond, product: choice("rtx-3080-10gb", 0.98) }, 0.7);
    expect(i.conditionConf).toBeCloseTo(0.95);
    expect(i.needsReview).toBe(false);
    expect(photoRetryKeys(gpu, i, 0.7)).not.toContain("condition");
  });

  test("a real new/used split still needs review", () => {
    const cond: Answer = { type: "choice", choice: "new_open", confidence: 0.5, probabilities: { new_open: 0.5, used_working: 0.5 } };
    const i = interpret(gpu, { ...base, condition: cond, product: choice("rtx-3080-10gb", 0.98) }, 0.7);
    expect(i.needsReview).toBe(true);
  });
});

describe("question building", () => {
  test("lot-priced RAM is not divided by units; retro RAM still gets a product", () => {
    expect(commonQuestions(ram).quantity).toBeUndefined();
    expect(commonQuestions(gpu).quantity).toBeDefined();
    const i = interpret(ram, { ...base, quantity: undefined as never, ram_gen: choice("other", 0.99), ram_form: choice("dimm", 0.99), ram_total: choice("le_2gb", 0.99) }, 0.7);
    expect(i.productKey).toBe("ram:retro-dimm-le_2gb");
    expect(i.quantity).toBeNull();
  });

  test("not-a-sale names the subcategory so off-topic items get excluded", () => {
    const q = commonQuestions(SUBCAT_BY_SLUG.get("cpu")!).not_sale!;
    expect(q.instructions).toContain("Processors");
    expect(JSON.stringify(q.criteria)).toContain("does not belong");
  });

  test("product question always offers 'none'", () => {
    const q = productQuestion("gpu", [{ id: "rtx-3070", name: "NVIDIA GeForce RTX 3070" }]);
    expect(q.type).toBe("choice");
    expect(Object.keys((q as { criteria: Record<string, string> }).criteria)).toEqual(["rtx-3070", "none"]);
  });

  test("state text contains the essentials", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings)
      .values({
        id: 1, url: "u", title: "RTX 3070", description: "x".repeat(4000), categoryId: 2184, subcat: "gpu", priceValue: 1200,
        priceCurrency: "PLN", negotiable: true, params: JSON.stringify([{ name: "Stan", label: "Używane" }]), raw: "{}", contentHash: "a", changeHash: "b",
      })
      .run();
    const l = db.select().from(schema.listings).get()!;
    const t = buildStateText(l, gpu);
    expect(t).toContain("Title: RTX 3070");
    expect(t).toContain("1200 PLN (negotiable)");
    expect(t).toContain("Stan: Używane");
    expect(t.length).toBeLessThan(3500);
  });
});

describe("parsing", () => {
  test("price param", () => {
    const p = parsePrice({ id: 1, url: "", title: "", description: "", params: [{ key: "price", name: "Cena", type: "price", value: { value: 99.5, currency: "PLN", negotiable: true, type: "price", previous_value: 120 } }] });
    expect(p).toEqual({ value: 99.5, currency: "PLN", type: "price", negotiable: true, previous: 120 });
  });

  test("description HTML is cleaned", () => {
    expect(cleanOlxDescription("a<br />\nb &amp; c<br/><br/><br/><br/>d")).toBe("a\n\nb & c\n\nd");
  });
});

describe("photos", () => {
  test("target size respects Jev limits", () => {
    expect(targetSize(1448, 1086)).toEqual({ w: 1000, h: 750 });
    expect(targetSize(4000, 300)).toBeNull(); // would be < 280px on the short side
  });

  test("reads JPEG and PNG dimensions", () => {
    // signature, then the mandatory first chunk header (length 13 + "IHDR"), then w/h
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(imageSize(png)).toEqual({ w: 640, h: 480, format: "png" });
    // minimal JPEG: SOI, APP0 (len 4), SOF0 with h=300 w=400
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0]);
    expect(imageSize(jpg)).toEqual({ w: 400, h: 300, format: "jpeg" });
  });
});

describe("pending queue", () => {
  test("skips swaps, giveaways, unpriced and damaged ads, and OLX-param subcategories", () => {
    const db = openDb(":memory:");
    const row = (id: number, subcat: string, priceValue: number | null, priceType: string) => ({
      id, url: `u${id}`, title: `t${id}`, description: "", categoryId: SUBCAT_BY_SLUG.get(subcat)!.id, subcat,
      priceValue, priceType, params: "[]", photos: "[]", raw: "{}", contentHash: `h${id}`, changeHash: `c${id}`,
      firstSeenAt: "2026-11-01T00:00:00Z", lastSeenAt: "2026-11-01T00:00:00Z", lastSweepId: null, status: "active",
    });
    db.insert(schema.listings).values([
      row(1, "gpu", 1500, "price"),
      row(2, "gpu", 0, "exchange"),
      row(3, "gpu", null, "free"),
      row(4, "gpu", 1, "price"),
      row(5, "optical", 50, "price"),
      row(6, "ram", 120, "arranged"),
      { ...row(7, "gpu", 300, "price"), olxState: "damaged" },
    ] as never).run();
    expect(pendingListings(db).map((l) => l.id).sort()).toEqual([1, 6]);
  });

  test("loads every column the classifier uses but not the offer JSON", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings)
      .values({
        id: 1, url: "u1", title: "RTX 3080", description: "sprawna", categoryId: SUBCAT_BY_SLUG.get("gpu")!.id, subcat: "gpu",
        priceValue: 1500, priceType: "price", params: '[{"key":"state","value":"used"}]', photos: '[{"link":"p"}]', photoCount: 1,
        raw: JSON.stringify({ big: "x".repeat(10_000) }), contentHash: "h1", changeHash: "c1",
        firstSeenAt: "2026-11-01T00:00:00Z", lastSeenAt: "2026-11-01T00:00:00Z", lastSweepId: null, status: "active",
      } as never)
      .run();
    const [l] = pendingListings(db);
    const full = db.select().from(schema.listings).get()!;
    expect(l).toBeDefined();
    expect("raw" in l!).toBe(false);
    const { raw: _raw, ...rest } = full;
    expect(l).toEqual(rest);
  });
});

// ---------------------------------------------------------------------------
// Jev spend reduction: description trimming, repost reuse, photo-pass gating.

describe("description text sent to the model", () => {
  test("strips markup, emoji, contact details and boilerplate footers, keeps the product facts", () => {
    const raw = [
      "<b>Karta graficzna RTX 3080 10GB</b> 🔥🔥",
      "Stan: używana, sprawna ✅",
      "Wysyłka OLX",
      "Kontakt: 501 234 567",
      "https://allegro.pl/oferta/12345",
      "jan.kowalski@example.com",
      "Wysyłka OLX",
      "Stan: używana, sprawna ✅",
      "--------------------------------",
      "Odbiór osobisty w Warszawie",
      "Gwarancja do 2027, paragon",
    ].join("<br />");
    const clean = cleanDescription(raw);
    expect(clean).toContain("RTX 3080 10GB");
    expect(clean).toContain("Stan: używana, sprawna");
    expect(clean).toContain("Gwarancja do 2027, paragon"); // warranty is a label signal, keep it
    expect(clean).not.toContain("🔥");
    expect(clean).not.toContain("<b>");
    expect(clean).not.toContain("501 234 567");
    expect(clean).not.toContain("allegro.pl");
    expect(clean).not.toContain("example.com");
    expect(clean).not.toContain("Wysyłka OLX");
    // the repeated line survives once
    expect(clean.split("Stan: używana, sprawna").length - 1).toBe(1);
    expect(clean.length).toBeLessThan(raw.length);
  });

  test("collapses whitespace and caps very long descriptions", () => {
    expect(cleanDescription("a   b\t\tc\n\n\n\nd")).toBe("a b c\n\nd");
    const long = cleanDescription("x".repeat(5000));
    expect(long.length).toBeLessThanOrEqual(MODEL_DESC_LIMIT + 5);
    expect(long.endsWith("[…]")).toBe(true);
  });

  test("the prompt built from it is the same listing, just shorter", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings)
      .values({
        id: 1, url: "u", title: "RTX 3070", description: `${"opis ".repeat(800)}<br />Wysyłka OLX 🔥`, categoryId: 2184, subcat: "gpu",
        priceValue: 1200, priceCurrency: "PLN", params: "[]", raw: "{}", contentHash: "a", changeHash: "b",
      })
      .run();
    const l = db.select().from(schema.listings).get()!;
    const t = buildStateText(l, gpu);
    expect(t).toContain("Title: RTX 3070");
    expect(t).not.toContain("🔥");
    expect(t).not.toContain("Wysyłka OLX");
    // 3000 chars of description used to go out; the cap plus cleaning keeps it well under.
    expect(t.length).toBeLessThan(MODEL_DESC_LIMIT + 400);
  });
});

describe("repost fingerprint", () => {
  test("ignores what a repost changes: spacing, emoji, markup and the footer", () => {
    const a = repostKey("Karta graficzna RTX 3080 10GB", "Sprzedam kartę, stan bardzo dobry. Gwarancja 6 miesięcy.");
    const b = repostKey("KARTA GRAFICZNA  rtx  3080 10gb 🚀", "<p>Sprzedam kartę, stan bardzo dobry.</p><br />Wysyłka OLX<br />Gwarancja 6 miesięcy.");
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  test("differs for a different model, and is null for text too generic to be safe", () => {
    expect(repostKey("RTX 3080 10GB", "sprawna karta")).not.toBe(repostKey("RTX 3070", "sprawna karta"));
    expect(repostKey("RTX", "")).toBeNull();
  });

  test("price guard keeps reuse within a factor of two", () => {
    expect(priceCompatible(1000, 1200)).toBe(true);
    expect(priceCompatible(1000, 2100)).toBe(false);
    expect(priceCompatible(null, null)).toBe(true);
    expect(priceCompatible(1000, null)).toBe(false);
    expect(priceCompatible(0, 1000)).toBe(false);
  });
});

describe("repost reuse", () => {
  const row = (id: number, over: Record<string, unknown> = {}) => ({
    id, url: `u${id}`, title: "Karta graficzna RTX 3080 10GB", description: "Sprzedam, stan bardzo dobry, gwarancja 6 miesięcy.",
    categoryId: 2184, subcat: "gpu", priceValue: 1500, priceType: "price", params: "[]", photos: "[]", raw: "{}",
    contentHash: `h${id}`, changeHash: `c${id}`, firstSeenAt: "2026-11-01T00:00:00Z", lastSeenAt: "2026-11-01T00:00:00Z",
    photoCount: 0, status: "active", ...over,
  });

  test("the index finds a classified listing with the same text", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2, { priceValue: 1600 }), row(3, { title: "RTX 3070", description: "inna karta" })] as never).run();
    db.insert(schema.classifications).values([
      { listingId: 1, model: "m", catalogVersion: "v", contentHash: "h1", productKey: "gpu:rtx-3080-10gb", cost: 0.0001 },
    ] as never).run();
    const index = new RepostIndex(db);
    index.refresh();
    const listings = db.select().from(schema.listings).all();
    const byId = new Map(listings.map((l) => [l.id, l]));
    expect(reuseSource(index, byId.get(2)!)?.listingId).toBe(1);
    expect(reuseSource(index, byId.get(1)!)).toBeUndefined(); // never itself
    expect(reuseSource(index, byId.get(3)!)).toBeUndefined(); // different text
    // refresh is incremental: nothing new, nothing re-read
    expect(index.refresh()).toBe(0);
  });

  test("a repost at 3x the price is not reused", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2, { priceValue: 9000 })] as never).run();
    db.insert(schema.classifications).values([{ listingId: 1, model: "m", catalogVersion: "v", contentHash: "h1", productKey: "gpu:rtx-3080-10gb" }] as never).run();
    const index = new RepostIndex(db);
    index.refresh();
    expect(reuseSource(index, db.select().from(schema.listings).where(eq(schema.listings.id, 2)).get()!)).toBeUndefined();
  });

  test("partitionReposts sends one copy per text first, the rest wait for it", () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2), row(3), row(4, { title: "RTX 3070", description: "inna karta" })] as never).run();
    const index = new RepostIndex(db);
    const listings = db.select().from(schema.listings).all();
    // nothing classified yet: the first copy of each text is primary
    const split = partitionReposts(listings, index);
    expect(split.primary.map((l) => l.id)).toEqual([1, 4]);
    expect(split.deferred.map((l) => l.id)).toEqual([2, 3]);
    // once the first copy is classified the copies are deferred (they reuse it in phase two)
    db.insert(schema.classifications).values([{ listingId: 1, model: "m", catalogVersion: "v", contentHash: "h1", productKey: "gpu:rtx-3080-10gb" }] as never).run();
    index.refresh();
    const stillPending = listings.filter((l) => l.id !== 1);
    const after = partitionReposts(stillPending, index);
    expect(after.primary.map((l) => l.id)).toEqual([4]);
    expect(after.deferred.map((l) => l.id)).toEqual([2, 3]);
  });
});

describe("classifyListing / classifyPending with a stubbed Jev", () => {
  const answers: Record<string, Answer> = {
    condition: choice("used_working", 0.95),
    not_sale: noul(0.02),
    bundle: noul(0.05),
    quantity: score([0.97, 0.03]),
    warranty: noul(0.8),
    product: choice("rtx-3080-10gb", 0.98),
  };
  const response = (a: Record<string, Answer> = answers, cost = 0.0001): DecisionsResponse => ({
    id: "r", model: "typesafe/jev-1.14", answers: a, usage: { input_tokens: 1500, output_tokens: 20, cost },
  });

  const row = (id: number, over: Record<string, unknown> = {}) => ({
    id, url: `u${id}`, title: "Karta graficzna RTX 3080 10GB", description: "Sprzedam, stan bardzo dobry, gwarancja 6 miesięcy.",
    categoryId: 2184, subcat: "gpu", priceValue: 1500, priceType: "price", params: "[]", photos: "[]", raw: "{}",
    contentHash: `h${id}`, changeHash: `c${id}`, firstSeenAt: "2026-11-01T00:00:00Z", lastSeenAt: "2026-11-01T00:00:00Z",
    photoCount: 0, status: "active", ...over,
  });

  const stub = (handler: (n: number) => DecisionsResponse | Promise<DecisionsResponse>) => {
    const calls: { state: unknown; questions: Record<string, Question> }[] = [];
    setDecideFn(async (state, questions) => {
      calls.push({ state, questions });
      return handler(calls.length);
    });
    return calls;
  };

  afterEach(() => setDecideFn(null));

  test("classifies, records the call and its cost", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values(row(1) as never).run();
    const calls = stub(() => response());
    const r = await classifyListing(db, db.select().from(schema.listings).get()!);
    expect(calls).toHaveLength(1);
    expect(r).toEqual({ cost: 0.0001, usedPhotos: false, needsReview: false, reused: false });
    const c = db.select().from(schema.classifications).get()!;
    expect(c.productKey).toBe("gpu:rtx-3080-10gb");
    expect(c.isCurrent).toBe(true);
    const call = db.select().from(schema.jevCalls).get()!;
    expect(call.pass).toBe("text");
    expect(call.cost).toBe(0.0001);
    expect(call.ok).toBe(true);
  });

  test("a repost of an identical listing copies the classification instead of paying twice", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2, { priceValue: 1550 })] as never).run();
    const calls = stub(() => response());
    const result = await classifyPending(db, { concurrency: 1, costEstimateUsd: 0.0002 });
    expect(calls).toHaveLength(1); // one Jev call for two identical listings
    expect(result).toMatchObject({ processed: 2, reused: 1, failed: 0, cost: 0.0001 });
    const cls = db.select().from(schema.classifications).all().sort((a, b) => a.listingId - b.listingId);
    expect(cls.map((c) => c.productKey)).toEqual(["gpu:rtx-3080-10gb", "gpu:rtx-3080-10gb"]);
    expect(cls[1]!.cost).toBe(0);
    expect(JSON.parse(cls[1]!.answers)).toMatchObject({ reusedFrom: 1 });
    expect(JSON.parse(cls[1]!.answers).text.product.choice).toBe("rtx-3080-10gb"); // raw answers kept for rescore
    const reuseCalls = db.select().from(schema.jevCalls).all().filter((c) => c.pass === "reuse");
    expect(reuseCalls).toHaveLength(1);
    expect(reuseCalls[0]!.cost).toBe(0);
    // no extra spend: the daily budget is unchanged
    expect(spentToday(db)).toBeCloseTo(0.0001, 6);
  });

  test("stale-catalog repost duplicates are reclassified once and leave pendingListings instead of looping", async () => {
    const db = openDb(":memory:");
    const settledNow = catalogChangedAt() + CATALOG_SETTLE_MS + 60_000;
    const nowSpy = mock.method(Date, "now", () => settledNow);
    try {
      // Listing 1 is already sold (so not pending) with a stale catalog_version and unidentified product.
      // Listings 2 and 3 are active repost duplicates of listing 1 (also on the stale catalog_version).
      // Listings 4 (sold) and 5 (active) cover the low-confidence title_match case (needsReview=false, productConf < threshold).
      db.insert(schema.listings)
        .values([
          row(1, { status: "sold" }),
          row(2, { priceValue: 1550 }),
          row(3, { priceValue: 1600 }),
          row(4, { status: "sold", title: "Karta graficzna RTX 4070 Super 12GB", description: "Sprzedam, stan idealny, używana krótko." }),
          row(5, { title: "Karta graficzna RTX 4070 Super 12GB", description: "Sprzedam, stan idealny, używana krótko." }),
        ] as never)
        .run();
      db.insert(schema.classifications)
        .values([
          { listingId: 1, model: "m", catalogVersion: "stale-v0", contentHash: "h1", productKey: null, productConf: 0.9, productNote: "none", needsReview: true },
          { listingId: 2, model: "m", catalogVersion: "stale-v0", contentHash: "h2", productKey: null, productConf: 0.9, productNote: "none", needsReview: true },
          { listingId: 3, model: "m", catalogVersion: "stale-v0", contentHash: "h3", productKey: null, productConf: 0.9, productNote: "none", needsReview: true },
          { listingId: 4, model: "m", catalogVersion: "stale-v0", contentHash: "h4", productKey: "gpu:rtx-4070-super", productConf: 0.4, productNote: "title_match", needsReview: false },
          { listingId: 5, model: "m", catalogVersion: "stale-v0", contentHash: "h5", productKey: "gpu:rtx-4070-super", productConf: 0.4, productNote: "title_match", needsReview: false },
        ] as never)
        .run();

      // Simulate a long-lived process whose RepostIndex already cached the stale v0 entries before the catalog changed.
      const idx = repostIndex(db);
      const staleKey1 = repostKey("Karta graficzna RTX 3080 10GB", "Sprzedam, stan bardzo dobry, gwarancja 6 miesięcy.")!;
      idx.byKey.set(staleKey1, {
        classificationId: 1,
        listingId: 1,
        subcat: "gpu",
        priceValue: 1500,
        model: "m",
        catalogVersion: "stale-v0",
        usedPhotos: false,
        productKey: null,
        productConf: 0.9,
        productNote: "none",
        condition: "used_working",
        conditionConf: 0.95,
        notSaleProb: 0.02,
        bundleProb: 0.05,
        quantity: 1,
        quantityConf: 0.95,
        warrantyProb: 0.5,
        attrs: "{}",
        needsReview: true,
      });

      expect(pendingListings(db).map((l) => l.id).sort((a, b) => a - b)).toEqual([2, 3, 5]);

      // Even if Jev still answers "none", the new classification has the current catalogVersion and must leave pendingListings.
      const calls = stub(() => response({ ...answers, product: choice("none", 0.9) }));
      const first = await classifyPending(db, { concurrency: 1, costEstimateUsd: 0.0002 });
      expect(calls).toHaveLength(2); // one call for {2, 3} + one call for {5}; listing 3 reuses listing 2's fresh result
      expect(first).toMatchObject({ processed: 3, reused: 1, failed: 0 });

      const currentVer = catalogVersion();
      for (const id of [2, 3, 5]) {
        const cur = db
          .select()
          .from(schema.classifications)
          .all()
          .find((c) => c.listingId === id && c.isCurrent);
        expect(cur?.catalogVersion).toBe(currentVer);
      }

      expect(pendingListings(db)).toEqual([]);

      // Running classifyPending again is a no-op (no infinite reuse loop).
      const second = await classifyPending(db, { concurrency: 1, costEstimateUsd: 0.0002 });
      expect(second).toMatchObject({ processed: 0, reused: 0, failed: 0 });
      expect(calls).toHaveLength(2);
    } finally {
      nowSpy.mock.restore();
    }
  });

  test("isCatalogStale mirrors pendingListings catalog-staleness rules", () => {
    const baseSrc = { subcat: "gpu", catalogVersion: "old", productKey: null, productConf: 0.9, notSaleProb: 0.02, bundleProb: 0.05 };
    expect(isCatalogStale(baseSrc, "new")).toBe(true);
    expect(isCatalogStale({ ...baseSrc, catalogVersion: "new" }, "new")).toBe(false);
    expect(isCatalogStale({ ...baseSrc, subcat: "ram" }, "new")).toBe(false);
    expect(isCatalogStale({ ...baseSrc, productKey: "gpu:rtx-3080-10gb", productConf: 0.95 }, "new")).toBe(false);
    expect(isCatalogStale({ ...baseSrc, productKey: "gpu:rtx-3080-10gb", productConf: 0.5 }, "new")).toBe(true);
    expect(isCatalogStale({ ...baseSrc, notSaleProb: 0.9 }, "new")).toBe(false);
    expect(isCatalogStale({ ...baseSrc, bundleProb: 0.9 }, "new")).toBe(false);
  });

  test("the data epoch moves every EPOCH_EVERY_CLASSIFICATIONS listings and at the end of the batch", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values(Array.from({ length: 120 }, (_, i) => row(i + 1)) as never).run();
    stub(() => response());
    const before = readEpoch(db.$client).epoch;
    const result = await classifyPending(db, { concurrency: 3, reuse: false, dailyCapUsd: 10, costEstimateUsd: 0.0001 });
    expect(result.processed).toBe(120);
    expect(EPOCH_EVERY_CLASSIFICATIONS).toBe(50);
    expect(readEpoch(db.$client).epoch - before).toBe(3); // after 50, after 100, and the last 20
    // A batch that wrote nothing announces nothing.
    const idle = readEpoch(db.$client).epoch;
    await classifyPending(db, { concurrency: 1 });
    expect(readEpoch(db.$client).epoch).toBe(idle);
  });

  test("reuse can be switched off", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2)] as never).run();
    const calls = stub(() => response());
    const result = await classifyPending(db, { concurrency: 1, reuse: false, costEstimateUsd: 0.0002 });
    expect(calls).toHaveLength(2);
    expect(result.reused).toBe(0);
  });

  test("stores the unit count the title states, not the one Jev guessed", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings)
      .values([row(1, { title: "Zestaw 4 sztuki Karta graficzna RTX 3080 10GB" })] as never)
      .run();
    stub(() => response()); // Jev answers "1 unit"
    const r = await classifyListing(db, db.select().from(schema.listings).get()!);
    expect(r.reused).toBe(false);
    const c = db.select().from(schema.classifications).get()!;
    expect(c.quantity).toBe(4);
    // the raw answer is still stored as answered, so a later rescore can re-derive it
    expect(JSON.parse(c.answers).text.quantity.type).toBe("score");
    const eff = db.$client.query<{ unit_price: number; quantity: number }, [number]>("SELECT unit_price, quantity FROM listing_effective WHERE id = ?").get(1)!;
    expect(eff.quantity).toBe(4);
    expect(eff.unit_price).toBeCloseTo(375, 6); // 1500 / 4
  });

  test("the identical listing is classified even when the first copy fails", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1), row(2)] as never).run();
    const calls = stub((n) => {
      if (n === 1) throw new JevError("Jev 402: no credits", 402, false);
      return response();
    });
    const result = await classifyPending(db, { concurrency: 1, costEstimateUsd: 0.0002 });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ processed: 0, failed: 1, reused: 0, stoppedBy: "auth" });
  });

  test("nothing is sent when the text answers already exclude the listing from the stats", async () => {
    const db = openDb(":memory:");
    // a buying ad with weak condition: photos could sharpen it, but the label is thrown away anyway
    db.insert(schema.listings).values(row(1, { photoCount: 3, photos: JSON.stringify([{ link: "https://x/{width}x{height}", w: 1000, h: 750 }]) }) as never).run();
    const calls = stub(() => response({ ...answers, condition: choice("used_working", 0.4), not_sale: noul(0.93) }));
    await classifyListing(db, db.select().from(schema.listings).get()!, { photos: true });
    expect(calls).toHaveLength(1); // no photo pass
    expect(db.select().from(schema.classifications).get()!.usedPhotos).toBe(false);
  });

  test("concurrent workers cannot overshoot the daily cap together", async () => {
    const db = openDb(":memory:");
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, { title: `Karta RTX 3080 nr ${i + 1}`, contentHash: `h${i + 1}` }));
    db.insert(schema.listings).values(rows as never).run();
    // each call costs 0.0001; cap only allows two of them
    const calls = stub(() => response(answers, 0.0001));
    const result = await classifyPending(db, { concurrency: 4, dailyCapUsd: 0.00025, costEstimateUsd: 0.0001 });
    expect(calls.length).toBe(2);
    expect(result.stoppedBy).toBe("budget");
    expect(result.cost).toBeCloseTo(0.0002, 6);
    expect(spentToday(db)).toBeCloseTo(0.0002, 6);
  });

  test("an expensive call (photos) is accounted before the next one is dispatched", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values([row(1, { title: "RTX 3080 a" }), row(2, { title: "RTX 3080 b" })] as never).run();
    const calls = stub(() => response(answers, 0.0009)); // 9x the estimate
    const result = await classifyPending(db, { concurrency: 1, dailyCapUsd: 0.001, costEstimateUsd: 0.0001 });
    expect(calls.length).toBe(1);
    expect(result.stoppedBy).toBe("budget");
  });

  test("a failed call is retried by the client policy, not by spending a second call", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values(row(1) as never).run();
    const calls = stub(() => {
      throw new JevError("Jev 500: upstream", 500, true);
    });
    const result = await classifyPending(db, { concurrency: 1, costEstimateUsd: 0.0002 });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ processed: 0, failed: 1 });
    const failed = db.select().from(schema.jevCalls).get()!;
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe(500);
    expect(failed.error).toContain("Jev 500");
  });

  test("a partial answer set still produces a row instead of crashing", async () => {
    const db = openDb(":memory:");
    db.insert(schema.listings).values(row(1) as never).run();
    // the client drops answers it cannot use and keeps the rest (see validateDecisions)
    stub(() => ({ id: "r", model: "m", answers: { condition: choice("used_working", 0.9) }, usage: { cost: 0 } } as DecisionsResponse));
    const r = await classifyListing(db, db.select().from(schema.listings).get()!);
    expect(r.needsReview).toBe(true); // no product answer at all
    const c = db.select().from(schema.classifications).get()!;
    expect(c.condition).toBe("used_working");
    expect(c.productKey).toBeNull();
    expect(c.productNote).toBe("no_candidates");
  });
});

describe("photo-pass gating", () => {
  const base = {
    productKey: "gpu:rtx-3080-10gb",
    productConf: 0.98,
    productNote: null,
    notSaleProb: 0.02,
    bundleProb: 0.05,
    quantity: 1,
    quantityConf: 0.9,
    warrantyProb: 0.5,
    attrs: "{}",
    condition: "used_working",
    conditionConf: 0.4,
  };
  type Interp = Parameters<typeof photoRetryKeys>[1];
  const mk = (over: Record<string, unknown> = {}) => ({ ...base, ...over }) as unknown as Interp;

  test("a listing already excluded from the stats gets no photo pass", () => {
    expect(photoRetryKeys(gpu, mk(), 0.7)).toEqual(["condition"]);
    expect(photoRetryKeys(gpu, mk({ notSaleProb: 0.9 }), 0.7)).toEqual([]);
    expect(photoRetryKeys(gpu, mk({ bundleProb: 0.6 }), 0.7)).toEqual([]);
  });

  test("a condition the seller's OLX state already confirms is not re-asked", () => {
    expect(photoRetryKeys(gpu, mk(), 0.7, { olxState: "used" })).toEqual([]);
    // ... but a conflicting state, or none at all, still gets the photo pass
    expect(photoRetryKeys(gpu, mk(), 0.7, { olxState: "new" })).toEqual(["condition"]);
    expect(photoRetryKeys(gpu, mk(), 0.7, { olxState: null })).toEqual(["condition"]);
    // a real new/used split is not settled by the state param either
    expect(photoRetryKeys(gpu, mk({ condition: "new_open", conditionConf: 0.5 }), 0.7, { olxState: "used" })).toEqual(["condition"]);
  });

  test("olxStateGroup maps the seller-declared states", () => {
    expect(olxStateGroup("used")).toBe("used");
    expect(olxStateGroup("new")).toBe("new");
    expect(olxStateGroup("damaged")).toBe("damaged");
    expect(olxStateGroup(null)).toBeNull();
    expect(olxStateGroup("weird")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Jev client: response validation, retry policy, timeouts. Never touches the network.

describe("Jev response validation", () => {
  const good = {
    id: "abc",
    model: "typesafe/jev-1.14",
    answers: { condition: { type: "choice", choice: "used_working", confidence: 0.9 }, warranty: { type: "noul", noul: 0.7 } },
    usage: { input_tokens: 1500, output_tokens: 12, cost: 0.00007 },
  };

  test("accepts a well-formed payload", () => {
    const r = validateDecisions(good);
    expect(r.model).toBe("typesafe/jev-1.14");
    expect(r.answers.condition).toMatchObject({ type: "choice", choice: "used_working" });
    expect(r.usage).toEqual({ input_tokens: 1500, output_tokens: 12, cost: 0.00007 });
  });

  test("clamps confidence and probabilities into [0, 1]", () => {
    const r = validateDecisions({
      answers: {
        condition: { type: "choice", choice: "new_open", confidence: 7, probabilities: { new_open: 3, used_working: -1, broken: "x" } },
        not_sale: { type: "noul", noul: -2 },
      },
    });
    expect(r.answers.condition).toMatchObject({ confidence: 1, probabilities: { new_open: 1, used_working: 0 } });
    expect(r.answers.not_sale).toMatchObject({ noul: 0 });
  });

  test("drops answers it cannot use instead of failing the whole response", () => {
    const r = validateDecisions({
      answers: {
        condition: { type: "choice", choice: "used_working", confidence: 0.9 },
        product: { type: "choice", confidence: 0.9 }, // no choice value
        quantity: "one", // not an object
        junk: { choice: "x" }, // no type
        refusal: { type: "refusal" },
      },
    });
    expect(Object.keys(r.answers).sort()).toEqual(["condition", "refusal"]);
  });

  test("a broken body is a retryable error, not a silent empty classification", () => {
    const cases: unknown[] = [null, [], "text", { answers: null }, { answers: [] }, {}, { answers: {} }];
    for (const body of cases) {
      let err: unknown;
      try {
        validateDecisions(body, 200, JSON.stringify(body));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(JevError);
      expect((err as JevError).retryable).toBe(true);
      expect((err as JevError).kind).toBe("invalid");
    }
  });

  test("an error envelope on a 200 is not mistaken for an answer", () => {
    expect(() => validateDecisions({ error: { message: "model overloaded" } }, 200, '{"error":{"message":"model overloaded"}}')).toThrow(/model overloaded/);
  });

  test("reads OpenRouter error messages", () => {
    expect(errorMessage('{"error":{"message":"Insufficient credits."}}')).toBe("Insufficient credits.");
    expect(errorMessage('{"error":"plain"}')).toBe("plain");
    expect(errorMessage("502 Bad\nGateway")).toBe("502 Bad Gateway");
  });

  test("Retry-After is read as seconds or as an HTTP date", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("garbage")).toBeUndefined();
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
  });

  test("backoff prefers Retry-After, otherwise exponent + jitter", () => {
    expect(backoffMs(0, 7000, () => 0)).toBe(7000);
    expect(backoffMs(0, undefined, () => 0)).toBe(1600); // 2000 * 0.8
    expect(backoffMs(1, undefined, () => 0.5)).toBe(4000);
    expect(backoffMs(20, undefined, () => 1)).toBe(60_000); // capped
  });
});

describe("Jev retry policy", () => {
  const ok = () =>
    new Response(JSON.stringify({ id: "r", model: "m", answers: { condition: { type: "choice", choice: "used_working", confidence: 0.9 } }, usage: { cost: 0.0001, input_tokens: 1500 } }), { status: 200 });
  const body = { condition: { type: "choice" as const, instructions: "x", criteria: { a: "a" } } };

  /** Each entry builds a fresh response (a Response body can only be read once). */
  const harness = (responses: (() => Response)[]) => {
    const waits: number[] = [];
    let i = 0;
    const fetcher = async () => {
      const next = responses[Math.min(i++, responses.length - 1)]!;
      return next();
    };
    return { fetcher, waits, attempts: () => i };
  };
  const opts = (h: ReturnType<typeof harness>, extra = {}) => ({ fetcher: h.fetcher, sleep: async (ms: number) => void h.waits.push(ms), random: () => 0, apiKey: "test", ...extra });

  test("retries malformed JSON and returns the good response after it", async () => {
    const h = harness([() => new Response("{not json", { status: 200 }), ok]);
    const r = await decide("state", body, opts(h));
    expect(r.answers.condition).toMatchObject({ choice: "used_working" });
    expect(h.attempts()).toBe(2);
    expect(h.waits).toEqual([1600]);
  });

  test("gives up after maxRetries with a descriptive retryable error", async () => {
    const h = harness([() => new Response("{not json", { status: 200 })]);
    let err: JevError | undefined;
    try {
      await decide("state", body, opts(h, { maxRetries: 2 }));
    } catch (e) {
      err = e as JevError;
    }
    expect(err?.kind).toBe("invalid");
    expect(err?.retryable).toBe(true);
    expect(err?.status).toBe(200);
    expect(h.attempts()).toBe(3);
  });

  test("retries 5xx and 429, honouring Retry-After", async () => {
    const h = harness([() => new Response("upstream", { status: 503 }), () => new Response("slow down", { status: 429, headers: { "Retry-After": "7" } }), ok]);
    const r = await decide("state", body, opts(h));
    expect(r.answers).toBeDefined();
    expect(h.attempts()).toBe(3);
    expect(h.waits).toEqual([1600, 7000]);
  });

  test("does not retry a bad request, a bad key or missing credits", async () => {
    for (const status of [400, 401, 402, 403]) {
      const h = harness([() => new Response('{"error":{"message":"nope"}}', { status })]);
      await expect(decide("state", body, opts(h))).rejects.toThrow(/nope/);
      expect(h.attempts()).toBe(1);
    }
  });

  test("retries a network error", async () => {
    const h = harness([() => { throw new Error("socket hang up"); }, ok]);
    const r = await decide("state", body, opts(h));
    expect(r.answers).toBeDefined();
    expect(h.attempts()).toBe(2);
  });

  test("a request that runs past the timeout is retried as a timeout", async () => {
    const timeout = () => { throw Object.assign(new Error("The operation was aborted."), { name: "TimeoutError" }); };
    const h = harness([timeout, ok]);
    const r = await decide("state", body, opts(h, { timeoutMs: 5 }));
    expect(r.answers).toBeDefined();
    expect(h.attempts()).toBe(2);
    // and the last attempt reports what happened
    const h2 = harness([timeout]);
    await expect(decide("state", body, opts(h2, { maxRetries: 0, timeoutMs: 5 }))).rejects.toThrow(/timeout/);
  });

  test("without a key it fails fast instead of hammering the API", async () => {
    const h = harness([ok]);
    await expect(decide("state", body, opts(h, { apiKey: "" }))).rejects.toMatchObject({ kind: "config", retryable: false });
    expect(h.attempts()).toBe(0);
  });
});
