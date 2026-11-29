import "./support/env";
import { describe, test } from "node:test";
import { expect } from "./support/expect";
import type { OlxOffer } from "../../server/pcparts/olx";
import {
  changeHash,
  cleanDescription,
  contentHash,
  decodeEntities,
  isTrackedOffer,
  offerToListing,
  paramLabels,
  paramMap,
  parsePrice,
} from "../../server/pcparts/parse";

/**
 * Fixtures follow the real payloads in the production DB (54k listings crawled 2026-11-22).
 * Seller blocks, phone flags and GPS positions are replaced or dropped: no real person here.
 */
function priceParam(v: Record<string, unknown>) {
  return {
    key: "price",
    name: "Cena",
    type: "price",
    value: { arranged: false, budget: false, currency: "PLN", negotiable: false, converted_value: null, previous_value: null, previous_label: null, ...v },
  };
}

const stateParam = (key: string, label: string) => ({ key: "state", name: "Stan", type: "select", value: { key, label } });

/** A priced GPU listing (field set and shapes copied from a real offer). */
function gpuOffer(extra: Partial<OlxOffer> = {}): OlxOffer {
  return {
    id: 735002871,
    url: "https://www.olx.pl/d/oferta/karta-graficzna-CID99-ID735002871.html",
    title: "Karta graficzna Gigabyte RTX 3060 12GB",
    description: "Sprzedam kartę, stan bardzo dobry.<br />Bez kopania.",
    created_time: "2026-10-14T09:12:41+02:00",
    last_refresh_time: "2026-11-21T09:15:00+01:00",
    valid_to_time: "2026-12-21T09:15:00+01:00",
    pushup_time: "2026-11-21T09:15:00+01:00",
    params: [
      priceParam({ value: 1250, type: "price", label: "1 250 zł" }),
      stateParam("used", "Używane"),
      { key: "graphicscardmemory", name: "Pamięć karty", type: "select", value: { key: "12gb", label: "12 GB" } },
      { key: "graphicscardmemorytype_components_and_parts", name: "Typ pamięci", type: "select", value: { key: "gddr6", label: "GDDR6" } },
    ],
    business: false,
    user: { id: 4242, name: "sprzedawca", is_online: false, last_seen: "2026-11-21T20:00:00+01:00" },
    status: "active",
    offer_type: "offer",
    location: { city: { id: 1, name: "Warszawa" }, region: { id: 7, name: "Mazowieckie" } },
    photos: [
      { link: "https://ireland.apollo.olxcdn.com/v1/files/a-PL/image;s={width}x{height}", width: 640, height: 480, filename: "a-PL" },
      { link: "https://ireland.apollo.olxcdn.com/v1/files/b-PL/image;s={width}x{height}", width: 1024, height: 768, filename: "b-PL" },
    ],
    category: { id: 2184, type: "electronics" },
    promotion: { highlighted: false, urgent: false, top_ad: false, options: [], b2c_ad_page: false, premium_ad_page: false },
    delivery: { rock: { offer_id: "aaaaaaaa-0000-0000-0000-000000000000", active: true, mode: "BuyWithDelivery" } },
    safedeal: { weight: 0, weight_grams: 0, status: "unactive", safedeal_blocked: false, allowed_quantity: [] },
    contact: { name: "sprzedawca", phone: false, chat: true, negotiation: false, courier: false },
    ...extra,
  };
}

describe("parsePrice", () => {
  test("ordinary price", () => {
    expect(parsePrice(gpuOffer())).toEqual({ value: 1250, currency: "PLN", type: "price", negotiable: false, previous: null });
  });

  test("arranged price keeps its amount and counts as negotiable", () => {
    const o = gpuOffer({ params: [priceParam({ value: 65, type: "arranged", arranged: true, negotiable: true, label: "65 zł" })] });
    expect(parsePrice(o)).toMatchObject({ value: 65, type: "arranged", negotiable: true });
  });

  test("swap: type exchange, value 0", () => {
    const o = gpuOffer({ params: [priceParam({ value: 0, type: "exchange", label: "Zamienię" })] });
    expect(parsePrice(o)).toMatchObject({ value: 0, type: "exchange" });
  });

  test("giveaway: type free, value 0", () => {
    const o = gpuOffer({ params: [priceParam({ value: 0, type: "free", label: "Za darmo" })] });
    expect(parsePrice(o)).toMatchObject({ value: 0, type: "free" });
  });

  test("price drop keeps the old amount", () => {
    const o = gpuOffer({ params: [priceParam({ value: 249, type: "price", previous_value: 460, previous_label: "460 zł", label: "249 zł" })] });
    expect(parsePrice(o)).toMatchObject({ value: 249, previous: 460 });
  });

  test("no price param at all is 'none', not zero", () => {
    expect(parsePrice(gpuOffer({ params: [] }))).toEqual({ value: null, currency: null, type: "none", negotiable: false, previous: null });
  });

  test("swap/giveaway discernible only from the label", () => {
    expect(parsePrice(gpuOffer({ params: [priceParam({ value: null, label: "Zamienię" })] })).type).toBe("exchange");
    expect(parsePrice(gpuOffer({ params: [priceParam({ value: null, label: "Oddam za darmo" })] })).type).toBe("free");
  });

  test("defensive: a wanted ad ('budget') and numeric strings", () => {
    expect(parsePrice(gpuOffer({ params: [priceParam({ value: null, type: "budget", budget: true, label: "Szukam" })] })).type).toBe("budget");
    expect(parsePrice(gpuOffer({ params: [priceParam({ value: "999", type: "price" })] })).value).toBe(999);
  });
});

