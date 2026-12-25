import Combine
import SwiftUI
import UIKit

/// Which scenes are active, from their notifications. A scene starts covered: one that connects
/// (a new iPad window, a restored one) or comes back to the foreground draws content only once it
/// activates.
nonisolated struct SceneActivity<Scene: Hashable>: Equatable {
    enum Change { case connecting, enteringForeground, activated, deactivating, enteredBackground, disconnected }

    private(set) var active: Set<Scene> = []

    mutating func apply(_ change: Change, to scene: Scene) {
        if change == .activated { active.insert(scene) } else { active.remove(scene) }
    }

    func cover(for scene: Scene, gate: AppLockGate) -> PrivacyCover {
        gate.cover(sceneIsActive: active.contains(scene))
    }
}

/// Covers each scene's windows while the scene isn't active, and every scene while the app is
/// locked: a window of its own per scene, above the app's windows, sheets and alerts, so nothing
/// presented over the content shows through. iOS takes the app switcher's snapshot as the app
/// leaves, so the cover goes up when a scene starts to deactivate, before that.
@MainActor
final class PrivacyShield {
    static let shared = PrivacyShield()

    private var lock: AppLock?
    private var signOut: () -> Void = {}
    private var scenes: [ObjectIdentifier: UIWindowScene] = [:]
    private var shields: [ObjectIdentifier: UIWindow] = [:]
    private var activity = SceneActivity<ObjectIdentifier>()
    private var observers: [NSObjectProtocol] = []
    private var lockChanges: AnyCancellable?

    /// From the app's init, before any scene connects, so every scene is covered from its start.
    func install(lock: AppLock, signOut: @escaping () -> Void) {
        guard self.lock == nil else { return }
        self.lock = lock
        self.signOut = signOut
        // Synchronously, on the posting (main) thread: the cover has to be up before the
        // notification returns and iOS takes its snapshot.
        func observe(_ name: Notification.Name, _ change: SceneActivity<ObjectIdentifier>.Change) {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                guard let scene = note.object as? UIWindowScene else { return }
                MainActor.assumeIsolated { self?.scene(scene, did: change) }
            })
        }
        observe(UIScene.willConnectNotification, .connecting)
        observe(UIScene.willEnterForegroundNotification, .enteringForeground)
        observe(UIScene.didActivateNotification, .activated)
        observe(UIScene.willDeactivateNotification, .deactivating)
        observe(UIScene.didEnterBackgroundNotification, .enteredBackground)
        observe(UIScene.didDisconnectNotification, .disconnected)
        // `@Published` sends before the value changes: the new gate is the one sent.
        lockChanges = lock.$gate.sink { [weak self] gate in self?.refreshAll(gate) }
    }

    private func scene(_ scene: UIWindowScene, did change: SceneActivity<ObjectIdentifier>.Change) {
        let id = ObjectIdentifier(scene)
        activity.apply(change, to: id)
        switch change {
        case .disconnected:
            scenes.removeValue(forKey: id)
            shields.removeValue(forKey: id)?.isHidden = true
            return
        case .enteredBackground:
            // The app is away once none of its scenes is in front; one iPad window of two isn't.
            if scenes.values.allSatisfy({ $0 === scene || $0.activationState == .background }) {
                lock?.enteredBackground()
            }
        case .activated:
            // Decides the lock before this scene's cover comes down, so content never shows for a frame.
            lock?.becameActive()
        default:
            break
        }
        scenes[id] = scene
        if let lock { refreshAll(lock.gate) }
    }

    private func refreshAll(_ gate: AppLockGate) {
        for scene in scenes.values { refresh(scene, gate: gate) }
    }

    private func refresh(_ scene: UIWindowScene, gate: AppLockGate) {
        let cover = activity.cover(for: ObjectIdentifier(scene), gate: gate)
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
