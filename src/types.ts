import type { ResaleBasis } from "./profit";

export type Theme = 'light' | 'dark' | 'system';
export type View = 'overview' | 'search' | 'watches' | 'market-research' | 'pcparts' | 'analytics' | 'listings' | 'flips' | 'connectors' | 'logs' | 'settings';
export type Marketplace = 'OLX' | 'Allegro Lokalnie' | 'Vinted';
export type DealLabel = 'Exceptional' | 'Very strong' | 'Strong' | 'Watch';
export type NotificationPriority = 'strong' | 'very-strong' | 'exceptional';
export type ListingDecision = 'buy' | 'watch' | 'pass';

/**
 * One model bucket inside a watch. A watch searches broadly (e.g. "1660") and
 * these groups split the matches into separately scored products (1660,
 * 1660 Super, 1660 Ti), each with its own learned baseline and readiness.
 */
export interface VariantGroup {
  /** Stable identity; renaming the label must not reset the learned baseline. */
  id: string;
  label: string;
  /** Comma-separated terms; every term must be present in the listing title. */
  terms: string;
  /** Optional comma-separated terms that veto a match. */
  exclude?: string;
}

/** Groups proposed from a watch's saved listings; nothing is stored until the watch is saved. */
export interface VariantSuggestions {
  groups: VariantGroup[];
  /** Listings the proposal was drawn from. */
  listings: number;
  /** 'ai' when OpenRouter proposed them, 'titles' for the built-in title analysis. */
  method: 'ai' | 'titles';
}

/** Per-model progress shown on the watch card once variant groups exist. */
export interface WatchVariantStat {
  key: string;
  label: string;
  samples: number;
  targetSamples: number;
  observationHours: number;
  readiness: number;
  typical: number | null;
}
export type ListingDescriptionVerificationDecision = 'pass' | 'reject' | 'unknown';
export type ListingDescriptionVerificationStatus = ListingDescriptionVerificationDecision | 'pending' | 'not-configured' | 'fallback';

export interface ListingDescriptionVerification {
  decision: ListingDescriptionVerificationDecision;
  confidence: number;
  summary: string;
  issues: string[];
  evidence: string[];
}

export interface ListingDetailSnapshot {
  title: string;
  price: number;
  condition?: string | null;
  location?: string | null;
  url: string;
  description: string | null;
  capturedAt: string;
  verificationStatus?: ListingDescriptionVerificationStatus | null;
}

export type SellerType = 'private' | 'business';

/** Quick flag names (server/flags.ts LISTING_FLAGS). Stable: agents and filters key on them. */
export type ListingFlagName = 'for_parts' | 'wanted_ad' | 'swap' | 'replica' | 'accessory' | 'damaged' | 'locked';
export type ListingFlagSource = 'title' | 'condition' | 'description';

/** A deterministic junk signal on a listing's own words; `match` is the normalized text that raised it. */
export interface ListingFlag {
  flag: ListingFlagName;
  match: string;
  in: ListingFlagSource;
}

export interface Listing {
  id: string;
  /** Global marketplace identity, safe for external links and triage actions. */
  marketplaceListingKey?: string;
  /** Watch-specific identity used by the UI and detail requests. */
  associationId?: string;
  watchId?: string | null;
  watchListingId?: number | null;
  title: string;
  subtitle: string;
  marketplace: Marketplace;
  price: number;
  typical: number | null;
  /** Where the displayed typical comes from: the watch's own history or a reference research series band. */
  typicalSource?: 'own-history' | 'reference-band' | null;
  /** Model-variant bucket this listing scored against, when the watch groups variants. */
  variantKey?: string | null;
  variantLabel?: string | null;
  /** How the variant was chosen: the variant's term rules, a Jev fallback pick, or a manual override. */
  variantSource?: 'rule' | 'jev' | 'manual' | null;
  belowTypical: number | null;
  observed: string;
  observedAt: string;
  dealStrength: number;
  dealLabel: DealLabel;
  image: string;
  url: string;
  watch: string;
  condition?: string;
  location?: string;
  shippingAvailable: boolean | null;
  priceNegotiable?: boolean | null;
  /** When Scout first saw the listing (for this watch). */
  firstSeenAt?: string | null;
  /** When the seller posted it, where the marketplace says (OLX). */
  postedAt?: string | null;
  /** The seller's latest refresh or paid bump (OLX). */
  refreshedAt?: string | null;
  /** Paid placement or highlight; null when unknown. */
  promoted?: boolean | null;
  /** From the marketplace's business-account flag; null when unknown. */
  sellerType?: SellerType | null;
  /**
   * What buying here and reselling on the same marketplace would net after
   * its buying costs and seller fee, in whole zł, at the resale price in
   * resaleBasis; null without a typical. Display-only.
   */
  estimatedNet?: number | null;
  /** The resale price and buying costs estimatedNet assumes, and where the price comes from. */
  resaleBasis?: ResaleBasis | null;
  /** The price is at or below the watch's target price. */
  targetHit?: boolean;
  /**
   * Manual search with scoreAgainst only: this result scored against the
   * watch's learned typical the way its scan would. Null when the watch's own
   * filters would not keep the result.
   */
  deal?: SearchDeal | null;
  /** Manual search only: Jev's verdict on the search's checks (rejected listings are not returned). */
  jevCheck?: "passed" | "unconfirmed" | "unchecked";
  /** Failed or unconfirmed checks, or why the listing was not checked. */
  jevCheckNote?: string;
  /**
   * Manual search with typoVariants only: `query` for a row the query's own
   * page returned, `typo:<spelling>` for one only a misspelled search found.
   */
  matchedVia?: string;
  listingId?: string;
  decision?: ListingDecision | null;
  note?: string;
  /** True when the listing was manually hidden by the user. Hidden rows stay stored but are removed from the overview and alerting. */
  hidden?: boolean;
  /** True when the watch's AI relevance filter classified this listing as irrelevant. Shown greyed-out on overview. */
  aiFiltered?: boolean;
  aiDescriptionVerification?: ListingDescriptionVerification | null;
  aiDescriptionVerificationAt?: string | null;
  aiDescriptionVerificationStatus?: ListingDescriptionVerificationStatus | null;
  aiDescriptionVerificationError?: string | null;
  /** How many listings on other marketplaces, seen in the last 3 days and not hidden, look like this same item; absent when Scout knows none. */
  duplicateCount?: number;
  /** The cheapest of those copies by asking price, which can be more than this one's; absent when there are none. */
  duplicateCheapest?: DuplicateSummary;
  /** Quick flags (for parts, wanted ad, swap, replica, accessory, damaged, locked); absent when there are none. */
  flags?: ListingFlag[];
}

