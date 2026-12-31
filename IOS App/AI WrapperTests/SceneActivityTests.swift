import Testing
@testable import AI_Wrapper

/// UA-696: a new or restored iPad window, or one coming back to the foreground, draws content only
/// once it is active.
struct SceneActivityTests {
    @Test func aConnectingSceneIsCoveredUntilItActivates() {
        var scenes = SceneActivity<Int>()
        scenes.apply(.connecting, to: 1)
        #expect(scenes.isCovered(1))
        scenes.apply(.activated, to: 1)
        #expect(!scenes.isCovered(1))
    }

    @Test func aSceneComingBackIsCoveredUntilItActivates() {
        var scenes = SceneActivity<Int>()
        scenes.apply(.activated, to: 1)
        for change in [SceneActivity<Int>.Change.deactivating, .enteredBackground, .enteringForeground] {
            scenes.apply(change, to: 1)
            #expect(scenes.isCovered(1))
        }
        scenes.apply(.activated, to: 1)
        #expect(!scenes.isCovered(1))
    }

    @Test func aSecondWindowDoesNotUncoverTheFirst() {
        var scenes = SceneActivity<Int>()
        scenes.apply(.activated, to: 1)
        scenes.apply(.deactivating, to: 1)
        scenes.apply(.activated, to: 2)
        #expect(scenes.isCovered(1))
        #expect(!scenes.isCovered(2))
        scenes.apply(.disconnected, to: 2)
        #expect(scenes.active.isEmpty)
    }
}
