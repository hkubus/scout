import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Bell, Check, ExternalLink, Eye, EyeOff, RefreshCw, Search, X } from "lucide-react";
import { marketplaceColors } from "./data";
import { listingRowKey, sameListingFields } from "./listingRows";
import { crossPostChip } from "./listingSignals";
import type { Listing, ListingDecision } from "./types";
import { dealTierLabel, decisionLabels, discountDisplay, formatPln, listingAgeLabel, ListingThumbnail } from "./ui";

const isEditableTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
};

// Memoized: App re-renders (toasts, connection, busy watches) and refetches
// that change only some rows should not reconcile every row.
export default memo(function ListingTable({
  listings,
  isLoading = false,
  empty,
  onSelect,
  onToggleHidden,
  onDecide,
  keyboardTriage = false,
  keyboardPaused = false,
}: {
  listings: Listing[];
  isLoading?: boolean;
  /** Replaces the default "No listings yet" state. */
  empty?: ReactNode;
  onSelect?: (listing: Listing) => void;
  onToggleHidden?: (listing: Listing) => void;
  onDecide?: (listing: Listing, decision: ListingDecision | null) => void;
  /** Enables j/k/arrows + b/m/p/h/o/Enter triage shortcuts on the visible rows. */
  keyboardTriage?: boolean;
  /** Pauses table shortcuts while a modal or detail drawer owns the keyboard. */
  keyboardPaused?: boolean;
}) {
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focusedIndexRef = useRef(-1);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Keep the highlighted row valid when a triaged/hidden row leaves the list.
  const resolvedIndex = (() => {
    if (!focusedKey || !listings.length) return -1;
    const exact = listings.findIndex((item) => listingRowKey(item) === focusedKey);
    if (exact >= 0) return exact;
    if (focusedIndexRef.current >= 0) return Math.min(focusedIndexRef.current, listings.length - 1);
    return -1;
  })();
  const activeKey = resolvedIndex >= 0 ? listingRowKey(listings[resolvedIndex]) : null;
  focusedIndexRef.current = resolvedIndex;

  useEffect(() => {
    if (focusedKey && activeKey && focusedKey !== activeKey) {
      setFocusedKey(activeKey);
    } else if (focusedKey && !activeKey) {
      setFocusedKey(null);
    }
  }, [activeKey, focusedKey]);

  useEffect(() => {
    if (!activeKey || !wrapRef.current) return;
    const row = wrapRef.current.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(activeKey)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [activeKey]);

  useEffect(() => {
    if (!keyboardTriage || keyboardPaused || !listings.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      const key = event.key;
      const lower = key.toLowerCase();
      if (lower === "j" || key === "ArrowDown") {
        event.preventDefault();
        const nextIndex = resolvedIndex < 0 ? 0 : Math.min(listings.length - 1, resolvedIndex + 1);
        focusedIndexRef.current = nextIndex;
        setFocusedKey(listingRowKey(listings[nextIndex]));
        return;
      }
      if (lower === "k" || key === "ArrowUp") {
        event.preventDefault();
        const nextIndex = resolvedIndex < 0 ? listings.length - 1 : Math.max(0, resolvedIndex - 1);
        focusedIndexRef.current = nextIndex;
        setFocusedKey(listingRowKey(listings[nextIndex]));
        return;
      }
      if (resolvedIndex < 0) return;
      const current = listings[resolvedIndex];
      if (!current) return;
      if (key === "Enter" && !(event.target instanceof HTMLButtonElement || event.target instanceof HTMLAnchorElement)) {
        if (onSelect) {
          event.preventDefault();
          onSelect(current);
        }
        return;
      }
      if (lower === "b" && onDecide) {
        event.preventDefault();
        onDecide(current, current.decision === "buy" ? null : "buy");
      } else if (lower === "m" && onDecide) {
        event.preventDefault();
        onDecide(current, current.decision === "watch" ? null : "watch");
      } else if (lower === "p" && onDecide) {
        event.preventDefault();
        onDecide(current, current.decision === "pass" ? null : "pass");
      } else if (lower === "h" && onToggleHidden) {
        event.preventDefault();
        onToggleHidden(current);
      } else if (lower === "o" && current.url) {
        event.preventDefault();
        window.open(current.url, "_blank", "noopener,noreferrer");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keyboardPaused, keyboardTriage, listings, onDecide, onSelect, onToggleHidden, resolvedIndex]);

  if (isLoading) {
    return (
      <div className="table-loading">
        <RefreshCw size={20} className="spin" />
        Loading matches…
      </div>
    );
  }
  if (!listings.length) {
    return empty ?? (
      <div className="empty-state">
        <Search size={25} />
        <strong>No listings yet</strong>
        <span>Run a watch to start building its price history.</span>
      </div>
    );
  }
  return (
    <div className="listing-table-wrap" role="table" aria-label="Saved marketplace listings" ref={wrapRef}>
      <div className="listing-table listing-table--head" role="row">
        <span role="columnheader">Item</span>
        <span role="columnheader">Marketplace</span>
        <span role="columnheader">Price</span>
        <span role="columnheader">Typical</span>
        <span role="columnheader">vs typical</span>
        <span role="columnheader" title="What buying here and reselling on the same marketplace would net after buying costs and its seller fee, at your own recent sale price, a research band's probable-sale p25, or 88% of the typical">Est. net</span>
        <span role="columnheader">Age</span>
        <span role="columnheader" aria-label="Actions" />
      </div>
      {listings.map((listing) => {
        const key = listingRowKey(listing);
        return (
          <ListingRow
            key={key}
            rowKey={key}
            listing={listing}
            focused={activeKey === key}
            onSelect={onSelect}
            onToggleHidden={onToggleHidden}
            onDecide={onDecide}
          />
        );
      })}
    </div>
  );
});

type ListingRowProps = {
  rowKey: string;
  listing: Listing;
  focused: boolean;
  onSelect?: (listing: Listing) => void;
  onToggleHidden?: (listing: Listing) => void;
  onDecide?: (listing: Listing, decision: ListingDecision | null) => void;
};

const TRIAGE_OPTIONS: ReadonlyArray<{ value: ListingDecision; label: string; shortcut: string; Icon: typeof Check }> = [
  { value: "pass", label: "Pass", shortcut: "P", Icon: X },
  { value: "watch", label: "Maybe", shortcut: "M", Icon: Bell },
  { value: "buy", label: "Buy", shortcut: "B", Icon: Check },
];

// A refetch replaces every row object; rows whose fields are unchanged skip
// (their handlers then receive an equal-content object, which is harmless).
const ListingRow = memo(function ListingRow({ rowKey, listing, focused, onSelect, onToggleHidden, onDecide }: ListingRowProps) {
  const aiFiltered = Boolean(listing.aiFiltered);
  const hidden = Boolean(listing.hidden);
  const discount = discountDisplay(listing);
  const age = listingAgeLabel(listing);
  const decisionClass = listing.decision ? ` listing-row--decision-${listing.decision}` : "";
  return (
    <div
      data-row-key={rowKey}
      className={`listing-table listing-row${aiFiltered ? " listing-row--ai-filtered" : ""}${hidden ? " listing-row--hidden" : ""}${focused ? " listing-row--focused" : ""}${decisionClass}`}
      role="row"
    >
      <button
        type="button"
        className="listing-item listing-item--button"
        onClick={() => onSelect?.(listing)}
        disabled={!onSelect}
        aria-label={`View details for ${listing.title}`}
      >
        <ListingThumbnail listing={listing} />
        <div>
          <strong>{listing.title}</strong>
          <span className="listing-item-meta">
            <span>{listing.subtitle || listing.watch}</span>
            <ListingChips listing={listing} />
          </span>
        </div>
      </button>
      <div className="marketplace-cell" role="cell">
        <i style={{ background: marketplaceColors[listing.marketplace] }} />
        {listing.marketplace}
      </div>
      <div className="price-cell listing-price-cell" role="cell">
        <strong>{formatPln(listing.price)}</strong>
        {listing.priceNegotiable === true ? (
          <span className="negotiability-state negotiability-state--yes" title="Seller marked this price as negotiable">
            Negotiable
          </span>
        ) : null}
      </div>
      <span className="typical-cell" role="cell">
        {listing.typical === null ? "Learning" : formatPln(listing.typical)}
        {listing.typicalSource === "reference-band" ? <sup title="From the watch's research series while its own typical is learning">*</sup> : null}
      </span>
      <strong className={`discount-cell discount-cell--${discount.tone}`} role="cell" title={dealTierLabel(listing)}>
        {discount.text}
      </strong>
      <NetCell listing={listing} />
      <span className={`age-cell${age.old ? " age-cell--old" : ""}`} role="cell" title={age.detail}>{age.label}</span>
      <div className="row-actions" role="cell">
        {onDecide ? (
          <div className="row-triage" role="group" aria-label={`Triage ${listing.title}`}>
            {TRIAGE_OPTIONS.map(({ value, label, shortcut, Icon }) => {
              const active = listing.decision === value;
              return (
                <button
                  key={value}
                  type="button"
                  className={`row-triage-btn row-triage-btn--${value}${active ? " row-triage-btn--active" : ""}`}
                  aria-pressed={active}
                  title={`${label} (${shortcut})${active ? " — click to clear" : ""}`}
                  onClick={() => onDecide(listing, active ? null : value)}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        {onToggleHidden ? (
          <button
            type="button"
            className="icon-button row-action row-action--hide"
            onClick={() => onToggleHidden(listing)}
            aria-label={hidden ? `Unhide ${listing.title}` : `Hide ${listing.title}`}
            title={hidden ? "Unhide listing (H)" : "Hide listing from the overview and alerts (H)"}
          >
            {hidden ? <Eye size={17} /> : <EyeOff size={17} />}
          </button>
        ) : null}
        <a
          href={listing.url}
          target="_blank"
          rel="noopener noreferrer"
          className="external-link"
          aria-label={`Open ${listing.title}`}
          title="Open listing (O)"
        >
          <ExternalLink size={17} />
        </a>
      </div>
    </div>
  );
}, (previous: ListingRowProps, next: ListingRowProps) =>
  previous.focused === next.focused
  && previous.onSelect === next.onSelect
  && previous.onToggleHidden === next.onToggleHidden
  && previous.onDecide === next.onDecide
  && sameListingFields(previous.listing, next.listing));

/** Estimated net at the resale basis; an estimate, so it stays muted when unknown. */
function NetCell({ listing }: { listing: Listing }) {
  const net = listing.estimatedNet ?? null;
  if (net === null || (listing.typical === null && !listing.resaleBasis)) return <span className="net-cell net-cell--empty" role="cell">—</span>;
  const fromPcparts = listing.resaleBasis?.source === "pcparts-market";
  return (
    <span
      className={`net-cell ${net >= 0 ? "result-positive" : "result-negative"}`}
      role="cell"
      title={listing.resaleBasis
        ? `If resold at ${formatPln(listing.resaleBasis.resalePrice)} (${listing.resaleBasis.label}) on ${listing.marketplace}, after ${formatPln(listing.resaleBasis.buyCosts)} buying costs and its seller fee. An estimate, not a sale.`
        : `If resold at the typical ${formatPln(listing.typical)} on ${listing.marketplace}, after its seller fee. An estimate from asking prices, not sales.`}
    >
      {net >= 0 ? "+" : "−"}{Math.abs(net).toLocaleString("pl-PL")} zł{fromPcparts ? <sup>*</sup> : null}
    </span>
  );
}

/**
 * At most two short chips after the subtitle: the triage decision first, then
 * the state or signal that matters most. A copy elsewhere that asks less
 * ranks right after the target; a plain "Also on OLX" ranks after Hidden and
 * Filtered by AI. Age has its own column.
 */
export function ListingChips({ listing }: { listing: Listing }) {
  const chips: ReactNode[] = [];
  if (listing.decision) chips.push(<em key="decision" className={`decision-chip decision-chip--${listing.decision}`}>{decisionLabels[listing.decision]}</em>);
  if (listing.targetHit) chips.push(<em key="target" className="decision-chip decision-chip--target" title="At or below the watch's target price">Target</em>);
  const crossPost = crossPostChip(listing);
  const crossPostElement = crossPost ? <em key="cross-post" className={`decision-chip decision-chip--cross-post${crossPost.cheaper ? " decision-chip--cross-post-cheaper" : ""}`} title={crossPost.detail}>{crossPost.text}</em> : null;
  if (crossPost?.cheaper) chips.push(crossPostElement);
  if (listing.hidden) chips.push(<em key="hidden" className="decision-chip decision-chip--hidden" title="Manually hidden from the overview and alerts"><EyeOff size={11} />Hidden</em>);
  if (listing.aiFiltered) chips.push(<em key="ai" className="decision-chip decision-chip--ai-filtered" title="Hidden by AI relevance filtering">Filtered by AI</em>);
  if (crossPost && !crossPost.cheaper) chips.push(crossPostElement);
  if (listing.variantLabel) chips.push(<em key="variant" className="decision-chip decision-chip--variant" title={`Scored against the “${listing.variantLabel}” model typical, not the watch-wide blend${listing.variantSource === "jev" ? " · placed by AI" : listing.variantSource === "manual" ? " · set manually" : ""}`}>{listing.variantLabel}</em>);
  if (listing.sellerType === "business") chips.push(<em key="business" className="decision-chip decision-chip--business" title="The marketplace marks this seller as a business account">Business</em>);
  if (listing.promoted) chips.push(<em key="promoted" className="decision-chip decision-chip--promoted" title="Paid placement or highlight">Promoted</em>);
  if (!chips.length) return null;
  const extra = chips.length - 2;
  return <>{chips.slice(0, 2)}{extra > 0 ? <em className="decision-chip decision-chip--more">+{extra}</em> : null}</>;
}
