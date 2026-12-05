import Foundation

// Mirrors the subset of `src/types.ts` the iOS app reads. Server-controlled
// string unions are modelled as open string wrappers so a new marketplace,
// deal label, or status never breaks decoding of an otherwise valid payload.

public struct Marketplace: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let olx = Marketplace(rawValue: "OLX")
    public static let allegroLokalnie = Marketplace(rawValue: "Allegro Lokalnie")
    public static let vinted = Marketplace(rawValue: "Vinted")
    public static let all: [Marketplace] = [.olx, .allegroLokalnie, .vinted]
}

public struct DealLabel: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let exceptional = DealLabel(rawValue: "Exceptional")
    public static let veryStrong = DealLabel(rawValue: "Very strong")
    public static let strong = DealLabel(rawValue: "Strong")
    public static let watch = DealLabel(rawValue: "Watch")
}

public enum ListingDecision: String, Codable, Hashable, Sendable, CaseIterable {
    case buy, watch, pass
}

public struct Pagination: Codable, Hashable, Sendable {
    public var page: Int
    public var pageSize: Int
    public var total: Int
    public var hasNext: Bool

    public init(page: Int, pageSize: Int, total: Int, hasNext: Bool) {
        self.page = page
        self.pageSize = pageSize
        self.total = total
        self.hasNext = hasNext
    }
}

public struct ListingDescriptionVerification: Codable, Hashable, Sendable {
    public var decision: String
    public var confidence: Double
    public var summary: String
    public var issues: [String]
    public var evidence: [String]
}

public struct Listing: Codable, Hashable, Sendable {
    /// Global marketplace identity (`"<marketplace>:<listing id>"`).
    public var id: String
    public var marketplaceListingKey: String?
    /// Watch-specific identity; the same listing can appear under several watches.
    public var associationId: String?
    public var watchId: String?
    public var watchListingId: Int?
    public var title: String
    public var subtitle: String
    public var marketplace: Marketplace
    public var price: Double
    public var typical: Double?
    public var typicalSource: String?
    public var variantKey: String?
    public var variantLabel: String?
    public var variantSource: String?
    /// Signed percentage versus the typical asking price; negative is cheaper.
    public var belowTypical: Double?
    public var observed: String
    public var observedAt: String
    public var dealStrength: Double
    public var dealLabel: DealLabel
    public var image: String
    public var url: String
    public var watch: String
    public var condition: String?
    public var location: String?
    public var shippingAvailable: Bool?
    public var priceNegotiable: Bool?
    public var listingId: String?
    public var decision: ListingDecision?
    public var note: String?
    public var hidden: Bool?
    public var aiFiltered: Bool?
    public var aiDescriptionVerification: ListingDescriptionVerification?
    public var aiDescriptionVerificationAt: String?
    public var aiDescriptionVerificationStatus: String?
    public var aiDescriptionVerificationError: String?
    /// When Scout first saw the listing (for this watch).
    public var firstSeenAt: String?
    /// When the seller posted it, where the marketplace says (OLX). OLX's
    /// "newest" order is really "most recently refreshed", so this can be
    /// months before the listing reached the top of a scan.
    public var postedAt: String?
    /// The seller's latest refresh or paid bump (OLX).
    public var refreshedAt: String?
    /// Paid placement or highlight; nil when the marketplace doesn't say.
    public var promoted: Bool?
    /// `private` or `business` from the marketplace's own flag; nil when unknown.
    public var sellerType: String?
    /// Whole złoty that buying here and reselling on the same marketplace
    /// would net after buying costs and its seller fee, at the resale price in
    /// `resaleBasis` (older servers: at the typical). An estimate; nil without
    /// a typical or on older servers.
    public var estimatedNet: Double?
    /// The resale price and buying costs `estimatedNet` assumes. Nil on older servers.
    public var resaleBasis: ResaleBasis?
    /// The price is at or below the watch's target price. Missing on older servers.
    public var targetHit: Bool?
    /// Manual search with `scoreAgainst` only: this result priced against the
    /// matched watch's typical. Nil outside the watch's filters or on older servers.
    public var deal: SearchDeal?

