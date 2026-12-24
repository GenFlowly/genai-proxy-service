import Testing
@testable import AI_Wrapper

/// No internet (UA-625): one toast when the phone loses the connection, none when it is back; the
/// app grey meanwhile; and the codes of the Offline Mac App in the app's words.
struct NoInternetTests {
    @Test func losingTheConnectionShowsOneToastAndComingBackShowsNone() {
        #expect(NoInternet.toast(wasOnline: true, isOnline: false) == "No internet. Nothing works until you're back online.")
        #expect(NoInternet.toast(wasOnline: false, isOnline: true) == nil)
        #expect(NoInternet.toast(wasOnline: false, isOnline: false) == nil)
        #expect(NoInternet.toast(wasOnline: true, isOnline: true) == nil)
    }

    @Test func theAppIsGreyOnlyWhileOffline() {
        #expect(NoInternet.saturation(isOnline: false) == 0)
        #expect(NoInternet.saturation(isOnline: true) == 1)
    }

    @Test func theNewCodesReadInTheAppsWords() {
        #expect(serverMessageText(ServerMessage(error: "x", code: "VENDOR_UNREACHABLE", params: nil, detail: nil))
            == "Your model provider couldn't be reached. Check the connection and try again.")
        #expect(serverMessageText(ServerMessage(error: "x", code: "ENGINE_STARTING", params: nil, detail: nil)) == "Starting the engine…")
        let replaced = serverMessageText(ServerMessage(error: "x", code: "KEY_REPLACED_ELSEWHERE", params: ["vendor": "OpenAI", "setOn": "website", "replacedAt": "2026-01-02T15:00:00Z"], detail: nil))
        #expect(replaced.hasPrefix("Your OpenAI key was replaced on website ("))
        #expect(!replaced.contains("2026-01-02T15:00:00Z"))
        #expect(serverMessageText(ServerMessage(error: "x", code: "NO_INTERNET", params: nil, detail: nil)).hasPrefix("No internet."))
    }
}
