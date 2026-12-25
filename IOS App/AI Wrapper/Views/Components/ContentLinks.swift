import Foundation
import UIKit

/// Which links from content — a reply, a shared conversation or item, a source, an attachment —
/// may leave the app: web pages and email only. Any other scheme launches another app with what
/// the link carries (`tel:`, `sms:`, `facetime:`, `shortcuts://`, an app's own scheme, this app's
/// included), and the link's text hides where it goes.
nonisolated enum ContentLinks {
    static let schemes: Set<String> = ["http", "https", "mailto"]

    static func allows(_ url: URL) -> Bool { sanitized(url) != nil }

    /// The link as it may leave the app, or nil. A mail link keeps its addresses and its subject
    /// only: `body`, `cc`, `bcc`, `to` and every other field are dropped, so a link in a reply can't
    /// write the message or copy someone in.
    static func sanitized(_ url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased(), schemes.contains(scheme) else { return nil }
        guard scheme == "mailto" else { return url.host?.isEmpty == false ? url : nil }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let addresses = components.path.split(separator: ",", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard !addresses.isEmpty, addresses.allSatisfy(isAddress) else { return nil }
        var mail = URLComponents()
        mail.scheme = "mailto"
        mail.path = addresses.joined(separator: ",")
        if let subject = components.queryItems?.first(where: { $0.name.lowercased() == "subject" })?.value, !subject.isEmpty {
            mail.queryItems = [URLQueryItem(name: "subject", value: subject)]
        }
        return mail.url
    }

    /// One `name@domain`: no spaces, line breaks or characters that start another field.
    private static func isAddress(_ text: String) -> Bool {
        let parts = text.split(separator: "@", omittingEmptySubsequences: false)
        return parts.count == 2 && !parts[0].isEmpty && !parts[1].isEmpty
            && !text.contains { $0.isWhitespace || $0.isNewline || "?&;<>\"".contains($0) }
    }

    /// A web page's address, or nil for anything else.
    static func webPage(_ text: String) -> URL? {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              allows(url) else { return nil }
        return url
    }

    /// Opens an allowed link outside the app, as `sanitized` leaves it; any other does nothing.
    @MainActor
    static func open(_ url: URL, with opener: @MainActor (URL) -> Void = { UIApplication.shared.open($0) }) { // nosemgrep: ios-open-url-no-allowlist -- the allowlist's own opener: it only ever gets what sanitized() returned (UA-712)
        guard let allowed = sanitized(url) else { return }
        opener(allowed)
    }
}
