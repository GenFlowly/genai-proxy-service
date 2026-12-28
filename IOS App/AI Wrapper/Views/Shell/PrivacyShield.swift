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

    func isCovered(_ scene: Scene) -> Bool { !active.contains(scene) }
}

/// Covers each scene's windows with the brand screen while the scene isn't active: a window of its
/// own per scene, above the app's windows, sheets and alerts, so nothing presented over the content
/// shows through. iOS takes the app switcher's snapshot as the app leaves, so the cover goes up when
/// a scene starts to deactivate, before that.
@MainActor
final class PrivacyShield {
    static let shared = PrivacyShield()

    private var shields: [ObjectIdentifier: UIWindow] = [:]
    private var activity = SceneActivity<ObjectIdentifier>()
    private var observers: [NSObjectProtocol] = []

    /// From the app's init, before any scene connects, so every scene is covered from its start.
    func install() {
        guard observers.isEmpty else { return }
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
    }

    private func scene(_ scene: UIWindowScene, did change: SceneActivity<ObjectIdentifier>.Change) {
        let id = ObjectIdentifier(scene)
        activity.apply(change, to: id)
        if change == .disconnected {
            shields.removeValue(forKey: id)?.isHidden = true
            return
        }
        let shield = shields[id] ?? makeShield(for: scene)
        shield.isHidden = !activity.isCovered(id)
    }

    private func makeShield(for scene: UIWindowScene) -> UIWindow {
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        let host = UIHostingController(rootView: SplashView())
        host.view.backgroundColor = .clear
        window.rootViewController = host
        window.isHidden = true
        shields[ObjectIdentifier(scene)] = window
        return window
    }
}
