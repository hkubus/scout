import http from "node:http";
import https from "node:https";
import type { ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { config } from "./index";
import { log } from "./log";

/**
 * OLX caps a page at 50 rows: `limit=100` answers 400 "This value should be between 0 and 50",
 * so the page count of a sweep is fixed by the number of offers. The crawler saves requests by
 * remembering its price-band plan instead of re-probing counts on every sweep (see crawler.ts).
 */
export const PAGE_LIMIT = 50;
/** OLX refuses offsets above 1000. */
export const MAX_OFFSET = 1000;
/** Biggest slice that can still be paged to the end: 21 pages of 50 starting at offset 0. */
export const MAX_SLICE = MAX_OFFSET + PAGE_LIMIT;
/** Planning target: keep slices at or below this so they stay pageable while the category grows. */
export const SLICE_CAP = 1000;

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json",
  "Accept-Language": "pl-PL,pl;q=0.9,en;q=0.8",
};

export function envNum(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** A hung socket would otherwise stall a whole sweep: every request gets a hard deadline. */
export const REQUEST_TIMEOUT_MS = envNum("SCOUT_PCPARTS_OLX_TIMEOUT_MS", 30_000);
const DEFAULT_MAX_RETRIES = envNum("SCOUT_PCPARTS_OLX_MAX_RETRIES", 5);
/** 5xx / network / bad JSON. */
const DEFAULT_BASE_BACKOFF_MS = envNum("SCOUT_PCPARTS_OLX_BACKOFF_MS", 5_000);
/** 403 / 429: the WAF needs a longer cool-down than a rate limit. */
const DEFAULT_BLOCK_BACKOFF_MS = envNum("SCOUT_PCPARTS_OLX_BLOCK_BACKOFF_MS", 30_000);
/** Cap so a run of failures can't park the sweep for an hour. */
const DEFAULT_MAX_BACKOFF_MS = envNum("SCOUT_PCPARTS_OLX_MAX_BACKOFF_MS", 120_000);

export type OlxOffer = {
  id: number;
  url: string;
  title: string;
  description: string;
  created_time?: string;
  last_refresh_time?: string;
  valid_to_time?: string;
  params?: { key: string; name: string; type: string; value: Record<string, unknown> }[];
  business?: boolean;
  user?: { id?: number } & Record<string, unknown>;
  status?: string;
  offer_type?: string;
  location?: {
    city?: { id?: number; name?: string; normalized_name?: string };
    region?: { id?: number; name?: string; normalized_name?: string };
  };
  /** `id` is OLX's photo id, which it re-issues for the same image (see changeHash). */
  photos?: { id?: number; link: string; width: number; height: number; filename: string }[];
  category?: { id: number; type?: string };
  [k: string]: unknown;
};

export type OffersResponse = {
  data: OlxOffer[];
  metadata: {
    total_elements: number;
    visible_total_count: number;
    source?: { organic?: number[]; promoted?: number[] };
  };
};

export type OfferQuery = {
  category_id: number;
  offset?: number;
  limit?: number;
  priceFrom?: number;
  priceTo?: number;
  /** filter_enum_price: exchange | free */
  priceKind?: "exchange" | "free";
  sort_by?: string;
};

export class OlxError extends Error {
  constructor(
    message: string,
    public status: number,
    public attempts = 1,
  ) {
    super(message);
  }
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Shared TLS 1.2 agent for OLX API requests. Node 26 defaults to TLS 1.3 (with OpenSSL 3.5+
 * post-quantum key shares), which OLX's CloudFront WAF rejects with an immediate 403; capping
 * the handshake at TLS 1.2 restores 200 OK while keeping single-connection keep-alive.
 */
const olxHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 1,
  maxFreeSockets: 1,
  maxVersion: "TLSv1.2",
});

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function decodeBody(raw: Buffer, encoding: string | null): Buffer {
  if (!raw.length || !encoding) return raw;
  const kind = encoding.trim().toLowerCase();
  if (kind === "gzip" || kind === "x-gzip") return gunzipSync(raw);
  if (kind === "br") return brotliDecompressSync(raw);
  if (kind === "deflate") {
    try {
      return inflateSync(raw);
    } catch {
      return inflateRawSync(raw);
    }
  }
  return raw;
}

/**
 * Minimal `fetch`-compatible HTTPS/HTTP transport constrained to `maxVersion: "TLSv1.2"`.
 * Accepts optional `tlsOptions` (e.g. `{ ca }`) for tests against a local HTTPS server.
 */
