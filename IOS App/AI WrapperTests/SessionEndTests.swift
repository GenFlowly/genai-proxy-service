import Foundation
import Testing
@testable import AI_Wrapper

/// Only the end of the session that is there now signs the person out.
@Suite("The end of a session")
@MainActor
struct SessionEndTests {
    private static let revoked = APIError(status: 403, message: "revoked")
    private static let endedText = "Session expired. Your message wasn't sent and is no longer on this device. Log in to write it again."
    private static let sentText = "Session expired before every model answered. Your message is in the chat. Log in to see it."
    private static let unsureText = "Session expired. Your message may not have been sent. Log in to check, and write it again if it isn't there."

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

    /// The question is in the chat, on the server.
    @Test(arguments: [true, false]) func aResponseThatIsRegeneratedAsTheSessionEndsLosesNoMessage(byToken: Bool) async throws {
        let (chat, _) = signedIn()
        await chat.store.loadConversation("a")
        if byToken { chat.session.failures = [Self.revoked] }
        chat.store.streamTurn = { _, _, _, _ in throw Auth0Service.AuthError.loginRequired }
        await chat.store.generateResponsesStream(blockId: try #require(chat.store.lastResponseBlockId), vendorToRegenerate: .openai)
        #expect(chat.toasts.toasts.map(\.message) == ["Session expired. The response wasn't regenerated. Log in to try again."])
        #expect(!chat.auth.isAuth0Authenticated)
    }

    /// What the models do that a message goes to.
    enum Model { case answers, givesNoAnswer, refuses }

    /// The server has the message as soon as one model answered. When another one was asked too, it may have it.
    @Test(arguments: [
        (true, [Model.answers, .refuses], sentText),
        (true, [.refuses, .answers], sentText),
        (true, [.refuses, .refuses], unsureText),
        (true, [.refuses], endedText),
        (false, [.answers, .refuses], sentText),
        (false, [.givesNoAnswer, .refuses], unsureText),
        (false, [.refuses], endedText),
    ]) func whatBecameOfAMessageToSeveralModelsIsSaidOfAllOfThem(isNewChat: Bool, models: [Model], says: String) async {
        let (chat, _) = signedIn()
        if isNewChat { chat.store.resetConversation() } else { await chat.store.loadConversation("a") }
        let vendors = [AIVendor.openai, .claude]
        chat.ai.config = zip(vendors, models).map { vendor, _ in AIConfig(aiVendor: vendor, model: "m") }
        var hasAnswered = false
        chat.store.streamTurn = { _, request, onMetadata, _ in
            switch models[vendors.firstIndex(of: request.aiConfig.aiVendor)!] {
            case .answers:
                onMetadata(StreamMetadata(conversationId: "a", messageId: "m", responseMessageId: "r", aiVendor: nil, instructionId: nil))
                hasAnswered = true
            case .givesNoAnswer: throw URLError(.networkConnectionLost)
            case .refuses:
                if models == [.answers, .refuses] { await settle { hasAnswered } }
                throw Auth0Service.AuthError.loginRequired
            }
        }
        await onEmptyServer { await send(in: chat).value }
        #expect(chat.toasts.toasts.map(\.message) == [says])
        #expect(!chat.auth.isAuth0Authenticated)
    }

    @Test func aMessageToSeveralModelsThatNoneWasAskedForIsLost() async {
        let (chat, _) = signedIn()
        await chat.store.loadConversation("a")
        chat.ai.config = [AIConfig(aiVendor: .openai, model: "m"), AIConfig(aiVendor: .claude, model: "m")]
        chat.session.failures = [Self.revoked]
        await send(in: chat).value
        #expect(chat.toasts.toasts.map(\.message) == [Self.endedText])
    }

    /// The server never said that it has the first message of a chat. It may have been sent before.
    @Test func nobodyKnowsOfAMessageThatIsMadeAgainWithoutItsName() async throws {
        let (chat, _) = signedIn()
        chat.store.resetConversation()
        chat.store.streamTurn = { _, _, _, _ in throw TestSession.offline }
        await send(in: chat).value
        let block = try #require(chat.store.lastResponseBlockId)
        chat.store.streamTurn = { _, _, _, _ in throw Auth0Service.AuthError.loginRequired }
        await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai)
        #expect(chat.toasts.toasts.map(\.message) == [Self.unsureText])
    }

    /// Asking for its token still, or sent already.
    @Test(arguments: [true, false]) func somebodyWhoSignsOutIsNotToldThatTheSessionExpired(byToken: Bool) async {
        let (chat, wipes) = signedIn()
        await chat.store.loadConversation("a")
        var refuse: CheckedContinuation<Void, Error>?
        chat.store.streamTurn = { _, _, _, _ in try await withCheckedThrowingContinuation { refuse = $0 } }
        chat.session.isHolding = byToken
        let sending = send(in: chat)
        await settle { byToken ? chat.session.refreshes == 1 : refuse != nil }
        chat.auth.logout()
        chat.session.release()
        refuse?.resume(throwing: Auth0Service.AuthError.loginRequired)
        await sending.value
        #expect(chat.toasts.toasts.isEmpty)
        #expect(wipes.count == 1)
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