/** The cheapest cross-posted copy of a listing seen in the last 3 days, as feed rows carry it. */
export interface DuplicateSummary {
  key: string;
  marketplace: Marketplace;
  /** Its asking price; Vinted's buyer-protection fee and shipping are not included. */
  price: number;
  url: string;
  /** When a scan last saw it. */
  observedAt: string;
}

/**
 * A listing on another marketplace that looks like the same item, cross-posted
 * by its seller. Matched on title, price, condition and location; marketplaces
 * host photos separately, so photos are not compared. A likely copy, not a
 * certainty.
 */
export interface DuplicateListing {
  key: string;
  marketplace: Marketplace;
  title: string;
  price: number;
  url: string;
  image: string;
  /** When a scan last saw it. */
  observedAt: string;
  /** Match score, 0–1. */
  similarity: number;
}

export interface PriceHistoryPoint {
  price: number;
  observedAt: string;
}

export interface ListingAction {
  decision: ListingDecision | null;
  note: string;
  hidden: boolean;
  updatedAt?: string | null;
}

export interface ListingDetail {
  listing: Listing;
  history: PriceHistoryPoint[];
  action: ListingAction;
  descriptionSnapshot?: ListingDetailSnapshot | null;
  firstSeenAt: string;
  lastSeenAt: string;
  verificationTrace?: VerificationTraceEntry[] | null;
  verificationInputHash?: string | null;
  verificationModel?: string | null;
  /** The owning watch's model variants, for reassigning the listing; absent for ungrouped watches. */
  variantGroups?: VariantGroup[];
  /** Copies of this item on other marketplaces that you have not hidden, cheapest first, including ones last seen up to 14 days ago. The server always sends it. */
  duplicates?: DuplicateListing[];
}

export interface VerificationTraceEntry {
  id: number;
  createdAt: string;
  inputHash: string;
  jevModel: string;
  jevAnswer: unknown | null;
  jevConfidence: number | null;
  jevUnsure: boolean;
  jevError: string | null;
  deepseekDecision: string | null;
  agreement: boolean | null;
  visionVerdict: string | null;
  visionConfidence: number | null;
  visionImagesSeen: number | null;
  visionError: string | null;
  note: string | null;
}

export interface VerificationComparison {
  key: string;
  inputHash: string;
  jevModel: string;
  llmModel: string;
  jev: { ok: true; judgment: { decision: string; confidence: number | null; unsure: boolean }; raw: unknown } | { ok: false; error: string };
  llm: { ok: true; verification: ListingDescriptionVerification; raw: unknown } | { ok: false; error: string };
}

/** scout_verify_listing: a listing's stored description-check verdict after an on-demand check in one watch's context. */
export interface AgentListingVerification {
  key: string;
  /** The watch whose query, terms and checks the check used; null for the generic check. */
  watch: { id: string; name: string } | null;
  /** pass, reject or unknown; fallback after a provider outage. */
  status: ListingDescriptionVerificationStatus | null;
  /** For unknown and fallback: why there is no verdict. Scans still alert such deals, marked unverified; only a reject holds them. */
  unverifiedReason: string | null;
  verification: ListingDescriptionVerification | null;
  checks: VerificationCheck[];
  model: string | null;
  verifiedAt: string | null;
  error: string | null;
  /** True when the verdict was one Scout had already stored, so no AI call ran for it. */
  reused: boolean;
}

/**
 * Current visible Strong+ findings for one watch, split by deal tier. Counts
 * are listings still seen within the feed freshness window, excluding rows the
 * watch filters out and any the user marked as hidden. All zeros means the
 * watch has no qualifying findings right now (or is still learning).
 */
export interface WatchDealCounts {
  exceptional: number;
  veryStrong: number;
  strong: number;
}

/**
 * An OLX category a watch or search is scoped to, picked from OLX's own facet
 * counts. `path` is OLX's slug path; only `id` is sent to OLX.
 */
export interface OlxCategory {
  id: number;
  label: string;
  path: string;
}

export interface OlxCategoryOption extends OlxCategory {
  /** OLX hits for the query in this category (includes subcategories). */
  count: number;
}

