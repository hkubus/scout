import Foundation

// The flip ledger (`/api/flips`); mirrors `src/profit.ts` and the `Flip`
// types in `src/types.ts`. This is the operator's private bookkeeping: it is
// display-only and never feeds Scout's market statistics or alerts.

/// Where an item was bought or sold. Open like `Marketplace`, so a channel a
/// newer server adds never breaks decoding.
public struct FlipChannel: RawRepresentable, Codable, Hashable, Sendable, Identifiable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public var id: String { rawValue }

    public static let olx = FlipChannel(rawValue: "OLX")
    public static let allegroLokalnie = FlipChannel(rawValue: "Allegro Lokalnie")
    public static let vinted = FlipChannel(rawValue: "Vinted")
    public static let other = FlipChannel(rawValue: "Other")
    public static let all: [FlipChannel] = [.olx, .allegroLokalnie, .vinted, .other]
    /// The platforms DAC7 counts are shown for.
    public static let platforms: [FlipChannel] = [.olx, .allegroLokalnie, .vinted]

    public init(_ marketplace: Marketplace) {
        self.init(rawValue: marketplace.rawValue)
    }

    /// Default seller fee as of 2026-09, explained for the fee settings.
    public var feeNote: String {
        switch self {
        case .olx: "Standard listing with OLX Przesyłka: no seller fee. If you use “Zapłać, jeśli sprzedasz”, enter its rate (about 6–10% in Elektronika)."
        case .allegroLokalnie: "Kup teraz or auction in Elektronika: 4,9% (7,9% in other categories). Free local listings: 0%."
        case .vinted: "No seller fee; the buyer pays buyer protection."
        default: "Anything else, e.g. a sale in person."
        }
    }
}

public struct FeePreset: Codable, Hashable, Sendable {
    /// Seller commission as a percentage of the sale price.
    public var percent: Double
    /// Fixed seller fee per sale, in PLN.
    public var fixed: Double
    /// Buying here on top of the asking price, as a percentage (buyer protection). Nil from older servers.
    public var buyPercent: Double?
    /// Fixed buying cost per purchase (shipping), in PLN. Nil from older servers.
    public var buyFixed: Double?
    /// Most the buying cost can come to, in PLN (OLX caps its buyer fee). Nil: no cap.
    public var buyMax: Double?

    public init(percent: Double, fixed: Double, buyPercent: Double? = nil, buyFixed: Double? = nil, buyMax: Double? = nil) {
        self.percent = percent
        self.fixed = fixed
        self.buyPercent = buyPercent
        self.buyFixed = buyFixed
        self.buyMax = buyMax
    }
}

/// Seller fee presets keyed by channel, as `GET /api/flips` sends them.
public struct FeePresets: Hashable, Sendable {
    public var byChannel: [FlipChannel: FeePreset]

    public init(_ byChannel: [FlipChannel: FeePreset]) {
        self.byChannel = byChannel
    }

    /// Private-seller defaults as of 2026-09 (see `src/profit.ts`).
    public static let defaults = FeePresets([
        .olx: FeePreset(percent: 0, fixed: 0, buyPercent: 4.6, buyFixed: 3.99, buyMax: 70),
        .allegroLokalnie: FeePreset(percent: 4.9, fixed: 0, buyPercent: 0, buyFixed: 0),
        .vinted: FeePreset(percent: 0, fixed: 0, buyPercent: 5, buyFixed: 16),
        .other: FeePreset(percent: 0, fixed: 0, buyPercent: 0, buyFixed: 0),
    ])

    public subscript(channel: FlipChannel) -> FeePreset {
        get { byChannel[channel] ?? Self.defaults.byChannel[channel] ?? FeePreset(percent: 0, fixed: 0) }
        set { byChannel[channel] = newValue }
    }
}

