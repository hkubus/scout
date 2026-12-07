import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, BarChart3, Bell, Check, ExternalLink, ListFilter, LoaderCircle, Search, SlidersHorizontal } from "lucide-react";
import { api } from "./api";
import { marketplaceColors } from "./data";
import { subscribe } from "./events";
import { listingRowKey, reuseUnchangedListings, sameListingFields } from "./listingRows";
import { comparePriceToMarket, marketCaveats, suggestedResaleFromMarket } from "./pcpartsPricing";
import type { WatchPreset } from "./presets";
import { OlxCategoryPicker } from "./OlxCategoryPicker";
import { listingAge } from "./listingSignals";
import { CONDITION_OPTIONS, discountDisplay, formatPln, ListingThumbnail, PageHeader, SelectControl } from "./ui";
import { VerificationChecksEditor, cleanVerificationChecks } from "./VerificationChecksEditor";
import type { ExternalPriceFigure, Listing, Marketplace, OlxCategory, SearchFilters, SearchScoredAgainst, SearchSourceStatus, VerificationCheck } from "./types";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong";

export type SearchResultSort = "price" | "newest" | "negotiable";

const resultSortOptions: Array<{ value: SearchResultSort; label: string }> = [
  { value: "price", label: "Lowest price" },
  { value: "newest", label: "Newest posted" },
  { value: "negotiable", label: "Negotiable first" },
];

export function sortSearchListings(listings: Listing[], sort: SearchResultSort): Listing[] {
  const copy = [...listings];
  if (sort === "newest") {
    return copy.sort((a, b) => {
      const aTime = Date.parse(a.postedAt ?? a.observedAt);
      const bTime = Date.parse(b.postedAt ?? b.observedAt);
      const safeA = Number.isFinite(aTime) ? aTime : 0;
      const safeB = Number.isFinite(bTime) ? bTime : 0;
      if (safeB !== safeA) return safeB - safeA;
      return a.price - b.price;
    });
  }
  if (sort === "negotiable") {
    const rank = (value: boolean | null | undefined) => (value === true ? 0 : value === false ? 2 : 1);
    return copy.sort((a, b) => {
      const diff = rank(a.priceNegotiable) - rank(b.priceNegotiable);
      return diff !== 0 ? diff : a.price - b.price;
    });
  }
  return copy.sort((a, b) => a.price - b.price);
}

/** Last search snapshot kept in memory across view switches so returning to Search restores results. */
interface SavedSearchState {
  query: string;
  terms: string;
  excluded: string;
  minPrice: string;
  maxPrice: string;
  condition: string;
  ownerType: string;
  shippingOnly: boolean;
  olxCategory: OlxCategory | null;
  verificationChecks: VerificationCheck[];
  searchedChecks: VerificationCheck[];
  showUnconfirmed: boolean;
  filtersOpen: boolean;
  sources: Marketplace[];
  listings: Listing[];
  scoredAgainst: SearchScoredAgainst | null;
  marketReference: ExternalPriceFigure | null;
  sourceStatuses: SearchSourceStatus[];
  exhausted: boolean;
  page: number;
  searched: boolean;
  resultSort: SearchResultSort;
  ignoreBackoff: boolean;
}

let savedSearchState: SavedSearchState | null = null;

/** Stable id without depending on a secure context (`crypto.randomUUID`). */
function makeSearchId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Merge streamed or paged results into the current list, cheapest first. */
function mergeListings(current: Listing[], incoming: Listing[]) {
  const byId = new Map(current.map((listing) => [listing.id, listing]));
  for (const listing of incoming) byId.set(listing.id, listing);
  return [...byId.values()].sort((a, b) => a.price - b.price);
}

