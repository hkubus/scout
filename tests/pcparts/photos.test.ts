import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import { fetchPhotos, imageSize, readCapped, targetSize, type PhotoRef } from "../../server/pcparts/photos";

/** Minimal but structurally valid JPEG: SOI, APP0, SOF0 with the given size, EOI. */
function jpeg(w: number, h: number, pad = 0): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x03, 0, 0, 0,
    ...new Array(pad).fill(0),
    0xff, 0xd9,
  ]);
}

/** Minimal PNG: signature, IHDR chunk header, width/height, IEND. */
function png(w: number, h: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(buf.buffer).setUint32(16, w);
  new DataView(buf.buffer).setUint32(20, h);
  return buf;
}

const ref = (id: number, w = 1200, h = 900): PhotoRef => ({ link: `https://img.olx.test/${id}/image;s={width}x{height}.jpg`, w, h });

describe("targetSize", () => {
  test("scales the long side to ~1000px and keeps the aspect ratio", () => {
    expect(targetSize(4000, 3000)).toEqual({ w: 1000, h: 750 });
    expect(targetSize(3000, 4000)).toEqual({ w: 750, h: 1000 });
    expect(targetSize(500, 400)).toEqual({ w: 500, h: 400 }); // already small enough
  });

  test("unknown dimensions fall back to a 4:3 box, extreme ratios are rejected", () => {
    expect(targetSize(0, 0)).toEqual({ w: 1000, h: 750 });
    expect(targetSize(4000, 200)).toBeNull(); // 1000x50: too thin for Jev
  });
});

describe("imageSize", () => {
  test("reads JPEG and PNG dimensions", () => {
    expect(imageSize(jpeg(400, 300))).toEqual({ w: 400, h: 300, format: "jpeg" });
    expect(imageSize(png(640, 480))).toEqual({ w: 640, h: 480, format: "png" });
  });

  test("rejects webp/avif/garbage and truncated buffers", () => {
    expect(imageSize(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toBeNull(); // RIFF (webp)
    expect(imageSize(new Uint8Array([0x00, 0x00, 0x00, 0x1c]))).toBeNull(); // avif
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull(); // truncated JPEG
    expect(imageSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // truncated PNG
    expect(imageSize(new Uint8Array())).toBeNull();
  });
});

describe("readCapped", () => {
  test("reads a small body fully", async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    const out = await readCapped(new Response(body as unknown as BodyInit), 100);
    expect(out).toEqual(body);
  });

  test("refuses a body bigger than the cap, before buffering it", async () => {
    expect(await readCapped(new Response(new Uint8Array([1, 2, 3, 4]) as unknown as BodyInit), 2)).toBeNull();
    const declared = new Response(new Uint8Array(4) as unknown as BodyInit, { headers: { "content-length": "999999" } });
    expect(await readCapped(declared, 1_000)).toBeNull();
  });
});

describe("fetchPhotos", () => {
  test("returns base64 data URLs for the first usable photos", async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(jpeg(800, 600) as unknown as BodyInit, { headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    const out = await fetchPhotos([ref(1), ref(2), ref(3)], 2, { fetcher });
    expect(out).toHaveLength(2);
    for (const d of out) expect(d.startsWith("data:image/jpeg;base64,")).toBe(true);
    // The size placeholders are filled in from targetSize (1200x900 -> 1000x750).
    expect(calls[0]).toBe("https://img.olx.test/1/image;s=1000x750.jpg");
    expect(Buffer.from(out[0]!.split(",")[1]!, "base64")).toEqual(Buffer.from(jpeg(800, 600)));
  });

  test("skips broken photos instead of returning nothing", async () => {
    const fetcher = (async (url: string | URL) => {
      if (String(url).includes("/1/")) return new Response("nope", { status: 404 });
      return new Response(png(640, 480) as unknown as BodyInit, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const out = await fetchPhotos([ref(1), ref(2)], 1, { fetcher });
    expect(out).toHaveLength(1);
    expect(out[0]!.startsWith("data:image/png;base64,")).toBe(true);
  });

  test("fetches candidates in parallel, up to the concurrency", async () => {
    // Counted, not timed: how many requests are open at once (a loaded CI box can't flake this).
    const run = async (concurrency: number) => {
      let open = 0;
      let peak = 0;
      const fetcher = (async () => {
        open++;
        peak = Math.max(peak, open);
        await new Promise((r) => setTimeout(r, 5));
        open--;
        return new Response(jpeg(800, 600) as unknown as BodyInit);
      }) as unknown as typeof fetch;
      const out = await fetchPhotos([ref(1), ref(2), ref(3), ref(4), ref(5), ref(6)], 6, { fetcher, concurrency });
      expect(out).toHaveLength(6);
      return peak;
    };
    expect(await run(4)).toBe(4);
    expect(await run(1)).toBe(1);
  });

  test("stops early once enough photos were found", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return new Response(jpeg(800, 600) as unknown as BodyInit);
    }) as unknown as typeof fetch;
    await fetchPhotos([ref(1), ref(2), ref(3), ref(4), ref(5), ref(6)], 2, { fetcher, concurrency: 1 });
    expect(calls).toBe(2);
  });

  test("retries a transient failure once", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      if (calls === 1) return new Response("busy", { status: 429 });
      return new Response(jpeg(800, 600) as unknown as BodyInit);
    }) as unknown as typeof fetch;
    const out = await fetchPhotos([ref(1)], 1, { fetcher, retries: 1 });
    expect(calls).toBe(2);
    expect(out).toHaveLength(1);
  });

  test("gives up on a slow host after the timeout", async () => {
    const fetcher = ((url: string, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError")));
      })) as unknown as typeof fetch;
    const t = performance.now();
    const out = await fetchPhotos([ref(1)], 1, { fetcher, timeoutMs: 50, retries: 0 });
    expect(out).toEqual([]);
    expect(performance.now() - t).toBeLessThan(2_000);
  });

  test("rejects images bigger than the byte cap", async () => {
    const fetcher = (async () => new Response(jpeg(800, 600, 5000) as unknown as BodyInit, { headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
    expect(await fetchPhotos([ref(1)], 1, { fetcher, maxBytes: 100 })).toEqual([]);
  });

  test("skips non-image content types and duplicate URLs", async () => {
    const fetcher = (async () => new Response("<html></html>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    expect(await fetchPhotos([ref(1), ref(1)], 2, { fetcher })).toEqual([]);
  });

  test("does nothing without candidates", async () => {
    expect(await fetchPhotos([], 2)).toEqual([]);
    expect(await fetchPhotos([ref(1)], 0)).toEqual([]);
    expect(await fetchPhotos([{ link: "", w: 1200, h: 900 }], 2)).toEqual([]);
  });
});
