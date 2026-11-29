import { setTimeout as delay } from "node:timers/promises";
import { config } from "./index";
import { log } from "./log";

/** Jev image limits: each side 280..1568 px, total 78,400..2,458,624 px, jpeg/png only. */
const MIN_SIDE = 280;
const MAX_SIDE = 1568;
const MIN_PIXELS = 78_400;
const MAX_PIXELS = 2_458_624;

export type PhotoRef = { link: string; w: number; h: number };

/** Pick a target size that keeps aspect ratio and fits Jev's limits (long side ~1000px). */
export function targetSize(w: number, h: number, longSide = 1000): { w: number; h: number } | null {
  if (!w || !h) return { w: longSide, h: Math.round(longSide * 0.75) };
  const scale = Math.min(1, longSide / Math.max(w, h));
  const tw = Math.round(w * scale);
  const th = Math.round(h * scale);
  if (Math.min(tw, th) < MIN_SIDE || Math.max(tw, th) > MAX_SIDE) return null;
  return { w: tw, h: th };
}

/** Read width/height from a JPEG (SOFn marker) or PNG (IHDR) buffer. */
export function imageSize(buf: Uint8Array): { w: number; h: number; format: "jpeg" | "png" } | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    // 8-byte signature, 4-byte length, 4-byte "IHDR", then width/height.
    if (buf.length < 24) return null;
    if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const w = dv.getUint32(16);
    const h = dv.getUint32(20);
    return w && h ? { w, h, format: "png" } : null;
  }
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    // Standalone markers (RSTn, TEM) carry no length field.
    if ((marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = (buf[i + 2]! << 8) | buf[i + 3]!;
    if (len < 2) return null;
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const h = (buf[i + 5]! << 8) | buf[i + 6]!;
      const w = (buf[i + 7]! << 8) | buf[i + 8]!;
      return w && h ? { w, h, format: "jpeg" } : null;
    }
    i += 2 + len;
  }
  return null;
}

export type PhotoFetchOptions = {
  fetcher?: typeof fetch;
  /** Per-request timeout (default config.photoTimeoutMs). */
  timeoutMs?: number;
  /** Reject bigger bodies without buffering them (default config.photoMaxBytes). */
  maxBytes?: number;
  /** Parallel requests (default config.photoConcurrency). */
  concurrency?: number;
  /** Extra attempts for 429/5xx/network errors (default 1). */
  retries?: number;
};

/** Read at most `maxBytes` from a response body; null when it is bigger (download stopped early). */
export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) return null;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released by cancel() */
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Download up to `max` listing photos as base64 data URLs that Jev accepts.
 *
 * Candidates are fetched in parallel (bounded, default 3) and only the first `max` usable ones
 * are kept, so a listing with a broken or huge first photo still gets a second one. Every
 * request has a timeout and a body-size cap; transient failures are retried once.
 */
export async function fetchPhotos(photos: PhotoRef[], max = 2, opts: PhotoFetchOptions | typeof fetch = {}): Promise<string[]> {
  const o: PhotoFetchOptions = typeof opts === "function" ? { fetcher: opts } : opts;
  const fetcher = o.fetcher ?? fetch;
  const timeoutMs = o.timeoutMs ?? config.photoTimeoutMs;
  const maxBytes = o.maxBytes ?? config.photoMaxBytes;
  const concurrency = Math.max(1, o.concurrency ?? config.photoConcurrency);
  const retries = Math.max(0, o.retries ?? 1);
  if (max <= 0 || !photos.length) return [];

  // One candidate per distinct URL: OLX repeats photos in its gallery payloads.
  const seen = new Set<string>();
  const candidates: { url: string; w: number; h: number }[] = [];
  for (const p of photos) {
    const size = targetSize(p.w, p.h);
    if (!size || !p.link) continue;
    const url = p.link.replace("{width}", String(size.w)).replace("{height}", String(size.h));
    if (seen.has(url)) continue;
    seen.add(url);
    candidates.push({ url, w: size.w, h: size.h });
    if (candidates.length >= Math.max(max * 2, 4)) break;
  }

  // Results keep candidate order (so the first photo stays first) even though requests overlap.
  const slots: (string | null)[] = Array.from({ length: candidates.length }, () => null);
  let found = 0;
  let next = 0;

  const attempt = async (url: string): Promise<string | null> => {
    for (let i = 0; i <= retries; i++) {
      if (i > 0) await delay(250 * i);
      let res: Response;
      try {
        res = await fetcher(url, {
          headers: { Accept: "image/jpeg,image/png;q=0.9", "Accept-Encoding": "identity" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (i === retries) log.warn("photo fetch failed", { url, error: String((e as Error).message ?? e), retries: i });
        continue;
      }
      if (!res.ok) {
        // Drain so the connection can be reused, then decide whether to retry.
        await res.body?.cancel().catch(() => {});
        if (RETRYABLE.has(res.status) && i < retries) {
          log.debug("photo fetch retry", { url, status: res.status, attempt: i + 1 });
          continue;
        }
        log.debug("photo fetch skipped", { url, status: res.status });
        return null;
      }
      const type = res.headers.get("content-type") ?? "";
      if (type && !/^image\/(jpeg|png)/i.test(type)) {
        await res.body?.cancel().catch(() => {});
        log.debug("photo fetch skipped", { url, reason: `content-type ${type}` });
        return null;
      }
      let buf: Uint8Array | null;
      try {
        buf = await readCapped(res, maxBytes);
      } catch (e) {
        if (i === retries) log.warn("photo read failed", { url, error: String((e as Error).message ?? e) });
        continue;
      }
      if (!buf) {
        log.debug("photo fetch skipped", { url, reason: `bigger than ${maxBytes} B` });
        return null;
      }
      const dim = imageSize(buf);
      // webp/avif or garbage
      if (!dim) {
        log.debug("photo fetch skipped", { url, reason: "not jpeg/png" });
        return null;
      }
      const { w, h } = dim;
      if (Math.min(w, h) < MIN_SIDE || Math.max(w, h) > MAX_SIDE || w * h < MIN_PIXELS || w * h > MAX_PIXELS) {
        log.debug("photo fetch skipped", { url, reason: `bad size ${w}x${h}` });
        return null;
      }
      return `data:image/${dim.format};base64,${Buffer.from(buf).toString("base64")}`;
    }
    return null;
  };

  const worker = async () => {
    while (found < max) {
      const i = next++;
      const c = candidates[i];
      if (!c) return;
      const data = await attempt(c.url);
      // Drop anything that finished after we already had enough.
      if (data && found < max) {
        slots[i] = data;
        found++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  return slots.filter((s): s is string => s !== null).slice(0, max);
}
