import Foundation
import UIKit

/// Which links from content — a reply, a shared conversation or item, a source, an attachment —
/// may leave the app: web pages and email only. Any other scheme launches another app with what
/// the link carries (`tel:`, `sms:`, `facetime:`, `shortcuts://`, an app's own scheme, this app's
/// included), and the link's text hides where it goes.
nonisolated enum ContentLinks {
    static let schemes: Set<String> = ["http", "https", "mailto"]

    static func allows(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), schemes.contains(scheme) else { return false }
        if scheme == "mailto" { return !url.absoluteString.dropFirst("mailto:".count).isEmpty }
        return url.host?.isEmpty == false
    }

    /// A web page's address, or nil for anything else.
    static func webPage(_ text: String) -> URL? {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              allows(url) else { return nil }
        return url
    }

    /// Opens an allowed link outside the app; any other does nothing.
    @MainActor
    static func open(_ url: URL, with opener: @MainActor (URL) -> Void = { UIApplication.shared.open($0) }) {
        guard allows(url) else { return }
        opener(url)
    }
}
