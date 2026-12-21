import Testing
import Foundation
@testable import AI_Wrapper

/// An MCP connector in Settings → Tools (ToolsSettings.test.tsx "an MCP connector").
@MainActor
struct McpConnectorTests {
    private static let approvedTools = #"[{"name":"read_wiki_structure","description":"List the pages of a repo.","inputSchema":{"type":"object"}},{"name":"ask_question","description":"Ask about a repo."}]"#

    /// The row as `GET /api/v1/tools/{name}` sends it.
    private static let deepwikiRow = """
    {"name":"deepwiki","description":"The DeepWiki tools, from the MCP server at mcp.deepwiki.com.","parameters":"",\
    "provider":"mcp","request":"{\\"url\\":\\"https://mcp.deepwiki.com/mcp\\",\\"headers\\":{\\"Authorization\\":\\"Bearer {{credential.token}}\\"}}",\
    "credentialRef":"DEEPWIKI","responseTransform":"","status":"draft","version":3,"origin":"manual",\
    "originRef":"https://mcp.deepwiki.com/mcp","lastDryRunAt":"2026-12-13T22:00:00Z",\
    "discoveredTools":\(JSONValue.string(approvedTools).jsonString),"label":"DeepWiki","createdAt":null,"updatedAt":null}
    """

    private static let httpKeys: Set<String> = [
        "name", "description", "parameters", "provider", "request", "credentialRef",
        "responseTransform", "status", "origin", "originRef", "lastDryRunAt"
    ]

    private func deepwiki() throws -> CustomerTool {
        try JSONDecoder().decode(CustomerTool.self, from: Data(Self.deepwikiRow.utf8))
    }

    private func encoded<T: Encodable>(_ value: T) throws -> JSONValue {
        try #require(JSONValue.parse(try JSONEncoder().encode(value)))
    }

    private func keys(_ json: JSONValue) -> Set<String> {
        Set((json.pairs ?? []).map(\.0))
    }

    private func httpDefinition() -> UpsertCustomerToolRequest {
        UpsertCustomerToolRequest(
            name: "create_issue", description: "Create an issue in our tracker.", parameters: "{}", provider: "http",
            request: #"{"method":"GET","url":"https://api.example.com/v2/issues"}"#, credentialRef: "",
            responseTransform: #"{"mode":"text"}"#, status: .draft, origin: "manual", originRef: "", lastDryRunAt: ""
        )
    }

    @Test func aConnectorIsReadWithItsApprovedTools() throws {
        let tool = try deepwiki()
        #expect(tool.discoveredTools == Self.approvedTools)
        #expect(McpConnector.isConnector(tool))
        #expect(McpConnector.approvedTools(tool) == [
            .init(name: "read_wiki_structure", description: "List the pages of a repo."),
            .init(name: "ask_question", description: "Ask about a repo.")
        ])
        #expect(McpConnector.serverAddress(tool) == "https://mcp.deepwiki.com/mcp")
    }

    @Test func onlyAnMcpRowOpensInTheConnectorPanel() throws {
        var tool = try deepwiki()
        tool.provider = "http"
        #expect(!McpConnector.isConnector(tool))
        tool.provider = nil
        #expect(!McpConnector.isConnector(tool))
    }

    @Test func turningAConnectorOnSavesItAsTheMcpServerItWasWithItsApprovedTools() throws {
        let stored = try deepwiki()
        let request = UpsertCustomerToolRequest(stored: stored, status: .active)

        #expect(request.provider == "mcp")
        #expect(request.status == .active)
        #expect(request.discoveredTools == Self.approvedTools)
        #expect(request.request == stored.request)
        #expect(request.credentialRef == "DEEPWIKI")
        #expect(request.parameters == "")
        #expect(request.responseTransform == "")
        #expect(request.origin == "manual")
        #expect(request.originRef == "https://mcp.deepwiki.com/mcp")
        #expect(request.lastDryRunAt == "2026-12-13T22:00:00Z")

        let body = try encoded(request)
        #expect(body["provider"]?.string == "mcp")
        #expect(body["status"]?.string == "active")
        #expect(body["discoveredTools"]?.string == Self.approvedTools)
        #expect(body["request"]?.string == stored.request)
    }

    @Test func turningAConnectorOffChangesOnlyItsStatus() throws {
        var stored = try deepwiki()
        stored.status = .active
        let off = UpsertCustomerToolRequest(stored: stored, status: .disabled)
        var expected = UpsertCustomerToolRequest(stored: stored, status: .active)
        expected.status = .disabled
        #expect(off == expected)
        #expect(off.provider == "mcp")
        #expect(off.discoveredTools == Self.approvedTools)
    }

    @Test func aConnectorsTestSendsNoDefinitionSoTheServerTestsTheStoredRow() throws {
        let body = try encoded(ToolsService.DryRunBody(tool: nil, args: [:]))
        #expect(keys(body) == ["args"])
        #expect(body["args"]?.pairs?.isEmpty == true)
    }

    @Test func anHttpToolsSaveSendsTheSameFieldsAsBefore() throws {
        let body = try encoded(httpDefinition())
        #expect(keys(body) == Self.httpKeys)
        #expect(body["provider"]?.string == "http")
    }

    @Test func anHttpToolsDryRunStillSendsItsDraft() throws {
        let body = try encoded(ToolsService.DryRunBody(tool: httpDefinition(), args: ["q": .string("x")]))
        #expect(keys(body) == ["tool", "args"])
        #expect(keys(try #require(body["tool"])) == Self.httpKeys)
        #expect(body["tool"]?["provider"]?.string == "http")
        #expect(body["args"]?["q"]?.string == "x")
    }

    @Test func aMissingOrBrokenToolListReadsAsNoTools() throws {
        var tool = try deepwiki()
        tool.discoveredTools = nil
        #expect(McpConnector.approvedTools(tool).isEmpty)
        tool.discoveredTools = "not json"
        #expect(McpConnector.approvedTools(tool).isEmpty)
        tool.discoveredTools = #"[{"description":"no name"},{"name":"kept"}]"#
        #expect(McpConnector.approvedTools(tool) == [.init(name: "kept", description: nil)])
    }

    @Test func theAddressFallsBackToWhereTheServerWasConnectedFrom() throws {
        var tool = try deepwiki()
        tool.request = "{}"
        #expect(McpConnector.serverAddress(tool) == "https://mcp.deepwiki.com/mcp")
        tool.originRef = nil
        #expect(McpConnector.serverAddress(tool) == "")
    }
}
