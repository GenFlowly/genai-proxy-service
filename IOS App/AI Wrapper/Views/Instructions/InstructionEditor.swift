import Combine
import SwiftUI

// MARK: - The editor's state (InstructionSheet.tsx, useSheetParts.ts, the block editor)

/// An instruction being written: its name, and its blocks as the sheet edits them, text slots
/// between the part boxes so there is always a place to type; every edit goes into the draft,
/// which saves a moment later. Knows what it has learned of each part, so a box draws without
/// asking.
@MainActor
final class InstructionEditorModel: ObservableObject {
    enum Segment: Equatable {
        case text(String)
        /// A part or a new part.
        case box(InstructionBlock)
    }

    struct Item: Identifiable, Equatable {
        let id: Int
        var segment: Segment
    }

    /// What the sheet knows of a part: who it is, its latest version and the texts it has seen.
    struct KnownPart: Equatable {
        var name: String
        var creatorName: String?
        var visibility: PartVisibility?
        var role: String?
        var latestVersion: Int?
        var unavailable = false
        /// The part no longer exists.
        var deleted = false
        var texts: [Int: String] = [:]
        /// The text the published instruction rendered the box with.
        var frozen: String?

        var ownership: PartOwnership { PartOwnership.of(role: role, visibility: visibility) }

        var owner: String {
            unavailable ? PartLabels.unavailableOwner(creatorName: creatorName, deleted: deleted) : PartLabels.owner(ownership, creatorName: creatorName)
        }
    }

    /// A part just made from a selection, its name a field until it's left.
    struct Naming: Equatable {
        var itemId: Int
        var value: String
        var original: String
        /// Nil until the server made the part.
        var partId: String?
    }

    /// Where a part picked in the picker goes.
    enum Placement: Equatable {
        case cursor
        /// Where `/` was typed: it's replaced.
        case slash(itemId: Int, location: Int)
    }

    let draft: VersionedDraft<InstructionSnapshot>
    @Published private(set) var items: [Item] = []
    @Published private(set) var name = ""
    @Published private(set) var known: [String: KnownPart] = [:]
    @Published private(set) var highlighted: Int?
    @Published var naming: Naming?
    /// The picker is open, for this placement.
    @Published var picker: Placement?

    /// The empty sheet's starters: a template, or a copy of one of yours.
    enum Starter: Equatable { case template, copy }
    @Published var starter: Starter?
    @Published private(set) var focusedItem: Int?

    var getToken: () async throws -> String = { throw APIError(status: 401, message: "Not signed in") }
    var toast: (String) -> Void = { _ in }
    /// The part made or learned here, for the store's lists.
    var onPartCreated: (PartResponse) -> Void = { _ in }
    /// The person's own parts as they are listed now.
    var listedParts: () -> Set<String> = { [] }

    private var carets: [Int: Int] = [:]
    private var lastFocused: Int?
    private var nextId = 0
    private var pushed: InstructionSnapshot?
    private var renameAfterCreate: String?
    /// The part being made of a New part box: one box makes one part, whatever is typed in it meanwhile.
    private struct NewPart {
        /// What the box held when it was last left.
        var left: PartSnapshot
        var isBusy = false
        /// The part as it was sent, with the parts there were before; without `made`, nobody knows whether it was made.
        var sent: (part: PartSnapshot, listed: Set<String>)?
        /// The part, with the name and text it was last given from here.
        var made: PartResponse?
    }
    private var newParts: [Int: NewPart] = [:]
    private var fetching = Set<String>()

    /// How long a box just placed keeps its ring.
    static let highlightSeconds: Duration = .seconds(2)

    init(draft: VersionedDraft<InstructionSnapshot>) {
        self.draft = draft
    }

    var instructionId: String? { draft.id.isEmpty ? nil : draft.id }

    var snapshot: InstructionSnapshot { InstructionSnapshot(name: name, blocks: Self.blocks(items)) }

    // MARK: Blocks and items

    /// The blocks the items hold: empty text slots dropped.
    static func blocks(_ items: [Item]) -> [InstructionBlock] {
        items.compactMap { item in
            switch item.segment {
            case .text(let text): return text.isEmpty ? nil : .text(text)
            case .box(let block): return block
            }
        }
    }