extension FeePresets: Codable {
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode([String: FeePreset].self)
        var byChannel = Self.defaults.byChannel
        for (key, value) in raw { byChannel[FlipChannel(rawValue: key)] = value }
        self.init(byChannel)
    }

    /// The server's PUT accepts exactly the four known channels.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(Dictionary(uniqueKeysWithValues: FlipChannel.all.map { ($0.rawValue, self[$0]) }))
    }
}

public struct Flip: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var title: String
    /// `Marketplace:listingId` of the listing it was bought from, when known.
    public var listingKey: String?
    public var watchId: String?
    public var buyChannel: FlipChannel
    /// `YYYY-MM-DD`.
    public var boughtOn: String
    public var buyPrice: Double
    /// Shipping in, buyer fees, repairs.
    public var buyCosts: Double
    /// Where it is listed for sale; drives the delist checklist.
    public var listedOn: [FlipChannel]
    public var soldOn: String?
    public var saleChannel: FlipChannel?
    public var salePrice: Double?
    /// Fixed when the sale was recorded, so later preset edits don't change it.
    public var saleFee: Double?
    /// Shipping or packaging the seller paid.
    public var saleCosts: Double?
    /// Channels already taken down after the sale.
    public var delisted: [FlipChannel]
    public var note: String
    public var createdAt: String
    public var updatedAt: String
    /// What to post; filled into the marketplace forms by the browser extension.
    public var listing: FlipListing?
    /// Listing photos in posting order. Missing on older servers.
    public var photos: [FlipPhoto]?
    /// Marked "Ready to list": an MCP agent posts it on the `ready` channels.
    /// Missing on older servers.
    public var readyToList: Bool?
    /// Each picked marketplace and how posting went; listed ones stay after a cancel.
    public var listingChannels: [FlipListingChannel]?
    /// The draft's revision, which triggers agents to check in again on change.
    public var listingRevisedAt: String?

    public var isSold: Bool { soldOn != nil && salePrice != nil }
    public var cost: Double { Profit.cost(buyPrice: buyPrice, buyCosts: buyCosts) }
    /// Realised net profit, or nil while unsold.
    public var net: Double? {
        Profit.net(buyPrice: buyPrice, buyCosts: buyCosts, salePrice: salePrice, saleFee: saleFee, saleCosts: saleCosts)
    }

    /// Other platforms it is still listed on after the sale.
    public var stillListedElsewhere: [FlipChannel] {
        guard isSold else { return [] }
        return listedOn.filter { $0 != saleChannel && !delisted.contains($0) }
    }
}

/// Listing condition values accepted by Scout and mapped to OLX, Allegro Lokalnie, and Vinted.
public enum ListingCondition: String, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case newWithTags = "new-with-tags"
    case new = "new"
    case likeNew = "like-new"
    case good = "good"
    case damaged = "damaged"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .newWithTags: "New with tags"
        case .new: "New"
        case .likeNew: "Used, like new"
        case .good: "Used, good"
        case .damaged: "Damaged / for parts"
        }
    }

    public func marketplaceLabel(for channel: FlipChannel) -> String? {
        switch (self, channel) {
        case (.newWithTags, .olx): "Nowe"
        case (.newWithTags, .allegroLokalnie): "Nowy"
        case (.newWithTags, .vinted): "Nowy z metką"
        case (.new, .olx): "Nowe"
        case (.new, .allegroLokalnie): "Nowy"
        case (.new, .vinted): "Nowy bez metki"
        case (.likeNew, .olx): "Używane"
        case (.likeNew, .allegroLokalnie): "Używany"
        case (.likeNew, .vinted): "Bardzo dobry"
        case (.good, .olx): "Używane"
        case (.good, .allegroLokalnie): "Używany"
        case (.good, .vinted): "Dobry"
        case (.damaged, .olx): "Uszkodzone"
        case (.damaged, .allegroLokalnie): "Uszkodzony"
        case (.damaged, .vinted): "Zadowalający"
        default: nil
        }
    }

    /// Marketplace wording summary for the editor footer.
    public var marketplaceSummary: String {
        FlipChannel.platforms.compactMap { channel in
            marketplaceLabel(for: channel).map { "\(channel.rawValue): \($0)" }
        }.joined(separator: " · ")
    }
}

