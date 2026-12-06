import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ClassifyListing } from "./classify";
import { config, type Config } from "./config";
import { log } from "./log";

const SKIP_PARAM_KEYS = new Set(["state", "bdo"]);

export type LocalLabelMaps = {
  model_name?: string;
  max_len?: number;
  conditions: string[];
  aux_labels: string[];
  null_key: string;
  null_id: number;
  product_keys: string[];
  subcat_valid_indices: Record<string, number[]>;
  text_format?: {
    desc_head_chars?: number;
    desc_tail_chars?: number;
  };
  calibration?: {
    temperatures?: {
      product_key: number;
      condition: number;
      aux: number;
    };
    recommended_thresholds?: {
      tau_pk: number;
      tau_cond: number;
      tau_defect_guard: number;
    };
  };
};

export type LocalClassifyOutput = {
  model: string;
  productKey: string | null;
  productConf: number;
  condition: string;
  conditionConf: number;
  defectProb: number;
  notSaleProb: number;
  bundleProb: number;
  warrantyProb: number;
  acceptLocally: boolean;
  fallbackToJev: boolean;
  fallbackReason?: string;
};

export type LocalClassifierFn = (listing: ClassifyListing) => Promise<LocalClassifyOutput | null>;

let overrideFn: LocalClassifierFn | null = null;

/** Swap the local classifier (tests); call with null to restore default ONNX behavior. */
export function setLocalClassifierFn(fn: LocalClassifierFn | null): void {
  overrideFn = fn;
}

/** Deterministic text formatter matching training (`src/prepare_data.py`). */
export function formatListingForEncoder(
  listing: Pick<
    ClassifyListing,
    "subcat" | "olxState" | "priceValue" | "priceCurrency" | "business" | "params" | "title" | "description"
  >,
  opts: { descHeadChars?: number; descTailChars?: number } = {},
): string {
  const descHeadChars = opts.descHeadChars ?? 700;
  const descTailChars = opts.descTailChars ?? 250;

  const subcat = String(listing.subcat || "other").trim();
  const olxState = String(listing.olxState || "unknown").trim();
  const priceCur = String(listing.priceCurrency || "PLN").trim();
  const priceStr =
    listing.priceValue !== null && listing.priceValue !== undefined ? `${listing.priceValue} ${priceCur}` : "brak";
  const bizStr = listing.business ? "tak" : "nie";

  const headerParts = [`kat: ${subcat}`, `stan: ${olxState}`, `cena: ${priceStr}`, `firma: ${bizStr}`];

  let parsedParams: Array<{ key?: string; name?: string; label?: string; value?: string }> = [];
  if (typeof listing.params === "string") {
    try {
      const p = JSON.parse(listing.params);
      if (Array.isArray(p)) parsedParams = p;
    } catch {
      parsedParams = [];
    }
  } else if (Array.isArray(listing.params)) {
    parsedParams = listing.params;
  }

  const paramStrs: string[] = [];
  for (const p of parsedParams) {
    if (!p || typeof p !== "object") continue;
    const k = String(p.key || "").toLowerCase();
    if (SKIP_PARAM_KEYS.has(k)) continue;
    const name = String(p.name || k).trim();
    const label = String(p.label ?? p.value ?? "").trim();
    if (name && label) paramStrs.push(`${name}: ${label}`);
    if (paramStrs.length >= 8) break;
  }
  if (paramStrs.length > 0) headerParts.push(paramStrs.join(" | "));

  const header = headerParts.join(" | ");
  const title = String(listing.title || "").replace(/\s+/g, " ").trim();
  let desc = String(listing.description || "").replace(/\s+/g, " ").trim();

  if (desc.length > descHeadChars + descTailChars + 10) {
    desc = `${desc.slice(0, descHeadChars).trimEnd()} ... ${desc.slice(-descTailChars).trimStart()}`;
  }

  return `${header}\n${title}\n${desc}`.trim();
}

function softmax(logits: Float32Array | number[], temp = 1.0): Float64Array {
  let max = -Infinity;
  const scaled = new Float64Array(logits.length);
  for (let i = 0; i < logits.length; i++) {
    const v = logits[i]! / temp;
    scaled[i] = v;
    if (v > max) max = v;
  }
  let sum = 0;
  for (let i = 0; i < scaled.length; i++) {
    const e = Math.exp(scaled[i]! - max);
    scaled[i] = e;
    sum += e;
  }
  for (let i = 0; i < scaled.length; i++) scaled[i] = scaled[i]! / sum;
  return scaled;
}

function maskedSoftmaxTop1(
  logits: Float32Array | number[],
  validIndices: Int32Array,
  temp = 1.0,
): { bestIndex: number; confidence: number } {
  let max = -Infinity;
  const vals = new Float64Array(validIndices.length);
  for (let i = 0; i < validIndices.length; i++) {
    const v = logits[validIndices[i]!]! / temp;
    vals[i] = v;
    if (v > max) max = v;
  }
  let sum = 0;
  let bestPos = 0;
  let bestExp = -1;
  for (let i = 0; i < vals.length; i++) {
    const e = Math.exp(vals[i]! - max);
    vals[i] = e;
    sum += e;
    if (e > bestExp) {
      bestExp = e;
      bestPos = i;
    }
  }
  return {
    bestIndex: validIndices[bestPos]!,
    confidence: bestExp / sum,
  };
}