    /// The items for `blocks`: a text slot before, between and after the boxes, adjacent text
    /// blocks as one, joined by a line break as one document holds them.
    func makeItems(_ blocks: [InstructionBlock]) -> [Item] {
        var segments: [Segment] = []
        for block in blocks {
            if case .text(let text) = block {
                if case .text(let previous)? = segments.last {
                    segments[segments.count - 1] = .text(previous.isEmpty ? text : previous + "\n" + text)
                } else {
                    segments.append(.text(text))
                }
            } else {
                if case .text? = segments.last {} else { segments.append(.text("")) }
                segments.append(.box(block))
            }
        }
        if case .text? = segments.last {} else { segments.append(.text("")) }
        return segments.map { Item(id: newId(), segment: $0) }
    }

    private func newId() -> Int {
        nextId += 1
        return nextId
    }

    private func index(_ itemId: Int) -> Int? { items.firstIndex { $0.id == itemId } }

    /// The draft's snapshot changed from outside (opened, restored, discarded): the sheet follows.
    func sync(_ snapshot: InstructionSnapshot?) {
        guard let snapshot, snapshot != pushed else { return }
        pushed = snapshot
        name = snapshot.name
        items = makeItems(snapshot.blocks)
        naming = nil
    }

    private func push() {
        let next = snapshot
        pushed = next
        draft.update(next)
    }

    // MARK: Parts known

    /// What the instruction's response says of its boxes.
    func learn(_ refs: [InstructionPartRef]) {
        for ref in refs {
            var part = known[ref.partId] ?? KnownPart(name: ref.name)
            part.name = ref.name
            part.creatorName = ref.creatorName
            part.visibility = ref.visibility
            part.role = ref.role
            part.latestVersion = ref.latestVersion ?? part.latestVersion
            part.deleted = ref.deleted == true
            part.unavailable = ref.unavailable == true || part.deleted
            if let text = ref.text {
                part.frozen = text
                if let rendered = ref.renderedVersion { part.texts[rendered] = text }
            }
            known[ref.partId] = part
        }
    }

    /// A part as the server answered it: its version's text.
    func learn(_ response: PartResponse) {
        var part = known[response.id] ?? KnownPart(name: response.name)
        if response.version >= (part.latestVersion ?? 0) {
            part.name = response.name
            part.latestVersion = response.version
        }
        part.creatorName = response.creatorName
        part.visibility = response.visibility
        part.role = response.role
        part.unavailable = false
        part.deleted = false
        if response.version > 0 { part.texts[response.version] = response.text }
        known[response.id] = part
    }

    /// The text a box shows: its pinned version's, or the latest's, else what it rendered with.
    func savedText(_ block: InstructionBlock) -> String {
        switch block {
        case .text(let text), .newPart(_, let text): return text
        case .part(let partId, let version):
            let part = known[partId]
            let shown = version ?? part?.latestVersion
            return shown.flatMap { part?.texts[$0] } ?? part?.frozen ?? ""
        }
    }

    /// Fetches a version's text the sheet hasn't seen (the latest when nil).
    func ensureText(_ partId: String, version: Int?) {
        let part = known[partId]
        guard part?.unavailable != true else { return }
        if let shown = version ?? part?.latestVersion, part?.texts[shown] != nil { return }
        let key = "\(partId)#\(version ?? 0)"
        guard fetching.insert(key).inserted else { return }
        Task {
            defer { fetching.remove(key) }
            guard let token = try? await getToken() else { return }
            if let version, let found = try? await PartService.version(token: token, partId: partId, version: version) {
                learn(found)
            } else if version == nil, let found = try? await PartService.get(token: token, partId: partId) {
                learn(found)
            }
        }
    }

    // MARK: Editing

    func setName(_ value: String) {
        name = value
        push()
    }

    func setText(_ itemId: Int, _ text: String) {
        guard let at = index(itemId), case .text(let current) = items[at].segment, current != text else { return }
        items[at].segment = .text(text)
        push()
    }

    func caret(_ itemId: Int, _ location: Int) { carets[itemId] = location }

    func focus(_ itemId: Int, _ focused: Bool) {
        if focused {
            focusedItem = itemId
            lastFocused = itemId
        } else if focusedItem == itemId {
            focusedItem = nil
        }
    }

    func setMode(_ itemId: Int, version: Int?) {
        guard let at = index(itemId), case .box(.part(let partId, _)) = items[at].segment else { return }
        items[at].segment = .box(.part(partId: partId, version: version))
        push()
        ensureText(partId, version: version)
    }

