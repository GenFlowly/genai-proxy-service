import SwiftUI

/// Follow latest version / Pin to version, with the pinned number beside the second radio: an
/// agent step's instruction and an instruction's part box (the library's VersionModeRadios).
struct VersionModeRadios: View {
    /// The pinned version; nil follows the latest.
    let version: Int?
    /// What Pin to version starts at.
    let latestVersion: Int?
    /// The highest number the field takes; none when the reader can't know the part's latest.
    var maxVersion: Int?
    var disabled = false
    /// The prefix of the controls' accessibility ids ("agent-steps-llm-<step>").
    let idPrefix: String
    let onChange: (Int?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            WebRadio(isOn: version == nil, disabled: disabled, label: L("agentEditor.llm.followLatest")) {
                onChange(nil)
            }
            .accessibilityIdentifier("\(idPrefix)-follow-latest")
            HStack(spacing: 10) {
                WebRadio(isOn: version != nil, disabled: disabled, label: L("agentEditor.llm.pinToVersion")) {
                    onChange(latestVersion ?? 1)
                }
                .accessibilityIdentifier("\(idPrefix)-pin-version")
                if let version {
                    EditorNumberField(
                        value: Double(version), integer: true, width: 80, disabled: disabled,
                        id: "\(idPrefix)-version-input", accessibility: L("agentEditor.llm.pinToVersion")
                    ) { value in
                        let picked = max(1, Int(value ?? 1))
                        onChange(maxVersion.map { min($0, picked) } ?? picked)
                    }
                }
            }
        }
    }
}
