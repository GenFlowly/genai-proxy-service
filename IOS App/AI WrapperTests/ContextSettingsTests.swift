import Foundation
import Testing
@testable import AI_Wrapper

@Suite("Context settings")
@MainActor
struct ContextSettingsTests {
    private func json(_ preferences: SaveAIConfigPreferencesRequest.SavePreferences) throws -> [String: Any] {
        let body = SaveAIConfigPreferencesRequest(aiConfigPreferences: preferences)
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any]
        return try #require(object?["aiConfigPreferences"] as? [String: Any])
    }

    @Test func everySettingIsAtItsDefaultWhenNeverSet() throws {
        let defaults = ContextSettings()
        #expect(defaults.enabled)
        #expect(defaults.summarizeAtPercent == 70)
        #expect(defaults.turnsPerSnapshot == 6)
        #expect(defaults.snapshotSize == .medium)
        #expect(defaults.rebuildEvery == 5)
        #expect(defaults.snapshotModel == nil)
        #expect(ContextSettings(nil) == defaults)
        #expect(ContextSettings(AIConfigPreferences()) == defaults)
        let stored = try JSONDecoder().decode(AIConfigPreferences.self, from: Data(#"""
            {"contextSnapshotsEnabled":null,"contextSummarizeAtPercent":null,"contextTurnsPerSnapshot":null,
             "contextSnapshotSize":null,"contextRebuildEvery":null,"contextSnapshotModel":null}
            """#.utf8))
        #expect(ContextSettings(stored) == defaults)
    }

    @Test func readsTheStoredValues() throws {
        let stored = try JSONDecoder().decode(AIConfigPreferences.self, from: Data(#"""
            {"contextSnapshotsEnabled":false,"contextSummarizeAtPercent":85,"contextTurnsPerSnapshot":3,
             "contextSnapshotSize":"large","contextRebuildEvery":20,"contextSnapshotModel":{"aiVendor":"xai","model":"grok-4.3"}}
            """#.utf8))
        let settings = ContextSettings(stored)
        #expect(!settings.enabled)
        #expect(settings.summarizeAtPercent == 85)
        #expect(settings.turnsPerSnapshot == 3)
        #expect(settings.snapshotSize == .large)
        #expect(settings.rebuildEvery == 20)
        #expect(settings.snapshotModel == AIConfig(aiVendor: AIVendor("xai"), model: "grok-4.3"))
    }

    @Test func aValueTheServerWouldRefuseReadsAsTheDefault() {
        var preferences = AIConfigPreferences()
        preferences.contextSummarizeAtPercent = 60
        preferences.contextTurnsPerSnapshot = 2
        preferences.contextSnapshotSize = "huge"
        preferences.contextRebuildEvery = 21
        #expect(ContextSettings(preferences) == ContextSettings())
    }

    @Test func aBlankModelIsAutomatic() {
        #expect(ContextSettings.chosenModel(ContextSettings.automatic) == nil)
        #expect(ContextSettings.chosenModel(AIConfig(aiVendor: .openai, model: " ")) == nil)
        #expect(ContextSettings.chosenModel(AIConfig(aiVendor: AIVendor(""), model: "gpt-5.4-nano")) == nil)
        var preferences = AIConfigPreferences()
        preferences.contextSnapshotModel = ContextSettings.automatic
        #expect(ContextSettings(preferences).snapshotModel == nil)
    }

    @Test func aSaveSendsOnlyTheChangedSetting() throws {
        #expect(try json(.init().with(ContextUpdate(turnsPerSnapshot: 8))) as? [String: Int] == ["contextTurnsPerSnapshot": 8])
        #expect(try json(.init().with(ContextUpdate(snapshotsEnabled: false))) as? [String: Bool] == ["contextSnapshotsEnabled": false])
        #expect(try json(.init().with(ContextUpdate(snapshotSize: "small"))) as? [String: String] == ["contextSnapshotSize": "small"])
        #expect(try json(.init().with(ContextUpdate())).isEmpty)
    }

    @Test func aModelIsSentAsVendorAndModelAndAutomaticAsABlankOne() throws {
        let picked = try json(.init().with(ContextUpdate(snapshotModel: AIConfig(aiVendor: .openai, model: "gpt-5.4-nano"))))
        #expect(picked.keys.sorted() == ["contextSnapshotModel"])
        #expect(picked["contextSnapshotModel"] as? [String: String] == ["aiVendor": "OPENAI", "model": "gpt-5.4-nano"])

        let automatic = try json(.init().with(ContextUpdate(snapshotModel: ContextSettings.automatic)))
        #expect(automatic["contextSnapshotModel"] as? [String: String] == ["aiVendor": "", "model": ""])
    }

    @Test func otherPreferencesSavesCarryNoContextField() throws {
        let body = try json(.init(memoryUseInReplies: false).with(ContextUpdate()))
        #expect(body as? [String: Bool] == ["memoryUseInReplies": false])
    }

    @Test func aSavedChangeIsMirroredAndLeavesTheRestAsStored() {
        var stored = AIConfigPreferences()
        stored.contextRebuildEvery = 3
        stored.memoryUseInReplies = false
        let merged = ContextUpdate(turnsPerSnapshot: 10).applied(to: stored)
        #expect(merged.contextTurnsPerSnapshot == 10)
        #expect(merged.contextRebuildEvery == 3)
        #expect(merged.contextSnapshotsEnabled == nil)
        #expect(merged.memoryUseInReplies == false)
    }

    @Test func aSaveInFlightShowsTheNewValueUntilItsOwnSaveEnds() {
        let first = ContextUpdate(turnsPerSnapshot: 8)
        let second = ContextUpdate(turnsPerSnapshot: 9)
        let size = ContextUpdate(snapshotSize: "large")
        let pending = ContextUpdate().merging(first).merging(size).merging(second)
        #expect(pending == ContextUpdate(turnsPerSnapshot: 9, snapshotSize: "large"))
        #expect(ContextSettings(pending.applied(to: nil)).turnsPerSnapshot == 9)
        #expect(pending.clearing(first) == pending)
        #expect(pending.clearing(second) == size)
        #expect(pending.clearing(second).clearing(size) == ContextUpdate())
    }

    @Test func aRefusedSaveShowsTheServerMessageInTheAppsWords() {
        let body = Data(#"{"error":"server wording","code":"GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID","params":{"min":"3","max":"20"}}"#.utf8)
        let shown = SaveAIConfigService.saveError(APIError(status: 400, message: "Bad Request", body: body))
        #expect(shown.localizedDescription == "Turns per snapshot must be between 3 and 20.")

        let noKey = Data(#"{"code":"GENERATION_CONTEXT_SNAPSHOT_MODEL_NO_KEY","params":{"vendor":"xai"}}"#.utf8)
        #expect(SaveAIConfigService.saveError(APIError(status: 400, message: "Bad Request", body: noKey)).localizedDescription
            == "The snapshot model needs a xai key. Add one, or pick a model from a vendor you have a key for.")
    }

    @Test func pickingAVendorOnTheContextPageChoosesNoModelUntilOneIsPicked() {
        let listed = ["1024-x-1024/gpt-image-1.5", "gpt-5.4-nano"]
        #expect(VendorModelSelect.modelOnPick(listed, pickFirstModel: false) == "")
        #expect(VendorModelSelect.modelOnPick(listed, pickFirstModel: true) == "1024-x-1024/gpt-image-1.5")
    }

    @Test func theMenuListsContextUnderDefaultsAfterMemory() throws {
        let defaults = try #require(SettingsNav.sections.first { $0.key == "defaults" })
        #expect(defaults.pages.map(\.key) == ["agents", "memory", "context", "search-index", "embedding-models"])
        #expect(SettingsNav.title(.context) == "Context")
        #expect(SettingsNav.sectionLabel(.context) == "Defaults")
    }

    @Test func choicesReadInPlainWords() {
        #expect(L("settingsPage.contextDefaults.rebuildValue", ["count": 1]) == "1 snapshot")
        #expect(L("settingsPage.contextDefaults.rebuildValue", ["count": 5]) == "5 snapshots")
        #expect(L("settingsPage.contextDefaults.defaultValue", ["value": L("settingsPage.contextDefaults.percent", ["value": 70])]) == "70% (default)")
        #expect(ContextSettings.SnapshotSize.allCases.map(\.label) == ["Small", "Medium", "Large"])
    }
}

@Suite("Reading an earlier turn")
@MainActor
struct ReadConversationTurnToolTests {
    @Test func theToolIsNamedInPlainWords() {
        #expect(ActivityFormat.toolLabel("read_conversation_turn") == "the earlier-turn reader")
        #expect(AgentPath.toolLabel("read_conversation_turn") == "Read an earlier turn")
    }

    @Test func aRefusedSendNamesTheModel() {
        let message = ServerMessage(code: "GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL", params: ["model": "gpt-5.4-nano"])
        #expect(serverMessageText(message) == "This message is too long for gpt-5.4-nano to read at once. Shorten it or attach less.")
    }
}