    /// Remove the part: the box becomes a text block with its current text, so nothing is lost.
    func removeBox(_ itemId: Int) {
        guard let at = index(itemId), case .box(let block) = items[at].segment else { return }
        replaceBoxWithText(at: at, text: savedText(block))
        push()
    }

    private func replaceBoxWithText(at: Int, text: String) {
        func textAt(_ i: Int) -> String? {
            guard items.indices.contains(i), case .text(let t) = items[i].segment else { return nil }
            return t
        }
        let before = textAt(at - 1), after = textAt(at + 1)
        let merged = [before, text, after].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
        let from = before != nil ? at - 1 : at
        let to = after != nil ? at + 1 : at
        let keep = before != nil ? items[at - 1].id : newId()
        items.replaceSubrange(from...to, with: [Item(id: keep, segment: .text(merged))])
    }

    /// Puts `block` where the picker was opened from: the `/`, else the caret, else the end.
    func place(_ block: InstructionBlock, at placement: Placement?) {
        var target: (itemId: Int, location: Int)?
        if case .slash(let itemId, let location)? = placement, let at = index(itemId), case .text(var text) = items[at].segment {
            let content = text as NSString
            if location < content.length, content.substring(with: NSRange(location: location, length: 1)) == "/" {
                text = content.replacingCharacters(in: NSRange(location: location, length: 1), with: "")
                items[at].segment = .text(text)
            }
            target = (itemId, location)
        } else if let focused = lastFocused, index(focused) != nil, let caret = carets[focused] {
            target = (focused, caret)
        }
        let boxId = newId()
        if let target, let at = index(target.itemId), case .text(let text) = items[at].segment {
            let (before, after) = Self.split(text, at: target.location)
            items.replaceSubrange(at...at, with: [
                Item(id: items[at].id, segment: .text(before)),
                Item(id: boxId, segment: .box(block)),
                Item(id: newId(), segment: .text(after)),
            ])
        } else {
            if case .text(let last)? = items.last?.segment, last.isEmpty {
                items.insert(Item(id: boxId, segment: .box(block)), at: items.count - 1)
            } else {
                items.append(Item(id: boxId, segment: .box(block)))
                items.append(Item(id: newId(), segment: .text("")))
            }
        }
        highlight(boxId)
        push()
    }

    /// `text` cut at a UTF-16 offset, without the one line break on each side a box takes.
    static func split(_ text: String, at location: Int) -> (String, String) {
        let content = text as NSString
        let cut = max(0, min(location, content.length))
        var before = content.substring(to: cut)
        var after = content.substring(from: cut)
        if before.hasSuffix("\n") { before.removeLast() }
        if after.hasPrefix("\n") { after.removeFirst() }
        return (before, after)
    }

    private func highlight(_ itemId: Int) {
        highlighted = itemId
        Task {
            try? await Task.sleep(for: Self.highlightSeconds)
            if highlighted == itemId { highlighted = nil }
        }
    }

    /// A part picked in the picker. One already in the instruction is shown rather than placed
    /// twice; a Library part goes in pinned to the version adopted, any other follows its latest.
    func pick(_ part: PartResponse, library: Bool) {
        let placement = picker
        picker = nil
        if let existing = items.first(where: { if case .box(.part(let id, _)) = $0.segment { return id == part.id }; return false }) {
            highlight(existing.id)
            return
        }
        learn(part)
        place(.part(partId: part.id, version: library ? part.version : nil), at: placement)
    }

    /// New part from the picker: an editable box, created once it's left with a name and text.
    func newPart(named name: String) {
        let placement = picker
        picker = nil
        place(.newPart(name: name, text: ""), at: placement)
    }

    func updateNewPart(_ itemId: Int, name: String, text: String) {
        guard let at = index(itemId), case .box(.newPart) = items[at].segment else { return }
        items[at].segment = .box(.newPart(name: name, text: text))
        push()
    }

    private func heldByNewPart(_ itemId: Int) -> PartSnapshot? {
        guard let at = index(itemId), case .box(.newPart(let name, let text)) = items[at].segment else { return nil }
        return PartSnapshot(name: name.trimmingCharacters(in: .whitespacesAndNewlines), text: text)
    }