    /// Unique per row in watch-scoped lists, where `id` can repeat.
    public var rowID: String { associationId ?? id }
    /// Key accepted by `/api/listing-detail` and `/api/listing-actions`.
    public var key: String { marketplaceListingKey ?? id }
    public var observedDate: Date? { ScoutDate.parse(observedAt) }
    public var postedDate: Date? { ScoutDate.parse(postedAt) }
    public var isBusinessSeller: Bool { sellerType == SellerType.business.rawValue }
    public var isTargetHit: Bool { targetHit == true }
    /// What follows the estimated net: "net at 88% of typical", or "net at typical" from older servers.
    public var estimatedNetSuffix: String { "net at \(resaleBasis?.label ?? "typical")" }
    /// Bumped well after posting (more than an hour later).
    public var bumpedDate: Date? {
        guard let posted = postedDate, let refreshed = ScoutDate.parse(refreshedAt), refreshed.timeIntervalSince(posted) > 3600 else { return nil }
        return refreshed
    }
    public var imageURL: URL? { image.isEmpty ? nil : URL(string: image) }
    public var webURL: URL? { URL(string: url) }
}

/// Where an estimated resale price comes from: the operator's own recent
/// sales of the model (`own-sales`), a linked research band's probable-sale
/// p25 (`sale-band`), or 88% of the typical asking price (`typical-haircut`).
public struct ResaleBasis: Codable, Hashable, Sendable {
    public var source: String
    /// Whole złoty.
    public var resalePrice: Double
    /// Own sales or band samples behind it; nil for the haircut.
    public var samples: Int?
    /// Buying costs assumed on top of the asking price, whole złoty.
    public var buyCosts: Double
    /// Plain words for the source, e.g. "your 2 recent sales".
    public var label: String

    public init(source: String, resalePrice: Double, samples: Int?, buyCosts: Double, label: String) {
        self.source = source
        self.resalePrice = resalePrice
        self.samples = samples
        self.buyCosts = buyCosts
        self.label = label
    }
}

public struct PriceHistoryPoint: Codable, Hashable, Sendable {
    public var price: Double
    public var observedAt: String
    public var date: Date? { ScoutDate.parse(observedAt) }
}

public struct ListingAction: Codable, Hashable, Sendable {
    public var decision: ListingDecision?
    public var note: String
    public var hidden: Bool
    public var updatedAt: String?

    public init(decision: ListingDecision?, note: String, hidden: Bool, updatedAt: String? = nil) {
        self.decision = decision
        self.note = note
        self.hidden = hidden
        self.updatedAt = updatedAt
    }
}

public struct ListingDetailSnapshot: Codable, Hashable, Sendable {
    public var title: String
    public var price: Double
    public var condition: String?
    public var location: String?
    public var url: String
    public var description: String?
    public var capturedAt: String
    public var verificationStatus: String?
}

public struct VariantGroup: Codable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var terms: String
    public var exclude: String?
}

public struct ListingDetail: Codable, Hashable, Sendable {
    public var listing: Listing
    public var history: [PriceHistoryPoint]
    public var action: ListingAction
    public var descriptionSnapshot: ListingDetailSnapshot?
    public var firstSeenAt: String
    public var lastSeenAt: String
    public var verificationModel: String?
    public var variantGroups: [VariantGroup]?
}

public struct WatchVariantStat: Codable, Hashable, Sendable {
    public var key: String
    public var label: String
    public var samples: Int
    public var targetSamples: Int
    public var observationHours: Double
    public var readiness: Double
    public var typical: Double?
}

public struct WatchDealCounts: Codable, Hashable, Sendable {
    public var exceptional: Int
    public var veryStrong: Int
    public var strong: Int
    public var total: Int { exceptional + veryStrong + strong }
}

