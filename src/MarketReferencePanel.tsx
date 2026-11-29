import { useEffect, useState } from "react";
import { api } from "./api";
import type { ExternalPriceResponse, Listing } from "./types";
import { formatPln } from "./ui";

const CAVEAT_LABELS: Record<string, { text: string; warn?: boolean }> = {
  stale: { text: "may be out of date", warn: true },
  probable_sales_learning: { text: "asking prices only; probable sales still being collected" },
  probable_sales_partial_window: { text: "probable-sale window still building" },
  lot_priced: { text: "priced per kit" },
  provisional_key: { text: "provisional key" },
  not_counted_listing: { text: "this listing is excluded from bands" },
  category_unknown: { text: "matched by title" },
};

export function MarketReferenceView({
  response,
  loading = false,
}: {
  response: ExternalPriceResponse | null;
  loading?: boolean;
}) {
  if (loading && !response) {
    return (
      <section className="drawer-section" aria-label="OLX market reference">
        <div className="drawer-section-heading">
          <h3>OLX market (olxdemon)</h3>
        </div>
        <span className="skel skel-line" />
      </section>
    );
  }
  if (!response || !response.configured) return null;
  const ext = response.external;
  if (!ext) {
    return (
      <section className="drawer-section" aria-label="OLX market reference">
        <div className="drawer-section-heading">
          <h3>OLX market (olxdemon)</h3>
        </div>
        <p className="drawer-section-copy">
          No olxdemon match{response.note ? ` · ${response.note}` : "."}
        </p>
      </section>
    );
  }

  const asOfDay = ext.asOf ? ext.asOf.slice(0, 10) : null;
  const basisText =
    ext.typicalSource === "probable-sale-band"
      ? "probable-sale band (last asking prices of listings that disappeared)"
      : "asking prices of active listings";
  const caveats = ext.flags
    .map((f) => CAVEAT_LABELS[f])
    .filter((v): v is { text: string; warn?: boolean } => Boolean(v));

  return (
    <section className="drawer-section" aria-label="OLX market reference">
      <div className="drawer-section-heading">
        <h3>OLX market (olxdemon)</h3>
        {asOfDay ? <span className="drawer-muted">as of {asOfDay}</span> : null}
      </div>
      <p className="drawer-section-copy">
        <strong>Median asking {ext.typicalPrice != null ? formatPln(ext.typicalPrice) : "—"}</strong>
        {ext.p25 != null && ext.p75 != null
          ? ` · middle half ${ext.p25.toLocaleString("pl-PL")}–${formatPln(ext.p75)}`
          : ""}
        {` · ${ext.samples} listings`}
      </p>
      <p className="drawer-section-copy drawer-muted">
        {ext.name} · {basisText}
      </p>
      {ext.comparison ? (
        <p className="drawer-section-copy">
          This listing:{" "}
          <strong>
            {ext.comparison.vsTypical > 0 ? "+" : ""}
            {Math.round(ext.comparison.vsTypical * 100)}%
          </strong>{" "}
          vs the median
        </p>
      ) : null}
      {caveats.length > 0 ? (
        <div className="external-caveats">
          {caveats.map((c) => (
            <span
              key={c.text}
              className={`external-caveat${c.warn ? " external-caveat--warn" : ""}`}
            >
              {c.text}
            </span>
          ))}
        </div>
      ) : null}
      {ext.url ? (
        <p className="drawer-section-copy">
          <a href={ext.url} target="_blank" rel="noopener noreferrer">
            Open in PC parts tracker
          </a>
        </p>
      ) : null}
    </section>
  );
}

export default function MarketReferencePanel({ listing }: { listing: Listing }) {
  const [response, setResponse] = useState<ExternalPriceResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const key = listing.marketplaceListingKey ?? listing.id;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    void api
      .externalPrice(
        {
          key: listing.marketplace === "OLX" ? key : undefined,
          q: listing.title,
          price: listing.price,
        },
        controller.signal,
      )
      .then((res) => {
        if (active) setResponse(res);
      })
      .catch(() => {
        if (active) setResponse(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [key, listing.marketplace, listing.title, listing.price]);

  return <MarketReferenceView response={response} loading={loading} />;
}
