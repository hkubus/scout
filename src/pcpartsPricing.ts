/**
 * Display-only helpers for comparing listing prices and flip targets against
 * local OLX PC-parts market figures (`ExternalPriceFigure`). Never feeds
 * baselines, scoring, alerts or `scout_price_reference.best`.
 */
import { TYPICAL_RESALE_SHARE, estimateFlipNet, type FeePreset, type PcpartsResaleEvidence } from "./profit";
import type { ExternalPriceFigure } from "./types";

export type MarketDeltaTone = "strong" | "below" | "neutral" | "above";

export interface MarketPriceComparison {
  /** Signed difference `price - typicalPrice` in whole złoty. */
  diffPln: number;
  /** Signed percent difference relative to `typicalPrice`, rounded to 1 decimal. */
  diffPercent: number;
  position: "below_p25" | "p25_to_median" | "median_to_p75" | "above_p75";
  tone: MarketDeltaTone;
  /** Compact signed percentage text, e.g. "−14.3%", "0%", "+12%". */
  percentText: string;
  /** Human-readable band position, e.g. "below p25", "in middle half". */
  positionLabel: string;
}

export interface MarketSuggestedResale {
  /** Conservative resale price in whole złoty (probable-sale p25, or 88% of asking median). */
  resalePrice: number;
  /** Median asking or probable-sale price in whole złoty. */
  medianPrice: number;
  /** Lower quartile in whole złoty, when available. */
  p25Price: number | null;
  /** Upper quartile in whole złoty, when available. */
  p75Price: number | null;
  /** Concise label explaining the conservative estimate source. */
  basisLabel: string;
  /** Whether the figure comes from probable-sale bands or active asking listings. */
  typicalSource: "probable-sale-band" | "research-asking";
  samples: number;
}

export interface FlipMarketProjection {
  /** Resale price used for this projection (user asking price if set, else conservative market estimate). */
  resalePrice: number;
  /** Source of `resalePrice`: the user's own asking price or OLX PC-parts market data. */
  source: "user-ask" | "pcparts-market";
  sourceLabel: string;
  fee: number;
  net: number;
  /** Net profit as a percentage of total cost, rounded to whole percent; null when cost <= 0. */
  roiPercent: number | null;
  /** Net profit as a percentage of resale price, rounded to whole percent; null when resale <= 0. */
  marginPercent: number | null;
}

export const MARKET_CAVEAT_LABELS: Record<string, { text: string; warn?: boolean }> = {
  stale: { text: "may be out of date", warn: true },
  probable_sales_learning: { text: "asking prices only; probable sales still collecting" },
  probable_sales_partial_window: { text: "probable-sale window still building" },
  lot_priced: { text: "priced per kit" },
  provisional_key: { text: "provisional key" },
  not_counted_listing: { text: "excluded from bands" },
  category_unknown: { text: "matched by title" },
};

export function marketCaveats(flags: readonly string[] | undefined): Array<{ text: string; warn?: boolean }> {
  if (!flags?.length) return [];
  return flags
    .map((flag) => MARKET_CAVEAT_LABELS[flag])
    .filter((entry): entry is { text: string; warn?: boolean } => Boolean(entry));
}

export function toPcpartsResaleEvidence(external: ExternalPriceFigure | null | undefined): PcpartsResaleEvidence | null {
  if (!external || external.typicalPrice === null || !Number.isFinite(external.typicalPrice) || external.typicalPrice <= 0) {
    return null;
  }
  return {
    typicalPrice: external.typicalPrice,
    p25: external.p25,
    samples: external.samples,
    typicalSource: external.typicalSource,
  };
}

/**
 * Conservative resale estimate and reference price points from a local OLX
 * PC-parts figure. Mirrors Scout's `resaleBasis` convention: probable-sale p25
 * when available, otherwise 88% of the asking median.
 */