export function createTls12Fetcher(tlsOptions?: TlsConnectionOptions): Fetcher {
  const sendOnce = (url: string, reqHeaders: Record<string, string>, signal?: AbortSignal) =>
    new Promise<{ status: number; statusText: string; headers: Headers; body: Buffer }>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch (e) {
        reject(e);
        return;
      }
      const isHttps = parsed.protocol === "https:";
      if (!isHttps && parsed.protocol !== "http:") {
        reject(new Error(`Unsupported protocol: ${parsed.protocol}`));
        return;
      }

      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = (val: { status: number; statusText: string; headers: Headers; body: Buffer }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const req = isHttps
        ? https.request(parsed, {
            method: "GET",
            headers: reqHeaders,
            ...(tlsOptions
              ? { agent: false, ...tlsOptions, maxVersion: tlsOptions.maxVersion ?? "TLSv1.2" }
              : { agent: olxHttpsAgent, maxVersion: "TLSv1.2" }),
          })
        : http.request(parsed, { method: "GET", headers: reqHeaders });

      const onAbort = () => {
        req.destroy();
        finishReject(abortReason(signal!));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (err) => {
        finishReject(signal?.aborted ? abortReason(signal) : err);
      });

      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("error", (err) => {
          finishReject(signal?.aborted ? abortReason(signal) : err);
        });
        res.on("aborted", () => {
          finishReject(signal?.aborted ? abortReason(signal) : new Error("response aborted"));
        });
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) headers.append(k, item);
            } else {
              headers.set(k, v);
            }
          }
          finishResolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            headers,
            body: Buffer.concat(chunks),
          });
        });
      });

      req.end();
    });

  return async (url: string, init?: RequestInit): Promise<Response> => {
    const reqHeaders: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) reqHeaders[k] = v;
    }
    if (!("accept-encoding" in reqHeaders)) reqHeaders["accept-encoding"] = "gzip, deflate, br";

    const signal = init?.signal ?? undefined;
    let currentUrl = url;
    for (let hop = 0; ; hop++) {
      const res = await sendOnce(currentUrl, reqHeaders, signal);
      const location = res.headers.get("location");
      if (REDIRECT_STATUSES.has(res.status) && location && hop < MAX_REDIRECTS) {
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      const encoding = res.headers.get("content-encoding");
      const decoded = encoding ? decodeBody(res.body, encoding) : res.body;
      if (encoding) {
        res.headers.delete("content-encoding");
        res.headers.delete("content-length");
      }
      if (NULL_BODY_STATUSES.has(res.status)) {
        return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
      }
      return new Response(new Uint8Array(decoded), { status: res.status, statusText: res.statusText, headers: res.headers });
    }
  };
}

const defaultFetcher: Fetcher = createTls12Fetcher();

/** The worker is stopping (SIGTERM): not an OLX failure, so nothing retries it or counts it. */
export class StopRequested extends Error {
  constructor() {
    super("stop requested");
    this.name = "StopRequested";
  }
}

/** Wait `ms`, or less when `signal` aborts first; removes its listener either way. */
export function waitOrStop(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", done, { once: true });
  });
}

export type OlxClientOptions = {
  delayMs?: number;
  fetcher?: Fetcher;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 0..1 source for backoff jitter (tests pass a constant). */
  jitter?: () => number;
  /** Per-request deadline; 0 disables it. */
  timeoutMs?: number;
  baseBackoffMs?: number;
  blockBackoffMs?: number;
  maxBackoffMs?: number;
  /**
   * The worker's stop request: once it aborts, the request in flight is cancelled, the spacing and
   * backoff waits end at once, and every call throws StopRequested instead of retrying.
   */
  signal?: AbortSignal;
};

/** Retry-After is either a delta in seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

function describeError(e: unknown, timeoutMs: number): string {
  const name = (e as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return `timeout after ${timeoutMs}ms`;
  if (e instanceof SyntaxError) return `invalid JSON (${e.message.slice(0, 120)})`;
  return String(e);
}

/**
 * Polite OLX API client: single connection, fixed spacing between requests, hard per-request
 * timeout, and jittered exponential backoff on 403/429/5xx/network errors (Retry-After wins).
 */
export class OlxClient {
  /** Requests actually sent, retries included — this is what a sweep costs. */
  requests = 0;
  /** Requests that had to be retried. */
  retries = 0;
  private nextAt = 0;

  constructor(private opts: OlxClientOptions = {}) {}

  private get delayMs() {
    return this.opts.delayMs ?? config.olxRequestDelayMs;
  }