function sigmoid(x: number, temp = 1.0): number {
  const z = Math.max(-30, Math.min(30, x / temp));
  return 1 / (1 + Math.exp(-z));
}

export function isLocalClassifierAvailable(cfg: Config = config): boolean {
  if (overrideFn) return true;
  if (!cfg.localEnabled || !cfg.localModelDir) return false;
  return existsSync(join(cfg.localModelDir, "model.int8.onnx")) && existsSync(join(cfg.localModelDir, "label_maps.json"));
}

type LoadedRuntime = {
  modelDir: string;
  modelTag: string;
  labelMaps: LocalLabelMaps;
  maxLen: number;
  temps: { product_key: number; condition: number; aux: number };
  thresholds: { tau_pk: number; tau_cond: number; tau_defect_guard: number };
  validBySubcat: Record<string, Int32Array>;
  fallbackValid: Int32Array;
  tokenizer: (text: string, opts: Record<string, unknown>) => { input_ids: number[]; attention_mask: number[] };
  session: {
    run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array; dispose?: () => void }>>;
    release?: () => Promise<void>;
  };
  Tensor: new (type: string, data: BigInt64Array, dims: number[]) => { dispose?: () => void };
};

let runtimePromise: Promise<LoadedRuntime> | null = null;
let loadedDir: string | null = null;
// Serialize ONNX session.run() calls so concurrent Jev HTTP workers never run
// 4 simultaneous multi-threaded inferences (4x activation RAM + thread thrash).
let inferChain: Promise<unknown> = Promise.resolve();