    /// A New part box was left: with a name and text it becomes a part.
    func createNewPart(_ itemId: Int) {
        guard let left = heldByNewPart(itemId), !left.name.isEmpty, !left.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        var box = newParts[itemId] ?? NewPart(left: left)
        let isBusy = box.isBusy
        box.left = left
        box.isBusy = true
        newParts[itemId] = box
        guard !isBusy else { return }
        Task {
            defer { newParts[itemId]?.isBusy = false }
            do {
                try await makeNewPart(itemId)
            } catch {
                toast((error as? APIError).map(\.message) ?? L("instructionsPage.sheet.partFailed"))
            }
        }
    }

    private func makeNewPart(_ itemId: Int) async throws {
        let token = try await getToken()
        if let box = newParts[itemId], let sent = box.sent, box.made == nil {
            newParts[itemId]?.made = try await PartService.findCreated(token: token, sent: sent.part, before: sent.listed, draft: false)
        } else if let box = newParts[itemId], box.made == nil {
            newParts[itemId]?.sent = (box.left, listedParts())
            do {
                var created = try await PartService.create(token: token, request: CreatePartRequest(name: box.left.name, text: box.left.text))
                (created.name, created.text) = (box.left.name, box.left.text)
                newParts[itemId]?.made = created
            } catch {
                if !error.isAnswerLost { newParts[itemId]?.sent = nil }
                throw error
            }
        }
        // Leaving the box again doesn't make a second part: without the first, the commit makes it.
        guard var made = newParts[itemId]?.made else { return }
        onPartCreated(made)
        while let now = heldByNewPart(itemId), now != PartSnapshot(name: made.name, text: made.text) {
            // Still being typed in: leaving it goes on from here.
            guard now == newParts[itemId]?.left else { return }
            made.version = try await VersioningService.commitPart(token: token, partId: made.id, base: made.version, snapshot: now)
            (made.name, made.text) = (now.name, now.text)
            newParts[itemId]?.made = made
            onPartCreated(made)
        }
        newParts[itemId] = nil
        learn(made)
        guard let at = index(itemId), case .box(.newPart) = items[at].segment else { return }
        items[at].segment = .box(.part(partId: made.id, version: nil))
        push()
    }

    /// Start from a template, or Copy an instruction: its blocks, and its name when there is none yet.
    func start(from source: InstructionResponse) {
        starter = nil
        learn(source.parts ?? [])
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { name = source.name }
        items = makeItems(source.content)
        push()
    }

    /// A part picked elsewhere (the Library, a part's page) goes in at the end.
    func add(_ part: PartResponse, library: Bool) {
        picker = nil
        pick(part, library: library)
    }

    // MARK: Make this a part

    /// The selection becomes a part at once (v1 = the selection, named after its first line) and a
    /// box in naming mode takes its place.
    func makePart(_ itemId: Int, range: NSRange, selected: String) {
        let text = selected.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let at = index(itemId), case .text(let content) = items[at].segment else { return }
        let ns = content as NSString
        guard NSMaxRange(range) <= ns.length else { return }
        let proposed = InstructionText.nameFromText(text)
        let partName = proposed.isEmpty ? L("instructionsPage.untitled") : proposed
        var before = ns.substring(to: range.location)
        var after = ns.substring(from: NSMaxRange(range))
        if before.hasSuffix("\n") { before.removeLast() }
        if after.hasPrefix("\n") { after.removeFirst() }
        let boxId = newId()
        items.replaceSubrange(at...at, with: [
            Item(id: items[at].id, segment: .text(before)),
            Item(id: boxId, segment: .box(.newPart(name: partName, text: text))),
            Item(id: newId(), segment: .text(after)),
        ])
        naming = Naming(itemId: boxId, value: partName, original: partName)
        renameAfterCreate = nil
        push()
        Task { await createMadePart(boxId: boxId, name: partName, text: text) }
    }