public struct Watch: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var query: String
    public var terms: String
    public var excluded: String
    public var sources: [Marketplace]
    public var location: String
    public var condition: String
    public var samples: Int
    public var targetSamples: Int
    public var observationHours: Double
    /// 0–100.
    public var readiness: Double
    /// `Learning`, `Ready`, `Paused`, or `Archived`.
    public var status: String
    /// Minutes between scans.
    public var interval: Double
    public var sourceIntervals: [String: Double]?
    public var nextScan: String
    public var enabled: Bool
    public var exactUrls: [String]
    public var sensitivity: Double
    public var shippingOnly: Bool
    public var typoVariants: Bool
    public var aiRelevance: Bool
    public var variantGroups: [VariantGroup]
    public var variants: [WatchVariantStat]
    public var dealCounts: WatchDealCounts
    /// PLN. The typical asking price the latest scan scored against. Only on
    /// a watch without model variants (one with variants has a typical per
    /// variant); nil until scored, and missing on older servers.
    public var typical: Double?
    /// `own-history`, or `reference-band` (the research series' band while
    /// the watch is learning). Missing on older servers.
    public var typicalSource: String?
    /// PLN. Middle half of the current baseline's prices (the band's for a
    /// `reference-band` typical).
    public var p25: Double?
    public var p75: Double?
    /// PLN. The deviation score's denominator, from the current baseline
    /// (what the next scan scores against); for a listing already scored,
    /// (typical − price) / robustScale only approximates its deviation.
    public var robustScale: Double?
    public var referenceMarketWatchId: String?
    public var minPrice: Double?
    public var maxPrice: Double?
    public var archivedAt: String?
    /// OLX scans only search this category; nil searches all of OLX.
    public var olxCategory: OlxCategory?
    /// `private` or `business`; nil is any seller. Missing on older servers.
    public var sellerType: String?
    /// Skip paid placements and highlights. Missing on older servers.
    public var ignorePromoted: Bool?
    /// PLN. A listing at or below this alerts at once, even while learning.
    /// nil is no target; missing on older servers.
    public var targetPrice: Double?
    /// PLN. Deal alerts also need the listing this far below typical; target
    /// hits ignore it. nil is no floor; missing on older servers.
    public var minSaving: Double?

    public var isArchived: Bool { archivedAt != nil || status == "Archived" }
}

/// An OLX category picked from OLX's own hit counts for a query. `path` is
/// OLX's slug path; only `id` is sent to OLX.
public struct OlxCategory: Codable, Hashable, Sendable {
    public var id: Int
    public var label: String
    public var path: String

    public init(id: Int, label: String, path: String) {
        self.id = id
        self.label = label
        self.path = path
    }

    /// `elektronika/komputery/podzespoly-i-czesci` → `elektronika › komputery › podzespoly i czesci`
    public var readablePath: String {
        path.split(separator: "/").map { $0.replacingOccurrences(of: "-", with: " ") }.joined(separator: " › ")
    }
}

/// One row of `GET /api/marketplaces/olx/categories`.
public struct OlxCategoryOption: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var label: String
    public var path: String
    /// OLX hits for the query in this category, including subcategories.
    public var count: Int

    public var category: OlxCategory { OlxCategory(id: id, label: label, path: path) }
    public var depth: Int { path.split(separator: "/").count }
}

public struct WatchAnalyticsPoint: Codable, Hashable, Sendable {
    public var date: String
    public var medianPrice: Double?
    public var lowerPrice: Double?
    public var upperPrice: Double?
    public var listingCount: Int
    public var day: Date? { ScoutDate.parse(date) }
}

public struct WatchAnalyticsSource: Codable, Hashable, Sendable {
    public var source: Marketplace
    public var medianPrice: Double?
    public var listingCount: Int
    public var strongDealCount: Int
}

