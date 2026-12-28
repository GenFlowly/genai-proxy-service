import Foundation
import Testing
@testable import AI_Wrapper

/// The connector list as `GET /api/v1/connectors` sends it, and where each one works.
@MainActor
struct ConnectorListTests {
    private func decode(_ json: String) throws -> [Connector] {
        try JSONDecoder().decode(ListConnectorsResponse.self, from: Data(json.utf8)).connectors
    }

    private static let list = """
    {"connectors":[
    {"id":"linear","kind":"mcp","label":"Linear","ref":"https://mcp.linear.app/mcp","toolCount":22,"credentialRef":"LINEAR",\
    "connectedAt":"2026-12-01T10:00:00Z","local":null,"cloud":true,"macs":[]},
    {"id":"lp-playwright","kind":"local","label":"Playwright","ref":"npx -y @playwright/mcp@latest","toolCount":21,"credentialRef":"",\
    "connectedAt":"2026-12-20T18:00:00Z","cloud":false,"macs":[{"id":"runner-1","name":"mbp-pro"},{"id":"runner-2","name":"mac-mini"}],\
    "local":{"id":"lp-playwright","name":"Playwright","command":"npx","args":["-y","@playwright/mcp@latest"],"secretNames":["PW_TOKEN"],\
    "tools":[{"name":"browser_navigate","description":"Go to a page."}],"toolsReportedAt":"2026-12-20T18:05:00Z"}}
    ]}
    """