export interface Watch {
  id: string;
  name: string;
  query: string;
  terms: string;
  excluded: string;
  sources: Marketplace[];
  /** Always "Polska": Scout no longer filters by location; kept for older iOS builds. */
  location: string;
  condition: string;
  samples: number;
  targetSamples: number;
  observationHours: number;
  readiness: number;
  status: 'Learning' | 'Ready' | 'Paused' | 'Archived';
  interval: number;
  /** Optional per-marketplace check cadence in minutes; unset sources use interval. */
  sourceIntervals?: Partial<Record<Marketplace, number>>;
  nextScan: string;
  enabled: boolean;
  exactUrls: string[];
  sensitivity: number;
  shippingOnly: boolean;
  typoVariants: boolean;
  aiRelevance: boolean;
  /** Things Jev looks for while verifying this watch's very strong and exceptional deals. */
  verificationChecks?: VerificationCheck[];
  variantGroups: VariantGroup[];
  /** No groups yet and Scout will propose them from listing titles once enough are saved. */
  variantGroupsAuto?: boolean;
  /** Per-model sample/readiness/typical breakdown; empty without configured groups. */
  variants: WatchVariantStat[];
  /** How many Exceptional/Very strong/Strong findings this watch currently has. */
  dealCounts: WatchDealCounts;
  /**
   * The watch-wide typical asking price its latest scan scored listings
   * against. Only set on a watch without model variants (those carry one per
   * variant in `variants`); null until a scan has scored against a typical.
   */
  typical?: number | null;
  /** Where `typical` comes from: own asking prices, or the reference research series' probable-sale band while the watch is still learning. */
  typicalSource?: 'own-history' | 'reference-band' | null;
  /** Middle half of the current baseline's prices (the band's for a reference-band typical); null with fewer than 4 prices. */
  p25?: number | null;
  p75?: number | null;
  /**
   * The deviation score's denominator: about 1.48 × the median absolute
   * deviation, at least 3.5% of the typical. Like p25/p75 it describes the
   * current baseline (what the next scan scores against), so for a listing
   * already scored (typical − price) / robustScale only approximates its
   * deviation.
   */
  robustScale?: number | null;
  referenceMarketWatchId: string | null;
  minPrice: number | null;
  maxPrice: number | null;
  /** OLX scans only search this category; null searches all of OLX. */
  olxCategory?: OlxCategory | null;
  /** Only learn from and alert on this seller type; null is any seller. */
  sellerType?: SellerType | null;
  /** Skip paid placements and highlights. */
  ignorePromoted?: boolean;
  /** Alert as soon as a listing is at or below this price, even while learning. */
  targetPrice?: number | null;
  /** Deal alerts also need the listing to be this many zł below the typical. */
  minSaving?: number | null;
  archivedAt?: string | null;
}

/**
 * `require`: hold the alert unless the listing clearly shows it.
 * `exclude`: reject only when Jev is near-certain the listing matches it.
 */
export interface VerificationCheck {
  text: string;
  mode: "require" | "exclude";
}

export interface WatchAnalyticsPoint {
  date: string;
  medianPrice: number | null;
  lowerPrice: number | null;
  upperPrice: number | null;
  listingCount: number;
}

export interface WatchAnalyticsSource {
  source: Marketplace;
  medianPrice: number | null;
  listingCount: number;
  strongDealCount: number;
}

export interface WatchAnalytics {
  watchId: string;
  watchName: string;
  rangeDays: number;
  firstObservedAt: string | null;
  lastObservedAt: string | null;
  /** Daily price observations in the window: one per listing per day. */
  totalObservations: number;
  current: {
    medianPrice: number | null;
    lowerPrice: number | null;
    upperPrice: number | null;
    minPrice: number | null;
    maxPrice: number | null;
    listingCount: number;
    strongDealCount: number;
    strongDealRate: number | null;
  };
  medianChangePercent: number | null;
  points: WatchAnalyticsPoint[];
  sources: WatchAnalyticsSource[];
  /** This watch's recorded negotiations (its `watches` lists are empty); null with none. Only on the HTTP route. */
  negotiations?: NegotiationFigures | null;
}

/** Scout's typical price for one watch bucket or research series (scout_price_reference). */
export interface PriceReferenceFigure {
  kind: 'watch' | 'research';
  id: string;
  name: string;
  /** The model variant's label on a grouped watch; null otherwise. */
  variant: string | null;
  /** Null below 4 samples. */
  typicalPrice: number | null;
  p25: number | null;
  p75: number | null;
  samples: number;
  ready: boolean;
  basis: string;
  updatedAt: string | null;
}

export interface PriceReferenceMatch extends PriceReferenceFigure {
  variantKey: string | null;
  match: 'exact' | 'variant' | 'broader' | 'narrower';
  matchedTokens: string[];
  unmatchedTokens: string[];
  typicalSource: 'own-history' | 'reference-band' | 'probable-sale-band' | 'research-asking' | null;
  observationHours: number | null;
  enabled: boolean;
  filters: {
    minPrice: number | null;
    maxPrice: number | null;
    shippingOnly: boolean;
    sources: Marketplace[];
    requested: { sources: Marketplace[] | null; minPrice: number | null; maxPrice: number | null };
  };
}

/** Local PC-parts market (olxdemon engine) OLX figure. Never part of `best`, never stored in scout.sqlite, never scored. */
export interface ExternalPriceFigure extends PriceReferenceFigure {
  source: 'olxdemon';
  marketplace: 'OLX';
  currency: 'PLN';
  lookup: 'listing' | 'title' | 'key';
  productKey: string | null;
  conditionGroup: 'new' | 'used' | 'damaged' | 'all' | null;
  typicalSource: 'probable-sale-band' | 'research-asking';
  asOf: string | null;
  stale: boolean;
  probableSales: 'learning' | 'partial_window' | 'ready' | null;
  dataVersion: string | null;
  flags: string[];
  comparison: {
    price: number;
    vsTypical: number;
    position: 'below_p25' | 'p25_to_median' | 'median_to_p75' | 'above_p75' | null;
    band: 'asking' | 'probable_sale';
  } | null;
  url: string | null;
}

export interface ExternalPriceResponse {
  configured: boolean;
  external: ExternalPriceFigure | null;
  note: string | null;
}

export interface ExternalPriceSettings {
  configured: boolean;
  origin: string | null;
  tokenConfigured: boolean;
  state: 'off' | 'local' | 'config-error' | 'token-missing' | 'unknown' | 'ok' | 'failing' | 'token-rejected' | 'no-api';
  lastOkAt: string | null;
  lastError: string | null;
  dataAsOf: string | null;
}