/// Vinted's parcel sizes, mirroring `PARCEL_SIZES` in `src/profit.ts`.
public enum ParcelSize: String, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case small
    case medium
    case large

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .small: "Small (fits a shoebox)"
        case .medium: "Medium (a larger box)"
        case .large: "Large (a moving box)"
        }
    }

    public var shortLabel: String {
        switch self {
        case .small: "Small"
        case .medium: "Medium"
        case .large: "Large"
        }
    }
}

public struct FlipListing: Codable, Hashable, Sendable {
    public var title: String
    public var description: String
    /// `new-with-tags`, `new`, `like-new`, `good`, or `damaged`.
    public var condition: String?
    public var category: String?
    public var prices: [String: Double]
    public var basePrice: Double?
    /// Missing on older servers.
    public var delivery: FlipDelivery?

    public init(title: String, description: String, condition: String?, category: String? = nil, prices: [String: Double], basePrice: Double?, delivery: FlipDelivery? = nil) {
        self.title = title
        self.description = description
        self.condition = condition
        self.category = category
        self.prices = prices
        self.basePrice = basePrice
        self.delivery = delivery
    }

    /// The asking price a channel is posted at: its own, else the base price.
    public func price(on channel: FlipChannel) -> Double? {
        prices[channel.rawValue] ?? basePrice
    }

    /// Plain text for pasting into marketplace apps when listing manually.
    public var copyableText: String {
        [title.trimmingCharacters(in: .whitespacesAndNewlines), description.trimmingCharacters(in: .whitespacesAndNewlines)]
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")
    }

    /// Normalizes fields to match the strict server schema (`PUT /api/flips/:id/listing`).
    public func normalized() -> FlipListing {
        let trimmedTitle = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        let trimmedDescription = String(description.prefix(9000))
        let cleanCondition = condition?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanCategory = category?.trimmingCharacters(in: .whitespacesAndNewlines)
        let allowedChannels = Set(FlipChannel.all.map(\.rawValue))
        var cleanPrices: [String: Double] = [:]
        for (channel, value) in prices where allowedChannels.contains(channel) && value.isFinite && value > 0 && value <= Profit.maxAmount {
            cleanPrices[channel] = value
        }
        let cleanBasePrice = basePrice.flatMap { $0.isFinite && $0 > 0 && $0 <= Profit.maxAmount ? $0 : nil }
        let cleanDelivery = delivery.map { item in
            let size = item.parcelSize?.trimmingCharacters(in: .whitespacesAndNewlines)
            return FlipDelivery(shipping: item.shipping, pickup: item.pickup, parcelSize: (size?.isEmpty == false) ? size : nil)
        }
        return FlipListing(
            title: trimmedTitle,
            description: trimmedDescription,
            condition: (cleanCondition?.isEmpty == false) ? cleanCondition : nil,
            category: (cleanCategory?.isEmpty == false) ? String(cleanCategory!.prefix(80)) : nil,
            prices: cleanPrices,
            basePrice: cleanBasePrice,
            delivery: cleanDelivery
        )
    }

    // The server's strict Zod schema requires `condition` and `basePrice` to be
    // present (JSON null when unset), while `category` must be omitted when unset.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(title, forKey: .title)
        try container.encode(description, forKey: .description)
        try container.encode(condition, forKey: .condition)
        if let category = category?.trimmingCharacters(in: .whitespacesAndNewlines), !category.isEmpty {
            try container.encode(String(category.prefix(80)), forKey: .category)
        }
        try container.encode(prices, forKey: .prices)
        try container.encode(basePrice, forKey: .basePrice)
        try container.encodeIfPresent(delivery, forKey: .delivery)
    }

    private enum CodingKeys: String, CodingKey {
        case title, description, condition, category, prices, basePrice, delivery
    }
}

