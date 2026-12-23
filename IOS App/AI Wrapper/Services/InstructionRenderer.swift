import Foundation

/// An instruction's blocks as the one text every reader uses, as the proxy renders them
/// (InstructionRenderer.kt). The proxy's render fixtures hold the two to the same bytes.
nonisolated enum InstructionRenderer {
    static let separator = "\n\n"

    /// Exactly one text block renders as it is. Otherwise each block gives a segment (a part
    /// block the text `partText` finds for the version it names, else its `frozen` text, a new
    /// part its own text), trimmed of spaces, tabs, CR and LF at both ends; empty segments are
    /// dropped and the rest joined by one blank line.
    static func render(
        _ blocks: [InstructionBlock],
        frozen: [String: FrozenPart] = [:],
        partText: (_ partId: String, _ version: Int?) -> String? = { _, _ in nil }
    ) -> String {
        if blocks.count == 1, case .text(let text) = blocks[0] { return text }
        return blocks.compactMap { block -> String? in
            let segment: String?
            switch block {
            case .text(let text): segment = text
            case .part(let partId, let version): segment = partText(partId, version) ?? frozen[partId]?.text
            case .newPart(_, let text): segment = text
            }
            guard let trimmed = segment.map(trimSegment), !trimmed.isEmpty else { return nil }
            return trimmed
        }.joined(separator: separator)
    }

    /// The blocks with each part box's text as the instruction's response gives it: the offline
    /// preview of a draft.
    static func render(_ blocks: [InstructionBlock], parts: [InstructionPartRef]) -> String {
        let texts = Dictionary(parts.map { ($0.partId, $0.text ?? "") }, uniquingKeysWith: { first, _ in first })
        return render(blocks) { partId, _ in texts[partId] }
    }

    /// `segment` without ' ', '\t', '\r' and '\n' at either end. Scalars, not characters: "\r\n"
    /// is one character in Swift, and other whitespace (a non-breaking space) stays.
    static func trimSegment(_ segment: String) -> String {
        let scalars = segment.unicodeScalars
        guard let start = scalars.firstIndex(where: { !trimmed.contains($0) }),
              let end = scalars.lastIndex(where: { !trimmed.contains($0) }) else { return "" }
        return String(scalars[start...end])
    }

    private static let trimmed: Set<Unicode.Scalar> = [" ", "\t", "\r", "\n"]
}