function serializeInference<T>(fn: () => Promise<T>): Promise<T> {
  const next = inferChain.then(fn, fn);
  inferChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function loadRuntime(cfg: Config = config): Promise<LoadedRuntime> {
  const modelDir = resolve(cfg.localModelDir);
  if (runtimePromise && loadedDir === modelDir) return runtimePromise;

  loadedDir = modelDir;
  runtimePromise = (async () => {
    const t0 = performance.now();
    const labelMaps = JSON.parse(readFileSync(join(modelDir, "label_maps.json"), "utf8")) as LocalLabelMaps;
    const maxLen = labelMaps.max_len ?? 320;

    const temps = labelMaps.calibration?.temperatures ?? { product_key: 1.0, condition: 1.0, aux: 1.0 };
    const rec = labelMaps.calibration?.recommended_thresholds ?? {
      tau_pk: 0.61,
      tau_cond: 0.5,
      tau_defect_guard: 0.03,
    };
    const thresholds = {
      tau_pk: cfg.localPkThreshold ?? rec.tau_pk,
      tau_cond: cfg.localCondThreshold ?? rec.tau_cond,
      tau_defect_guard: cfg.localDefectGuard ?? rec.tau_defect_guard,
    };

    const ortMod = await import("onnxruntime-node");
    const ort = (ortMod.default ?? ortMod) as typeof import("onnxruntime-node");
    const hf = await import("@huggingface/transformers");
    hf.env.allowRemoteModels = false;
    hf.env.allowLocalModels = true;

    const tokenizer = (await hf.AutoTokenizer.from_pretrained(modelDir, {
      local_files_only: true,
    })) as unknown as LoadedRuntime["tokenizer"];

    const session = (await ort.InferenceSession.create(join(modelDir, "model.int8.onnx"), {
      executionProviders: ["cpu"],
      intraOpNumThreads: cfg.localThreads,
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
      enableCpuMemArena: false,
      enableMemPattern: false,
    })) as unknown as LoadedRuntime["session"];

    const allIndices = Array.from({ length: labelMaps.product_keys.length }, (_, i) => i);
    const validBySubcat = Object.fromEntries(
      Object.entries(labelMaps.subcat_valid_indices).map(([sc, arr]) => [sc, Int32Array.from(arr)]),
    );
    const fallbackValid = Int32Array.from(allIndices);
    const modelTag = `local:${(labelMaps.model_name ?? "onnx-int8").split("/").pop()}`;

    log.info(
      `local-onnx: loaded ${modelTag} from ${modelDir} in ${Math.round(performance.now() - t0)}ms ` +
        `(threads=${cfg.localThreads}, tau_pk=${thresholds.tau_pk}, tau_cond=${thresholds.tau_cond}, defect_guard=${thresholds.tau_defect_guard})`,
    );

    return {
      modelDir,
      modelTag,
      labelMaps,
      maxLen,
      temps,
      thresholds,
      validBySubcat,
      fallbackValid,
      tokenizer,
      session,
      Tensor: ort.Tensor as unknown as LoadedRuntime["Tensor"],
    };
  })();

  try {
    return await runtimePromise;
  } catch (e) {
    runtimePromise = null;
    loadedDir = null;
    throw e;
  }
}

/** Release the cached ONNX session and tokenizer so idle daemon sleeps don't pin native RAM. */
export async function unloadLocalClassifier(): Promise<void> {
  const pending = runtimePromise;
  runtimePromise = null;
  loadedDir = null;
  if (!pending) return;
  try {
    await inferChain;
    const rt = await pending;
    if (typeof rt.session.release === "function") {
      await rt.session.release();
    }
  } catch {
    // best-effort teardown
  }
}

/** Reset cached ONNX session (tests). */
export function resetLocalClassifier(): void {
  void unloadLocalClassifier();
}

export async function classifyLocally(listing: ClassifyListing, cfg: Config = config): Promise<LocalClassifyOutput | null> {
  if (overrideFn) return overrideFn(listing);
  if (!isLocalClassifierAvailable(cfg)) return null;

  const rt = await loadRuntime(cfg);
  const text = formatListingForEncoder(listing, {
    descHeadChars: rt.labelMaps.text_format?.desc_head_chars ?? 700,
    descTailChars: rt.labelMaps.text_format?.desc_tail_chars ?? 250,
  });

  const enc = rt.tokenizer(text, {
    truncation: true,
    max_length: rt.maxLen,
    padding: false,
    return_tensor: false,
  });

  const seqLen = enc.input_ids.length;
  const inputIds = BigInt64Array.from(enc.input_ids, (v) => BigInt(v));
  const attnMask = BigInt64Array.from(enc.attention_mask, (v) => BigInt(v));

  const { condProbs, pkIdx, productConf, notSaleProb, bundleProb, warrantyProb } = await serializeInference(async () => {
    const inputIdsTensor = new rt.Tensor("int64", inputIds, [1, seqLen]);
    const attnMaskTensor = new rt.Tensor("int64", attnMask, [1, seqLen]);
    let out: Record<string, { data: Float32Array; dispose?: () => void }> | null = null;
    try {
      out = await rt.session.run({
        input_ids: inputIdsTensor,
        attention_mask: attnMaskTensor,
      });
      const condLogits = out.condition_logits!.data;
      const auxLogits = out.aux_logits!.data;
      const pkLogits = out.product_logits!.data;

      const cProbs = softmax(condLogits, rt.temps.condition);
      const validIdx = rt.validBySubcat[listing.subcat] ?? rt.fallbackValid;
      const { bestIndex, confidence } = maskedSoftmaxTop1(pkLogits, validIdx, rt.temps.product_key);

      return {
        condProbs: cProbs,
        pkIdx: bestIndex,
        productConf: confidence,
        notSaleProb: sigmoid(auxLogits[0]!, rt.temps.aux),
        bundleProb: sigmoid(auxLogits[1]!, rt.temps.aux),
        warrantyProb: sigmoid(auxLogits[2]!, rt.temps.aux),
      };
    } finally {
      inputIdsTensor.dispose?.();
      attnMaskTensor.dispose?.();
      if (out) {
        for (const tensor of Object.values(out)) tensor?.dispose?.();
      }
    }
  });

  let condIdx = 0;
  for (let i = 1; i < condProbs.length; i++) {
    if (condProbs[i]! > condProbs[condIdx]!) condIdx = i;
  }
  const condition = rt.labelMaps.conditions[condIdx]!;
  const conditionConf = condProbs[condIdx]!;
  const defectProb = (condProbs[3] ?? 0) + (condProbs[4] ?? 0);

  const rawKey = rt.labelMaps.product_keys[pkIdx]!;
  const productKey = rawKey === rt.labelMaps.null_key ? null : rawKey;

  const predIsDefect = condIdx === 3 || condIdx === 4;
  let fallbackReason: string | undefined;
  if (productConf < rt.thresholds.tau_pk) {
    fallbackReason = "low_pk_conf";
  } else if (conditionConf < rt.thresholds.tau_cond) {
    fallbackReason = "low_cond_conf";
  } else if (!predIsDefect && defectProb > rt.thresholds.tau_defect_guard) {
    fallbackReason = "defect_guard";
  } else if (
    cfg.jevPhotos &&
    cfg.openrouterKey &&
    listing.photoCount > 0 &&
    String(listing.description || "").trim().length < 15 &&
    productKey === null
  ) {
    fallbackReason = "empty_desc_with_photos";
  }

  const acceptLocally = fallbackReason === undefined;

  return {
    model: rt.modelTag,
    productKey,
    productConf: Number(productConf.toFixed(4)),
    condition,
    conditionConf: Number(conditionConf.toFixed(4)),
    defectProb: Number(defectProb.toFixed(4)),
    notSaleProb: Number(notSaleProb.toFixed(4)),
    bundleProb: Number(bundleProb.toFixed(4)),
    warrantyProb: Number(warrantyProb.toFixed(4)),
    acceptLocally,
    fallbackToJev: !acceptLocally,
    fallbackReason,
  };
}
