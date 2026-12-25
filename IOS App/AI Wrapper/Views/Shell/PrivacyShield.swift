import Combine
import SwiftUI
import UIKit

/// Covers each scene's windows while the scene isn't active, and every scene while the app is
/// locked: a window of its own per scene, above the app's windows, sheets and alerts, so nothing
/// presented over the content shows through. iOS takes the app switcher's snapshot as the app
/// leaves, so the cover goes up when a scene starts to deactivate, before that.
@MainActor
final class PrivacyShield {
    static let shared = PrivacyShield()

    private var lock: AppLock?
    private var signOut: () -> Void = {}
    private var shields: [ObjectIdentifier: UIWindow] = [:]
    private var activeScenes: Set<ObjectIdentifier> = []
    private var observers: [NSObjectProtocol] = []
    private var lockChanges: AnyCancellable?

    /// Once, from the first window that appears; later scenes are picked up as they activate.
    func install(lock: AppLock, signOut: @escaping () -> Void) {
        guard self.lock == nil else { return }
        self.lock = lock
        self.signOut = signOut
        // Synchronously, on the posting (main) thread: the cover has to be up before the
        // notification returns and iOS takes its snapshot.
        func observe(_ name: Notification.Name, _ handle: @escaping (PrivacyShield, UIWindowScene) -> Void) {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                guard let scene = note.object as? UIWindowScene else { return }
                MainActor.assumeIsolated {
                    guard let self else { return }
                    handle(self, scene)
                }
            })
        }
        observe(UIScene.willDeactivateNotification) { shield, scene in shield.sceneLeft(scene) }
        observe(UIScene.didEnterBackgroundNotification) { shield, scene in shield.sceneWentAway(scene) }
        observe(UIScene.didActivateNotification) { shield, scene in shield.sceneActivated(scene) }
        observe(UIScene.didDisconnectNotification) { shield, scene in shield.sceneDisconnected(scene) }
        // `@Published` sends before the value changes: the new gate is the one sent.
        lockChanges = lock.$gate.sink { [weak self] gate in self?.refreshAll(gate) }

        for scene in Self.windowScenes where scene.activationState == .foregroundActive {
            activeScenes.insert(ObjectIdentifier(scene))
        }
        refreshAll(lock.gate)
        if UIApplication.shared.applicationState == .active { lock.becameActive() }
    }

    private static var windowScenes: [UIWindowScene] {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    }

    private func sceneLeft(_ scene: UIWindowScene) {
        activeScenes.remove(ObjectIdentifier(scene))
        refresh(scene)
    }

    private func sceneWentAway(_ scene: UIWindowScene) {
        activeScenes.remove(ObjectIdentifier(scene))
        // The app is away once none of its scenes is in front; one iPad window of two isn't.
        if Self.windowScenes.allSatisfy({ $0 === scene || $0.activationState == .background }) {
            lock?.enteredBackground()
        }
        refresh(scene)
    }

    private func sceneActivated(_ scene: UIWindowScene) {
        activeScenes.insert(ObjectIdentifier(scene))
        // Decides the lock before this scene's cover comes down, so content never shows for a frame.
        lock?.becameActive()
        if let lock { refreshAll(lock.gate) }
    }

    private func sceneDisconnected(_ scene: UIWindowScene) {
        let id = ObjectIdentifier(scene)
        activeScenes.remove(id)
        shields.removeValue(forKey: id)?.isHidden = true
    }

    private func refreshAll(_ gate: AppLockGate) {
        for scene in Self.windowScenes { refresh(scene, gate: gate) }
    }

    private func refresh(_ scene: UIWindowScene) {
        guard let lock else { return }
        refresh(scene, gate: lock.gate)
    }

    private func refresh(_ scene: UIWindowScene, gate: AppLockGate) {
        let cover = gate.cover(sceneIsActive: activeScenes.contains(ObjectIdentifier(scene)))
        let shield = shields[ObjectIdentifier(scene)] ?? makeShield(for: scene)
        let content = scene.windows.filter { $0 !== shield }
        if cover == .lock {
            // Typing would go on into a composer nobody can see.
            content.forEach { $0.endEditing(true) }
        }
        // VoiceOver reads every window, the covered ones included.
        content.forEach { $0.accessibilityElementsHidden = cover == .lock }
        shield.isHidden = cover == .none
    }

    private func makeShield(for scene: UIWindowScene) -> UIWindow {
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        if let lock {
            let host = UIHostingController(rootView: PrivacyCoverView(lock: lock, signOut: { [weak self] in self?.signOut() }))
            host.view.backgroundColor = .clear
            window.rootViewController = host
        }
        window.isHidden = true
        shields[ObjectIdentifier(scene)] = window
        return window
    }
}

/// The brand screen over the app, as the launch screen draws it; with Unlock and Logout while the
/// app is locked.
struct PrivacyCoverView: View {
    @ObservedObject var lock: AppLock
    let signOut: () -> Void

    var body: some View {
        ZStack {
            SplashView()
            if lock.gate.isLocked {
                VStack(spacing: 16) {
                    Spacer()
                    PillButton(label: L("appLock.unlock"), size: .lg, disabled: lock.isVerifying) {
                        Task { await lock.verify() }
                    }
                    .accessibilityIdentifier("app-lock-unlock")
                    Button(action: signOut) {
                        Text(L("settingsPage.nav.logout"))
                            .webText(15)
                            .foregroundStyle(Color.white)
                            .frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("app-lock-logout")
                }
                .padding(.bottom, 48)
            }
        }
    }
}