// Memoized with stable props from App, so App re-renders (toasts, connection) skip the page.
export default memo(function SearchPage({ onSelectListing, onSaveWatch }: { onSelectListing: (listing: Listing, list?: Listing[]) => void; onSaveWatch: (preset: WatchPreset) => void }) {
  const [query, setQuery] = useState(() => savedSearchState?.query ?? "");
  const [terms, setTerms] = useState(() => savedSearchState?.terms ?? "");
  const [excluded, setExcluded] = useState(() => savedSearchState?.excluded ?? "");
  const [minPrice, setMinPrice] = useState(() => savedSearchState?.minPrice ?? "");
  const [maxPrice, setMaxPrice] = useState(() => savedSearchState?.maxPrice ?? "");
  const [condition, setCondition] = useState(() => savedSearchState?.condition ?? "Any");
  const [ownerType, setOwnerType] = useState(() => savedSearchState?.ownerType ?? "Any");
  const [shippingOnly, setShippingOnly] = useState(() => savedSearchState?.shippingOnly ?? false);
  const [olxCategory, setOlxCategory] = useState<OlxCategory | null>(() => savedSearchState?.olxCategory ?? null);
  // Persisted across searches: once a user turns the Jev relevance filter off,
  // their next searches stay fast until they re-enable it here.
  const [aiRelevance, setAiRelevance] = useState(
    () => localStorage.getItem("scout-search-ai-relevance") !== "0",
  );
  const [verificationChecks, setVerificationChecks] = useState<VerificationCheck[]>(() => savedSearchState?.verificationChecks ?? []);
  // The checks the shown results were searched with, so editing the form
  // does not relabel results it has not re-run.
  const [searchedChecks, setSearchedChecks] = useState<VerificationCheck[]>(() => savedSearchState?.searchedChecks ?? []);
  // Require checks mean "only matches": unconfirmed rows hide unless asked for.
  const [showUnconfirmed, setShowUnconfirmed] = useState(() => savedSearchState?.showUnconfirmed ?? false);
  const [filtersOpen, setFiltersOpen] = useState(() => savedSearchState?.filtersOpen ?? false);
  const [sources, setSources] = useState<Marketplace[]>(() => savedSearchState?.sources ?? [
    "OLX",
    "Allegro Lokalnie",
    "Vinted",
  ]);
  const [listings, setListings] = useState<Listing[]>(() => savedSearchState?.listings ?? []);
  // The watch whose typical priced the results ("auto" match), if any.
  const [scoredAgainst, setScoredAgainst] = useState<SearchScoredAgainst | null>(() => savedSearchState?.scoredAgainst ?? null);
  // Local OLX PC-parts market reference for the searched query, when pcparts matches.
  const [marketReference, setMarketReference] = useState<ExternalPriceFigure | null>(() => savedSearchState?.marketReference ?? null);
  const [sourceStatuses, setSourceStatuses] = useState<SearchSourceStatus[]>(() => savedSearchState?.sourceStatuses ?? []);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState(() => savedSearchState?.exhausted ?? false);
  const [page, setPage] = useState(() => savedSearchState?.page ?? 1);
  const [searched, setSearched] = useState(() => savedSearchState?.searched ?? false);
  const [resultSort, setResultSort] = useState<SearchResultSort>(() => savedSearchState?.resultSort ?? "price");
  const [error, setError] = useState<string | null>(null);
  const searchSequence = useRef(0);
  const searchController = useRef<AbortController | null>(null);
  const searchIdRef = useRef("");
  // Load more keeps the "Search anyway" choice of the search it continues.
  const ignoreBackoffRef = useRef(savedSearchState?.ignoreBackoff ?? false);

  useEffect(() => {
    savedSearchState = {
      query,
      terms,
      excluded,
      minPrice,
      maxPrice,
      condition,
      ownerType,
      shippingOnly,
      olxCategory,
      verificationChecks,
      searchedChecks,
      showUnconfirmed,
      filtersOpen,
      sources,
      listings,
      scoredAgainst,
      marketReference,
      sourceStatuses,
      exhausted,
      page,
      searched,
      resultSort,
      ignoreBackoff: ignoreBackoffRef.current,
    };
  }, [
    query,
    terms,
    excluded,
    minPrice,
    maxPrice,
    condition,
    ownerType,
    shippingOnly,
    olxCategory,
    verificationChecks,
    searchedChecks,
    showUnconfirmed,
    filtersOpen,
    sources,
    listings,
    scoredAgainst,
    marketReference,
    sourceStatuses,
    exhausted,
    page,
    searched,
    resultSort,
  ]);
  const numericMin = minPrice === "" ? null : Number(minPrice);
  const numericMax = maxPrice === "" ? null : Number(maxPrice);
  const validPrices =
    (numericMin === null || (Number.isFinite(numericMin) && numericMin >= 0)) &&
    (numericMax === null || (Number.isFinite(numericMax) && numericMax > 0)) &&
    (numericMin === null || numericMax === null || numericMin <= numericMax);
  const buildFilters = (targetPage: number): SearchFilters => ({
    query: query.trim(),
    terms: terms.trim(),
    excluded: excluded.trim(),
    sources,
    minPrice: numericMin,
    maxPrice: numericMax,
    shippingOnly,
    condition,
    ownerType: ownerType === "Any" ? null : ownerType.toLowerCase() as "private" | "business",
    olxCategory: sources.includes("OLX") ? olxCategory : null,
    page: targetPage,
    aiRelevance,
    verificationChecks: cleanVerificationChecks(verificationChecks),
    // Database only: prices each result against the watch the query names.
    scoreAgainst: "auto",
  });
  // Counted on the collapsed Filters button, so hidden filters are never a surprise.
  const activeFilters = [minPrice, maxPrice, terms.trim(), excluded.trim()].filter(Boolean).length
    + (condition !== "Any" ? 1 : 0) + (ownerType !== "Any" ? 1 : 0) + (shippingOnly ? 1 : 0)
    + (olxCategory && sources.includes("OLX") ? 1 : 0) + (aiRelevance ? 0 : 1)
    + (cleanVerificationChecks(verificationChecks).length ? 1 : 0);
  const requiresConfirmation = searchedChecks.some((check) => check.mode === "require");
  const filteredListings = useMemo(
    () => (requiresConfirmation && !showUnconfirmed
      ? listings.filter((listing) => listing.jevCheck === "passed")
      : listings),
    [listings, requiresConfirmation, showUnconfirmed],
  );
  const visibleListings = useMemo(
    () => sortSearchListings(filteredListings, resultSort),
    [filteredListings, resultSort],
  );
  const hiddenUnconfirmed = listings.length - filteredListings.length;
  const handleSelect = useCallback((listing: Listing) => onSelectListing(listing, visibleListings), [onSelectListing, visibleListings]);
  const toggleSource = (source: Marketplace) =>
    setSources((current) =>
      current.includes(source)
        ? current.filter((item) => item !== source)
        : [...current, source],
    );

  // Per-source progress arrives over SSE while the request is still running, so
  // a fast marketplace renders before a slow one finishes. Events are keyed by
  // the search id and merged best-effort; the HTTP response reconciles.
  useEffect(() => {
    const unsubscribe = subscribe("search", (payload) => {
      const event = payload as { searchId?: string; status?: SearchSourceStatus; listings?: Listing[] } | null;
      if (!event || event.searchId !== searchIdRef.current || !event.status) return;
      setSourceStatuses((current) => [...current.filter((item) => item.source !== event.status!.source), event.status!]);
      if (event.listings?.length) setListings((current) => mergeListings(current, event.listings!));
    });
    return unsubscribe;
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void runSearch(false);
  };

  // ignoreBackoff also searches marketplaces paused after repeated failed scans.
  const runSearch = async (ignoreBackoff: boolean) => {
    if (!query.trim() || !sources.length || !validPrices) return;
    ignoreBackoffRef.current = ignoreBackoff;
    searchController.current?.abort();
    const controller = new AbortController();
    searchController.current = controller;
    const sequence = ++searchSequence.current;
    const searchId = makeSearchId();
    searchIdRef.current = searchId;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setSearched(true);
    setListings([]);
    setScoredAgainst(null);
    setMarketReference(null);
    setSearchedChecks(cleanVerificationChecks(verificationChecks));
    setPage(1);
    setExhausted(false);
    setSourceStatuses(sources.map((source): SearchSourceStatus => ({ source, status: "searching", count: 0, pendingShipping: 0, durationMs: 0, message: "Searching…" })));
    // Resolve local OLX PC-parts market data in parallel so the banner appears while marketplaces stream.
    void api
      .externalPrice({ q: query.trim() }, controller.signal)
      .then((res) => {
        if (sequence === searchSequence.current && !controller.signal.aborted) {
          setMarketReference(res.configured ? res.external : null);
        }
      })
      .catch(() => {});
    try {
      const result = await api.search({ ...buildFilters(1), searchId, ...(ignoreBackoff ? { ignoreBackoff } : {}) }, controller.signal);
      if (sequence !== searchSequence.current || controller.signal.aborted) return;
      // The response reconciles the streamed rows; unchanged ones keep their identity and skip.
      setListings((current) => reuseUnchangedListings(current, result.listings));
      setSourceStatuses(result.sources);
      setScoredAgainst(result.scoredAgainst ?? null);
      if (result.marketReference !== undefined) setMarketReference(result.marketReference ?? null);
      setExhausted(result.listings.length === 0);
    } catch (searchError) {
      if (sequence !== searchSequence.current || controller.signal.aborted) return;
      setError(errorMessage(searchError));
    } finally {
      if (sequence === searchSequence.current) setLoading(false);
    }
  };

  // Pages past the per-request cap instead of dropping results silently.
  const loadMore = async () => {
    if (loading || loadingMore || exhausted || page >= 10) return;
    const nextPage = page + 1;
    setLoadingMore(true);
    setError(null);
    try {
      const result = await api.search({ ...buildFilters(nextPage), ...(ignoreBackoffRef.current ? { ignoreBackoff: true } : {}) });
      setListings((current) => mergeListings(current, result.listings));
      // Keep the first page's per-source counts; only surface new failures.
      setSourceStatuses((current) => current.map((item) => {
        const updated = result.sources.find((status) => status.source === item.source);
        return updated?.status === "error" ? updated : item;
      }));
      setPage(nextPage);
      if (!result.listings.length) setExhausted(true);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoadingMore(false);
    }
  };
  // Per-source progress matters while searching; afterwards only failures do.
  const visibleStatuses = loading ? sourceStatuses : sourceStatuses.filter((status) => status.status === "error" || status.status === "searching");
  return (
    <>
      <PageHeader title="Search" />
      <form className="manual-search-panel" onSubmit={submit}>
        <div className="manual-search-query">
          <Search size={19} />
          <input
            autoFocus={!searched}
            aria-label="Search marketplaces"
            placeholder="What are you looking for?"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            className="primary-button"
            disabled={
              loading || !query.trim() || !sources.length || !validPrices
            }
          >
            {loading ? (
              <LoaderCircle size={18} className="spin" />
            ) : (
              <Search size={18} />
            )}
            {loading ? "Searching…" : "Search all"}
          </button>
        </div>
        <div className="search-options-row">
          <div>
            <div className="source-options">
              {(["OLX", "Allegro Lokalnie", "Vinted"] as Marketplace[]).map(
                (source) => (
                  <button
                    type="button"
                    key={source}
                    className={`source-option ${sources.includes(source) ? "source-option--selected" : ""}`}
                    aria-pressed={sources.includes(source)}
                    onClick={() => toggleSource(source)}
                  >
                    <i style={{ background: marketplaceColors[source] }} />
                    {source}
                    {sources.includes(source) ? <Check size={15} /> : null}
                  </button>
                ),
              )}
            </div>
          </div>
          <button
            type="button"
            className={`outline-button${activeFilters ? " active-filter" : ""}`}
            aria-expanded={filtersOpen}
            aria-controls="search-filters"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <SlidersHorizontal size={15} />
            Filters{activeFilters ? ` (${activeFilters})` : ""}
          </button>
        </div>
        {filtersOpen ? (
          <div id="search-filters" className="search-filters">
            <div className="search-filter-grid">
              <label className="field-label">
                Minimum price <span className="field-hint-inline">PLN</span>
                <input type="number" min="0" step="1" placeholder="No minimum" value={minPrice} onChange={(event) => setMinPrice(event.target.value)} />
              </label>
              <label className="field-label">
                Maximum price <span className="field-hint-inline">PLN</span>
                <input type="number" min="1" step="1" placeholder="No maximum" value={maxPrice} onChange={(event) => setMaxPrice(event.target.value)} />
              </label>
              <label className="field-label">
                Condition
                <select value={condition} onChange={(event) => setCondition(event.target.value)}>
                  {CONDITION_OPTIONS.map((option) => <option key={option}>{option}</option>)}
                </select>
              </label>
              <label className="field-label" title="OLX and Vinted only">
                Seller
                <select value={ownerType} onChange={(event) => setOwnerType(event.target.value)}>
                  <option>Any</option>
                  <option>Private</option>
                  <option>Business</option>
                </select>
              </label>
            </div>
            <div className="search-advanced-row">
              <label className="field-label">
                Included terms
                <input placeholder="e.g. oled, 512gb" value={terms} onChange={(event) => setTerms(event.target.value)} />
              </label>
              <label className="field-label">
                Excluded terms
                <input placeholder="e.g. broken, parts" value={excluded} onChange={(event) => setExcluded(event.target.value)} />
              </label>
            </div>
            <div className="field-label search-jev-checks">
              <span title="Jev reads each result's description. Require: show only listings that clearly have it. Exclude: hide only listings Jev is near-certain match it.">Jev checks</span>
              <VerificationChecksEditor
                checks={verificationChecks}
                onChange={setVerificationChecks}
                hint="Require shows only listings Jev confirms. Exclude hides only near-certain matches. Slower: Jev reads each result, fetching up to 12 detail pages per marketplace."
              />
            </div>
            {sources.includes("OLX") ? (
              <div className="search-olx-category">
                <OlxCategoryPicker query={query} value={olxCategory} onChange={setOlxCategory} />
              </div>
            ) : null}
            <div className="search-checks">
              <label className="check-option" title="Hide pickup-only and unknown delivery results">
                <input type="checkbox" checked={shippingOnly} onChange={(event) => setShippingOnly(event.target.checked)} />
                <strong>Shipping only</strong>
              </label>
              <label className="check-option" title="Hide accessories, parts and unrelated matches; off is faster">
                <input
                  type="checkbox"
                  checked={aiRelevance}
                  onChange={(event) => {
                    setAiRelevance(event.target.checked);
                    localStorage.setItem("scout-search-ai-relevance", event.target.checked ? "1" : "0");
                  }}
                />
                <strong>AI relevance filtering</strong>
              </label>
            </div>
          </div>
        ) : null}
        {!validPrices ? (
          <div className="form-error" role="alert">
            <AlertTriangle size={15} />
            Enter a valid price range; the minimum cannot exceed the maximum.
          </div>
        ) : null}
      </form>
      {visibleStatuses.length ? (
        <div
          className="search-source-statuses"
          aria-label="Marketplace search status"
        >
          {visibleStatuses.map((status) => (
            <div
              key={status.source}
              className={`search-source-status search-source-status--${status.status}`}
            >
              <i style={{ background: marketplaceColors[status.source] }} />
              <div>
                <strong>{status.source}</strong>
                <span>
                  {status.backoffUntil
                    ? `Paused after failed scans until ${new Date(status.backoffUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
                    : status.message}
                  {status.pendingShipping
                    ? ` · ${status.pendingShipping} delivery checks pending`
                    : ""}
                </span>
              </div>
              {status.backoffUntil && !loading ? (
                <button type="button" className="outline-button search-anyway" onClick={() => void runSearch(true)}>
                  Search anyway
                </button>
              ) : null}
              <small>
                {status.status === "searching"
                  ? "…"
                  : `${(status.durationMs / 1000).toFixed(1)}s`}
              </small>
            </div>
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="search-error" role="alert">
          <AlertTriangle size={18} />
          {error}
        </div>
      ) : null}
      <section className="search-results">
        <div className="section-heading-row">
          <h2>
            {searched
              ? `${visibleListings.length} ${visibleListings.length === 1 ? "result" : "results"}${loading ? " so far…" : ""}`
              : "Results"}
          </h2>
          {searched && !loading ? (
            <div className="search-results-actions">
              {requiresConfirmation && (hiddenUnconfirmed || showUnconfirmed) ? (
                <label className="check-option" title="Listings Jev could not confirm, or did not get to check">
                  <input type="checkbox" checked={showUnconfirmed} onChange={(event) => setShowUnconfirmed(event.target.checked)} />
                  <strong>Show unconfirmed{hiddenUnconfirmed ? ` (${hiddenUnconfirmed})` : ""}</strong>
                </label>
              ) : null}
              <SelectControl
                label="Sort results"
                value={resultSort}
                options={resultSortOptions}
                onChange={(value) => setResultSort(value as SearchResultSort)}
              />
              {listings.length && !exhausted && page < 10 ? (
                <button className="outline-button" type="button" disabled={loadingMore} onClick={loadMore}>
                  {loadingMore ? <LoaderCircle size={15} className="spin" /> : null}
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              ) : null}
              <button className="outline-button" type="button" onClick={() => onSaveWatch({ query: query.trim(), terms: terms.trim(), excluded: excluded.trim(), sources, condition, minPrice: numericMin, maxPrice: numericMax, shippingOnly, aiRelevance, olxCategory: sources.includes("OLX") ? olxCategory : null, sellerType: ownerType === "Any" ? null : ownerType.toLowerCase() as "private" | "business", verificationChecks: cleanVerificationChecks(verificationChecks) })}><Bell size={15} />Save as watch</button>
            </div>
          ) : null}
        </div>
        {marketReference ? <SearchMarketReferenceBanner reference={marketReference} /> : null}
        {scoredAgainst && visibleListings.length ? (
          <p className="search-scored-note">
            Compared with the typical asking price your “{scoredAgainst.name}” watch has learned, scored the way its scans score listings.
          </p>
        ) : null}
        {visibleListings.length ? (
          <SearchResultsTable listings={visibleListings} marketReference={marketReference} onSelect={handleSelect} />
        ) : loading ? (
          <div className="table-loading">
            <LoaderCircle size={20} className="spin" />
            Searching public marketplace pages…
          </div>
        ) : (
          <div className="empty-state">
            <ListFilter size={25} />
            <strong>
              {searched ? "No matching listings" : "Ready when you are"}
            </strong>
            <span>
              {searched && hiddenUnconfirmed
                ? `Jev could not confirm ${hiddenUnconfirmed} ${hiddenUnconfirmed === 1 ? "listing" : "listings"} against your Require checks. Tick “Show unconfirmed” to see them.`
                : searched
                ? "Try widening the price range or removing a filter."
                : "Choose filters and search across the selected marketplaces."}
            </span>
          </div>
        )}
      </section>
    </>
  );
});

function SearchMarketReferenceBanner({ reference }: { reference: ExternalPriceFigure }) {
  if (reference.typicalPrice === null) return null;
  const suggested = suggestedResaleFromMarket(reference);
  const asOfDay = reference.asOf ? reference.asOf.slice(0, 10) : null;
  const medianLabel = reference.typicalSource === "probable-sale-band" ? "Probable-sale median" : "Median asking";
  const sampleLabel = reference.typicalSource === "probable-sale-band"
    ? `${reference.samples} probable ${reference.samples === 1 ? "sale" : "sales"}`
    : `${reference.samples} ${reference.samples === 1 ? "listing" : "listings"}`;
  const caveats = marketCaveats(reference.flags.filter((flag) => flag !== "category_unknown"));

  return (
    <aside className="search-market-banner" aria-label="OLX PC-parts market reference">
      <div className="search-market-banner-head">
        <div className="search-market-banner-title">
          <BarChart3 size={15} aria-hidden="true" />
          <span className="search-market-badge">OLX PC-parts</span>
          <strong>{reference.name}</strong>
          {asOfDay ? <small>as of {asOfDay}</small> : null}
        </div>
        {reference.url ? (
          <a href={reference.url} target="_blank" rel="noopener noreferrer" className="flip-market-link">
            PC parts view <ExternalLink size={11} aria-hidden="true" />
          </a>
        ) : null}
      </div>
      <div className="search-market-banner-stats">
        <span>{medianLabel} <strong>{formatPln(reference.typicalPrice)}</strong></span>
        {reference.p25 !== null && reference.p75 !== null ? (
          <span>p25–p75 <strong>{reference.p25.toLocaleString("pl-PL")}–{formatPln(reference.p75)}</strong></span>
        ) : null}
        <span>{sampleLabel}{!reference.ready ? " (building)" : ""}</span>
        {suggested ? (
          <span title={suggested.basisLabel}>Est. resale <strong>~{formatPln(suggested.resalePrice)}</strong></span>
        ) : null}
      </div>
      {caveats.length ? (
        <div className="external-caveats">
          {caveats.map((caveat) => (
            <span key={caveat.text} className={`external-caveat${caveat.warn ? " external-caveat--warn" : ""}`}>
              {caveat.text}
            </span>
          ))}
        </div>
      ) : null}
    </aside>
  );
}

// Memoized: typing in the search form re-renders SearchPage, but not the results.
const SearchResultsTable = memo(function SearchResultsTable({
  listings,
  marketReference,
  onSelect,
}: {
  listings: Listing[];
  marketReference: ExternalPriceFigure | null;
  onSelect: (listing: Listing) => void;
}) {
  return (
    <div className="search-table-wrap" role="table" aria-label="Manual search results">
      <div className="search-table search-table--head" role="row">
        <span role="columnheader">Item</span>
        <span role="columnheader">Marketplace</span>
        <span role="columnheader">Price</span>
        <span role="columnheader">Shipping</span>
        <span role="columnheader">Condition / location</span>
        <span role="columnheader" />
      </div>
      {listings.map((listing) => (
        <SearchResultRow key={listingRowKey(listing)} listing={listing} marketReference={marketReference} onSelect={onSelect} />
      ))}
    </div>
  );
});

type SearchResultRowProps = { listing: Listing; marketReference: ExternalPriceFigure | null; onSelect: (listing: Listing) => void };

// Streamed batches and "Load more" keep existing objects (mergeListings), so only new or changed rows render.
const SearchResultRow = memo(function SearchResultRow({ listing, marketReference, onSelect }: SearchResultRowProps) {
  return (
    <div className="search-table search-result-row" role="row">
      <button
        type="button"
        className="listing-item listing-item--button"
        onClick={() => onSelect(listing)}
        aria-label={`View details for ${listing.title}`}
      >
        <ListingThumbnail listing={listing} />
        <div>
          <strong>{listing.title}</strong>
          <span className="listing-item-meta">
            <span>{listing.subtitle || "No extra details"}</span>
            <SignalChips listing={listing} />
          </span>
        </div>
      </button>
      <div className="marketplace-cell" role="cell">
        <i style={{ background: marketplaceColors[listing.marketplace] }} />
        {listing.marketplace}
      </div>
      <div className="price-cell search-price-cell" role="cell">
        <strong>{formatPln(listing.price)}</strong>
        <SearchDeal listing={listing} />
        <SearchMarketDelta listing={listing} marketReference={marketReference} />
        <PriceNegotiability listing={listing} />
      </div>
      <span
        className={`shipping-state shipping-state--${listing.shippingAvailable === true ? "yes" : listing.shippingAvailable === false ? "no" : "unknown"}`}
        role="cell"
      >
        {listing.shippingAvailable === true
          ? "Available"
          : listing.shippingAvailable === false
            ? "Pickup only"
            : "Unknown"}
      </span>
      <span className="search-condition-cell" role="cell">
        {[listing.condition, listing.location]
          .filter(Boolean)
          .join(" · ") || "—"}
      </span>
      <a
        href={listing.url}
        target="_blank"
        rel="noopener noreferrer"
        className="external-link"
        aria-label={`Open ${listing.title}`}
      >
        <ExternalLink size={17} />
      </a>
    </div>
  );
}, (previous: SearchResultRowProps, next: SearchResultRowProps) =>
  previous.onSelect === next.onSelect
  && previous.marketReference === next.marketReference
  && sameListingFields(previous.listing, next.listing));

function SignalChips({ listing }: { listing: Listing }) {
  const age = listingAge(listing);
  return (
    <>
      {age ? <em className={`decision-chip decision-chip--age decision-chip--age-${age.freshness}`} title={age.detail}>{age.label.replace("Posted ", "").replace(" ago", "")}</em> : null}
      {listing.sellerType === "business" ? <em className="decision-chip decision-chip--business" title="The marketplace marks this seller as a business account">Business</em> : null}
      {listing.jevCheck === "passed" ? <em className="decision-chip decision-chip--jev-passed" title={listing.jevCheckNote || "Jev confirmed every check"}>Jev ✓</em> : null}
      {listing.jevCheck === "unconfirmed" ? <em className="decision-chip decision-chip--jev-unconfirmed" title={listing.jevCheckNote}>Unconfirmed</em> : null}
      {listing.jevCheck === "unchecked" ? <em className="decision-chip decision-chip--jev-unconfirmed" title={listing.jevCheckNote}>Not checked</em> : null}
    </>
  );
}

/** The result against the matched watch's typical; nothing outside the watch or while it learns. */
function SearchDeal({ listing }: { listing: Listing }) {
  const deal = listing.deal;
  if (!deal || deal.typical === null || deal.discountPercent === null) return null;
  const discount = discountDisplay({ price: listing.price, typical: deal.typical, belowTypical: -Math.max(0, deal.discountPercent), dealStrength: deal.tier ?? 1 });
  const source = deal.basis === "reference-band" ? "its research series, while the watch learns its own" : "the watch's own history";
  const title = `${deal.label ?? "Watch"} · typical ${formatPln(deal.typical)}${deal.variantLabel ? ` for ${deal.variantLabel}` : ""}, from ${source}. Asking prices, not sales.`;
  return (
    <span className="search-deal" title={title}>
      <strong className={`discount-cell discount-cell--${discount.tone}`}>{discount.text}</strong> vs typical{deal.basis === "reference-band" ? <sup>*</sup> : null}
    </span>
  );
}

/** Per-listing comparison against the query's matched OLX PC-parts market median. */
function SearchMarketDelta({ listing, marketReference }: { listing: Listing; marketReference: ExternalPriceFigure | null }) {
  const delta = comparePriceToMarket(listing.price, marketReference);
  if (!delta || !marketReference || marketReference.typicalPrice === null) return null;
  const toneClass = delta.tone === "strong" ? "discount-cell--4" : delta.tone === "below" ? "discount-cell--low" : "discount-cell--none";
  const diffText = `${delta.diffPln > 0 ? "+" : delta.diffPln < 0 ? "−" : ""}${Math.abs(delta.diffPln).toLocaleString("pl-PL")} zł`;
  const basisWord = marketReference.typicalSource === "probable-sale-band" ? "probable sale" : "OLX ask";
  const title = `${marketReference.name} · ${diffText} (${delta.positionLabel}) vs OLX PC-parts ${marketReference.basis} median ${formatPln(marketReference.typicalPrice)} (${marketReference.samples} samples).`;
  return (
    <span className="search-deal search-market-delta" title={title}>
      <strong className={`discount-cell ${toneClass}`}>{delta.percentText}</strong> vs {basisWord}
    </span>
  );
}

function PriceNegotiability({ listing }: { listing: Listing }) {
  const supported = listing.marketplace === "OLX" || listing.marketplace === "Allegro Lokalnie";
  const state = !supported ? "unknown" : listing.priceNegotiable === true ? "yes" : listing.priceNegotiable === false ? "no" : "unknown";
  const label = !supported ? "Not checked" : listing.priceNegotiable === true ? "Negotiable" : listing.priceNegotiable === false ? "Fixed price" : "Not indicated";
  return <span className={`negotiability-state negotiability-state--${state}`}>{label}</span>;
}

