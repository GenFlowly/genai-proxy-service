import Foundation
import Testing
@testable import AI_Wrapper

/// UA-661: the launch opens on a new chat whenever the Keychain holds a session, even while the
/// cache, which holds the account's id, is still shut.
@MainActor
struct LaunchAccountTests {
    private final class SessionVault: TokenVault {
        func get(_ key: String) -> String? { "stored" }
        func set(_ value: String, for key: String) {}
        func delete(_ key: String) {}
    }

    private final class EmptyVault: TokenVault {
        func get(_ key: String) -> String? { nil }
        func set(_ value: String, for key: String) {}
        func delete(_ key: String) {}
    }

    /// Runs `body` with the cache naming `cached` as the account. No suspension inside, so no other
    /// main-actor test sees the value.
    private func withCachedAccount(_ cached: String?, _ body: () -> Void) {
        let key = StorageSuffix.customerIdGlobal
        let before = CacheStore.shared.readString(key)
        CacheStore.shared.writeString(cached, key: key)
        body()
        CacheStore.shared.writeString(before, key: key)
    }

    private func store(_ vault: TokenVault) -> AuthStore {
        AuthStore(auth0: Auth0Service(vault: vault, send: { _ in throw URLError(.notConnectedToInternet) }))
    }

    @Test func aSessionIsEnoughToOpenOnANewChat() {
        withCachedAccount(nil) {
            let auth = store(SessionVault())
            #expect(!auth.isAuthenticated)
            #expect(!AppRouter(signedIn: auth.isAuth0Authenticated).isAppMenuOpen)
        }
    }

    @Test func theAccountIsReadOnceTheCacheOpens() {
        withCachedAccount(nil) {
            let auth = store(SessionVault())
            auth.restoreCachedAccount()
            #expect(auth.customerId == nil)
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            auth.restoreCachedAccount()
            #expect(auth.customerId == "CU-LAUNCH")
            #expect(auth.isAuthenticated)
        }
    }

    @Test func signedOutTakesNoAccountFromTheCache() {
        withCachedAccount(nil) {
            let auth = store(EmptyVault())
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            auth.restoreCachedAccount()
            #expect(auth.customerId == nil)
            #expect(AppRouter(signedIn: auth.isAuth0Authenticated).isAppMenuOpen)
        }
    }

    /// Launched before the device's first unlock, the app finds neither the session nor the account. The one the cache names
    /// once it opens is of the last person, whoever signs in then (UA-865).
    @Test func whoeverSignsInAfterTheLaunchTakesNoAccountFromTheCache() {
        withCachedAccount(nil) {
            let auth = store(EmptyVault())
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            auth.isAuth0Authenticated = true
            auth.restoreCachedAccount()
            #expect(auth.customerId == nil)
        }
    }

    @Test func theNextPersonTakesNoAccountFromTheCache() {
        withCachedAccount(nil) {
            let auth = store(SessionVault())
            auth.auth0.clearSession()
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            auth.restoreCachedAccount()
            #expect(auth.customerId == nil)
        }
    }
}
