import PhotosUI
import SwiftUI
import UIKit
import ScoutKit

func flipAmount(_ text: String) -> Double? {
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return 0 }
    guard let value = Double(trimmed.replacingOccurrences(of: ",", with: ".")), value.isFinite, value >= 0 else { return nil }
    return value
}

func flipPositiveAmount(_ text: String) -> Double? {
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty,
          let value = Double(trimmed.replacingOccurrences(of: ",", with: ".")),
          value.isFinite,
          value > 0,
          value <= Profit.maxAmount
    else { return nil }
    return value
}

func flipAmountText(_ value: Double) -> String {
    value == 0 ? "" : (value.rounded() == value ? String(Int(value)) : String(value))
}

/// Upright JPEG, at most 2000 px on the long edge: the marketplaces resize
/// larger photos anyway, and HEIC from the camera becomes JPEG here.
func flipListingJPEG(from data: Data) -> Data? {
    guard let image = UIImage(data: data), image.size.width > 0, image.size.height > 0 else { return nil }
    let scale = min(1, 2000 / max(image.size.width, image.size.height))
    let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let rendered = UIGraphicsImageRenderer(size: size, format: format).image { _ in
        image.draw(in: CGRect(origin: .zero, size: size))
    }
    return rendered.jpegData(compressionQuality: 0.85)
}