public struct FlipDelivery: Codable, Hashable, Sendable {
    public var shipping: Bool
    public var pickup: Bool
    /// `small`, `medium` or `large`; Vinted asks for it.
    public var parcelSize: String?

    public init(shipping: Bool = false, pickup: Bool = false, parcelSize: String? = nil) {
        self.shipping = shipping
        self.pickup = pickup
        self.parcelSize = parcelSize
    }

    // The server's strict Zod schema requires `parcelSize` to be present (JSON null when unset).
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(shipping, forKey: .shipping)
        try container.encode(pickup, forKey: .pickup)
        try container.encode(parcelSize, forKey: .parcelSize)
    }

    private enum CodingKeys: String, CodingKey {
        case shipping, pickup, parcelSize
    }
}

/// Optional notes sent to `POST /api/flips/:id/listing-draft` when a flip has no tracked source listing.
public struct ListingDraftNotes: Codable, Hashable, Sendable {
    public var title: String?
    public var description: String?
    public var condition: String?

    public init(title: String? = nil, description: String? = nil, condition: String? = nil) {
        self.title = title
        self.description = description
        self.condition = condition
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let title {
            let trimmed = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
            if !trimmed.isEmpty { try container.encode(trimmed, forKey: .title) }
        }
        if let description {
            try container.encode(String(description.prefix(9000)), forKey: .description)
        }
        if let condition = condition?.trimmingCharacters(in: .whitespacesAndNewlines), !condition.isEmpty {
            try container.encode(condition, forKey: .condition)
        }
    }

    private enum CodingKeys: String, CodingKey { case title, description, condition }
}

/// A resale listing drafted by AI (or copied from the original listing when AI is not configured).
public struct ResaleListingDraft: Codable, Hashable, Sendable {
    public struct Source: Codable, Hashable, Sendable {
        public var marketplace: String
        public var title: String
        public var url: String
        public var description: String?

        public init(marketplace: String, title: String, url: String, description: String? = nil) {
            self.marketplace = marketplace
            self.title = title
            self.url = url
            self.description = description
        }
    }

    public var title: String
    public var description: String
    public var condition: String?
    public var category: String
    /// `"ai"` when OpenRouter rewrote it, `"copy"` when copied from the original text.
    public var method: String
    /// The listing it was bought through; nil when written from the operator's notes.
    public var source: Source?

    public init(title: String, description: String, condition: String?, category: String, method: String, source: Source? = nil) {
        self.title = title
        self.description = description
        self.condition = condition
        self.category = category
        self.method = method
        self.source = source
    }
}

/// Response of `POST /api/flips/:id/listing-draft`.
public struct FlipListingDraftResult: Codable, Hashable, Sendable {
    public var draft: ResaleListingDraft
    public var photosAdded: Int
    public var flip: Flip

    public init(draft: ResaleListingDraft, photosAdded: Int, flip: Flip) {
        self.draft = draft
        self.photosAdded = photosAdded
        self.flip = flip
    }
}

/// Body of `PUT /api/flips/:id/photos/order`.
struct FlipPhotoOrderBody: Encodable {
    var ids: [Int]
}

/// How posting a flip on one marketplace went. Open like `FlipChannel`.
public struct ListingStatus: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let ready = ListingStatus(rawValue: "ready")
    public static let listed = ListingStatus(rawValue: "listed")
    public static let failed = ListingStatus(rawValue: "failed")
    public static let declined = ListingStatus(rawValue: "declined")

    public var label: String {
        switch self {
        case .ready: "Waiting for agent"
        case .listed: "Listed"
        case .failed: "Failed"
        case .declined: "Declined"
        default: rawValue.capitalized
        }
    }
}

public struct FlipListingChannel: Codable, Hashable, Sendable, Identifiable {
    public var channel: FlipChannel
    public var status: ListingStatus
    /// The live listing, once listed.
    public var url: String?
    public var error: String?
    public var updatedAt: String
    public var id: String { channel.rawValue }
}