    private func createMadePart(boxId: Int, name: String, text: String) async {
        do {
            let created = try await PartService.create(
                token: try await getToken(),
                request: CreatePartRequest(name: name, text: text, fromInstructionId: instructionId)
            )
            learn(created)
            onPartCreated(created)
            if let at = index(boxId) {
                items[at].segment = .box(.part(partId: created.id, version: nil))
                push()
            }
            if naming?.itemId == boxId { naming?.partId = created.id }
            let pending = renameAfterCreate
            renameAfterCreate = nil
            if let pending, pending != name { await rename(created.id, to: pending) }
            toast(L("instructionsPage.sheet.partMade", ["name": pending ?? naming?.value ?? name]))
        } catch {
            if let at = index(boxId) {
                replaceBoxWithText(at: at, text: text)
                push()
            }
            if naming?.itemId == boxId { naming = nil }
            toast((error as? APIError).map(\.message) ?? L("instructionsPage.sheet.partFailed"))
        }
    }

    func setNamingValue(_ value: String) {
        naming?.value = value
    }

    /// The name field was left: a new name is committed as the part's next version.
    func finishNaming() {
        guard let current = naming else { return }
        naming = nil
        let value = current.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value != current.original else { return }
        if let partId = current.partId {
            Task { await rename(partId, to: value) }
        } else {
            renameAfterCreate = value
        }
    }

    private func rename(_ partId: String, to name: String) async {
        let base = known[partId]?.latestVersion ?? 1
        let text = known[partId]?.texts[base] ?? ""
        do {
            let version = try await VersioningService.commitPart(token: try await getToken(), partId: partId, base: base, snapshot: PartSnapshot(name: name, text: text))
            var part = known[partId] ?? KnownPart(name: name)
            part.name = name
            part.latestVersion = version
            part.texts[version] = text
            known[partId] = part
        } catch {
            toast(error.changeFailure(L("instructionsPage.sheet.renameFailed")))
        }
    }

    // MARK: What the server refused

    /// A commit refused because a box names a deleted part: the box becomes its frozen text.
    func answer(_ refusal: ServerMessage?) {
        guard let refusal, refusal.code == "PART_NOT_FOUND" else { return }
        let params = refusal.params ?? [:]
        let gone = items.first { item in
            guard case .box(.part(let partId, _)) = item.segment else { return false }
            if let id = params["partId"] { return id == partId }
            return params["name"].map { $0 == partId || $0 == known[partId]?.name } ?? false
        }
        guard let gone, let at = index(gone.id), case .box(let block) = gone.segment, case .part(let partId, _) = block else { return }
        let named = known[partId]?.name ?? params["name"] ?? L("instructionsPage.reason.aPart")
        replaceBoxWithText(at: at, text: known[partId]?.frozen ?? savedText(block))
        push()
        draft.clearFailure()
        toast(L("instructionsPage.sheet.partGone", ["name": named]))
    }
}

// MARK: - The sheet, editable

/// The editable sheet: the name, the meta line, each text slot and part box in order, the foot
/// with the word count, the `/` hint and Add a part.
struct InstructionSheetEditor: View {
    @ObservedObject var model: InstructionEditorModel
    let meta: String
    var onOpenPart: ((String) -> Void)?
    let testId: String

    @FocusState private var titleFocused: Bool