describe("params", () => {
  test("paramMap flattens to keys and skips the price", () => {
    expect(paramMap(gpuOffer())).toEqual({ state: "used", graphicscardmemory: "12gb", graphicscardmemorytype_components_and_parts: "gddr6" });
  });

  test("paramMap falls back to the label, tolerates strings and empty arrays", () => {
    const o = gpuOffer({
      params: [
        { key: "brand", name: "Marka", type: "select", value: { label: "Samsung" } },
        { key: "matrixdiagonal_components_and_parts", name: "Przekątna", type: "select", value: "15,6 cala" },
      ] as OlxOffer["params"],
    });
    expect(paramMap(o)).toEqual({ brand: "Samsung", matrixdiagonal_components_and_parts: "15,6 cala" });
    expect(paramMap(gpuOffer({ params: [] }))).toEqual({});
  });

  test("paramLabels keeps what Jev reads", () => {
    expect(paramLabels(gpuOffer())).toEqual([
      { key: "state", name: "Stan", label: "Używane" },
      { key: "graphicscardmemory", name: "Pamięć karty", label: "12 GB" },
      { key: "graphicscardmemorytype_components_and_parts", name: "Typ pamięci", label: "GDDR6" },
    ]);
  });
});

describe("cleanDescription", () => {
  test("br tags, CRLF and whitespace", () => {
    // the real payload is "<br />" + CRLF, which is one paragraph break plus the line break
    expect(cleanDescription("Linia 1<br />Linia 2\r\n<br/>Linia 3")).toBe("Linia 1\nLinia 2\n\nLinia 3");
  });

  test("numeric character references from real descriptions", () => {
    // real: "Intel &#039;06 E848B1085LGJN", "iMac 27&#039; Mid-2011", "3.5&#039;&#039;"
    expect(cleanDescription("Intel &#039;06 E848B1085LGJN")).toBe("Intel '06 E848B1085LGJN");
    expect(cleanDescription("iMac 27&#039; Mid-2011")).toBe("iMac 27' Mid-2011");
    expect(cleanDescription("3.5&#039;&#039;")).toBe("3.5''");
    expect(decodeEntities("&#x27;quoted&#x27; &#34;x&#34;")).toBe("'quoted' \"x\"");
  });

  test("named entities and double-encoded ones", () => {
    expect(cleanDescription("Karta &amp; zasilacz &quot;nowe&quot;&nbsp;ok")).toBe('Karta & zasilacz "nowe" ok');
    expect(cleanDescription("&amp;#39;")).toBe("'");
  });

  test("html blocks become line breaks, tags are dropped, blank runs collapse", () => {
    expect(cleanDescription("<p>Akapit</p><div>Drugi</div>")).toBe("Akapit\n\nDrugi");
    expect(cleanDescription("a\n\n\n\n\nb")).toBe("a\n\nb");
    expect(cleanDescription(undefined)).toBe("");
  });

  test("escape hatch: markup that only looks like a tag is text", () => {
    expect(cleanDescription("cena &lt; 100 zł &gt; ok")).toBe("cena < 100 zł > ok");
  });
});

