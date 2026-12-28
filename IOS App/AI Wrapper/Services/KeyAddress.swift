import Foundation

/// The address a request goes to, as a stored key's list has it: `https://` + host, and the port
/// unless it is 443. The cloud sends a key only to an address on its list, so this reads a URL as the
/// proxy does (KeyAddress.kt); genai-engine/tests/fixtures/key_addresses.json has the cases.
nonisolated enum KeyAddress {
    private static let scheme = "https://"

    /// Nil for a URL no key goes to.
    static func of(_ url: String) -> String? {
        let scalars = url.unicodeScalars
        guard String(scalars.prefix(scheme.count)).lowercased() == scheme, !scalars.contains("\\") else { return nil }
        let authority = scalars.dropFirst(scheme.count).prefix { !"/?#".unicodeScalars.contains($0) }
        let colon = authority.firstIndex(of: ":") ?? authority.endIndex
        var host = String(authority[..<colon]).lowercased()
        while host.hasSuffix(".") { host.removeLast() }
        let port = String(authority[colon...].dropFirst())
        guard host.wholeMatch(of: #/[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+/#) != nil,
              port.wholeMatch(of: #/[0-9]*/#) != nil,
              let number = port.isEmpty ? 443 : Int(port), number <= 65535 else { return nil }
        return number == 443 ? scheme + host : "\(scheme)\(host):\(number)"
    }

    /// An address as the page shows it.
    static func shown(_ address: String) -> String {
        address.hasPrefix(scheme) ? String(address.dropFirst(scheme.count)) : address
    }
}
