import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import {
  extractLotCount,
  findLotHits,
  normalizeLotText,
  reconcileQuantity,
  deaccent,
  evidenceNamesTitle,
} from "../../server/pcparts/lots";

const title = (t: string, opts: Parameters<typeof extractLotCount>[1] = {}) => extractLotCount({ title: t }, opts);

describe("extractLotCount: explicit count words", () => {
  for (const [t, n] of [
    ["Zestaw 100 sztuk Dysk Toshiba 18TB SATA3 3,5\"", 100],
    ["Wentylatory Corsair QL120 RGB czarne 9 sztuk", 9],
    ["Dysk WD 500GB WD5003AZEX - 2 sztuki", 2],
    ["Procesory Intel Celeron, Xeon, Core .Całość 12sztuk", 12],
    ["Dysk WD 500GB (4szt.)", 4],
    ["Zasilacz 5VDC 10W - 10 sztuk.", 10],
    ["Nowe dyski SSD 256 Patriot M.2 szt.8", 8],
    ["Procesory do komputera  Szt 6", 6],
    ["Karta graficzna sztuk 2", 2],
    ["Wentylatory RGB 200mm / 2st.", 2],
    ["Bundle ładowarek Apple - 4 sztuki, w tym fabrycznie zapakowana", 4],
    ["Zasilacz 2 sztuki Led V-Tac 150W", 2],
  ] as const) {
    test(`${t} → ${n}`, () => {
      const r = title(t);
      expect(r.count).toBe(n);
      expect(r.source).toBe("title");
      expect(r.evidence).not.toBeNull();
    });
  }

  test("a lot of 100 says so, and the evidence says which words", () => {
    const r = title("Zestaw 100 sztuk Dysk twardy Toshiba 18TB");
    expect(r.count).toBe(100);
    expect(r.evidence).toContain("100 sztuk");
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
  });
});

describe("extractLotCount: kits, multipliers and number words", () => {
  for (const [t, n, subcat] of [
    ["komplet 4 szt", 4, undefined],
    ["3-pack Corsair AF120", 3, undefined],
    ["Zestaw 4× wentylatory Genesis 120 mm ARGB", 4, "cooling"],
    ["2x Zasilacz Corsair 750W", 2, undefined],
    ["2x nowy zasilacz LED za pół ceny", 2, undefined],
    ["3 x dysk twardy do monitoringu WD60PURZ", 3, undefined],
    ["Karta graficzna. Dwie sztuki", 2, undefined],
    ["Dwa zasilacze 230 i 235 W", 2, undefined],
    ["Sprzedam 7 procesorów firmy Intel", 7, undefined],
    ["Dwa 140-milimetrowe wentylatory NZXT Aer P140", 2, "cooling"],
    ["Zestaw 12 płyt głównych do komputera", 12, undefined],
    ["Sprzedam 2 obudowy Dell z zasilaczami", 2, "case"],
  ] as [string, number, string | undefined][]) {
    test(`${t} → ${n}`, () => {
      const r = title(t, { subcat });
      expect(r.count).toBe(n);
      expect(r.source).toBe("title");
    });
  }
});

