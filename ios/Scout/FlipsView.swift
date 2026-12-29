import PhotosUI
import SwiftUI
import UIKit
import ScoutKit

/// The Flips tab.
struct FlipsTab: View {
    var body: some View {
        NavigationStack {
            FlipsView()
                .navigationTitle("Flips")
                .scoutDestinations()
        }
    }
}

/// The flip ledger: what was bought, where it is listed, and what each sale
/// netted. Private bookkeeping, like the web Flips page; nothing here feeds
/// Scout's market statistics.
struct FlipsView: View {
    @Environment(AppModel.self) private var model
    @State private var data: FlipsData?
    @State private var error: String?
    @State private var editor: FlipEditorRequest?
    @State private var listingFlip: Flip?
    @State private var selling: Flip?
    /// Deleted on screen, waiting for their Undo toast to go away.
    @State private var pendingDeletes: Set<Int> = []

    var body: some View {
        List {
            if data == nil && error == nil {
                PlaceholderRows(thumbnail: 48)
            }
            if let data, let summary {
                if data.flips.isEmpty {
                    ContentUnavailableView {
                        Label("No flips yet", systemImage: "shippingbox")
                    } description: {
                        Text("Add what you bought with +, or long-press a deal and choose “I bought this”.")
                    } actions: {
                        Button("Add flip") { editor = .create() }
                    }
                }
                summarySection(summary)
                let unsold = data.flips.filter { !$0.isSold }
                let sold = data.flips.filter(\.isSold)
                if !unsold.isEmpty {
                    Section("Unsold") {
                        ForEach(unsold) { flip in
                            flipRow(flip)
                        }
                    }
                }
                if !sold.isEmpty {
                    Section("Sold") {
                        ForEach(sold) { flip in
                            flipRow(flip)
                        }
                    }
                }
                Section {
                    ForEach(summary.platforms, id: \.channel) { platform in
                        LabeledContent {
                            Text(verbatim: "\(platform.sales) / \(Profit.dac7Sales)")
                                .monospacedDigit()
                                .foregroundStyle(Double(platform.sales) >= Double(Profit.dac7Sales) * 0.8 ? Color.dealOrange : Color.primary)
                        } label: {
                            Text(verbatim: platform.channel.rawValue)
                            Text(verbatim: "\(Format.zl(platform.revenue)) in sales")
                        }
                    }
                } header: {
                    Text(verbatim: "DAC7 · sales per platform in \(String(summary.quarter.year))")
                } footer: {
                    Text("A platform reports you to the tax office after 30 sales or 2 000 € of sales on it in a year. It is only a report and creates no tax by itself.")
                }
                Section {
                    NavigationLink {
                        SalesRecordView(flips: data.flips)
                    } label: {
                        Label("Sales record", systemImage: "list.number")
                    }
                    NavigationLink {
                        FeePresetsView(presets: data.feePresets) { saved in
                            self.data?.feePresets = saved
                        }
                    } label: {
                        Label("Seller fee presets", systemImage: "percent")
                    }
                } footer: {
                    Text("The sales record is the uproszczona ewidencja sprzedaży for działalność nierejestrowana. These figures are for your own records, not tax advice.")
                }
            }
        }
        .overlay { LoadingOverlay(isLoaded: data != nil, error: error, spinner: false, retry: load) }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    editor = .create()
                } label: {
                    Label("Add flip", systemImage: "plus")
                }
                .disabled(data == nil)
            }
        }
        .sheet(item: $editor) { request in
            FlipEditorView(request: request, feePresets: data?.feePresets ?? .defaults) { saved in replace(saved) }
        }
        .sheet(item: $listingFlip) { flip in
            FlipListingView(flip: flip, feePresets: data?.feePresets ?? .defaults) { saved in replace(saved) }
        }
        .sheet(item: $selling) { flip in
            SellFlipView(flip: flip, feePresets: data?.feePresets ?? .defaults) { saved in replace(saved) }
        }
        .refreshable { await load() }
        .task(id: model.flipsToken) { await load() }
        .onChange(of: model.pendingNewFlip, initial: true) { _, pending in
            if pending {
                model.pendingNewFlip = false
                editor = .create()
            }
        }
    }

    private var summary: FlipsSummary? {
        data.map { FlipsSummary(flips: $0.flips) }
    }

    @ViewBuilder
    private func summarySection(_ summary: FlipsSummary) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: "Revenue \(summary.quarter.title)")
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(verbatim: Format.zl(summary.quarterRevenue))
                        .font(.headline)
                        .monospacedDigit()
                }
                if let limit = summary.quarterLimit, let share = summary.limitShare {
                    ProgressView(value: min(1, share))
                        .tint(share >= 0.8 ? Color.dealOrange : Color.scoutGreen)
                    Text(verbatim: limitMessage(limit: limit, revenue: summary.quarterRevenue, share: share))
                        .font(.caption)
                        .foregroundStyle(share >= 0.8 ? Color.dealOrange : Color.secondary)
                } else {
                    Text("No quarterly limit on record for this year.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
            LabeledContent("Net this quarter") {
                Text(verbatim: Format.zl(summary.quarterNet))
                    .monospacedDigit()
                    .foregroundStyle(summary.quarterNet >= 0 ? Color.scoutGreen : Color.red)
            }
            LabeledContent("Net this year", value: Format.zl(summary.yearNet))
            LabeledContent("Unsold", value: "\(summary.openCount) · \(Format.zl(summary.openCost)) tied up")
            let stillListed = (data?.flips ?? []).filter { !$0.stillListedElsewhere.isEmpty }
            ForEach(stillListed) { flip in
                Label {
                    Text(verbatim: "\(flip.title) is sold but still listed on \(flip.stillListedElsewhere.map(\.rawValue).joined(separator: ", ")).")
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.dealOrange)
                }
                .font(.footnote)
            }
        } footer: {
            Text("Działalność nierejestrowana: revenue (full sale prices) in a quarter may not exceed the limit. Above it you have 7 days to register a business.")
        }
    }

    private func limitMessage(limit: Double, revenue: Double, share: Double) -> String {
        if share >= 1 { return "Over the \(Format.zl(limit)) quarterly limit: register a business within 7 days." }
        return "\(Format.zl(limit - revenue)) left of the \(Format.zl(limit)) quarterly limit (\(Int((share * 100).rounded()))% used)."
    }

    private func flipRow(_ flip: Flip) -> some View {
        Button {
            if flip.isSold { selling = flip } else { editor = .edit(flip) }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                FlipThumbnail(flip: flip)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: flip.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                    Text(verbatim: "Bought \(flip.boughtOn) · \(flip.buyChannel.rawValue) · \(Format.zl(flip.cost))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if let soldOn = flip.soldOn, let price = flip.salePrice {
                        Text(verbatim: "Sold \(soldOn) · \(flip.saleChannel?.rawValue ?? "") · \(Format.zl(price))" + ((flip.saleFee ?? 0) > 0 ? " · fee \(Format.zl(flip.saleFee ?? 0))" : ""))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if !flip.listedOn.isEmpty {
                        Text(verbatim: "Listed on \(flip.listedOn.map(\.rawValue).joined(separator: ", "))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if !flip.isSold, flip.readyToList != true, let draftLine = listingDraftSummary(flip) {
                        Text(verbatim: draftLine)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if !flip.isSold, let records = flip.listingChannels, !records.isEmpty {
                        Label {
                            Text(verbatim: (flip.readyToList == true ? "Ready: " : "") + records.map { "\($0.channel.rawValue) \($0.status.label.lowercased())" }.joined(separator: " · "))
                        } icon: {
                            Image(systemName: records.contains { $0.status == .failed } ? "exclamationmark.triangle.fill" : "paperplane")
                        }
                        .font(.caption)
                        .foregroundStyle(records.contains { $0.status == .failed } ? Color.dealOrange : Color.scoutBlue)
                    }
                }
                Spacer(minLength: 6)
                if let net = flip.net {
                    Text(verbatim: Format.zl(net))
                        .font(.subheadline.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(net >= 0 ? Color.scoutGreen : Color.red)
                } else {
                    Text("Unsold")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.scoutBlue)
                }
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                selling = flip
            } label: {
                Label(flip.isSold ? "Edit sale" : "Sold", systemImage: "banknote")
            }
            .tint(.scoutGreen)
        }
        .swipeActions(edge: .trailing) {
            Button(role: .destructive) {
                delete(flip)
            } label: {
                Label("Delete", systemImage: "trash")
            }
            if !flip.isSold {
                Button {
                    listingFlip = flip
                } label: {
                    Label("Listing", systemImage: "megaphone")
                }
                .tint(.scoutBlue)
            }
            Button {
                editor = .edit(flip)
            } label: {
                Label("Edit", systemImage: "pencil")
            }
            if flip.isSold {
                Button {
                    removeSale(flip)
                } label: {
                    Label("Unsell", systemImage: "arrow.uturn.backward")
                }
                .tint(.orange)
            }
        }
        .contextMenu {
            Button {
                selling = flip
            } label: {
                Label(flip.isSold ? "Edit sale" : "Mark as sold", systemImage: "banknote")
            }
            if !flip.isSold {
                Button {
                    listingFlip = flip
                } label: {
                    Label("Listing text & photos", systemImage: "megaphone")
                }
            }
            if let copyText = flip.listing?.copyableText, !copyText.isEmpty {
                Button {
                    UIPasteboard.general.string = copyText
                    model.play(.selection)
                } label: {
                    Label("Copy listing text", systemImage: "doc.on.doc")
                }
            }
            if flip.isSold {
                Button {
                    removeSale(flip)
                } label: {
                    Label("Unsell", systemImage: "arrow.uturn.backward")
                }
            }
            Button {
                editor = .edit(flip)
            } label: {
                Label("Edit", systemImage: "pencil")
            }
            if let key = flip.listingKey {
                Button {
                    model.openedListing = ListingLink(key: key, watchId: flip.watchId)
                } label: {
                    Label("Show bought listing", systemImage: "tag")
                }
            }
            Divider()
            Button(role: .destructive) {
                delete(flip)
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
    }

    private func listingDraftSummary(_ flip: Flip) -> String? {
        let photoCount = flip.photos?.count ?? 0
        guard flip.listing != nil || photoCount > 0 else { return nil }
        var parts = ["Listing draft"]
        if let ask = flip.listing?.basePrice
            ?? flip.listing?.prices[FlipChannel.olx.rawValue]
            ?? flip.listing?.prices[FlipChannel.allegroLokalnie.rawValue]
            ?? flip.listing?.prices[FlipChannel.vinted.rawValue] {
            parts.append(Format.zl(ask))
        }
        if photoCount > 0 {
            parts.append("\(photoCount) photo\(photoCount == 1 ? "" : "s")")
        }
        return parts.joined(separator: " · ")
    }

    private func replace(_ flip: Flip) {
        guard var current = data else { return }
        if let index = current.flips.firstIndex(where: { $0.id == flip.id }) {
            current.flips[index] = flip
        } else {
            current.flips.insert(flip, at: 0)
        }
        withAnimation { data = current }
    }

    private func load() async {
        guard let client = model.client else { return }
        do {
            var loaded = try await client.flips()
            loaded.flips.removeAll { pendingDeletes.contains($0.id) }
            data = loaded
            error = nil
        } catch {
            if error.isCancellation { return }
            self.error = error.localizedDescription
        }
    }

    /// Leaves the list at once; the server deletes it (and its photos) only
    /// once the Undo toast goes away.
    private func delete(_ flip: Flip) {
        guard let index = data?.flips.firstIndex(where: { $0.id == flip.id }) else { return }
        pendingDeletes.insert(flip.id)
        withAnimation { _ = data?.flips.remove(at: index) }
        model.play(.impact)
        model.showUndo("Deleted “\(flip.title)”") {
            pendingDeletes.remove(flip.id)
            restore(flip, at: index)
        } commit: {
            commitDelete(flip, at: index)
        }
    }

    private func commitDelete(_ flip: Flip, at index: Int) {
        guard let client = model.client else { return }
        Task { @MainActor in
            do {
                try await client.deleteFlip(id: flip.id)
            } catch {
                restore(flip, at: index)
                model.report(error)
            }
            pendingDeletes.remove(flip.id)
        }
    }

    private func restore(_ flip: Flip, at index: Int) {
        guard var current = data, !current.flips.contains(where: { $0.id == flip.id }) else { return }
        current.flips.insert(flip, at: min(index, current.flips.count))
        withAnimation { data = current }
    }

    private func removeSale(_ flip: Flip) {
        guard let client = model.client else { return }
        Task { @MainActor in
            do {
                let unsold = try await client.removeSale(flipId: flip.id)
                model.play(.success)
                replace(unsold)
            } catch {
                model.report(error)
            }
        }
    }
}

/// The cover photo, or a box for flips without photos.
private struct FlipThumbnail: View {
    @Environment(AppModel.self) private var model
    var flip: Flip

    var body: some View {
        Group {
            if let photo = flip.photos?.first, let client = model.client {
                ServerImage(client: client, url: client.flipPhotoURL(id: photo.id), pointSize: 48) {
                    placeholder
                }
            } else {
                placeholder
            }
        }
        .frame(width: 48, height: 48)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var placeholder: some View {
        ZStack {
            Color.secondary.opacity(0.12)
            Image(systemName: "shippingbox").foregroundStyle(.tertiary)
        }
    }
}

// MARK: - Editing

struct FlipEditorRequest: Identifiable {
    let id = UUID()
    var draft: FlipDraft
    /// `nil` creates a new flip.
    var flipID: Int?
    var photos: [FlipPhoto] = []
    /// The flip being edited, for its listing draft and "Ready to list" state.
    var flip: Flip?

    static func create(_ draft: FlipDraft = FlipDraft()) -> FlipEditorRequest {
        FlipEditorRequest(draft: draft, flipID: nil)
    }

    static func edit(_ flip: Flip) -> FlipEditorRequest {
        FlipEditorRequest(draft: FlipDraft(flip: flip), flipID: flip.id, photos: flip.photos ?? [], flip: flip)
    }
}

/// A calendar date field over a `YYYY-MM-DD` string.
private struct CalendarDateField: View {
    var title: String
    @Binding var value: String
    var earliest: String?

    var body: some View {
        if let lower = earliest.flatMap({ Profit.date(from: $0) }) {
            DatePicker(title, selection: binding, in: lower..., displayedComponents: .date)
        } else {
            DatePicker(title, selection: binding, displayedComponents: .date)
        }
    }

    private var binding: Binding<Date> {
        Binding(
            get: { Profit.date(from: value) ?? Date() },
            set: { value = Profit.today($0) }
        )
    }
}

private func amount(_ text: String) -> Double? {
    flipAmount(text)
}

private func amountText(_ value: Double) -> String {
    flipAmountText(value)
}

struct FlipEditorView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let request: FlipEditorRequest
    let feePresets: FeePresets
    var onSaved: (Flip) -> Void

    @State private var draft: FlipDraft
    @State private var buyPrice: String
    @State private var buyCosts: String
    @State private var saving = false
    @State private var error: String?
    @State private var photos: [FlipPhoto]
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var uploading = false
    @State private var mutatingPhotos = false
    /// The flip as the server last returned it, for its listing draft and "Ready to list".
    @State private var listed: Flip?
    @State private var readyChannels: [FlipChannel]
    @State private var readying = false
    @State private var editingListing = false

    private static let maxPhotos = 20

    init(request: FlipEditorRequest, feePresets: FeePresets = .defaults, onSaved: @escaping (Flip) -> Void) {
        self.request = request
        self.feePresets = feePresets
        self.onSaved = onSaved
        _draft = State(initialValue: request.draft)
        _buyPrice = State(initialValue: amountText(request.draft.buyPrice))
        _buyCosts = State(initialValue: amountText(request.draft.buyCosts))
        _photos = State(initialValue: request.photos)
        _listed = State(initialValue: request.flip)
        let channels = request.flip?.listingChannels ?? []
        _readyChannels = State(initialValue: request.flip?.readyToList == true
            ? channels.map(\.channel)
            : FlipChannel.platforms.filter { channel in channels.contains { $0.channel == channel && $0.status == .listed } || request.flip?.listing?.prices[channel.rawValue] != nil })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Item") {
                    TextField("e.g. Gigabyte RTX 3070 Eagle", text: $draft.title)
                    CalendarDateField(title: "Bought on", value: $draft.boughtOn, earliest: nil)
                    Picker("Bought from", selection: $draft.buyChannel) {
                        ForEach(FlipChannel.all) { channel in
                            Text(verbatim: channel.rawValue).tag(channel)
                        }
                    }
                }
                Section {
                    TextField("Price paid (zł)", text: $buyPrice)
                        .keyboardType(.decimalPad)
                    TextField("Extra costs (zł)", text: $buyCosts)
                        .keyboardType(.decimalPad)
                } header: {
                    Text("Cost")
                } footer: {
                    Text("Extra costs are shipping in, buyer fees, and repairs.")
                }
                Section {
                    ForEach(FlipChannel.all) { channel in
                        Toggle(isOn: listedBinding(channel)) {
                            Text(verbatim: channel.rawValue)
                        }
                    }
                } header: {
                    Text("Listed for sale on")
                } footer: {
                    Text("Used for the delist checklist when it sells.")
                }
                Section("Note") {
                    TextField("Optional", text: $draft.note, axis: .vertical)
                        .lineLimit(1...4)
                }
                if let listed, !listed.isSold {
                    listingSection(listed)
                }
                if request.flipID != nil {
                    photosSection
                }
                if let listed, !listed.isSold, listed.readyToList != nil {
                    readySection(listed)
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle(Text(verbatim: request.flipID == nil ? "Add flip" : "Edit flip"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save", action: save)
                            .disabled(buyPrice.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
            .interactiveDismissDisabled(saving)
            .sheet(isPresented: $editingListing) {
                if let listed {
                    FlipListingView(flip: currentFlipForListing(listed), feePresets: feePresets) { saved in
                        applyListingUpdate(saved)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func listingSection(_ flip: Flip) -> some View {
        let listing = flip.listing
        Section {
            if let listing {
                if !listing.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(verbatim: listing.description)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                } else {
                    Text("No description yet")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                let meta = listingMeta(listing)
                if !meta.isEmpty {
                    Text(verbatim: meta)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else {
                Text("No listing text, prices, or delivery set yet.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Button {
                editingListing = true
            } label: {
                Label(
                    listing == nil ? "Create listing & generate description" : "Edit listing text, prices & delivery",
                    systemImage: "megaphone"
                )
            }
            if let copyText = listing?.copyableText, !copyText.isEmpty {
                Button {
                    UIPasteboard.general.string = copyText
                    model.play(.selection)
                } label: {
                    Label("Copy title & description", systemImage: "doc.on.doc")
                }
            }
        } header: {
            Text("Listing draft")
        } footer: {
            Text("Generate a description with AI, set condition, category, per-platform prices, and delivery options.")
        }
    }

    private func listingMeta(_ listing: FlipListing) -> String {
        var parts: [String] = []
        if let condition = listing.condition.flatMap({ ListingCondition(rawValue: $0)?.label ?? ($0.isEmpty ? nil : $0) }) {
            parts.append(condition)
        }
        if let category = listing.category, !category.isEmpty {
            parts.append(category)
        }
        let channelPrices = FlipChannel.platforms.compactMap { channel -> String? in
            guard let price = listing.price(on: channel) else { return nil }
            return "\(channel.rawValue) \(Format.zl(price))"
        }
        if !channelPrices.isEmpty {
            parts.append(channelPrices.joined(separator: " · "))
        }
        return parts.joined(separator: " · ")
    }

    private func currentFlipForListing(_ flip: Flip) -> Flip {
        var copy = flip
        copy.photos = photos
        return copy
    }

    private func applyListingUpdate(_ saved: Flip) {
        let previousServerListedOn = listed?.listedOn ?? []
        let existingReady = readyChannels
        withAnimation {
            listed = saved
            photos = saved.photos ?? photos
            if Set(saved.listedOn) != Set(previousServerListedOn) {
                draft.listedOn = saved.listedOn
            }
            let channels = saved.listingChannels ?? []
            readyChannels = saved.readyToList == true
                ? channels.map(\.channel)
                : FlipChannel.platforms.filter { channel in
                    channels.contains { $0.channel == channel && $0.status == .listed }
                        || saved.listing?.prices[channel.rawValue] != nil
                        || existingReady.contains(channel)
                }
        }
        onSaved(saved)
    }

    private var isPhotoBusy: Bool { uploading || mutatingPhotos }

    @ViewBuilder
    private var photosSection: some View {
        Section {
            if !photos.isEmpty, let client = model.client {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                            Menu {
                                if index > 0 {
                                    Button {
                                        movePhoto(from: index, to: 0)
                                    } label: {
                                        Label("Make cover", systemImage: "star")
                                    }
                                    Button {
                                        movePhoto(from: index, to: index - 1)
                                    } label: {
                                        Label("Move earlier", systemImage: "arrow.left")
                                    }
                                }
                                if index < photos.count - 1 {
                                    Button {
                                        movePhoto(from: index, to: index + 1)
                                    } label: {
                                        Label("Move later", systemImage: "arrow.right")
                                    }
                                }
                                Divider()
                                Button(role: .destructive) {
                                    deletePhoto(photo)
                                } label: {
                                    Label("Delete photo", systemImage: "trash")
                                }
                            } label: {
                                ZStack(alignment: .topLeading) {
                                    ServerImage(client: client, url: client.flipPhotoURL(id: photo.id), pointSize: 72) {
                                        Color.secondary.opacity(0.12)
                                    }
                                    .frame(width: 72, height: 72)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    if index == 0 {
                                        Text("Cover")
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 4)
                                            .padding(.vertical, 1)
                                            .background(.ultraThinMaterial, in: Capsule())
                                            .padding(3)
                                    }
                                }
                            }
                            .disabled(isPhotoBusy)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            PhotosPicker(selection: $pickerItems, maxSelectionCount: max(1, Self.maxPhotos - photos.count), matching: .images) {
                HStack {
                    Label("Add photos", systemImage: "photo.on.rectangle.angled")
                    Spacer()
                    if isPhotoBusy { ProgressView() }
                }
            }
            .disabled(isPhotoBusy || photos.count >= Self.maxPhotos)
            .onChange(of: pickerItems) { uploadPicked() }
        } header: {
            Text(verbatim: "Listing photos · \(photos.count) of \(Self.maxPhotos)")
        } footer: {
            Text("Saved to Scout right away; the browser extension and connected MCP agents attach them on OLX, Allegro Lokalnie and Vinted. First photo is the cover; tap a photo to reorder or delete it.")
        }
    }

    /// "Ready to list": an MCP agent posts the listing on the picked
    /// marketplaces and sends each link back.
    @ViewBuilder
    private func readySection(_ flip: Flip) -> some View {
        let records = flip.listingChannels ?? []
        let isReady = flip.readyToList == true
        let gaps = ReadyToList.gaps(listing: flip.listing, photoCount: photos.count, channels: readyChannels)
        let retrying = records.contains { ($0.status == .failed || $0.status == .declined) && readyChannels.contains($0.channel) }
        Section {
            ForEach(FlipChannel.platforms) { channel in
                let record = records.first { $0.channel == channel }
                Toggle(isOn: readyBinding(channel)) {
                    Text(verbatim: channel.rawValue)
                    if let record {
                        Text(verbatim: record.error.map { "\(record.status.label): \($0)" } ?? record.status.label)
                            .foregroundStyle(record.status == .failed ? Color.red : Color.secondary)
                    }
                }
                .disabled(readying || record?.status == .listed)
                if let link = record?.url, let url = URL(string: link) {
                    Link(destination: url) {
                        Label("Open the \(channel.rawValue) listing", systemImage: "arrow.up.right.square")
                    }
                }
            }
            if !readyChannels.isEmpty, !gaps.isEmpty {
                Button {
                    editingListing = true
                } label: {
                    Label("Complete listing draft", systemImage: "megaphone")
                }
            }
            Button {
                markReady()
            } label: {
                HStack {
                    Label(isReady ? (retrying ? "Retry" : "Update") : "Ready to list", systemImage: "paperplane")
                    Spacer()
                    if readying { ProgressView() }
                }
            }
            .disabled(readying || readyChannels.isEmpty || !gaps.isEmpty)
            if isReady {
                Button("Cancel listing", role: .destructive, action: cancelReady)
                    .disabled(readying)
            }
        } header: {
            Text(isReady ? "Ready to list" : "List with an agent")
        } footer: {
            if !readyChannels.isEmpty, !gaps.isEmpty {
                Text(verbatim: ReadyToList.message(gaps))
            } else {
                Text("A connected MCP agent reads this draft, posts the listing on each picked marketplace, and sends the link back here. Editing the listing creates a new revision so the agent checks in again; Retry queues failed and declined marketplaces again.")
            }
        }
    }

    private func readyBinding(_ channel: FlipChannel) -> Binding<Bool> {
        Binding(
            get: { readyChannels.contains(channel) },
            set: { enabled in
                readyChannels.removeAll { $0 == channel }
                if enabled { readyChannels = FlipChannel.platforms.filter { $0 == channel || readyChannels.contains($0) } }
            }
        )
    }

    private func markReady() {
        updateReady { client, id in try await client.markReadyToList(flipId: id, channels: readyChannels) }
    }

    private func cancelReady() {
        updateReady { client, id in try await client.cancelReadyToList(flipId: id) }
    }

    private func updateReady(_ action: @escaping (ScoutClient, Int) async throws -> Flip) {
        guard let client = model.client, let flipID = request.flipID else { return }
        readying = true
        error = nil
        Task { @MainActor in
            defer { readying = false }
            do {
                var saved = try await action(client, flipID)
                saved.photos = saved.photos ?? photos
                withAnimation { listed = saved }
                readyChannels = (saved.listingChannels ?? []).map(\.channel)
                model.play(.success)
                onSaved(saved)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func uploadPicked() {
        guard !pickerItems.isEmpty, !isPhotoBusy, let client = model.client, let flipID = request.flipID else { return }
        let items = pickerItems
        pickerItems = []
        uploading = true
        Task { @MainActor in
            defer {
                uploading = false
                model.refresh()
            }
            for item in items {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self), let jpeg = flipListingJPEG(from: data) else {
                        error = "One of the photos couldn't be read."
                        continue
                    }
                    let photo = try await client.uploadFlipPhoto(flipId: flipID, jpeg: jpeg)
                    withAnimation {
                        photos.append(photo)
                        listed?.photos = photos
                    }
                    if let listed { onSaved(listed) }
                    model.play(.success)
                } catch {
                    self.error = error.localizedDescription
                }
            }
        }
    }

    private func movePhoto(from source: Int, to destination: Int) {
        guard !isPhotoBusy,
              source != destination,
              photos.indices.contains(source),
              photos.indices.contains(destination),
              let client = model.client,
              let flipID = request.flipID
        else { return }
        let previous = photos
        var next = photos
        let moved = next.remove(at: source)
        next.insert(moved, at: destination)
        mutatingPhotos = true
        withAnimation {
            photos = next
            listed?.photos = next
        }
        error = nil
        Task { @MainActor in
            defer { mutatingPhotos = false }
            do {
                let updated = try await client.orderFlipPhotos(flipId: flipID, ids: next.map(\.id))
                withAnimation {
                    listed = updated
                    photos = updated.photos ?? next
                }
                onSaved(updated)
                model.play(.selection)
            } catch {
                withAnimation {
                    photos = previous
                    listed?.photos = previous
                }
                self.error = error.localizedDescription
            }
        }
    }

    private func deletePhoto(_ photo: FlipPhoto) {
        guard !isPhotoBusy, let client = model.client else { return }
        mutatingPhotos = true
        Task { @MainActor in
            defer { mutatingPhotos = false }
            do {
                try await client.deleteFlipPhoto(id: photo.id)
                withAnimation {
                    photos.removeAll { $0.id == photo.id }
                    listed?.photos = photos
                }
                if let listed { onSaved(listed) }
                model.play(.impact)
                model.refresh()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func listedBinding(_ channel: FlipChannel) -> Binding<Bool> {
        Binding(
            get: { draft.listedOn.contains(channel) },
            set: { enabled in
                draft.listedOn.removeAll { $0 == channel }
                if enabled { draft.listedOn.append(channel) }
            }
        )
    }

    private func save() {
        guard let price = amount(buyPrice), let costs = amount(buyCosts) else {
            error = "Enter prices as numbers of at least zero."
            return
        }
        var body = draft
        body.buyPrice = price
        body.buyCosts = costs
        if let problem = body.validationError {
            error = problem
            return
        }
        guard let client = model.client else { return }
        saving = true
        error = nil
        Task { @MainActor in
            defer { saving = false }
            do {
                let saved: Flip
                if let id = request.flipID {
                    saved = try await client.updateFlip(id: id, draft: body)
                } else {
                    saved = try await client.createFlip(body)
                }
                model.play(.success)
                onSaved(saved)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct SellFlipView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let flip: Flip
    let feePresets: FeePresets
    var onSaved: (Flip) -> Void

    @State private var soldOn: String
    @State private var channel: FlipChannel
    @State private var salePrice: String
    @State private var fee: String
    @State private var saleCosts: String
    @State private var delisted: [FlipChannel]
    @State private var saving = false
    @State private var error: String?

    init(flip: Flip, feePresets: FeePresets, onSaved: @escaping (Flip) -> Void) {
        self.flip = flip
        self.feePresets = feePresets
        self.onSaved = onSaved
        _soldOn = State(initialValue: flip.soldOn ?? Profit.today())
        _channel = State(initialValue: flip.saleChannel ?? flip.listedOn.first ?? .olx)
        _salePrice = State(initialValue: flip.salePrice.map(amountText) ?? "")
        _fee = State(initialValue: flip.saleFee.map { String($0) } ?? "")
        _saleCosts = State(initialValue: amountText(flip.saleCosts ?? 0))
        _delisted = State(initialValue: flip.delisted)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    CalendarDateField(title: "Sold on", value: $soldOn, earliest: flip.boughtOn)
                    Picker("Platform", selection: $channel) {
                        ForEach(FlipChannel.all) { option in
                            Text(verbatim: option.rawValue).tag(option)
                        }
                    }
                    .onChange(of: channel) { fee = "" }
                    TextField("Sale price (zł)", text: $salePrice)
                        .keyboardType(.decimalPad)
                    TextField("Platform fee (zł) · preset \(Format.zl(presetFee))", text: $fee)
                        .keyboardType(.decimalPad)
                    TextField("Your selling costs (zł)", text: $saleCosts)
                        .keyboardType(.decimalPad)
                } header: {
                    Text(verbatim: flip.title)
                } footer: {
                    Text(verbatim: "Leave the fee empty to use the \(channel.rawValue) preset (\(feePresets[channel].percent.formatted())%\(feePresets[channel].fixed > 0 ? " + \(Format.zl(feePresets[channel].fixed))" : "")). The fee is stored with the sale. Selling costs are shipping or packaging you paid.")
                }
                if !otherListings.isEmpty {
                    Section {
                        ForEach(otherListings) { listed in
                            Toggle(isOn: delistedBinding(listed)) {
                                Text(verbatim: "Taken down on \(listed.rawValue)")
                            }
                        }
                    } header: {
                        Text("Delist everywhere else")
                    } footer: {
                        Text("So it can't sell twice.")
                    }
                }
                Section {
                    LabeledContent("Cost", value: Format.zl(flip.cost))
                    LabeledContent("Net profit") {
                        if let net {
                            Text(verbatim: Format.zl(net))
                                .monospacedDigit()
                                .foregroundStyle(net >= 0 ? Color.scoutGreen : Color.red)
                        } else {
                            Text("—")
                        }
                    }
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle(Text(verbatim: flip.isSold ? "Edit sale" : "Mark as sold"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save", action: save)
                            .disabled(sale == nil)
                    }
                }
            }
            .interactiveDismissDisabled(saving)
        }
    }

    private var otherListings: [FlipChannel] {
        flip.listedOn.filter { $0 != channel }
    }

    private var presetFee: Double {
        Profit.saleFee(salePrice: amount(salePrice) ?? 0, preset: feePresets[channel])
    }

    /// The sale to send; nil while a field is invalid.
    private var sale: FlipSale? {
        guard let price = amount(salePrice), price > 0, let costs = amount(saleCosts) else { return nil }
        let enteredFee: Double?
        if fee.trimmingCharacters(in: .whitespaces).isEmpty {
            enteredFee = nil
        } else {
            guard let value = amount(fee) else { return nil }
            enteredFee = value
        }
        let sale = FlipSale(soldOn: soldOn, saleChannel: channel, salePrice: price, saleFee: enteredFee, saleCosts: costs, delisted: delisted.filter { otherListings.contains($0) })
        return sale.validationError(boughtOn: flip.boughtOn) == nil ? sale : nil
    }

    private var net: Double? {
        guard let sale else { return nil }
        return Profit.net(buyPrice: flip.buyPrice, buyCosts: flip.buyCosts, salePrice: sale.salePrice, saleFee: sale.saleFee ?? presetFee, saleCosts: sale.saleCosts)
    }

    private func delistedBinding(_ listed: FlipChannel) -> Binding<Bool> {
        Binding(
            get: { delisted.contains(listed) },
            set: { done in
                delisted.removeAll { $0 == listed }
                if done { delisted.append(listed) }
            }
        )
    }

    private func save() {
        guard let sale, let client = model.client else { return }
        saving = true
        error = nil
        Task { @MainActor in
            defer { saving = false }
            do {
                let saved = try await client.recordSale(flipId: flip.id, sale: sale)
                model.play(.success)
                onSaved(saved)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Records and settings

/// Uproszczona ewidencja sprzedaży for one quarter, shareable as CSV.
struct SalesRecordView: View {
    var flips: [Flip]
    @State private var quarter: YearQuarter
    @State private var csvURL: URL?

    init(flips: [Flip]) {
        self.flips = flips
        _quarter = State(initialValue: Profit.quarter(of: Profit.today()) ?? YearQuarter(year: 2026, quarter: 1))
    }

    var body: some View {
        List {
            Section {
                Picker("Quarter", selection: $quarter) {
                    ForEach(quarters) { option in
                        Text(verbatim: option.title).tag(option)
                    }
                }
            } footer: {
                Text("One row per day with sales, with the running total for the quarter. Purchase costs are kept in the ledger, not here.")
            }
            let rows = Profit.salesRecord(flips, quarter: quarter)
            if rows.isEmpty {
                Section {
                    Text(verbatim: "No sales in \(quarter.title).")
                        .foregroundStyle(.secondary)
                }
            } else {
                Section {
                    ForEach(rows) { row in
                        LabeledContent {
                            Text(verbatim: Format.zl(row.quarterToDate))
                                .monospacedDigit()
                        } label: {
                            Text(verbatim: "\(row.index). \(row.date)")
                            Text(verbatim: "\(Format.zl(row.daySales)) that day")
                        }
                    }
                } header: {
                    Text("Quarter to date")
                }
            }
        }
        .navigationTitle("Sales record")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if let csvURL {
                    ShareLink(item: csvURL) {
                        Label("Share CSV", systemImage: "square.and.arrow.up")
                    }
                }
            }
        }
        .task(id: quarter) { writeCSV() }
    }

    private var quarters: [YearQuarter] {
        var all = Set(flips.compactMap { $0.soldOn.flatMap(Profit.quarter(of:)) })
        all.insert(quarter)
        if let current = Profit.quarter(of: Profit.today()) { all.insert(current) }
        return all.sorted(by: >)
    }

    private func writeCSV() {
        let rows = Profit.salesRecord(flips, quarter: quarter)
        guard !rows.isEmpty else {
            csvURL = nil
            return
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ewidencja-sprzedazy-\(quarter.year)-Q\(quarter.quarter).csv")
        do {
            // BOM so spreadsheet apps read the Polish headers as UTF-8.
            try ("\u{FEFF}" + Profit.salesRecordCSV(rows)).write(to: url, atomically: true, encoding: .utf8)
            csvURL = url
        } catch {
            csvURL = nil
        }
    }
}

struct FeePresetsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var onSaved: (FeePresets) -> Void
    @State private var percent: [FlipChannel: String]
    @State private var fixed: [FlipChannel: String]
    @State private var saving = false
    @State private var error: String?

    init(presets: FeePresets, onSaved: @escaping (FeePresets) -> Void) {
        self.onSaved = onSaved
        _percent = State(initialValue: Dictionary(uniqueKeysWithValues: FlipChannel.all.map { ($0, presets[$0].percent.formatted()) }))
        _fixed = State(initialValue: Dictionary(uniqueKeysWithValues: FlipChannel.all.map { ($0, presets[$0].fixed.formatted()) }))
    }

    var body: some View {
        Form {
            ForEach(FlipChannel.all) { channel in
                Section {
                    LabeledContent("Commission (%)") {
                        TextField("0", text: binding(channel, in: $percent))
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    LabeledContent("Fixed fee (zł)") {
                        TextField("0", text: binding(channel, in: $fixed))
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                } header: {
                    Text(verbatim: channel.rawValue)
                } footer: {
                    Text(verbatim: channel.feeNote)
                }
            }
            Section {
                Button(action: save) {
                    HStack {
                        Text("Save presets")
                        Spacer()
                        if saving { ProgressView() }
                    }
                }
                .disabled(saving || parsed == nil)
            } footer: {
                if let error {
                    Text(verbatim: error).foregroundStyle(.red)
                } else {
                    Text("Private-seller rates as of September 2026; check them against your own account. Recorded sales keep the fee they were saved with.")
                }
            }
        }
        .navigationTitle("Fee presets")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func binding(_ channel: FlipChannel, in values: Binding<[FlipChannel: String]>) -> Binding<String> {
        Binding(
            get: { values.wrappedValue[channel] ?? "" },
            set: { values.wrappedValue[channel] = $0 }
        )
    }

    /// Locale-formatted numbers use a comma; the server wants plain numbers.
    private var parsed: FeePresets? {
        var presets = FeePresets.defaults
        for channel in FlipChannel.all {
            guard let rate = amount((percent[channel] ?? "").replacingOccurrences(of: "\u{00A0}", with: "")), rate <= 50,
                  let flat = amount((fixed[channel] ?? "").replacingOccurrences(of: "\u{00A0}", with: "")), flat <= 1000
            else { return nil }
            presets[channel] = FeePreset(percent: rate, fixed: flat)
        }
        return presets
    }

    private func save() {
        guard let presets = parsed, let client = model.client else { return }
        saving = true
        error = nil
        Task { @MainActor in
            defer { saving = false }
            do {
                let saved = try await client.saveFeePresets(presets)
                model.play(.success)
                onSaved(saved)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
