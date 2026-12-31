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

    /// Before the device's first unlock after a restart it can't be read.
    private final class LockedVault: TokenVault {
        var isOpen: Bool
        let holdsSession: Bool

        init(isOpen: Bool = false, holdsSession: Bool = true) {
            self.isOpen = isOpen
            self.holdsSession = holdsSession
        }

        func get(_ key: String) -> String? { isOpen && holdsSession ? "stored" : nil }
        func isLocked(_ key: String) -> Bool { !isOpen }
        func set(_ value: String, for key: String) {}
        func delete(_ key: String) {}
    }

    /// The unlock comes right after so many questions.
    private final class OpeningVault: TokenVault {
        var questionsUntilOpen: Int
        init(after questions: Int) { questionsUntilOpen = questions }

        private func isOpen() -> Bool {
            defer { questionsUntilOpen -= 1 }
            return questionsUntilOpen <= 0
        }

        func get(_ key: String) -> String? { isOpen() ? "stored" : nil }
        func isLocked(_ key: String) -> Bool { !isOpen() }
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
        let auth = AuthStore(auth0: Auth0Service(vault: vault, send: { _ in throw URLError(.notConnectedToInternet) }))
        auth.wipeDevice = {}
        return auth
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

    // MARK: Before the first unlock (UA-887)

    @Test func aSessionThatCouldNotBeReadAtLaunchIsReadOnceItCanBe() {
        withCachedAccount(nil) {
            let vault = LockedVault()
            let auth = store(vault)
            #expect(!auth.restoreSession())
            #expect(!auth.isAuth0Authenticated)

            vault.isOpen = true
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            #expect(auth.restoreSession())
            #expect(auth.isAuthenticated)
            #expect(auth.customerId == "CU-LAUNCH")
            #expect(!auth.restoreSession(), "only once")
        }
    }

    /// The files of the cache can open after the Keychain.
    @Test func theAccountOfASessionThatWasReadLateIsReadOnceTheCacheOpensToo() {
        withCachedAccount(nil) {
            let vault = LockedVault()
            let auth = store(vault)
            vault.isOpen = true
            #expect(auth.restoreSession())
            #expect(auth.customerId == nil)
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            auth.restoreCachedAccount()
            #expect(auth.customerId == "CU-LAUNCH")
        }
    }

    @Test func aSessionThatOpensWhileTheAppLooksForItIsFound() {
        withCachedAccount(nil) { #expect(store(OpeningVault(after: 1)).isAuth0Authenticated) }
    }

    @Test func nobodyIsSignedInWhenThereIsNoSessionAfterAll() {
        withCachedAccount(nil) {
            let vault = LockedVault(holdsSession: false)
            let auth = store(vault)
            vault.isOpen = true
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            #expect(!auth.restoreSession())
            auth.restoreCachedAccount()
            #expect(!auth.isAuth0Authenticated)
            #expect(auth.customerId == nil)
        }
    }

    @Test func whoeverHasSignedInMeanwhileStays() {
        withCachedAccount(nil) {
            let vault = LockedVault()
            let auth = store(vault)
            auth.isAuth0Authenticated = true
            vault.isOpen = true
            CacheStore.shared.writeString("CU-LAUNCH", key: StorageSuffix.customerIdGlobal)
            #expect(!auth.restoreSession())
            auth.restoreCachedAccount()
            #expect(auth.customerId == nil, "the cache still names the last person")
        }
    }

    /// Neither token could be read, and the next question finds the session: whichever comes first, it hasn't ended.
    @Test(arguments: 2...4) func aSessionThatOpensWhileATokenIsAskedForIsNoEndedOne(questions: Int) async {
        let vault = OpeningVault(after: .max)
        let auth = store(vault)
        auth.isAuth0Authenticated = true
        vault.questionsUntilOpen = questions
        do {
            _ = try await auth.getAccessTokenSilently()
            Issue.record("There was no token yet")
        } catch {}
        #expect(auth.isAuth0Authenticated)
        #expect(auth.expiredSession == nil)
    }

    @Test func aSessionThatCanNotBeReadForAMomentIsNoEndedOne() async {
        let vault = LockedVault(isOpen: true)
        let auth = store(vault)
        #expect(auth.isAuth0Authenticated)
        vault.isOpen = false
        await #expect(throws: Auth0Service.AuthError.self) { try await auth.getAccessTokenSilently() }
        #expect(auth.isAuth0Authenticated)
    }
}