/// Body of `PUT /api/flips/:id/ready`.
struct ReadyToListBody: Encodable {
    var channels: [FlipChannel]
}

/// "Ready to list", mirroring `readyToListGaps` in `src/profit.ts`.
public enum ReadyToList {
    /// What a draft still needs before it can be posted on `channels`, in
    /// plain words; empty when it's complete.
    public static func gaps(listing: FlipListing?, photoCount: Int, channels: [FlipChannel]) -> [String] {
        var gaps: [String] = []
        let blank = { (text: String?) in (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if blank(listing?.title) { gaps.append("a title") }
        if blank(listing?.description) { gaps.append("a description") }
        if listing?.condition == nil { gaps.append("the condition") }
        let unpriced = channels.filter { (listing?.price(on: $0) ?? 0) <= 0 }
        if !unpriced.isEmpty { gaps.append("a price for \(joined(unpriced.map(\.rawValue)))") }
        let delivery = listing?.delivery ?? FlipDelivery()
        let undelivered = channels.filter { $0 != .vinted && !delivery.shipping && !delivery.pickup }
        if !undelivered.isEmpty { gaps.append("shipping or pickup for \(joined(undelivered.map(\.rawValue)))") }
        if channels.contains(.vinted) && delivery.parcelSize == nil { gaps.append("the parcel size for Vinted") }
        if photoCount < 1 { gaps.append("at least one photo") }
        return gaps
    }

    public static func message(_ gaps: [String]) -> String {
        "Before it can be listed, add \(joined(gaps))."
    }

    public enum SaveOrder: Equatable, Sendable {
        /// Save the listing draft first, then mark ready.
        case saveThenMarkReady
        /// Update ready channels first, then save the listing draft.
        case markReadyThenSave
        /// Cancel ready first (keeping listed channels), save the draft, then mark ready again.
        case cancelThenSaveThenMarkReady
    }

    /// Plans the API call order to apply both a listing edit and a channel
    /// selection when marking or updating "Ready to list", so the server's
    /// completeness check never rejects a valid transition.
    public static func saveOrder(
        currentlyReady: Bool,
        oldListing: FlipListing?,
        oldChannels: [FlipChannel],
        newListing: FlipListing,
        newChannels: [FlipChannel],
        photoCount: Int
    ) -> SaveOrder {
        guard currentlyReady else { return .saveThenMarkReady }
        if gaps(listing: newListing, photoCount: photoCount, channels: oldChannels).isEmpty {
            return .saveThenMarkReady
        }
        if gaps(listing: oldListing, photoCount: photoCount, channels: newChannels).isEmpty {
            return .markReadyThenSave
        }
        return .cancelThenSaveThenMarkReady
    }

    static func joined(_ items: [String]) -> String {
        items.count < 2 ? items.joined() : items.dropLast().joined(separator: ", ") + " and " + items[items.count - 1]
    }
}

public struct FlipPhoto: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var mime: String
    public var byteSize: Int
}

public struct FlipsData: Codable, Hashable, Sendable {
    public var flips: [Flip]
    public var feePresets: FeePresets
}

/// Body of `POST /api/flips` and the buy side of an edit.
public struct FlipDraft: Codable, Hashable, Sendable {
    public var title: String
    public var listingKey: String?
    public var watchId: String?
    public var buyChannel: FlipChannel
    public var boughtOn: String
    public var buyPrice: Double
    public var buyCosts: Double
    public var listedOn: [FlipChannel]
    public var note: String

    public init(
        title: String = "",
        listingKey: String? = nil,
        watchId: String? = nil,
        buyChannel: FlipChannel = .olx,
        boughtOn: String = Profit.today(),
        buyPrice: Double = 0,
        buyCosts: Double = 0,
        listedOn: [FlipChannel] = [],
        note: String = ""
    ) {
        self.title = title
        self.listingKey = listingKey
        self.watchId = watchId
        self.buyChannel = buyChannel
        self.boughtOn = boughtOn
        self.buyPrice = buyPrice
        self.buyCosts = buyCosts
        self.listedOn = listedOn
        self.note = note
    }

