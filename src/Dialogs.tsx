import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  LoaderCircle,
  Plus,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "./api";
import { marketplaceColors } from "./data";
import { OlxCategoryPicker } from "./OlxCategoryPicker";
import { CONDITION_OPTIONS } from "./ui";
import { VerificationChecksEditor, cleanVerificationChecks } from "./VerificationChecksEditor";
import type { WatchPreset } from "./presets";
import type { Marketplace, MarketWatch, NotificationRecord, OlxCategory, SellerType, VariantGroup, VerificationCheck, Watch } from "./types";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong";

// crypto.randomUUID() needs a secure context, which a plain-HTTP LAN origin
// is not; this id only has to be unique within one watch.
const newVariantId = () =>
  `variant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function WatchDialog({
  initialWatch = null,
  preset = null,
  onClose,
  onSubmit,
}: {
  initialWatch?: Watch | null;
  preset?: WatchPreset | null;
  onClose: () => void;
  onSubmit: (watch: Omit<Watch, "id"> & { id?: string }) => Promise<void>;
}) {
  // Optional: an empty name falls back to the search terms.
  const [name, setName] = useState(initialWatch?.name ?? "");
  const [query, setQuery] = useState(initialWatch?.query ?? preset?.query ?? "");
  const [terms, setTerms] = useState(initialWatch?.terms ?? preset?.terms ?? "");
  const [excluded, setExcluded] = useState(initialWatch?.excluded ?? preset?.excluded ?? "");
  const [condition, setCondition] = useState(initialWatch?.condition ?? preset?.condition ?? "Any");
  const [interval, setIntervalValue] = useState(String(initialWatch?.interval ?? 5));
  const [intervalTouched, setIntervalTouched] = useState(false);
  const [sourceIntervals, setSourceIntervals] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const [marketplace, minutes] of Object.entries(initialWatch?.sourceIntervals ?? {})) {
      if (typeof minutes === "number" && Number.isFinite(minutes)) initial[marketplace] = String(minutes);
    }
    return initial;
  });
  const [sensitivity, setSensitivity] = useState(String(initialWatch?.sensitivity ?? 1));
  const [exactUrls, setExactUrls] = useState(initialWatch?.exactUrls.join("\n") ?? "");
  const [sources, setSources] = useState<Marketplace[]>(initialWatch?.sources ?? preset?.sources ?? [
    "OLX",
    "Allegro Lokalnie",
    "Vinted",
  ]);
  const [minPrice, setMinPrice] = useState(initialWatch?.minPrice === null || initialWatch?.minPrice === undefined ? preset?.minPrice === null || preset?.minPrice === undefined ? "" : String(preset.minPrice) : String(initialWatch.minPrice));
  const [maxPrice, setMaxPrice] = useState(initialWatch?.maxPrice === null || initialWatch?.maxPrice === undefined ? preset?.maxPrice === null || preset?.maxPrice === undefined ? "" : String(preset.maxPrice) : String(initialWatch.maxPrice));
  const [shippingOnly, setShippingOnly] = useState(initialWatch?.shippingOnly ?? preset?.shippingOnly ?? false);
  const [typoVariants, setTypoVariants] = useState(initialWatch?.typoVariants ?? false);
  const [olxCategory, setOlxCategory] = useState<OlxCategory | null>(initialWatch?.olxCategory ?? preset?.olxCategory ?? null);
  const [sellerType, setSellerType] = useState<SellerType | null>(initialWatch?.sellerType ?? preset?.sellerType ?? null);
  const [ignorePromoted, setIgnorePromoted] = useState(initialWatch?.ignorePromoted ?? false);
  const [targetPrice, setTargetPrice] = useState(initialWatch?.targetPrice ? String(initialWatch.targetPrice) : "");
  const [minSaving, setMinSaving] = useState(initialWatch?.minSaving ? String(initialWatch.minSaving) : "");
  const [aiRelevance, setAiRelevance] = useState(initialWatch?.aiRelevance ?? preset?.aiRelevance ?? true);
  const [verificationChecks, setVerificationChecks] = useState<VerificationCheck[]>(initialWatch?.verificationChecks ?? preset?.verificationChecks ?? []);
  const [variantGroups, setVariantGroups] = useState<VariantGroup[]>(initialWatch?.variantGroups ?? []);
  // New watches wait for listings and then propose their own groups.
  const [variantGroupsAuto, setVariantGroupsAuto] = useState(initialWatch ? Boolean(initialWatch.variantGroupsAuto) : true);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestionNote, setSuggestionNote] = useState<string | null>(null);
  const [referenceOptions, setReferenceOptions] = useState<Array<{ id: string; name: string }>>([]);
  // Editing a watch that already uses advanced settings opens them.
  const [moreOpen, setMoreOpen] = useState(() => Boolean(initialWatch && (
    initialWatch.condition !== "Any" || initialWatch.sellerType || initialWatch.ignorePromoted
    || initialWatch.typoVariants || initialWatch.variantGroups.length || initialWatch.referenceMarketWatchId
    || initialWatch.exactUrls.length || initialWatch.sensitivity !== 1 || Object.keys(initialWatch.sourceIntervals ?? {}).length
    || initialWatch.verificationChecks?.length
  )) || Boolean(preset?.verificationChecks?.length));
  const [referenceMarketWatchId, setReferenceMarketWatchId] = useState(initialWatch?.referenceMarketWatchId ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const numericInterval = Number(interval);
  const numericMin = minPrice === "" ? null : Number(minPrice);
  const numericMax = maxPrice === "" ? null : Number(maxPrice);
  const numericTarget = targetPrice === "" ? null : Number(targetPrice);
  const numericMinSaving = minSaving === "" ? null : Number(minSaving);
  const validPrices =
    (numericMin === null || numericMin >= 0) &&
    (numericMax === null || numericMax > 0) &&
    (numericMin === null || numericMax === null || numericMin <= numericMax) &&
    (numericTarget === null || (Number.isFinite(numericTarget) && numericTarget > 0 && numericTarget <= 1_000_000)) &&
    (numericMinSaving === null || (Number.isFinite(numericMinSaving) && numericMinSaving >= 0 && numericMinSaving <= 1_000_000));
  const validSourceIntervals = Object.entries(sourceIntervals).every(([, raw]) => {
    if (raw === "") return true;
    const minutes = Number(raw);
    return Number.isInteger(minutes) && minutes >= 5 && minutes <= 1440;
  });
  const canSubmit = Boolean(
    query.trim() &&
      sources.length &&
      Number.isInteger(numericInterval) &&
      numericInterval >= 5 &&
      numericInterval <= 1440 &&
      validPrices &&
      validSourceIntervals,
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);
  // New watches start from the Settings default interval.
  useEffect(() => {
    if (initialWatch) return;
    let active = true;
    api.settings().then((result) => {
      if (active && !intervalTouched) setIntervalValue(String(result.defaultInterval));
    }).catch(() => { /* keeps 5 minutes */ });
    return () => { active = false; };
    // Fetched once; a value typed before it arrives wins.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!moreOpen) return;
    const controller = new AbortController();
    // Lightweight id+name list loaded lazily only when "More options" is expanded.
    api.marketWatchOptions(controller.signal).then((result) => {
      setReferenceOptions(result.watches);
    }).catch(() => { /* the fallback-baseline select stays empty; core dialog works without it */ });
    return () => controller.abort();
  }, [moreOpen]);
  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const rawSensitivity = Number(sensitivity);
    const safeSensitivity = Number.isFinite(rawSensitivity) && rawSensitivity >= 0.6 && rawSensitivity <= 1.6 ? rawSensitivity : 1;
    const parsedSourceIntervals: Partial<Record<Marketplace, number>> = {};
    for (const [source, raw] of Object.entries(sourceIntervals)) {
      if (raw === "") continue;
      const minutes = Number(raw);
      if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) continue;
      if (!sources.includes(source as Marketplace)) continue;
      parsedSourceIntervals[source as Marketplace] = minutes;
    }
    try {
      await onSubmit({
        ...(initialWatch?.id ? { id: initialWatch.id } : {}),
        name: name.trim() || query.trim(),
        query: query.trim(),
        terms: terms.trim(),
        excluded: excluded.trim(),
        sources,
        location: "Polska",
        condition,
        samples: initialWatch?.samples ?? 0,
        targetSamples: initialWatch?.targetSamples ?? 30,
        observationHours: initialWatch?.observationHours ?? 0,
        readiness: initialWatch?.readiness ?? 0,
        status: initialWatch?.status ?? "Learning",
        interval: numericInterval,
        sourceIntervals: parsedSourceIntervals,
        nextScan: "due now",
        enabled: initialWatch?.enabled ?? true,
        exactUrls: exactUrls
          .split(/\r?\n/)
          .map((url) => url.trim())
          .filter(Boolean),
        sensitivity: safeSensitivity,
        shippingOnly,
        typoVariants,
        aiRelevance,
        variantGroups: cleanVariantGroups,
        variantGroupsAuto: variantGroupsAuto && !cleanVariantGroups.length,
        variants: initialWatch?.variants ?? [],
        dealCounts: initialWatch?.dealCounts ?? { exceptional: 0, veryStrong: 0, strong: 0 },
        referenceMarketWatchId: referenceMarketWatchId.trim() ? referenceMarketWatchId.trim() : null,
        minPrice: numericMin,
        maxPrice: numericMax,
        // Kept only while OLX is a source, so a removed source cannot leave a
        // hidden scope behind for when it is re-added.
        olxCategory: sources.includes("OLX") ? olxCategory : null,
        sellerType,
        ignorePromoted,
        targetPrice: numericTarget,
        minSaving: numericMinSaving || null,
        verificationChecks: cleanVerificationChecks(verificationChecks),
      });
    } catch (submitError) {
      setError(errorMessage(submitError));
      setSubmitting(false);
    }
  };
  const toggleSource = (source: Marketplace) =>
    setSources((current) =>
      current.includes(source)
        ? current.filter((item) => item !== source)
        : [...current, source],
    );
  const setSourceInterval = (source: Marketplace, value: string) =>
    setSourceIntervals((current) => ({ ...current, [source]: value }));
  const addVariant = () =>
    setVariantGroups((current) =>
      current.length >= 12
        ? current
        : [...current, { id: newVariantId(), label: "", terms: "" }],
    );
  const updateVariant = (index: number, patch: Partial<VariantGroup>) =>
    setVariantGroups((current) =>
      current.map((group, position) => (position === index ? { ...group, ...patch } : group)),
    );
  const removeVariant = (index: number) =>
    setVariantGroups((current) => current.filter((_, position) => position !== index));
  const suggestVariants = async () => {
    if (!initialWatch?.id) return;
    setSuggesting(true);
    setSuggestionNote(null);
    try {
      const result = await api.suggestVariantGroups(initialWatch.id);
      const source = result.method === "ai" ? "AI" : "title analysis";
      if (result.groups.length) {
        setVariantGroups(result.groups);
        setSuggestionNote(`Suggested ${result.groups.length} from ${result.listings} listings (${source}). Review, then save to apply.`);
      } else {
        setSuggestionNote(result.listings < 2 ? "Not enough listings yet to suggest variants." : `No distinct models found in ${result.listings} listings (${source}).`);
      }
    } catch (suggestError) {
      setSuggestionNote(errorMessage(suggestError));
    } finally {
      setSuggesting(false);
    }
  };
  const cleanVariantGroups = variantGroups
    .map((group) => {
      const exclude = group.exclude?.trim() ?? "";
      return {
        id: group.id,
        label: group.label.trim(),
        terms: group.terms.trim(),
        ...(exclude ? { exclude } : {}),
      };
    })
    .filter((group) => group.label && group.terms);
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) =>
        event.target === event.currentTarget && !submitting && onClose()
      }
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="watch-dialog-title"
      >
        <div className="modal-header">
          <h2 id="watch-dialog-title">{initialWatch ? "Edit watch" : "New watch"}</h2>
          <button
            className="icon-button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>
        <div className="modal-body">
          <label className="field-label">
            Search terms
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="e.g. Steam Deck OLED 512GB"
            />
          </label>
          <label className="field-label">
            Name <span className="field-hint-inline">optional</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={query.trim() || "Defaults to the search terms"}
            />
          </label>
          <div className="field-label">
            <span>Marketplaces</span>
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
          <div className="field-row">
            <label className="field-label">
              Minimum price (zł)
              <input type="number" min="0" value={minPrice} onChange={(event) => setMinPrice(event.target.value)} placeholder="No minimum" />
            </label>
            <label className="field-label">
              Maximum price (zł)
              <input type="number" min="1" value={maxPrice} onChange={(event) => setMaxPrice(event.target.value)} placeholder="No maximum" />
            </label>
          </div>
          <div className="field-row">
            <label className="field-label" title="Alerts as soon as a listing is at or below this price, even while the watch is still learning, on every alert channel.">
              Target price (zł) <span className="field-hint-inline">alerts even while learning</span>
              <input type="number" min="1" step="1" value={targetPrice} onChange={(event) => setTargetPrice(event.target.value)} placeholder="No target" />
            </label>
            <label className="field-label" title="Deal alerts also need the listing to be at least this many złoty below the typical price. Target-price hits ignore it.">
              Minimum saving (zł) <span className="field-hint-inline">alerts only</span>
              <input type="number" min="0" step="1" value={minSaving} onChange={(event) => setMinSaving(event.target.value)} placeholder="Any saving" />
            </label>
          </div>
          <div className="field-row">
            <label className="field-label">
              Must include
              <input
                value={terms}
                onChange={(event) => setTerms(event.target.value)}
                placeholder="oled, 512gb"
              />
            </label>
            <label className="field-label">
              Exclude
              <input
                value={excluded}
                onChange={(event) => setExcluded(event.target.value)}
                placeholder="broken, parts"
              />
            </label>
          </div>
          {sources.includes("OLX") ? (
            <OlxCategoryPicker query={query} value={olxCategory} onChange={setOlxCategory} />
          ) : null}
          <label className="check-option check-option--inline" title="Only learn from and alert on listings with confirmed shipping">
            <input type="checkbox" checked={shippingOnly} onChange={(event) => setShippingOnly(event.target.checked)} />
            <strong>Require shipping</strong>
          </label>
          <details
            className="modal-more"
            open={moreOpen}
            onToggle={(event) => setMoreOpen(event.currentTarget.open)}
          >
            <summary>More options</summary>
            <div className="field-row">
              <label className="field-label">
                Condition
                <select
                  value={condition}
                  onChange={(event) => setCondition(event.target.value)}
                >
                  {CONDITION_OPTIONS.map((option) => <option key={option}>{option}</option>)}
                </select>
              </label>
              <label className="field-label" title="OLX and Vinted only">
                Seller
                <select
                  value={sellerType ?? ""}
                  onChange={(event) => setSellerType(event.target.value === "private" || event.target.value === "business" ? event.target.value : null)}
                >
                  <option value="">Any seller</option>
                  <option value="private">Private only</option>
                  <option value="business">Business only</option>
                </select>
              </label>
            </div>
            <div className="field-row">
              <label className="field-label">
                Check every (min)
                <input
                  type="number"
                  min="5"
                  max="1440"
                  value={interval}
                  onChange={(event) => { setIntervalTouched(true); setIntervalValue(event.target.value); }}
                />
              </label>
              <label className="field-label" title="How far below typical a price must be before Scout alerts">
                Alert sensitivity
                <select
                  value={sensitivity}
                  onChange={(event) => setSensitivity(event.target.value)}
                >
                  <option value="0.8">Conservative</option>
                  <option value="1">Balanced</option>
                  <option value="1.3">Sensitive</option>
                </select>
              </label>
            </div>
            {sources.length > 1 ? (
              <details className="modal-more modal-more--nested" open={Object.values(sourceIntervals).some(Boolean)}>
                <summary>Different interval per marketplace</summary>
                <div className="source-intervals">
                  {sources.map((source) => (
                    <label className="source-interval-row" key={source}>
                      <span className="source-interval-name">
                        <i style={{ background: marketplaceColors[source] }} />
                        {source}
                      </span>
                      <input
                        type="number"
                        min="5"
                        max="1440"
                        inputMode="numeric"
                        aria-label={`${source} polling interval in minutes`}
                        placeholder={`Default · ${interval || 5}`}
                        value={sourceIntervals[source] ?? ""}
                        onChange={(event) => setSourceInterval(source, event.target.value)}
                      />
                      <em>min</em>
                    </label>
                  ))}
                </div>
              </details>
            ) : null}
            <div className="modal-checks">
              <label className="check-option" title="Exclude accessories, replacement parts, services and unrelated listings when OpenRouter is configured">
                <input type="checkbox" checked={aiRelevance} onChange={(event) => setAiRelevance(event.target.checked)} />
                <strong>AI relevance filter</strong>
              </label>
              <label className="check-option" title="Ignore paid placements and highlighted ads, which are mostly dealers (OLX, Vinted)">
                <input type="checkbox" checked={ignorePromoted} onChange={(event) => setIgnorePromoted(event.target.checked)} />
                <strong>Skip promoted listings</strong>
              </label>
              <label className="check-option" title="Catch misspelled listings with up to 2 extra searches per scan">
                <input type="checkbox" checked={typoVariants} onChange={(event) => setTypoVariants(event.target.checked)} />
                <strong>Also search typo variants</strong>
              </label>
            </div>
            <div className="field-label">
              <span title="Before a very strong or exceptional deal alerts, Jev reads the listing description and photos. Require: hold the alert unless the listing clearly shows it. Exclude: reject only when Jev is near-certain the listing matches it.">Jev verification checks</span>
              <VerificationChecksEditor
                checks={verificationChecks}
                onChange={setVerificationChecks}
                hint="Require holds the alert unless the listing clearly shows it. Exclude rejects only when Jev is near-certain."
              />
            </div>
            <div className="field-label">
              <span title="Each variant learns its own typical price and alerts separately. The most specific match wins; unmatched listings share an “Other” typical.">Model variants</span>
              <div className="variant-editor">
                {variantGroups.map((group, index) => (
                  <div className="variant-row variant-row--with-exclude" key={group.id}>
                    <input
                      value={group.label}
                      onChange={(event) => updateVariant(index, { label: event.target.value })}
                      placeholder="Label, e.g. 1660 Super"
                      aria-label={`Variant ${index + 1} label`}
                    />
                    <input
                      value={group.terms}
                      onChange={(event) => updateVariant(index, { terms: event.target.value })}
                      placeholder="Match terms, e.g. 1660 super"
                      aria-label={`Variant ${index + 1} match terms`}
                    />
                    <input
                      value={group.exclude ?? ""}
                      onChange={(event) => updateVariant(index, { exclude: event.target.value })}
                      placeholder="Exclude (optional), e.g. ti"
                      aria-label={`Variant ${index + 1} excluded terms`}
                    />
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => removeVariant(index)}
                      aria-label={`Remove ${group.label || "variant"}`}
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
                <div className="variant-actions">
                  <button type="button" className="ghost-button" disabled={variantGroups.length >= 12} onClick={addVariant}>
                    <Plus size={15} />
                    Add variant
                  </button>
                  {initialWatch?.id ? (
                    <button type="button" className="ghost-button" disabled={suggesting} onClick={() => void suggestVariants()}>
                      {suggesting ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />}
                      {variantGroups.length ? "Re-suggest from listings" : "Suggest from listings"}
                    </button>
                  ) : null}
                </div>
                {suggestionNote ? <small className="field-hint" role="status">{suggestionNote}</small> : null}
                {variantGroups.length ? null : (
                  <label className="check-option" title="Once there are enough listings, Scout groups them by model from their titles. You can edit the groups afterwards.">
                    <input type="checkbox" checked={variantGroupsAuto} onChange={(event) => setVariantGroupsAuto(event.target.checked)} />
                    <strong>Suggest variants automatically</strong>
                  </label>
                )}
              </div>
            </div>
            <label className="field-label" title="While this watch is learning, listings show a typical price from this research watch. Display and ranking only; no alerts fire earlier.">
              Typical price while learning
              <select value={referenceMarketWatchId} onChange={(event) => setReferenceMarketWatchId(event.target.value)}>
                <option value="">Learn from this watch only</option>
                {referenceOptions.map((option) => <option key={option.id} value={option.id}>From research: {option.name}</option>)}
              </select>
            </label>
            <label className="field-label">
              Exact search URLs <span className="field-hint-inline">one per line</span>
              <textarea
                rows={2}
                value={exactUrls}
                onChange={(event) => setExactUrls(event.target.value)}
                placeholder={
                  "https://www.olx.pl/d/oferty/q-steam-deck/"
                }
              />
            </label>
          </details>
          {error ? (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              {error}
            </div>
          ) : null}
          {!validPrices ? <div className="form-error" role="alert"><AlertTriangle size={15} />Minimum price cannot exceed maximum price.</div> : null}
          {!validSourceIntervals ? <div className="form-error" role="alert"><AlertTriangle size={15} />Per-marketplace intervals must be whole minutes between 5 and 1440.</div> : null}
        </div>
        <div className="modal-footer">
          {initialWatch ? null : <span className="modal-footer-note">Alerts start after 30 listings and 6 hours of learning.</span>}
          <button
            className="outline-button"
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={!canSubmit || submitting}
            onClick={submit}
          >
            {submitting ? (
              <LoaderCircle size={17} className="spin" />
            ) : (
              <Plus size={17} />
            )}
            {submitting ? (initialWatch ? "Saving…" : "Creating…") : (initialWatch ? "Save watch" : "Create watch")}
          </button>
        </div>
      </section>
    </div>
  );
}

export function HistoryDialog({
  onClose,
  onOpenListing,
}: {
  onClose: () => void;
  onOpenListing?: (record: NotificationRecord) => void;
}) {
  const [rows, setRows] = useState<NotificationRecord[]>([]);
  const [pagination, setPagination] = useState<{ page: number; pageSize: number; total: number; hasNext: boolean } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    api
      .notifications()
      .then((result) => {
        if (active) {
          setRows(result.notifications);
          setPagination(result.pagination);
        }
      })
      .catch((loadError) => {
        if (active) setError(errorMessage(loadError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        className="modal modal--history"
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="history-title">Notification history</h2>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            <X size={20} />
          </button>
        </div>
        <div className="history-list">
          {loading ? (
            <div className="table-loading">
              <LoaderCircle size={18} className="spin" />
              Loading notifications…
            </div>
          ) : error ? (
            <div className="form-error">
              <AlertTriangle size={15} />
              {error}
            </div>
          ) : rows.length ? (
            <>
            {rows.map((row) => (
              <div className={`history-row${row.listingKey && onOpenListing ? " history-row--clickable" : ""}`} key={row.id}>
                <div className="history-icon">
                  <Send size={15} />
                </div>
                {row.listingKey && onOpenListing ? (
                  <button
                    type="button"
                    className="history-row-button"
                    onClick={() => onOpenListing(row)}
                    title="Open listing details"
                  >
                    <strong>{row.title}</strong>
                    <span>
                      {row.reason} ·{" "}
                      {new Date(row.observedAt).toLocaleString("pl-PL")}
                    </span>
                  </button>
                ) : (
                  <div>
                    <strong>{row.title}</strong>
                    <span>
                      {row.reason} ·{" "}
                      {new Date(row.observedAt).toLocaleString("pl-PL")}
                    </span>
                  </div>
                )}
                {row.url ? (
                  <a
                    href={row.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="icon-button history-external"
                    aria-label={`Open ${row.title} on marketplace`}
                    title="Open on marketplace"
                  >
                    <ExternalLink size={15} />
                  </a>
                ) : null}
                <em className={`history-status history-status--${row.status}`}>
                  {row.status === "delivered" ? (
                    <CheckCircle2 size={15} />
                  ) : (
                    <AlertTriangle size={15} />
                  )}
                  {row.status}
                </em>
              </div>
            ))}
            {pagination?.hasNext ? <button className="link-button messages-load-more" disabled={loadingOlder} onClick={async () => { setLoadingOlder(true); try { const result = await api.notifications({ page: (pagination.page ?? 1) + 1 }); setRows((current) => [...current, ...result.notifications]); setPagination(result.pagination); } catch (loadError) { setError(errorMessage(loadError)); } finally { setLoadingOlder(false); } }}>{loadingOlder ? <LoaderCircle size={15} className="spin" /> : <ArrowRight size={15} />}{loadingOlder ? "Loading…" : "Load older notifications"}</button> : null}
            </>
          ) : (
            <div className="panel-empty panel-empty--large">
              No notifications have been sent yet.
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="outline-button" onClick={onClose}>
            Done
          </button>
        </div>
      </section>
    </div>
  );
}
