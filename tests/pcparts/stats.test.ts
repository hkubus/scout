import "./support/env";
import { describe, test } from "node:test";
import {
  addMarketDays,
  groupQuantiles,
  marketDay,
  marketDayRange,
  marketDayStart,
  marketWindow,
  median,
  percentile,
  percentiles,
  quantileSorted,
  trimOutliers,
} from "../../server/pcparts/stats";
import { expect } from "./support/expect";

describe("quantiles", () => {
  test("type-7 linear interpolation", () => {
    expect(quantileSorted([], 0.5)).toBeNull();
    expect(quantileSorted([7], 0.5)).toBe(7);
    expect(quantileSorted([7], 0.25)).toBe(7);
    expect(quantileSorted([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantileSorted([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantileSorted([1, 2, 3, 4], 0.75)).toBe(3.25);
    expect(quantileSorted([1, 2, 3, 4, 5], 0.25)).toBe(2);
    expect(quantileSorted([10, 20, 30], 0)).toBe(10);
    expect(quantileSorted([10, 20, 30], 1)).toBe(30);
  });

  test("out-of-range and non-finite p are clamped, never NaN", () => {
    expect(quantileSorted([1, 2, 3], -1)).toBe(1);
    expect(quantileSorted([1, 2, 3], 2)).toBe(3);
    expect(quantileSorted([1, 2, 3], Number.NaN)).toBe(2);
  });

  test("percentile ignores non-finite values and does not mutate the input", () => {
    const input = [10, Number.NaN, 1, 5];
    expect(percentile(input, 0.5)).toBe(5);
    expect(input).toEqual([10, Number.NaN, 1, 5]);
    expect(percentile([], 0.5)).toBeNull();
    expect(median([10, 1, 5])).toBe(5);
  });

  test("percentiles() equals percentile() but sorts once", () => {
    const values = [42, 17, 91.5, 3.2, 55, 12.75];
    const ps = [0.1, 0.25, 0.5, 0.75, 0.9];
    expect(percentiles(values, ps)).toEqual(ps.map((p) => percentile(values, p)));
  });
});

describe("trimOutliers", () => {
  test("cuts a 1 zł and a 99 999 zł listing out of a ~1 000 zł GPU group", () => {
    const prices = [15, 950, 1000, 1020, 1050, 1080, 1100, 1200, 90000];
    const res = trimOutliers(prices);
    expect(res.rule).toBe("iqr");
    expect(res.values).toEqual([950, 1000, 1020, 1050, 1080, 1100, 1200]);
    expect(res.keptN).toBe(7);
    expect(res.droppedN).toBe(2);
    expect(res.fences!.low).toBeGreaterThan(15);
    expect(res.fences!.high).toBeLessThan(90000);
  });

  test("leaves a group with a genuine spread alone", () => {
    const prices = [350, 400, 450, 500, 550, 600, 700, 800, 900];
    expect(trimOutliers(prices).values).toEqual(prices);
  });

  test("very small groups are not trimmed", () => {
    const res = trimOutliers([100, 100, 9000]);
    expect(res.rule).toBe("small");
    expect(res.values).toEqual([100, 100, 9000]);
    expect(res.fences).toBeNull();
  });

  test("k = 0 disables trimming", () => {
    const res = trimOutliers([15, 1000, 1000, 1000, 90000], { k: 0 });
    expect(res.rule).toBe("off");
    expect(res.keptN).toBe(5);
  });

  test("a group where half the prices are identical is not trimmed", () => {
    const flat = trimOutliers([100, 100, 100, 100, 100, 100, 100, 100, 100, 500]);
    expect(flat.rule).toBe("flat");
    expect(flat.fences).toBeNull();
    expect(flat.keptN).toBe(10);
  });

  test("never erases a group", () => {
    for (const prices of [[1, 2, 3, 4, 5], [0.5, 1000, 1000, 1000, 1e6], [5, 5, 5, 5, 5, 5]]) {
      expect(trimOutliers(prices).keptN).toBeGreaterThan(0);
    }
  });

  test("optional price floor drops junk whatever the fences say", () => {
    const res = trimOutliers([1.6, 40, 42, 45, 48, 50], { k: 0, minValue: 5 });
    expect(res.values).toEqual([40, 42, 45, 48, 50]);
    expect(res.droppedN).toBe(1);
  });

  test("sorts and ignores non-finite values", () => {
    const res = trimOutliers([1200, Number.NaN, 1000, Number.POSITIVE_INFINITY, 1050]);
    expect(res.values).toEqual([1000, 1050, 1200]);
  });
});

describe("groupQuantiles", () => {
  test("publishes nothing below minN", () => {
    const one = groupQuantiles([1234], [0.25, 0.5, 0.75], { minN: 3 });
    expect(one).toEqual({ n: 1, keptN: 1, q: [null, null, null] });
    const two = groupQuantiles([100, 900], [0.5], { minN: 3 });
    expect(two.q).toEqual([null]);
    const three = groupQuantiles([100, 110, 120], [0.5], { minN: 3 });
    expect(three.q).toEqual([110]);
  });

  test("empty group", () => {
    expect(groupQuantiles([], [0.5], { minN: 1 })).toEqual({ n: 0, keptN: 0, q: [null] });
  });

  test("trimming recovers the quantiles of the clean group", () => {
    const core = [55, 55, 58, 60, 60, 60, 62, 62, 65, 65, 65, 68, 70, 70, 72, 75, 78, 80, 85, 90];
    const dirty = [1.5, ...core, 400];
    const ps = [0.25, 0.5, 0.75];
    const clean = groupQuantiles(core, ps, { k: 0, minN: 1 });
    const plain = groupQuantiles(dirty, ps, { k: 0, minN: 3 });
    const robust = groupQuantiles(dirty, ps, { k: 1.5, minN: 3 });
    expect(plain.q).toEqual([60, 65, 74.25]);
    expect(robust.q).toEqual(clean.q);
    expect(robust.q).toEqual([60, 65, 72.75]);
    expect(robust.n).toBe(22);
    expect(robust.keptN).toBe(20);
  });

  test("refuses to publish when trimming leaves too few observations", () => {
    const prices = [95, 100, 100, 100, 105, 1000];
    expect(groupQuantiles(prices, [0.5], { k: 1.5, minN: 5 })).toEqual({ n: 6, keptN: 5, q: [100] });
    expect(groupQuantiles(prices, [0.5], { k: 1.5, minN: 6 })).toEqual({ n: 6, keptN: 5, q: [null] });
    expect(groupQuantiles(prices, [0.5], { k: 0, minN: 6 }).q).toEqual([100]);
  });
});

describe("market days (Europe/Warsaw)", () => {
  test("marketDay uses the Warsaw calendar day, not UTC", () => {
    expect(marketDay(new Date("2026-11-23T22:59:59.999Z"))).toBe("2026-11-23");
    expect(marketDay(new Date("2026-11-23T23:00:00.000Z"))).toBe("2026-11-24");
    expect(marketDay(new Date("2026-07-15T21:59:59.999Z"))).toBe("2026-07-15");
    expect(marketDay(new Date("2026-07-15T22:00:00.000Z"))).toBe("2026-07-16");
  });

  test("marketDayStart is local midnight expressed in UTC", () => {
    expect(marketDayStart("2026-11-23").toISOString()).toBe("2026-11-22T23:00:00.000Z");
    expect(marketDayStart("2026-07-15").toISOString()).toBe("2026-07-14T22:00:00.000Z");
    expect(marketDayStart("2026-10-25").toISOString()).toBe("2026-10-24T22:00:00.000Z");
    expect(marketDayStart("2026-10-26").toISOString()).toBe("2026-10-25T23:00:00.000Z");
    expect(marketDayStart("2026-03-29").toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(marketDayStart("2026-03-30").toISOString()).toBe("2026-03-29T22:00:00.000Z");
  });

  test("marketDayStart round-trips through marketDay", () => {
    const days = ["2026-01-01", "2026-03-28", "2026-03-29", "2026-03-30", "2026-07-15", "2026-10-24", "2026-10-25", "2026-10-26", "2026-12-31"];
    for (const day of days) expect(marketDay(marketDayStart(day))).toBe(day);
  });

  test("addMarketDays counts calendar days, not 24 h periods", () => {
    expect(addMarketDays("2026-11-23", 1)).toBe("2026-11-24");
    expect(addMarketDays("2026-11-23", -1)).toBe("2026-11-22");
    expect(addMarketDays("2026-03-28", 1)).toBe("2026-03-29");
    expect(addMarketDays("2026-10-24", 1)).toBe("2026-10-25");
    expect(addMarketDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addMarketDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addMarketDays("2026-11-23", -29)).toBe("2026-10-25");
  });

  test("marketDayRange is a half-open range covering exactly one Warsaw day", () => {
    const d = marketDayRange("2026-11-23");
    expect(d).toEqual({ from: "2026-11-22T23:00:00.000Z", to: "2026-11-23T23:00:00.000Z" });
    for (let hour = 0; hour < 24; hour++) {
      const at = Date.parse(d.from) + hour * 3600_000;
      expect(at >= Date.parse(d.from) && at < Date.parse(d.to)).toBe(true);
      expect(marketDay(new Date(at))).toBe("2026-11-23");
    }
    expect(Date.parse(d.to) - Date.parse(d.from)).toBe(24 * 3600_000);
    expect(Date.parse(marketDayRange("2026-03-29").to) - Date.parse(marketDayRange("2026-03-29").from)).toBe(23 * 3600_000);
  });

  test("marketWindow ends with the given day and spans statsWindowDays days", () => {
    const w = marketWindow("2026-11-23", 30);
    expect(w.toDay).toBe("2026-11-23");
    expect(w.fromDay).toBe("2026-10-25");
    expect(w.from).toBe(marketDayStart("2026-10-25").toISOString());
    expect(w.to).toBe(marketDayRange("2026-11-23").to);
    expect(w.from).toBe("2026-10-24T22:00:00.000Z");
    expect(w.to).toBe("2026-11-23T23:00:00.000Z");
    expect(marketWindow("2026-11-23", 1).fromDay).toBe("2026-11-23");
  });
});
