import Combine
import Network
import SwiftUI

/// Whether the phone reaches the network (I-9 rule 38), from the system's own path monitor: the
/// iPhone's reachability, as the web uses the browser's. Nothing works without the cloud here, so
/// no path is no internet.
@MainActor
final class ConnectivityMonitor: ObservableObject {
    @Published private(set) var isOnline = true

    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor in self?.isOnline = satisfied }
        }
        monitor.start(queue: DispatchQueue(label: "ConnectivityMonitor"))
    }

    deinit {
        monitor.cancel()
    }
}

/// What losing and regaining the internet does to the app: one toast when it goes, none when it
/// comes back; the app grey while it is gone.
nonisolated enum NoInternet {
    /// The toast for a change from `wasOnline` to `isOnline`, or nil.
    static func toast(wasOnline: Bool, isOnline: Bool) -> String? {
        wasOnline && !isOnline ? L("connectivity.noInternet") : nil
    }

    /// The saturation of the app's content: none while offline, so it shows grey with its
    /// luminance contrast as it was.
    static func saturation(isOnline: Bool) -> Double {
        isOnline ? 1 : 0
    }

    /// Long enough to be read once; the grey says the rest until the connection is back.
    static let toastSeconds: TimeInterval = 8
}

/// The root view's no-internet state: applied under the toast overlay, so toasts (and the sheets
/// iOS presents on their own) keep their colour.
struct NoInternetModifier: ViewModifier {
    @StateObject private var connectivity = ConnectivityMonitor()
    @EnvironmentObject private var toasts: ToastCenter

    func body(content: Content) -> some View {
        content
            .saturation(NoInternet.saturation(isOnline: connectivity.isOnline))
            .animation(.easeOut(duration: 0.3), value: connectivity.isOnline)
            .onChange(of: connectivity.isOnline) { wasOnline, isOnline in
                if let text = NoInternet.toast(wasOnline: wasOnline, isOnline: isOnline) {
                    toasts.showToast(text, duration: NoInternet.toastSeconds)
                }
            }
    }
}

extension View {
    func noInternetState() -> some View { modifier(NoInternetModifier()) }
}
