import Foundation

// MARK: - Labels (instructionLabels.ts)

/// The words the Instructions page shows about an instruction: its menu row, who can use it,
/// how it was used, when it was committed.
enum InstructionLabels {
    /// A commit this recent reads "just now" rather than today's date.
    static let justNowSeconds: TimeInterval = 60

    /// A menu row's second word: "draft", "44 chats", "2 agents" or "v3".
    static func rowDetail(_ instruction: InstructionResponse, agentCount: Int) -> String {
        if instruction.version == 0 { return L("instructionsPage.row.draft") }
        if let used = instruction.usageCount, used > 0 { return L("instructionsPage.row.chats", ["count": used]) }
        if agentCount > 0 { return L("instructionsPage.row.agents", ["count": agentCount]) }
        return L("instructionsPage.row.version", ["version": instruction.version])
    }

    /// Drafts not yet committed first, then the most recently used, then the newest.
    static func sortedForMenu(_ list: [InstructionResponse]) -> [InstructionResponse] {
        func time(_ raw: String?) -> TimeInterval { ServerDate.parse(raw)?.timeIntervalSince1970 ?? 0 }
        func rank(_ item: InstructionResponse) -> Int { item.version == 0 ? 0 : (item.usageCount ?? 0) > 0 ? 1 : 2 }
        func recency(_ item: InstructionResponse) -> TimeInterval { item.version == 0 ? time(item.draft?.updatedAt) : time(item.lastUsedAt) }
        return list.enumerated().sorted { a, b in
            let (x, y) = (a.element, b.element)
            if rank(x) != rank(y) { return rank(x) < rank(y) }
            if recency(x) != recency(y) { return recency(x) > recency(y) }
            if time(x.createdAt) != time(y.createdAt) { return time(x.createdAt) > time(y.createdAt) }
            return a.offset < b.offset
        }.map(\.element)
    }

    /// How many of the account's agents run each instruction.
    static func agentCounts(_ agents: [Agent]) -> [String: Int] {
        var counts: [String: Int] = [:]
        for agent in agents {
            var used = Set<String>()
            for node in agent.nodes {
                if let id = JSONValue.parse(node.config)?["instruction_id"]?.string, !id.isEmpty { used.insert(id) }
            }
            for id in used { counts[id, default: 0] += 1 }
        }
        return counts
    }

    /// Who can use it, in a few words. `shares` is nil until the server has been asked. When that failed, nobody knows.
    static func sharingSummary(role: String, shares: Result<[SearchUserResponse], Error>?) -> String {
        if role == "VIEW" { return L("instructionsPage.sharing.sharedWithYouView") }
        if role == "EDIT" { return L("instructionsPage.sharing.sharedWithYouEdit") }
        guard let shares else { return L("instructionsPage.loading") }
        guard case .success(let shares) = shares else { return L("common.shareModal.loadFailed") }
        if shares.contains(where: { $0.customerId == PublicShare.customerId }) { return L("instructionsPage.sharing.everyone") }
        let people = shares.filter { $0.customerId != PublicShare.customerId }
        return people.isEmpty ? L("instructionsPage.sharing.onlyYou") : L("instructionsPage.sharing.youAndOthers", ["count": people.count])
    }

    static func usageSummary(_ usage: InstructionUsageResponse?) -> String {
        guard let usage, usage.usageCount > 0, let last = usage.lastUsedAt else { return L("instructionsPage.usage.never") }
        return L("instructionsPage.usage.summary", ["count": usage.usageCount, "date": MemoryLabels.dateOnly(last)])
    }

    /// When a version was committed: "just now", or its date.
    static func committedWhen(_ createdAt: String?, now: Date = Date()) -> String {
        guard let createdAt else { return "" }
        if let at = ServerDate.parse(createdAt), now.timeIntervalSince(at) < justNowSeconds, now >= at { return L("instructionsPage.dock.justNow") }
        return MemoryLabels.dateOnly(createdAt)
    }

    /// "v4 · Nov 30, 2026", or "v4" for a version saved before dates were kept.
    static func versionLabel(_ version: Int, at: String?) -> String {
        guard let at, !MemoryLabels.dateOnly(at).isEmpty else { return L("instructionsPage.row.version", ["version": version]) }
        return L("instructionsPage.dock.versionValue", ["version": version, "date": MemoryLabels.dateOnly(at)])
    }
}

/// The customer id a share with everyone goes to: the public instructions, the Library.
enum PublicShare {
    static let customerId = "PUBLIC"
    static let user = SearchUserResponse(customerId: customerId, name: nil, username: "Public", picture: nil, role: "VIEW")
}

// MARK: - Parts (partInfo.ts)

/// Whose a part is, from the reader's side: their own, shared with them, or the Library's.
nonisolated enum PartOwnership: Equatable {
    case yours, shared, `public`

    static func of(role: String?, visibility: PartVisibility?) -> PartOwnership {
        if role == "OWNER" { return .yours }
        return visibility == .public ? .public : .shared
    }
}