export function suggestedResaleFromMarket(external: ExternalPriceFigure | null | undefined): MarketSuggestedResale | null {
  if (!external || external.typicalPrice === null || !Number.isFinite(external.typicalPrice) || external.typicalPrice <= 0) {
    return null;
  }
  const medianPrice = Math.round(external.typicalPrice);
  const p25Price = external.p25 !== null && Number.isFinite(external.p25) && external.p25 > 0 ? Math.round(external.p25) : null;
  const p75Price = external.p75 !== null && Number.isFinite(external.p75) && external.p75 > 0 ? Math.round(external.p75) : null;
  if (external.typicalSource === "probable-sale-band") {
    const resalePrice = p25Price ?? medianPrice;
    return {
      resalePrice,
      medianPrice,
      p25Price,
      p75Price,
      basisLabel: p25Price !== null ? "OLX PC-parts probable-sale p25" : "OLX PC-parts probable-sale median",
      typicalSource: "probable-sale-band",
      samples: external.samples,
    };
  }
  return {
    resalePrice: Math.round(external.typicalPrice * TYPICAL_RESALE_SHARE),
    medianPrice,
    p25Price,
    p75Price,
    basisLabel: `${Math.round(TYPICAL_RESALE_SHARE * 100)}% of OLX PC-parts median`,
    typicalSource: "research-asking",
    samples: external.samples,
  };
}

/**
 * Compare a listing's asking price against an OLX PC-parts market reference.
 * Returns null when the price or market median is missing/non-positive.
 */
export function comparePriceToMarket(price: number, external: ExternalPriceFigure | null | undefined): MarketPriceComparison | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!external || external.typicalPrice === null || !Number.isFinite(external.typicalPrice) || external.typicalPrice <= 0) {
    return null;
  }
  const typical = external.typicalPrice;
  const diffPln = Math.round(price - typical);
  const rawPercent = ((price - typical) / typical) * 100;
  const diffPercent = Math.round(rawPercent * 10) / 10;
  const position: MarketPriceComparison["position"] =
    external.p25 !== null && price < external.p25
      ? "below_p25"
      : price < typical
        ? "p25_to_median"
        : external.p75 !== null && price > external.p75
          ? "above_p75"
          : "median_to_p75";

  const tone: MarketDeltaTone =
    position === "below_p25" || diffPercent <= -15
      ? "strong"
      : diffPercent < 0
        ? "below"
        : position === "above_p75" || diffPercent >= 15
          ? "above"
          : "neutral";

  const percentText =
    diffPercent < 0
      ? `−${Math.abs(diffPercent).toFixed(Math.abs(diffPercent) >= 10 ? 0 : 1)}%`
      : diffPercent > 0
        ? `+${Math.round(diffPercent)}%`
        : "0%";

  const positionLabel =
    position === "below_p25"
      ? "below p25"
      : position === "p25_to_median"
        ? "p25 to median"
        : position === "median_to_p75"
          ? "median to p75"
          : "above p75";

  return { diffPln, diffPercent, position, tone, percentText, positionLabel };
}

/**
 * Project net profit, ROI and margin for an open flip. When the user has
 * entered their own asking price, that always takes precedence over the
 * OLX PC-parts market fallback.
 */
export function projectFlipFromMarket(input: {
  buyPrice: number;
  buyCosts: number;
  preset: FeePreset;
  saleCosts?: number;
  userAskingPrice?: number | null;
  marketReference?: ExternalPriceFigure | null;
}): FlipMarketProjection | null {
  const userAsk =
    typeof input.userAskingPrice === "number" && Number.isFinite(input.userAskingPrice) && input.userAskingPrice > 0
      ? input.userAskingPrice
      : null;
  const market = suggestedResaleFromMarket(input.marketReference);
  if (userAsk === null && !market) return null;

  const resalePrice = userAsk ?? market!.resalePrice;
  const source = userAsk !== null ? ("user-ask" as const) : ("pcparts-market" as const);
  const sourceLabel = userAsk !== null ? "your asking price" : market!.basisLabel;
  const totalCost = input.buyPrice + input.buyCosts;
  const { fee, net } = estimateFlipNet({
    buyPrice: input.buyPrice,
    buyCosts: input.buyCosts,
    resalePrice,
    preset: input.preset,
    saleCosts: input.saleCosts ?? 0,
  });
  const roiPercent = totalCost > 0 ? Math.round((net / totalCost) * 100) : null;
  const marginPercent = resalePrice > 0 ? Math.round((net / resalePrice) * 100) : null;
  return {
    resalePrice,
    source,
    sourceLabel,
    fee,
    net: Math.round(net),
    roiPercent,
    marginPercent,
  };
}
