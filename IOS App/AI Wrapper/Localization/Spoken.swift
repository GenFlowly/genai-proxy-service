import Foundation

/// What VoiceOver reads for a value the screen shows raw. The visible text stays as it is.
nonisolated enum Spoken {
    /// Name parts read letter by letter.
    private static let acronyms: Set<String> = ["gpt", "oss", "ai", "llm"]

    /// A model id as words: "gpt-5.6-sol" is "GPT 5.6 Sol", "claude-sonnet-4-5" "Claude Sonnet 4.5",
    /// "voyage-3.5" "Voyage 3.5". Two single digits in a row are a version, as in Anthropic's ids.
    static func model(_ id: String) -> String {
        let parts = id.split(whereSeparator: { "-_/:".contains($0) || $0.isWhitespace }).map(String.init)
        var words: [String] = []
        for part in parts {
            if let last = words.last, isDigit(last), isDigit(part) {
                words[words.count - 1] = "\(last).\(part)"
                continue
            }
            if acronyms.contains(part.lowercased()) {
                words.append(part.uppercased())
            } else if part.allSatisfy(\.isLetter) {
                words.append(part.prefix(1).uppercased() + part.dropFirst())
            } else {
                words.append(part)
            }
        }
        return words.isEmpty ? id : words.joined(separator: " ")
    }

    /// The part of a web address worth hearing, its host: "https://mcp.linear.app/sse" is
    /// "mcp.linear.app". Anything that isn't a web address comes back as it is.
    static func host(_ address: String) -> String {
        let trimmed = address.trimmingCharacters(in: .whitespaces)
        guard let host = URLComponents(string: trimmed)?.host, !host.isEmpty else { return trimmed }
        return host
    }

    private static func isDigit(_ text: String) -> Bool {
        text.count == 1 && text.allSatisfy(\.isASCII) && text.allSatisfy(\.isNumber)
    }
}
