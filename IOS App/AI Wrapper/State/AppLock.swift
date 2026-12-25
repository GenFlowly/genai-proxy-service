import Combine
import Foundation
import LocalAuthentication

/// What covers a window's content.
nonisolated enum PrivacyCover: Equatable {
    /// Nothing: the window shows the app.
    case none
    /// The brand screen. The app isn't in front, so the app switcher's snapshot and anyone glancing
    /// at the screen see no content.
    case brand
    /// The brand screen with Unlock: the content waits for the device owner.
    case lock
}

/// Seconds on a clock that keeps counting while the device sleeps and that nobody can set. Whoever
/// holds an unlocked phone can set the device's clock in Settings, so time away is never measured
/// with it.
nonisolated enum MonotonicClock {
    static func now() -> TimeInterval {
        TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000_000
    }
}

/// When the content needs the device owner again: at launch, and on coming back after being in the
/// background for `timeout` or longer (0: every time). Never for a signed-out app, or on a device
/// without a passcode, which has no owner to ask for. Times are `MonotonicClock` seconds.
nonisolated struct AppLockGate: Equatable {
    static let defaultTimeout: TimeInterval = 300

    let timeout: TimeInterval
    private(set) var isLocked: Bool
    /// When the app went to the background; nil while it has a window in front.
    private(set) var awaySince: TimeInterval?

    init(timeout: TimeInterval, lockedAtLaunch: Bool) {
        self.timeout = max(0, timeout)
        self.isLocked = lockedAtLaunch
    }

    /// `APP_LOCK_TIMEOUT_SECONDS`: a number of seconds, 0 or more. Anything else keeps the default,
    /// so a broken value never turns the lock off.
    static func timeout(from setting: String?) -> TimeInterval {
        guard let setting, let seconds = TimeInterval(setting.trimmingCharacters(in: .whitespaces)),
              seconds.isFinite, seconds >= 0 else { return defaultTimeout }
        return seconds
    }

    /// The app has no window in front. The first call of a stay away counts.
    mutating func enteredBackground(at now: TimeInterval) {
        if awaySince == nil { awaySince = now }
    }

    /// A window is in front again. `canLock`: signed in, on a device that can ask for its owner.
    /// Returns true when this return locks the app. A clock that went back since leaving locks it too.
    @discardableResult
    mutating func becameActive(at now: TimeInterval, canLock: Bool) -> Bool {
        defer { awaySince = nil }
        guard canLock else {
            isLocked = false
            return false
        }
        guard !isLocked, let awaySince else { return false }
        let away = now - awaySince
        guard away < 0 || away >= timeout else { return false }
        isLocked = true
        return true
    }

    mutating func unlock() { isLocked = false }

    func cover(sceneIsActive: Bool) -> PrivacyCover {
        if isLocked { return .lock }
        return sceneIsActive ? .none : .brand
    }
}

/// Asks for the device owner: Face ID or Touch ID, with the passcode to fall back on.
protocol DeviceOwnerCheck {
    /// False when the device has no passcode, so there is no owner to ask for.
    func isAvailable() -> Bool
    func verify(reason: String) async -> Bool
}

struct DeviceOwnerAuthentication: DeviceOwnerCheck {
    func isAvailable() -> Bool {
        var error: NSError?
        if LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) { return true }
        // Any other reason it can't ask now still locks: Unlock asks again, and Logout is the way out.
        return !(error?.domain == LAErrorDomain && error?.code == LAError.Code.passcodeNotSet.rawValue)
    }

    func verify(reason: String) async -> Bool {
        (try? await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }
}

/// The app's lock, shared by every window: `PrivacyShield` reports when the app leaves and comes
/// back, and draws `gate.cover` over each window.
@MainActor
final class AppLock: ObservableObject {
    @Published private(set) var gate: AppLockGate
    @Published private(set) var isVerifying = false

    private let enabled: Bool
    private let owner: DeviceOwnerCheck
    private let isSignedIn: () -> Bool
    private let now: () -> TimeInterval
    /// The lock has just come on: the next activation asks without waiting for a tap.
    private var asksOnActive: Bool

    init(
        timeout: TimeInterval,
        enabled: Bool = true,
        owner: DeviceOwnerCheck? = nil,
        isSignedIn: @escaping () -> Bool,
        now: @escaping () -> TimeInterval = MonotonicClock.now
    ) {
        self.enabled = enabled
        self.owner = owner ?? DeviceOwnerAuthentication()
        self.isSignedIn = isSignedIn
        self.now = now
        let locks = enabled && isSignedIn() && self.owner.isAvailable()
        gate = AppLockGate(timeout: timeout, lockedAtLaunch: locks)
        asksOnActive = locks
    }

    private var canLock: Bool { enabled && isSignedIn() && owner.isAvailable() }

    func enteredBackground() {
        gate.enteredBackground(at: now())
    }

    func becameActive() {
        if gate.becameActive(at: now(), canLock: canLock) { asksOnActive = true }
        guard gate.isLocked, asksOnActive else { return }
        asksOnActive = false
        Task { await verify() }
    }

    /// Asks for the device owner, and unlocks when they pass. A device whose passcode is gone has
    /// no owner to ask for, so it unlocks too.
    func verify() async {
        guard gate.isLocked, !isVerifying else { return }
        guard owner.isAvailable() else {
            gate.unlock()
            return
        }
        isVerifying = true
        let passed = await owner.verify(reason: L("appLock.reason", ["appName": AppConfig.appName]))
        isVerifying = false
        if passed { gate.unlock() }
    }

    /// Signed out: nothing is left behind the lock.
    func signedOut() {
        asksOnActive = false
        gate.unlock()
    }
}
