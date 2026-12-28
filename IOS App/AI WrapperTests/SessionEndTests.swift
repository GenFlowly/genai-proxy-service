import Foundation
import Testing
@testable import AI_Wrapper

/// Only the end of the session that is there now signs the person out.
@Suite("The end of a session")
@MainActor
struct SessionEndTests {
    private static let revoked = APIError(status: 403, message: "revoked")
    private static let endedText = "Session expired. Your message wasn't sent and is no longer on this device. Log in to write it again."

    private final class Counter { var count = 0 }

    private func signedIn() -> (PagedChat, wipes: Counter) {
        let chat = PagedChat(["a": 60])
        let wipes = Counter()
        chat.auth.wipeDevice = { wipes.count += 1 }
        chat.signIn(as: "first")
        return (chat, wipes)
    }

    @Test func aRefusedRefreshSignsOutAndWipesTheDevice() async {
        let (chat, wipes) = signedIn()
        chat.session.failures = [Self.revoked]
        await #expect(throws: Auth0Service.AuthError.self) { try await chat.auth.getAccessTokenSilently() }
        #expect(!chat.auth.isAuth0Authenticated)
        #expect(chat.auth.customerId == nil)
        #expect(wipes.count == 1)
    }

    /// Whether it was given or refused.
    @Test(arguments: [true, false]) func aLateRefreshOfTheLastSessionLeavesTheNextOne(given: Bool) async {
        let (chat, wipes) = signedIn()
        chat.session.failures = given ? [] : [Self.revoked]
        chat.session.isHolding = true
        let late = Task { try await chat.auth.getAccessTokenSilently() }
        await settle { chat.session.refreshes == 1 }
        chat.auth.logout()
        #expect(wipes.count == 1)
        chat.signIn(as: "second")

        chat.session.release()
        await #expect(throws: (any Error).self, "no token of the next session for the last one's caller") { try await late.value }
        #expect(chat.auth.isAuth0Authenticated)
        #expect(chat.auth.customerId == "second")
        #expect(chat.session.get("refresh_token") == "refresh")
        #expect(wipes.count == 1)
    }

    @Test func aLateRefreshLeavesAGuestAlone() async {
        let (chat, wipes) = signedIn()
        chat.session.failures = [Self.revoked]
        chat.session.isHolding = true
        let late = Task { try await chat.auth.getAccessTokenSilently() }
        await settle { chat.session.refreshes == 1 }
        chat.auth.logout()
        await chat.store.loadConversation("a")

        chat.session.release()
        _ = await late.result
        #expect(chat.store.conversationId == "a")
        #expect(wipes.count == 1)
    }

    private func send(in chat: PagedChat) -> Task<Void, Never> {
        chat.store.ensureTrailingDraft()
        let id = chat.store.blocks.last!.conversationBlockId
        return Task { await chat.store.generateResponsesStream(blockId: id, overridePrompt: "Still to send") }
    }

    /// Asked for a token, or refused by the server with one.
    @Test(arguments: [true, false]) func aMessageThatFindsTheSessionEndedIsNotSaidToBeSaved(byToken: Bool) async {
        let (chat, wipes) = signedIn()
        await chat.store.loadConversation("a")
        if byToken { chat.session.failures = [Self.revoked] }
        chat.store.streamTurn = { _, _, _, _ in throw Auth0Service.AuthError.loginRequired }
        await send(in: chat).value
        #expect(chat.toasts.toasts.map(\.message) == [Self.endedText])
        #expect(!chat.auth.isAuth0Authenticated)
        #expect(wipes.count == 1)
        #expect(chat.store.blocks.allSatisfy { $0.prompt.isEmpty })
    }

    @Test func aMessageOfTheLastSessionRefusedLateLeavesTheNextOne() async {
        let (chat, wipes) = signedIn()
        await chat.store.loadConversation("a")
        var refuse: CheckedContinuation<Void, Error>?
        chat.store.streamTurn = { _, _, _, _ in try await withCheckedThrowingContinuation { refuse = $0 } }
        let sending = send(in: chat)
        await settle { refuse != nil }
        chat.auth.logout()
        chat.signIn(as: "second")

        refuse?.resume(throwing: Auth0Service.AuthError.loginRequired)
        await sending.value
        #expect(chat.auth.isAuth0Authenticated)
        #expect(chat.auth.customerId == "second")
        #expect(wipes.count == 1)
        #expect(chat.toasts.toasts.isEmpty)
    }
}
