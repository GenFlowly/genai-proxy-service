import SwiftUI

// MARK: - MCP connector rows (McpToolPanel.tsx, customerToolsService.ts)

/// An MCP connector's row in Settings → Tools (Settings → Connectors makes them): one server,
/// many tools, pinned to the list the customer approved when they connected it.
enum McpConnector {
    static let provider = "mcp"

    struct ApprovedTool: Equatable {
        let name: String
        let description: String?
    }

    static func isConnector(_ tool: CustomerTool) -> Bool { tool.provider == provider }

    /// The tools approved when the server was connected; entries without a name are skipped.
    static func approvedTools(_ tool: CustomerTool) -> [ApprovedTool] {
        guard let items = JSONValue.parse(tool.discoveredTools ?? "")?.array else { return [] }
        return items.compactMap { item in
            guard let name = item["name"]?.string else { return nil }
            return ApprovedTool(name: name, description: item["description"]?.string)
        }
    }

    /// The server's address from the stored call, else the address it was connected from.
    static func serverAddress(_ tool: CustomerTool) -> String {
        if let url = JSONValue.parse(tool.request)?["url"]?.string, !url.isEmpty { return url }
        return tool.originRef ?? ""
    }
}

extension UpsertCustomerToolRequest {
    /// A stored tool saved again exactly as it is, but for its status (`withStatus`): an MCP
    /// connector stays one, with its approved tools, so the dry run the server recorded still
    /// covers it.
    init(stored tool: CustomerTool, status: CustomerToolStatus) {
        self.init(
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            provider: tool.provider ?? "http",
            request: tool.request,
            credentialRef: tool.credentialRef,
            responseTransform: tool.responseTransform,
            status: status,
            origin: tool.origin ?? "manual",
            originRef: tool.originRef ?? "",
            lastDryRunAt: tool.lastDryRunAt ?? "",
            discoveredTools: tool.discoveredTools ?? ""
        )
    }
}

// MARK: - Panel

/// An MCP connector in Settings → Tools: the server and the tools approved when it was connected.
/// It's never opened in the HTTP editor, which would save it as an HTTP tool. Test is the server's
/// MCP dry run of the stored row (connect, compare the tool list); Turn on and off save the row as
/// it is, but for its status.
struct McpToolPanel: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter

    @State private var tool: CustomerTool
    private let onChanged: () async -> Void
    private let onClose: () -> Void

    @State private var result: DryRunResult?
    @State private var testError: String?
    @State private var testing = false
    @State private var saving = false

    init(tool: CustomerTool, onChanged: @escaping () async -> Void, onClose: @escaping () -> Void) {
        _tool = State(initialValue: tool)
        self.onChanged = onChanged
        self.onClose = onClose
    }

    private var approved: [McpConnector.ApprovedTool] { McpConnector.approvedTools(tool) }

    private var canActivate: Bool {
        result?.ok == true || tool.lastDryRunAt?.isEmpty == false
    }

    var body: some View {
        SettingsFormCard(title: tool.name) {
            SettingsFormSection {
                WebFieldHelp(tool.description)
                WebFieldLabel(L("settingsPage.toolsSettings.mcpServerAddress"))
                SettingsCodeBlock(text: McpConnector.serverAddress(tool))
                    .accessibilityIdentifier("mcp-server-address")
            }
            SettingsFormSection(title: L("settingsPage.toolsSettings.mcpApprovedTools", ["count": approved.count])) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(approved.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name)
                                .webText(16, 700)
                                .foregroundStyle(AppTheme.textPrimary)
                            if let description = item.description, !description.isEmpty {
                                WebFieldHelp(description)
                            }
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("mcp-approved-tools")
            }
            testSection
            SettingsFormFooter {
                if tool.status == .active {
                    PillButton(label: L("settingsPage.toolsSettings.disable"), style: .secondary, disabled: saving || testing) {
                        Task { await setStatus(.disabled) }
                    }
                    .accessibilityIdentifier("mcp-disable")
                } else {
                    PillButton(label: L("settingsPage.toolsSettings.activate"), disabled: !canActivate || saving || testing) {
                        Task { await setStatus(.active) }
                    }
                    .accessibilityIdentifier("mcp-activate")
                }
                PillButton(label: L("settingsPage.toolsSettings.mcpClose"), style: .secondary, disabled: saving || testing) {
                    onClose()
                }
                .accessibilityIdentifier("mcp-close")
                if !canActivate {
                    Text(L("settingsPage.toolsSettings.mcpActivateHelp"))
                        .webText(13)
                        .foregroundStyle(AppTheme.textMuted)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mcp-tool-panel")
    }

    private var testSection: some View {
        SettingsFormSection(isPanel: true) {
            VStack(alignment: .leading, spacing: 12) {
                PillButton(
                    label: testing ? L("settingsPage.toolsSettings.dryRunningLabel") : L("settingsPage.toolsSettings.mcpTest"),
                    icon: "send-icon",
                    disabled: testing || saving
                ) {
                    Task { await test() }
                }
                .accessibilityIdentifier("mcp-test")
                Text(L("settingsPage.toolsSettings.mcpTestHelp"))
                    .webText(13)
                    .foregroundStyle(AppTheme.textMuted)
            }
            .padding(.top, 8)
            if let testError {
                SettingsErrorPanel(title: L("settingsPage.toolsSettings.dryRunErrorTitle"), detail: testError)
            }
            if let result {
                resultPanel(result)
            }
        }
    }

    private func resultPanel(_ result: DryRunResult) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(result.ok ? L("settingsPage.toolsSettings.mcpTestPassed") : L("settingsPage.toolsSettings.mcpTestFailed"))
                .font(DSFont.roboto(16, 600))
                .foregroundStyle(result.ok ? AppTheme.success : AppTheme.danger)
            if let error = result.error {
                Text(error).webText(13.6).foregroundStyle(AppTheme.textMuted)
            }
            if let modelSees = result.modelSees, !modelSees.isEmpty {
                SettingsCodeBlock(text: modelSees, accented: true)
            }
        }
        .padding(17)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.background)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mcp-test-result")
    }

    // MARK: Actions

    /// No definition is sent: the server tests the stored connector, as an MCP server. Saves nothing.
    private func test() async {
        testing = true
        result = nil
        testError = nil
        defer { testing = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            let outcome = try await ToolsService.dryRun(token: token, name: tool.name, tool: nil, args: [:])
            result = outcome
            // Picks up the stamp a passing test just wrote.
            if outcome.ok, let stamped = try? await ToolsService.getTool(token: token, name: tool.name) { tool = stamped }
        } catch {
            testError = error.localizedDescription.isEmpty ? L("settingsPage.toolsSettings.dryRunErrorToast") : error.localizedDescription
        }
    }

    private func setStatus(_ status: CustomerToolStatus) async {
        saving = true
        defer { saving = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            tool = try await ToolsService.saveTool(token: token, request: UpsertCustomerToolRequest(stored: tool, status: status))
            toasts.showToast(status == .active ? L("settingsPage.toolsSettings.activatedToast") : L("settingsPage.toolsSettings.disabledToast"))
            await onChanged()
        } catch {
            toasts.showToast(error.localizedDescription.isEmpty ? L("settingsPage.toolsSettings.saveErrorToast") : error.localizedDescription)
        }
    }
}