/// Full flip listing editor: AI description drafting, title/description,
/// condition, category, per-platform pricing with fee previews and 9.99
/// rounding, delivery options, photo upload/reorder/delete, clipboard copy,
/// manual channel tracking, and Ready to list for MCP agents.
struct FlipListingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    let feePresets: FeePresets
    var onSaved: (Flip) -> Void

    @State private var flip: Flip
    @State private var title: String
    @State private var description: String
    @State private var condition: String?
    @State private var category: String
    @State private var basePriceText: String
    @State private var platformPrices: [FlipChannel: String]
    @State private var delivery: FlipDelivery
    @State private var photos: [FlipPhoto]
    @State private var listedOn: [FlipChannel]
    @State private var readyChannels: [FlipChannel]

    @AppStorage("scout-listing-round-nines") private var roundToNines = false

    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var uploadStatus: String?
    @State private var mutatingPhotos = false
    @State private var drafting = false
    @State private var didAutoDraft = false
    @State private var draftNote: String?
    @State private var copiedNotice: String?
    @State private var saving = false
    @State private var readying = false
    @State private var error: String?

    private static let maxPhotos = 20

    init(flip: Flip, feePresets: FeePresets, onSaved: @escaping (Flip) -> Void) {
        self.feePresets = feePresets
        self.onSaved = onSaved
        let existing = flip.listing
        _flip = State(initialValue: flip)
        _title = State(initialValue: existing?.title ?? flip.title)
        _description = State(initialValue: existing?.description ?? "")
        _condition = State(initialValue: existing?.condition)
        _category = State(initialValue: existing?.category ?? "")
        _basePriceText = State(initialValue: existing?.basePrice.map(flipAmountText) ?? "")
        _platformPrices = State(initialValue: Dictionary(uniqueKeysWithValues: FlipChannel.platforms.map { channel in
            (channel, existing?.prices[channel.rawValue].map(flipAmountText) ?? "")
        }))
        _delivery = State(initialValue: existing?.delivery ?? FlipDelivery())
        _photos = State(initialValue: flip.photos ?? [])
        _listedOn = State(initialValue: flip.listedOn)
        let records = flip.listingChannels ?? []
        _readyChannels = State(initialValue: flip.readyToList == true
            ? records.map(\.channel)
            : FlipChannel.platforms.filter { channel in
                records.contains { $0.channel == channel && $0.status == .listed }
                    || existing?.prices[channel.rawValue] != nil
            })
    }

    var body: some View {
        NavigationStack {
            Form {
                textSection
                detailsSection
                pricingSection
                deliverySection
                photosSection
                if !flip.isSold && flip.readyToList != nil {
                    readySection
                }
                manualChannelsSection
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Listing")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(isBusy)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if !builtListing.copyableText.isEmpty {
                        Menu {
                            if !trimmedTitle.isEmpty {
                                Button {
                                    copyToClipboard(trimmedTitle, label: "Title copied")
                                } label: {
                                    Label("Copy title", systemImage: "doc.on.doc")
                                }
                            }
                            if !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Button {
                                    copyToClipboard(description.trimmingCharacters(in: .whitespacesAndNewlines), label: "Description copied")
                                } label: {
                                    Label("Copy description", systemImage: "doc.text")
                                }
                            }
                            Button {
                                copyToClipboard(builtListing.copyableText, label: "Listing text copied")
                            } label: {
                                Label("Copy title & description", systemImage: "text.justify.left")
                            }
                        } label: {
                            Label("Copy listing", systemImage: "doc.on.doc")
                        }
                    }
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save", action: save)
                            .disabled(!isValid || isBusy || drafting)
                    }
                }
            }
            .interactiveDismissDisabled(isBusy)
            .task { await autoDraftIfNeeded() }
        }
    }

    // MARK: - Sections

    private var textSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                TextField("Listing title", text: $title)
                    .onChange(of: title) { _, next in
                        if next.count > 200 { title = String(next.prefix(200)) }
                    }
                Text(verbatim: "\(trimmedTitle.count) / 200 characters")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 4) {
                TextField(
                    drafting ? "Writing a description…" : "Model, condition, what's included, tested how",
                    text: $description,
                    axis: .vertical
                )
                .lineLimit(6...14)
                .disabled(drafting)
                .onChange(of: description) { _, next in
                    if next.count > 9000 { description = String(next.prefix(9000)) }
                }
                Text(verbatim: "\(description.count) / 9000 characters")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Button {
                redraft()
            } label: {
                HStack {
                    Label(
                        drafting
                            ? "Writing…"
                            : (flip.listingKey != nil ? "Rewrite from original listing" : "Write with AI from notes"),
                        systemImage: "sparkles"
                    )
                    Spacer()
                    if drafting { ProgressView() }
                }
            }
            .disabled(drafting || isBusy || (flip.listingKey == nil && trimmedTitle.isEmpty))
            if let draftNote {
                Text(verbatim: draftNote)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if let copiedNotice {
                Label(copiedNotice, systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(Color.scoutGreen)
            }
        } header: {
            Text(verbatim: flip.title)
        } footer: {
            if flip.listingKey == nil {
                Text("AI uses the title, your description notes, and the flip's note to write a resale listing.")
            } else {
                Text("AI rewrites the listing from the original offer Scout tracked and imports photos when none are added yet.")
            }
        }
    }

    private var detailsSection: some View {
        Section {
            Picker("Condition", selection: $condition) {
                Text("Set on each site").tag(String?.none)
                ForEach(ListingCondition.allCases) { option in
                    Text(verbatim: option.label).tag(String?.some(option.rawValue))
                }
                if let condition, ListingCondition(rawValue: condition) == nil {
                    Text(verbatim: condition).tag(String?.some(condition))
                }
            }
            TextField("Category, e.g. Karty graficzne", text: $category)
                .onChange(of: category) { _, next in
                    if next.count > 80 { category = String(next.prefix(80)) }
                }
            NavigationLink {
                ListingCategorySuggestionsView(initialQuery: categoryQuery, selected: $category)
            } label: {
                Label("Suggest from OLX categories", systemImage: "magnifyingglass")
            }
        } header: {
            Text("Condition & category")
        } footer: {
            if let parsed = condition.flatMap(ListingCondition.init(rawValue:)) {
                Text(verbatim: parsed.marketplaceSummary)
            } else {
                Text("Category is the item's kind as marketplaces name it (e.g. Słuchawki); the extension and agents pick the closest category.")
            }
        }
    }

    private var pricingSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                LabeledContent("You want to receive") {
                    TextField("e.g. 1450", text: $basePriceText)
                        .keyboardType(.decimalPad)
                        .multilineTextAlignment(.trailing)
                }
                if !basePriceText.trimmingCharacters(in: .whitespaces).isEmpty && basePriceValue == nil {
                    Text("Enter a price between 0 and 10 000 000 zł")
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
            Toggle(isOn: $roundToNines) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("End prices in …9,99")
                    Text("1450 becomes 1449,99; 1525 becomes 1529,99")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(FlipChannel.platforms) { channel in
                platformPriceRow(channel)
            }
        } header: {
            Text("Pricing (PLN)")
        } footer: {
            Text(verbatim: "Leave a platform empty to use the suggested price calculated from your fee presets. Flip cost: \(Format.zl(flip.cost)).")
        }
    }

    private func platformPriceRow(_ channel: FlipChannel) -> some View {
        let price = effectivePrice(for: channel)
        let suggestion = suggestedPrice(for: channel)
        let raw = (platformPrices[channel] ?? "").trimmingCharacters(in: .whitespaces)
        let entered = flipPositiveAmount(raw)
        let fee = price.map { Profit.saleFee(salePrice: $0, preset: feePresets[channel]) } ?? 0
        let net = price.map { $0 - fee - flip.cost }
        return VStack(alignment: .leading, spacing: 4) {
            LabeledContent(channel.rawValue) {
                TextField(suggestion.map(flipAmountText) ?? "—", text: priceBinding(for: channel))
                    .keyboardType(.decimalPad)
                    .multilineTextAlignment(.trailing)
            }
            Group {
                if let price {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if roundToNines, let entered, price != entered {
                            Text(verbatim: "Lists at \(Format.zl(price)) · \(Format.zl(price - fee)) after \(fee > 0 ? Format.zl(fee) + " fee" : "no fee")")
                        } else {
                            Text(verbatim: "\(Format.zl(price - fee)) after \(fee > 0 ? Format.zl(fee) + " fee" : "no fee")")
                        }
                        Spacer(minLength: 4)
                        if let net {
                            Text(verbatim: "Net \(Format.signedPLN(net))")
                                .monospacedDigit()
                                .foregroundStyle(net >= 0 ? Color.scoutGreen : Color.red)
                        }
                    }
                } else if !raw.isEmpty {
                    Text("Enter a price between 0 and 10 000 000 zł")
                        .foregroundStyle(.red)
                } else {
                    Text("Set a price")
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }

    private var deliverySection: some View {
        Section {
            Toggle("Shipping", isOn: $delivery.shipping)
            Toggle("Pickup in person", isOn: $delivery.pickup)
            Picker("Vinted parcel size", selection: $delivery.parcelSize) {
                Text("Not set").tag(String?.none)
                ForEach(ParcelSize.allCases) { size in
                    Text(verbatim: size.label).tag(String?.some(size.rawValue))
                }
                if let size = delivery.parcelSize, ParcelSize(rawValue: size) == nil {
                    Text(verbatim: size).tag(String?.some(size))
                }
            }
        } header: {
            Text("Delivery")
        } footer: {
            Text("OLX and Allegro Lokalnie need shipping or pickup; Vinted needs the parcel size.")
        }
    }

    private var photosSection: some View {
        Section {
            if !photos.isEmpty, let client = model.client {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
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
                                    ServerImage(client: client, url: client.flipPhotoURL(id: photo.id), pointSize: 80) {
                                        Color.secondary.opacity(0.12)
                                    }
                                    .frame(width: 80, height: 80)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    if index == 0 {
                                        Text("Cover")
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 2)
                                            .background(.ultraThinMaterial, in: Capsule())
                                            .padding(4)
                                    }
                                }
                            }
                            .disabled(isPhotoBusy)
                            .accessibilityLabel("Photo \(index + 1)\(index == 0 ? ", cover" : "")")
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            PhotosPicker(
                selection: $pickerItems,
                maxSelectionCount: max(1, Self.maxPhotos - photos.count),
                matching: .images
            ) {
                HStack {
                    Label(uploadStatus ?? "Add photos", systemImage: "photo.on.rectangle.angled")
                    Spacer()
                    if isPhotoBusy { ProgressView() }
                }
            }
            .disabled(isPhotoBusy || photos.count >= Self.maxPhotos)
            .onChange(of: pickerItems) { uploadPicked() }
        } header: {
            Text(verbatim: "Photos · \(photos.count) of \(Self.maxPhotos)")
        } footer: {
            Text("First photo is the cover. Tap a photo to reorder or delete it. Photos are resized to 2000 px and stored as WebP on your server.")
        }
    }

    private var readySection: some View {
        let records = flip.listingChannels ?? []
        let isReady = flip.readyToList == true
        let gaps = ReadyToList.gaps(listing: builtListing, photoCount: photos.count, channels: readyChannels)
        let retrying = records.contains { ($0.status == .failed || $0.status == .declined) && readyChannels.contains($0.channel) }
        return Section {
            ForEach(FlipChannel.platforms) { channel in
                let record = records.first { $0.channel == channel }
                Toggle(isOn: readyBinding(channel)) {
                    Text(verbatim: channel.rawValue)
                    if let record {
                        Text(verbatim: record.error.map { "\(record.status.label): \($0)" } ?? record.status.label)
                            .foregroundStyle(record.status == .failed ? Color.red : Color.secondary)
                    }
                }
                .disabled(readying || saving || record?.status == .listed)
                if let link = record?.url, let url = URL(string: link) {
                    Link(destination: url) {
                        Label("Open \(channel.rawValue) listing", systemImage: "arrow.up.right.square")
                    }
                }
            }
            Button {
                saveAndMarkReady()
            } label: {
                HStack {
                    Label(
                        isReady ? (retrying ? "Save & retry" : "Save & update ready") : "Save & mark ready to list",
                        systemImage: "paperplane"
                    )
                    Spacer()
                    if readying { ProgressView() }
                }
            }
            .disabled(!isValid || isBusy || drafting || readyChannels.isEmpty || !gaps.isEmpty)
            if isReady {
                Button("Cancel ready to list", role: .destructive, action: cancelReady)
                    .disabled(isBusy)
            }
        } header: {
            Text(isReady ? "Ready to list" : "List with an agent")
        } footer: {
            if !readyChannels.isEmpty && !gaps.isEmpty {
                Text(verbatim: ReadyToList.message(gaps))
                    .foregroundStyle(Color.dealOrange)
            } else {
                Text("Saves this draft and queues picked marketplaces for a connected MCP agent. Listed channels keep their links if you cancel.")
            }
        }
    }

    private var manualChannelsSection: some View {
        Section {
            ForEach(FlipChannel.all) { channel in
                Toggle(isOn: listedOnBinding(channel)) {
                    Text(verbatim: channel.rawValue)
                }
            }
        } header: {
            Text("Listed for sale on")
        } footer: {
            Text("Mark where you posted it yourself so Scout reminds you to take it down everywhere else when it sells.")
        }
    }

    // MARK: - Computed state

    private var isPhotoBusy: Bool { uploadStatus != nil || mutatingPhotos }

    private var isBusy: Bool { saving || readying || isPhotoBusy }

    private var trimmedTitle: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var categoryQuery: String {
        let cat = category.trimmingCharacters(in: .whitespacesAndNewlines)
        return cat.isEmpty ? trimmedTitle : cat
    }

    private var basePriceValue: Double? {
        let raw = basePriceText.trimmingCharacters(in: .whitespaces)
        return raw.isEmpty ? nil : flipPositiveAmount(raw)
    }

    private var isValid: Bool {
        guard !trimmedTitle.isEmpty else { return false }
        let rawBase = basePriceText.trimmingCharacters(in: .whitespaces)
        if !rawBase.isEmpty && flipPositiveAmount(rawBase) == nil { return false }
        for channel in FlipChannel.platforms {
            let raw = (platformPrices[channel] ?? "").trimmingCharacters(in: .whitespaces)
            if !raw.isEmpty && flipPositiveAmount(raw) == nil { return false }
        }
        return true
    }

    private func suggestedPrice(for channel: FlipChannel) -> Double? {
        guard let base = basePriceValue,
              let suggested = Profit.suggestedListingPrice(receive: base, preset: feePresets[channel])
        else { return nil }
        return roundToNines ? Profit.roundToNines(suggested) : suggested
    }

    private func effectivePrice(for channel: FlipChannel) -> Double? {
        let raw = (platformPrices[channel] ?? "").trimmingCharacters(in: .whitespaces)
        if !raw.isEmpty {
            guard let entered = flipPositiveAmount(raw) else { return nil }
            return roundToNines ? Profit.roundToNines(entered) : entered
        }
        return suggestedPrice(for: channel)
    }

    private var builtListing: FlipListing {
        var prices: [String: Double] = [:]
        for channel in FlipChannel.platforms {
            if let value = effectivePrice(for: channel) {
                prices[channel.rawValue] = value
            }
        }
        let cleanCategory = category.trimmingCharacters(in: .whitespacesAndNewlines)
        return FlipListing(
            title: trimmedTitle,
            description: description,
            condition: condition,
            category: cleanCategory.isEmpty ? nil : cleanCategory,
            prices: prices,
            basePrice: basePriceValue,
            delivery: delivery
        ).normalized()
    }

    private func priceBinding(for channel: FlipChannel) -> Binding<String> {
        Binding(
            get: { platformPrices[channel] ?? "" },
            set: { platformPrices[channel] = $0 }
        )
    }

    private func readyBinding(_ channel: FlipChannel) -> Binding<Bool> {
        Binding(
            get: { readyChannels.contains(channel) },
            set: { enabled in
                readyChannels.removeAll { $0 == channel }
                if enabled {
                    readyChannels = FlipChannel.platforms.filter { $0 == channel || readyChannels.contains($0) }
                }
            }
        )
    }

    private func listedOnBinding(_ channel: FlipChannel) -> Binding<Bool> {
        Binding(
            get: { listedOn.contains(channel) },
            set: { enabled in
                listedOn.removeAll { $0 == channel }
                if enabled { listedOn.append(channel) }
            }
        )
    }

    // MARK: - Actions

    private func copyToClipboard(_ text: String, label: String) {
        UIPasteboard.general.string = text
        model.play(.selection)
        copiedNotice = label
    }

    private func autoDraftIfNeeded() async {
        guard !didAutoDraft else { return }
        didAutoDraft = true
        guard let client = model.client, flip.listingKey != nil else { return }
        let needsText = description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let needsPhotos = photos.isEmpty
        guard needsText || needsPhotos else { return }
        drafting = true
        defer { drafting = false }
        do {
            let result = try await client.draftFlipListing(flipId: flip.id)
            applyDraft(result, replaceTitle: needsText && title == flip.title, replaceText: needsText)
        } catch {
            if error.isCancellation { return }
            draftNote = "Could not draft from the original listing: \(error.localizedDescription)"
        }
    }

    private func redraft() {
        guard let client = model.client else { return }
        drafting = true
        error = nil
        Task { @MainActor in
            defer { drafting = false }
            do {
                let notes = flip.listingKey != nil
                    ? ListingDraftNotes()
                    : ListingDraftNotes(title: trimmedTitle, description: description, condition: condition)
                let result = try await client.draftFlipListing(flipId: flip.id, notes: notes)
                applyDraft(result, replaceTitle: true, replaceText: true)
                model.play(.success)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func applyDraft(_ result: FlipListingDraftResult, replaceTitle: Bool, replaceText: Bool) {
        if result.photosAdded > 0 {
            photos = result.flip.photos ?? photos
            flip = result.flip
            onSaved(result.flip)
        }
        let photoNote = result.photosAdded > 0
            ? " Added \(result.photosAdded) photo\(result.photosAdded == 1 ? "" : "s") from it."
            : ""
        let from = result.draft.source.map { "the original \($0.marketplace) listing" } ?? "your notes"
        guard replaceText else {
            if result.photosAdded > 0 {
                draftNote = "Added \(result.photosAdded) photo\(result.photosAdded == 1 ? "" : "s") from \(from)."
            }
            return
        }
        if replaceTitle && !result.draft.title.isEmpty {
            title = result.draft.title
        }
        if !result.draft.description.isEmpty {
            description = result.draft.description
        }
        if let draftedCondition = result.draft.condition, condition == nil {
            condition = draftedCondition
        }
        if !result.draft.category.isEmpty && category.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            category = result.draft.category
        }
        if result.draft.description.isEmpty {
            let capitalizedFrom = from.prefix(1).uppercased() + String(from.dropFirst())
            draftNote = "\(capitalizedFrom) has no description Scout could read.\(photoNote)"
        } else if result.draft.method == "ai" {
            draftNote = "Written from \(from). Check it before saving.\(photoNote)"
        } else {
            draftNote = "Copied from \(from) because AI is not configured. Remove anything about the previous seller.\(photoNote)"
        }
    }

    private func commitServerFlip(_ updated: Flip, syncReadyChannels: Bool = false) {
        var next = updated
        next.photos = next.photos ?? photos
        withAnimation {
            flip = next
            if syncReadyChannels {
                readyChannels = (next.listingChannels ?? []).map(\.channel)
            }
        }
        onSaved(next)
    }

    private func save() {
        guard isValid, let client = model.client else { return }
        saving = true
        error = nil
        let listingToSave = builtListing
        let listedOnToSave = listedOn
        Task { @MainActor in
            defer { saving = false }
            do {
                var saved = try await client.saveFlipListing(flipId: flip.id, listing: listingToSave)
                commitServerFlip(saved)
                if Set(listedOnToSave) != Set(saved.listedOn) {
                    var patch = FlipDraft(flip: saved)
                    patch.listedOn = listedOnToSave
                    saved = try await client.updateFlip(id: flip.id, draft: patch)
                    commitServerFlip(saved)
                }
                model.play(.success)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func saveAndMarkReady() {
        guard isValid, let client = model.client else { return }
        readying = true
        error = nil
        let listingToSave = builtListing
        let channelsToMark = readyChannels
        let listedOnToSave = listedOn
        let order = ReadyToList.saveOrder(
            currentlyReady: flip.readyToList == true,
            oldListing: flip.listing,
            oldChannels: (flip.listingChannels ?? []).map(\.channel),
            newListing: listingToSave,
            newChannels: channelsToMark,
            photoCount: photos.count
        )
        Task { @MainActor in
            defer { readying = false }
            do {
                var latest: Flip
                switch order {
                case .saveThenMarkReady:
                    let saved = try await client.saveFlipListing(flipId: flip.id, listing: listingToSave)
                    commitServerFlip(saved)
                    latest = try await client.markReadyToList(flipId: flip.id, channels: channelsToMark)
                    commitServerFlip(latest, syncReadyChannels: true)
                case .markReadyThenSave:
                    let shrunk = try await client.markReadyToList(flipId: flip.id, channels: channelsToMark)
                    commitServerFlip(shrunk, syncReadyChannels: true)
                    latest = try await client.saveFlipListing(flipId: flip.id, listing: listingToSave)
                    commitServerFlip(latest, syncReadyChannels: true)
                case .cancelThenSaveThenMarkReady:
                    let cancelled = try await client.cancelReadyToList(flipId: flip.id)
                    commitServerFlip(cancelled)
                    let saved = try await client.saveFlipListing(flipId: flip.id, listing: listingToSave)
                    commitServerFlip(saved)
                    latest = try await client.markReadyToList(flipId: flip.id, channels: channelsToMark)
                    commitServerFlip(latest, syncReadyChannels: true)
                }
                if Set(listedOnToSave) != Set(latest.listedOn) {
                    var patch = FlipDraft(flip: latest)
                    patch.listedOn = listedOnToSave
                    let patched = try await client.updateFlip(id: flip.id, draft: patch)
                    commitServerFlip(patched, syncReadyChannels: true)
                    listedOn = patched.listedOn
                } else {
                    listedOn = latest.listedOn
                }
                model.play(.success)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func cancelReady() {
        guard let client = model.client else { return }
        readying = true
        error = nil
        Task { @MainActor in
            defer { readying = false }
            do {
                let cancelled = try await client.cancelReadyToList(flipId: flip.id)
                commitServerFlip(cancelled, syncReadyChannels: true)
                model.play(.impact)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func uploadPicked() {
        guard !pickerItems.isEmpty, !isPhotoBusy, let client = model.client else { return }
        let items = pickerItems
        pickerItems = []
        error = nil
        Task { @MainActor in
            defer {
                uploadStatus = nil
                model.refresh()
            }
            for (index, item) in items.enumerated() {
                uploadStatus = "Uploading \(index + 1) of \(items.count)…"
                do {
                    guard let data = try await item.loadTransferable(type: Data.self),
                          let jpeg = flipListingJPEG(from: data)
                    else {
                        error = "One of the photos couldn't be read."
                        continue
                    }
                    let photo = try await client.uploadFlipPhoto(flipId: flip.id, jpeg: jpeg)
                    withAnimation {
                        photos.append(photo)
                        flip.photos = photos
                    }
                    onSaved(flip)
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
              let client = model.client
        else { return }
        let previous = photos
        var next = photos
        let moved = next.remove(at: source)
        next.insert(moved, at: destination)
        mutatingPhotos = true
        withAnimation {
            photos = next
            flip.photos = next
        }
        error = nil
        Task { @MainActor in
            defer { mutatingPhotos = false }
            do {
                let updated = try await client.orderFlipPhotos(flipId: flip.id, ids: next.map(\.id))
                withAnimation {
                    flip = updated
                    photos = updated.photos ?? next
                }
                onSaved(updated)
                model.play(.selection)
            } catch {
                withAnimation {
                    photos = previous
                    flip.photos = previous
                }
                self.error = error.localizedDescription
            }
        }
    }

    private func deletePhoto(_ photo: FlipPhoto) {
        guard !isPhotoBusy, let client = model.client else { return }
        mutatingPhotos = true
        error = nil
        Task { @MainActor in
            defer { mutatingPhotos = false }
            do {
                try await client.deleteFlipPhoto(id: photo.id)
                withAnimation {
                    photos.removeAll { $0.id == photo.id }
                    flip.photos = photos
                }
                onSaved(flip)
                model.play(.impact)
                model.refresh()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// Searches OLX categories by query and fills the listing draft's free-text
/// `category` field with the selected category label.
private struct ListingCategorySuggestionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var query: String
    @Binding var selected: String
    @State private var options: [OlxCategoryOption] = []
    @State private var loading = false
    @State private var loaded = false
    @State private var error: String?

    init(initialQuery: String, selected: Binding<String>) {
        _query = State(initialValue: initialQuery)
        _selected = selected
    }

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("Search item, e.g. RTX 3070", text: $query)
                        .submitLabel(.search)
                        .onSubmit { Task { await load() } }
                    Button("Search") { Task { await load() } }
                        .disabled(trimmedQuery.isEmpty || loading)
                }
            }
            if !options.isEmpty {
                Section {
                    ForEach(options) { option in
                        Button {
                            selected = String(option.label.prefix(80))
                            dismiss()
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: option.label)
                                        .foregroundStyle(.primary)
                                    Text(verbatim: "\(option.count.formatted()) listings · \(option.category.readablePath)")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if selected.caseInsensitiveCompare(option.label) == .orderedSame {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Color.scoutBlue)
                                }
                            }
                            .padding(.leading, CGFloat(max(0, option.depth - minDepth)) * 12)
                        }
                    }
                } header: {
                    Text(verbatim: "OLX matches for “\(trimmedQuery)”")
                }
            } else if loaded && error == nil {
                Section {
                    Text(verbatim: "No OLX category matches for “\(trimmedQuery)”.")
                        .foregroundStyle(.secondary)
                }
            }
            if let error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.red)
                }
            }
        }
        .overlay {
            if loading && options.isEmpty { ProgressView() }
        }
        .navigationTitle("Suggest category")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if !trimmedQuery.isEmpty { await load() }
        }
    }

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var minDepth: Int {
        options.map(\.depth).min() ?? 1
    }

    private func load() async {
        guard !trimmedQuery.isEmpty, let client = model.client else { return }
        loading = true
        error = nil
        defer {
            loading = false
            loaded = true
        }
        do {
            options = try await client.olxCategories(query: trimmedQuery).sorted { $0.path < $1.path }
        } catch {
            if error.isCancellation { return }
            self.error = error.localizedDescription
        }
    }
}
