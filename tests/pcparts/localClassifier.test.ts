import "./support/env";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, mock, test } from "node:test";
import { eq } from "drizzle-orm";
import { expect } from "./support/expect";
import { openDb, readPcpartsConfig, REPO_ROOT, schema } from "../../server/pcparts";
import { classifyListing, setDecideFn, type ClassifyListing } from "../../server/pcparts/classify";
import {
  classifyLocally,
  formatListingForEncoder,
  setLocalClassifierFn,
  type LocalClassifyOutput,
} from "../../server/pcparts/localClassifier";
import type { Answer, DecisionsResponse } from "../../server/pcparts/jev";

const { listings, classifications, jevCalls } = schema;

function insertTestListing(db: ReturnType<typeof openDb>, overrides: Partial<typeof listings.$inferInsert> = {}): ClassifyListing {
  const now = new Date().toISOString();
  const row: typeof listings.$inferInsert = {
    id: overrides.id ?? 1001,
    url: "https://www.olx.pl/d/oferta/test-ID123.html",
    subcat: overrides.subcat ?? "gpu",
    categoryId: 2188,
    title: overrides.title ?? "Karta graficzna MSI GeForce RTX 3080 10GB Gaming X Trio",
    description: overrides.description ?? "Sprzedam w 100% sprawną kartę graficzną RTX 3080 10GB, używana tylko do gier.",
    priceValue: overrides.priceValue ?? 1450,
    priceCurrency: "PLN",
    priceType: "price",
    negotiable: false,
    olxState: overrides.olxState ?? "used",
    params: overrides.params ?? JSON.stringify([{ key: "state", name: "Stan", label: "Używane" }, { key: "bdo", name: "BDO", label: "123" }]),
    photos: "[]",
    photoCount: overrides.photoCount ?? 2,
    business: false,
    status: "active",
    contentHash: "hash-1",
    changeHash: "chash-1",
    firstSeenAt: now,
    lastSeenAt: now,
    raw: "{}",
    ...overrides,
  };
  db.insert(listings).values(row).run();
  const { raw: _raw, ...classifyRow } = row;
  return classifyRow as ClassifyListing;
}

afterEach(() => {
  setLocalClassifierFn(null);
  setDecideFn(null);
});