public struct WatchAnalytics: Codable, Hashable, Sendable {
    public struct Current: Codable, Hashable, Sendable {
        public var medianPrice: Double?
        public var lowerPrice: Double?
        public var upperPrice: Double?
        public var minPrice: Double?
        public var maxPrice: Double?
        public var listingCount: Int
        public var strongDealCount: Int
        public var strongDealRate: Double?
    }

    public var watchId: String
    public var watchName: String
    public var rangeDays: Int
    public var firstObservedAt: String?
    public var lastObservedAt: String?
    public var totalObservations: Int
    public var current: Current
    public var medianChangePercent: Double?
    public var points: [WatchAnalyticsPoint]
    public var sources: [WatchAnalyticsSource]
    /// This watch's recorded negotiations, all time. Nil with none, and on
    /// older servers.
    public var negotiations: NegotiationFigures?
}

/// An MCP client or agent let in over OAuth from its own settings. Its token
/// works on Scout's MCP server only; disconnecting revokes it at once.
public struct ConnectedApp: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var name: String
    public var connectedAt: String
    public var lastUsedAt: String?

    public init(id: Int, name: String, connectedAt: String, lastUsedAt: String? = nil) {
        self.id = id
        self.name = name
        self.connectedAt = connectedAt
        self.lastUsedAt = lastUsedAt
    }
}

public struct Connector: Codable, Hashable, Sendable {
    public var name: String
    /// `marketplace`, `discord`, or `ntfy`.
    public var kind: String
    /// `OK`, `Warning`, `Degraded`, or `Idle`.
    public var status: String
    public var detail: String
    public var lastSuccess: String
    public var color: String
    public var requests: Int
    public var latency: String
}

public struct DashboardStats: Codable, Hashable, Sendable {
    public var watching: Int
    public var newToday: Int
    public var strongDeals: Int
}

public struct DashboardData: Codable, Hashable, Sendable {
    public var listings: [Listing]
    public var watches: [Watch]
    public var connectors: [Connector]
    public var stats: DashboardStats
    public var lastScan: String
    public var lastScanTime: String
}

public struct ListingsPage: Codable, Hashable, Sendable {
    public var listings: [Listing]
    public var pagination: Pagination
}

public struct Health: Codable, Hashable, Sendable {
    public var status: String
    public var service: String?
    public var version: String?
    public var now: String?
}

public struct Readiness: Codable, Hashable, Sendable {
    public struct Connectors: Codable, Hashable, Sendable {
        public var degraded: [String]
        public var degradedCount: Int
    }

    public struct Scheduler: Codable, Hashable, Sendable {
        public var lastTickAt: String?
        public var healthy: Bool
    }

    /// `ready` when the server answered 200, otherwise the reported status.
    public var status: String
    public var scheduler: Scheduler?
    public var connectors: Connectors?
    public var isReady: Bool { status == "ready" }
}

public struct ScanQueued: Codable, Hashable, Sendable {
    public var queued: Bool
    public var message: String
}

public struct WatchPatch: Codable, Hashable, Sendable {
    public var enabled: Bool?
    public var archived: Bool?

    public init(enabled: Bool? = nil, archived: Bool? = nil) {
        self.enabled = enabled
        self.archived = archived
    }
}

public enum ListingSort: String, Codable, Hashable, Sendable, CaseIterable {
    case newest, strongest, price
}

public enum ListingVisibility: String, Codable, Hashable, Sendable, CaseIterable {
    case visible, hidden, all
}

public struct ListingsQuery: Hashable, Sendable {
    public var page: Int
    public var pageSize: Int
    public var marketplace: Marketplace?
    public var search: String
    public var watchId: String?
    public var sort: ListingSort
    public var decision: ListingDecision?
    public var visibility: ListingVisibility
    /// Lowest deal strength (1-5) to include; nil includes every tier.
    public var minStrength: Int?

