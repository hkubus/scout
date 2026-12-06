import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import {
  BarChart,
  ChartEmpty,
  HBars,
  Ladder,
  Legend,
  LineChart,
  TrendChart,
  type BarDatum,
  type LadderRow,
  type LinePoint,
  type TrendPoint,
} from "../charts/Charts";
import { axisDay, count, money, signed, tipDay } from "../charts/format";
import { histogram, seriesClass } from "../charts/scale";
import { PageHeader, SelectControl } from "../ui";

type CondParam = "used" | "new" | "damaged" | "all";
type SubTab = "market" | "prices" | "supply" | "product";

interface PcpartsMeta {
  configured: boolean;
  available: boolean;
  error?: string | null;
  meta?: {
    asOf: string | null;
    stale: boolean;
    probableSales: "learning" | "partial_window" | "ready";
    latestDay: string | null;
  };
  listingsActive?: number;
  listingsTotal?: number;
  productsCount?: number;
  subcats?: Array<{ slug: string; name: string; lotPriced: boolean }>;
}

interface MarketData {
  available: boolean;
  totals?: { activeListings: number; probableSales: number; trackedProducts: number };
  ladder?: Array<{ key: string; name: string; subcat: string; n: number; p25: number | null; median: number | null; p75: number | null }>;
  subcatMix?: Array<{ subcat: string; name: string; activeN: number; newN: number; soldN: number }>;
  dailyFlow?: Array<{ day: string; activeN: number; newN: number; soldN: number }>;
}

interface ProductsData {
  available: boolean;
  total?: number;
  items?: Array<{
    key: string;
    name: string;
    subcat: string;
    askN: number;
    askKeptN: number;
    askP25: number | null;
    askMedian: number | null;
    askP75: number | null;
    soldN: number;
    soldMedian: number | null;
    change7d: number | null;
  }>;
}

interface ProductDetailData {
  available: boolean;
  product?: { key: string; name: string; subcat: string; subcatName: string; lotPriced: boolean };
  bands?: Record<
    string,
    {
      askN: number;
      askKeptN: number;
      askP25: number | null;
      askMedian: number | null;
      askP75: number | null;
      soldN: number;
      soldMedian: number | null;
      medianDaysToSell: number | null;
    }
  >;
  trend?: Array<{ day: string; activeN: number; p25: number | null; median: number | null; p75: number | null; soldMedian: number | null }>;
  activePrices?: number[];
}

interface SupplyData {
  available: boolean;
  series?: Array<{ day: string; activeN: number; newN: number; soldN: number; medianDaysOnMarket: number | null }>;
  bySubcat?: Array<{ subcat: string; name: string; activeN: number; newN: number; soldN: number; medianDaysOnMarket: number | null }>;
}

function initialProductFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return params.get("product")?.trim() || null;
}