    public init(flip: Flip) {
        self.init(title: flip.title, listingKey: flip.listingKey, watchId: flip.watchId, buyChannel: flip.buyChannel, boughtOn: flip.boughtOn, buyPrice: flip.buyPrice, buyCosts: flip.buyCosts, listedOn: flip.listedOn, note: flip.note)
    }

    /// "I bought this" from a listing: its title, platform and price, today.
    public init(listing: Listing, extraCosts: Double = 0) {
        self.init(
            title: String(listing.title.prefix(200)),
            listingKey: listing.key,
            watchId: listing.watchId,
            buyChannel: FlipChannel(listing.marketplace),
            buyPrice: listing.price,
            buyCosts: extraCosts
        )
    }

    public var validationError: String? {
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Name the item." }
        if !Profit.isDate(boughtOn) { return "Enter the purchase date." }
        if !buyPrice.isFinite || buyPrice < 0 || !buyCosts.isFinite || buyCosts < 0 { return "Prices can't be negative." }
        return nil
    }

    func normalized() -> FlipDraft {
        var copy = self
        copy.title = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        copy.note = String(note.trimmingCharacters(in: .whitespacesAndNewlines).prefix(2000))
        var seen = Set<FlipChannel>()
        copy.listedOn = listedOn.filter { seen.insert($0).inserted }
        return copy
    }
}

/// Body of `PATCH /api/flips/:id` with only the fields to change.
public struct FlipSale: Hashable, Sendable {
    public var soldOn: String
    public var saleChannel: FlipChannel
    public var salePrice: Double
    /// nil lets the server apply the channel's preset.
    public var saleFee: Double?
    public var saleCosts: Double
    public var delisted: [FlipChannel]

    public init(soldOn: String = Profit.today(), saleChannel: FlipChannel, salePrice: Double, saleFee: Double? = nil, saleCosts: Double = 0, delisted: [FlipChannel] = []) {
        self.soldOn = soldOn
        self.saleChannel = saleChannel
        self.salePrice = salePrice
        self.saleFee = saleFee
        self.saleCosts = saleCosts
        self.delisted = delisted
    }

    public func validationError(boughtOn: String) -> String? {
        if !Profit.isDate(soldOn) { return "Enter the sale date." }
        if soldOn < boughtOn { return "The sale date can't be before the purchase date." }
        if !salePrice.isFinite || salePrice <= 0 { return "Enter the sale price." }
        if let saleFee, !saleFee.isFinite || saleFee < 0 { return "The fee can't be negative." }
        if !saleCosts.isFinite || saleCosts < 0 { return "Costs can't be negative." }
        return nil
    }
}

struct FlipSaleBody: Encodable {
    var sale: FlipSale

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(sale.soldOn, forKey: .soldOn)
        try container.encode(sale.saleChannel, forKey: .saleChannel)
        try container.encode(sale.salePrice, forKey: .salePrice)
        // Omitted rather than null: the server then fixes the preset fee.
        try container.encodeIfPresent(sale.saleFee, forKey: .saleFee)
        try container.encode(sale.saleCosts, forKey: .saleCosts)
        try container.encode(sale.delisted, forKey: .delisted)
    }

    private enum CodingKeys: String, CodingKey { case soldOn, saleChannel, salePrice, saleFee, saleCosts, delisted }
}

/// `{"soldOn": null}` removes a recorded sale.
struct FlipUnsellBody: Encodable {
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeNil(forKey: .soldOn)
    }

    private enum CodingKeys: String, CodingKey { case soldOn }
}

// MARK: - Maths

