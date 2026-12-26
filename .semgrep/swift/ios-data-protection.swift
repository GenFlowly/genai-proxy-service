import UIKit

final class LinkDelegate: NSObject, UITextViewDelegate {
    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        // ruleid: ios-open-url-no-allowlist
        return UIAction { _ in UIApplication.shared.open(url) }
    }

    func openChecked(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        // ok: ios-open-url-no-allowlist
        UIApplication.shared.open(url)
    }

    func openAllowed(_ url: URL) {
        guard LinkPolicy.isAllowed(url) else { return }
        // ok: ios-open-url-no-allowlist
        UIApplication.shared.open(url)
    }

    func openAttachment(_ url: URL) async {
        // ruleid: ios-open-url-no-allowlist
        await UIApplication.shared.open(url)
    }
}

enum Clipboard {
    static func copyKey(_ created: CreatedKey) {
        // ruleid: ios-pasteboard-general
        UIPasteboard.general.string = created.apiKey
    }

    static func copyText(_ text: String) {
        // ok: ios-pasteboard-general
        UIPasteboard.general.setItems(
            [[UTType.plainText.identifier: text]],
            options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)]
        )
    }
}

enum Keychain {
    static func set(_ data: Data, attributes: inout [String: Any]) {
        attributes[kSecValueData as String] = data
        // ruleid: ios-keychain-not-device-only
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    }

    static func setDeviceOnly(_ data: Data, attributes: inout [String: Any]) {
        attributes[kSecValueData as String] = data
        // ok: ios-keychain-not-device-only
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    }
}
