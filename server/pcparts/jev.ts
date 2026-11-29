import { setTimeout as delay } from "node:timers/promises";
import { config } from "./index";
import { log } from "./log";

export const DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

export type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type StatePart = string | { type: "image_url"; image_url: { url: string } };

export type Answer =
  | { type: "noul"; noul: number; confidence?: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: number }
  | { type: "score"; score: number; probabilities?: Record<string, number>; confidence?: number }
  | { type: "refusal" }
  | { type: string; [k: string]: unknown };

export type DecisionsResponse = {
  id: string;
  model: string;
  answers: Record<string, Answer>;
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number };
};

/** What went wrong, so callers can tell a bad request from a bad response. */
export type JevErrorKind = "http" | "network" | "timeout" | "invalid" | "config";

export class JevError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryable: boolean,
    public kind: JevErrorKind = "http",
  ) {
    super(message);
    this.name = "JevError";
  }
}

export type JevFetcher = (url: string, init: RequestInit) => Promise<Response>;

export type DecideOptions = {
  fetcher?: JevFetcher;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Abort a single request after this long (JEV_TIMEOUT_MS, 60 s). */
  timeoutMs?: number;
  /** Jitter source in [0, 1); tests pass `() => 0` for deterministic backoff. */
  random?: () => number;
  /** Overrides the configured key (tests only; tests never reach the network). */
  apiKey?: string;
};

/** One request may not run longer than this; the daemon must not stall on a hung connection. */
export const DEFAULT_TIMEOUT_MS = 60_000;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

export function requestTimeoutMs(): number {
  const raw = process.env.SCOUT_PCPARTS_JEV_TIMEOUT_MS;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);

function finite(n: unknown): number | undefined {
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function cleanProbabilities(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = finite(v);
    if (n !== undefined) out[k] = clamp01(n);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * One answer, or undefined when it is unusable. Unknown types are kept verbatim (the typed
 * readers ignore them), but a choice without a choice string, a non-finite number or an
 * out-of-range probability is dropped instead of poisoning a classification.
 */
function cleanAnswer(raw: unknown): Answer | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  if (typeof a.type !== "string") return undefined;
  const confidence = finite(a.confidence);
  const base = confidence === undefined ? {} : { confidence: clamp01(confidence) };
  switch (a.type) {
    case "choice": {
      if (typeof a.choice !== "string" || !a.choice) return undefined;
      return { type: "choice", choice: a.choice, ...base, probabilities: cleanProbabilities(a.probabilities) };
    }
    case "noul": {
      const noul = finite(a.noul);
      if (noul === undefined) return undefined;
      return { type: "noul", noul: clamp01(noul), ...base };
    }
    case "score": {
      const score = finite(a.score);
      if (score === undefined) return undefined;
      return { type: "score", score, ...base, probabilities: cleanProbabilities(a.probabilities) };
    }
    default:
      return { ...(a as Answer), ...base };
  }
}

function cleanUsage(raw: unknown): DecisionsResponse["usage"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const cost = finite(u.cost);
  const input_tokens = finite(u.input_tokens);
  const output_tokens = finite(u.output_tokens);
  const out = {
    ...(cost !== undefined && cost >= 0 ? { cost } : {}),
    ...(input_tokens !== undefined ? { input_tokens } : {}),
    ...(output_tokens !== undefined ? { output_tokens } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** Best-effort message from an OpenRouter-style error body. */
export function errorMessage(body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const e = json.error;
    if (typeof e === "string") return e;
    if (e && typeof e.message === "string") return e.message;
    if (typeof json.message === "string") return json.message;
  } catch {
    /* not JSON — fall through to the raw text */
  }
  return body.replace(/\s+/g, " ").trim();
}

const invalid = (why: string, status: number, body: string) =>
  new JevError(`Jev ${status || "network"} invalid response: ${why} — ${errorMessage(body).slice(0, 300)}`, status, true, "invalid");

/**
 * Validate a decisions payload. A malformed body, a missing `answers` object or an `error`
 * envelope is a retryable failure (the model occasionally emits broken JSON); individual
 * unusable answers are dropped so a partial answer set still produces a classification.
 */
export function validateDecisions(raw: unknown, status = 200, body = ""): DecisionsResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("body is not an object", status, body);
  const r = raw as Record<string, unknown>;
  if (r.error) throw invalid("error envelope", status, body);
  if (!r.answers || typeof r.answers !== "object" || Array.isArray(r.answers)) throw invalid("no answers object", status, body);
  const answers: Record<string, Answer> = {};
  for (const [key, value] of Object.entries(r.answers as Record<string, unknown>)) {
    const a = cleanAnswer(value);
    if (a) answers[key] = a;
  }
  if (!Object.keys(answers).length) throw invalid("no usable answers", status, body);
  return {
    id: typeof r.id === "string" ? r.id : "",
    model: typeof r.model === "string" ? r.model : "",
    answers,
    usage: cleanUsage(r.usage),
  };
}

/** `Retry-After` as milliseconds: either delta-seconds or an HTTP date. */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) return Math.max(0, at - now);
  return undefined;
}

