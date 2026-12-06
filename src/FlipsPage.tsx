import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, BarChart3, Check, Download, ExternalLink, ImagePlus, Link2, LoaderCircle, Megaphone, MoreHorizontal, Pencil, Plus, RotateCcw, Send, Sparkles, Trash2, Wallet, X } from "lucide-react";
import { api, forgetInFlightGets } from "./api";
import { subscribe, subscribeStatus } from "./events";
import {
  DAC7_THRESHOLD,
  DEFAULT_FEE_PRESETS,
  BUY_COST_NOTES,
  FEE_PRESET_NOTES,
  FLIP_CHANNELS,
  LISTING_CHANNELS,
  LISTING_CONDITIONS,
  LISTING_CONDITION_LABELS,
  NO_DELIVERY,
  PARCEL_SIZES,
  UNREGISTERED_QUARTERLY_LIMITS,
  buyCost,
  readyToListGaps,
  readyToListMessage,
  suggestedListingPrice,
  flipCost,
  flipNet,
  quarterOf,
  roundToNines,
  saleFee,
  salesRecord,
  salesRecordCsv,
  type FeePreset,
  type FeePresets,
  type FlipChannel,
  type FlipListing,
  type ListingChannel,
  type ListingChannelStatus,
  type ListingCondition,
  type ParcelSize,
} from "./profit";
import { projectFlipFromMarket, suggestedResaleFromMarket } from "./pcpartsPricing";
import { dayMonth, dayMonthYear, formatDate } from "./format";
import { share, signed } from "./charts/format";
import { formatSignedPln } from "./flipStats";

const LazyFlipStatsPanel = lazy(() => import("./FlipStatsPanel").then((m) => ({ default: m.FlipStatsPanel })));
import type { ExternalPriceFigure, Flip, FlipImport, FlipOpportunity, FlipPhoto, ResaleListingDraft, Watch } from "./types";
import { PageHeader } from "./ui";

type ToastType = "success" | "error" | "info";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong";

export const formatZl = (value: number) =>
  `${value.toLocaleString("pl-PL", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })} zł`;

/** Today as the operator's calendar date. */
export const todayDate = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

const toAmount = (raw: string) => {
  if (raw.trim() === "") return 0;
  const value = Number(raw.replace(",", "."));
  return Number.isFinite(value) && value >= 0 ? value : NaN;
};

/** "14 wrz" this year, "14 wrz 2025" otherwise; ledger dates are calendar days. */
const formatDay = (day: string) => {
  const date = new Date(`${day}T12:00:00`);
  return formatDate(date.getFullYear() === new Date().getFullYear() ? dayMonth : dayMonthYear, date);
};

