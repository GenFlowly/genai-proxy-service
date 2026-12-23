#if DEBUG
import Foundation

/// `--mock-backend`'s parts: an instruction with two part boxes (one of yours following its
/// latest, a Library part pinned), the parts lists by scope, a part's page, and answers to the
/// editor's writes that echo what was sent, so the sheet behaves as it would online.
enum PartFixtures {
    static let citations = PartResponse(
        id: "PRT-mock-cite", version: 4, name: "Citations",
        text: "Citations -\n1. You cite evidence for whatever you say.\n2. Citations go at the end of the sentence in \"[]\".",
        role: "OWNER", creatorId: "mock-customer", creatorName: "ada", visibility: .private,
        createdAt: "2026-10-20T10:00:00Z", updatedAt: "2026-11-30T09:00:00Z"
    )
    static let output = PartResponse(
        id: "PRT-mock-output", version: 2, name: "Output format", text: "You respond in markdown. Keep the entire response at or under 500 words.",
        role: "OWNER", creatorId: "mock-customer", creatorName: "ada", visibility: .private, createdAt: "2026-10-21T10:00:00Z"
    )
    static let options = PartResponse(
        id: "PRT-mock-options", version: 1, name: "Options risk rules", text: "Never size a position above 2% of the account.",
        role: "VIEW", creatorId: "mock-alex", creatorName: "alex", visibility: .shared, createdAt: "2026-11-02T10:00:00Z"
    )
    static let concise = PartResponse(
        id: "PRT-mock-concise", version: 4, name: "Concise markdown answers", text: "Output -\n1. You respond in markdown.\n2. Keep sentences short.",
        role: "VIEW", creatorId: "mock-maria", creatorName: "maria", visibility: .public, createdAt: "2026-11-01T10:00:00Z"
    )
    static let citeOrSay = PartResponse(
        id: "PRT-mock-cite-or-say", version: 1, name: "Cite or say you can't", text: "Every claim ends with a source in brackets, or says it has none.",
        role: "VIEW", creatorId: "mock-jlee", creatorName: "jlee", visibility: .public, createdAt: "2026-11-03T10:00:00Z"
    )

    static let all = [citations, output, options, concise, citeOrSay]

    static let vc = InstructionResponse(
        id: "mock-instruction-vc", version: 4, name: "Early-Stage AI/Tech VC",
        instruction: "Your profession -\n1. You are a VC.\n\n\(citations.text)\n\nOutput -\n1. You respond in markdown.",
        role: "OWNER", createdAt: "2026-11-30T09:04:00Z",
        blocks: [
            .text("Your profession -\n1. You are a VC.\n\nYour speciality -\n1. You invest in early stage tech / AI startups."),
            .part(partId: citations.id, version: nil),
            .part(partId: concise.id, version: 3),
        ],
        parts: [
            InstructionPartRef(partId: citations.id, name: citations.name, creatorName: "ada", visibility: .private, role: "OWNER",
                               renderedVersion: 4, latestVersion: 4, unavailable: false, text: citations.text),
            InstructionPartRef(partId: concise.id, name: concise.name, creatorName: "maria", visibility: .public, role: "VIEW", version: 3,
                               renderedVersion: 3, latestVersion: 4, unavailable: false, text: "Output -\n1. You respond in markdown."),
        ],
        usageCount: 44, lastUsedAt: "2026-11-30T09:04:00Z"
    )

    private static func encode(_ value: some Encodable) -> Data { (try? JSONEncoder().encode(value)) ?? Data("{}".utf8) }

    private static func scope(_ query: String?) -> String {
        URLComponents(string: "?" + (query ?? ""))?.queryItems?.first { $0.name == "scope" }?.value ?? "mine"
    }

    /// The answer for a parts or versioning request; nil leaves it to the other fixtures.
    static func answer(method: String, path: String, query: String?, body: Data?) -> (Int, Data)? {
        switch (method, path) {
        case ("GET", "parts"):
            let parts: [PartResponse]
            switch scope(query) {
            case "shared": parts = [options]
            case "library": parts = [concise, citeOrSay]
            default: parts = [citations, output]
            }
            return (200, encode(PartListResponse(parts: parts)))
        case ("GET", "instructions/templates"):
            return (200, encode(GetCustomerInstructionListResponse(instructions: [vc])))
        case ("POST", "part"):
            let request = body.flatMap { try? JSONDecoder().decode(CreatePartRequest.self, from: $0) }
            return (200, encode(PartResponse(
                id: "PRT-mock-new", version: 1, name: request?.name ?? "", text: request?.text ?? "", role: "OWNER",
                creatorId: "mock-customer", creatorName: "ada", visibility: .private
            )))
        default:
            break
        }
        let segments = path.split(separator: "/").map(String.init)
        if method == "GET", segments.count >= 2, segments[0] == "parts", let part = all.first(where: { $0.id == segments[1] }) {
            if segments.count == 2 || segments[2] == "version" { return (200, encode(part)) }
            if segments[2] == "followers" {
                return (200, encode(PartFollowersResponse(
                    followers: [PartFollower(instructionId: vc.id, name: vc.name, mode: part.id == concise.id ? "pinned" : "latest", pinnedVersion: part.id == concise.id ? 3 : nil)],
                    hidden: 0, failed: []
                )))
            }
        }
        if segments.count == 4, segments[0] == "versioning", segments[3] == "draft" {
            let published = segments[1] == "parts" ? all.first { $0.id == segments[2] }?.version ?? 1 : 4
            if method == "GET" { return (200, Data(#"{"publishedVersion":\#(published),"draft":null,"snapshot":null}"#.utf8)) }
            if method == "PUT", let body, let sent = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
                let rev = (sent["rev"] as? Int ?? 0) + 1
                let snapshot = (try? JSONSerialization.data(withJSONObject: sent["snapshot"] ?? [:])).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
                let base = sent["baseVersion"] as? Int ?? published
                return (200, Data(#"{"publishedVersion":\#(published),"draft":{"baseVersion":\#(base),"rev":\#(rev),"updatedAt":"2026-12-23T09:00:00Z"},"snapshot":\#(snapshot)}"#.utf8))
            }
        }
        return nil
    }
}
#endif