public struct SalesRecordRow: Hashable, Sendable, Identifiable {
    public var index: Int
    public var date: String
    public var daySales: Double
    /// Running total since the start of the quarter.
    public var quarterToDate: Double
    public var id: String { date }
}

public struct YearQuarter: Hashable, Sendable, Comparable, Identifiable {
    public var year: Int
    public var quarter: Int
    public var id: String { "\(year)-Q\(quarter)" }
    public var title: String { "Q\(quarter) \(year)" }

    public init(year: Int, quarter: Int) {
        self.year = year
        self.quarter = quarter
    }

    public static func < (lhs: YearQuarter, rhs: YearQuarter) -> Bool {
        (lhs.year, lhs.quarter) < (rhs.year, rhs.quarter)
    }
}

/// Flip maths, identical to `src/profit.ts`. Forward-only and display-only.
public enum Profit {
    /// Działalność nierejestrowana: quarterly revenue limit (225% of the
    /// minimum wage). The quarterly rule starts in 2026.
    public static let unregisteredQuarterlyLimits: [Int: Double] = [2026: 10_813.5]
    /// DAC7: a platform reports a seller after 30 sales or 2 000 € a year.
    public static let dac7Sales = 30
    public static let dac7Euro = 2_000
    /// Maximum flip price accepted by the server (`flipAmount` in `server/index.ts`).
    public static let maxAmount: Double = 10_000_000

    static func round2(_ value: Double) -> Double { (value * 100).rounded() / 100 }

    public static func saleFee(salePrice: Double, preset: FeePreset) -> Double {
        guard salePrice.isFinite, salePrice > 0 else { return 0 }
        return round2(salePrice * preset.percent / 100 + preset.fixed)
    }

    /// Asking price on a platform that leaves the same amount as `receive` on a
    /// fee-free one, rounded up to whole złoty. Display-only suggestion.
    public static func suggestedListingPrice(receive: Double, preset: FeePreset) -> Double? {
        guard receive.isFinite, receive > 0 else { return nil }
        let share = 1 - preset.percent / 100
        guard share > 0 else { return nil }
        return ceil((receive + preset.fixed) / share)
    }

    /// The nearest price ending in 9.99 (1450 -> 1449.99, 1525 -> 1529.99).
    /// Prices under 5 zł have no such neighbour and are kept.
    public static func roundToNines(_ price: Double) -> Double {
        guard price.isFinite, price >= 5 else { return price }
        return round2(((price + 0.01) / 10).rounded() * 10 - 0.01)
    }

    /// Share of the typical asking price a resale is assumed to fetch without better evidence.
    public static let typicalResaleShare = 0.88

    /// What buying at `price` on a channel costs on top of it (shipping, buyer protection), up to the preset's cap.
    public static func buyCost(price: Double, preset: FeePreset) -> Double {
        guard price.isFinite, price > 0 else { return 0 }
        let cost = round2(price * (preset.buyPercent ?? 0) / 100 + (preset.buyFixed ?? 0))
        return preset.buyMax.map { min(cost, $0) } ?? cost
    }

    public static func cost(buyPrice: Double, buyCosts: Double) -> Double {
        round2(buyPrice + buyCosts)
    }

    public static func net(buyPrice: Double, buyCosts: Double, salePrice: Double?, saleFee: Double?, saleCosts: Double?) -> Double? {
        guard let salePrice else { return nil }
        return round2(salePrice - (saleFee ?? 0) - (saleCosts ?? 0) - cost(buyPrice: buyPrice, buyCosts: buyCosts))
    }

    /// What reselling at `resalePrice` on a channel would net after its fee.
    public static func estimate(buyPrice: Double, buyCosts: Double, resalePrice: Double, preset: FeePreset, saleCosts: Double = 0) -> (fee: Double, net: Double) {
        let fee = saleFee(salePrice: resalePrice, preset: preset)
        return (fee, round2(resalePrice - fee - saleCosts - buyPrice - buyCosts))
    }