function RowMenu({ label, items }: { label: string; items: Array<{ label: string; icon: React.ReactNode; danger?: boolean; onSelect: () => void }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="menu-anchor">
      <button className="icon-button" aria-label={label} title="More actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <MoreHorizontal size={17} />
      </button>
      {open ? (
        <div className="action-menu" role="menu">
          {items.map((item) => (
            <button key={item.label} role="menuitem" className={item.danger ? "danger-action" : undefined} onClick={() => { setOpen(false); item.onSelect(); }}>
              {item.icon}{item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ChannelToggles({ value, onChange, exclude = [] }: { value: FlipChannel[]; onChange: (next: FlipChannel[]) => void; exclude?: FlipChannel[] }) {
  return (
    <div className="source-options">
      {FLIP_CHANNELS.filter((channel) => !exclude.includes(channel)).map((channel) => (
        <button
          key={channel}
          type="button"
          className={`source-option ${value.includes(channel) ? "source-option--selected" : ""}`}
          aria-pressed={value.includes(channel)}
          onClick={() => onChange(value.includes(channel) ? value.filter((item) => item !== channel) : [...value, channel])}
        >
          {channel}
          {value.includes(channel) ? <Check size={15} /> : null}
        </button>
      ))}
    </div>
  );
}

function Modal({ title, kicker, onClose, busy, children, footer }: { title: string; kicker?: string; onClose: () => void; busy: boolean; children: React.ReactNode; footer: React.ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby="flip-dialog-title">
        <div className="modal-header">
          <div>{kicker ? <span className="modal-kicker">{kicker}</span> : null}<h2 id="flip-dialog-title">{title}</h2></div>
          <button className="icon-button" disabled={busy} onClick={onClose} aria-label="Close"><X size={20} /></button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-footer">{footer}</div>
      </section>
    </div>
  );
}

/** Prefill for adding a flip directly from a flip opportunity row. */
interface NewFlipPreset {
  title: string;
  buyChannel: FlipChannel;
  buyPrice: number;
  buyCosts?: number;
  listingKey?: string | null;
  watchId?: string | null;
  marketReference?: ExternalPriceFigure | null;
}

/**
 * Debounced lookup against the local OLX PC-parts database. Gracefully returns
 * null when pcparts is not configured or the title matches no PC part.
 */
function useExternalMarketReference(
  title: string,
  listingKey: string | null | undefined,
  price: number | undefined,
  initial: ExternalPriceFigure | null | undefined,
): ExternalPriceFigure | null {
  const [reference, setReference] = useState<ExternalPriceFigure | null>(initial ?? null);
  const trimmed = title.trim();
  const olxKey = listingKey && listingKey.toUpperCase().startsWith("OLX:") ? listingKey : undefined;

  useEffect(() => {
    if (trimmed.length < 3 && !olxKey) {
      setReference(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .externalPrice({ key: olxKey, q: trimmed || undefined, price }, controller.signal)
        .then((res) => {
          if (active) setReference(res.configured ? res.external : null);
        })
        .catch(() => {
          if (active) setReference(null);
        });
    }, 280);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, olxKey, price]);

  return reference;
}

function FlipMarketRefCard({
  reference,
  buyPrice,
  buyCosts,
  feePreset,
  compact = false,
  onPickPrice,
}: {
  reference: ExternalPriceFigure | null;
  buyPrice?: number | null;
  buyCosts?: number;
  feePreset?: FeePreset;
  compact?: boolean;
  onPickPrice?: (price: number) => void;
}) {
  const suggested = suggestedResaleFromMarket(reference);
  if (!reference || !suggested) return null;
  const medianLabel = reference.typicalSource === "probable-sale-band" ? "Probable-sale median" : "Median asking";
  const projection =
    typeof buyPrice === "number" && Number.isFinite(buyPrice) && buyPrice > 0 && feePreset
      ? projectFlipFromMarket({
          buyPrice,
          buyCosts: typeof buyCosts === "number" && Number.isFinite(buyCosts) ? buyCosts : 0,
          preset: feePreset,
          marketReference: reference,
        })
      : null;

  return (
    <div className={`flip-market-card${compact ? " flip-market-card--compact" : ""}`} aria-label="OLX PC-parts market reference">
      <div className="flip-market-card-head">
        <div>
          <BarChart3 size={14} aria-hidden="true" />
          <span className="search-market-badge">OLX PC-parts</span>
          <strong>{reference.name}</strong>
        </div>
        {reference.url ? (
          <a href={reference.url} target="_blank" rel="noopener noreferrer" className="flip-market-link">
            PC parts <ExternalLink size={11} aria-hidden="true" />
          </a>
        ) : null}
      </div>
      <div className="flip-market-card-stats">
        <span>{medianLabel} <strong>{formatZl(suggested.medianPrice)}</strong></span>
        {suggested.p25Price !== null && suggested.p75Price !== null ? (
          <span>p25–p75 <strong>{suggested.p25Price.toLocaleString("pl-PL")}–{formatZl(suggested.p75Price)}</strong></span>
        ) : null}
        <span>{suggested.samples} {reference.typicalSource === "probable-sale-band" ? "probable sales" : "listings"}</span>
        <span title={suggested.basisLabel}>Est. resale <strong>{formatZl(suggested.resalePrice)}</strong></span>
        {projection ? (
          <span>
            Est. net{" "}
            <strong className={projection.net >= 0 ? "result-positive" : "result-negative"}>
              {projection.net >= 0 ? "+" : "−"}{formatZl(Math.abs(projection.net))}
            </strong>
            {projection.marginPercent !== null ? ` (${projection.marginPercent}% margin)` : ""}
          </span>
        ) : null}
      </div>
      {onPickPrice ? (
        <div className="flip-market-card-actions">
          <span className="field-hint-inline">Fill target price:</span>
          <button type="button" className="outline-button flip-market-chip" onClick={() => onPickPrice(suggested.resalePrice)}>
            Est. resale {formatZl(suggested.resalePrice)}
          </button>
          {suggested.p25Price !== null && suggested.p25Price !== suggested.resalePrice ? (
            <button type="button" className="outline-button flip-market-chip" onClick={() => onPickPrice(suggested.p25Price!)}>
              p25 {formatZl(suggested.p25Price)}
            </button>
          ) : null}
          {suggested.medianPrice !== suggested.resalePrice ? (
            <button type="button" className="outline-button flip-market-chip" onClick={() => onPickPrice(suggested.medianPrice)}>
              Median {formatZl(suggested.medianPrice)}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FlipDialog({
  flip,
  preset,
  feePresets,
  onClose,
  onSaved,
}: {
  flip: Flip | null;
  preset?: NewFlipPreset | null;
  feePresets: FeePresets;
  onClose: () => void;
  onSaved: (flip: Flip) => void;
}) {
  const [title, setTitle] = useState(flip?.title ?? preset?.title ?? "");
  const [boughtOn, setBoughtOn] = useState(flip?.boughtOn ?? todayDate());
  const [buyChannel, setBuyChannel] = useState<FlipChannel>(flip?.buyChannel ?? preset?.buyChannel ?? "OLX");
  const [buyPrice, setBuyPrice] = useState(
    flip ? String(flip.buyPrice) : preset?.buyPrice !== undefined ? String(preset.buyPrice) : "",
  );
  const [buyCosts, setBuyCosts] = useState(
    flip && flip.buyCosts ? String(flip.buyCosts) : preset?.buyCosts ? String(preset.buyCosts) : "",
  );
  const [listedOn, setListedOn] = useState<FlipChannel[]>(flip?.listedOn ?? []);
  const [note, setNote] = useState(flip?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Prefilling a new flip from an offer link or a purchase screenshot.
  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState<"url" | "screenshot" | null>(null);
  const [imported, setImported] = useState<FlipImport | null>(null);
  const price = toAmount(buyPrice);
  const costs = toAmount(buyCosts);
  const valid = Boolean(title.trim() && boughtOn && buyPrice.trim() && Number.isFinite(price) && Number.isFinite(costs));
  const marketRef = useExternalMarketReference(
    title,
    flip?.listingKey ?? imported?.listingKey ?? preset?.listingKey ?? null,
    Number.isFinite(price) && price > 0 ? price : undefined,
    flip?.marketReference ?? preset?.marketReference ?? null,
  );
  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const body = { title: title.trim(), boughtOn, buyChannel, buyPrice: price, buyCosts: costs, listedOn, note: note.trim() };
      const result = flip
        ? await api.updateFlip(flip.id, body)
        : await api.createFlip({
            ...body,
            listingKey: imported?.listingKey ?? preset?.listingKey ?? null,
            watchId: imported?.watchId ?? preset?.watchId ?? null,
          });
      onSaved(result.flip);
    } catch (saveError) {
      setError(errorMessage(saveError));
      setBusy(false);
    }
  };
  const applyImport = (result: FlipImport) => {
    setImported(result);
    if (result.title) setTitle(result.title);
    setBuyChannel(result.buyChannel);
    setBuyPrice(result.buyPrice === null ? "" : String(result.buyPrice));
    setBuyCosts(result.buyCosts ? String(result.buyCosts) : "");
    if (result.boughtOn) setBoughtOn(result.boughtOn);
    // A listing Scout does not track stays reachable through the note.
    if (result.url && !result.listingKey) setNote((current) => current.includes(result.url!) ? current : [current.trim(), result.url].filter(Boolean).join("\n"));
  };
  const runImport = async (kind: "url" | "screenshot", read: () => Promise<{ import: FlipImport }>) => {
    setImporting(kind);
    setError(null);
    try {
      applyImport((await read()).import);
    } catch (importError) {
      setError(errorMessage(importError));
    } finally {
      setImporting(null);
    }
  };
  const importFromUrl = () => {
    if (importUrl.trim() && !importing) void runImport("url", () => api.importFlipFromUrl(importUrl.trim()));
  };
  const importScreenshot = (file: File | null | undefined) => {
    if (file && !importing) void runImport("screenshot", async () => api.importFlipFromScreenshot(await prepareForUpload(file)));
  };
  const importScreenshotRef = useRef(importScreenshot);
  importScreenshotRef.current = importScreenshot;
  // A pasted image anywhere in the new-flip dialog is read as a screenshot.
  useEffect(() => {
    if (flip) return;
    const onPaste = (event: ClipboardEvent) => {
      const image = [...(event.clipboardData?.files ?? [])].find((file) => file.type.startsWith("image/"));
      if (!image) return;
      event.preventDefault();
      importScreenshotRef.current(image);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [flip]);
  const importSource = imported ? ({
    scout: `Filled from the ${imported.buyChannel} listing Scout tracks.`,
    page: `Filled from the ${imported.buyChannel} offer page.`,
    screenshot: "Filled from the screenshot by AI.",
  })[imported.method] : null;
  return (
    <Modal
      title={flip ? "Edit flip" : "Add a flip"}
      onClose={onClose}
      busy={busy || Boolean(importing)}
      footer={<><button className="outline-button" disabled={busy} onClick={onClose}>Cancel</button><button className="primary-button" disabled={!valid || busy} onClick={() => void save()}>{busy ? <LoaderCircle size={17} className="spin" /> : <Check size={17} />}{flip ? "Save flip" : "Add flip"}</button></>}
    >
      {flip ? null : (
        <div className="flip-import">
          <span className="flip-import-label">Import from the offer</span>
          <div className="flip-import-row">
            <input
              autoFocus
              type="url"
              value={importUrl}
              disabled={Boolean(importing)}
              onChange={(event) => setImportUrl(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); importFromUrl(); } }}
              placeholder="Paste an OLX, Allegro Lokalnie or Vinted link"
              aria-label="Offer link"
            />
            <button className="outline-button" disabled={!importUrl.trim() || Boolean(importing)} onClick={importFromUrl}>
              {importing === "url" ? <LoaderCircle size={16} className="spin" /> : <Link2 size={16} />}Import
            </button>
            <label className={`outline-button flip-import-file${importing ? " is-disabled" : ""}`}>
              {importing === "screenshot" ? <LoaderCircle size={16} className="spin" /> : <ImagePlus size={16} />}Screenshot
              <input type="file" accept="image/jpeg,image/png,image/webp" disabled={Boolean(importing)} onChange={(event) => { importScreenshot(event.target.files?.[0]); event.target.value = ""; }} />
            </label>
          </div>
          {imported ? (
            <div className="field-hint" role="status">
              {importSource} Check the fields before saving.
              {imported.warnings.map((warning) => <div key={warning} className="flip-import-warning"><AlertTriangle size={12} />{warning}</div>)}
            </div>
          ) : (
            <small className="field-hint">Or paste a screenshot of the order or checkout here (Ctrl+V). Screenshots are read by AI and not stored.</small>
          )}
        </div>
      )}
      <label className="field-label">Item<input autoFocus={Boolean(flip)} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="e.g. Gigabyte RTX 3070 Eagle" /></label>
      <div className="field-row">
        <label className="field-label">Bought on<input type="date" value={boughtOn} onChange={(event) => setBoughtOn(event.target.value)} /></label>
        <label className="field-label">Bought from<select value={buyChannel} onChange={(event) => setBuyChannel(event.target.value as FlipChannel)}>{FLIP_CHANNELS.map((channel) => <option key={channel}>{channel}</option>)}</select></label>
      </div>
      <div className="field-row">
        <label className="field-label">Price paid (zł)<input inputMode="decimal" value={buyPrice} onChange={(event) => setBuyPrice(event.target.value)} placeholder="0" /></label>
        <label className="field-label" title="Shipping in, buyer fees, repairs">Extra costs (zł)<input inputMode="decimal" value={buyCosts} onChange={(event) => setBuyCosts(event.target.value)} placeholder="0" /></label>
      </div>
      <FlipMarketRefCard
        reference={marketRef}
        buyPrice={Number.isFinite(price) && price > 0 ? price : null}
        buyCosts={Number.isFinite(costs) ? costs : 0}
        feePreset={feePresets[listedOn[0] ?? "OLX"]}
      />
      <div className="field-label"><span title="Used for the delist checklist when it sells">Listed for sale on</span><ChannelToggles value={listedOn} onChange={setListedOn} /></div>
      <label className="field-label">Note <span className="field-hint-inline">optional</span><textarea value={note} onChange={(event) => setNote(event.target.value)} /></label>
      {error ? <div className="form-error" role="alert"><AlertTriangle size={15} />{error}</div> : null}
    </Modal>
  );
}

function SellDialog({ flip, feePresets, onClose, onSaved }: { flip: Flip; feePresets: FeePresets; onClose: () => void; onSaved: (flip: Flip) => void }) {
  const [soldOn, setSoldOn] = useState(flip.soldOn ?? todayDate());
  const [channel, setChannel] = useState<FlipChannel>(flip.saleChannel ?? flip.listedOn[0] ?? "OLX");
  const [salePrice, setSalePrice] = useState(flip.salePrice === null ? "" : String(flip.salePrice));
  const [feeOverride, setFeeOverride] = useState(flip.saleFee === null ? "" : String(flip.saleFee));
  const [saleCosts, setSaleCosts] = useState(flip.saleCosts ? String(flip.saleCosts) : "");
  const [delisted, setDelisted] = useState<FlipChannel[]>(flip.delisted);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const price = toAmount(salePrice);
  const presetFee = Number.isFinite(price) ? saleFee(price, feePresets[channel]) : 0;
  const fee = feeOverride.trim() === "" ? presetFee : toAmount(feeOverride);
  const costs = toAmount(saleCosts);
  const valid = Boolean(soldOn && salePrice.trim() && Number.isFinite(price) && price > 0 && Number.isFinite(fee) && Number.isFinite(costs) && soldOn >= flip.boughtOn);
  const net = valid ? flipNet({ buyPrice: flip.buyPrice, buyCosts: flip.buyCosts, salePrice: price, saleFee: fee, saleCosts: costs }) : null;
  const otherListings = flip.listedOn.filter((listed) => listed !== channel);
  const marketRef = useExternalMarketReference(flip.title, flip.listingKey, flipCost(flip), flip.marketReference ?? null);
  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.updateFlip(flip.id, { soldOn, saleChannel: channel, salePrice: price, saleFee: fee, saleCosts: costs, delisted: delisted.filter((item) => otherListings.includes(item)) });
      onSaved(result.flip);
    } catch (saveError) {
      setError(errorMessage(saveError));
      setBusy(false);
    }
  };
  return (
    <Modal
      kicker={flip.title}
      title={flip.soldOn ? "Edit sale" : "Mark as sold"}
      onClose={onClose}
      busy={busy}
      footer={<><button className="outline-button" disabled={busy} onClick={onClose}>Cancel</button><button className="primary-button" disabled={!valid || busy} onClick={() => void save()}>{busy ? <LoaderCircle size={17} className="spin" /> : <Check size={17} />}Save sale</button></>}
    >
      <div className="field-row">
        <label className="field-label">Sold on<input type="date" value={soldOn} min={flip.boughtOn} onChange={(event) => setSoldOn(event.target.value)} /></label>
        <label className="field-label">Sold on platform<select value={channel} onChange={(event) => { setChannel(event.target.value as FlipChannel); setFeeOverride(""); }}>{FLIP_CHANNELS.map((option) => <option key={option}>{option}</option>)}</select></label>
      </div>
      <FlipMarketRefCard reference={marketRef} compact />
      <div className="field-row">
        <label className="field-label">Sale price <span className="field-hint-inline">what the buyer paid for the item</span><input autoFocus inputMode="decimal" value={salePrice} onChange={(event) => setSalePrice(event.target.value)} placeholder="0" /></label>
        <label className="field-label">Platform fee <span className="field-hint-inline">{feePresets[channel].percent}%{feePresets[channel].fixed ? ` + ${formatZl(feePresets[channel].fixed)}` : ""} preset</span><input inputMode="decimal" value={feeOverride} onChange={(event) => setFeeOverride(event.target.value)} placeholder={formatZl(presetFee)} /></label>
      </div>
      <label className="field-label">Your selling costs <span className="field-hint-inline">shipping you paid, packaging</span><input inputMode="decimal" value={saleCosts} onChange={(event) => setSaleCosts(event.target.value)} placeholder="0" /></label>
      {otherListings.length ? (
        <div className="field-label">
          <span>Delist everywhere else <span>so it cannot sell twice</span></span>
          <ChannelToggles value={delisted} onChange={setDelisted} exclude={FLIP_CHANNELS.filter((item) => !otherListings.includes(item))} />
          {otherListings.some((item) => !delisted.includes(item)) ? <small className="field-hint">Still listed on {otherListings.filter((item) => !delisted.includes(item)).join(", ")}. Tick each one once you have taken it down.</small> : <small className="field-hint">Taken down everywhere else.</small>}
        </div>
      ) : null}
      <div className="calculator-results">
        <div><span>Cost</span><strong>{formatZl(flipCost(flip))}</strong></div>
        <div><span>Net profit</span><strong className={net === null ? "" : net >= 0 ? "result-positive" : "result-negative"}>{net === null ? "—" : formatZl(net)}</strong></div>
      </div>
      {error ? <div className="form-error" role="alert"><AlertTriangle size={15} />{error}</div> : null}
    </Modal>
  );
}

/** The marketplaces the browser extension fills and connected agents post on. */
const LISTING_PLATFORMS = LISTING_CHANNELS;
const MAX_PHOTO_EDGE = 2000;

/**
 * Phone photos are several megabytes; the marketplaces resize them anyway.
 * Shrink to 2000 px on the long edge as WebP, keeping small WebPs and JPEGs
 * as they are. The server stores everything as WebP, converting JPEGs and
 * browsers that can't encode WebP (Safari sends JPEG).
 */
async function prepareForUpload(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(`${file.name}: this browser can't read the image. Export it as JPEG (HEIC is not supported).`);
  }
  const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && (file.type === "image/jpeg" || file.type === "image/webp") && file.size <= 4 * 1024 * 1024) {
    bitmap.close();
    return file;
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const encode = (type: string, quality: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  // A browser without a WebP encoder hands back a PNG instead; send JPEG then.
  const webp = await encode("image/webp", 0.85);
  const blob = webp?.type === "image/webp" ? webp : await encode("image/jpeg", 0.88);
  if (!blob) throw new Error(`${file.name}: could not convert the image`);
  return blob;
}

function ListingDialog({ flip, feePresets, onClose, onSaved }: { flip: Flip; feePresets: FeePresets; onClose: () => void; onSaved: (flip: Flip) => void }) {
  const draft = flip.listing;
  const [title, setTitle] = useState(draft?.title ?? flip.title);
  const [description, setDescription] = useState(draft?.description ?? "");
  const [condition, setCondition] = useState<ListingCondition | "">(draft?.condition ?? "");
  const [category, setCategory] = useState(draft?.category ?? "");
  const [delivery, setDelivery] = useState(draft?.delivery ?? NO_DELIVERY);
  // Remembered in this browser, like the search page's AI toggle.
  const [nines, setNines] = useState(() => localStorage.getItem("scout-listing-round-nines") === "1");
  const [basePrice, setBasePrice] = useState(draft?.basePrice ? String(draft.basePrice) : "");
  const [prices, setPrices] = useState<Record<string, string>>(() => Object.fromEntries(LISTING_PLATFORMS.map((channel) => [channel, draft?.prices[channel] ? String(draft.prices[channel]) : ""])));
  const [photos, setPhotos] = useState<FlipPhoto[]>(flip.photos);
  const [uploading, setUploading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const marketRef = useExternalMarketReference(title, flip.listingKey, flipCost(flip), flip.marketReference ?? null);
  const base = toAmount(basePrice);
  const suggestion = (channel: FlipChannel) => {
    const suggested = Number.isFinite(base) && base > 0 ? suggestedListingPrice(base, feePresets[channel]) : null;
    return suggested && nines ? roundToNines(suggested) : suggested;
  };
  const priceFor = (channel: FlipChannel) => {
    const entered = prices[channel]?.trim() ? toAmount(prices[channel]) : null;
    if (entered !== null && Number.isFinite(entered) && entered > 0) return nines ? roundToNines(entered) : entered;
    return suggestion(channel);
  };
  const valid = Boolean(title.trim()) && (basePrice.trim() === "" || (Number.isFinite(base) && base > 0)) && LISTING_PLATFORMS.every((channel) => !prices[channel]?.trim() || (Number.isFinite(toAmount(prices[channel])) && toAmount(prices[channel]) > 0));

  const applyDraft = ({ draft: written, photosAdded, flip: updated }: { draft: ResaleListingDraft; photosAdded: number; flip: Flip }, replace: { title: boolean; text: boolean }) => {
    if (photosAdded) setPhotos(updated.photos);
    const photoNote = photosAdded ? ` Added ${photosAdded} photo${photosAdded === 1 ? "" : "s"} from it.` : "";
    const from = written.source ? `the original ${written.source.marketplace} listing` : "your notes";
    if (!replace.text) {
      if (photosAdded) setDraftNote(`Added ${photosAdded} photo${photosAdded === 1 ? "" : "s"} from ${from}.`);
      return;
    }
    if (replace.title && written.title) setTitle(written.title);
    if (written.description) setDescription(written.description);
    if (written.condition) setCondition((current) => current || written.condition!);
    if (written.category) setCategory((current) => current || written.category);
    setDraftNote((!written.description
      ? `${from[0].toUpperCase()}${from.slice(1)} has no description Scout could read.`
      : written.method === "ai"
        ? `Written from ${from}. Check it before saving.`
        : `Copied from ${from} because AI is not configured. Remove anything about the previous seller.`) + photoNote);
  };
  const redraft = async () => {
    setDrafting(true);
    setError(null);
    try {
      // A flip not bought through Scout is written from what is typed so far.
      const notes = flip.listingKey ? {} : { title: title.trim(), description, condition: condition || null };
      applyDraft(await api.draftFlipListing(flip.id, notes), { title: true, text: true });
    } catch (draftError) {
      setError(errorMessage(draftError));
    } finally {
      setDrafting(false);
    }
  };
  // A new listing starts from the one the flip was bought through: its text
  // when there is none yet, and its photos while the flip has none.
  useEffect(() => {
    if ((draft?.description && flip.photos.length) || !flip.listingKey) return;
    let active = true;
    setDrafting(true);
    api.draftFlipListing(flip.id)
      .then((result) => { if (active) applyDraft(result, { title: !draft?.description && title === flip.title, text: !draft?.description }); })
      .catch((draftError) => { if (active) setDraftNote(`Could not draft from the original listing: ${errorMessage(draftError)}`); })
      .finally(() => { if (active) setDrafting(false); });
    return () => { active = false; };
  }, []);

  const addPhotos = async (files: FileList | null) => {
    if (!files?.length) return;
    setError(null);
    try {
      for (const [index, file] of [...files].entries()) {
        setUploading(`Uploading ${index + 1} of ${files.length}…`);
        const result = await api.uploadFlipPhoto(flip.id, await prepareForUpload(file));
        setPhotos((current) => [...current, result.photo]);
      }
    } catch (uploadError) {
      setError(errorMessage(uploadError));
    } finally {
      setUploading(null);
    }
  };
  const move = async (index: number, offset: number) => {
    const next = [...photos];
    const [photo] = next.splice(index, 1);
    next.splice(index + offset, 0, photo);
    setPhotos(next);
    try { await api.orderFlipPhotos(flip.id, next.map((item) => item.id)); } catch (orderError) { setError(errorMessage(orderError)); setPhotos(photos); }
  };
  const removePhoto = async (photo: FlipPhoto) => {
    try { await api.deleteFlipPhoto(photo.id); setPhotos((current) => current.filter((item) => item.id !== photo.id)); } catch (deleteError) { setError(errorMessage(deleteError)); }
  };
  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    const listing: FlipListing = {
      title: title.trim(),
      description,
      condition: condition || null,
      ...(category.trim() ? { category: category.trim() } : {}),
      delivery,
      basePrice: Number.isFinite(base) && base > 0 ? base : null,
      prices: Object.fromEntries(LISTING_PLATFORMS.flatMap((channel) => { const price = priceFor(channel); return price ? [[channel, price]] : []; })),
    };
    try {
      const result = await api.saveFlipListing(flip.id, listing);
      onSaved({ ...result.flip, photos });
    } catch (saveError) {
      setError(errorMessage(saveError));
      setBusy(false);
    }
  };
  return (
    <Modal
      kicker={flip.title}
      title="Listing"
      onClose={onClose}
      busy={busy || Boolean(uploading)}
      footer={<><button className="outline-button" disabled={busy} onClick={onClose}>Close</button><button className="primary-button" disabled={!valid || busy || drafting || Boolean(uploading)} onClick={() => void save()}>{busy ? <LoaderCircle size={17} className="spin" /> : <Check size={17} />}Save listing</button></>}
    >
      <p className="field-hint">What the Scout browser extension fills into the OLX, Allegro Lokalnie and Vinted forms. You check each form and publish it yourself.</p>
      <label className="field-label">Title <span>{title.trim().length} characters</span><input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} /></label>
      <label className="field-label">Description <span>{description.length} characters</span><textarea rows={9} value={description} disabled={drafting} onChange={(event) => setDescription(event.target.value)} maxLength={9000} placeholder={drafting ? "Writing a description…" : "Model, condition, what's included, tested how"} /></label>
      <div className="listing-draft-row">
        <button type="button" className="panel-link" disabled={drafting || (!flip.listingKey && !title.trim())} onClick={() => void redraft()} title={flip.listingKey ? undefined : "Uses the title, the description so far and the flip's note"}>{drafting ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}{drafting ? "Writing…" : flip.listingKey ? "Rewrite from the original listing" : "Write with AI from these notes"}</button>
        {draftNote ? <small className="field-hint">{draftNote}</small> : null}
      </div>
      <label className="field-label">Category<input value={category} onChange={(event) => setCategory(event.target.value)} maxLength={80} placeholder="Kind of item, e.g. Słuchawki; the extension picks the closest category" /></label>
      <FlipMarketRefCard
        reference={marketRef}
        buyPrice={flip.buyPrice}
        buyCosts={flip.buyCosts}
        feePreset={feePresets.OLX}
        onPickPrice={(picked) => setBasePrice(String(picked))}
      />
      <div className="field-row">
        <label className="field-label">Condition<select value={condition} onChange={(event) => setCondition(event.target.value as ListingCondition | "")}><option value="">Set on each site</option>{LISTING_CONDITIONS.map((option) => <option key={option} value={option}>{LISTING_CONDITION_LABELS[option].label}</option>)}</select></label>
        <label className="field-label">You want to receive <span>before fees, PLN</span><input inputMode="decimal" value={basePrice} onChange={(event) => setBasePrice(event.target.value)} placeholder="e.g. 1450" /></label>
      </div>
      <div className="field-label">
        <span>Asking price per platform <span>empty = suggested from your fee presets</span></span>
        <div className="listing-prices">
          {LISTING_PLATFORMS.map((channel) => {
            const price = priceFor(channel);
            const fee = price ? saleFee(price, feePresets[channel]) : 0;
            return (
              <label key={channel}>
                <strong>{channel}</strong>
                <input inputMode="decimal" aria-label={`${channel} asking price`} value={prices[channel]} placeholder={suggestion(channel) ? String(suggestion(channel)) : "—"} onChange={(event) => setPrices((current) => ({ ...current, [channel]: event.target.value }))} />
                <small>{!price ? "set a price" : nines && prices[channel]?.trim() && price !== toAmount(prices[channel])
                  ? `Lists at ${formatZl(price)}${fee ? `, ${formatZl(price - fee)} after fee` : ", no fee"}`
                  : `${formatZl(price - fee)} after ${fee ? formatZl(fee) + " fee" : "no fee"}`}</small>
              </label>
            );
          })}
        </div>
      </div>
      <div className="field-label">
        <span>Delivery <span>OLX and Allegro Lokalnie need shipping or pickup; Vinted needs the parcel size</span></span>
        <div className="listing-delivery">
          <label className="check-option"><input type="checkbox" checked={delivery.shipping} onChange={(event) => setDelivery((current) => ({ ...current, shipping: event.target.checked }))} /><span><strong>Shipping</strong></span></label>
          <label className="check-option"><input type="checkbox" checked={delivery.pickup} onChange={(event) => setDelivery((current) => ({ ...current, pickup: event.target.checked }))} /><span><strong>Pickup in person</strong></span></label>
          <label className="field-label">Vinted parcel size<select value={delivery.parcelSize ?? ""} onChange={(event) => setDelivery((current) => ({ ...current, parcelSize: (event.target.value || null) as ParcelSize | null }))}><option value="">Not set</option>{PARCEL_SIZES.map((size) => <option key={size} value={size}>{PARCEL_SIZE_LABELS[size]}</option>)}</select></label>
        </div>
      </div>
      <label className="check-option check-option--inline listing-nines" title="1450 becomes 1449,99 and 1525 becomes 1529,99; prices under 5 zł stay as they are">
        <input type="checkbox" checked={nines} onChange={(event) => { setNines(event.target.checked); localStorage.setItem("scout-listing-round-nines", event.target.checked ? "1" : "0"); }} />
        <span><strong>End prices in …9,99</strong><small>Rounds each asking price to the nearest one, like 1449,99 or 1529,99</small></span>
      </label>
      <div className="field-label">
        <span>Photos <span>{photos.length} of 20 · first one is the cover</span></span>
        <div className="listing-photos">
          {photos.map((photo, index) => (
            <figure key={photo.id}>
              <img src={api.flipPhotoUrl(photo.id)} alt={`Photo ${index + 1}`} loading="lazy" />
              <figcaption>
                <button type="button" className="icon-button" aria-label="Move earlier" disabled={index === 0} onClick={() => void move(index, -1)}><ArrowLeft size={14} /></button>
                <button type="button" className="icon-button" aria-label="Delete photo" onClick={() => void removePhoto(photo)}><Trash2 size={14} /></button>
                <button type="button" className="icon-button" aria-label="Move later" disabled={index === photos.length - 1} onClick={() => void move(index, 1)}><ArrowRight size={14} /></button>
              </figcaption>
            </figure>
          ))}
          {photos.length < 20 ? (
            <label className="listing-photo-add">
              {uploading ? <LoaderCircle size={18} className="spin" /> : <ImagePlus size={18} />}
              <span>{uploading ?? "Add photos"}</span>
              <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={Boolean(uploading)} onChange={(event) => { void addPhotos(event.target.files); event.target.value = ""; }} />
            </label>
          ) : null}
        </div>
        <small className="field-hint">Photos are resized to at most 2000 px and stored as WebP on your Scout server. The iOS app can add them straight from your phone.</small>
      </div>
      {error ? <div className="form-error" role="alert"><AlertTriangle size={15} />{error}</div> : null}
    </Modal>
  );
}

const PARCEL_SIZE_LABELS: Record<ParcelSize, string> = { small: "Small (fits a shoebox)", medium: "Medium (a larger box)", large: "Large (a moving box)" };

export const LISTING_STATUS_LABELS: Record<ListingChannelStatus, string> = {
  ready: "Waiting for agent",
  listed: "Listed",
  failed: "Failed",
  declined: "Declined",
};

/**
 * "Ready to list": an MCP agent posts the flip's listing draft on the picked
 * marketplaces and sends each link back.
 */
function ReadyDialog({ flip, onClose, onSaved, onEditListing }: { flip: Flip; onClose: () => void; onSaved: (flip: Flip, message: string) => void; onEditListing: () => void }) {
  const listed = flip.listingChannels.filter((item) => item.status === "listed").map((item) => item.channel);
  const [channels, setChannels] = useState<ListingChannel[]>(() => flip.readyToList
    ? flip.listingChannels.map((item) => item.channel)
    : LISTING_CHANNELS.filter((channel) => listed.includes(channel) || flip.listing?.prices[channel]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gaps = readyToListGaps(flip.listing, flip.photos.length, channels);
  const retrying = flip.listingChannels.some((item) => (item.status === "failed" || item.status === "declined") && channels.includes(item.channel));
  const run = async (action: () => Promise<{ flip: Flip }>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      onSaved((await action()).flip, message);
    } catch (saveError) {
      setError(errorMessage(saveError));
      setBusy(false);
    }
  };
  const toggle = (channel: ListingChannel) => setChannels((current) => current.includes(channel) ? current.filter((item) => item !== channel) : LISTING_CHANNELS.filter((item) => item === channel || current.includes(item)));
  return (
    <Modal
      kicker={flip.title}
      title="Ready to list"
      onClose={onClose}
      busy={busy}
      footer={<>
        {flip.readyToList ? <button className="outline-button danger-outline ready-cancel" disabled={busy} onClick={() => void run(() => api.cancelReadyToList(flip.id), `${flip.title} is no longer ready to list.`)}>Cancel listing</button> : null}
        <button className="outline-button" disabled={busy} onClick={onClose}>Close</button>
        <button className="primary-button" disabled={busy || !channels.length || gaps.length > 0} onClick={() => void run(() => api.markReadyToList(flip.id, channels), `${flip.title} is ready to list. A connected agent will pick it up over MCP.`)}>
          {busy ? <LoaderCircle size={17} className="spin" /> : <Send size={17} />}{flip.readyToList ? (retrying ? "Retry" : "Update") : "Ready to list"}
        </button>
      </>}
    >
      <p className="field-hint">A connected MCP agent reads this draft, posts the listing on each picked marketplace, and reports each link back here. Editing the listing afterwards creates a new revision so the agent checks in again.</p>
      <div className="field-label">
        <span>List on</span>
        <div className="source-options">
          {LISTING_CHANNELS.map((channel) => (
            <button
              key={channel}
              type="button"
              className={`source-option ${channels.includes(channel) ? "source-option--selected" : ""}`}
              aria-pressed={channels.includes(channel)}
              disabled={busy || listed.includes(channel)}
              title={listed.includes(channel) ? "Already listed there" : undefined}
              onClick={() => toggle(channel)}
            >
              {channel}
              {channels.includes(channel) ? <Check size={15} /> : null}
            </button>
          ))}
        </div>
      </div>
      {channels.length && gaps.length ? (
        <div className="form-error" role="status">
          <AlertTriangle size={15} />{readyToListMessage(gaps)}{" "}
          <button type="button" className="panel-link" onClick={onEditListing}>Edit listing</button>
        </div>
      ) : null}
      {flip.listingChannels.length ? (
        <ul className="ready-channels" aria-label="Posting status">
          {flip.listingChannels.map((item) => (
            <li key={item.channel}>
              <strong>{item.channel}</strong>
              <span className={`status-pill ${item.status === "failed" ? "status-pill--degraded" : item.status === "ready" ? "status-pill--idle" : item.status === "declined" ? "status-pill--warning" : ""}`}><i />{LISTING_STATUS_LABELS[item.status]}</span>
              {item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer" className="panel-link">Open listing <ExternalLink size={13} /></a> : null}
              {item.error ? <small>{item.error}</small> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {flip.listingChannels.some((item) => item.status === "failed" || item.status === "declined") ? <small className="field-hint">Retry queues failed and declined marketplaces for your agent again.</small> : null}
      {error ? <div className="form-error" role="alert"><AlertTriangle size={15} />{error}</div> : null}
    </Modal>
  );
}

function FeePresetsPanel({ presets, onSaved, onToast }: { presets: FeePresets; onSaved: (presets: FeePresets) => void; onToast: (message: string, type?: ToastType) => void }) {
  type Draft = { percent: string; fixed: string; buyPercent: string; buyFixed: string; buyMax: string };
  const toDraft = (source: FeePresets) => Object.fromEntries(FLIP_CHANNELS.map((channel) => [channel, {
    percent: String(source[channel].percent),
    fixed: String(source[channel].fixed),
    buyPercent: String(source[channel].buyPercent ?? 0),
    buyFixed: String(source[channel].buyFixed ?? 0),
    buyMax: source[channel].buyMax == null ? "" : String(source[channel].buyMax),
  }])) as Record<FlipChannel, Draft>;
  const [draft, setDraft] = useState(() => toDraft(presets));
  useEffect(() => { setDraft(toDraft(presets)); }, [presets]);
  const [busy, setBusy] = useState(false);
  const parsed = FLIP_CHANNELS.map((channel) => [channel, { percent: toAmount(draft[channel].percent), fixed: toAmount(draft[channel].fixed), buyPercent: toAmount(draft[channel].buyPercent), buyFixed: toAmount(draft[channel].buyFixed), buyMax: draft[channel].buyMax.trim() === "" ? null : toAmount(draft[channel].buyMax) }] as const);
  const valid = parsed.every(([, preset]) => [preset.percent, preset.buyPercent].every((value) => Number.isFinite(value) && value <= 50) && [preset.fixed, preset.buyFixed, preset.buyMax ?? 0].every((value) => Number.isFinite(value) && value <= 1000));
  const edit = (channel: FlipChannel, field: keyof Draft, value: string) => setDraft((current) => ({ ...current, [channel]: { ...current[channel], [field]: value } }));
  const save = async () => {
    setBusy(true);
    try {
      const result = await api.saveFeePresets(Object.fromEntries(parsed) as FeePresets);
      onSaved(result.feePresets);
      onToast("Fee presets saved. Recorded sales keep the fee they were saved with.");
    } catch (saveError) {
      onToast(errorMessage(saveError), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="flips-panel flips-section">
      <summary>Fee presets</summary>
      <p className="field-hint">Seller fees prefill the platform fee when you record a sale. Seller fees and buying costs (shipping and buyer protection when you buy shipped) go into every estimated net. Private-seller rates as of September 2026; check them against your own account.</p>
      <div className="fee-preset-grid">
        {FLIP_CHANNELS.map((channel) => (
          <div className="fee-preset-row" key={channel}>
            <strong>{channel}</strong>
            <label>%<input inputMode="decimal" aria-label={`${channel} fee percent`} value={draft[channel].percent} onChange={(event) => edit(channel, "percent", event.target.value)} /></label>
            <label>+ zł<input inputMode="decimal" aria-label={`${channel} fixed fee`} value={draft[channel].fixed} onChange={(event) => edit(channel, "fixed", event.target.value)} /></label>
            <span className="fee-preset-gap" />
            <small>{FEE_PRESET_NOTES[channel]}</small>
            <span className="fee-preset-buy">Buying</span>
            <label>%<input inputMode="decimal" aria-label={`${channel} buying cost percent`} value={draft[channel].buyPercent} onChange={(event) => edit(channel, "buyPercent", event.target.value)} /></label>
            <label>+ zł<input inputMode="decimal" aria-label={`${channel} fixed buying cost`} value={draft[channel].buyFixed} onChange={(event) => edit(channel, "buyFixed", event.target.value)} /></label>
            <label>max zł<input inputMode="decimal" placeholder="none" aria-label={`${channel} buying cost cap`} value={draft[channel].buyMax} onChange={(event) => edit(channel, "buyMax", event.target.value)} /></label>
            <small>{BUY_COST_NOTES[channel]}</small>
          </div>
        ))}
      </div>
      <button className="outline-button" disabled={!valid || busy} onClick={() => void save()}>{busy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}Save presets</button>
    </details>
  );
}

export default function FlipsPage({ onToast, watches = [] }: { onToast: (message: string, type?: ToastType) => void; watches?: Watch[] }) {
  const [flips, setFlips] = useState<Flip[]>([]);
  const [opportunities, setOpportunities] = useState<FlipOpportunity[]>([]);
  const [feePresets, setFeePresets] = useState<FeePresets | null>(null);
  const [fetchedWatches, setFetchedWatches] = useState<Watch[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [pageTab, setPageTab] = useState<"ledger" | "stats">("ledger");
  const [editing, setEditing] = useState<Flip | "new" | null>(null);
  const [newFlipPreset, setNewFlipPreset] = useState<NewFlipPreset | null>(null);
  const [selling, setSelling] = useState<Flip | null>(null);
  const [listing, setListing] = useState<Flip | null>(null);
  const [readying, setReadying] = useState<Flip | null>(null);
  const today = todayDate();
  const current = quarterOf(today);
  const [recordQuarter, setRecordQuarter] = useState(`${current.year}-Q${current.quarter}`);
  const [ledgerView, setLedgerView] = useState<"unsold" | "sold" | null>(null);

  const watchNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const watch of watches) map.set(watch.id, watch.name);
    for (const watch of fetchedWatches ?? []) map.set(watch.id, watch.name);
    return map;
  }, [watches, fetchedWatches]);

  // Resolve watch names for linked flips when opening /flips directly or for archived watches.
  useEffect(() => {
    if (fetchedWatches !== null) return;
    const needsWatchLookup = flips.some((flip) => flip.watchId && !watchNames.has(flip.watchId));
    if (!needsWatchLookup) return;
    const controller = new AbortController();
    void api.watches(true, controller.signal)
      .then((result) => setFetchedWatches(result.watches))
      .catch(() => {});
    return () => controller.abort();
  }, [flips, watchNames, fetchedWatches]);

  const loadController = useRef<AbortController | null>(null);
  const load = useCallback(async (includeOpportunities = true) => {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    try {
      const [result, oppResult] = await Promise.all([
        api.flips(controller.signal),
        includeOpportunities
          ? api.flipOpportunities(10, controller.signal).catch(() => ({ opportunities: [] as FlipOpportunity[] }))
          : Promise.resolve(null),
      ]);
      if (controller.signal.aborted) return;
      setFlips(result.flips);
      setFeePresets(result.feePresets);
      if (oppResult) setOpportunities(oppResult.opportunities);
    } catch (loadError) {
      if (controller.signal.aborted) return;
      onToast(errorMessage(loadError), "error");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [onToast]);
  useEffect(() => {
    void load(true);
    return () => loadController.current?.abort();
  }, [load]);
  // A change from another tab or an MCP client emits 'flips'; debounce bursts and
  // wait while the tab is hidden rather than refetching in the background.
  useEffect(() => {
    let dirty = false;
    let timer: number | null = null;
    const scheduleReload = () => {
      forgetInFlightGets(["/api/flips"]);
      if (document.hidden) {
        dirty = true;
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        dirty = false;
        void load(true);
      }, 300);
    };
    const onVisibility = () => {
      if (!document.hidden && dirty) scheduleReload();
    };
    const unsubscribeFlips = subscribe("flips", scheduleReload);
    const unsubscribeStatus = subscribeStatus((_status, reconnected) => {
      if (reconnected) scheduleReload();
    });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unsubscribeFlips();
      unsubscribeStatus();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);

  const summary = useMemo(() => {
    const sold = flips.filter((flip) => flip.soldOn && flip.salePrice !== null);
    const inYear = sold.filter((flip) => quarterOf(flip.soldOn!).year === current.year);
    const inQuarter = inYear.filter((flip) => quarterOf(flip.soldOn!).quarter === current.quarter);
    const sum = (items: Flip[], pick: (flip: Flip) => number) => items.reduce((total, flip) => total + pick(flip), 0);
    const open = flips.filter((flip) => !flip.soldOn);
    const byPlatform = FLIP_CHANNELS.filter((channel) => channel !== "Other").map((channel) => {
      const sales = inYear.filter((flip) => flip.saleChannel === channel);
      return { channel, count: sales.length, revenue: sum(sales, (flip) => flip.salePrice!) };
    });
    return {
      quarterRevenue: sum(inQuarter, (flip) => flip.salePrice!),
      quarterNet: sum(inQuarter, (flip) => flipNet(flip) ?? 0),
      yearNet: sum(inYear, (flip) => flipNet(flip) ?? 0),
      yearSales: inYear.length,
      openCount: open.length,
      openCost: sum(open, flipCost),
      byPlatform,
      soldCount: sold.length,
      stillListed: sold.filter((flip) => flip.listedOn.some((channel) => channel !== flip.saleChannel && !flip.delisted.includes(channel))),
    };
  }, [flips, current.year, current.quarter]);

  const limit = UNREGISTERED_QUARTERLY_LIMITS[current.year] ?? null;
  const limitShare = limit ? summary.quarterRevenue / limit : null;
  const quarterOptions = useMemo(() => {
    const keys = new Set([`${current.year}-Q${current.quarter}`]);
    for (const flip of flips) if (flip.soldOn) { const { year, quarter } = quarterOf(flip.soldOn); keys.add(`${year}-Q${quarter}`); }
    return [...keys].sort().reverse();
  }, [flips, current.year, current.quarter]);
  const [recordYear, recordQ] = recordQuarter.split("-Q").map(Number);
  const record = useMemo(() => salesRecord(flips, recordYear, recordQ), [flips, recordYear, recordQ]);

  const downloadRecord = () => {
    // BOM so Excel opens the Polish headers as UTF-8.
    const url = URL.createObjectURL(new Blob(["﻿", salesRecordCsv(record)], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `ewidencja-sprzedazy-${recordYear}-Q${recordQ}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const replaceFlip = (flip: Flip) => setFlips((items) => items.some((item) => item.id === flip.id) ? items.map((item) => (item.id === flip.id ? flip : item)) : [flip, ...items]);
  const unsell = async (flip: Flip) => {
    if (!window.confirm(`Remove the recorded sale of ${flip.title}?`)) return;
    try { replaceFlip((await api.updateFlip(flip.id, { soldOn: null })).flip); } catch (error) { onToast(errorMessage(error), "error"); }
  };
  const remove = async (flip: Flip) => {
    if (!window.confirm(`Delete ${flip.title} from the ledger? This cannot be undone.`)) return;
    try { await api.deleteFlip(flip.id); setFlips((items) => items.filter((item) => item.id !== flip.id)); } catch (error) { onToast(errorMessage(error), "error"); }
  };

  // Unsold stock is what needs attention, so it opens first while there is any.
  const view = ledgerView ?? (summary.openCount ? "unsold" : "sold");
  const shown = useMemo(() => flips.filter((flip) => (view === "unsold") === !flip.soldOn), [flips, view]);
  const dac7Warning = summary.byPlatform.some((platform) => platform.count >= DAC7_THRESHOLD.sales * 0.8);
  // Lightweight KPI pass for the top summary strip (avoids running full chart histograms on the ledger tab).
  const allTimeKpis = useMemo(() => {
    let soldCount = 0;
    let totalRealizedProfit = 0;
    let totalSoldCost = 0;
    let wins = 0;
    for (const flip of flips) {
      if (!flip.soldOn || flip.salePrice === null) continue;
      const net = flipNet(flip);
      if (net === null) continue;
      soldCount += 1;
      totalRealizedProfit += net;
      totalSoldCost += flipCost(flip);
      if (net > 0) wins += 1;
    }
    return {
      soldCount,
      totalRealizedProfit,
      overallRoi: totalSoldCost > 0 ? totalRealizedProfit / totalSoldCost : null,
      winRate: soldCount > 0 ? wins / soldCount : null,
    };
  }, [flips]);

  const openOpportunityAsFlip = (opp: FlipOpportunity) => {
    const presets = feePresets ?? DEFAULT_FEE_PRESETS;
    setNewFlipPreset({
      title: opp.title.slice(0, 200),
      buyChannel: opp.marketplace,
      buyPrice: opp.price,
      buyCosts: Math.round(buyCost(opp.price, presets[opp.marketplace])),
      listingKey: opp.listingKey,
      watchId: opp.watchId,
      marketReference: opp.marketReference,
    });
    setEditing("new");
  };

  return (
    <>
      <PageHeader title="Flips">
        <button className="primary-button" onClick={() => { setNewFlipPreset(null); setEditing("new"); }}><Plus size={18} />Add flip</button>
      </PageHeader>

      <div className="overview-summary" aria-label="Flip summary">
        <span><strong>{formatZl(summary.quarterNet)}</strong> net in Q{current.quarter}</span>
        <span><strong>{formatZl(summary.yearNet)}</strong> net in {current.year}</span>
        <span><strong>{summary.openCount}</strong> unsold ({formatZl(summary.openCost)} tied up)</span>
        {allTimeKpis.soldCount > 0 ? (
          <button type="button" onClick={() => setPageTab("stats")}>
            <strong>
              {allTimeKpis.overallRoi !== null ? signed(allTimeKpis.overallRoi) : formatSignedPln(allTimeKpis.totalRealizedProfit)}
            </strong>{" "}
            all-time ROI{allTimeKpis.winRate !== null ? ` · ${share(allTimeKpis.winRate, 0)} win` : ""}
          </button>
        ) : null}
      </div>

      {limit ? (
        <div
          className={`flips-limit ${limitShare !== null && limitShare >= 0.8 ? "flips-limit--warn" : ""}`}
          title="Działalność nierejestrowana: revenue (full sale prices) in a quarter may not exceed 225% of the minimum wage. Above it you have 7 days to register a business."
        >
          <small>
            Q{current.quarter} revenue {formatZl(summary.quarterRevenue)} of {formatZl(limit)}
            {limitShare !== null && limitShare >= 1 ? " · over the limit: register a business within 7 days" : ` · ${formatZl(limit - summary.quarterRevenue)} left`}
          </small>
          <div className="flips-limit-bar"><i style={{ width: `${Math.min(100, (limitShare ?? 0) * 100)}%` }} /></div>
        </div>
      ) : null}

      {summary.stillListed.length ? (
        <div className="form-error flips-alert" role="status"><AlertTriangle size={15} />Sold but still listed elsewhere: {summary.stillListed.map((flip) => `${flip.title} (${flip.listedOn.filter((channel) => channel !== flip.saleChannel && !flip.delisted.includes(channel)).join(", ")})`).join("; ")}.</div>
      ) : null}

      <nav className="section-tabs flips-tabs" aria-label="Flips views">
        <button
          type="button"
          className={`section-tab${pageTab === "ledger" ? " section-tab--active" : ""}`}
          aria-current={pageTab === "ledger" ? "page" : undefined}
          onClick={() => setPageTab("ledger")}
        >
          Ledger
        </button>
        <button
          type="button"
          className={`section-tab${pageTab === "stats" ? " section-tab--active" : ""}`}
          aria-current={pageTab === "stats" ? "page" : undefined}
          onClick={() => setPageTab("stats")}
        >
          Stats &amp; charts
        </button>
      </nav>

      {pageTab === "stats" ? (
        loading ? (
          <div className="table-loading"><LoaderCircle size={18} className="spin" />Loading flips…</div>
        ) : (
          <Suspense fallback={<div className="table-loading"><LoaderCircle size={18} className="spin" />Loading stats…</div>}>
            <LazyFlipStatsPanel flips={flips} watchNames={watchNames} today={today} />
          </Suspense>
        )
      ) : (
        <>
          <section className="flips-panel">
            <div className="panel-title">
              <h3>Ledger</h3>
              <div className="segmented" role="group" aria-label="Ledger">
                <button type="button" aria-pressed={view === "unsold"} className={view === "unsold" ? "segmented-option segmented-option--active" : "segmented-option"} onClick={() => setLedgerView("unsold")}>Unsold ({summary.openCount})</button>
                <button type="button" aria-pressed={view === "sold"} className={view === "sold" ? "segmented-option segmented-option--active" : "segmented-option"} onClick={() => setLedgerView("sold")}>Sold ({summary.soldCount})</button>
              </div>
            </div>
            {loading ? (
              <div className="table-loading"><LoaderCircle size={18} className="spin" />Loading flips…</div>
            ) : shown.length ? (
              <div className="flips-table" role="table">
                <div className="flips-row flips-row--head" role="row">
                  <span>Item</span>
                  <span>Bought</span>
                  <span>Cost</span>
                  <span>{view === "unsold" ? "Market / Ask" : "Sold"}</span>
                  <span>{view === "unsold" ? "Est. net" : "Net"}</span>
                  <span />
                </div>
                {shown.map((flip) => {
                  const net = flipNet(flip);
                  const presets = feePresets ?? DEFAULT_FEE_PRESETS;
                  const userAsk = flip.listing
                    ? flip.listing.basePrice ?? flip.listing.prices.OLX ?? flip.listing.prices["Allegro Lokalnie"] ?? flip.listing.prices.Vinted ?? null
                    : null;
                  const targetChannel = flip.listedOn[0] ?? flip.buyChannel ?? "OLX";
                  const projection = !flip.soldOn
                    ? projectFlipFromMarket({
                        buyPrice: flip.buyPrice,
                        buyCosts: flip.buyCosts,
                        preset: presets[targetChannel],
                        userAskingPrice: userAsk,
                        marketReference: flip.marketReference,
                      })
                    : null;
                  const marketSuggested = !flip.soldOn ? suggestedResaleFromMarket(flip.marketReference) : null;
                  return (
                    <div className="flips-row" role="row" key={flip.id}>
                      <span><strong>{flip.title}</strong>{flip.note ? <small>{flip.note}</small> : null}{!flip.soldOn && flip.listedOn.length ? <small>Listed on {flip.listedOn.join(", ")}</small> : null}{!flip.soldOn && !flip.readyToList && (flip.listing || flip.photos.length) ? <small>Listing draft{flip.photos.length ? ` · ${flip.photos.length} photo${flip.photos.length === 1 ? "" : "s"}` : ""}</small> : null}{flip.listingChannels.length ? <small className="ready-summary">{flip.readyToList ? "Ready to list: " : ""}{flip.listingChannels.map((item, index) => <span key={item.channel}>{index ? " · " : ""}{item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer">{item.channel} {LISTING_STATUS_LABELS[item.status].toLowerCase()}</a> : `${item.channel} ${LISTING_STATUS_LABELS[item.status].toLowerCase()}`}</span>)}</small> : null}</span>
                      <span data-label="Bought">{formatDay(flip.boughtOn)}<small>{flip.buyChannel}</small></span>
                      <span data-label="Cost">{formatZl(flipCost(flip))}</span>
                      {flip.soldOn ? (
                        <span data-label="Sold">{formatZl(flip.salePrice!)}<small>{formatDay(flip.soldOn)} · {flip.saleChannel}{flip.saleFee ? ` · fee ${formatZl(flip.saleFee)}` : ""}</small></span>
                      ) : marketSuggested || userAsk !== null ? (
                        <span data-label="Market / Ask">
                          {marketSuggested ? (() => {
                            const isProbableSale = marketSuggested.typicalSource === "probable-sale-band";
                            const basisTooltip = isProbableSale
                              ? "Probable-sale band (last asking price of listings that disappeared, not confirmed sales)"
                              : "Active OLX asking prices, not completed sales";
                            const sampleUnit = isProbableSale
                              ? (marketSuggested.samples === 1 ? "probable sale" : "probable sales")
                              : (marketSuggested.samples === 1 ? "listing" : "listings");
                            const priceTooltip = `${flip.marketReference?.name ?? "OLX PC-parts"} · OLX PC-parts ${isProbableSale ? "probable-sale median" : "asking median"} (${marketSuggested.samples} ${sampleUnit})${flip.marketReference?.url ? " — open in PC parts tracker" : ""}`;
                            const hasRange = marketSuggested.p25Price !== null && marketSuggested.p75Price !== null;
                            const fallbackSampleBasis = isProbableSale
                              ? `${marketSuggested.samples} ${marketSuggested.samples === 1 ? "probable sale" : "probable sales"}`
                              : `${marketSuggested.samples} ${marketSuggested.samples === 1 ? "active ask" : "active asks"}`;
                            return (
                              <>
                                {flip.marketReference?.url ? (
                                  <a
                                    href={flip.marketReference.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flip-market-price-link"
                                    title={priceTooltip}
                                  >
                                    {formatZl(marketSuggested.medianPrice)}
                                    <ExternalLink size={11} aria-hidden="true" />
                                  </a>
                                ) : (
                                  <span className="flip-market-price" title={priceTooltip}>
                                    {formatZl(marketSuggested.medianPrice)}
                                  </span>
                                )}
                                <small>
                                  {hasRange ? (
                                    <>
                                      {`p25–p75 ${marketSuggested.p25Price!.toLocaleString("pl-PL")}–${formatZl(marketSuggested.p75Price!)} · `}
                                      <span
                                        className={`flip-market-basis${isProbableSale ? " flip-market-basis--probable" : ""}`}
                                        title={basisTooltip}
                                      >
                                        {isProbableSale ? "probable sale" : "ask"}
                                      </span>
                                    </>
                                  ) : (
                                    <span
                                      className={`flip-market-basis${isProbableSale ? " flip-market-basis--probable" : ""}`}
                                      title={basisTooltip}
                                    >
                                      {fallbackSampleBasis}
                                    </span>
                                  )}
                                  {userAsk !== null ? ` · Your ask ${formatZl(userAsk)}` : ""}
                                </small>
                              </>
                            );
                          })() : (
                            <>
                              <span className="flip-market-price">Ask {formatZl(userAsk!)}</span>
                              <small>your listing</small>
                            </>
                          )}
                        </span>
                      ) : (
                        <span className="flips-row-empty" />
                      )}
                      {flip.soldOn ? (
                        <strong data-label="Net" className={net === null ? "" : net >= 0 ? "result-positive" : "result-negative"}>{net === null ? "—" : formatZl(net)}</strong>
                      ) : projection ? (
                        <span
                          data-label="Est. net"
                          title={`Estimated resale ${formatZl(projection.resalePrice)} (${projection.sourceLabel}) on ${targetChannel}, less ${formatZl(projection.fee)} fee and ${formatZl(flipCost(flip))} cost.`}
                        >
                          <strong className={projection.net >= 0 ? "result-positive" : "result-negative"}>
                            ~{projection.net >= 0 ? "+" : "−"}{formatZl(Math.abs(projection.net))}
                          </strong>
                          <small>
                            {projection.source === "user-ask" ? "at ask" : "at market"}
                            {projection.marginPercent !== null ? ` · ${projection.marginPercent}%` : ""}
                          </small>
                        </span>
                      ) : (
                        <span className="flips-row-empty" />
                      )}
                      <span className="flips-actions">
                        {flip.soldOn ? null : <button className="outline-button" onClick={() => setSelling(flip)} disabled={!feePresets}>Mark sold</button>}
                        <RowMenu
                          label={`More actions for ${flip.title}`}
                          items={[
                            ...(flip.soldOn ? [{ label: "Edit sale", icon: <Pencil size={15} />, onSelect: () => setSelling(flip) }] : []),
                            ...(!flip.soldOn && feePresets ? [{ label: "Listing text and photos", icon: <Megaphone size={15} />, onSelect: () => setListing(flip) }] : []),
                            ...(!flip.soldOn ? [{ label: flip.readyToList ? "Ready to list: status" : "Ready to list…", icon: <Send size={15} />, onSelect: () => setReadying(flip) }] : []),
                            { label: flip.soldOn ? "Edit purchase" : "Edit", icon: <Pencil size={15} />, onSelect: () => { setNewFlipPreset(null); setEditing(flip); } },
                            ...(flip.soldOn ? [{ label: "Remove sale", icon: <RotateCcw size={15} />, onSelect: () => void unsell(flip) }] : []),
                            { label: "Delete", icon: <Trash2 size={15} />, danger: true, onSelect: () => void remove(flip) },
                          ]}
                        />
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="page-empty">
                <Wallet size={22} />
                <strong>{flips.length ? (view === "unsold" ? "Everything has sold" : "No sales recorded yet") : "No flips yet"}</strong>
                <span>{flips.length ? "" : "Add one here, or use “I bought this” in a listing's details. Your own prices never feed Scout's market statistics."}</span>
              </div>
            )}
          </section>

          {opportunities.length ? (
            <section className="flips-panel" aria-label="Flip opportunities">
              <div className="panel-title">
                <h3>Flip opportunities</h3>
                <small className="field-hint-inline">{opportunities.length} active listings with positive estimated net</small>
              </div>
              <div className="flips-table flips-table--opportunities" role="table">
                <div className="flips-row flips-row--head" role="row">
                  <span>Listing</span>
                  <span>Ask</span>
                  <span>Est. resale</span>
                  <span>Est. net</span>
                  <span />
                </div>
                {opportunities.map((opp) => (
                  <div className="flips-row" role="row" key={opp.id}>
                    <span>
                      <a href={opp.url} target="_blank" rel="noopener noreferrer" className="flips-opp-title">
                        <strong>{opp.title}</strong> <ExternalLink size={12} />
                      </a>
                      <small>{opp.marketplace} · {opp.watch} · {opp.observed}</small>
                    </span>
                    <span data-label="Ask">
                      <strong>{formatZl(opp.price)}</strong>
                      {opp.resaleBasis.buyCosts > 0 ? <small>+{formatZl(opp.resaleBasis.buyCosts)} buy costs</small> : null}
                    </span>
                    <span data-label="Est. resale">
                      <strong>{formatZl(opp.resaleBasis.resalePrice)}</strong>
                      <small>
                        {opp.resaleBasis.source === "pcparts-market" ? (() => {
                          const isProbableSale = opp.marketReference?.typicalSource === "probable-sale-band";
                          const basisText = isProbableSale ? "probable sale" : "88% ask";
                          const basisTooltip = isProbableSale
                            ? `${opp.resaleBasis.label} — last asking price of listings that disappeared`
                            : `${opp.resaleBasis.label} — active OLX asking prices`;
                          return (
                            <>
                              {opp.marketReference?.url ? (
                                <a
                                  href={opp.marketReference.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flip-market-link"
                                  title={`${opp.marketReference.name} · ${opp.resaleBasis.label} — open in PC parts tracker`}
                                >
                                  {opp.marketReference.name}
                                  <ExternalLink size={10} aria-hidden="true" />
                                </a>
                              ) : (
                                <span>{opp.marketReference?.name ?? "OLX PC-parts"}</span>
                              )}
                              {" · "}
                              <span
                                className={`flip-market-basis${isProbableSale ? " flip-market-basis--probable" : ""}`}
                                title={basisTooltip}
                              >
                                {basisText}
                              </span>
                            </>
                          );
                        })() : (
                          opp.resaleBasis.label
                        )}
                      </small>
                    </span>
                    <span data-label="Est. net">
                      <strong className="result-positive">+{formatZl(opp.estimatedNet)}</strong>
                      {opp.marginPercent !== null ? <small>{opp.marginPercent}% margin</small> : null}
                    </span>
                    <span className="flips-actions">
                      <button type="button" className="outline-button" onClick={() => openOpportunityAsFlip(opp)}>
                        <Plus size={14} />Log buy
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <details className="flips-panel flips-section" open={dac7Warning}>
            <summary>DAC7: sales per platform in {current.year}</summary>
            <p className="field-hint">A platform reports you to the tax office once you reach {DAC7_THRESHOLD.sales} sales or {DAC7_THRESHOLD.euro.toLocaleString("pl-PL")} € of sales on it in a year. It is only a report and creates no tax by itself.</p>
            <div className="flips-dac7">
              {summary.byPlatform.map((platform) => (
                <div key={platform.channel} className={platform.count >= DAC7_THRESHOLD.sales * 0.8 ? "flips-dac7--warn" : ""}>
                  <span>{platform.channel}</span>
                  <strong>{platform.count} / {DAC7_THRESHOLD.sales}</strong>
                  <small>{formatZl(platform.revenue)} in sales</small>
                </div>
              ))}
            </div>
          </details>

          <details className="flips-panel flips-section">
            <summary>Sales record (uproszczona ewidencja sprzedaży)</summary>
            <div className="flips-record-controls">
              <select aria-label="Quarter" value={recordQuarter} onChange={(event) => setRecordQuarter(event.target.value)}>
                {quarterOptions.map((key) => <option key={key} value={key}>{key.replace("-", " ")}</option>)}
              </select>
              <button className="outline-button" disabled={!record.length} onClick={downloadRecord}><Download size={15} />Download CSV</button>
            </div>
            {record.length ? (
              <div className="flips-table flips-table--record" role="table">
                <div className="flips-row flips-row--head" role="row"><span>Lp.</span><span>Date</span><span>Sales that day</span><span>Quarter to date</span></div>
                {record.map((row) => (
                  <div className="flips-row" role="row" key={row.date}><span>{row.index}</span><span>{formatDay(row.date)}</span><span>{formatZl(row.daySales)}</span><strong>{formatZl(row.quarterToDate)}</strong></div>
                ))}
              </div>
            ) : <div className="panel-empty">No sales in {recordQuarter.replace("-", " ")}.</div>}
          </details>

          {feePresets ? <FeePresetsPanel presets={feePresets} onSaved={setFeePresets} onToast={onToast} /> : null}
        </>
      )}

      {editing ? (
        <FlipDialog
          flip={editing === "new" ? null : editing}
          preset={editing === "new" ? newFlipPreset : null}
          feePresets={feePresets ?? DEFAULT_FEE_PRESETS}
          onClose={() => { setEditing(null); setNewFlipPreset(null); }}
          onSaved={(flip) => { replaceFlip(flip); setEditing(null); setNewFlipPreset(null); onToast(`${flip.title} saved.`); }}
        />
      ) : null}
      {listing && feePresets ? <ListingDialog flip={listing} feePresets={feePresets} onClose={() => { setListing(null); }} onSaved={(flip) => { replaceFlip(flip); setListing(null); onToast(`Listing for ${flip.title} saved.`); }} /> : null}
      {readying ? <ReadyDialog flip={readying} onClose={() => setReadying(null)} onSaved={(flip, message) => { replaceFlip(flip); setReadying(null); onToast(message); }} onEditListing={() => { setListing(readying); setReadying(null); }} /> : null}
      {selling && feePresets ? <SellDialog flip={selling} feePresets={feePresets} onClose={() => setSelling(null)} onSaved={(flip) => { replaceFlip(flip); setSelling(null); onToast(`Sale of ${flip.title} recorded.`); }} /> : null}
    </>
  );
}
