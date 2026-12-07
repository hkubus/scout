import type { AnalyticsData, Comparables, ConnectorRun, DashboardData, ListingAction, ListingDetail, ListingDecision, ListingLiveCheck, ListingNegotiation, LogEntry, ManualSearchResponse, MarketListingSnapshot, MarketResearchData, MarketWatch, MarketWatchInput, MarketWatchTrend, Marketplace, MarketplaceSessionCheck, FeePresets, Flip, FlipImport, FlipListing, FlipOpportunity, FlipPhoto, ListingChannel, ListingCondition, ConnectedApp, FlipsData, NotificationPriority, NotificationRecord, OlxCategoryOption, PriceHistoryPoint, ResaleListingDraft, SearchFilters, SettingsData, VariantSuggestions, VerificationComparison, Watch, WatchAnalytics, Connector } from './types';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export const UNAUTHORIZED_EVENT = 'scout:unauthorized';

export type AuthSession = { authEnabled: boolean; authenticated: boolean; passwordLogin: boolean; tokenLogin?: boolean };

type InFlightEntry = {
  promise: Promise<unknown>;
  controller: AbortController;
  subscribers: number;
};

const inFlightGets = new Map<string, InFlightEntry>();

// Lightweight client caches for small, rarely-changing pickers/configs.
let feePresetsCache: { value: FeePresets; expiresAt: number } | null = null;
let marketWatchOptionsCache: { value: Array<{ id: string; name: string }>; expiresAt: number } | null = null;
const externalPriceCache = new Map<string, { value: import('./types').ExternalPriceResponse; expiresAt: number }>();
const EXTERNAL_PRICE_CACHE_MAX = 128;

export function forgetFeePresetsCache() {
  feePresetsCache = null;
}

export function forgetMarketWatchOptionsCache() {
  marketWatchOptionsCache = null;
}

/**
 * Stop sharing the GETs in flight now: a server event can make their responses
 * stale, so a request made after it must not get one of them. Callers that
 * already hold one keep it. Pass `prefixes` to narrow invalidation to matching
 * paths instead of wiping unrelated in-flight GETs.
 */
export function forgetInFlightGets(prefixes?: readonly string[]) {
  if (!prefixes?.length) {
    inFlightGets.clear();
    return;
  }
  for (const key of inFlightGets.keys()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) inFlightGets.delete(key);
  }
}

function subscribeEntry<T>(dedupeKey: string, entry: InFlightEntry, signal?: AbortSignal | null): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  entry.subscribers += 1;
  let settled = false;
  const release = (aborted: boolean) => {
    if (settled) return;
    settled = true;
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    // Once every caller cancels, abort the underlying browser fetch so it stops
    // consuming a server worker and HTTP/1.1 connection slot.
    if (aborted && entry.subscribers === 0) {
      if (inFlightGets.get(dedupeKey) === entry) inFlightGets.delete(dedupeKey);
      entry.controller.abort();
    }
  };
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      release(true);
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        release(false);
        resolve(value as T);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        release(false);
        reject(error);
      },
    );
  });
}

async function fetchJson<T>(path: string, init?: RequestInit, timeoutMs = 20_000): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(
    () => controller.abort(new ApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, 0)),
    timeoutMs,
  );
  const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
  try {
    const response = await fetch(path, { ...init, signal });
    const payload = await response.json().catch(() => ({})) as { error?: string };
    // A lapsed or revoked session: let the app shell swap back to the sign-in screen.
    if (response.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    if (!response.ok) throw new ApiError(payload.error ?? `Request failed (${response.status})`, response.status);
    return payload as T;
  } finally {
    window.clearTimeout(timeout);
  }
}

/** A file from the API, with the name its Content-Disposition suggests; errors arrive as JSON like any other call. */
async function fetchFile(path: string, timeoutMs: number): Promise<{ blob: Blob; filename: string | null }> {
  const controller = new AbortController();
  const timeout = window.setTimeout(
    () => controller.abort(new ApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, 0)),
    timeoutMs,
  );
  try {
    const response = await fetch(path, { signal: controller.signal });
    if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: string };
      throw new ApiError(payload.error ?? `Request failed (${response.status})`, response.status);
    }
    const filename = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? null;
    return { blob: await response.blob(), filename };
  } finally {
    window.clearTimeout(timeout);
  }
}

