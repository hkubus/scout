import type { AnalyticsData, ConnectorRun, DashboardData, ListingAction, ListingDetail, ListingDecision, LogEntry, ManualSearchResponse, MarketListingSnapshot, MarketResearchData, MarketWatch, MarketWatchInput, MarketWatchTrend, Marketplace, MarketplaceSessionCheck, FeePresets, Flip, FlipImport, FlipListing, FlipOpportunity, FlipPhoto, ListingChannel, ListingCondition, ConnectedApp, FlipsData, NotificationPriority, NotificationRecord, OlxCategoryOption, PriceHistoryPoint, ResaleListingDraft, SearchFilters, SettingsData, VariantSuggestions, VerificationComparison, Watch, WatchAnalytics, Connector } from './types';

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

const inFlightGets = new Map<string, Promise<unknown>>();

/**
 * Stop sharing the GETs in flight now: a server event can make their responses
 * stale, so a request made after it must not get one of them. Callers that
 * already hold one keep it.
 */
export function forgetInFlightGets() {
  inFlightGets.clear();
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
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
  const dedupeKey = `${path}::${timeoutMs ?? 20_000}`;

  const existing = inFlightGets.get(dedupeKey);
  if (existing) return init?.signal ? abortable(existing as Promise<T>, init.signal) : existing as Promise<T>;

  // Keep the shared transport independent from any one component's abort signal.
  // Each caller still gets an abortable view of the same response below.
  const pending = fetchJson<T>(path, undefined, timeoutMs);
  inFlightGets.set(dedupeKey, pending);
  const clear = () => {
    if (inFlightGets.get(dedupeKey) === pending) inFlightGets.delete(dedupeKey);
  };
  pending.then(clear, clear);
  return init?.signal ? abortable(pending, init.signal) : pending;
}

/** How many deals Overview shows; the rest are one click away in Listings. */
export const TOP_DEALS = 20;

/**
 * Overview's Top deals request: Strong+ rows that are not hidden, passed or
 * filtered by AI, best first in the server's deal order (strength, untriaged
 * first, discount, newest), plus 5 spare rows so one hidden or passed on
 * Overview is backfilled at once. `total` counts every match.
 */
export const topDealsQuery = (marketplace?: Marketplace) => ({
  sort: 'deal',
  minStrength: 3,
  visibility: 'visible',
  aiFiltered: 'exclude',
  excludePassed: true,
  pageSize: TOP_DEALS + 5,
  ...(marketplace ? { marketplace } : {}),
} as const);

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
  listings: (options: { page?: number; pageSize?: number; marketplace?: Marketplace; q?: string; watchId?: string; sort?: 'newest' | 'strongest' | 'price' | 'deal'; decision?: ListingDecision | 'none'; visibility?: 'visible' | 'hidden' | 'all'; minStrength?: number; aiFiltered?: 'exclude' | 'include' | 'only'; excludePassed?: boolean } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    if (options.marketplace) params.set('marketplace', options.marketplace);
    if (options.q) params.set('q', options.q);
    if (options.watchId) params.set('watchId', options.watchId);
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
  saveFeePresets: (presets: FeePresets) => request<{ feePresets: FeePresets }>('/api/flips/fee-presets', json('PUT', presets)),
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
  createMarketWatch: (watch: MarketWatchInput) => request<{ watch: MarketWatch }>('/api/market-watches', json('POST', watch)),
  updateMarketWatch: (id: string, patch: Partial<Pick<MarketWatch, 'name' | 'query' | 'enabled' | 'intervalHours' | 'terms' | 'excluded' | 'condition' | 'sources' | 'minPrice' | 'maxPrice' | 'shippingOnly' | 'typoVariants' | 'olxCategory'>>) => request<{ ok: true }>(`/api/market-watches/${encodeURIComponent(id)}`, json('PATCH', patch)),
  deleteMarketWatch: (id: string) => request<{ ok: true }>(`/api/market-watches/${encodeURIComponent(id)}`, json('DELETE')),
  scanMarketWatch: (id: string) => request<{ queued: boolean; message: string }>(`/api/market-watches/${encodeURIComponent(id)}/scan`, { method: 'POST' }),
  marketWatchTrend: (id: string, days = 90, signal?: AbortSignal) => request<MarketWatchTrend>(`/api/market-watches/${encodeURIComponent(id)}/trend?days=${days}`, { signal }),
  marketListingSnapshot: (id: number, signal?: AbortSignal) => request<{ snapshot: MarketListingSnapshot | null }>(`/api/market-listings/${id}/snapshot`, { signal }),
  marketListingHistory: (id: number, signal?: AbortSignal) => request<{ points: PriceHistoryPoint[] }>(`/api/market-listings/${id}/history`, { signal }),
  captureMarketListingSnapshot: (id: number) => request<{ snapshot: MarketListingSnapshot | null }>(`/api/market-listings/${id}/snapshot`, { method: 'POST' }, 60_000),
  marketSnapshotImageUrl: (imageId: number) => `/api/market-snapshot-images/${imageId}`,
  deleteWatch: (id: string) => request<{ ok: true }>(`/api/watches/${encodeURIComponent(id)}`, json('DELETE')),
  listingDetail: (key: string, watchId?: string | null) => request<ListingDetail>(`/api/listing-detail?key=${encodeURIComponent(key)}${watchId ? `&watchId=${encodeURIComponent(watchId)}` : ''}`),
  externalPrice: (p: { key?: string; q?: string; price?: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (p.key) params.set('key', p.key);
    if (p.q) params.set('q', p.q.trim().slice(0, 240));
    if (typeof p.price === 'number' && Number.isFinite(p.price) && p.price > 0) params.set('price', String(p.price));
    return request<import('./types').ExternalPriceResponse>(`/api/external-price?${params}`, { signal });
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