export default function PcPartsPage() {
  const initialProduct = initialProductFromUrl();
  const [tab, setTab] = useState<SubTab>(initialProduct ? "product" : "market");
  const [cond, setCond] = useState<CondParam>("used");
  const [subcat, setSubcat] = useState<string>("");
  const [search, setSearch] = useState<string>("");
  const [debouncedSearch, setDebouncedSearch] = useState<string>("");
  const [selectedKey, setSelectedKey] = useState<string | null>(initialProduct);

  const [meta, setMeta] = useState<PcpartsMeta | null>(null);
  const [market, setMarket] = useState<MarketData | null>(null);
  const [products, setProducts] = useState<ProductsData | null>(null);
  const [detail, setDetail] = useState<ProductDetailData | null>(null);
  const [supply, setSupply] = useState<SupplyData | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    void api
      .pcpartsMeta(controller.signal)
      .then((res) => setMeta(res as unknown as PcpartsMeta))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  // Fire each tab's request in parallel with meta (only skip once meta explicitly reports unavailable).
  const unavailable = meta !== null && !meta.available;

  useEffect(() => {
    if (unavailable || tab !== "market") return;
    const controller = new AbortController();
    void api
      .pcpartsMarket(cond, controller.signal)
      .then((res) => {
        const data = res as unknown as MarketData & { available?: boolean };
        if (data.available !== false) setMarket(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [unavailable, tab, cond]);

  useEffect(() => {
    if (unavailable || tab !== "prices") return;
    const controller = new AbortController();
    void api
      .pcpartsProducts({ subcat: subcat || undefined, cond, q: debouncedSearch || undefined, limit: 200 }, controller.signal)
      .then((res) => {
        const data = res as unknown as ProductsData & { available?: boolean };
        if (data.available !== false) setProducts(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [unavailable, tab, cond, subcat, debouncedSearch]);

  useEffect(() => {
    if (unavailable || tab !== "supply") return;
    const controller = new AbortController();
    void api
      .pcpartsSupply(subcat || undefined, controller.signal)
      .then((res) => {
        const data = res as unknown as SupplyData & { available?: boolean };
        if (data.available !== false) setSupply(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [unavailable, tab, subcat]);

  useEffect(() => {
    if (unavailable || tab !== "product" || !selectedKey) return;
    const controller = new AbortController();
    void api
      .pcpartsProduct(selectedKey, cond, controller.signal)
      .then((res) => {
        const data = res as unknown as ProductDetailData & { available?: boolean };
        if (data.available !== false) setDetail(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [unavailable, tab, selectedKey, cond]);

  const openProduct = (key: string) => {
    setSelectedKey(key);
    setTab("product");
  };

  const ladderRows: LadderRow[] = useMemo(() => {
    return (market?.ladder ?? [])
      .filter((r): r is typeof r & { median: number } => r.median != null && r.median > 0)
      .map((r) => ({
        key: r.key,
        name: r.name,
        p25: r.p25,
        median: r.median,
        p75: r.p75,
        n: r.n,
        href: `/pcparts?product=${encodeURIComponent(r.key)}`,
        subcat: r.subcat,
      }));
  }, [market?.ladder]);

  const flowBars: BarDatum[] = useMemo(() => {
    return (market?.dailyFlow ?? []).map((d) => ({
      key: d.day,
      label: axisDay(d.day),
      value: d.newN,
      second: d.soldN,
      tip: `${tipDay(d.day)} · ${d.newN} new · ${d.soldN} probable sales`,
    }));
  }, [market?.dailyFlow]);

  const supplyLinePoints: LinePoint[] = useMemo(() => {
    return (supply?.series ?? []).map((d) => ({
      key: d.day,
      label: axisDay(d.day),
      value: d.activeN,
      tip: `${tipDay(d.day)} · ${count(d.activeN)} active`,
    }));
  }, [supply?.series]);

  const productTrendPoints: TrendPoint[] = useMemo(() => {
    return (detail?.trend ?? []).map((p) => ({
      key: p.day,
      label: axisDay(p.day),
      median: p.median,
      low: p.p25,
      high: p.p75,
      second: p.soldMedian,
      tip: `${tipDay(p.day)} · median ${p.median != null ? money(p.median) : "—"} (${p.activeN} ads)`,
    }));
  }, [detail?.trend]);

  const histogramBars: BarDatum[] = useMemo(() => {
    const prices = detail?.activePrices ?? [];
    if (prices.length < 3) return [];
    const buckets = histogram(prices, 12);
    return buckets.map((b, i) => ({
      key: `${b.lo}-${b.hi}-${i}`,
      label: money(b.lo),
      value: b.n,
      tip: `${money(b.lo)}–${money(b.hi)}: ${b.n} listings`,
    }));
  }, [detail?.activePrices]);

  if (meta && !meta.available) {
    return (
      <section className="page">
        <PageHeader title="PC parts market" />
        <div className="pcparts-card">
          <h3>PC parts database is not configured</h3>
          <p className="pcparts-card-sub">
            {meta.error
              ? meta.error
              : "Set SCOUT_PCPARTS_DB_PATH to your pcparts.sqlite file and start the pcparts worker (npm run pcparts -- daemon) to populate OLX PC-parts asking prices and probable-sale bands."}
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="page">
      <PageHeader title="PC parts market">
        {meta?.meta?.asOf ? (
          <span className="drawer-muted">
            OLX asking prices · last sweep {meta.meta.asOf.slice(0, 10)}
            {meta.meta.stale ? " (stale)" : ""}
          </span>
        ) : null}
      </PageHeader>

      <div className="pcparts-toolbar">
        <div className="pcparts-tabs" role="tablist" aria-label="PC parts views">
          {(
            [
              ["market", "Market"],
              ["prices", "Prices"],
              ["supply", "Supply"],
              ...(selectedKey ? ([["product", detail?.product?.name ?? selectedKey]] as const) : []),
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`pcparts-tab${tab === id ? " pcparts-tab--active" : ""}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {(tab === "market" || tab === "prices" || tab === "product") && (
            <SelectControl
              aria-label="Condition group"
              value={cond}
              onChange={(value) => setCond(value as CondParam)}
              options={[
                { value: "used", label: "Used" },
                { value: "new", label: "New" },
                { value: "damaged", label: "Damaged" },
                { value: "all", label: "All conditions" },
              ]}
            />
          )}
          {(tab === "prices" || tab === "supply") && meta?.subcats?.length ? (
            <SelectControl
              aria-label="Subcategory"
              value={subcat}
              onChange={(value) => setSubcat(value)}
              options={[
                { value: "", label: "All subcategories" },
                ...meta.subcats.map((s) => ({ value: s.slug, label: s.name })),
              ]}
            />
          ) : null}
          {tab === "prices" ? (
            <input
              type="search"
              className="search-input"
              placeholder="Filter models…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          ) : null}
        </div>
      </div>

      {tab === "market" ? (
        <div className="pcparts-grid">
          <div className="pcparts-card pcparts-card--full">
            <h3>Most-listed models ({cond} asking prices)</h3>
            <p className="pcparts-card-sub">
              Middle half (p25–p75) and median asking price on OLX. Click any row for its daily trend.
            </p>
            {ladderRows.length ? (
              <div
                onClick={(e) => {
                  const anchor = (e.target as HTMLElement).closest("a");
                  if (!anchor) return;
                  const href = anchor.getAttribute("href");
                  const match = href?.match(/product=([^&]+)/);
                  if (match) {
                    e.preventDefault();
                    openProduct(decodeURIComponent(match[1]!));
                  }
                }}
              >
                <Ladder rows={ladderRows} format={(v) => money(v)} showTags />
              </div>
            ) : (
              <ChartEmpty title="No baselines yet">
                Run a sweep and stats computation to populate model bands.
              </ChartEmpty>
            )}
          </div>

          <div className="pcparts-card">
            <h3>Active listings by subcategory</h3>
            <p className="pcparts-card-sub">Latest daily snapshot across tracked OLX PC-parts categories.</p>
            {market?.subcatMix?.length ? (
              <HBars
                rows={market.subcatMix.map((r) => ({
                  key: r.subcat,
                  label: r.name,
                  value: r.activeN,
                  series: seriesClass(r.subcat),
                }))}
                format={(n) => count(n)}
              />
            ) : (
              <ChartEmpty title="No supply snapshot yet">
                Daily subcategory counts appear after the first stats run.
              </ChartEmpty>
            )}
          </div>

          <div className="pcparts-card">
            <h3>Daily market flow</h3>
            <p className="pcparts-card-sub">New listings published vs probable sales per market day.</p>
            {flowBars.length ? (
              <>
                <BarChart
                  data={flowBars}
                  format={(n) => count(n)}
                  label="Daily new listings and probable sales"
                  height={200}
                />
                <Legend
                  items={[
                    { label: "New listings", shape: "swatch" },
                    { label: "Probable sales", shape: "swatch", className: "viz-c1" },
                  ]}
                />
              </>
            ) : (
              <ChartEmpty title="No flow history yet">
                Daily new and probable-sale bars appear after stats run.
              </ChartEmpty>
            )}
          </div>
        </div>
      ) : null}

      {tab === "prices" ? (
        <div className="pcparts-card">
          <h3>Tracked product prices ({products?.total ?? 0})</h3>
          <p className="pcparts-card-sub">Click a product to view its price history and active listing distribution.</p>
          {products?.items?.length ? (
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Subcat</th>
                    <th className="num">Listings</th>
                    <th className="num">p25</th>
                    <th className="num">Median asking</th>
                    <th className="num">p75</th>
                    <th className="num">7d</th>
                    <th className="num">Probable sale</th>
                  </tr>
                </thead>
                <tbody>
                  {products.items.map((item) => (
                    <tr key={item.key}>
                      <td>
                        <button type="button" className="link-button" onClick={() => openProduct(item.key)}>
                          {item.name}
                        </button>
                      </td>
                      <td>{item.subcat}</td>
                      <td className="num">{count(item.askKeptN)}</td>
                      <td className="num">{item.askP25 != null ? money(item.askP25) : "—"}</td>
                      <td className="num">
                        <strong>{item.askMedian != null ? money(item.askMedian) : "—"}</strong>
                      </td>
                      <td className="num">{item.askP75 != null ? money(item.askP75) : "—"}</td>
                      <td className="num">{item.change7d != null ? signed(item.change7d * 100, 1) : "—"}</td>
                      <td className="num">
                        {item.soldMedian != null ? `${money(item.soldMedian)} (${item.soldN})` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <ChartEmpty title="No matching products">Adjust the subcategory or search filter.</ChartEmpty>
          )}
        </div>
      ) : null}

      {tab === "supply" ? (
        <div className="pcparts-grid">
          <div className="pcparts-card pcparts-card--full">
            <h3>Active supply over time</h3>
            <p className="pcparts-card-sub">
              Daily active OLX listings{subcat ? ` in ${subcat}` : " across all tracked subcategories"}.
            </p>
            {supplyLinePoints.length ? (
              <LineChart
                points={supplyLinePoints}
                label="Active listings over time"
                format={(v) => count(v)}
                height={220}
              />
            ) : (
              <ChartEmpty title="No supply series yet">Daily active counts appear after stats run.</ChartEmpty>
            )}
          </div>

          <div className="pcparts-card pcparts-card--full">
            <h3>Subcategory breakdown</h3>
            <p className="pcparts-card-sub">Latest daily active counts by category.</p>
            {supply?.bySubcat?.length ? (
              <HBars
                rows={supply.bySubcat.map((r) => ({
                  key: r.subcat,
                  label: r.name,
                  value: r.activeN,
                  title: `${r.newN} new · ${r.soldN} probable sales`,
                  series: seriesClass(r.subcat),
                }))}
                format={(n) => count(n)}
              />
            ) : (
              <ChartEmpty title="No subcategory data yet">Run stats to populate subcat_daily.</ChartEmpty>
            )}
          </div>
        </div>
      ) : null}

      {tab === "product" && selectedKey ? (
        <div className="pcparts-grid">
          <div className="pcparts-card pcparts-card--full">
            <h3>{detail?.product?.name ?? selectedKey}</h3>
            <p className="pcparts-card-sub">
              {detail?.product?.subcatName ?? ""} · {cond} asking price trend (middle 50% shaded)
            </p>
            {productTrendPoints.length ? (
              <TrendChart
                points={productTrendPoints}
                label={`Asking price trend for ${detail?.product?.name ?? selectedKey}`}
                format={(v) => money(v)}
                height={240}
              />
            ) : (
              <ChartEmpty title="No trend points yet">Daily price history appears as sweeps accumulate.</ChartEmpty>
            )}
          </div>

          <div className="pcparts-card pcparts-card--full">
            <h3>Active asking-price distribution</h3>
            <p className="pcparts-card-sub">
              Histogram of current active OLX unit asking prices ({detail?.activePrices?.length ?? 0} listings).
            </p>
            {histogramBars.length ? (
              <BarChart
                data={histogramBars}
                format={(n) => count(n)}
                label="Active asking price histogram"
                height={180}
              />
            ) : (
              <ChartEmpty title="Too few active listings">
                At least 3 active listings are needed for a price histogram.
              </ChartEmpty>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