export interface PriceReference {
  query: string;
  /** The best-matching figure with a price from at least 4 samples, or null. Never a partial object. */
  best: PriceReferenceFigure | null;
  matches: PriceReferenceMatch[];
  /** Final prices of the operator's own negotiations; null until one is recorded. Never part of typicalPrice. */
  outcomes: PriceReferenceOutcomes | null;
  notes: string[];
  /** PC-parts OLX market figure, when configured; never part of `best`. */
  external?: ExternalPriceFigure | null;
}

export type NegotiationRole = 'buy' | 'sell';
export type NegotiationOutcome = 'agreed' | 'lost' | 'abandoned' | 'expired';

export interface OutcomeShare {
  /** Negotiations recorded, whatever their outcome. */
  negotiations: number;
  agreed: number;
  /** Median of final price ÷ asking price over the agreed ones, to 2 decimals; null with none agreed. */
  shareOfAsking: number | null;
}

export interface RoleOutcomes extends OutcomeShare {
  marketplaces: Partial<Record<Marketplace, OutcomeShare>>;
  /** Watches with outcomes: in scout_price_reference, among the query's matches; in analytics, all of them, most agreed first. */
  watches: Array<OutcomeShare & { id: string; name: string; marketplaces: Partial<Record<Marketplace, OutcomeShare>> }>;
}

/** Recorded outcomes by role; a role with none is left out. */
export type PriceReferenceOutcomes = Partial<Record<NegotiationRole, RoleOutcomes>>;

/**
 * Recorded outcomes for the analytics screens: all time, never part of any
 * asking-price figure. Shares are computed as in scout_price_reference; the
 * screens show a group's share only once it has `minAgreed` agreed
 * negotiations, and its counts below that.
 */
export interface NegotiationFigures extends PriceReferenceOutcomes {
  minAgreed: number;
}

/** scout_record_outcome's reply: the stored outcome. */
export interface RecordedOutcome {
  negotiationId: string;
  listingKey: string;
  role: NegotiationRole;
  outcome: NegotiationOutcome;
  asking: number;
  price: number | null;
  shareOfAsking: number | null;
  rounds: number | null;
  date: string;
  /** The watch the listing was placed in; null when no watch tracks it. */
  watchId: string | null;
  /** False when this negotiation id was already recorded; its row was updated instead. */
  created: boolean;
}

/** Coarse condition class: Vinted's grades and OLX's Używane are all `used`. */
export type ConditionClass = 'new' | 'used' | 'damaged';

export interface ComparableListing {
  /** `<Marketplace>:<listingId>`. */
  key: string;
  title: string;
  price: number;
  condition: string | null;
  location: string | null;
  /** Vinted always ships; null when the marketplace did not say. */
  shipping: boolean | null;
  /** Since the marketplace's posting time where it reports one (OLX), else since Scout first saw it. */
  daysListed: number | null;
  url: string;
}

/** scout_comparables: other active listings of the same item, cheapest first. */
export interface Comparables {
  listing: { key: string; price: number; condition: string | null; daysListed: number | null };
  /** How the item was placed: its own watch association, or its title matched the way a scan would. Null when no watch tracks it. */
  watch: { id: string; name: string; variant: string | null; via: 'association' | 'title-match' } | null;
  /** The condition class comparables were limited to; null when this listing's condition is unknown. */
  condition: ConditionClass | null;
  /** All matching comparables; `comparables` holds the cheapest of them. */
  count: number;
  /** Median price of all matching comparables, from 3 of them. */
  median: number | null;
  /** This listing's price against that median: negative is below it. */
  vsMedian: { pln: number; percent: number } | null;
  comparables: ComparableListing[];
  notes: string[];
}

/** One of a seller's listings, as Scout stored it or the marketplace listed it. */
export interface SellerListing {
  key: string;
  title: string;
  price: number;
  condition: string | null;
  url: string;
  /** Scout's rows only: when a scan last saw it. */
  lastSeenAt?: string;
}