  private get timeoutMs() {
    return this.opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Spacing and backoff waits; a stop request cuts them short and throws StopRequested. */
  private async sleep(ms: number): Promise<void> {
    const stop = this.opts.signal;
    this.throwIfStopped();
    if (!stop) return (this.opts.sleep ?? ((ms: number) => delay(ms)))(ms);
    if (this.opts.sleep) {
      // An injected sleep (tests): race it against the stop, then drop the listener.
      let onStop = () => {};
      const stopped = new Promise<void>((resolve) => {
        onStop = () => resolve();
        stop.addEventListener("abort", onStop, { once: true });
      });
      try {
        await Promise.race([this.opts.sleep(ms), stopped]);
      } finally {
        stop.removeEventListener("abort", onStop);
      }
    } else await waitOrStop(ms, stop);
    this.throwIfStopped();
  }

  private throwIfStopped(): void {
    if (this.opts.signal?.aborted) throw new StopRequested();
  }

  static buildUrl(q: OfferQuery): string {
    const p = new URLSearchParams();
    p.set("offset", String(q.offset ?? 0));
    p.set("limit", String(q.limit ?? PAGE_LIMIT));
    p.set("category_id", String(q.category_id));
    if (q.sort_by) p.set("sort_by", q.sort_by);
    if (q.priceFrom !== undefined) p.set("filter_float_price:from", String(q.priceFrom));
    if (q.priceTo !== undefined) p.set("filter_float_price:to", String(q.priceTo));
    if (q.priceKind) p.set("filter_enum_price[0]", q.priceKind);
    return `${config.olxBaseUrl}/api/v1/offers/?${p.toString()}`;
  }

  /** Jittered exponential backoff, capped so a bad day can't stall the sweep for an hour. */
  backoffMs(attempt: number, status: number, retryAfterMs: number | null): number {
    const blocked = status === 403 || status === 429;
    const base = blocked
      ? (this.opts.blockBackoffMs ?? DEFAULT_BLOCK_BACKOFF_MS)
      : (this.opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    const nominal = Math.min(this.opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, base * 2 ** attempt);
    // Equal jitter: half the nominal spread at random, so retries from a burst don't line up.
    const jittered = Math.round(nominal * (0.5 + 0.5 * (this.opts.jitter ?? Math.random)()));
    const withHeader = retryAfterMs === null ? jittered : Math.max(jittered, retryAfterMs);
    return Math.max(0, Math.min(this.opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, withHeader));
  }

  async getJson<T>(url: string): Promise<T> {
    const maxRetries = this.opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    for (let attempt = 0; ; attempt++) {
      const wait = this.nextAt - Date.now();
      if (wait > 0) await this.sleep(wait);
      else this.throwIfStopped();
      this.nextAt = Date.now() + this.delayMs + Math.floor(Math.random() * 500);
      this.requests++;
      let status = 0;
      let body = "";
      let retryAfterMs: number | null = null;
      // One controller per request: the deadline and the worker's stop request both abort it, and
      // nothing stays registered on the long-lived stop signal afterwards.
      const request = new AbortController();
      const deadline =
        this.timeoutMs > 0 ? setTimeout(() => request.abort(new DOMException(`timeout after ${this.timeoutMs}ms`, "TimeoutError")), this.timeoutMs) : null;
      const onStop = () => request.abort(new StopRequested());
      this.opts.signal?.addEventListener("abort", onStop, { once: true });
      try {
        const init: RequestInit = { headers: HEADERS, signal: request.signal };
        const res = await (this.opts.fetcher ?? defaultFetcher)(url, init);
        status = res.status;
        body = await res.text();
        if (res.ok) {
          try {
            return JSON.parse(body) as T;
          } catch {
            body = `invalid JSON (${body.slice(0, 120)})`;
          }
        } else {
          retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
          // Permanent: a malformed query or a listing that is gone. Retrying can't help.
          if (status === 400 || status === 404) throw new OlxError(`OLX ${status}: ${body.slice(0, 200)}`, status);
        }
      } catch (e) {
        if (e instanceof OlxError) throw e;
        this.throwIfStopped();
        status = 0;
        body = describeError(e, this.timeoutMs);
      } finally {
        if (deadline) clearTimeout(deadline);
        this.opts.signal?.removeEventListener("abort", onStop);
      }
      if (attempt >= maxRetries) {
        throw new OlxError(
          `OLX ${status || "network"} after ${attempt + 1} attempts: ${body.slice(0, 200)}`,
          status,
          attempt + 1,
        );
      }
      const backoff = this.backoffMs(attempt, status, retryAfterMs);
      this.retries++;
      log.warn(
        `olx ${status || "network error"} on ${url} — retry ${attempt + 1}/${maxRetries} in ${(backoff / 1000).toFixed(1)}s`,
      );
      await this.sleep(backoff);
    }
  }

  offers(q: OfferQuery) {
    return this.getJson<OffersResponse>(OlxClient.buildUrl(q));
  }

  async count(q: Omit<OfferQuery, "offset" | "limit">): Promise<number> {
    const r = await this.offers({ ...q, offset: 0, limit: 1 });
    return r.metadata.visible_total_count;
  }
}
