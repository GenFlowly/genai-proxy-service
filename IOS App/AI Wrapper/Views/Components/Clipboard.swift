import Foundation
import UIKit
import UniformTypeIdentifiers

/// Copies from the app stay on this device, never Universal Clipboard to the person's other
/// devices, and clear themselves: a reply or code can hold health details, a key is a credential.
enum Clipboard {
    static let contentLifetime: TimeInterval = 120
    static let secretLifetime: TimeInterval = 60

    static func options(lifetime: TimeInterval, now: Date = Date()) -> [UIPasteboard.OptionsKey: Any] {
        [.localOnly: true, .expirationDate: now.addingTimeInterval(lifetime)]
    }

    static func copy(_ text: String, lifetime: TimeInterval = contentLifetime, to pasteboard: UIPasteboard = .general) {
        pasteboard.setItems([[UTType.utf8PlainText.identifier: text]], options: options(lifetime: lifetime))
    }
}