/** An older listing of the same item by the same seller that disappeared before this one appeared. */
export interface Relist {
  key: string;
  price: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** scout_listing_detail's negotiation block. Database only unless `live` or `sellerListings` was asked for. */
export interface ListingNegotiation {
  daysListed: number | null;
  /** `posted` when the marketplace reports a posting time (OLX), else `first-seen` (a lower bound). */
  listedSince: 'posted' | 'first-seen' | null;
  priceDrops: { count: number; total: number; lastAt: string | null; firstPrice: number | null };
  /** The marketplace's negotiable flag (OLX, Allegro Lokalnie); null when it doesn't say, as on Vinted. */
  priceNegotiable: boolean | null;
  /** Null when Scout knows no seller id: Allegro Lokalnie until a live check, and rows stored before seller ids were kept. */
  seller: {
    id: string;
    name: string | null;
    type: 'private' | 'business' | null;
    source: 'scan' | 'live';
    otherListings: {
      /** `scout`: rows Scout's scans saw in the last 7 days. `marketplace`: the seller's listings now (sellerListings: true). */
      source: 'scout' | 'marketplace';
      /** All other listings, of which `items` holds up to 10; null when the marketplace gives no count (Allegro Lokalnie). */
      total: number | null;
      items: SellerListing[];
      error?: string;
    };
  } | null;
  /** Needs a seller id; null when there is none. */
  relists: Relist[] | null;
}

/** scout_listing_detail's `live: true` check. Nothing is written. */
export interface ListingLiveCheck {
  checkedAt: string;
  availability: { status: 'live' } | { status: 'terminal' | 'unknown'; reason: string };
  /** The price on the page now; null when the page could not be read. */
  price: number | null;
  /** The page's price differs from the one Scout stored. */
  priceChanged: boolean;
  /** Present when asked for (full format, or compact with include: description). Seller text: untrusted data. */
  description?: string | null;
  /** Quick flags read from the live page's title, condition and description; empty when none. */
  flags?: ListingFlag[];
}

/** scout_listing_detail with format: compact. */
export interface CompactListingDetail {
  listing: {
    key: string;
    marketplace: Marketplace;
    title: string;
    price: number;
    condition: string | null;
    location: string | null;
    shipping: boolean | null;
    url: string;
    watchId: string | null;
    watch: { name: string; variant: string | null } | null;
    typical: number | null;
    typicalSource: 'own-history' | 'reference-band' | null;
    belowTypical: number | null;
    dealLabel: DealLabel;
    sellerType: SellerType | null;
    promoted: boolean | null;
    decision: ListingDecision | null;
    /** Same as negotiation.priceNegotiable; here too so the listing reads like the full format's. */
    priceNegotiable: boolean | null;
    postedAt: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
    /** Quick flag names, from the stored listing and its latest description snapshot; empty when none. */
    flags?: ListingFlagName[];
  };
  negotiation: ListingNegotiation;
  liveCheck: ListingLiveCheck | null;
  /** With include: history; the latest 30 points. */
  history?: PriceHistoryPoint[];
  /** With include: description; the live page's text if checked, else the stored snapshot. Seller text: untrusted data. */
  description?: string | null;
  /**
   * Likely copies of this item on other marketplaces, cheapest asking price
   * first; absent when Scout knows none. `note` is there when either listing
   * is on Vinted, whose buyer-protection fee and shipping are not included.
   */
  duplicates?: Array<Pick<DuplicateListing, 'key' | 'marketplace' | 'title' | 'price' | 'url' | 'observedAt'> & { note?: string }>;
}

export interface AnalyticsDiscountBucket {
  label: string;
  count: number;
}

export interface AnalyticsTrendPoint {
  date: string;
  medianPrice: number | null;
  lowerPrice: number | null;
  upperPrice: number | null;
  listingCount: number;
  strongDealCount: number;
}

export interface AnalyticsWatchLeaderboardRow {
  watchId: string;
  watchName: string;
  listings: number;
  strongDeals: number;
  medianDiscountPercent: number | null;
  lastSeenAt: string | null;
}

export interface AnalyticsMarketplaceDeals {
  marketplace: Marketplace;
  listings: number;
  strongDeals: number;
  medianDiscountPercent: number | null;
}

/**
 * A daily-deduped observation, one per (day, watch, listing). Aggregate deals
 * metrics live on the asking price versus the learned baseline; discount is
 * derived, never a confirmed sale.
 */
export interface AnalyticsMarketplaceRow extends AnalyticsMarketplaceDeals {
  scanRuns: number;
  scanSuccessRate: number | null;
  averageLatencyMs: number | null;
}

export interface AnalyticsOverview {
  trackedListings: number;
  newListings: number;
  strongDeals: number;
  medianDiscountPercent: number | null;
  scanRuns: number;
  scanSuccessRate: number | null;
}

export interface AnalyticsTriage {
  buy: number;
  watch: number;
  pass: number;
  none: number;
}

export interface AnalyticsAiQuality {
  relevanceJudged: number;
  relevancePassRate: number | null;
  shadowJudged: number;
  shadowAgreementRate: number | null;
}

export interface AnalyticsData {
  rangeDays: number;
  watchId: string | null;
  marketplace: Marketplace | null;
  generatedAt: string;
  overview: AnalyticsOverview;
  trend: AnalyticsTrendPoint[];
  discountDistribution: AnalyticsDiscountBucket[];
  watchLeaderboard: AnalyticsWatchLeaderboardRow[];
  marketplaceComparison: AnalyticsMarketplaceRow[];
  triage: AnalyticsTriage;
  aiQuality: AnalyticsAiQuality;
  /**
   * Recorded negotiations under the watch and marketplace filters, all time.
   * Null until one is recorded; with none matching the filters, no role.
   * Always on the HTTP route; scout_analytics only when asked.
   */
  negotiations?: NegotiationFigures | null;
}

export interface SearchFilters {
  query: string;
  terms?: string;
  excluded?: string;
  sources: Marketplace[];
  minPrice?: number | null;
  maxPrice?: number | null;
  shippingOnly?: boolean;
  condition?: string;
  /** OLX only: private sellers or business accounts. */
  ownerType?: "private" | "business" | null;
  /** OLX only: search a single category. */
  olxCategory?: OlxCategory | null;
  /** 1-based marketplace result page; the UI pages past the per-request cap. */
  page?: number;
  /**
   * Which listings each marketplace returns: `relevance` (default) keeps its
   * own order, `newest` asks for the most recently posted first, as watch
   * scans do. Results still come back sorted by price either way.
   */
  sort?: "relevance" | "newest";
  /** Client-generated id that correlates streamed per-source progress events. */
  searchId?: string;
  /** Run the Jev/LLM relevance filter for this search; default true when omitted. */
  aiRelevance?: boolean;
  /** Things for Jev to confirm (require) or rule out (exclude) on each result. */
  verificationChecks?: VerificationCheck[];
  /**
   * Score each result against a watch's learned typical: "auto" picks the
   * watch the query matches, anything else is a watch id. Database only.
   */
  scoreAgainst?: string | null;
  /** Leave out results carrying any of these quick flags, before the AI relevance filter and Jev checks run. */
  excludeFlags?: ListingFlagName[];
  /** Search marketplaces whose connector is backed off after repeated failed scans too. */
  ignoreBackoff?: boolean;
  /**
   * Page 1 only: also search a few misspellings of the query on each
   * marketplace whose own page loaded, for listings that misspell the product.
   */
  typoVariants?: boolean;
  /**
   * Answer within this many ms (5000-120000; the server default otherwise),
   * the wait for a free search slot included. Marketplaces not finished by
   * then come back as errors; the search keeps running for a repeat to join.
   */
  deadlineMs?: number;
  /** Skip the few-minute result cache (an identical search already running is still joined). */
  refresh?: boolean;
}

/** One misspelled search a manual search with typoVariants ran on a marketplace. */
export interface SearchTypoVariantStatus {
  query: string;
  status: "ok" | "error";
  /** Rows the misspelled search returned. */
  fetched: number;
  /** Rows the query's own page did not have that passed the search's filters (before AI relevance). */
  matched: number;
  /** Why the search failed; only on an error. */
  message?: string;
}

/**
 * A manual-search result priced against a watch's baseline, exactly as the
 * watch's scan would score it at this price. Asking prices, not sales.
 */
export interface SearchDeal {
  /** The variant bucket's typical asking price; null while the watch is still learning it. */
  typical: number | null;
  /** Percent below the typical, one decimal; negative above it. */
  discountPercent: number | null;
  /** Robust z-score below the typical, two decimals. */
  deviation: number | null;
  /** Deal strength on the feed's scale: 5 Exceptional, 4 Very strong, 3 Strong, 2 Watch, 1 at or above typical. */
  tier: number | null;
  label: DealLabel | null;
  /** Clears the watch's deal bar (a ready baseline, 18%+ off and the spread test), as a scan decides. */
  qualifies: boolean;
  /** own-history: the watch's ready baseline; reference-band: its research series while learning; learning: no typical yet. */
  basis: 'own-history' | 'reference-band' | 'learning';
  /** The model variant this result scored in, on a watch with variants. */
  variantKey: string | null;
  variantLabel: string | null;
}

/** Which watch a manual search's results were scored against (scoreAgainst). */
export interface SearchScoredAgainst {
  watchId: string;
  name: string;
  /** How the query matched the watch; null when scoreAgainst named a watch the query does not match. */
  match: 'exact' | 'variant' | 'broader' | 'narrower' | null;
  notes: string[];
}

export interface SearchSourceStatus {
  source: Marketplace;
  /** `searching` is a client-side placeholder until the source reports back. */
  status: "ok" | "error" | "searching";
  count: number;
  pendingShipping: number;
  durationMs: number;
  message: string;
  /**
   * Only on a source skipped because its connector is backed off: when the
   * pause ends (ISO). Its kind is `backoff` in the MCP search details.
   */
  backoffUntil?: string;
  /**
   * Only with typoVariants, on a marketplace whose own page loaded: each
   * misspelled search run on it. One failing never fails the marketplace.
   */
  variants?: SearchTypoVariantStatus[];
}

export interface ManualSearchResponse {
  listings: Listing[];
  sources: SearchSourceStatus[];
  /** Only when scoreAgainst was sent: the watch used, or null when "auto" matched none. */
  scoredAgainst?: SearchScoredAgainst | null;
  /** Only when typoVariants was sent: the misspellings searched; empty past page 1 or when no word qualifies. */
  typoVariants?: string[];
  /** Only on a repeat answered from the few-minute result cache (send refresh to skip it). */
  fromCache?: true;
  /** With fromCache: when the search that produced the result finished. */
  cachedAt?: string;
  /** Local OLX PC-parts market reference matched to the search query, when pcparts is configured and matches. */
  marketReference?: ExternalPriceFigure | null;
}

/** Probable-sale estimate band — never a confirmed/completed-sale price. */
export interface SaleBand {
  p25: number | null;
  median: number | null;
  p75: number | null;
  sampleCount: number;
  eligibleCount: number;
  excludedStale: number;
  windowDays: number;
  computedAt: string;
}

export interface MarketWatch {
  id: string;
  name: string;
  query: string;
  terms: string;
  excluded: string;
  /** Always "Polska": Scout no longer filters by location; kept for older iOS builds. */
  location: string;
  condition: string;
  sources: Marketplace[];
  intervalHours: number;
  minPrice: number | null;
  maxPrice: number | null;
  shippingOnly: boolean;
  typoVariants: boolean;
  /** Part of the research criteria: changing it starts a new series. */
  olxCategory?: OlxCategory | null;
  enabled: boolean;
  nextScan: string;
  lastScan: string;
  totalListings: number;
  activeListings: number;
  endedListings: number;
  saleBand: SaleBand | null;
  activeVersionId?: string | null;
}

export type MarketWatchInput = Pick<MarketWatch, 'name' | 'query' | 'terms' | 'excluded' | 'condition' | 'sources' | 'intervalHours' | 'minPrice' | 'maxPrice' | 'shippingOnly' | 'typoVariants' | 'olxCategory'>;

export interface MarketTrackedListing {
  id: number;
  marketWatchId: string;
  watchName: string;
  marketplace: Marketplace;
  listingId: string;
  title: string;
  url: string;
  image: string;
  firstPrice: number;
  lastPrice: number;
  lowestPrice: number;
  priceChangePercent: number;
  firstSeenAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  status: 'active' | 'ended' | 'superseded';
  availabilityStatus?: 'live' | 'terminal' | 'unknown' | null;
  endedReason?: string | null;
  missingScans: number;
  observations: number;
  snapshotStatus?: 'pending' | 'saved' | 'failed' | null;
}

export interface MarketListingSnapshotImage {
  id: number;
  position: number;
  byteSize: number;
}

export interface MarketListingSnapshot {
  id: number;
  marketplace: Marketplace;
  listingId: string;
  title: string;
  price: number;
  condition: string | null;
  location: string | null;
  url: string;
  description: string | null;
  capturedAt: string;
  images: MarketListingSnapshotImage[];
}

export interface MarketWatchTrendPoint {
  date: string;
  medianPrice: number | null;
  lowerPrice: number | null;
  upperPrice: number | null;
  listingCount: number;
}

export interface MarketWatchTrend {
  marketWatchId: string;
  watchName: string;
  rangeDays: number;
  firstObservedAt: string | null;
  lastObservedAt: string | null;
  totalObservations: number;
  probableSaleMedian: number | null;
  points: MarketWatchTrendPoint[];
}

export interface MarketResearchData {
  watches: MarketWatch[];
  listings: MarketTrackedListing[];
  aggregates?: {
    overallMedianPrice: number | null;
    endedCount: number;
    activeCount: number;
    saleBand?: SaleBand | null;
  };
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    hasNext: boolean;
  };
}