async function request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const canDedupe = (init?.method ?? 'GET').toUpperCase() === 'GET';
  if (!canDedupe) return fetchJson<T>(path, init, timeoutMs);
  if (init?.signal?.aborted) {
    return Promise.reject(init.signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  const dedupeKey = `${path}::${timeoutMs ?? 20_000}`;

  const existing = inFlightGets.get(dedupeKey);
  if (existing) return subscribeEntry<T>(dedupeKey, existing, init?.signal);

  const controller = new AbortController();
  const pending = fetchJson<T>(path, { signal: controller.signal }, timeoutMs);
  const entry: InFlightEntry = { promise: pending, controller, subscribers: 0 };
  inFlightGets.set(dedupeKey, entry);
  const clear = () => {
    if (inFlightGets.get(dedupeKey) === entry) inFlightGets.delete(dedupeKey);
  };
  pending.then(clear, clear);
  return subscribeEntry<T>(dedupeKey, entry, init?.signal);
}

/** How many deals Overview shows; the rest are one click away in Listings. */
export const TOP_DEALS = 20;

/**
 * Overview's Top deals request: Strong+ rows that are not hidden, passed or
 * filtered by AI, best first in the server's deal order (strength, untriaged
 * first, discount, newest), plus 5 spare rows so one hidden or passed on
 * Overview is backfilled at once. `total` counts every match.
 */
export const topDealsQuery = (
  input: Marketplace | { marketplace?: Marketplace; watchId?: string; untriagedOnly?: boolean } = {},
) => {
  const options = typeof input === 'string' ? { marketplace: input } : input;
  return {
    sort: 'deal',
    minStrength: 3,
    visibility: 'visible',
    aiFiltered: 'exclude',
    excludePassed: true,
    pageSize: TOP_DEALS + 5,
    ...(options.marketplace ? { marketplace: options.marketplace } : {}),
    ...(options.watchId ? { watchId: options.watchId } : {}),
    ...(options.untriagedOnly ? { decision: 'none' as const } : {}),
  } as const;
};

const json = (method: string, body?: unknown): RequestInit => body === undefined
  ? { method }
  : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };

export const api = {
  authSession: (signal?: AbortSignal) => request<AuthSession>('/api/auth/session', { signal }),
  login: (password: string) => request<{ ok: true }>('/api/auth/login', json('POST', { password })),
  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  logoutAll: () => request<{ ok: true }>('/api/auth/logout-all', { method: 'POST' }),
  /** What the "Let … in?" page shows, for the OAuth request in `search` (the page's query string). */
  oauthAuthorization: (search: string) => request<{ clientName: string; redirectOrigin: string }>(`/api/oauth/authorize${search}`),
  connectedApps: () => request<{ apps: ConnectedApp[] }>('/api/connected-apps'),
  disconnectApp: (id: number) => request<{ ok: true }>(`/api/connected-apps/${id}`, { method: 'DELETE' }),
  /** The web app's form: no feed rows (Overview pages its Top deals through `listings(topDealsQuery())`). */
  dashboard: (signal?: AbortSignal) => request<DashboardData>('/api/dashboard?listings=none', { signal }),
  connectors: (signal?: AbortSignal) => request<{ connectors: Connector[] }>('/api/connectors', { signal }),
  listings: (options: { page?: number; pageSize?: number; marketplace?: Marketplace; q?: string; watchId?: string; variantKey?: string; sort?: 'newest' | 'strongest' | 'price' | 'deal'; decision?: ListingDecision | 'none'; visibility?: 'visible' | 'hidden' | 'all'; minStrength?: number; aiFiltered?: 'exclude' | 'include' | 'only'; excludePassed?: boolean } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    if (options.marketplace) params.set('marketplace', options.marketplace);
    if (options.q) params.set('q', options.q);
    if (options.watchId) params.set('watchId', options.watchId);
    if (options.variantKey) params.set('variantKey', options.variantKey);
    if (options.sort) params.set('sort', options.sort);
    if (options.decision) params.set('decision', options.decision);
    if (options.visibility) params.set('visibility', options.visibility);
    if (options.minStrength && options.minStrength > 1) params.set('minStrength', String(options.minStrength));
    if (options.aiFiltered) params.set('aiFiltered', options.aiFiltered);
    if (options.excludePassed) params.set('excludePassed', 'true');
    return request<{ listings: DashboardData['listings']; pagination: { page: number; pageSize: number; total: number; hasNext: boolean } }>(`/api/listings${params.toString() ? `?${params}` : ''}`, { signal });
  },
  watches: (includeArchived = false, signal?: AbortSignal) => request<{ watches: Watch[] }>(`/api/watches?includeArchived=${includeArchived ? 'true' : 'false'}`, { signal }),
  watchAnalytics: (id: string, days = 30, signal?: AbortSignal) => request<WatchAnalytics>(`/api/watches/${encodeURIComponent(id)}/analytics?days=${days}`, { signal }),
  analytics: (options: { days?: number; watchId?: string; marketplace?: Marketplace } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    params.set('days', String(options.days ?? 30));
    if (options.watchId) params.set('watchId', options.watchId);
    if (options.marketplace) params.set('marketplace', options.marketplace);
    return request<AnalyticsData>(`/api/analytics?${params}`, { signal });
  },
  createWatch: (watch: Omit<Watch, 'id'> & { id?: string }) => request<{ watch: Watch }>('/api/watches', json('POST', watch)),
  updateWatch: (id: string, patch: Partial<Pick<Watch, 'name' | 'query' | 'terms' | 'excluded' | 'sources' | 'condition' | 'interval' | 'sourceIntervals' | 'exactUrls' | 'sensitivity' | 'shippingOnly' | 'aiRelevance' | 'typoVariants' | 'variantGroups' | 'variantGroupsAuto' | 'referenceMarketWatchId' | 'minPrice' | 'maxPrice' | 'olxCategory' | 'sellerType' | 'ignorePromoted' | 'targetPrice' | 'minSaving' | 'verificationChecks' | 'enabled'>> & { archived?: boolean }) => request<{ ok: true }>(`/api/watches/${encodeURIComponent(id)}`, json('PATCH', patch)),
  suggestVariantGroups: (id: string) => request<VariantSuggestions>(`/api/watches/${encodeURIComponent(id)}/variant-suggestions`, json('POST', {})),
  flips: (signal?: AbortSignal) => request<FlipsData>('/api/flips', { signal }),
  flipByListing: (key: string, signal?: AbortSignal) => request<{ flip: Flip | null }>(`/api/flips/by-listing?key=${encodeURIComponent(key)}`, { signal }),
  feePresets: async (signal?: AbortSignal): Promise<{ feePresets: FeePresets }> => {
    const now = Date.now();
    if (feePresetsCache && now < feePresetsCache.expiresAt) return { feePresets: feePresetsCache.value };
    const result = await request<{ feePresets: FeePresets }>('/api/flips/fee-presets', { signal });
    feePresetsCache = { value: result.feePresets, expiresAt: Date.now() + 5 * 60_000 };
    return result;
  },
  flipOpportunities: (limit = 12, signal?: AbortSignal) => request<{ opportunities: FlipOpportunity[] }>(`/api/flips/opportunities?limit=${limit}`, { signal }),
  createFlip: (flip: Pick<Flip, 'title' | 'buyChannel' | 'boughtOn' | 'buyPrice'> & Partial<Pick<Flip, 'listingKey' | 'watchId' | 'buyCosts' | 'listedOn' | 'note'>>) => request<{ flip: Flip }>('/api/flips', json('POST', flip)),
  updateFlip: (id: number, patch: Partial<Omit<Flip, 'id' | 'createdAt' | 'updatedAt'>>) => request<{ flip: Flip }>(`/api/flips/${id}`, json('PATCH', patch)),
  deleteFlip: (id: number) => request<{ ok: true }>(`/api/flips/${id}`, json('DELETE')),
  saveFlipListing: (id: number, listing: FlipListing | null) => request<{ flip: Flip }>(`/api/flips/${id}/listing`, json('PUT', listing)),
  markReadyToList: (id: number, channels: ListingChannel[]) => request<{ flip: Flip }>(`/api/flips/${id}/ready`, json('PUT', { channels })),
  cancelReadyToList: (id: number) => request<{ flip: Flip }>(`/api/flips/${id}/ready`, json('DELETE')),
  /** Notes are used only for flips not bought through Scout, which have no original to draft from. */
  draftFlipListing: (id: number, notes: { title?: string; description?: string; condition?: ListingCondition | null } = {}) => request<{ draft: ResaleListingDraft; photosAdded: number; flip: Flip }>(`/api/flips/${id}/listing-draft`, json('POST', notes)),
  uploadFlipPhoto: (id: number, photo: Blob) => request<{ photo: FlipPhoto }>(`/api/flips/${id}/photos`, { method: 'POST', headers: { 'content-type': photo.type }, body: photo }, 60_000),
  orderFlipPhotos: (id: number, ids: number[]) => request<{ flip: Flip }>(`/api/flips/${id}/photos/order`, json('PUT', { ids })),
  deleteFlipPhoto: (photoId: number) => request<{ ok: true }>(`/api/flip-photos/${photoId}`, json('DELETE')),
  flipPhotoUrl: (photoId: number) => `/api/flip-photos/${photoId}`,
  importFlipFromUrl: (url: string) => request<{ import: FlipImport }>('/api/flips/import/url', json('POST', { url }), 60_000),
  importFlipFromScreenshot: (image: Blob) => request<{ import: FlipImport }>('/api/flips/import/screenshot', { method: 'POST', headers: { 'content-type': image.type }, body: image }, 90_000),
  saveFeePresets: async (presets: FeePresets) => {
    const result = await request<{ feePresets: FeePresets }>('/api/flips/fee-presets', json('PUT', presets));
    feePresetsCache = { value: result.feePresets, expiresAt: Date.now() + 5 * 60_000 };
    return result;
  },
  olxCategories: (query: string, signal?: AbortSignal) => request<{ categories: OlxCategoryOption[] }>(`/api/marketplaces/olx/categories?${new URLSearchParams({ query })}`, { signal }),
  search: (filters: SearchFilters, signal?: AbortSignal) => request<ManualSearchResponse>('/api/search', { ...json('POST', filters), signal }, 90_000),
  marketResearch: (options: { page?: number; pageSize?: number; watchId?: string; status?: 'active' | 'ended' | 'superseded' } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    if (options.watchId) params.set('watchId', options.watchId);
    if (options.status) params.set('status', options.status);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<MarketResearchData>(`/api/market-watches${suffix}`, { signal });
  },
  marketWatchOptions: async (signal?: AbortSignal): Promise<{ watches: Array<{ id: string; name: string }> }> => {
    const now = Date.now();
    if (marketWatchOptionsCache && now < marketWatchOptionsCache.expiresAt) return { watches: marketWatchOptionsCache.value };
    const result = await request<{ watches: Array<{ id: string; name: string }> }>('/api/market-watches/options', { signal });
    marketWatchOptionsCache = { value: result.watches, expiresAt: Date.now() + 5 * 60_000 };
    return result;
  },
  createMarketWatch: async (watch: MarketWatchInput) => {
    const result = await request<{ watch: MarketWatch }>('/api/market-watches', json('POST', watch));
    marketWatchOptionsCache = null;
    return result;
  },
  updateMarketWatch: async (id: string, patch: Partial<Pick<MarketWatch, 'name' | 'query' | 'enabled' | 'intervalHours' | 'terms' | 'excluded' | 'condition' | 'sources' | 'minPrice' | 'maxPrice' | 'shippingOnly' | 'typoVariants' | 'olxCategory'>>) => {
    const result = await request<{ ok: true }>(`/api/market-watches/${encodeURIComponent(id)}`, json('PATCH', patch));
    marketWatchOptionsCache = null;
    return result;
  },
  deleteMarketWatch: async (id: string) => {
    const result = await request<{ ok: true }>(`/api/market-watches/${encodeURIComponent(id)}`, json('DELETE'));
    marketWatchOptionsCache = null;
    return result;
  },
  scanMarketWatch: (id: string) => request<{ queued: boolean; message: string }>(`/api/market-watches/${encodeURIComponent(id)}/scan`, { method: 'POST' }),
  marketWatchTrend: (id: string, days = 90, signal?: AbortSignal) => request<MarketWatchTrend>(`/api/market-watches/${encodeURIComponent(id)}/trend?days=${days}`, { signal }),
  marketListingSnapshot: (id: number, signal?: AbortSignal) => request<{ snapshot: MarketListingSnapshot | null }>(`/api/market-listings/${id}/snapshot`, { signal }),
  marketListingHistory: (id: number, signal?: AbortSignal) => request<{ points: PriceHistoryPoint[] }>(`/api/market-listings/${id}/history`, { signal }),
  captureMarketListingSnapshot: (id: number) => request<{ snapshot: MarketListingSnapshot | null }>(`/api/market-listings/${id}/snapshot`, { method: 'POST' }, 60_000),
  marketSnapshotImageUrl: (imageId: number) => `/api/market-snapshot-images/${imageId}`,
  deleteWatch: (id: string) => request<{ ok: true }>(`/api/watches/${encodeURIComponent(id)}`, json('DELETE')),
  listingDetail: (key: string, watchId?: string | null) => request<ListingDetail>(`/api/listing-detail?key=${encodeURIComponent(key)}${watchId ? `&watchId=${encodeURIComponent(watchId)}` : ''}`),
  listingComparables: (key: string, options: { watchId?: string | null; limit?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams({ key });
    if (options.watchId) params.set('watchId', options.watchId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    return request<Comparables>(`/api/listing-comparables?${params}`, { signal });
  },
  listingSignals: (key: string, watchId?: string | null, signal?: AbortSignal) => {
    const params = new URLSearchParams({ key });
    if (watchId) params.set('watchId', watchId);
    return request<{ negotiation: ListingNegotiation }>(`/api/listing-signals?${params}`, { signal });
  },
  listingLiveCheck: (key: string, options: { watchId?: string | null; sellerListings?: boolean } = {}) =>
    request<{ liveCheck: ListingLiveCheck | null; negotiation: ListingNegotiation }>(
      '/api/listing-live-check',
      json('POST', { key, ...(options.watchId ? { watchId: options.watchId } : {}), ...(options.sellerListings ? { sellerListings: true } : {}) }),
      45_000,
    ),
  externalPrice: async (p: { key?: string; q?: string; price?: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (p.key) params.set('key', p.key);
    if (p.q) params.set('q', p.q.trim().slice(0, 240));
    if (typeof p.price === 'number' && Number.isFinite(p.price) && p.price > 0) params.set('price', String(p.price));
    const url = `/api/external-price?${params}`;
    const now = Date.now();
    const cached = externalPriceCache.get(url);
    if (cached && now < cached.expiresAt) return cached.value;
    const value = await request<import('./types').ExternalPriceResponse>(url, { signal });
    if (externalPriceCache.size >= EXTERNAL_PRICE_CACHE_MAX) {
      const oldest = externalPriceCache.keys().next().value;
      if (oldest !== undefined) externalPriceCache.delete(oldest);
    }
    externalPriceCache.set(url, { value, expiresAt: Date.now() + 5 * 60_000 });
    return value;
  },
  pcpartsMeta: (signal?: AbortSignal) => request<Record<string, unknown>>('/api/pcparts/meta', { signal }),
  pcpartsMarket: (cond = 'used', signal?: AbortSignal) => request<Record<string, unknown>>(`/api/pcparts/market?cond=${encodeURIComponent(cond)}`, { signal }),
  pcpartsProducts: (p: { subcat?: string; cond?: string; q?: string; limit?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (p.subcat) params.set('subcat', p.subcat);
    if (p.cond) params.set('cond', p.cond);
    if (p.q) params.set('q', p.q.trim());
    if (p.limit) params.set('limit', String(p.limit));
    const qs = params.toString();
    return request<Record<string, unknown>>(`/api/pcparts/products${qs ? `?${qs}` : ''}`, { signal });
  },
  pcpartsProduct: (key: string, cond = 'used', signal?: AbortSignal) => request<Record<string, unknown>>(`/api/pcparts/products/${encodeURIComponent(key)}?cond=${encodeURIComponent(cond)}`, { signal }),
  pcpartsSupply: (subcat?: string, signal?: AbortSignal) => request<Record<string, unknown>>(`/api/pcparts/supply${subcat ? `?subcat=${encodeURIComponent(subcat)}` : ''}`, { signal }),
  compareVerification: (key: string) => request<VerificationComparison>('/api/ai/compare-verification', json('POST', { key }), 60_000),
  listingAction: (key: string) => request<ListingAction>(`/api/listing-actions?key=${encodeURIComponent(key)}`),
  setListingVariant: (key: string, watchId: string, variantId: string | null) => request<ListingDetail>('/api/listing-variant', json('PUT', { key, watchId, variantId })),
  updateListingAction: (key: string, action: { decision?: ListingDecision | null; note?: string; hidden?: boolean }) => request<{ action: ListingAction }>('/api/listing-actions', json('PATCH', { key, ...action })),
  scan: (watchId?: string) => request<{ queued: boolean; message: string }>('/api/scans', json('POST', watchId ? { watchId } : {})),
  settings: () => request<SettingsData>('/api/settings'),
  saveSettings: (settings: { interval: number; nightInterval?: number; webhook?: string; clearWebhook?: boolean; discordMinimumPriority?: NotificationPriority; dailyDigest?: { enabled?: boolean; time?: string; discord?: boolean; ntfy?: boolean }; clearNtfy?: boolean; ntfy?: { serverUrl?: string; topic?: string; token?: string; minimumPriority?: NotificationPriority; openInApp?: boolean }; ai?: { apiKey?: string; clearApiKey?: boolean; model?: string } }) => request<SettingsData>('/api/settings', json('PATCH', settings)),
  saveMarketplaceSession: (marketplace: Marketplace, label: string, storageState: unknown) => request<SettingsData>(`/api/marketplace-sessions/${encodeURIComponent(marketplace)}`, json('PUT', { label, storageState })),
  shareMarketplaceSession: (marketplace: Marketplace, sharedWithApps: boolean) => request<SettingsData>(`/api/marketplace-sessions/${encodeURIComponent(marketplace)}`, json('PATCH', { sharedWithApps })),
  setMarketplaceSessionUse: (marketplace: Marketplace, useForChecks: boolean) => request<SettingsData>(`/api/marketplace-sessions/${encodeURIComponent(marketplace)}`, json('PATCH', { useForChecks })),
  checkMarketplaceSession: (marketplace: Marketplace) => request<MarketplaceSessionCheck>(`/api/marketplace-sessions/${encodeURIComponent(marketplace)}/check`, json('POST')),
  deleteMarketplaceSession: (marketplace: Marketplace) => request<SettingsData>(`/api/marketplace-sessions/${encodeURIComponent(marketplace)}`, json('DELETE')),
  testWebhook: () => request<{ delivered: boolean }>('/api/settings/webhook/test', { method: 'POST' }),
  testNtfy: () => request<{ delivered: boolean }>('/api/settings/ntfy/test', { method: 'POST' }),
  resetAiResults: () => request<{ ok: true; cleared: { relevance: number; shadowLog: number; detailSnapshots: number; verification: number } }>('/api/settings/ai/reset', { method: 'POST' }, 60_000),
  notifications: (options: { page?: number; pageSize?: number } = {}, signal?: AbortSignal) => request<{ notifications: NotificationRecord[]; pagination: { page: number; pageSize: number; total: number; hasNext: boolean } }>(`/api/notifications?page=${options.page ?? 1}&pageSize=${options.pageSize ?? 100}`, { signal }),
  connectorRuns: (options: { page?: number; pageSize?: number } = {}, signal?: AbortSignal) => request<{ runs: ConnectorRun[]; pagination: { page: number; pageSize: number; total: number; hasNext: boolean } }>(`/api/connector-runs?page=${options.page ?? 1}&pageSize=${options.pageSize ?? 100}`, { signal }),
  logs: (signal?: AbortSignal) => request<{ logs: LogEntry[] }>('/api/logs', { signal }),
  exportData: () => request<Record<string, unknown>>('/api/export'),
  backup: () => request<{ backup: string; message: string }>('/api/backup', { method: 'POST' }),
  improvementExport: (includePrivate: boolean) => fetchFile(`/api/export/improvement?includePrivate=${includePrivate}`, 15 * 60_000),
  systemUpdate: () => request<{ ok: true; message: string; steps: { command: string; success: boolean; output: string }[] }>('/api/system/update', { method: 'POST' }, 360_000),
};