    private var words: Int {
        model.items.reduce(0) { sum, item in
            switch item.segment {
            case .text(let text): return sum + InstructionText.countWords(text)
            case .box(let block): return sum + InstructionText.countWords(model.savedText(block))
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(
                L("instructionsPage.sheet.titlePlaceholder"),
                text: Binding(get: { model.name }, set: { model.setName($0) }),
                axis: .vertical
            )
            .webText(serif: 24, 600, lineHeight: 30)
            .foregroundStyle(AppTheme.textPrimary)
            .tint(AppTheme.primary)
            .focused($titleFocused)
            .accessibilityLabel(L("instructionsPage.sheet.titleLabel"))
            .accessibilityIdentifier("\(testId)-title")
            Text(meta)
                .webText(13)
                .foregroundStyle(AppTheme.textMuted)
                .padding(.bottom, 8)
                .accessibilityIdentifier("\(testId)-meta")
            ForEach(model.items) { item in
                itemView(item)
            }
            foot
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
    }

    @ViewBuilder
    private func itemView(_ item: InstructionEditorModel.Item) -> some View {
        switch item.segment {
        case .text(let text):
            let blank = model.items.count == 1
            SheetTextView(
                text: Binding(get: { text }, set: { model.setText(item.id, $0) }),
                editable: true,
                placeholder: blank ? L("instructionsPage.sheet.placeholder") : nil,
                accessibilityLabel: L("instructionsPage.sheet.editorLabel"),
                onMakePart: { range, selected in model.makePart(item.id, range: range, selected: selected) },
                onSlash: { location in model.picker = .slash(itemId: item.id, location: location) },
                onCaret: { model.caret(item.id, $0) },
                onFocus: { model.focus(item.id, $0) },
                testId: "\(testId)-text-\(model.items.firstIndex(of: item) ?? 0)"
            )
        case .box(let block):
            box(item, block)
                .padding(.vertical, 8)
        }
    }

    @ViewBuilder
    private func box(_ item: InstructionEditorModel.Item, _ block: InstructionBlock) -> some View {
        let boxIndex = model.items.filter { if case .box = $0.segment { return true }; return false }.firstIndex(of: item) ?? 0
        let boxTestId = "part-box-\(boxIndex)"
        switch block {
        case .newPart(let name, let text):
            if let naming = model.naming, naming.itemId == item.id {
                PartBoxView(
                    name: naming.value, owner: PartLabels.owner(.yours, creatorName: nil), savedText: text, highlight: true,
                    naming: Binding(get: { model.naming?.value ?? "" }, set: { model.setNamingValue($0) }),
                    onNamingDone: { model.finishNaming() }, testId: boxTestId
                )
            } else {
                PartBoxView(
                    name: name, owner: PartLabels.owner(.yours, creatorName: nil), editable: true, highlight: model.highlighted == item.id,
                    newPart: PartBoxView.NewPart(
                        name: Binding(get: { name }, set: { model.updateNewPart(item.id, name: $0, text: text) }),
                        text: Binding(get: { text }, set: { model.updateNewPart(item.id, name: name, text: $0) }),
                        onLeave: { model.createNewPart(item.id) }
                    ),
                    onRemove: { model.removeBox(item.id) },
                    testId: boxTestId
                )
            }
        case .part(let partId, let version):
            let part = model.known[partId]
            let naming = model.naming?.itemId == item.id ? model.naming : nil
            PartBoxView(
                name: naming?.value ?? part?.name ?? "",
                owner: part?.owner ?? "",
                unavailable: part?.unavailable == true,
                version: version,
                latestVersion: part?.latestVersion,
                savedText: model.savedText(block),
                editable: true,
                highlight: model.highlighted == item.id || naming != nil,
                pinnedNote: part?.ownership == .public && version != nil,
                naming: naming.map { _ in Binding(get: { model.naming?.value ?? "" }, set: { model.setNamingValue($0) }) },
                onNamingDone: { model.finishNaming() },
                onModeChange: { model.setMode(item.id, version: $0) },
                onOpenPart: onOpenPart.map { open in { open(partId) } },
                onRemove: { model.removeBox(item.id) },
                onUpdateToLatest: { model.setMode(item.id, version: nil) },
                testId: boxTestId
            )
            .task(id: "\(partId)#\(version ?? 0)") { model.ensureText(partId, version: version) }
        case .text:
            EmptyView()
        }
    }

    @ViewBuilder
    private var foot: some View {
        if InstructionText.isBlank(model.snapshot) {
            starters
        } else {
            words_
        }
    }

    /// An empty sheet's starters: Add a part, Start from a template, Copy an instruction.
    private var starters: some View {
        FlowLayout(spacing: 8, lineSpacing: 8) {
            PillButton(label: L("instructionsPage.sheet.addPart"), icon: "add-icon", style: .secondary, size: .sm, minWidth: nil) {
                model.picker = .cursor
            }
            .fixedSize()
            .accessibilityIdentifier("\(testId)-starter-part")
            PillButton(label: L("instructionsPage.sheet.startFromTemplate"), style: .secondary, size: .sm, minWidth: nil) {
                model.starter = .template
            }
            .fixedSize()
            .accessibilityIdentifier("\(testId)-starter-template")
            PillButton(label: L("instructionsPage.sheet.copyInstruction"), style: .secondary, size: .sm, minWidth: nil) {
                model.starter = .copy
            }
            .fixedSize()
            .accessibilityIdentifier("\(testId)-starter-copy")
        }
        .padding(.top, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(testId)-starters")
    }

    private var words_: some View {
        let blocks = InstructionEditorModel.blocks(model.items)
        let boxes = InstructionText.boxCount(blocks)
        let waiting = InstructionText.emptyNewParts(blocks) > 0
        return VStack(alignment: .leading, spacing: 8) {
            if waiting {
                Text(L("instructionsPage.sheet.newPartEmpty"))
                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.danger)
                    .accessibilityIdentifier("\(testId)-new-part-empty")
            }
            HStack(spacing: 12) {
                if words > 0 {
                    Text(L("instructionsPage.sheet.words", ["count": words]) + (boxes > 0 ? " · " + L("instructionsPage.sheet.parts", ["count": boxes]) : ""))
                        .webText(13)
                        .foregroundStyle(AppTheme.textMuted)
                        .accessibilityIdentifier("\(testId)-words")
                } else if boxes == 0 {
                    Text(L("instructionsPage.sheet.slashHint")).webText(13).foregroundStyle(AppTheme.textMuted)
                }
                Spacer(minLength: 0)
                PillButton(label: L("instructionsPage.sheet.addPart"), icon: "add-icon", style: .secondary, size: .sm, minWidth: nil) {
                    model.picker = .cursor
                }
                .fixedSize()
                .accessibilityIdentifier("\(testId)-add-part")
            }
            .frame(minHeight: 32)
        }
        .padding(.top, 8)
    }
}

// MARK: - The part picker, as a sheet (the library's PartPicker)

/// Add a part: a search field, then Mine, Shared with me and the Library, Browse the whole
/// library and New part. A query filters the lists here and asks the server's search, which
/// takes over once it answers.
struct PartPickerSheet: View {
    @EnvironmentObject var auth: AuthStore
    var initialQuery = ""
    let onPick: (PartResponse, _ library: Bool) -> Void
    let onNew: (String) -> Void
    let onBrowse: () -> Void
    let onClose: () -> Void

    /// The Library group shows the start of the list; Browse the whole library has the rest.
    static let libraryItems = 5
    static let previewChars = 120

    @State private var query = ""
    @State private var library: [PartResponse]?
    @State private var libraryFailed = false
    @StateObject private var search = PartPickerSearch()

    private var trimmed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func listed(_ scope: PartScope) -> [PartResponse]? {
        if !trimmed.isEmpty, let found = search.found { return found[scope] ?? [] }
        let source: [PartResponse]?
        switch scope {
        case .mine: source = auth.myParts
        case .shared: source = auth.sharedParts
        default: source = library
        }
        guard let source else { return nil }
        let committed = source.filter { $0.version > 0 }
        guard !trimmed.isEmpty else { return scope == .library ? Array(committed.prefix(Self.libraryItems)) : committed }
        let needle = trimmed.lowercased()
        return Array(committed.filter { $0.name.lowercased().contains(needle) || $0.text.prefix(Self.previewChars).lowercased().contains(needle) }
            .prefix(PartService.searchLimit))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(L("instructionsPage.picker.title")).webText(17, 600).foregroundStyle(AppTheme.textPrimary)
                Spacer()
                Button(action: onClose) {
                    WebIcon(name: "close", size: 20, color: AppTheme.textMuted).frame(width: 44, height: 44)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L("instructionsPage.picker.close"))
                .accessibilityIdentifier("part-picker-close")
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            InputTextWithHint(placeholder: L("instructionsPage.picker.searchPlaceholder"), text: $query, autofocus: true)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
                .accessibilityIdentifier("part-picker-search")
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    if search.hasFailed {
                        Text(L("layout.mobileMenu.searchFailed"))
                            .webText(13.5).foregroundStyle(AppTheme.textMuted)
                            .padding(.horizontal, 12).frame(minHeight: 36, alignment: .leading)
                            .accessibilityIdentifier("part-picker-search-failed")
                    }
                    group(.mine, title: L("instructionsPage.picker.mine"), empty: L("instructionsPage.picker.emptyMine"))
                    group(.shared, title: L("instructionsPage.picker.shared"), empty: L("instructionsPage.picker.emptyShared"))
                    group(.library, title: L("instructionsPage.picker.library"), empty: L("instructionsPage.picker.emptyLibrary"))
                    Button(action: onBrowse) {
                        Text(L("instructionsPage.picker.browseLibrary")).webText(14.5, 500).foregroundStyle(AppTheme.primary)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .padding(.horizontal, 12)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(RowPressStyle())
                    .accessibilityIdentifier("part-picker-browse")
                    Rectangle().fill(AppTheme.border).frame(height: 1).padding(.vertical, 4)
                    Button { onNew(trimmed) } label: {
                        HStack(spacing: 10) {
                            WebIcon(name: "add-icon", size: 16, color: AppTheme.textPrimary)
                            Text(trimmed.isEmpty ? L("instructionsPage.picker.newPart") : L("instructionsPage.picker.newPartNamed", ["name": trimmed]))
                                .webText(15, 500).foregroundStyle(AppTheme.textPrimary)
                        }
                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                        .padding(.horizontal, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RowPressStyle())
                    .accessibilityIdentifier("part-picker-new")
                }
                .padding(.horizontal, 4)
                .padding(.bottom, 24)
            }
        }
        .background(AppTheme.surface)
        .onAppear { query = initialQuery }
        .onChange(of: trimmed) { _, value in search.ask(value) { try await auth.getAccessTokenSilently() } }
        .task {
            await auth.refreshParts()
            guard let token = try? await auth.getAccessTokenSilently() else { return }
            do {
                library = try await PartService.list(token: token, scope: .library).parts
            } catch {
                libraryFailed = true
            }
        }
    }

    /// After a failed search, a group without a match on the device isn't shown: the server may have had one.
    @ViewBuilder
    private func group(_ scope: PartScope, title: String, empty: String) -> some View {
        let parts = listed(scope)
        if !(search.hasFailed && parts?.isEmpty == true) {
            MenuCardLabel(title: title)
                .padding(.horizontal, 4)
            items(parts, scope, empty: empty)
        }
    }

    @ViewBuilder
    private func items(_ parts: [PartResponse]?, _ scope: PartScope, empty: String) -> some View {
        if let parts {
            if parts.isEmpty {
                Text(trimmed.isEmpty ? empty : L("instructionsPage.picker.noMatches"))
                    .webText(13.5).foregroundStyle(AppTheme.textMuted)
                    .padding(.horizontal, 12).frame(minHeight: 36, alignment: .leading)
            }
            ForEach(parts) { part in
                Button { onPick(part, scope == .library) } label: { row(part) }
                    .buttonStyle(RowPressStyle())
                    .accessibilityIdentifier("part-picker-item-\(part.id)")
            }
        } else {
            Text(scope == .library && libraryFailed ? L("instructionsPage.sheet.partsFailed") : L("instructionsPage.loading"))
                .webText(13.5).foregroundStyle(AppTheme.textMuted)
                .padding(.horizontal, 12).frame(minHeight: 36, alignment: .leading)
        }
    }

    private func row(_ part: PartResponse) -> some View {
        let preview = String(part.text.prefix(Self.previewChars)).split(whereSeparator: \.isNewline).joined(separator: " ")
        let ownership = PartOwnership.of(role: part.role, visibility: part.visibility)
        let detail = ownership == .yours ? preview : L("instructionsPage.partBox.byCreator", ["name": part.creatorName ?? ""]) + " · " + preview
        return HStack(alignment: .top, spacing: 10) {
            WebIcon(name: "link", size: 14, color: AppTheme.textMuted).padding(.top, 3)
            VStack(alignment: .leading, spacing: 2) {
                WebTruncatedLine(part.name).webText(15, 600).foregroundStyle(AppTheme.textPrimary)
                Text(detail).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted).lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// The server's search behind the picker: Mine, Shared with me and the Library each on their own,
/// so a part lands in the group that decides how it's placed. Until it answers, and beside the
/// word that it failed, the picker shows its lists filtered on the device.
@MainActor
final class PartPickerSearch: ObservableObject {
    @Published private(set) var found: [PartScope: [PartResponse]]?
    @Published private(set) var hasFailed = false
    private(set) var task: Task<Void, Never>?

    func ask(_ query: String, token: @escaping () async throws -> String) {
        task?.cancel()
        found = nil
        hasFailed = false
        guard !query.isEmpty else { return }
        task = Task {
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            do {
                let token = try await token()
                async let mine = PartService.search(token: token, query: query, scope: .mine)
                async let shared = PartService.search(token: token, query: query, scope: .shared)
                async let library = PartService.search(token: token, query: query, scope: .library)
                let (own, others, everyone) = try await (mine, shared, library)
                if !Task.isCancelled { found = [.mine: own.parts, .shared: others.parts, .library: everyone.parts] }
            } catch {
                if !Task.isCancelled { hasFailed = true }
            }
        }
    }
}