export interface Connector {
  name: Marketplace | 'Discord' | 'ntfy';
  kind: 'marketplace' | 'discord' | 'ntfy';
  status: 'OK' | 'Warning' | 'Degraded' | 'Idle';
  detail: string;
  lastSuccess: string;
  color: string;
  requests: number;
  latency: string;
}

export interface DashboardStats {
  watching: number;
  newToday: number;
  strongDeals: number;
  /** Fresh feed rows AI relevance filtering judged irrelevant, hidden ones included (Overview's "N filtered by AI", Listings' AI view). */
  aiFiltered: number;
}

export interface ConnectorRun {
  id: number;
  source: string;
  status: string;
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
  duration: string;
}

export interface LogEntry {
  id: number;
  at: string;
  level: 'info' | 'error';
  scope: 'watch' | 'research' | 'diagnostics';
  message: string;
}

export interface NotificationRecord {
  id: number;
  title: string;
  reason: string;
  observedAt: string;
  status: string;
  listingKey?: string | null;
  watchId?: string | null;
  url?: string | null;
}

export interface SettingsData {
  defaultInterval: number;
  nightInterval: number;
  webhookConfigured: boolean;
  webhookMasked: string | null;
  discordMinimumPriority: NotificationPriority;
  dailyDigest: DailyDigestSettings;
  ntfy: NtfySettings;
  ai: AiSettings;
  publicExposureWarning: boolean;
  authEnabled: boolean;
  marketplaceSessions: MarketplaceSession[];
  externalPrices: ExternalPriceSettings;
}