    public init(
        page: Int = 1,
        pageSize: Int = 50,
        marketplace: Marketplace? = nil,
        search: String = "",
        watchId: String? = nil,
        sort: ListingSort = .newest,
        decision: ListingDecision? = nil,
        visibility: ListingVisibility = .visible,
        minStrength: Int? = nil
    ) {
        self.page = page
        self.pageSize = pageSize
        self.marketplace = marketplace
        self.search = search
        self.watchId = watchId
        self.sort = sort
        self.decision = decision
        self.visibility = visibility
        self.minStrength = minStrength
    }

    var queryItems: [URLQueryItem] {
        var items = [
            URLQueryItem(name: "page", value: String(page)),
            URLQueryItem(name: "pageSize", value: String(pageSize)),
            URLQueryItem(name: "sort", value: sort.rawValue),
            URLQueryItem(name: "visibility", value: visibility.rawValue),
        ]
        if let marketplace { items.append(URLQueryItem(name: "marketplace", value: marketplace.rawValue)) }
        let trimmed = search.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { items.append(URLQueryItem(name: "q", value: String(trimmed.prefix(240)))) }
        if let watchId { items.append(URLQueryItem(name: "watchId", value: watchId)) }
        if let decision { items.append(URLQueryItem(name: "decision", value: decision.rawValue)) }
        if let minStrength { items.append(URLQueryItem(name: "minStrength", value: String(minStrength))) }
        return items
    }
}

// MARK: - Manual search

public enum SearchCondition: String, Codable, Hashable, Sendable, CaseIterable {
    case any = "Any", new = "New", used = "Used"
}

public enum SellerType: String, Codable, Hashable, Sendable, CaseIterable {
    case `private`, business
}

/// Body of `POST /api/search`: a one-off marketplace search that neither
/// creates a watch nor touches any watch's price history.
public struct SearchFilters: Codable, Hashable, Sendable {
    public var query: String
    public var terms: String
    public var excluded: String
    public var sources: [Marketplace]
    public var minPrice: Double?
    public var maxPrice: Double?
    public var shippingOnly: Bool
    public var condition: SearchCondition
    public var location: String
    /// Seller type. OLX filters it natively; Vinted listings are dropped only
    /// when their flag is known to be the other type.
    public var ownerType: SellerType?
    /// OLX only: search a single category.
    public var olxCategory: OlxCategory?
    /// 1-based marketplace result page; the server caps it at 10.
    public var page: Int
    /// Correlates the streamed `search` progress events with this request.
    public var searchId: String?
    public var aiRelevance: Bool
    /// `"auto"` or a watch id: price each result against that watch's learned
    /// typical. Older servers ignore it.
    public var scoreAgainst: String?

    public init(
        query: String = "",
        terms: String = "",
        excluded: String = "",
        sources: [Marketplace] = Marketplace.all,
        minPrice: Double? = nil,
        maxPrice: Double? = nil,
        shippingOnly: Bool = false,
        condition: SearchCondition = .any,
        location: String = "",
        ownerType: SellerType? = nil,
        page: Int = 1,
        searchId: String? = nil,
        aiRelevance: Bool = true,
        olxCategory: OlxCategory? = nil,
        scoreAgainst: String? = nil
    ) {
        self.query = query
        self.terms = terms
        self.excluded = excluded
        self.sources = sources
        self.minPrice = minPrice
        self.maxPrice = maxPrice
        self.shippingOnly = shippingOnly
        self.condition = condition
        self.location = location
        self.ownerType = ownerType
        self.page = page
        self.searchId = searchId
        self.aiRelevance = aiRelevance
        self.olxCategory = olxCategory
        self.scoreAgainst = scoreAgainst
    }

    /// The price range the server accepts: both bounds optional, minimum ≥ 0,
    /// maximum > 0, and minimum not above maximum.
    public var hasValidPriceRange: Bool {
        if let minPrice, minPrice < 0 { return false }
        if let maxPrice, maxPrice <= 0 { return false }
        if let minPrice, let maxPrice, minPrice > maxPrice { return false }
        return true
    }

