import Foundation
import Testing
@testable import AI_Wrapper

struct ServerMessageTests {
    @Test func aKnownCodeShowsTheAppsWordingWithItsParams() {
        let message = ServerMessage(error: "x", code: "PROJECT_NAME_TOO_LONG", params: ["max": "100"])
        #expect(serverMessageText(message) == "Project name must be at most 100 characters")
    }

    @Test func theVendorsOwnWordsFollowTheMessage() {
        let message = ServerMessage(code: "TURN_RATE_LIMIT", params: ["provider": "openai"], detail: "slow down")
        #expect(serverMessageText(message) == "Rate limit or quota exceeded (openai): slow down")
    }

    /// F-25: the account deletion's notices reach the person in the app's words.
    @Test func anAccountDeletionsNoticesAreReadAndTranslated() {
        let body = Data(#"{"status":"deletion_started","notices":[{"error":"English","code":"ACCOUNT_LOGIN_NOT_DELETED","params":{}}]}"#.utf8)
        let notices = AccountService.notices(from: body)
        #expect(notices.map { serverMessageText($0) } == [
            "Your data is being deleted, but your sign-in can't be removed automatically. Contact support to have it removed.",
        ])
        #expect(AccountService.notices(from: Data(#"{"status":"deletion_started"}"#.utf8)).isEmpty)
        #expect(AccountService.notices(from: Data()).isEmpty)
    }

    @Test func anUnknownCodeFallsBackToTheServersEnglish() {
        #expect(serverMessageText(ServerMessage(error: "Something new", code: "NOT_A_CODE_YET")) == "Something new")
        #expect(serverMessageText(nil, fallback: "Save failed") == "Save failed")
    }

    @Test func aFailedResponseBodyAndAStreamFrameCarryTheMessage() {
        let body = Data(#"{"error":"Project not found","code":"PROJECT_NOT_FOUND"}"#.utf8)
        #expect(ServerMessage(body: body) == ServerMessage(error: "Project not found", code: "PROJECT_NOT_FOUND"))
        #expect(ServerMessage(body: Data(#"{"status":"ok"}"#.utf8)) == nil)

        let frame: [String: Any] = ["t": "err", "v": "Retrieval server returned 502", "c": "TURN_RETRIEVAL_SERVER_ERROR", "p": ["status": "502"]]
        #expect(serverMessageText(ServerMessage(frame: frame, textField: "v")) == "Retrieval server returned 502")
    }

    @MainActor @Test func aFailedStepShowsTheAppsWordingByItsCode() throws {
        let known = try #require(JSONValue.parse(
            #"{"v":2,"at":900,"type":"step.end","id":"a","kind":"llm","node":"a","name":"A","error":"x","error_code":"TURN_RATE_LIMIT","error_params":{"provider":"openai"},"error_detail":"slow down"}"#
        ))
        #expect(ActivityEvent(json: known)?.error == "Rate limit or quota exceeded (openai): slow down")

        let unknown = try #require(JSONValue.parse(
            #"{"v":2,"at":900,"type":"step.end","id":"a","kind":"llm","node":"a","name":"A","error":"Something new","error_code":"NOT_A_CODE_YET"}"#
        ))
        #expect(ActivityEvent(json: unknown)?.error == "Something new")

        let plain = try #require(JSONValue.parse(#"{"v":2,"at":900,"type":"step.end","id":"a","kind":"llm","node":"a","name":"A"}"#))
        #expect(ActivityEvent(json: plain)?.error == nil)
    }

    /// A reply that failed is saved with its error, even with no text; reopening the chat keeps it
    /// and shows it in the app's wording, next to its activity log (UA-145).
    @MainActor @Test func aReloadedReplyThatFailedKeepsItsError() throws {
        let json = try #require(JSONValue.parse(#"""
        {"promptAndResponseList":[{"prompt":{"prompt":"Fix the build"},"responses":[
          {"text":"","aiVendor":"OPENAI","messageId":"rm1","error":{"error":"The coding agent was stopped on the Mac.","code":"CODING_AGENT_STOPPED"},
           "activity":[{"v":2,"at":100,"type":"step.start","id":"code:1","kind":"coding","node":"code","name":"Fix the build"}]},
          {"text":"Half an answ","aiVendor":"XAI","messageId":"rm2","error":{"error":"Something new went wrong.","code":"NOT_A_CODE_YET"}},
          {"text":"Hello","aiVendor":"OPENAI","messageId":"rm3"}
        ]}]}
        """#))
        let backend = try #require(BackendGetConversationResponse(json: json))

        let messages = ConversationService.result(conversationId: "c1", backend: backend).blocks[0].responseMessages

        #expect(messages.map(\.messageId) == ["rm1", "rm2", "rm3"])
        #expect(messages[0].text == "")
        #expect(messages[0].error == "The coding agent was stopped on the Mac.")
        #expect(messages[0].activity.count == 1)
        #expect(messages[1].error == "Something new went wrong.")
        #expect(messages[2].error == nil)
    }

    /// A turn into a conversation the person can't write to is refused with a coded 403: the reply
    /// shows why, and the session stays (UA-337).
    @MainActor @Test func aCoded403IsARefusedTurnNotAnEndedSession() throws {
        let body = Data(#"{"error":"x","code":"CONVERSATION_WRITE_FORBIDDEN","params":{"customerId":"c-1","conversationId":"conv-1"}}"#.utf8)

        let refusal = try #require(GenerateTextStreamService.authRefusal(status: 403, body: body) as? APIError)

        #expect(refusal.status == 403)
        #expect(refusal.message == "You can read this chat but not add to it.")
        #expect(refusal.localizedDescription == refusal.message)
        #expect(!refusal.isAuthError)
    }

    /// A 401, or a 403 whose body names no code, still means the session is over.
    @MainActor @Test(arguments: [
        (403, ""),
        (403, #"{"error":"Forbidden"}"#),
        (403, #"{"error":"Forbidden","code":""}"#),
        (401, ""),
        (401, #"{"error":"x","code":"CONVERSATION_WRITE_FORBIDDEN"}"#),
    ])
    func anUncoded403OrA401EndsTheSession(status: Int, body: String) {
        #expect(APIError(status: status, message: "", body: Data(body.utf8)).isAuthError)

        let error = GenerateTextStreamService.authRefusal(status: status, body: Data(body.utf8))
        guard case .loginRequired? = error as? Auth0Service.AuthError else {
            Issue.record("expected loginRequired, got \(error)")
            return
        }
    }

    /// Localizable.strings holds the same serverMessages text as the web's translation.json.
    @Test func theCatalogMatchesTheWeb() throws {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let web = try JSONSerialization.jsonObject(
            with: Data(contentsOf: repo.appendingPathComponent("genai-react-app/src/i18n/locales/en/translation.json"))
        ) as? [String: Any]
        let webMessages = try #require(web?["serverMessages"] as? [String: String])

        let strings = try String(contentsOf: repo.appendingPathComponent("IOS App/AI Wrapper/en.lproj/Localizable.strings"), encoding: .utf8)
        let line = try Regex(#"^"serverMessages\.([A-Z0-9_]+)" = "((?:[^"\\]|\\.)*)";$"#)
        var iosMessages: [String: String] = [:]
        for row in strings.split(separator: "\n") {
            guard let match = try line.wholeMatch(in: String(row)) else { continue }
            let text = String(match.output[2].substring ?? "")
                .replacingOccurrences(of: "\\n", with: "\n")
                .replacingOccurrences(of: "\\\"", with: "\"")
                .replacingOccurrences(of: "\\\\", with: "\\")
            iosMessages[String(match.output[1].substring ?? "")] = text
        }
        #expect(iosMessages == webMessages)
    }
}