export interface DailyDigestSettings {
  enabled: boolean;
  time: string;
  discord: boolean;
  ntfy: boolean;
  lastSentAt: string | null;
}

export interface AiSettings {
  configured: boolean;
  model: string;
  source: 'settings' | 'environment' | 'none';
}

export interface NtfySettings {
  configured: boolean;
  serverUrl: string | null;
  topicMasked: string | null;
  tokenConfigured: boolean;
  minimumPriority: NotificationPriority;
  /** Alerts open the Scout iOS app; the marketplace page becomes an action button. */
  openInApp: boolean;
}

export interface MarketplaceSession {
  marketplace: Marketplace;
  label: string;
  connected: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  lastUsedAt: string | null;
  detail: string;
  /** Connected MCP clients and agents may fetch this session over MCP for their own browser. */
  sharedWithApps: boolean;
  /** Scans, detail checks and AI verification render with this session; off keeps them anonymous. */
  useForChecks: boolean;
  /** The last definite signed-in check: null until one told either way. checkDetail is the latest attempt. */
  signedIn: boolean | null;
  checkedAt: string | null;
  checkDetail: string | null;
}

export interface MarketplaceSessionCheck {
  marketplace: Marketplace;
  signedIn: boolean | null;
  checkedAt: string;
  detail: string;
  sessions: MarketplaceSession[];
}

export interface DashboardData {
  listings: Listing[];
  watches: Watch[];
  connectors: Connector[];
  stats: DashboardStats;
  lastScan: string;
  lastScanTime: string;
}

export type { FeePreset, FeePresets, FlipChannel, FlipDelivery, FlipListing, FlipListingChannel, ListingChannel, ListingCondition, ParcelSize } from './profit';

export interface Flip {
  id: number;
  title: string;
  /** `Marketplace:listingId` of the listing it was bought from, when known. */
  listingKey: string | null;
  watchId: string | null;
  buyChannel: import('./profit').FlipChannel;
  /** YYYY-MM-DD */
  boughtOn: string;
  buyPrice: number;
  buyCosts: number;
  /** Where it is currently listed for sale; drives the delist checklist. */
  listedOn: import('./profit').FlipChannel[];
  soldOn: string | null;
  saleChannel: import('./profit').FlipChannel | null;
  salePrice: number | null;
  saleFee: number | null;
  saleCosts: number | null;
  /** Channels already delisted after the sale. */
  delisted: import('./profit').FlipChannel[];
  note: string;
  createdAt: string;
  updatedAt: string;
  /** What to post, filled into the marketplace forms by the browser extension. */
  listing: import('./profit').FlipListing | null;
  /** Listing photos in posting order; bytes come from `/api/flip-photos/:id`. */
  photos: FlipPhoto[];
  /** Marked "Ready to list": an MCP agent posts it on the `ready` channels. */
  readyToList: boolean;
  /** Each picked marketplace and how posting went; `listed` ones stay after a cancel. */
  listingChannels: import('./profit').FlipListingChannel[];
  /**
   * The draft's revision: moves only when what gets posted changes, never
   * when a channel's status is recorded. Null until the draft is first saved.
   */
  listingRevisedAt: string | null;
  /** Local OLX PC-parts market reference matched to this flip, when pcparts is configured and matches. Read-only, never stored. */
  marketReference?: ExternalPriceFigure | null;
}

