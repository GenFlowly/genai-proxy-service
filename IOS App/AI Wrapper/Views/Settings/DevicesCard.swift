import SwiftUI
import Combine

/// Settings › Account › Devices (DevicesCard.tsx, UA-636): the Macs signed in to the account,
/// each with its app version, when it registered and when it was last seen, and Revoke on each
/// that still has access. A phone is never one of them, so nothing is marked as this device.
@MainActor
final class DevicesViewModel: ObservableObject {
    @Published private(set) var devices: [CustomerDevice] = []
    @Published private(set) var isLoading = true
    @Published private(set) var failed = false
    /// The Mac Revoke was pressed on, while its confirmation is open.
    @Published private(set) var revoking: CustomerDevice?
    @Published private(set) var busy = false
    @Published private(set) var revokeError: String?

    private let client: DevicesClient

    init(client: DevicesClient) {
        self.client = client
    }

    func load(token: String?) async {
        guard let token else {
            isLoading = false
            failed = true
            return
        }
        isLoading = true
        failed = false
        defer { isLoading = false }
        do {
            devices = try await client.list(token)
        } catch {
            failed = true
        }
    }

    func askRevoke(_ device: CustomerDevice) {
        revokeError = nil
        revoking = device
    }

    func cancelRevoke() {
        guard !busy else { return }
        revoking = nil
    }

    /// Revokes the Mac the confirmation is open for: the toast to show once it went through, nil
    /// (with `revokeError` set, the dialog still open) when it didn't.
    func confirmRevoke(token: String?) async -> String? {
        guard let device = revoking else { return nil }
        guard let token else {
            revokeError = L("settingsPage.devices.loadError")
            return nil
        }
        busy = true
        defer { busy = false }
        do {
            let revoked = try await client.revoke(token, device.id)
            devices = devices.map { $0.id == device.id ? revoked : $0 }
            revoking = nil
            return L("settingsPage.devices.revokedToast", ["name": device.name])
        } catch {
            let apiError = error as? APIError
            let text = apiError.map { serverMessageText($0.body.flatMap(ServerMessage.init(body:)), fallback: $0.message) } ?? ""
            revokeError = text.isEmpty ? L("settingsPage.devices.loadError") : text
            return nil
        }
    }

    /// The row's second line: the app version, when the Mac registered and when it was last seen.
    static func meta(_ device: CustomerDevice, now: Date = Date(), calendar: Calendar = .current) -> String {
        let none = "—"
        let version = device.appVersion.isEmpty ? none : device.appVersion
        let registered = ServerDate.parse(device.registeredAt).map { $0.formatted(date: .abbreviated, time: .omitted) } ?? none
        let seen = device.lastSeenAt.map { LocalTime.text($0, now: now, calendar: calendar) } ?? none
        return [
            "\(L("settingsPage.devices.appVersion")) \(version)",
            "\(L("settingsPage.devices.registered")) \(registered)",
            "\(L("settingsPage.devices.lastSeen")) \(seen)",
        ].joined(separator: " · ")
    }
}

struct DevicesCardView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter
    @StateObject private var model = DevicesViewModel(client: .live)

    var body: some View {
        SettingsCard(title: L("settingsPage.devices.card")) {
            if model.isLoading {
                note(L("settingsPage.devices.loading"))
            } else if model.failed {
                note(L("settingsPage.devices.loadError"))
                    .accessibilityIdentifier("devices-error")
                PillButton(label: L("settingsPage.devices.retry"), style: .secondary, size: .sm) {
                    Task { await model.load(token: try? await auth.getAccessTokenSilently()) }
                }
                .accessibilityIdentifier("devices-retry")
            } else if model.devices.isEmpty {
                note(L("settingsPage.devices.empty"))
                    .accessibilityIdentifier("devices-empty")
            } else {
                ForEach(Array(model.devices.enumerated()), id: \.element.id) { index, device in
                    SettingsRow(label: device.name, description: DevicesViewModel.meta(device), stack: false, separated: index > 0) {
                        if device.isRevoked {
                            StatusPill(kind: .unset, text: L("settingsPage.devices.revoked"))
                                .accessibilityIdentifier("device-revoked-\(device.id)")
                        } else {
                            PillButton(label: L("settingsPage.devices.revoke"), style: .danger, size: .sm, disabled: model.busy, minWidth: nil) {
                                model.askRevoke(device)
                            }
                            .accessibilityIdentifier("device-revoke-\(device.id)")
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("devices-card")
        .settingsDialog(isPresented: model.revoking != nil) {
            if let device = model.revoking {
                SettingsConfirmDialog(
                    title: L("settingsPage.devices.confirmTitle", ["name": device.name]),
                    confirmLabel: L(model.busy ? "settingsPage.devices.revoking" : "settingsPage.devices.revoke"),
                    busy: model.busy,
                    error: model.revokeError,
                    identifier: "device-revoke-dialog",
                    onClose: { model.cancelRevoke() },
                    onConfirm: {
                        Task {
                            if let message = await model.confirmRevoke(token: try? await auth.getAccessTokenSilently()) {
                                toasts.showToast(message)
                            }
                        }
                    }
                ) {
                    SettingsDialogText(text: L("settingsPage.devices.confirmText"))
                }
            }
        }
        .task { await model.load(token: try? await auth.getAccessTokenSilently()) }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .webText(14)
            .foregroundStyle(AppTheme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
