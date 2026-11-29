import "./support/env";
import { describe, test } from "node:test";
import { catalogVersion, RESOLVE_LIMIT_MAX, resolveTitle, titleMatch } from "../../server/pcparts";
import { expect } from "./support/expect";

describe("resolveTitle", () => {
  test("an exact title names one product", () => {
    const r = resolveTitle("RTX 3060 12GB Gigabyte");
    expect(r.confidence).toBe("exact");
    expect(r.reason).toBeNull();
    expect(r.match).toEqual({ key: "gpu:rtx-3060-12gb", name: expect.any(String), subcat: "gpu", score: expect.any(Number) });
    expect(r.candidates[0]!.key).toBe("gpu:rtx-3060-12gb");
    expect(r.catalogVersion).toBe(catalogVersion());
  });

  test("a precomputed catalog version is used as given, the answer unchanged", () => {
    const given = resolveTitle("RTX 3060 12GB Gigabyte", { catalogVersion: "0123456789" });
    const computed = resolveTitle("RTX 3060 12GB Gigabyte");
    expect(given.catalogVersion).toBe("0123456789");
    expect({ ...given, catalogVersion: computed.catalogVersion }).toEqual(computed);
  });

  test("the VRAM stated anywhere in the title breaks a tie of variants", () => {
    const title = "Karta graficzna Geforce GTX 1060 Asus Strix Gaming 6GB";
    const r = resolveTitle(title);
    expect(r).toMatchObject({ confidence: "exact", reason: "vram_tiebreak", match: { key: "gpu:gtx-1060-6gb" } });
    expect(titleMatch("gpu", title)).toBe("gtx-1060-6gb");
    expect(r.candidates[0]).toEqual(r.match!);
    expect(r.candidates.map((c) => c.key)).toContain("gpu:gtx-1060-3gb");
    expect(new Set(r.candidates.map((c) => c.key)).size).toBe(r.candidates.length);
    expect(resolveTitle(title, { limit: 1 }).candidates).toEqual([r.match!]);
    expect(resolveTitle(title, { limit: 0 }).candidates).toEqual([]);
  });

  test("a tie without a stated VRAM stays ambiguous, with both variants as candidates", () => {
    const r = resolveTitle("Radeon RX 570 stan Bardzo Dobry", { subcat: "gpu" });
    expect(r.confidence).toBe("ambiguous");
    expect(r.reason).toBe("tie");
    expect(r.match).toBeNull();
    expect(r.candidates[0]!.score).toBe(r.candidates[1]!.score);
  });

  test("a laptop part is refused, never tiebroken", () => {
    const r = resolveTitle("Laptop Lenovo RTX 3060 mobile");
    expect(r).toMatchObject({ confidence: "ambiguous", reason: "mobile_or_laptop", match: null });
  });

  test("a whole-PC title naming a GPU and a CPU is ambiguous without a subcat", () => {
    const title = "i5-12400F + RTX 3060 12GB zestaw";
    expect(resolveTitle(title)).toMatchObject({ confidence: "ambiguous", reason: "multiple_types", match: null });
    expect(resolveTitle(title, { subcat: "gpu" })).toMatchObject({ confidence: "exact", match: { key: "gpu:rtx-3060-12gb" } });
    expect(resolveTitle(title, { subcat: "cpu" })).toMatchObject({ confidence: "exact", match: { key: "cpu:i5-12400f" } });
    const r = resolveTitle(title);
    expect([...new Set(r.candidates.map((c) => c.subcat))].sort()).toEqual(["cpu", "gpu"]);
  });

  test("nothing, something weak, an unsupported subcategory", () => {
    expect(resolveTitle("asdf qwerty")).toMatchObject({ confidence: "none", reason: "no_mentions", candidates: [] });
    const weak = resolveTitle("MSI 3060");
    expect(weak.confidence).toBe("weak");
    expect(weak.reason).toBe("below_threshold");
    expect(weak.candidates.length).toBeGreaterThan(0);
    expect(resolveTitle("Kingston Fury 16GB DDR4", { subcat: "ram" })).toEqual({
      confidence: "unsupported",
      reason: "unsupported_subcat",
      match: null,
      candidates: [],
      catalogVersion: catalogVersion(),
    });
  });

  test("a Xeon generation the catalog lacks is never answered with another generation", () => {
    for (const [title, key] of [
      ["Intel Xeon E5-1620 v3", "cpu:xeon-e5-1620v3"],
      ["Xeon E5 1620V4 LGA 2011-3", "cpu:xeon-e5-1620v4"],
      ["Intel Xeon E3-1220 v5 4 rdzenie", "cpu:xeon-e3-1220v5"],
      ["Procesor Intel Xeon E3-1225v6", "cpu:xeon-e3-1225v6"],
      ["Xeon E5-2680 v4 14 rdzeni", "cpu:xeon-e5-2680v4"],
      ["Xeon E5-1650 v2", "cpu:xeon-e5-1650v2"],
    ] as const) {
      expect(resolveTitle(title, { subcat: "cpu" })).toMatchObject({ confidence: "exact", match: { key } });
    }
    const v3 = resolveTitle("Xeon E5-1680 v3", { subcat: "cpu" });
    expect(v3).toMatchObject({ confidence: "weak", match: null });
    expect(v3.candidates[0]?.key).toBe("cpu:xeon-e5-1680v2");
    expect(resolveTitle("Xeon E3-1230 v4", { subcat: "cpu" })).toMatchObject({ confidence: "weak", match: null });
    expect(resolveTitle("Xeon E3-1230", { subcat: "cpu" })).toMatchObject({ confidence: "exact", match: { key: "cpu:xeon-e3-1230" } });
  });

  test("a title that leads with another part or a bundle names no price", () => {
    for (const title of [
      "Chłodzenie wentylator do karty RTX 3060 12GB",
      "Płyta główna MSI B450 Tomahawk + Ryzen 5 3600",
      "Pamięć RAM DDR4 16GB do i5-12400F",
      "Zestaw komputer gamingowy z RTX 3060 12GB",
      "Cooler do procesora i7-4790K",
    ]) {
      const r = resolveTitle(title);
      expect([title, r.confidence, r.reason, r.match]).toEqual([title, "ambiguous", "other_part_context", null]);
      expect(r.candidates.length).toBeGreaterThan(0);
    }
    for (const [title, key] of [
      ["Procesor Intel Core i5-12400F z chłodzeniem BOX", "cpu:i5-12400f"],
      ["Karta graficzna RTX 3060 12GB Gigabyte, chłodzenie wodne", "gpu:rtx-3060-12gb"],
      ["Karta Graficzna Chłodzenie Wodne RTX 3060 12GB", "gpu:rtx-3060-12gb"],
      ["Gigabyte RTX 3060 Windforce OC 12GB", "gpu:rtx-3060-12gb"],
    ] as const) {
      expect(resolveTitle(title)).toMatchObject({ confidence: "exact", match: { key } });
    }
  });

  test("limit bounds the candidates, best first", () => {
    expect(resolveTitle("RTX 3060", { limit: 0 }).candidates).toEqual([]);
    expect(resolveTitle("RTX 3060", { limit: 1 }).candidates).toHaveLength(1);
    const many = resolveTitle("RTX 3060 3070 3080 GTX 1060 1070 1080 RX 580 570", { limit: 1000 });
    expect(many.candidates.length).toBeLessThanOrEqual(RESOLVE_LIMIT_MAX);
    const scores = many.candidates.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  test("a batch of 100 titles resolves in well under a second", () => {
    const titles = Array.from({ length: 100 }, (_, i) => `RTX ${3050 + (i % 4) * 10} ${i % 2 ? "12GB" : "8GB"} Gigabyte Gaming OC ${i}`);
    resolveTitle(titles[0]!);
    const t = performance.now();
    for (const title of titles) resolveTitle(title);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});