describe("extractLotCount: numbers that are not counts", () => {
  for (const t of [
    // model and part numbers
    "Karta graficzna 2 MX400",
    "GeForce 9800 GT",
    "Procesor INTEL XEON E5540 SLBF6 2,53GHz 8MB LGA1366",
    "Oryginalny zasilacz DELL 90W LA90PM130 Ładowarka",
    "Crucial MX500 SSD 1TB 2.5'' SATA3",
    "Pulsar AWZ-536 moduł bezpiecznikowy",
    "UPS L‑Link LL‑1200‑G6 1200VA USB, RJ45 ZASILACZ AWARYJNY",
    "Satel CA-10 płyta główna",
    "Płyta główna Asus cuple vm rev.1.03",
    "Zestaw 775 płyta główna, procesor, ram",
    "Przenośna Stacja Zasilania V-tac 1024Wh 1800W LiFePO4 UPS",
    "i5-9600kf, Z370, RX 580 4GB, 2x8 Gb 2400mhz",
    // bus widths, ports and sizes
    "Karta graficzna PCIe x16 8GB",
    "Saplos Gtx 1050 4Gb Gddr5 128-Bit Hdmi Pci Express X16 Karta Graficzna",
    "Karta graficzna 2x HDMI 2x DisplayPort",
    "Dysk SSD 1TB M.2 NVMe",
    "Obudowa RACK 2U do szafy 19 cali R-CASE 12 mITX RAL 8x HDD, 2x SSD",
    "Chłodzenie wodne MSI MAG CoreLiquid 360R | Kompletny zestaw 360mm ARGB",
    "Zestaw 8 x 4.8 Ghz - Płyta MSI MAG ACE, Procesor i7-9700K",
    // capacity of one item, not a lot of them
    "OWC Mercury Elite Pro mini 2.5\" obudowa na 2 dyski SSD SATA",
    "OKAZJA Adaptec SmartHBA 2100-4i4e mozna podlaczyć 8 dysków",
    "Kieszeń na 5 HDD HOT SWAP 3,5\"",
    // fans as a property of the card, selling one card
    "Karta graficzna RTX 3080 3 wentylatory",
    "Chłodzenie CPU 2x 120mm wentylator",
    // one piece
    "Intel Core i7-10700K 8R / 16W dobra sztuka / selekt",
    "Dysk M.2 SSD 256 GB",
  ]) {
    test(`${t} → 1`, () => {
      const r = title(t, { subcat: "gpu" });
      expect(r.count).toBe(1);
      expect(r.evidence).toBeNull();
    });
  }

  test("a fan count is a count in the cooling subcategory", () => {
    expect(title("Wentylatory do obudowy PC 3x 140mm BQ Pure Wings", { subcat: "gpu" }).count).toBe(1);
    const cooling = title("3 wentylatory do komputerów", { subcat: "cooling" });
    expect(cooling.count).toBe(3);
  });

  test("compact RAM kits and RDIMM module lists are not lots", () => {
    expect(title("Pamięć RAM 2x8GB DDR4 3200").count).toBe(1);
    expect(title("Pamięć RAM 4x 16GB DDR4 ECC REG").count).toBe(1);
  });
});

describe("extractLotCount: per-piece prices and stock", () => {
  for (const t of [
    "Kable zasilające komputerowe 5 zł za szt",
    "Obudowa Lenovo G580 – używane – 15 zł/szt. – bez zwrotu",
    "Zasilacze komputerowe ATX (na sztuki lub razem)",
    "Zestaw wentylatorów RGB - 3 sztuki, cena za sztukę",
    "2 szt., cena za 1 szt.",
  ]) {
    test(`${t} → price is for one piece`, () => {
      const r = title(t);
      expect(r.perPiece).toBe(true);
      expect(r.count).toBe(1);
    });
  }

  test("a stock level is not a lot", () => {
    const r = title("Nowa karta graficzna Gigabyte RTX 5060 TI 16GB (Posiadam 10 sztuk)");
    expect(r.stockOnly).toBe(true);
    expect(r.evidence).toContain("posiadam 10 sztuk");
    expect(title("posiadam ok 50 sztuk zasilacz z wtyczką").stockOnly).toBe(true);
  });

  test("'mam do sprzedania 4 dyski' is a lot, not stock", () => {
    const r = extractLotCount({ title: "Dyski", description: "Mam do sprzedania 4 sztuki dysków 500GB" });
    expect(r.stockOnly).toBe(false);
  });
});

describe("extractLotCount: subcategory rules", () => {
  test("RAM is lot-priced, so the count is always 1", () => {
    const r = title("Pamięć RAM DDR3 8GB (4x2GB) 1333 MHz – zestaw 4 sztuk", { subcat: "ram", lotPriced: true });
    expect(r.count).toBe(1);
    expect(r.confidence).toBe(1);
  });
});

describe("extractLotCount: description as weaker evidence", () => {
  test("a description count about the title's item is weaker evidence", () => {
    const r = extractLotCount({
      title: "Zasilacz Micro USB 5V DC 2.5A",
      description: "Mam do sprzedania 27 sztuk zasilaczy w bardzo dobrym stanie.",
    });
    expect(r.count).toBe(27);
    expect(r.source).toBe("description");
    expect(r.confidence).toBeLessThan(0.6);
  });

  test("accessory counts in a description are not lots", () => {
    for (const [t, d] of [
      ["Zasilacz DPM DA12DBL 3-12 V 1000 mA", "W zestawie 8 końcówek (8 sztuk) i kluczyk do nich."],
      ["Gigabyte GeForce RTX 3070 Ti AORUS MASTER 8GB", "Karta ma 3 wyjścia HDMI - 3 szt. DisplayPort."],
      ["Płyta główna Z370-F Gaming", "Posiada 4 gniazda pamięci 4 szt. maks."],
    ]) {
      const r = extractLotCount({ title: t!, description: d! }, { subcat: "psu" });
      expect(r.count).toBe(1);
      expect(r.evidence).toBeNull();
    }
  });
});