/** A candidate flip opportunity surfaced on the Flips page, backed by Scout's own basis or OLX PC-parts market data. */
export interface FlipOpportunity {
  id: string;
  listingKey: string;
  watchId: string | null;
  watch: string;
  title: string;
  marketplace: Marketplace;
  price: number;
  typical: number | null;
  dealStrength: number;
  dealLabel: DealLabel;
  url: string;
  image: string;
  observed: string;
  observedAt: string;
  estimatedNet: number;
  resaleBasis: ResaleBasis;
  /** Net profit as a percentage of estimated resale price, rounded to whole percent. */
  marginPercent: number | null;
  /** Local OLX PC-parts market reference when matched; null otherwise. */
  marketReference: ExternalPriceFigure | null;
}

export interface FlipPhoto {
  id: number;
  mime: string;
  byteSize: number;
}

/** A resale listing drafted from the listing a flip was bought through. */
export interface ResaleListingDraft {
  title: string;
  description: string;
  condition: import('./profit').ListingCondition | null;
  /** The item's kind as marketplaces name categories; empty when unknown. */
  category: string;
  /** `ai` when OpenRouter rewrote it, `copy` when it is the original text. */
  method: 'ai' | 'copy';
  /** The listing it was bought through; null when written from the operator's notes. */
  source: { marketplace: string; title: string; url: string; description: string | null } | null;
}

export interface FlipsData {
  flips: Flip[];
  feePresets: import('./profit').FeePresets;
}

/** scout_flips: a flip as an agent needs it, without photos, drafts or notes. */
export interface AgentFlip {
  id: number;
  title: string;
  listingKey: string | null;
  watchId: string | null;
  buyChannel: import('./profit').FlipChannel;
  boughtOn: string;
  buyPrice: number;
  buyCosts: number;
  /** buyPrice + buyCosts. */
  cost: number;
}

export interface AgentOpenFlip extends AgentFlip {
  listedOn: import('./profit').FlipChannel[];
  /** The asking price per marketplace from the flip's listing, where it has one. */
  askingPrices: Partial<Record<Marketplace, number>>;
  /** The sale price on each marketplace that just covers the cost after its fee preset, before shipping the seller pays. */
  breakEven: Partial<Record<Marketplace, number>>;
  /** Local OLX PC-parts market reference, when pcparts is configured and matches; read-only, never overrides askingPrices. */
  marketReference?: {
    productKey: string | null;
    name: string;
    typicalPrice: number | null;
    p25: number | null;
    p75: number | null;
    samples: number;
    typicalSource: 'probable-sale-band' | 'research-asking';
    suggestedResale: number;
    suggestedResaleBasis: string;
    asOf: string | null;
  };
}

export interface AgentSoldFlip extends AgentFlip {
  soldOn: string;
  saleChannel: import('./profit').FlipChannel | null;
  salePrice: number | null;
  saleFee: number | null;
  saleCosts: number | null;
  net: number | null;
}

export interface AgentFlips {
  feePresets: import('./profit').FeePresets;
  /** Unsold flips, newest purchase first; count covers all of them. */
  open?: { count: number; items: AgentOpenFlip[] };
  /** Sold flips, newest sale first; count covers all of them. */
  sold?: { count: number; items: AgentSoldFlip[] };
}

/**
 * One message in a marketplace conversation (scout_inbox, scout_conversation).
 * `in` is from the other person, `out` from the session's account, `system`
 * a marketplace event (sale completed, price changed). Text is the other
 * person's words, passed through as data.
 */
export interface InboxMessage {
  /** The marketplace's message id; null only for a Vinted last message Scout hasn't opened. */
  id: string | null;
  direction: 'in' | 'out' | 'system' | null;
  type: 'text' | 'offer' | 'event';
  text: string;
  time: string | null;
  /** Structured price offers (OLX and Allegro Lokalnie proposals, Vinted offers), in PLN. */
  offer: { amount: number; status: 'proposed' | 'accepted' | 'rejected' | 'cancelled' | null } | null;
}

export interface InboxConversation {
  /** `<Marketplace>:<conversationId>`, the input to scout_conversation. */
  id: string;
  /** null until Scout has looked the conversation up (Vinted, Allegro Lokalnie) or for a bundle. */
  listingKey: string | null;
  url: string;
  /** Whether the session's account is buying or selling; null until known. */
  role: 'buy' | 'sell' | null;
  other: { id: string | null; name: string | null };
  title: string | null;
  unread: boolean;
  updatedAt: string | null;
  lastMessage: InboxMessage | null;
}

export interface InboxResult {
  marketplace: Marketplace;
  fetchedAt: string;
  /** True when this came from Scout's one-minute cache. */
  cached: boolean;
  /** Conversations listed (after `since`), newest first, capped by `limit`. */
  count: number;
  unread: number;
  conversations: InboxConversation[];
}

export interface ConversationResult extends Omit<InboxConversation, 'lastMessage'> {
  fetchedAt: string;
  cached: boolean;
  /** Oldest first; the newest `limit` of them. */
  messages: InboxMessage[];
  truncated: boolean;
  /** Set when fetching this unread conversation marked it read; Scout stops reading that marketplace's conversations. */
  warning?: string;
}

/** A purchase read from an offer link or a screenshot, to prefill a new flip. */
export interface FlipImport {
  title: string;
  buyChannel: import('./profit').FlipChannel;
  buyPrice: number | null;
  /** Shipping and buyer fees on top of the item, when the source shows them. */
  buyCosts: number | null;
  /** Only when the source shows the purchase date. */
  boughtOn: string | null;
  /** Set only when Scout tracks the listing, so a resale draft can use it. */
  listingKey: string | null;
  watchId: string | null;
  url: string | null;
  /** `scout`: a listing Scout tracks; `page`: the live offer page; `screenshot`: read by the vision model. */
  method: 'scout' | 'page' | 'screenshot';
  /** Things the operator should check before saving. */
  warnings: string[];
}

/** An app let in over OAuth (Settings → Connected apps); its token works on /mcp only. */
export type ConnectedApp = { id: number; name: string; connectedAt: string; lastUsedAt: string | null };