describe("localClassifier", () => {
  test("formatListingForEncoder skips state/bdo params and keeps head+tail of long descriptions", () => {
    const longDesc = "START_TEXT " + "x".repeat(1200) + " END_USZKODZONA";
    const text = formatListingForEncoder({
      subcat: "gpu",
      olxState: "used",
      priceValue: 900,
      priceCurrency: "PLN",
      business: false,
      params: JSON.stringify([
        { key: "state", name: "Stan", label: "Używane" },
        { key: "bdo", name: "Numer BDO", label: "999999" },
        { key: "graphicscardmemory", name: "Wielkość pamięci", label: "10 GB" },
      ]),
      title: "RTX 3080 10GB",
      description: longDesc,
    });
    expect(text).toContain("kat: gpu | stan: used | cena: 900 PLN | firma: nie | Wielkość pamięci: 10 GB");
    expect(text).not.toContain("Numer BDO");
    expect(text).toContain("START_TEXT");
    expect(text).toContain("END_USZKODZONA");
    expect(text).toContain(" ... ");
  });

  test("classifyListing accepts high-confidence local prediction with zero Jev calls", async () => {
    const db = openDb(":memory:");
    const listing = insertTestListing(db, { id: 2001 });

    const jevSpy = mock.fn(async () => {
      throw new Error("Jev should not have been called");
    });
    setDecideFn(jevSpy as unknown as typeof import("../../server/pcparts/jev").decide);
    setLocalClassifierFn(async (): Promise<LocalClassifyOutput> => ({
      model: "local:polish-roberta-base-v2",
      productKey: "gpu:rtx-3080-10gb",
      productConf: 0.97,
      condition: "used_working",
      conditionConf: 0.99,
      defectProb: 0.001,
      notSaleProb: 0.01,
      bundleProb: 0.02,
      warrantyProb: 0.15,
      acceptLocally: true,
      fallbackToJev: false,
    }));

    const res = await classifyListing(db, listing);
    expect(res.local).toBe(true);
    expect(res.cost).toBe(0);
    expect(res.reused).toBe(false);
    expect(jevSpy.mock.callCount()).toBe(0);

    const saved = db.select().from(classifications).where(eq(classifications.listingId, 2001)).get();
    expect(saved?.productKey).toBe("gpu:rtx-3080-10gb");
    expect(saved?.condition).toBe("used_working");
    expect(saved?.model).toBe("local:polish-roberta-base-v2");
    expect(saved?.needsReview).toBe(false);

    const callRow = db.select().from(jevCalls).where(eq(jevCalls.listingId, 2001)).get();
    expect(callRow?.pass).toBe("local");
    expect(callRow?.cost).toBe(0);
  });

  test("classifyListing falls back to Jev when local classifier flags uncertainty or defect guard", async () => {
    const db = openDb(":memory:");
    const listing = insertTestListing(db, { id: 2002 });

    const choice = (c: string, conf: number): Answer => ({ type: "choice", choice: c, confidence: conf, probabilities: { [c]: conf } });
    const noul = (p: number): Answer => ({ type: "noul", noul: p });
    const jevSpy = mock.fn(async (): Promise<DecisionsResponse> => ({
      id: "dec-1",
      model: "typesafe/jev-1.14",
      usage: { cost: 0.0004, input_tokens: 200 },
      answers: {
        condition: choice("used_issues", 0.92),
        not_sale: noul(0.01),
        bundle: noul(0.02),
        warranty: noul(0.05),
        product: choice("rtx-3080-10gb", 0.95),
      },
    }));
    setDecideFn(jevSpy as unknown as typeof import("../../server/pcparts/jev").decide);
    setLocalClassifierFn(async (): Promise<LocalClassifyOutput> => ({
      model: "local:polish-roberta-base-v2",
      productKey: "gpu:rtx-3080-10gb",
      productConf: 0.95,
      condition: "used_working",
      conditionConf: 0.88,
      defectProb: 0.08,
      notSaleProb: 0.01,
      bundleProb: 0.02,
      warrantyProb: 0.05,
      acceptLocally: false,
      fallbackToJev: true,
      fallbackReason: "defect_guard",
    }));

    const res = await classifyListing(db, listing, { photos: false });
    expect(res.local).toBeUndefined();
    expect(res.cost).toBe(0.0004);
    expect(jevSpy.mock.callCount()).toBe(1);

    const saved = db.select().from(classifications).where(eq(classifications.listingId, 2002)).get();
    expect(saved?.condition).toBe("used_issues");
    expect(saved?.model).toBe("typesafe/jev-1.14");
  });

  test("real INT8 ONNX model classifies Polish GPU and RAM listings accurately", async () => {
    const modelDir = join(REPO_ROOT, "pcparts/model");
    if (!existsSync(join(modelDir, "model.int8.onnx"))) return;

    const { config: localCfg } = readPcpartsConfig({
      SCOUT_PCPARTS_LOCAL_ENABLED: "1",
      SCOUT_PCPARTS_LOCAL_MODEL_DIR: modelDir,
      SCOUT_PCPARTS_LOCAL_THREADS: "4",
    });

    const db = openDb(":memory:");
    const gpuListing = insertTestListing(db, {
      id: 3001,
      subcat: "gpu",
      title: "Karta graficzna MSI GeForce RTX 3080 10GB Gaming X Trio",
      description: "Karta w 100% sprawna, używana wyłącznie w grach, cicha, niskie temperatury, oryginalne pudełko.",
      priceValue: 1450,
      olxState: "used",
    });

    const out = await classifyLocally(gpuListing, localCfg);
    expect(out).not.toBeNull();
    expect(out!.productKey).toBe("gpu:rtx-3080-10gb");
    expect(out!.condition).toBe("used_working");
    expect(out!.acceptLocally).toBe(true);
    expect(out!.productConf).toBeGreaterThan(0.8);
  });
});