describe("reconcileQuantity", () => {
  const q = (jevQuantity: number | null, t: string, opts: Partial<Parameters<typeof reconcileQuantity>[0]> = {}) =>
    reconcileQuantity({ jevQuantity, title: t, ...opts });

  test("a title count beats Jev's 1", () => {
    const r = q(1, "Zestaw 100 sztuk Dysk twardy Toshiba 18TB");
    expect(r.quantity).toBe(100);
    expect(r.changed).toBe(true);
    expect(r.reason).toBe("title_count");
  });

  test("a title count also beats a different Jev number", () => {
    expect(q(3, "Dyski 2 sztuki SSD 512GB").quantity).toBe(2);
  });

  test("Jev's 1 with no count keeps the answer", () => {
    const r = q(1, "Karta graficzna RTX 3080 10GB");
    expect(r.quantity).toBe(1);
    expect(r.changed).toBe(false);
    expect(r.reason).toBe("unchanged");
  });

  test("a model number read as a count goes back to 1", () => {
    const r = q(2, "Karta graficzna 2 MX400 64MB");
    expect(r.quantity).toBe(1);
    expect(r.changed).toBe(true);
    expect(r.reason).toBe("jev_reset_no_evidence");
  });

  test("no text at all keeps Jev's answer untouched", () => {
    const r = reconcileQuantity({ jevQuantity: 4 });
    expect(r.quantity).toBe(4);
    expect(r.changed).toBe(false);
    expect(r.reason).toBe("unchanged");
  });

  test("a per-piece price is one unit whatever the number", () => {
    const r = q(5, "Zasilacze LED 100W, 12V, 6 szt, wodoodporne - sprzedaż na sztuki");
    expect(r.quantity).toBe(1);
    expect(r.reason).toBe("per_piece");
  });

  test("a stock level is one unit", () => {
    expect(q(10, "RTX 5060 TI 16GB (Posiadam 10 sztuk)").reason).toBe("stock_only");
  });

  test("a description count confirms Jev's > 1 but never invents one", () => {
    const text = { description: "Do sprzedania 5 sztuk dysków twardych 500GB, wszystkie sprawne." };
    expect(q(5, "Dysk HDD 500GB", text).quantity).toBe(5);
    expect(q(5, "Dysk HDD 500GB", text).reason).toBe("jev_kept");
    expect(q(1, "Dysk HDD 500GB", text).quantity).toBe(1);
    expect(q(1, "Dysk HDD 500GB", text).reason).toBe("description_hint");
  });

  test("lot-priced subcategories never divide the price", () => {
    const r = reconcileQuantity({ jevQuantity: 4, title: "RAM 4 sztuki DDR4", subcat: "ram", lotPriced: true });
    expect(r.quantity).toBe(1);
    expect(r.reason).toBe("lot_priced");
    expect(reconcileQuantity({ jevQuantity: null, title: "RAM", subcat: "ram", lotPriced: true }).quantity).toBeNull();
  });

  test("an absurd count is capped", () => {
    expect(q(null, "Kabel zasilający 5000 szt").quantity).toBe(999);
  });
});

describe("text helpers", () => {
  test("normalisation folds case, × and non-breaking spaces", () => {
    expect(normalizeLotText("Zestaw  4×  Wentylatory\u00a0120mm")).toBe("zestaw 4x wentylatory 120mm");
  });

  test("deaccent folds Polish letters for the guard words", () => {
    expect(deaccent("podłączyć obsługuje używane")).toBe("podlaczyc obsluguje uzywane");
  });

  test("evidenceNamesTitle matches stems, not any word", () => {
    expect(evidenceNamesTitle("Zasilacz Micro USB", "27 sztuk zasilaczy")).toBe(true);
    expect(evidenceNamesTitle("Zasilacz Micro USB", "8 sztuk końcówek")).toBe(false);
  });

  test("findLotHits reports every candidate, not only the winner", () => {
    const hits = findLotHits("Zestaw 4 wentylatory + 2 szt śrub");
    expect([...new Set(hits.map((h) => h.count))].sort()).toEqual([2, 4]);
  });
});