enum PartLabels {
    /// "yours", "by alex · shared" or "by maria · public".
    static func owner(_ ownership: PartOwnership, creatorName: String?) -> String {
        switch ownership {
        case .yours: return L("instructionsPage.partBox.yours")
        case .shared: return L("instructionsPage.partBox.byCreator", ["name": creatorName ?? ""]) + " · " + L("instructionsPage.partBox.shared")
        case .public: return L("instructionsPage.partBox.byCreator", ["name": creatorName ?? ""]) + " · " + L("instructionsPage.partBox.public")
        }
    }

    /// A box whose part the reader can't see: "by maria · not shared with you", or "no longer
    /// available" once the part is gone.
    static func unavailableOwner(creatorName: String?, deleted: Bool = false) -> String {
        if deleted { return L("instructionsPage.partBox.noLongerAvailable") }
        guard let creatorName, !creatorName.isEmpty else { return L("instructionsPage.partBox.notShared") }
        return L("instructionsPage.partBox.byCreator", ["name": creatorName]) + " · " + L("instructionsPage.partBox.notShared")
    }
}

// MARK: - The sheet's text (instructionModel.ts, the block editor's rules)

nonisolated enum InstructionText {
    /// A short line reads as a heading up to this many characters.
    static let shortHeadingMax = 60
    /// A part made from a selection is named after its first line, cut to this.
    static let nameFromTextMax = 60

    /// A markdown heading (`# Title`), or a short line ending in " -" or ":", the way people head
    /// sections in a plain-text prompt ("Your thought process -"). Shown bold; the text is untouched.
    static func isHeadingLine(_ text: String) -> Bool {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !line.isEmpty else { return false }
        if line.range(of: #"^#{1,6}\s+\S"#, options: .regularExpression) != nil { return true }
        return line.count <= shortHeadingMax && line.range(of: #"\S(\s+-|:)$"#, options: .regularExpression) != nil
    }

    /// Whitespace-separated words that hold more than markdown punctuation.
    static func countWords(_ text: String) -> Int {
        let separators: Set<Unicode.Scalar> = [" ", "\n", "\t", "\r", "\u{00A0}"]
        var count = 0
        var word = String.UnicodeScalarView()
        func close() {
            guard !word.isEmpty else { return }
            if !word.allSatisfy({ punctuation.contains($0) }) { count += 1 }
            word = String.UnicodeScalarView()
        }
        for scalar in text.unicodeScalars {
            if separators.contains(scalar) { close() } else { word.append(scalar) }
        }
        close()
        return count
    }

    /// ASCII punctuation: `!` to `/`, `:` to `@`, `[` to `` ` ``, `{` to `~`.
    private static let punctuation: Set<Unicode.Scalar> = Set(
        (0x21...0x2F).compactMap(Unicode.Scalar.init) + (0x3A...0x40).compactMap(Unicode.Scalar.init)
            + (0x5B...0x60).compactMap(Unicode.Scalar.init) + (0x7B...0x7E).compactMap(Unicode.Scalar.init)
    )

    /// A part's name from the text it was made of: its first line, without heading marks.
    static func nameFromText(_ text: String) -> String {
        let line = text.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty } ?? ""
        let bare = line
            .replacingOccurrences(of: #"^#+\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s*(-|:)$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        guard bare.count > nameFromTextMax else { return bare }
        let cut = String(bare.prefix(nameFromTextMax))
        if let space = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: space) > nameFromTextMax / 2 {
            return String(cut[..<space]).trimmingCharacters(in: .whitespaces)
        }
        return cut.trimmingCharacters(in: .whitespaces)
    }

    /// Nothing written yet: no name, no text, no box.
    static func isBlank(_ snapshot: InstructionSnapshot) -> Bool {
        snapshot.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && snapshot.blocks.allSatisfy { block in
            if case .text(let text) = block { return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            return false
        }
    }

    static func boxCount(_ blocks: [InstructionBlock]) -> Int {
        blocks.filter { !$0.isText }.count
    }

    /// New-part boxes that still lack a name or text: a commit waits for them.
    static func emptyNewParts(_ blocks: [InstructionBlock]) -> Int {
        blocks.filter { block in
            if case .newPart(let name, let text) = block {
                return name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            return false
        }.count
    }

    /// How many things a draft changed, as a person counts them: the name, the text (however many
    /// places), and each part added, removed, pinned or followed.
    static func countChanges(published: InstructionSnapshot, draft: InstructionSnapshot) -> Int {
        guard published != draft else { return 0 }
        var changes = published.name == draft.name ? 0 : 1
        func prose(_ blocks: [InstructionBlock]) -> String {
            blocks.compactMap { if case .text(let text) = $0 { return text }; return nil }
                .joined(separator: " ")
                .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }
        if prose(published.blocks) != prose(draft.blocks) { changes += 1 }
        func modes(_ blocks: [InstructionBlock]) -> [String: String] {
            Dictionary(blocks.compactMap { block -> (String, String)? in
                if case .part(let id, let version) = block { return (id, version.map(String.init) ?? "latest") }
                return nil
            }, uniquingKeysWith: { first, _ in first })
        }
        let before = modes(published.blocks), after = modes(draft.blocks)
        for (id, mode) in before where after[id] != mode { changes += 1 }
        for id in after.keys where before[id] == nil { changes += 1 }
        changes += draft.blocks.filter { if case .newPart = $0 { return true }; return false }.count
        return max(1, changes)
    }
}
