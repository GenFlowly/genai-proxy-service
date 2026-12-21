import Testing
@testable import AI_Wrapper

/// The Agents page opened before /onboard has brought the account id (a first sign-in, or a
/// session restored with an empty cache): it waits, then loads once the id arrives (UA-298).
@MainActor
struct AgentsPageLoadTests {
    @Test func beforeTheAccountIdArrivesThePageLoadsNothingAndKeepsLoading() async {
        var fetched: [String] = []
        let stillLoading = await AgentsPageView.loadAgents(signedIn: true, customerId: nil, token: { "token" }, fetch: { fetched.append($0) })
        #expect(stillLoading)
        #expect(fetched.isEmpty)
        #expect(AgentsPageView.phase(accountKnown: false, isLoading: stillLoading, loadFailed: false, hasAgents: false) == .loading)
        #expect(AgentsPageView.phase(accountKnown: false, isLoading: false, loadFailed: false, hasAgents: false) == .loading,
                "never the empty state while the account id is on its way")
    }

    @Test func onceTheAccountIdArrivesThePageLoadsAndShowsTheAgents() async {
        var fetched: [String] = []
        let stillLoading = await AgentsPageView.loadAgents(signedIn: true, customerId: "CU-1", token: { "token" }, fetch: { fetched.append($0) })
        #expect(!stillLoading)
        #expect(fetched == ["token"])
        #expect(AgentsPageView.phase(accountKnown: true, isLoading: stillLoading, loadFailed: false, hasAgents: true) == .agents)
    }

    @Test func anAccountWithNoAgentsOrAFailedLoadSaysSo() async {
        #expect(AgentsPageView.phase(accountKnown: true, isLoading: false, loadFailed: false, hasAgents: false) == .empty)
        #expect(AgentsPageView.phase(accountKnown: true, isLoading: false, loadFailed: true, hasAgents: false) == .failed)
        #expect(AgentsPageView.phase(accountKnown: true, isLoading: true, loadFailed: false, hasAgents: false) == .loading)
        #expect(AgentsPageView.phase(accountKnown: true, isLoading: true, loadFailed: false, hasAgents: true) == .agents,
                "a refresh keeps the cached list on screen")
    }

    @Test func signedOutOrWithoutATokenNothingLoads() async {
        var fetched: [String] = []
        #expect(!(await AgentsPageView.loadAgents(signedIn: false, customerId: "CU-1", token: { "token" }, fetch: { fetched.append($0) })))
        #expect(!(await AgentsPageView.loadAgents(signedIn: true, customerId: "CU-1", token: { nil }, fetch: { fetched.append($0) })))
        #expect(fetched.isEmpty)
    }
}