describe("offerToListing", () => {
  test("maps a real payload onto the listing row", () => {
    const row = offerToListing(gpuOffer())!;
    expect(row).toMatchObject({
      id: 735002871,
      url: "https://www.olx.pl/d/oferta/karta-graficzna-CID99-ID735002871.html",
      title: "Karta graficzna Gigabyte RTX 3060 12GB",
      description: "Sprzedam kartę, stan bardzo dobry.\nBez kopania.",
      categoryId: 2184,
      subcat: "gpu",
      priceValue: 1250,
      priceCurrency: "PLN",
      priceType: "price",
      negotiable: false,
      previousPrice: null,
      olxState: "used",
      fallbackKey: null, // GPU is a catalog subcategory, not an OLX-param one
      business: false,
      userId: 4242,
      regionId: 7,
      regionName: "Mazowieckie",
      cityName: "Warszawa",
      photoCount: 2,
      createdTime: "2026-10-14T09:12:41+02:00",
      lastRefreshTime: "2026-11-21T09:15:00+01:00",
      validToTime: "2026-12-21T09:15:00+01:00",
    });
    expect(JSON.parse(row.photos!)).toEqual([
      { link: "https://ireland.apollo.olxcdn.com/v1/files/a-PL/image;s={width}x{height}", w: 640, h: 480 },
      { link: "https://ireland.apollo.olxcdn.com/v1/files/b-PL/image;s={width}x{height}", w: 1024, h: 768 },
    ]);
    expect(JSON.parse(row.params!)[0]).toEqual({ key: "state", name: "Stan", label: "Używane" });
    expect(JSON.parse(row.raw).id).toBe(735002871);
    expect(row.contentHash).toBe(contentHash(row.title!, row.description!));
  });

  test("OLX-param subcategories get a fallback product key", () => {
    const o = gpuOffer({ category: { id: 2185 }, params: [priceParam({ value: 60, type: "price" }), { key: "typeofdrive", name: "Typ", type: "select", value: { key: "dvd-rw", label: "DVD-RW" } }] });
    expect(offerToListing(o)!.fallbackKey).toBe("optical:dvd-rw");
  });

  test("condition, business flag and swap price survive", () => {
    const row = offerToListing(
      gpuOffer({ business: true, params: [priceParam({ value: 0, type: "exchange", label: "Zamienię" }), stateParam("damaged", "Uszkodzone")] }),
    )!;
    expect(row.olxState).toBe("damaged");
    expect(row.priceType).toBe("exchange");
    expect(row.business).toBe(true);
  });

  test("another category is not ours", () => {
    expect(offerToListing(gpuOffer({ category: { id: 999999 } }))).toBeNull();
    expect(offerToListing(gpuOffer({ category: undefined }))).toBeNull();
    expect(isTrackedOffer(gpuOffer())).toBe(true);
    expect(isTrackedOffer(gpuOffer({ category: { id: 999999 } }))).toBe(false);
  });

  test("a payload missing title/url/id does not throw and cannot be stored", () => {
    const odd = { ...gpuOffer(), title: undefined, url: undefined } as unknown as OlxOffer;
    const row = offerToListing(odd)!;
    expect(row.title).toBe("");
    expect(row.url).toBe("");
    expect(offerToListing({ ...gpuOffer(), id: "abc" } as unknown as OlxOffer)).toBeNull();
  });
});

describe("changeHash", () => {
  test("ignores bumps, promotions and seller churn", () => {
    const before = gpuOffer();
    const after = gpuOffer({
      last_refresh_time: "2026-11-22T08:00:00+01:00",
      valid_to_time: "2026-12-22T08:00:00+01:00",
      pushup_time: "2026-11-22T08:00:00+01:00",
      promotion: { highlighted: true, urgent: true, top_ad: true, options: ["highlight"], b2c_ad_page: false, premium_ad_page: false },
      user: { id: 4242, name: "sprzedawca", is_online: true, last_seen: "2026-11-22T07:59:00+01:00" },
      contact: { name: "ktoś inny", phone: true, chat: false, negotiation: true, courier: true },
      safedeal: { weight: 0, weight_grams: 0, status: "active", safedeal_blocked: false, allowed_quantity: [] },
    });
    expect(changeHash(after)).toBe(changeHash(before));
  });

  test("detects a real edit: price, title, params, photos", () => {
    const base = changeHash(gpuOffer());
    expect(changeHash(gpuOffer({ params: [priceParam({ value: 1200, type: "price", label: "1 200 zł" }), stateParam("used", "Używane")] }))).not.toBe(base);
    expect(changeHash(gpuOffer({ title: "Karta graficzna RTX 3060 12GB - okazja" }))).not.toBe(base);
    expect(changeHash(gpuOffer({ photos: [] }))).not.toBe(base);
    expect(changeHash(gpuOffer({ description: "Inny opis" }))).not.toBe(base);
  });
});
