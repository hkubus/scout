import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  LoaderCircle,
  PackageCheck,
  Pencil,
  Radio,
  Scale,
  Store,
  TrendingDown,
  User,
  X,
} from "lucide-react";
import { api, ApiError } from "./api";
import { watchPresetFromListing, type WatchPreset } from "./presets";
import { PriceSparkline } from "./PriceSparkline";
import MarketReferencePanel from "./MarketReferencePanel";
import { suggestedResaleFromMarket } from "./pcpartsPricing";
import { marketplaceColors } from "./data";
import { askingPriceComparison, formatAge, listingAge, vintedFeesNote } from "./listingSignals";
import { DEFAULT_FEE_PRESETS, FLIP_CHANNELS, buyCost, saleFee, type FeePresets, type FlipChannel } from "./profit";
import { dayMonth, formatDate } from "./format";
import { decisionLabels, discountDisplay, formatPln, ListingThumbnail } from "./ui";
import type {
  Comparables,
  DuplicateListing,
  ExternalPriceFigure,
  Flip,
  Listing,
  ListingDecision,
  ListingDetail,
  ListingLiveCheck,
  ListingNegotiation,
  VerificationComparison,
} from "./types";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong";

const isEditableTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
};

/** The resale price the server's estimate assumes, else the typical; empty while neither is known. */
const defaultResale = (listing: Pick<Listing, "typical" | "resaleBasis">) => {
  const price = listing.resaleBasis?.resalePrice ?? listing.typical;
  return price === null || price === undefined ? "" : String(price);
};

