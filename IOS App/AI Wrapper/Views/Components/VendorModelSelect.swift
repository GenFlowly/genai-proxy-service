import SwiftUI

/// VendorModelSelect.tsx: a pill per vendor (a vendor without a working key is disabled, its
/// key status under it) and, once a vendor is picked, a select of its models. `automaticLabel`
/// adds a first pill that stands for no vendor; without it, tapping the picked vendor again
/// unpicks it. With `pickFirstModel` off, a picked vendor comes with no model ("") until one is
/// chosen from the select.
struct VendorModelSelect: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var ai: AIStore

    let vendor: AIVendor?
    let model: String
    var vendors: [AIVendor] = [.openai, .claude, .gemini]
    var automaticLabel: String?
    var pickFirstModel = true
    let onChange: (AIVendor?, String) -> Void

    private func status(_ vendor: AIVendor) -> AIVendorAPIKeyStatus? {
        auth.aiVendorAPIKeyStatusList.first { AIVendor(rawValue: $0.aiVendor) == vendor }
    }

    private func isEnabled(_ vendor: AIVendor) -> Bool {
        status(vendor)?.status == APIKeyStatus.valid
    }

    private func models(_ vendor: AIVendor) -> [String] {
        ai.modelsByVendor[vendor] ?? []
    }

    private func pick(_ picked: AIVendor) {
        guard isEnabled(picked) else { return }
        if vendor == picked {
            if automaticLabel == nil { onChange(nil, "") }
        } else {
            onChange(picked, Self.modelOnPick(models(picked), pickFirstModel: pickFirstModel))
        }
    }

    /// The model a newly picked vendor comes with.
    static func modelOnPick(_ models: [String], pickFirstModel: Bool) -> String {
        pickFirstModel ? models.first ?? "" : ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            WrapRow(spacing: 10, lineSpacing: 10) {
                if let automaticLabel {
                    PillButton(label: automaticLabel, style: vendor == nil ? .primary : .secondary) {
                        if vendor != nil { onChange(nil, "") }
                    }
                    .accessibilityIdentifier("vendor-select-automatic")
                }
                ForEach(vendors) { option in
                    VStack(alignment: .leading, spacing: 4) {
                        PillButton(style: vendor == option ? .primary : .secondary, disabled: !isEnabled(option), action: { pick(option) }) {
                            VendorBrandName(vendor: option)
                        }
                        .accessibilityIdentifier("vendor-select-\(option.rawValue)")
                        if !isEnabled(option) {
                            Text(status(option)?.status ?? APIKeyStatus.notSet)
                                .webText(12)
                                .foregroundStyle(AppTheme.textMuted)
                                .padding(.leading, 4)
                        }
                    }
                }
            }
            if let vendor, isEnabled(vendor) {
                let list = models(vendor)
                if list.isEmpty {
                    Text(L("common.vendorModelSelect.noModelsAvailable"))
                        .webText(12)
                        .foregroundStyle(AppTheme.textMuted)
                } else {
                    WebSelect(
                        value: model,
                        options: (model.isEmpty ? [.init(id: "", label: L("common.vendorModelSelect.chooseModel"))] : [])
                            + list.map { .init(id: $0, label: $0) }
                    ) { picked in
                        if !picked.isEmpty { onChange(vendor, picked) }
                    }
                    .accessibilityIdentifier("agent-model-select")
                }
            }
        }
        .task(id: vendors) { await loadModels() }
    }

    private func loadModels() async {
        let enabled = vendors.filter(isEnabled)
        guard auth.isAuthenticated, !enabled.isEmpty, let token = try? await auth.getAccessTokenSilently() else { return }
        await ai.fetchModels(token: token, vendors: enabled)
    }
}
