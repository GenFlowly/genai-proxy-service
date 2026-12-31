import Testing
import Foundation
import Security
@testable import AI_Wrapper

/// UA-696: the session's tokens never leave this device in a backup, and an upgrade keeps the
/// person signed in.
@MainActor
struct KeychainVaultTests {
    /// Matches on class, service, account and accessibility, as the Keychain does for these.
    @MainActor private final class MemoryKeychain: KeychainStore {
        var items: [[String: Any]] = []
        /// Until the device's first unlock after a restart.
        var isLocked = false
        private static let identity = [kSecClass as String, kSecAttrService as String, kSecAttrAccount as String]
        private static let matchable = identity + [kSecAttrAccessible as String]

        private func matches(_ item: [String: Any], _ query: [String: Any]) -> Bool {
            Self.matchable.allSatisfy { key in
                guard let wanted = query[key] else { return true }
                return (item[key] as? String) == (wanted as? String)
            }
        }

        func add(_ attributes: [String: Any]) -> OSStatus {
            let duplicate = items.contains { item in
                Self.identity.allSatisfy { (item[$0] as? String) == (attributes[$0] as? String) }
            }
            if duplicate { return errSecDuplicateItem }
            items.append(attributes)
            return errSecSuccess
        }

        func update(_ query: [String: Any], with attributes: [String: Any]) -> OSStatus {
            let found = items.indices.filter { matches(items[$0], query) }
            guard !found.isEmpty else { return errSecItemNotFound }
            for index in found { items[index].merge(attributes) { _, new in new } }
            return errSecSuccess
        }

        func copyMatching(_ query: [String: Any]) -> (status: OSStatus, result: AnyObject?) {
            if isLocked { return (errSecInteractionNotAllowed, nil) }
            guard let item = items.first(where: { matches($0, query) }) else { return (errSecItemNotFound, nil) }
            return (errSecSuccess, item[kSecValueData as String] as AnyObject?)
        }

        func delete(_ query: [String: Any]) -> OSStatus {
            let before = items.count
            items.removeAll { matches($0, query) }
            return items.count < before ? errSecSuccess : errSecItemNotFound
        }

        func seed(_ value: String, account: String, service: String = KeychainVault.defaultService, accessible: String) {
            items.append([
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
                kSecValueData as String: Data(value.utf8),
                kSecAttrAccessible as String: accessible,
            ])
        }

        func accessibility(of account: String) -> String? {
            items.first { $0[kSecAttrAccount as String] as? String == account }?[kSecAttrAccessible as String] as? String
        }
    }

    private static let thisDeviceOnly = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    private static let legacy = kSecAttrAccessibleAfterFirstUnlock as String

    @Test func tokensAreSavedForThisDeviceOnly() {
        let keychain = MemoryKeychain()
        let vault = KeychainVault(store: keychain)
        vault.set("token-a", for: "access_token")
        #expect(keychain.accessibility(of: "access_token") == Self.thisDeviceOnly)
        #expect(vault.get("access_token") == "token-a")
    }

    @Test func savingAgainReplacesTheValueInPlace() {
        let keychain = MemoryKeychain()
        let vault = KeychainVault(store: keychain)
        vault.set("one", for: "refresh_token")
        vault.set("two", for: "refresh_token")
        #expect(keychain.items.count == 1)
        #expect(vault.get("refresh_token") == "two")
        vault.delete("refresh_token")
        #expect(vault.get("refresh_token") == nil)
    }

    @Test func anItemThatCanNotBeReadYetIsNotAMissingOne() {
        let keychain = MemoryKeychain()
        let vault = KeychainVault(store: keychain)
        #expect(!vault.isLocked("refresh_token"), "there is none")
        vault.set("one", for: "refresh_token")
        #expect(!vault.isLocked("refresh_token"))
        keychain.isLocked = true
        #expect(vault.isLocked("refresh_token"))
        #expect(vault.get("refresh_token") == nil)
    }

    @Test func savingOverALegacyItemMovesItToThisDeviceOnly() {
        let keychain = MemoryKeychain()
        keychain.seed("old", account: "access_token", accessible: Self.legacy)
        KeychainVault(store: keychain).set("new", for: "access_token")
        #expect(keychain.items.count == 1)
        #expect(keychain.accessibility(of: "access_token") == Self.thisDeviceOnly)
    }

    @Test func anUpgradeMovesLegacyTokensAndStaysSignedIn() {
        let keychain = MemoryKeychain()
        for account in ["access_token", "refresh_token", "id_token", "expires_at"] {
            keychain.seed("\(account)-value", account: account, accessible: Self.legacy)
        }
        let vault = KeychainVault(store: keychain)
        vault.migrateLegacyItems()
        for account in ["access_token", "refresh_token", "id_token", "expires_at"] {
            #expect(keychain.accessibility(of: account) == Self.thisDeviceOnly, "\(account)")
            #expect(vault.get(account) == "\(account)-value")
        }
        #expect(Auth0Service(vault: vault, send: { _ in throw URLError(.notConnectedToInternet) }).hasSession)
    }

    @Test func theUpgradeLeavesOtherServicesAlone() {
        let keychain = MemoryKeychain()
        keychain.seed("theirs", account: "access_token", service: "com.example.other", accessible: Self.legacy)
        KeychainVault(store: keychain).migrateLegacyItems()
        #expect(keychain.accessibility(of: "access_token") == Self.legacy)
    }

    @Test func theUpgradeWithNothingToMoveChangesNothing() {
        let keychain = MemoryKeychain()
        let vault = KeychainVault(store: keychain)
        vault.migrateLegacyItems()
        #expect(keychain.items.isEmpty)
        vault.set("t", for: "access_token")
        vault.migrateLegacyItems()
        #expect(keychain.accessibility(of: "access_token") == Self.thisDeviceOnly)
    }

    /// A test host built without signing has no Keychain (errSecMissingEntitlement).
    nonisolated static func systemKeychainIsAvailable() -> Bool {
        let probe: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.unbiase.ai.tests.probe",
            kSecAttrAccount as String: "probe",
            kSecValueData as String: Data("probe".utf8),
        ]
        let status = SecItemAdd(probe as CFDictionary, nil)
        SecItemDelete(probe as CFDictionary)
        return status != errSecMissingEntitlement
    }

    /// The real Keychain lets an item's accessibility change in place.
    @Test(.enabled(if: KeychainVaultTests.systemKeychainIsAvailable(), "needs a signed test host"))
    func theSystemKeychainMovesALegacyItem() throws {
        let service = "com.unbiase.ai.tests.\(UUID().uuidString)"
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "refresh_token",
        ]
        defer { SecItemDelete(identity as CFDictionary) }
        var legacyItem = identity
        legacyItem[kSecValueData as String] = Data("legacy-refresh".utf8)
        legacyItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        #expect(SecItemAdd(legacyItem as CFDictionary, nil) == errSecSuccess)

        let vault = KeychainVault(service: service)
        vault.migrateLegacyItems()
        #expect(vault.get("refresh_token") == "legacy-refresh")

        func accessibility() -> String? {
            var query = identity
            query[kSecReturnAttributes as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: AnyObject?
            guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
            return (result as? [String: Any])?[kSecAttrAccessible as String] as? String
        }
        #expect(accessibility() == Self.thisDeviceOnly)
        vault.set("rotated", for: "refresh_token")
        #expect(accessibility() == Self.thisDeviceOnly)
        #expect(vault.get("refresh_token") == "rotated")
    }
}