    public static func quarter(of date: String) -> YearQuarter? {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, (1...12).contains(parts[1]) else { return nil }
        return YearQuarter(year: parts[0], quarter: (parts[1] - 1) / 3 + 1)
    }

    /// Uproszczona ewidencja sprzedaży for one quarter: one row per day with
    /// sales and the running total in the quarter.
    public static func salesRecord(_ flips: [Flip], quarter: YearQuarter) -> [SalesRecordRow] {
        var byDay: [String: Double] = [:]
        for flip in flips {
            guard let soldOn = flip.soldOn, let price = flip.salePrice, Self.quarter(of: soldOn) == quarter else { continue }
            byDay[soldOn] = round2((byDay[soldOn] ?? 0) + price)
        }
        var running = 0.0
        return byDay.keys.sorted().enumerated().map { offset, date in
            running = round2(running + byDay[date]!)
            return SalesRecordRow(index: offset + 1, date: date, daySales: byDay[date]!, quarterToDate: running)
        }
    }

    public static func salesRecordCSV(_ rows: [SalesRecordRow]) -> String {
        func pln(_ value: Double) -> String { String(format: "%.2f", value).replacingOccurrences(of: ".", with: ",") }
        let header = "Lp.;Data sprzedaży;Wartość sprzedaży danego dnia (zł);Wartość sprzedaży narastająco w kwartale (zł)"
        return ([header] + rows.map { "\($0.index);\($0.date);\(pln($0.daySales));\(pln($0.quarterToDate))" }).joined(separator: "\r\n")
    }

    /// Today as a calendar date in the device's time zone.
    public static func today(_ now: Date = Date(), calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", parts.year ?? 1970, parts.month ?? 1, parts.day ?? 1)
    }

    public static func date(from value: String, calendar: Calendar = .current) -> Date? {
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    public static func isDate(_ value: String) -> Bool {
        value.range(of: #"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$"#, options: .regularExpression) != nil
    }
}

/// Figures for the Flips summary, computed like the web page.
public struct FlipsSummary: Hashable, Sendable {
    public struct Platform: Hashable, Sendable {
        public var channel: FlipChannel
        public var sales: Int
        public var revenue: Double
    }

    public var quarter: YearQuarter
    public var quarterRevenue: Double
    public var quarterLimit: Double?
    public var quarterNet: Double
    public var yearNet: Double
    public var yearSales: Int
    public var openCount: Int
    public var openCost: Double
    public var platforms: [Platform]

    public init(flips: [Flip], today: String = Profit.today()) {
        let quarter = Profit.quarter(of: today) ?? YearQuarter(year: 1970, quarter: 1)
        let sold = flips.filter(\.isSold)
        let inYear = sold.filter { Profit.quarter(of: $0.soldOn!)?.year == quarter.year }
        let inQuarter = inYear.filter { Profit.quarter(of: $0.soldOn!) == quarter }
        let open = flips.filter { !$0.isSold }
        self.quarter = quarter
        quarterRevenue = Profit.round2(inQuarter.reduce(0) { $0 + ($1.salePrice ?? 0) })
        quarterLimit = Profit.unregisteredQuarterlyLimits[quarter.year]
        quarterNet = Profit.round2(inQuarter.reduce(0) { $0 + ($1.net ?? 0) })
        yearNet = Profit.round2(inYear.reduce(0) { $0 + ($1.net ?? 0) })
        yearSales = inYear.count
        openCount = open.count
        openCost = Profit.round2(open.reduce(0) { $0 + $1.cost })
        platforms = FlipChannel.platforms.map { channel in
            let sales = inYear.filter { $0.saleChannel == channel }
            return Platform(channel: channel, sales: sales.count, revenue: Profit.round2(sales.reduce(0) { $0 + ($1.salePrice ?? 0) }))
        }
    }

    /// Share of the quarterly limit used, when a limit applies to the year.
    public var limitShare: Double? { quarterLimit.map { quarterRevenue / $0 } }
}
