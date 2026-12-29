import Foundation
import Security

/// The Security framework calls the token vault makes, so tests can run them against memory.
protocol KeychainStore {
    func add(_ attributes: [String: Any]) -> OSStatus
    func update(_ query: [String: Any], with attributes: [String: Any]) -> OSStatus
    func copyMatching(_ query: [String: Any]) -> (status: OSStatus, result: AnyObject?)
    func delete(_ query: [String: Any]) -> OSStatus
}

struct SystemKeychain: KeychainStore {
    func add(_ attributes: [String: Any]) -> OSStatus {
        SecItemAdd(attributes as CFDictionary, nil)
    }

    func update(_ query: [String: Any], with attributes: [String: Any]) -> OSStatus {
        SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    }

    func copyMatching(_ query: [String: Any]) -> (status: OSStatus, result: AnyObject?) {
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, result)
    }

    func delete(_ query: [String: Any]) -> OSStatus {
        SecItemDelete(query as CFDictionary)
    }
}

/// A Keychain write that failed, by its status alone.
struct KeychainWriteFailed: Error {
    let status: OSStatus
}

/// Where the session's tokens live.
protocol TokenVault {
    func get(_ key: String) -> String?
    /// Whether it can't be read yet, so that nobody knows if it is there: `get` answers nil then too.
    func isLocked(_ key: String) -> Bool
    func set(_ value: String, for key: String)
    func delete(_ key: String)
}

extension TokenVault {
    func isLocked(_ key: String) -> Bool { false }
}

/// The session's tokens in the Keychain. They are readable from the first unlock after a restart,
/// so a reply that finishes in the background can still refresh its token, and `ThisDeviceOnly`
/// keeps them out of backups and off every other device.
struct KeychainVault: TokenVault {
    static let defaultService = "com.unbiase.ai.auth"
    static let accessibility = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    /// What earlier builds saved tokens with, which a backup restores onto another device.
    static let legacyAccessibility = kSecAttrAccessibleAfterFirstUnlock as String // nosemgrep: ios-keychain-not-device-only -- only finds what an earlier build saved, to move it to ThisDeviceOnly (UA-696)

    let store: KeychainStore
    let service: String

    init(store: KeychainStore = SystemKeychain(), service: String = KeychainVault.defaultService) {
        self.store = store
        self.service = service
    }

    private func item(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    private func read(_ key: String) -> (status: OSStatus, result: AnyObject?) {
        var query = item(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        return store.copyMatching(query)
    }

    func get(_ key: String) -> String? {
        let (status, result) = read(key)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Before the first unlock after a restart.
    func isLocked(_ key: String) -> Bool { read(key).status == errSecInteractionNotAllowed }

    /// Replaces the item in place, so a failed write never leaves the session without it.
    func set(_ value: String, for key: String) {
        let data = Data(value.utf8)
        var status = store.update(item(key), with: [
            kSecValueData as String: data,
            kSecAttrAccessible as String: Self.accessibility,
        ])
        if status == errSecItemNotFound {
            var attributes = item(key)
            attributes[kSecValueData as String] = data
            attributes[kSecAttrAccessible as String] = Self.accessibility
            status = store.add(attributes)
        }
        if status != errSecSuccess {
            AppObservability.capture(KeychainWriteFailed(status: status), context: ["where": "Keychain.set"])
        }
    }

    func delete(_ key: String) {
        _ = store.delete(item(key))
    }

    /// Moves tokens an earlier build saved to `ThisDeviceOnly` where they are, so nobody is signed
    /// out. Runs at every launch; one that can't (the device was locked) leaves them for the next.
    func migrateLegacyItems() {
        let status = store.update([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccessible as String: Self.legacyAccessibility,
        ], with: [kSecAttrAccessible as String: Self.accessibility])
        if status != errSecSuccess, status != errSecItemNotFound {
            AppObservability.capture(KeychainWriteFailed(status: status), context: ["where": "Keychain.migrate"])
        }
    }
}