export default function ListingDetailDrawer({
  listing,
  onClose,
  onUpdated,
  onHiddenChange,
  onCreateWatch,
  onFlipAdded,
  onOpenFlips,
  position,
  onPrev,
  onNext,
}: {
  listing: Listing;
  onClose: () => void;
  onUpdated: (listing: Listing) => void;
  onHiddenChange?: (listing: Listing, nextHidden: boolean) => void;
  onCreateWatch?: (preset: WatchPreset) => void;
  onFlipAdded?: (flip: Flip) => void;
  onOpenFlips?: (flip?: Flip | null) => void;
  /** 1-based position inside the list that opened the drawer, for Prev/Next steppers. */
  position?: { index: number; total: number } | null;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const [detail, setDetail] = useState<ListingDetail>({
    listing,
    history: [],
    action: { decision: listing.decision ?? null, note: listing.note ?? '', hidden: listing.hidden ?? false, updatedAt: null },
    firstSeenAt: listing.observedAt,
    lastSeenAt: listing.observedAt,
  });
  const [decision, setDecision] = useState<ListingDecision | null>(listing.decision ?? null);
  const [note, setNote] = useState(listing.note ?? "");
  const [hidden, setHidden] = useState(listing.hidden ?? false);
  const [shippingCost, setShippingCost] = useState("");
  const [extraCost, setExtraCost] = useState("");
  const [resalePrice, setResalePrice] = useState(defaultResale(listing));
  const [resaleTouched, setResaleTouched] = useState(false);
  const [marketRef, setMarketRef] = useState<ExternalPriceFigure | null>(null);
  // Resell on the same platform by default; the fee comes from the operator's
  // presets on the Flips page. Display-only, like the rest of the calculator.
  const [sellOn, setSellOn] = useState<FlipChannel>(listing.marketplace);
  const [feePresets, setFeePresets] = useState<FeePresets>(DEFAULT_FEE_PRESETS);
  const [existingFlip, setExistingFlip] = useState<Flip | null>(null);
  const [buyingOpen, setBuyingOpen] = useState(false);
  const [buyPriceInput, setBuyPriceInput] = useState(String(listing.price));
  const [buyCostsInput, setBuyCostsInput] = useState("");
  const [addingFlip, setAddingFlip] = useState(false);
  const [flipAdded, setFlipAdded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [comparison, setComparison] = useState<VerificationComparison | null>(null);
  const [comparing, setComparing] = useState(false);
  const [editingEstimate, setEditingEstimate] = useState(false);
  const [storedListing, setStoredListing] = useState(false);
  const [comparables, setComparables] = useState<Comparables | null>(null);
  const [negotiation, setNegotiation] = useState<ListingNegotiation | null>(null);
  const [liveCheck, setLiveCheck] = useState<ListingLiveCheck | null>(null);
  const [checkingLive, setCheckingLive] = useState(false);
  const [checkingSeller, setCheckingSeller] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentListing = detail.listing;
  const postedAge = listingAge(currentListing);
  const marketplaceListingKey = currentListing.marketplaceListingKey ?? currentListing.id;
  const effectiveNegotiable = negotiation?.priceNegotiable ?? currentListing.priceNegotiable ?? null;

  // Keep refs for synchronous note flushing on Escape / close / Prev / Next.
  const stateRef = useRef({
    key: marketplaceListingKey,
    note,
    savedNote: detail.action.note,
    decision,
    hidden,
    saving,
    listing: detail.listing,
  });
  stateRef.current = {
    key: marketplaceListingKey,
    note,
    savedNote: detail.action.note,
    decision,
    hidden,
    saving,
    listing: detail.listing,
  };
  const closingRef = useRef(false);

  const toFiniteCost = (value: string) => {
    const parsed = Number(value.replace(",", "."));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };
  // An empty shipping field means the buying-cost preset the server's estimate used.
  const basis = currentListing.resaleBasis ?? null;
  const marketSuggested = suggestedResaleFromMarket(marketRef);
  const presetBuyCosts = basis?.buyCosts ?? Math.round(buyCost(currentListing.price, feePresets[currentListing.marketplace]));
  const totalCost = currentListing.price + (shippingCost === "" ? presetBuyCosts : toFiniteCost(shippingCost)) + toFiniteCost(extraCost);
  const expectedResale = resalePrice === "" ? null : Number(resalePrice);
  const resaleFee = expectedResale === null || !Number.isFinite(expectedResale) ? 0 : saleFee(expectedResale, feePresets[sellOn]);
  const expectedProfit = expectedResale === null || !Number.isFinite(expectedResale) ? null : expectedResale - resaleFee - totalCost;
  // ROI is profit relative to what you spend; margin is profit relative to the sale price.
  const expectedRoi = expectedProfit === null || totalCost <= 0 ? null : (expectedProfit / totalCost) * 100;
  const expectedMargin = expectedProfit === null || expectedResale === null || expectedResale <= 0 ? null : (expectedProfit / expectedResale) * 100;
  const resaleSourceNote = basis && expectedResale === basis.resalePrice
    ? basis.label
    : !basis && marketSuggested && expectedResale === marketSuggested.resalePrice
      ? marketSuggested.basisLabel
      : marketSuggested && expectedResale === marketSuggested.medianPrice
        ? "OLX PC-parts median"
        : marketSuggested && marketSuggested.p25Price !== null && expectedResale === marketSuggested.p25Price
          ? "OLX PC-parts p25"
          : null;
  const showDescriptionSafeguard = currentListing.dealStrength >= 4 || Boolean(detail.descriptionSnapshot) || Boolean(currentListing.aiDescriptionVerification);
  const verificationStatus = currentListing.aiDescriptionVerificationStatus;
  const verificationNeedsAttention = verificationStatus === "reject" || verificationStatus === "unknown" || verificationStatus === "fallback";
  const discount = discountDisplay(currentListing);

  useEffect(() => {
    const controller = new AbortController();
    api.feePresets(controller.signal).then((result) => { setFeePresets(result.feePresets); }).catch(() => { /* estimates fall back to the default presets */ });
    return () => controller.abort();
  }, []);

  const parsedBuyPrice = Number(buyPriceInput.replace(",", "."));
  const validBuyPrice = buyPriceInput.trim() !== "" && Number.isFinite(parsedBuyPrice) && parsedBuyPrice >= 0;

  const openBuyForm = () => {
    setBuyPriceInput(String(currentListing.price));
    const defaultCosts = toFiniteCost(shippingCost) + toFiniteCost(extraCost);
    setBuyCostsInput(defaultCosts > 0 ? String(defaultCosts) : "");
    setBuyingOpen(true);
    setError(null);
  };

  const addFlip = async () => {
    if (!validBuyPrice || existingFlip || flipAdded) return;
    setAddingFlip(true);
    setError(null);
    try {
      const today = new Date();
      const boughtOn = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      const result = await api.createFlip({
        title: currentListing.title.slice(0, 200),
        listingKey: marketplaceListingKey,
        watchId: currentListing.watchId ?? null,
        buyChannel: currentListing.marketplace,
        boughtOn,
        buyPrice: parsedBuyPrice,
        buyCosts: buyCostsInput.trim() === "" ? 0 : toFiniteCost(buyCostsInput),
      });
      setExistingFlip(result.flip);
      setFlipAdded(true);
      setBuyingOpen(false);
      onFlipAdded?.(result.flip);
    } catch (addError) {
      if (addError instanceof ApiError && addError.status === 409) {
        try {
          const existing = await api.flipByListing(marketplaceListingKey);
          if (existing.flip) {
            setExistingFlip(existing.flip);
            setFlipAdded(true);
            setBuyingOpen(false);
            return;
          }
        } catch {
          // Fall through to error display.
        }
      }
      setError(errorMessage(addError));
    } finally {
      setAddingFlip(false);
    }
  };

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = listing.marketplaceListingKey ?? listing.id;
    const fallback: ListingDetail = {
      listing,
      history: [],
      action: { decision: listing.decision ?? null, note: listing.note ?? '', hidden: listing.hidden ?? false, updatedAt: null },
      firstSeenAt: listing.observedAt,
      lastSeenAt: listing.observedAt,
    };
    closingRef.current = false;
    setDetail(fallback);
    setDecision(listing.decision ?? null);
    setNote(listing.note ?? "");
    setHidden(listing.hidden ?? false);
    setResalePrice(defaultResale(listing));
    setResaleTouched(false);
    setMarketRef(null);
    setSellOn(listing.marketplace);
    setShippingCost("");
    setExtraCost("");
    setEditingEstimate(false);
    setExistingFlip(null);
    setFlipAdded(false);
    setBuyingOpen(false);
    setBuyPriceInput(String(listing.price));
    setBuyCostsInput("");
    setComparison(null);
    setComparables(null);
    setNegotiation(null);
    setLiveCheck(null);
    setLiveError(null);
    setCheckingLive(false);
    setCheckingSeller(false);
    setError(null);
    setLoading(true);
    setStoredListing(false);

    // Lightweight check whether this listing is already tracked in Flips (never calls full api.flips()).
    api.flipByListing(key, controller.signal)
      .then((result) => {
        if (!active) return;
        setExistingFlip(result.flip);
        setFlipAdded(Boolean(result.flip));
      })
      .catch(() => {});

    api
      .listingDetail(key, listing.watchId)
      .then((result) => {
        if (!active) return;
        setStoredListing(true);
        setDetail(result);
        setDecision(result.action.decision);
        setNote(result.action.note);
        setHidden(result.action.hidden);
        setSellOn(result.listing.marketplace);
        setBuyPriceInput(String(result.listing.price));
        if (result.listing.resaleBasis || result.listing.typical !== null) {
          setResalePrice((current) => (current ? current : defaultResale(result.listing)));
        }
        // Load fast SQLite-backed comparables and negotiation/seller signals for stored listings.
        api.listingComparables(key, { watchId: result.listing.watchId, limit: 8 }, controller.signal)
          .then((comps) => { if (active) setComparables(comps); })
          .catch(() => {});
        api.listingSignals(key, result.listing.watchId, controller.signal)
          .then((signals) => { if (active) setNegotiation(signals.negotiation); })
          .catch(() => {});
      })
      .catch(async () => {
        // Manual search results do not have stored observations yet, but their triage action can still persist.
        try {
          const action = await api.listingAction(key);
          if (!active) return;
          setDetail((current) => ({ ...current, action }));
          setDecision(action.decision);
          setNote(action.note);
          setHidden(action.hidden);
        } catch {
          // The listing itself remains useful when the API is offline or the result is not stored.
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [listing.id, listing.watchId, listing.marketplaceListingKey, listing.marketplace, listing.price]);

  // When Scout has no own resale basis or typical yet (e.g. Search results or learning watches),
  // prefill from the local OLX PC-parts market reference without ever overwriting user input.
  useEffect(() => {
    if (resaleTouched || resalePrice !== "" || !marketSuggested) return;
    setResalePrice(String(marketSuggested.resalePrice));
  }, [resaleTouched, resalePrice, marketSuggested]);

  const flushPendingNote = useCallback(async () => {
    const snap = stateRef.current;
    if (snap.saving || snap.note === snap.savedNote) return;
    try {
      const result = await api.updateListingAction(snap.key, {
        decision: snap.decision,
        note: snap.note,
        hidden: snap.hidden,
      });
      stateRef.current.savedNote = result.action.note;
      onUpdated({
        ...snap.listing,
        decision: result.action.decision,
        note: result.action.note,
        hidden: result.action.hidden,
      });
    } catch {
      // Closing or stepping proceeds even if the background note flush fails.
    }
  }, [onUpdated]);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    void flushPendingNote().finally(() => {
      onClose();
    });
  }, [flushPendingNote, onClose]);

  const handleStep = useCallback((direction: "prev" | "next") => {
    const step = direction === "prev" ? onPrev : onNext;
    if (!step) return;
    void flushPendingNote().finally(() => {
      step();
    });
  }, [flushPendingNote, onNext, onPrev]);

  const saveAction = useCallback(async (nextDecision = stateRef.current.decision, nextHidden = stateRef.current.hidden) => {
    const snap = stateRef.current;
    const wasHidden = snap.hidden;
    setSaving(true);
    setError(null);
    try {
      const result = await api.updateListingAction(snap.key, { decision: nextDecision, note: snap.note, hidden: nextHidden });
      const updatedListing = { ...snap.listing, decision: result.action.decision, note: result.action.note, hidden: result.action.hidden };
      setDetail((current) => ({ ...current, listing: updatedListing, action: result.action }));
      setDecision(result.action.decision);
      setNote(result.action.note);
      setHidden(result.action.hidden);
      onUpdated(updatedListing);
      if (wasHidden !== result.action.hidden) {
        onHiddenChange?.(updatedListing, result.action.hidden);
      }
    } catch (saveError) {
      setError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  }, [onHiddenChange, onUpdated]);

  const toggleDecision = useCallback((option: ListingDecision) => {
    void saveAction(stateRef.current.decision === option ? null : option, stateRef.current.hidden);
  }, [saveAction]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!stateRef.current.saving) {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const lower = event.key.toLowerCase();
      if ((lower === "j" || event.key === "ArrowDown" || event.key === "ArrowRight") && onNext) {
        event.preventDefault();
        handleStep("next");
      } else if ((lower === "k" || event.key === "ArrowUp" || event.key === "ArrowLeft") && onPrev) {
        event.preventDefault();
        handleStep("prev");
      } else if (lower === "b" && !stateRef.current.saving) {
        event.preventDefault();
        toggleDecision("buy");
      } else if (lower === "m" && !stateRef.current.saving) {
        event.preventDefault();
        toggleDecision("watch");
      } else if (lower === "p" && !stateRef.current.saving) {
        event.preventDefault();
        toggleDecision("pass");
      } else if (lower === "h" && !stateRef.current.saving) {
        event.preventDefault();
        void saveAction(stateRef.current.decision, !stateRef.current.hidden);
      } else if (lower === "o" && stateRef.current.listing.url) {
        event.preventDefault();
        window.open(stateRef.current.listing.url, "_blank", "noopener,noreferrer");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [handleClose, handleStep, onNext, onPrev, saveAction, toggleDecision]);

  const changeVariant = async (variantId: string | null) => {
    if (!currentListing.watchId) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.setListingVariant(marketplaceListingKey, currentListing.watchId, variantId);
      setDetail(result);
      if (result.listing.typical !== null) setResalePrice(defaultResale(result.listing));
      onUpdated(result.listing);
    } catch (variantError) {
      setError(errorMessage(variantError));
    } finally {
      setSaving(false);
    }
  };

  const compareJevVsLlm = async () => {
    if (!storedListing || comparing) return;
    setComparing(true);
    setError(null);
    try {
      const result = await api.compareVerification(marketplaceListingKey);
      setComparison(result);
    } catch (compareError) {
      setError(errorMessage(compareError));
    } finally {
      setComparing(false);
    }
  };

  const runLiveCheck = async (includeSellerListings = false) => {
    if (!storedListing || checkingLive || checkingSeller) return;
    if (includeSellerListings) setCheckingSeller(true);
    else setCheckingLive(true);
    setLiveError(null);
    try {
      const result = await api.listingLiveCheck(marketplaceListingKey, {
        watchId: currentListing.watchId,
        sellerListings: includeSellerListings,
      });
      setLiveCheck(result.liveCheck);
      setNegotiation(result.negotiation);
    } catch (checkError) {
      setLiveError(errorMessage(checkError));
    } finally {
      setCheckingLive(false);
      setCheckingSeller(false);
    }
  };

  const chartPoints = detail.history.length
    ? detail.history
    : [{ price: currentListing.price, observedAt: currentListing.observedAt }];
  const priceChanged = new Set(chartPoints.map((point) => point.price)).size > 1;
  const facts = [
    currentListing.shippingAvailable === true ? "Shipping" : currentListing.shippingAvailable === false ? "Pickup only" : null,
    effectiveNegotiable === true ? "Negotiable" : effectiveNegotiable === false ? "Fixed price" : null,
    currentListing.sellerType === "business" ? "Business seller" : currentListing.sellerType === "private" ? "Private seller" : null,
    currentListing.promoted ? "Promoted" : null,
    currentListing.condition || null,
    currentListing.location || null,
  ].filter(Boolean);

  return (
    <div
      className="listing-drawer-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && !saving && handleClose()}
    >
      <aside className="listing-drawer" role="dialog" aria-modal="true" aria-labelledby="listing-detail-title">
        <div className="listing-drawer-header">
          <div className="listing-drawer-header-copy">
            <span className="drawer-kicker">{currentListing.marketplace} · {currentListing.watch}</span>
            <h2 id="listing-detail-title">{currentListing.title}</h2>
          </div>
          <div className="listing-drawer-header-controls">
            {position && position.total > 1 ? (
              <div className="drawer-stepper" role="group" aria-label="Navigate listings">
                <button
                  type="button"
                  className="icon-button drawer-stepper-btn"
                  disabled={!onPrev || saving}
                  onClick={() => handleStep("prev")}
                  aria-label="Previous listing"
                  title="Previous listing (K / ↑)"
                >
                  <ChevronLeft size={17} />
                </button>
                <span className="drawer-stepper-count" aria-live="polite">{position.index} / {position.total}</span>
                <button
                  type="button"
                  className="icon-button drawer-stepper-btn"
                  disabled={!onNext || saving}
                  onClick={() => handleStep("next")}
                  aria-label="Next listing"
                  title="Next listing (J / ↓)"
                >
                  <ChevronRight size={17} />
                </button>
              </div>
            ) : null}
            <button className="icon-button" onClick={handleClose} aria-label="Close listing details">
              <X size={20} />
            </button>
          </div>
        </div>
        <div className="listing-drawer-body">
          <div className="drawer-hero">
            <div className="drawer-image-wrap">
              <ListingThumbnail listing={currentListing} />
            </div>
            <div className="drawer-hero-copy">
              <div className="drawer-price-row">
                <strong className="drawer-price">{formatPln(currentListing.price)}</strong>
                {effectiveNegotiable === true ? (
                  <span className="negotiability-state negotiability-state--yes">Negotiable</span>
                ) : effectiveNegotiable === false ? (
                  <span className="negotiability-state negotiability-state--no">Fixed price</span>
                ) : null}
              </div>
              <span className="drawer-typical">
                {currentListing.typical === null ? "Typical price is still learning" : (
                  <>
                    typical {formatPln(currentListing.typical)}
                    {currentListing.typicalSource === "reference-band" ? <span title="From the watch's research series while its own typical is learning"> (research)</span> : null}
                    {" · "}
                    <b className={`discount-cell--${discount.tone}`}>{discount.tone === "none" ? `${discount.text} vs typical` : `${discount.text} below`}</b>
                  </>
                )}
              </span>
              {postedAge ? <small title={postedAge.detail}>{postedAge.label}</small> : null}
              {currentListing.variantLabel ? <em className="decision-chip decision-chip--variant" title="Model variant this listing is scored against, not the watch-wide blend">{currentListing.variantLabel}</em> : null}
            </div>
          </div>
          {facts.length ? <p className="drawer-facts">{facts.join(" · ")}</p> : null}

          {verificationStatus && verificationStatus !== "not-configured" ? (
            <VerificationLine
              status={verificationStatus}
              verification={currentListing.aiDescriptionVerification}
              verificationError={currentListing.aiDescriptionVerificationError}
              expanded={verificationNeedsAttention}
            />
          ) : null}

          {storedListing ? (
            <LiveCheckCard
              listing={currentListing}
              liveCheck={liveCheck}
              checking={checkingLive}
              error={liveError}
              onCheck={() => void runLiveCheck(false)}
            />
          ) : null}

          {detail.duplicates?.length ? <CrossPosts copies={detail.duplicates} listing={currentListing} /> : null}

          <div className="decision-grid" role="group" aria-label="Decision">
            {(["buy", "watch", "pass"] as ListingDecision[]).map((option) => {
              const Icon = option === "buy" ? Check : option === "watch" ? Bell : X;
              const shortcut = option === "buy" ? "B" : option === "watch" ? "M" : "P";
              return (
                <button
                  type="button"
                  key={option}
                  className={`decision-button decision-button--${option} ${decision === option ? "decision-button--active" : ""}`}
                  aria-pressed={decision === option}
                  title={decision === option ? `Click again to clear (${shortcut})` : `${decisionLabels[option]} (${shortcut})`}
                  disabled={saving}
                  onClick={() => toggleDecision(option)}
                >
                  <Icon size={16} />{decisionLabels[option]}
                </button>
              );
            })}
          </div>

          <section className="drawer-estimate">
            <div className="drawer-estimate-line">
              {expectedProfit === null ? (
                <span>Add a resale price to estimate profit.</span>
              ) : (
                <span>
                  ≈ <strong className={expectedProfit >= 0 ? "result-positive" : "result-negative"}>{expectedProfit >= 0 ? "+" : "−"}{formatPln(Math.abs(Math.round(expectedProfit)))}</strong>
                  {expectedRoi !== null ? ` (ROI ${expectedRoi.toFixed(0)}%)` : ""} if resold at {formatPln(expectedResale)}{resaleSourceNote ? ` (${resaleSourceNote})` : ""} on {sellOn}
                </span>
              )}
              <button type="button" className="icon-button" aria-expanded={editingEstimate} aria-label="Edit the estimate" title="Edit costs, resale price and channel" onClick={() => setEditingEstimate((open) => !open)}>
                <Pencil size={15} />
              </button>
            </div>
            {editingEstimate ? (
              <div className="calculator-fields">
                <label className="field-label" title={presetBuyCosts ? `Empty uses the ${currentListing.marketplace} buying-cost preset (${formatPln(presetBuyCosts)}) from the Flips page` : undefined}>Shipping / fees (zł)<input type="number" min="0" step="1" value={shippingCost} onChange={(event) => setShippingCost(event.target.value)} placeholder={String(presetBuyCosts)} /></label>
                <label className="field-label">Other cost (zł)<input type="number" min="0" step="1" value={extraCost} onChange={(event) => setExtraCost(event.target.value)} placeholder="0" /></label>
                <label className="field-label">Expected resale (zł)<input type="number" min="0" step="1" value={resalePrice} onChange={(event) => { setResaleTouched(true); setResalePrice(event.target.value); }} placeholder="Add estimate" /></label>
                <label className="field-label" title={resaleFee ? `Seller fee ${formatPln(Math.round(resaleFee))}` : "No seller fee"}>Sell on<select value={sellOn} onChange={(event) => setSellOn(event.target.value as FlipChannel)}>{FLIP_CHANNELS.map((channel) => <option key={channel}>{channel}</option>)}</select></label>
                {marketSuggested ? (
                  <div className="flip-market-card-actions">
                    <span className="drawer-muted" title={marketSuggested.basisLabel}>
                      OLX PC-parts ({marketSuggested.typicalSource === "probable-sale-band" ? "probable sale" : "asking"}):
                    </span>
                    <button type="button" className="outline-button flip-market-chip" onClick={() => { setResaleTouched(true); setResalePrice(String(marketSuggested.resalePrice)); }}>
                      Est. resale {formatPln(marketSuggested.resalePrice)}
                    </button>
                    {marketSuggested.p25Price !== null && marketSuggested.p25Price !== marketSuggested.resalePrice ? (
                      <button type="button" className="outline-button flip-market-chip" onClick={() => { setResaleTouched(true); setResalePrice(String(marketSuggested.p25Price)); }}>
                        p25 {formatPln(marketSuggested.p25Price)}
                      </button>
                    ) : null}
                    {marketSuggested.medianPrice !== marketSuggested.resalePrice ? (
                      <button type="button" className="outline-button flip-market-chip" onClick={() => { setResaleTouched(true); setResalePrice(String(marketSuggested.medianPrice)); }}>
                        Median {formatPln(marketSuggested.medianPrice)}
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <p className="drawer-muted">Cost {formatPln(totalCost)}{resaleFee ? ` · seller fee ${formatPln(Math.round(resaleFee))}` : ""}{expectedMargin !== null ? ` · margin ${expectedMargin.toFixed(0)}%` : ""}. An estimate from asking prices, not sales.</p>
              </div>
            ) : null}
            {existingFlip || flipAdded ? (
              <div className="drawer-flip-tracked">
                <span className="drawer-flip-tracked-label">
                  <Check size={15} />
                  Tracked in Flips{existingFlip ? ` (${formatPln(existingFlip.buyPrice)})` : ""}
                </span>
                {onOpenFlips ? (
                  <button type="button" className="outline-button drawer-flip-open" onClick={() => onOpenFlips(existingFlip)}>
                    Open in Flips
                    <ArrowUpRight size={14} />
                  </button>
                ) : null}
              </div>
            ) : buyingOpen ? (
              <div className="drawer-buy-form">
                <div className="drawer-buy-fields">
                  <label className="field-label">
                    Negotiated buy price (zł)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      autoFocus
                      value={buyPriceInput}
                      onChange={(event) => setBuyPriceInput(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter" && validBuyPrice && !addingFlip) { event.preventDefault(); void addFlip(); } }}
                    />
                  </label>
                  <label className="field-label">
                    Extra costs (zł)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      placeholder="0"
                      value={buyCostsInput}
                      onChange={(event) => setBuyCostsInput(event.target.value)}
                    />
                  </label>
                </div>
                <div className="drawer-buy-actions">
                  <button type="button" className="primary-button drawer-buy-save" disabled={!validBuyPrice || addingFlip} onClick={() => void addFlip()}>
                    {addingFlip ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}
                    {addingFlip ? "Saving…" : "Save to Flips"}
                  </button>
                  <button type="button" className="outline-button" disabled={addingFlip} onClick={() => setBuyingOpen(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="outline-button drawer-flip-button" disabled={addingFlip} onClick={openBuyForm}>
                <PackageCheck size={15} />
                I bought this
              </button>
            )}
          </section>

          <label className="drawer-note-label">
            Note
            <textarea
              value={note}
              rows={2}
              onChange={(event) => setNote(event.target.value)}
              // Saved when you leave the field, like the decision buttons.
              onBlur={() => { if (note !== detail.action.note && !saving) void saveAction(); }}
              placeholder="e.g. Ask for a battery-health screenshot"
            />
          </label>
          {error ? <div className="form-error" role="alert"><AlertTriangle size={15} />{error}</div> : null}

          <section className="drawer-section">
            <div className="drawer-section-heading">
              <h3>Price history</h3>
              {loading ? <LoaderCircle size={16} className="spin" /> : <span className="drawer-muted">Seen {formatDate(dayMonth, detail.firstSeenAt)} – {formatDate(dayMonth, detail.lastSeenAt)}</span>}
            </div>
            {priceChanged ? (
              <div className="price-chart-card">
                <PriceSparkline points={chartPoints} reference={currentListing.typical} />
                <div className="price-chart-labels">
                  <span>{formatPln(Math.min(...chartPoints.map((point) => point.price)))}</span>
                  <strong>{currentListing.typical !== null ? "– – typical" : `${chartPoints.length} observations`}</strong>
                  <span>{formatPln(Math.max(...chartPoints.map((point) => point.price)))}</span>
                </div>
              </div>
            ) : (
              <p className="drawer-section-copy">{loading ? "Loading…" : `Unchanged at ${formatPln(currentListing.price)} since Scout first saw it.`}</p>
            )}
          </section>

          {negotiation ? (
            <SellerSignalsSection
              negotiation={negotiation}
              checkingSeller={checkingSeller}
              onFetchSellerListings={storedListing ? () => void runLiveCheck(true) : undefined}
            />
          ) : null}

          {comparables ? <ComparablesSection comparables={comparables} /> : null}

          <MarketReferencePanel listing={currentListing} onResolved={setMarketRef} />

          {detail.variantGroups?.length && currentListing.watchId ? (
            <section className="drawer-section">
              <label className="field-label drawer-inline-field">
                Model variant
                <select
                  value={currentListing.variantSource === "manual" ? currentListing.variantKey ?? "" : ""}
                  disabled={saving}
                  title={currentListing.variantSource === "manual"
                    ? "Set manually; scans keep this variant until you switch back to automatic."
                    : currentListing.variantSource === "jev"
                      ? "Placed by AI because no variant's terms matched the title."
                      : "Matched by the variant's terms, or Other / unclassified when none matched."}
                  onChange={(event) => void changeVariant(event.target.value || null)}
                >
                  <option value="">Automatic{currentListing.variantSource !== "manual" ? ` (${currentListing.variantLabel ?? "Other / unclassified"})` : ""}</option>
                  {detail.variantGroups.map((group) => <option key={group.id} value={group.id}>{group.label}</option>)}
                </select>
              </label>
            </section>
          ) : null}

          {showDescriptionSafeguard && (detail.descriptionSnapshot || currentListing.aiDescriptionVerification) ? (
            <details className="drawer-details" open={verificationNeedsAttention}>
              <summary>Description check details</summary>
              {currentListing.aiDescriptionVerification?.summary ? <p className="drawer-section-copy">{currentListing.aiDescriptionVerification.summary}</p> : null}
              {currentListing.aiDescriptionVerification?.issues.length ? <div className="ai-normalization-warning"><AlertTriangle size={14} />{currentListing.aiDescriptionVerification.issues.join(" · ")}</div> : null}
              {currentListing.aiDescriptionVerification?.evidence.length ? <p className="drawer-section-copy">Evidence: {currentListing.aiDescriptionVerification.evidence.join(" · ")}</p> : null}
              {currentListing.aiDescriptionVerificationError ? <div className="ai-normalization-error"><AlertTriangle size={14} />{currentListing.aiDescriptionVerificationError}</div> : null}
              {detail.descriptionSnapshot ? <div className="listing-description-snapshot">
                <div className="listing-description-snapshot-heading"><strong>Saved description</strong><span>{new Date(detail.descriptionSnapshot.capturedAt).toLocaleString("pl-PL")}</span></div>
                <div className="listing-description-snapshot-meta"><span>{formatPln(detail.descriptionSnapshot.price)}</span>{detail.descriptionSnapshot.condition ? <span>{detail.descriptionSnapshot.condition}</span> : null}{detail.descriptionSnapshot.location ? <span>{detail.descriptionSnapshot.location}</span> : null}</div>
                <p>{detail.descriptionSnapshot.description || "No description was exposed on the detail page."}</p>
              </div> : null}
            </details>
          ) : null}

          {showDescriptionSafeguard && storedListing ? (
            <details className="drawer-details">
              <summary>AI diagnostics (Jev vs LLM)</summary>
              {detail.verificationInputHash ? <p className="drawer-section-copy">Input hash <strong>{detail.verificationInputHash.slice(0, 12)}…</strong>{detail.verificationModel ? <> · stored model <strong>{detail.verificationModel}</strong></> : null}</p> : null}
              {detail.verificationTrace?.length ? (
                <div className="ai-normalization-tags" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
                  {detail.verificationTrace.map((entry) => (
                    <div key={entry.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span><strong>Jev</strong> · {entry.jevModel} · {new Date(entry.createdAt).toLocaleString("pl-PL")}{entry.note ? ` · ${entry.note}` : ""}</span>
                      <span>{entry.jevError ? `Jev error: ${entry.jevError}` : `answer: ${JSON.stringify(entry.jevAnswer)}${entry.jevConfidence !== null ? ` · confidence ${entry.jevConfidence.toFixed(2)}` : ""}${entry.jevUnsure ? " · unsure" : ""}`}</span>
                      {(entry.visionVerdict || entry.visionError || entry.deepseekDecision) ? (
                        <span>Vision: {entry.visionError ? entry.visionError : `${entry.visionVerdict ?? "—"}${entry.visionConfidence !== null && entry.visionConfidence !== undefined ? ` (${entry.visionConfidence.toFixed(2)})` : ""}${entry.visionImagesSeen !== null && entry.visionImagesSeen !== undefined ? ` · ${entry.visionImagesSeen} photo(s)` : ""}`} · LLM: {entry.deepseekDecision ?? "—"}{entry.agreement !== null && entry.agreement !== undefined ? (entry.agreement ? " · agree" : " · disagree") : ""}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : <p className="drawer-section-copy">No stored Jev trace for this description yet.</p>}
              <button className="outline-button ai-normalize-button" type="button" disabled={comparing} onClick={() => void compareJevVsLlm()}>{comparing ? <LoaderCircle size={15} className="spin" /> : <Scale size={15} />}{comparing ? "Comparing…" : comparison ? "Re-run comparison" : "Compare Jev vs LLM"}</button>
              {comparison ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                  <div className="ai-normalization-tags" style={{ flexDirection: "column", alignItems: "stretch" }}>
                    <span><strong>Jev</strong> · {comparison.jevModel}</span>
                    {comparison.jev.ok
                      ? <span>decision <strong>{comparison.jev.judgment.decision}</strong> · confidence {comparison.jev.judgment.confidence === null ? "null" : comparison.jev.judgment.confidence.toFixed(2)}{comparison.jev.judgment.unsure ? " · unsure → would escalate to vision" : " · firm"}</span>
                      : <span>Jev error: {comparison.jev.error}</span>}
                    <details><summary className="drawer-muted">Raw Jev JSON</summary><pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: "4px 0 0" }}>{JSON.stringify(comparison.jev.ok ? comparison.jev.raw : { error: comparison.jev.error }, null, 2)}</pre></details>
                  </div>
                  <div className="ai-normalization-tags" style={{ flexDirection: "column", alignItems: "stretch" }}>
                    <span><strong>LLM</strong> · {comparison.llmModel}</span>
                    {comparison.llm.ok
                      ? <>
                        <span>decision <strong>{comparison.llm.verification.decision}</strong> · confidence {comparison.llm.verification.confidence.toFixed(2)}</span>
                        <span>{comparison.llm.verification.summary}</span>
                        {comparison.llm.verification.issues.length ? <span>Issues: {comparison.llm.verification.issues.join(" · ")}</span> : null}
                        {comparison.llm.verification.evidence.length ? <span>Evidence: {comparison.llm.verification.evidence.join(" · ")}</span> : null}
                      </>
                      : <span>LLM error: {comparison.llm.error}</span>}
                    <details><summary className="drawer-muted">Raw LLM JSON</summary><pre style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: "4px 0 0" }}>{JSON.stringify(comparison.llm.ok ? comparison.llm.raw : { error: comparison.llm.error }, null, 2)}</pre></details>
                  </div>
                </div>
              ) : null}
            </details>
          ) : null}
        </div>
        <div className="listing-drawer-footer">
          <div className="listing-drawer-footer-actions">
            <button
              className="outline-button"
              type="button"
              disabled={saving}
              aria-label={hidden ? "Unhide listing" : "Hide listing"}
              title={hidden ? "Show this listing again in the overview and alerts (H)" : "Remove this listing from the overview and alerts without deleting its history (H)"}
              onClick={() => void saveAction(decision, !hidden)}
            >
              {hidden ? <Eye size={15} /> : <EyeOff size={15} />}
              <span>{hidden ? "Unhide" : "Hide"}</span>
            </button>
            {onCreateWatch ? (
              <button className="outline-button" type="button" aria-label="Save as watch" title="Create a watch from this listing" onClick={() => onCreateWatch(watchPresetFromListing(currentListing))}>
                <Bell size={15} />
                <span>Save as watch</span>
              </button>
            ) : null}
          </div>
          <a className="primary-button" href={currentListing.url} target="_blank" rel="noopener noreferrer" title="Open listing (O)"><ExternalLink size={16} />Open listing</a>
        </div>
      </aside>
    </div>
  );
}

/** One-click live availability & price check backed by POST /api/listing-live-check. */
function LiveCheckCard({
  listing,
  liveCheck,
  checking,
  error,
  onCheck,
}: {
  listing: Listing;
  liveCheck: ListingLiveCheck | null;
  checking: boolean;
  error: string | null;
  onCheck: () => void;
}) {
  const status = liveCheck?.availability.status ?? null;
  const diff = liveCheck && liveCheck.price !== null ? Math.round(liveCheck.price - listing.price) : null;
  return (
    <div className={`drawer-live-check${status ? ` drawer-live-check--${status}` : ""}`}>
      <div className="drawer-live-check-row">
        <div className="drawer-live-check-copy">
          {liveCheck ? (
            <>
              <strong>
                {status === "live"
                  ? "Live now"
                  : status === "terminal"
                    ? "No longer available"
                    : "Availability unclear"}
              </strong>
              <span>
                {status === "live" && liveCheck.price !== null
                  ? liveCheck.priceChanged && diff !== null
                    ? `${formatPln(liveCheck.price)} (${diff < 0 ? `dropped ${formatPln(Math.abs(diff))}` : `up ${formatPln(diff)}`})`
                    : `Still ${formatPln(liveCheck.price)}`
                  : liveCheck.availability.status !== "live"
                    ? liveCheck.availability.reason
                    : "Checked"}
                {" · "}
                {new Date(liveCheck.checkedAt).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}
              </span>
            </>
          ) : (
            <span>Verify current availability and price on {listing.marketplace}.</span>
          )}
        </div>
        <button type="button" className="outline-button drawer-live-check-btn" disabled={checking} onClick={onCheck}>
          {checking ? <LoaderCircle size={14} className="spin" /> : <Radio size={14} />}
          {checking ? "Checking…" : liveCheck ? "Re-check" : "Check live"}
        </button>
      </div>
      {liveCheck?.flags?.length ? (
        <div className="drawer-live-flags">
          {liveCheck.flags.map((flag) => (
            <span key={`${flag.flag}-${flag.in}`} className="external-caveat external-caveat--warn" title={`Matched "${flag.match}" in ${flag.in}`}>
              {flag.flag.replace(/_/g, " ")}
            </span>
          ))}
        </div>
      ) : null}
      {error ? <div className="ai-normalization-error"><AlertTriangle size={13} />{error}</div> : null}
    </div>
  );
}

/** Seller & negotiation signals backed by GET /api/listing-signals & live checks. */
function SellerSignalsSection({
  negotiation,
  checkingSeller,
  onFetchSellerListings,
}: {
  negotiation: ListingNegotiation;
  checkingSeller: boolean;
  onFetchSellerListings?: () => void;
}) {
  const { daysListed, listedSince, priceDrops, seller, relists } = negotiation;
  const hasAny = daysListed !== null || priceDrops.count > 0 || Boolean(seller) || Boolean(relists?.length);
  if (!hasAny) return null;

  return (
    <section className="drawer-section" aria-label="Seller and negotiation signals">
      <div className="drawer-section-heading">
        <h3>Seller &amp; signals</h3>
        {daysListed !== null ? (
          <span className="drawer-muted">
            {listedSince === "posted" ? `Posted ${daysListed}d ago` : `Seen ${daysListed}d`}
          </span>
        ) : null}
      </div>
      <div className="drawer-signal-pills">
        {priceDrops.count > 0 ? (
          <span className="drawer-signal-pill drawer-signal-pill--good">
            <TrendingDown size={12} aria-hidden="true" />
            {priceDrops.count} {priceDrops.count === 1 ? "drop" : "drops"} · −{formatPln(Math.round(priceDrops.total))}
            {priceDrops.firstPrice ? ` (from ${formatPln(priceDrops.firstPrice)})` : ""}
          </span>
        ) : null}
        {seller ? (
          <span className="drawer-signal-pill">
            {seller.type === "business" ? <Store size={12} aria-hidden="true" /> : <User size={12} aria-hidden="true" />}
            {seller.name ? seller.name : seller.type === "business" ? "Business seller" : seller.type === "private" ? "Private seller" : `Seller #${seller.id}`}
            {seller.otherListings.total !== null ? ` · ${seller.otherListings.total} other` : ""}
          </span>
        ) : null}
        {relists?.length ? (
          <span className="drawer-signal-pill drawer-signal-pill--warn">
            <AlertTriangle size={12} aria-hidden="true" />
            Relisted {relists.length}× (prev {formatPln(relists[0].price)})
          </span>
        ) : null}
      </div>
      {seller ? (
        <div className="drawer-seller-other">
          {seller.otherListings.items.length ? (
            <details className="drawer-subdetails">
              <summary>
                Seller&apos;s other listings ({seller.otherListings.items.length}
                {seller.otherListings.total !== null && seller.otherListings.total > seller.otherListings.items.length ? ` of ${seller.otherListings.total}` : ""}
                {seller.otherListings.source === "marketplace" ? ", live" : " in Scout"})
              </summary>
              <ul className="drawer-comp-list">
                {seller.otherListings.items.map((item) => (
                  <li key={item.key}>
                    <a href={item.url} target="_blank" rel="noopener noreferrer">
                      <span className="drawer-comp-title">{item.title}</span>
                      <strong className="drawer-comp-price">{formatPln(item.price)}</strong>
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {seller.otherListings.error ? <p className="drawer-section-copy">{seller.otherListings.error}</p> : null}
          {onFetchSellerListings && seller.otherListings.source !== "marketplace" ? (
            <button type="button" className="link-button drawer-seller-fetch" disabled={checkingSeller} onClick={onFetchSellerListings}>
              {checkingSeller ? <LoaderCircle size={13} className="spin" /> : null}
              {checkingSeller ? "Loading seller's live listings…" : "Load seller's live listings"}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Active comparable listings from the same watch/variant backed by GET /api/listing-comparables. */
function ComparablesSection({ comparables }: { comparables: Comparables }) {
  if (!comparables.watch || comparables.count === 0) return null;
  const vs = comparables.vsMedian;
  return (
    <section className="drawer-section" aria-label="Active comparables">
      <div className="drawer-section-heading">
        <h3>Active comps</h3>
        <span className="drawer-muted">
          {comparables.count} {comparables.count === 1 ? "listing" : "listings"}
          {comparables.condition ? ` · ${comparables.condition}` : ""}
        </span>
      </div>
      {comparables.median !== null ? (
        <p className="drawer-comp-summary">
          Median <strong>{formatPln(comparables.median)}</strong>
          {vs ? (
            <>
              {" · "}
              <strong className={vs.pln < 0 ? "result-positive" : vs.pln > 0 ? "result-negative" : ""}>
                {vs.pln < 0 ? `−${Math.abs(vs.percent).toFixed(1)}% (−${formatPln(Math.abs(vs.pln))})` : vs.pln > 0 ? `+${vs.percent.toFixed(1)}% (+${formatPln(vs.pln)})` : "at median"}
              </strong>
            </>
          ) : null}
        </p>
      ) : null}
      <ul className="drawer-comp-list">
        {comparables.comparables.map((item) => {
          const diff = Math.round(item.price - comparables.listing.price);
          const meta = [item.condition, item.location, item.daysListed !== null ? `${item.daysListed}d` : null].filter(Boolean).join(" · ");
          return (
            <li key={item.key}>
              <a href={item.url} target="_blank" rel="noopener noreferrer" title={item.title}>
                <span className="drawer-comp-copy">
                  <strong className="drawer-comp-title">{item.title}</strong>
                  {meta ? <small>{meta}</small> : null}
                </span>
                <span className="drawer-comp-price-col">
                  <strong className="drawer-comp-price">{formatPln(item.price)}</strong>
                  <small className={diff < 0 ? "result-negative" : diff > 0 ? "result-positive" : "drawer-muted"}>
                    {diff === 0 ? "same" : diff > 0 ? `+${formatPln(diff)}` : `−${formatPln(Math.abs(diff))}`}
                  </small>
                </span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            </li>
          );
        })}
      </ul>
      <p className="drawer-section-copy">{comparables.notes.join(" ")}</p>
    </section>
  );
}

/**
 * Likely copies of this item on other marketplaces, cheapest first, with how
 * each one's asking price compares and how long ago a scan last saw it. The
 * feed chip counts only copies seen in the last 3 days; this lists them all.
 */
export function CrossPosts({ copies, listing, now = Date.now() }: { copies: DuplicateListing[]; listing: Pick<Listing, "marketplace" | "price">; now?: number }) {
  const feesNote = vintedFeesNote(listing.marketplace, ...copies.map((copy) => copy.marketplace));
  return (
    <section className="drawer-section cross-posts" aria-label="Possibly also listed on other marketplaces">
      <div className="drawer-section-heading">
        <h3>Possibly also listed</h3>
        <span className="drawer-muted">{copies.length === 1 ? "1 copy" : `${copies.length} copies`} on other marketplaces</span>
      </div>
      <ul className="cross-post-list">
        {copies.map((copy) => {
          const difference = Math.round(copy.price - listing.price);
          const seen = formatAge(copy.observedAt, now);
          return (
            <li key={copy.key}>
              <a href={copy.url} target="_blank" rel="noopener noreferrer" title={`Open on ${copy.marketplace}: ${copy.title}`}>
                <i style={{ background: marketplaceColors[copy.marketplace] }} aria-hidden="true" />
                <span className="cross-post-copy">
                  <strong>{copy.marketplace}</strong>
                  <span>{copy.title}</span>
                </span>
                <span className="cross-post-price">
                  <strong>{formatPln(copy.price)}</strong>
                  <small className={difference < 0 ? "result-positive" : "drawer-muted"} title={`Last seen ${formatDate(dayMonth, copy.observedAt)}`}>
                    {askingPriceComparison(copy.price, listing.price)}{seen ? ` · seen ${seen} ago` : ""}
                  </small>
                </span>
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            </li>
          );
        })}
      </ul>
      <p className="drawer-section-copy">{feesNote ? `${feesNote} ` : ""}Matched by title, price, condition and place. Marketplaces host photos separately, so Scout can't compare them: check it is the same item before buying.</p>
    </section>
  );
}

/** The description check result; expands Jev issues & summary by default on reject/unknown/fallback. */
function VerificationLine({
  status,
  verification,
  verificationError,
  expanded,
}: {
  status: NonNullable<Listing["aiDescriptionVerificationStatus"]>;
  verification?: Listing["aiDescriptionVerification"];
  verificationError?: string | null;
  expanded: boolean;
}) {
  if (status === "pass") return <div className="description-verification-result description-verification-result--pass"><CheckCircle2 size={15} /><strong>Description looks fine</strong></div>;
  if (status === "pending") return <div className="description-verification-result description-verification-result--pending"><LoaderCircle size={15} className="spin" /><strong>Checking the description…</strong></div>;
  const heading = status === "reject"
    ? "Alert held:"
    : status === "fallback"
      ? "Description not verified:"
      : "Description not verified:";
  const subtitle = status === "reject"
    ? "the description mentions a material issue."
    : status === "fallback"
      ? "the AI provider was down, so alerts go out marked unverified."
      : "the check gave no verdict, so alerts go out marked unverified.";
  const toneClass = status === "reject" ? "reject" : "unknown";
  return (
    <div className={`description-verification-result description-verification-result--${toneClass} description-verification-result--block`}>
      <div className="description-verification-head">
        <AlertTriangle size={15} />
        <strong>{heading}</strong>
        <span>{subtitle}</span>
      </div>
      {expanded && verification?.summary ? (
        <p className="description-verification-summary">{verification.summary}</p>
      ) : null}
      {expanded && verification?.issues?.length ? (
        <ul className="description-verification-issues">
          {verification.issues.map((issue) => <li key={issue}>{issue}</li>)}
        </ul>
      ) : null}
      {expanded && verificationError ? (
        <p className="description-verification-summary">{verificationError}</p>
      ) : null}
    </div>
  );
}
