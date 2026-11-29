import { describe, test } from "node:test";
import { expect } from "./pcparts/support/expect";
import {
  bandPath,
  barLayout,
  compact,
  compactPln,
  collapseTail,
  histogram,
  labelAnchors,
  linePath,
  linearScale,
  logScale,
  niceTicks,
  paddedExtent,
  pointAt,
  pointXs,
  seriesClass,
  slotAt,
  subcatSeries,
  thinLabels,
  threeTicks,
  trailingMean,
  weekOverWeek,
  xLabelIndices,
} from "../src/charts/scale";
import { age, axisDay, count, duration, medianAge, money, share, shortDays, signed, tipDay, when } from "../src/charts/format";

describe("scales and ticks", () => {
  test("linearScale maps and inverts direction; a flat domain sits in the middle", () => {
    const y = linearScale([0, 100], [200, 0]);
    expect(y(0)).toBe(200);
    expect(y(50)).toBe(100);
    expect(linearScale([5, 5], [0, 10])(5)).toBe(5);
  });

  test("paddedExtent pads flat series by 5% and bars start at zero", () => {
    expect(paddedExtent([100, 100])).toEqual([95, 105]);
    expect(paddedExtent([10, 20], { zero: true })[0]).toBe(0);
    expect(paddedExtent([])).toEqual([0, 1]);
    expect(paddedExtent([null, 7, undefined, 7])).toEqual([6.65, 7.35]);
  });

  test("threeTicks gives three round gridlines covering the data", () => {
    expect(threeTicks([0, 100])).toEqual({ domain: [0, 100], ticks: [0, 50, 100] });
    const t = threeTicks([1180, 1990]);
    expect(t.ticks).toEqual([1000, 1500, 2000]);
    const u = threeTicks([1990, 2400]);
    expect(u.domain[0]).toBeLessThanOrEqual(1990);
    expect(u.domain[1]).toBeGreaterThanOrEqual(2400);
    expect(u.ticks).toHaveLength(3);
  });

  test("niceTicks runs from zero to at least the max", () => {
    expect(niceTicks(95)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(0)).toEqual([0]);
  });

  test("x labels: first, middle and last", () => {
    expect(xLabelIndices(0)).toEqual([]);
    expect(xLabelIndices(1)).toEqual([0]);
    expect(xLabelIndices(2)).toEqual([0, 1]);
    expect(xLabelIndices(30)).toEqual([0, 14, 29]);
  });

  test("pointer lookups clamp to the data", () => {
    expect(slotAt(0, 100, 4)).toBe(0);
    expect(slotAt(99, 100, 4)).toBe(3);
    expect(slotAt(500, 100, 4)).toBe(3);
    expect(pointAt(50, 100, 3)).toBe(1);
    expect(pointAt(-5, 100, 3)).toBe(0);
    expect(slotAt(10, 100, 0)).toBe(-1);
  });
});

