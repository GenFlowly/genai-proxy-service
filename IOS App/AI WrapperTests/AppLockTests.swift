import Testing
import Foundation
@testable import AI_Wrapper

/// UA-696: the app switcher's snapshot shows no content, and coming back after a while asks for
/// the device owner.
struct AppLockGateTests {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func aWindowIsCoveredWheneverItsSceneIsNotActive() {
        let gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        #expect(gate.cover(sceneIsActive: true) == .none)
        #expect(gate.cover(sceneIsActive: false) == .brand)
    }

    @Test func locksAtLaunchWhenSignedIn() {
        let gate = AppLockGate(timeout: 300, lockedAtLaunch: true)
        #expect(gate.cover(sceneIsActive: true) == .lock)
        #expect(gate.cover(sceneIsActive: false) == .lock)
    }

    @Test func aShortStayAwayDoesNotLock() {
        var gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start.addingTimeInterval(299), canLock: true)
        #expect(!locked)
        #expect(gate.cover(sceneIsActive: true) == .none)
    }

    @Test func theTimeoutLocks() {
        var gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start.addingTimeInterval(300), canLock: true)
        #expect(locked)
        #expect(gate.cover(sceneIsActive: true) == .lock)
        gate.unlock()
        #expect(gate.cover(sceneIsActive: true) == .none)
    }

    @Test func aZeroTimeoutLocksOnEveryReturn() {
        var gate = AppLockGate(timeout: 0, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start, canLock: true)
        #expect(locked)
    }

    /// Control Center, a system alert or the Face ID sheet only make the app inactive.
    @Test func goingInactiveWithoutLeavingDoesNotLock() {
        var gate = AppLockGate(timeout: 0, lockedAtLaunch: false)
        let locked = gate.becameActive(at: start.addingTimeInterval(3_600), canLock: true)
        #expect(!locked)
        #expect(gate.cover(sceneIsActive: true) == .none)
    }

    @Test func theFirstMomentAwayCounts() {
        var gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        gate.enteredBackground(at: start.addingTimeInterval(200))
        let locked = gate.becameActive(at: start.addingTimeInterval(301), canLock: true)
        #expect(locked)
    }

    @Test func aClockSetBackLocks() {
        var gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start.addingTimeInterval(-86_400), canLock: true)
        #expect(locked)
    }

    @Test func signedOutOrWithoutAPasscodeNeverLocks() {
        var gate = AppLockGate(timeout: 0, lockedAtLaunch: true)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start.addingTimeInterval(600), canLock: false)
        #expect(!locked)
        #expect(gate.cover(sceneIsActive: true) == .none)
        #expect(gate.cover(sceneIsActive: false) == .brand)
    }

    @Test func aReturnAfterTheTimeoutStartsAFreshCount() {
        var gate = AppLockGate(timeout: 300, lockedAtLaunch: false)
        gate.enteredBackground(at: start)
        let locked = gate.becameActive(at: start.addingTimeInterval(10), canLock: true)
        #expect(!locked)
        gate.enteredBackground(at: start.addingTimeInterval(400))
        let locked2 = gate.becameActive(at: start.addingTimeInterval(450), canLock: true)
        #expect(!locked2)
    }

    @Test func theTimeoutSettingFallsBackToFiveMinutes() {
        #expect(AppLockGate.timeout(from: "0") == 0)
        #expect(AppLockGate.timeout(from: " 60 ") == 60)
        #expect(AppLockGate.timeout(from: nil) == 300)
        #expect(AppLockGate.timeout(from: "") == 300)
        #expect(AppLockGate.timeout(from: "-1") == 300)
        #expect(AppLockGate.timeout(from: "soon") == 300)
        #expect(AppLockGate.timeout(from: "inf") == 300)
        #expect(AppLockGate(timeout: -5, lockedAtLaunch: false).timeout == 0)
    }
}

@MainActor
struct AppLockTests {
    @MainActor private final class FakeOwner: DeviceOwnerCheck {
        var available = true
        var passes = true
        var asked = 0
        func isAvailable() -> Bool { available }
        func verify(reason: String) async -> Bool {
            asked += 1
            return passes
        }
    }

    @MainActor private final class Clock {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
    }

    private func make(signedIn: Bool = true, owner: FakeOwner? = nil, clock: Clock? = nil) -> AppLock {
        let owner = owner ?? FakeOwner()
        let clock = clock ?? Clock()
        return AppLock(timeout: 300, owner: owner, isSignedIn: { signedIn }, now: { clock.now })
    }

    private func settle(until done: () -> Bool = { false }) async {
        for _ in 0..<50 where !done() { await Task.yield() }
    }

    @Test func everyStageLocksAfterFiveMinutes() {
        #expect(AppConfig.appLockTimeout == 300)
    }

    @Test func launchLocksAndAsksOnce() async {
        let owner = FakeOwner()
        owner.passes = false
        let lock = make(owner: owner)
        #expect(lock.gate.isLocked)
        lock.becameActive()
        await settle { owner.asked == 1 && !lock.isVerifying }
        #expect(owner.asked == 1)
        #expect(lock.gate.isLocked)
        // The Face ID sheet left and returned the app: it waits for Unlock rather than asking again.
        lock.becameActive()
        await settle()
        #expect(owner.asked == 1)
        owner.passes = true
        await lock.verify()
        #expect(owner.asked == 2)
        #expect(!lock.gate.isLocked)
    }

    @Test func signedOutLaunchesUnlocked() {
        #expect(!make(signedIn: false).gate.isLocked)
    }

    @Test func aDeviceWithoutAPasscodeLaunchesUnlocked() {
        let owner = FakeOwner()
        owner.available = false
        #expect(!make(owner: owner).gate.isLocked)
    }

    @Test func comingBackAfterTheTimeoutLocksAndUnlocksForTheOwner() async {
        let owner = FakeOwner()
        let clock = Clock()
        let lock = make(owner: owner, clock: clock)
        await lock.verify()
        #expect(!lock.gate.isLocked)
        lock.enteredBackground()
        clock.now = clock.now.addingTimeInterval(301)
        lock.becameActive()
        #expect(lock.gate.isLocked)
        await lock.verify()
        #expect(!lock.gate.isLocked)
    }

    @Test func aPasscodeRemovedWhileLockedUnlocks() async {
        let owner = FakeOwner()
        let lock = make(owner: owner)
        owner.available = false
        await lock.verify()
        #expect(owner.asked == 0)
        #expect(!lock.gate.isLocked)
    }

    @Test func aDisabledLockNeverLocks() {
        let clock = Clock()
        let lock = AppLock(timeout: 0, enabled: false, owner: FakeOwner(), isSignedIn: { true }, now: { clock.now })
        #expect(!lock.gate.isLocked)
        lock.enteredBackground()
        clock.now = clock.now.addingTimeInterval(60)
        lock.becameActive()
        #expect(!lock.gate.isLocked)
    }

    @Test func signingOutUnlocks() {
        let lock = make()
        lock.signedOut()
        #expect(!lock.gate.isLocked)
    }
}