export function retryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Exponential backoff with ±20 % jitter, honouring the server's Retry-After when present. */
export function backoffMs(attempt: number, retryAfterMs: number | undefined, random: () => number): number {
  if (retryAfterMs !== undefined) return Math.min(MAX_BACKOFF_MS, retryAfterMs);
  const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
  return Math.min(MAX_BACKOFF_MS, Math.round(base * (0.8 + 0.4 * random())));
}

export async function decide(
  state: string | StatePart[],
  questions: Record<string, Question>,
  opts: DecideOptions = {},
): Promise<DecisionsResponse> {
  const apiKey = opts.apiKey ?? config.openrouterKey;
  if (!apiKey) throw new JevError("OPENROUTER_API_KEY is not set", 0, false, "config");
  const body = JSON.stringify({ model: config.jevModel, state, questions });
  const maxRetries = opts.maxRetries ?? 4;
  const timeoutMs = opts.timeoutMs ?? requestTimeoutMs();
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? ((ms: number) => delay(ms));
  const fetcher = opts.fetcher ?? fetch;

  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let text = "";
    let retryAfter = undefined as number | undefined;
    let failure: JevError | undefined;
    try {
      const res = await fetcher(DECISIONS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "X-Title": "olxdemon",
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await res.text();
      retryAfter = parseRetryAfter(res.headers?.get?.("retry-after") ?? null);
      if (res.ok) {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw invalid("not JSON", status, text);
        }
        return validateDecisions(json, status, text);
      }
      failure = new JevError(`Jev ${status}: ${errorMessage(text).slice(0, 300)}`, status, retryableStatus(status), "http");
    } catch (e) {
      if (e instanceof JevError) {
        failure = e;
      } else {
        const err = e as Error;
        const timedOut = err?.name === "TimeoutError" || /timed? ?out|abort/i.test(err?.message ?? "");
        failure = new JevError(
          timedOut ? `Jev timeout after ${timeoutMs}ms` : `Jev network: ${err?.message ?? String(e)}`,
          0,
          true,
          timedOut ? "timeout" : "network",
        );
      }
    }
    // 400 = our request is wrong, 401/403 = key problem, 402 = out of credits: don't retry.
    if (!failure.retryable || attempt >= maxRetries) throw failure;
    const wait = backoffMs(attempt, retryAfter, random);
    log.warn(`${failure.message.slice(0, 120)} — retry ${attempt + 1}/${maxRetries} in ${(wait / 1000).toFixed(1)}s`);
    await sleep(wait);
  }
}

// Typed readers: anything not of the expected type (refusal, missing) reads as undefined.

export function readChoice(a: Answer | undefined): { value: string; conf: number } | undefined {
  if (!a || a.type !== "choice") return undefined;
  const c = a as Extract<Answer, { type: "choice" }>;
  const conf = c.confidence ?? c.probabilities?.[c.choice] ?? 0;
  return { value: c.choice, conf };
}

export function readNoul(a: Answer | undefined): number | undefined {
  if (!a || a.type !== "noul") return undefined;
  return (a as Extract<Answer, { type: "noul" }>).noul;
}

/** Most likely level index of a score question (not the expected value). */
export function readScoreArgmax(a: Answer | undefined): { index: number; conf: number } | undefined {
  if (!a || a.type !== "score") return undefined;
  const s = a as Extract<Answer, { type: "score" }>;
  if (s.probabilities) {
    let best = -1;
    let bestP = -1;
    for (const [k, p] of Object.entries(s.probabilities)) {
      if (p > bestP) {
        bestP = p;
        best = Number(k);
      }
    }
    if (best >= 0) return { index: best, conf: bestP };
  }
  return { index: Math.round(s.score), conf: s.confidence ?? 0 };
}