describe("paths and layout", () => {
  test("linePath breaks at missing values", () => {
    expect(linePath([0, 10, 20, 30], [1, null, 3, 4])).toBe("M0 1M20 3L30 4");
    expect(linePath([], [])).toBe("");
  });

  test("bandPath closes one polygon per run of complete points", () => {
    const d = bandPath([0, 10, 20], [5, 5, null], [1, 1, 2]);
    expect(d).toBe("M0 1L10 1L10 5L0 5Z");
    expect(bandPath([0, 10, 20, 30], [5, null, 5, 5], [1, 1, 1, 1]).match(/Z/g)).toHaveLength(2);
  });

  test("pointXs spans the plot edge to edge", () => {
    expect(pointXs(3, 0, 100)).toEqual([0, 50, 100]);
    expect(pointXs(1, 0, 100)).toEqual([50]);
  });

  test("barLayout keeps grouped bars inside their slot", () => {
    const l = barLayout(10, 500, 2);
    expect(l.slot).toBe(50);
    for (let i = 0; i < 10; i++) {
      expect(l.x(i, 0)).toBeGreaterThanOrEqual(i * 50);
      expect(l.x(i, 1) + l.bar).toBeLessThanOrEqual((i + 1) * 50 + 1e-9);
    }
    expect(l.center(0)).toBe(25);
  });

  test("histogram counts every value in round buckets", () => {
    const values = Array.from({ length: 200 }, (_, i) => 1000 + i * 10);
    const h = histogram(values);
    expect(h.reduce((a, b) => a + b.n, 0)).toBe(200);
    const width = h[0]!.hi - h[0]!.lo;
    expect([10, 20, 25, 50, 100, 200, 250, 500]).toContain(width);
    expect(histogram([])).toEqual([]);
    expect(histogram([5, 5, 5])).toEqual([{ lo: 5, hi: 5, n: 3 }]);
  });

  test("weekOverWeek and trailingMean need full windows", () => {
    expect(weekOverWeek([1, 2, 3]).delta).toBeNull();
    const w = weekOverWeek([...Array(7).fill(10), ...Array(7).fill(12)]);
    expect(w.delta).toBeCloseTo(0.2);
    expect(trailingMean([1, 2, 3, 4], 2)).toEqual([null, 1.5, 2.5, 3.5]);
  });

  test("collapseTail folds the small rows", () => {
    const r = collapseTail([{ n: 5 }, { n: 4 }, { n: 1 }, { n: 1 }], 2);
    expect(r.rows).toHaveLength(2);
    expect(r.tail).toEqual({ n: 2, count: 2 });
  });

  test("logScale spans the data with round ticks", () => {
    const s = logScale(120, 28000);
    expect(s.lo).toBeLessThanOrEqual(120);
    expect(s.hi).toBeGreaterThanOrEqual(28000);
    expect(s.pos(s.lo)).toBe(0);
    expect(s.pos(s.hi)).toBe(1);
  });

  test("labelAnchors pins labels that would leave the plot to its ends", () => {
    expect(labelAnchors([0, 0.5, 1], [40, 40, 40], 200)).toEqual(["start", "middle", "end"]);
    expect(labelAnchors([0.5], [300], 200)).toEqual(["start"]);
  });

  test("thinLabels uses the anchors the labels are drawn with", () => {
    // "100 zł" pinned to the left end and "1k zł" pinned to the right end of a 100 px track
    // overlap, though centred on their ticks they would not.
    const at = [0, 1];
    const widths = [50, 60];
    expect(thinLabels(at, widths, 100)).toEqual([0, 1]);
    expect(thinLabels(at, widths, 100, 6, labelAnchors(at, widths, 100))).toEqual([1]);
    // With room, both ends survive.
    expect(thinLabels(at, widths, 300, 6, labelAnchors(at, widths, 300))).toEqual([0, 1]);
  });

  test("thinLabels keeps the last label", () => {
    const kept = thinLabels([0, 0.1, 0.2, 0.95, 1], [40, 40, 40, 40, 40], 300);
    expect(kept[kept.length - 1]).toBe(4);
    expect(kept).not.toContain(3);
  });
});

describe("palette: colour follows the entity", () => {
  test("the eight big subcategories own the eight slots", () => {
    const slugs = ["gpu", "cpu", "ram", "psu", "mobo", "disk", "cooling", "case"];
    expect(slugs.map(subcatSeries)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test("everything else is 'other', never a reused slot", () => {
    expect(subcatSeries("laptop-screen")).toBe("other");
    expect(subcatSeries("optical")).toBe("other");
    expect(subcatSeries(null)).toBe("other");
    expect(seriesClass("ram")).toBe("viz-c2");
    expect(seriesClass("laptop-battery")).toBe("viz-cother");
  });
});

describe("format", () => {
  test("money keeps a decimal under 100 zł and groups thousands", () => {
    expect(money(6.5)).toBe("6,5 zł");
    expect(money(1899)).toBe("1899 zł");
    expect(money(18990)).toBe("18 990 zł");
    expect(money(null)).toBe("—");
    expect(count(74679)).toBe("74 679");
  });

  test("signed uses a real minus sign", () => {
    expect(signed(-0.042)).toBe("−4,2%");
    expect(signed(0.018)).toBe("+1,8%");
    expect(signed(0)).toBe("0,0%");
    expect(signed(0, 0)).toBe("0%");
  });

  test("durations and ages read as words", () => {
    expect(duration(0.5)).toBe("12 h");
    expect(duration(3.21)).toBe("3,2 days");
    expect(duration(800)).toBe("2,2 years");
    expect(shortDays(3.24)).toBe("3,2 d");
    expect(share(0.4567, 1)).toBe("45,7%");
    expect(duration(120)).toBe("4 months");
    expect(shortDays(41)).toBe("41 d");
    expect(age(400)).toBe("13 months");
  });

  test("the median listing age reads the same on Market and Supply", () => {
    expect(medianAge(99.34)).toBe("3 months");
    expect(medianAge(47.15)).toBe("47 days");
    expect(medianAge(0.4)).toBe("under a day");
    expect(medianAge(800)).toBe("2,2 years");
    expect(medianAge(null)).toBe("—");
  });

  test("days are Polish, like Scout's labels, on axes and in tooltips alike", () => {
    expect(axisDay("2026-10-03")).toBe("03 paź");
    expect(tipDay("2026-10-03")).toBe("03 paź 2026");
    expect(when("2026-10-03T12:05:00")).toBe("3 paź 2026, 12:05");
  });

  test("compact axis labels use k and M, not Polish tys.", () => {
    expect(compact(950)).toBe("950");
    expect(compact(1500)).toBe("1,5k");
    expect(compact(20000)).toBe("20k");
    expect(compact(1_200_000)).toBe("1,2M");
    expect(compactPln(1000)).toBe("1k zł");
  });
});