    @Test func theCloudAndTheMacsAreRead() throws {
        let connectors = try decode(Self.list)
        #expect(connectors.count == 2)
        #expect(connectors[0].cloud == true)
        #expect(connectors[0].macs.isEmpty)
        #expect(connectors[0].local == nil)
        #expect(!connectors[0].runsOnMac)

        let local = connectors[1]
        #expect(local.runsOnMac)
        #expect(local.cloud == false)
        #expect(local.macs == [ConnectorMac(id: "runner-1", name: "mbp-pro"), ConnectorMac(id: "runner-2", name: "mac-mini")])
        #expect(local.local == LocalMcpServer(id: "lp-playwright", name: "Playwright", command: "npx", args: ["-y", "@playwright/mcp@latest"],
                                              secretNames: ["PW_TOKEN"], toolsReportedAt: "2026-12-20T18:05:00Z"))
    }

    @Test func aServerThatDoesNotSayYetIsStillRead() throws {
        let connectors = try decode("""
        {"connectors":[{"id":"stripe","kind":"openapi","label":"Stripe","ref":"https://example.com/spec3.json","toolCount":8},
        {"id":"lp-x","kind":"local","label":"X","ref":"x","toolCount":0,"credentialRef":"","local":{"id":"lp-x","name":"X","command":"x"}}]}
        """)
        #expect(connectors[0].cloud == nil)
        #expect(connectors[0].macs.isEmpty)
        #expect(connectors[0].credentialRef == nil)
        #expect(connectors[1].local?.args == [])
        #expect(connectors[1].local?.secretNames == [])
        #expect(connectors[1].local?.toolsReportedAt == nil)
    }

    @Test func aRemoteConnectorIsInTheCloudWhenItsKeyIsThereOrItNeedsNone() {
        let stored = [ToolCredentialStatus(toolType: "LINEAR", connected: true), ToolCredentialStatus(toolType: "GONE", connected: false)]
        let keyed = Connector(id: "linear", kind: "mcp", label: "Linear", ref: "https://mcp.linear.app/mcp", toolCount: 22, credentialRef: "LINEAR")
        let keyless = Connector(id: "deepwiki", kind: "mcp", label: "DeepWiki", ref: "https://mcp.deepwiki.com/mcp", toolCount: 3, credentialRef: "")
        let missing = Connector(id: "gone", kind: "openapi", label: "Gone", ref: "https://example.com/spec.json", toolCount: 2, credentialRef: "GONE")

        #expect(keyed.isInCloud(stored))
        #expect(keyless.isInCloud([]))
        #expect(!missing.isInCloud(stored))
        #expect(missing.needsKey(stored))
        #expect(!keyed.needsKey(stored))
    }

    @Test func whatTheServerSaysWins() {
        var connector = Connector(id: "linear", kind: "mcp", label: "Linear", ref: "https://mcp.linear.app/mcp", toolCount: 22, credentialRef: "LINEAR", cloud: false)
        #expect(!connector.isInCloud([ToolCredentialStatus(toolType: "LINEAR", connected: true)]))
        #expect(connector.needsKey([]))
        connector.macs = [ConnectorMac(id: "runner-1", name: "mbp-pro")]
        #expect(!connector.needsKey([]))
    }

    @Test func aServerOnAMacIsNeverInTheCloudAndNeverAsksForAKeyHere() {
        let local = Connector(id: "lp-x", kind: "local", label: "X", ref: "x", toolCount: 1, credentialRef: "")
        #expect(!local.isInCloud([]))
        #expect(!local.needsKey([]))
    }

    private func connector(_ id: String, _ addresses: String..., key: String = "NOTION") -> Connector {
        Connector(id: id, kind: "mcp", label: id, ref: "https://\(id).example.com/mcp", toolCount: 1, credentialRef: key, addresses: addresses)
    }

    @Test func theAddressesOfAConnectorAreRead() throws {
        let connectors = try decode("""
        {"connectors":[{"id":"a","kind":"mcp","label":"A","ref":"https://a.example.com/mcp","toolCount":1,"addresses":["https://a.example.com"]},
        {"id":"b","kind":"mcp","label":"B","ref":"https://b.example.com/mcp","toolCount":1}]}
        """)
        #expect(connectors.map(\.addresses) == [["https://a.example.com"], []])
    }

    /// UA-810: "No secret" is wrong for a key that is there and goes elsewhere.
    @Test func aToolsKeyIsSavedForItsAddressForAnotherOrNotAtAll() throws {
        let url = " https://API.example.com/v1/issues?x=1 "
        for (addresses, connected, state) in [
            (["https://api.example.com"], true, KeyState.saved), (["https://api.example.com"], false, .saved), (["https://other.example.com"], true, .elsewhere),
            ([], false, .none), (nil, true, .saved), (nil, false, .none),
        ] as [([String]?, Bool, KeyState)] {
            let statuses = [ToolCredentialStatus(toolType: "CRM", connected: connected, addresses: addresses)]
            #expect(KeyState.of("CRM", for: url, in: statuses) == state, "\(String(describing: addresses)) \(connected)")
            #expect(KeyState.of("WIKI", for: url, in: statuses) == .none)
            #expect(KeyState.of("", for: url, in: statuses) == .none)
        }
        #expect(KeyState.of("CRM", for: "http://api.example.com", in: [ToolCredentialStatus(toolType: "CRM", connected: true, addresses: ["https://api.example.com"])]) == .elsewhere)
        let read = try JSONDecoder().decode(ToolCredentialStatus.self, from: Data(#"{"toolType":"CRM","connected":true,"addresses":["https://a.example.com"]}"#.utf8))
        #expect(read.addresses == ["https://a.example.com"])
    }

    /// UA-810: the person is asked before a key goes to another connector's address too.
    @Test func aConnectorAtAnotherAddressWithTheSameKeyIsAskedAbout() {
        let own = connector("own", "https://a.example.com")
        let all = [own, connector("same", "https://a.example.com"), connector("other", "https://a.example.com", "https://b.example.com"),
                   connector("unrelated", "https://b.example.com", key: "CRM"), connector("local")]
        #expect(own.keySharers(in: all).map(\.id) == ["other"])
    }

    /// UA-810: a new connector's key never replaces the one of a connector elsewhere.
    @Test func aNewConnectorsKeyGetsANameOfItsOwn() {
        let all = [connector("a", "https://a.example.com"), connector("b", "https://b.example.com", key: "NOTION_2")]
        #expect(Connector.freeCredentialRef("NOTION", for: "https://A.example.com/mcp", in: all) == "NOTION")
        #expect(Connector.freeCredentialRef("NOTION", for: "https://b.example.com/mcp", in: all) == "NOTION_2")
        #expect(Connector.freeCredentialRef("NOTION", for: "https://c.example.com/mcp", in: all) == "NOTION_3")
        #expect(Connector.freeCredentialRef("", for: "", in: all) == "")
    }

    /// Connected nowhere is what lets the phone remove a connector nothing else can reach.
    @Test func onlyAConnectorWithNoCloudAndNoMacIsConnectedNowhere() {
        var local = Connector(id: "lp-x", kind: "local", label: "X", ref: "x", toolCount: 1, credentialRef: "", cloud: false)
        #expect(local.isConnectedNowhere([]))
        local.macs = [ConnectorMac(id: "runner-1", name: "mbp-pro")]
        #expect(!local.isConnectedNowhere([]))

        var remote = Connector(id: "stripe", kind: "openapi", label: "Stripe", ref: "https://example.com/spec3.json", toolCount: 8, credentialRef: "STRIPE", cloud: false)
        #expect(remote.isConnectedNowhere([]))
        remote.cloud = true
        #expect(!remote.isConnectedNowhere([]))
    }
}