    public var canSearch: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sources.isEmpty && hasValidPriceRange
    }

    /// Trimmed copy for sending, with the web UI's `Polska` location default.
    func normalized() -> SearchFilters {
        var copy = self
        copy.query = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(240))
        copy.terms = terms.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.excluded = excluded.trimmingCharacters(in: .whitespacesAndNewlines)
        let place = location.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.location = place.isEmpty ? "Polska" : place
        // The category only means something while OLX is searched.
        if !sources.contains(.olx) { copy.olxCategory = nil }
        return copy
    }
}

public struct SearchSourceStatus: Codable, Hashable, Sendable {
    public var source: Marketplace
    /// `ok`, `error`, or the client-side placeholder `searching`.
    public var status: String
    public var count: Int
    public var pendingShipping: Int
    public var durationMs: Double
    public var message: String

    public init(source: Marketplace, status: String, count: Int, pendingShipping: Int, durationMs: Double, message: String) {
        self.source = source
        self.status = status
        self.count = count
        self.pendingShipping = pendingShipping
        self.durationMs = durationMs
        self.message = message
    }

    public static func searching(_ source: Marketplace) -> SearchSourceStatus {
        SearchSourceStatus(source: source, status: "searching", count: 0, pendingShipping: 0, durationMs: 0, message: "Searching…")
    }
}

public struct ManualSearchResponse: Codable, Hashable, Sendable {
    public var listings: [Listing]
    public var sources: [SearchSourceStatus]
    /// The watch the results were priced against; nil when none matched,
    /// when `scoreAgainst` was not sent, or on older servers.
    public var scoredAgainst: SearchScoredAgainst? = nil
}

/// A manual-search result priced against a watch's baseline, as the watch's
/// scan would score it. Asking prices, not sales.
public struct SearchDeal: Codable, Hashable, Sendable {
    /// Nil while the watch is still learning its typical.
    public var typical: Double?
    /// Percent below the typical; negative above it.
    public var discountPercent: Double?
    public var deviation: Double?
    /// The feed's deal strength: 5 Exceptional … 2 Watch, 1 at or above typical.
    public var tier: Int?
    public var label: DealLabel?
    /// Clears the watch's deal bar, as a scan decides.
    public var qualifies: Bool
    /// `own-history`, `reference-band` or `learning`.
    public var basis: String
    public var variantKey: String?
    public var variantLabel: String?

    public init(typical: Double?, discountPercent: Double?, deviation: Double?, tier: Int?, label: DealLabel?, qualifies: Bool, basis: String, variantKey: String? = nil, variantLabel: String? = nil) {
        self.typical = typical
        self.discountPercent = discountPercent
        self.deviation = deviation
        self.tier = tier
        self.label = label
        self.qualifies = qualifies
        self.basis = basis
        self.variantKey = variantKey
        self.variantLabel = variantLabel
    }

    /// Below a known typical by enough to show as a whole percent.
    public var isBelowTypical: Bool { typical != nil && (discountPercent ?? 0) >= 0.5 }
}

/// Which watch a manual search was priced against.
public struct SearchScoredAgainst: Codable, Hashable, Sendable {
    public var watchId: String
    public var name: String
    /// `exact`, `variant`, `broader` or `narrower`; nil when a named watch does not match the query.
    public var match: String?
    public var notes: [String]
}

/// Payload of the `search` server-sent event: one marketplace finished.
public struct SearchProgressEvent: Codable, Hashable, Sendable {
    public var searchId: String
    public var page: Int
    public var source: Marketplace
    public var status: SearchSourceStatus
    public var listings: [Listing]
}

extension Array where Element == Listing {
    /// Merges streamed or paged results by listing id, cheapest first.
    public func mergingSearchResults(_ incoming: [Listing]) -> [Listing] {
        var byID: [String: Listing] = [:]
        var order: [String] = []
        for listing in self + incoming {
            if byID[listing.id] == nil { order.append(listing.id) }
            byID[listing.id] = listing
        }
        return order.compactMap { byID[$0] }.sorted { $0.price < $1.price }
    }
}
