import Testing
import Foundation
@testable import AI_Wrapper

/// The instruction editor's state: where a part goes, the `/` it replaces, New part, Make this a
/// part, Remove, pin and follow, and the commit's refusals. Nothing reaches a server: the draft's
/// autosave waits an hour, and the token is refused.
@MainActor
struct InstructionEditorTests {
    private func editor(_ blocks: [InstructionBlock], name: String = "VC", refs: [InstructionPartRef] = []) -> InstructionEditorModel {
        let model = InstructionEditorModel(draft: VersionedDraft(type: "instructions", id: "INS-1", delay: .seconds(3600)))
        model.learn(refs)
        model.sync(InstructionSnapshot(name: name, blocks: blocks))
        return model
    }

    private func textItem(_ model: InstructionEditorModel, _ n: Int = 0) -> InstructionEditorModel.Item {
        model.items.filter { if case .text = $0.segment { return true }; return false }[n]
    }

    private let citations = InstructionPartRef(partId: "PRT-cite", name: "Citations", creatorName: "nkrt", visibility: .private, role: "OWNER",
                                               renderedVersion: 4, latestVersion: 4, text: "Cite every source.")

    private func part(_ id: String, version: Int, visibility: PartVisibility = .private, role: String = "OWNER") -> PartResponse {
        PartResponse(id: id, version: version, name: id, text: "\(id) text", role: role, creatorId: "CU", creatorName: "maria", visibility: visibility)
    }

    @Test func theSheetHasATextSlotBeforeBetweenAndAfterTheBoxes() {
        let model = editor([.part(partId: "A", version: nil), .part(partId: "B", version: 2)])
        #expect(model.items.map(\.segment) == [.text(""), .box(.part(partId: "A", version: nil)), .text(""), .box(.part(partId: "B", version: 2)), .text("")])
        #expect(model.snapshot.blocks == [.part(partId: "A", version: nil), .part(partId: "B", version: 2)])
    }

    @Test func aPartGoesInAtTheCaretSplittingTheText() {
        let model = editor([.text("Intro.\nMore.")])
        let text = textItem(model)
        model.focus(text.id, true)
        model.caret(text.id, 7)
        model.pick(part("PRT-out", version: 2), library: false)
        #expect(model.snapshot.blocks == [.text("Intro."), .part(partId: "PRT-out", version: nil), .text("More.")])
        #expect(model.highlighted != nil)
    }

    @Test func withoutACaretAPartGoesAtTheEnd() {
        let model = editor([.text("Intro.")])
        model.pick(part("PRT-out", version: 2), library: false)
        #expect(model.snapshot.blocks == [.text("Intro."), .part(partId: "PRT-out", version: nil)])
        #expect(model.items.last?.segment == .text(""))
    }

    @Test func aLibraryPartGoesInPinnedToTheVersionAdopted() {
        let model = editor([.text("Intro.")])
        model.pick(part("PRT-lib", version: 3, visibility: .public, role: "VIEW"), library: true)
        #expect(model.snapshot.blocks.last == .part(partId: "PRT-lib", version: 3))
        #expect(model.known["PRT-lib"]?.ownership == .public)
    }

    @Test func thePartAlreadyThereIsShownNotPlacedTwice() {
        let model = editor([.text("Intro."), .part(partId: "PRT-cite", version: nil)], refs: [citations])
        model.pick(part("PRT-cite", version: 4), library: false)
        #expect(model.snapshot.blocks.count == 2)
        #expect(model.highlighted == model.items.first { $0.segment == .box(.part(partId: "PRT-cite", version: nil)) }?.id)
    }

    @Test func theSlashTypedIsReplacedByThePartPicked() {
        let model = editor([.text("Intro. /More.")])
        let text = textItem(model)
        model.picker = .slash(itemId: text.id, location: 7)
        model.pick(part("PRT-out", version: 2), library: false)
        #expect(model.snapshot.blocks == [.text("Intro. "), .part(partId: "PRT-out", version: nil), .text("More.")])
        #expect(model.picker == nil)
    }

    @Test func aNewPartIsABoxThatCantBeCommittedEmpty() {
        let model = editor([.text("Intro.")])
        model.picker = .cursor
        model.newPart(named: "Tone")
        #expect(model.snapshot.blocks.last == .newPart(name: "Tone", text: ""))
        #expect(InstructionText.emptyNewParts(model.snapshot.blocks) == 1)
        let box = model.items.first { if case .box(.newPart) = $0.segment { return true }; return false }!
        model.updateNewPart(box.id, name: "Tone", text: "Be kind.")
        #expect(InstructionText.emptyNewParts(model.snapshot.blocks) == 0)
    }

    @Test func removeTurnsTheBoxIntoItsTextAndKeepsTheTextAroundIt() {
        let model = editor([.text("Intro."), .part(partId: "PRT-cite", version: nil), .text("Outro.")], refs: [citations])
        let box = model.items.first { if case .box = $0.segment { return true }; return false }!
        model.removeBox(box.id)
        #expect(model.snapshot.blocks == [.text("Intro.\nCite every source.\nOutro.")])
    }

    @Test func pinAndFollowChangeTheBlocksVersion() {
        let model = editor([.part(partId: "PRT-cite", version: nil)], refs: [citations])
        let box = model.items.first { if case .box = $0.segment { return true }; return false }!
        model.setMode(box.id, version: 2)
        #expect(model.snapshot.blocks == [.part(partId: "PRT-cite", version: 2)])
        model.setMode(box.id, version: nil)
        #expect(model.snapshot.blocks == [.part(partId: "PRT-cite", version: nil)])
    }

    @Test func aBoxShowsThePinnedVersionsTextOnceItIsKnown() {
        let model = editor([.part(partId: "PRT-cite", version: 2)], refs: [citations])
        #expect(model.savedText(.part(partId: "PRT-cite", version: 2)) == "Cite every source.", "the rendered text until v2's is fetched")
        model.learn(PartResponse(id: "PRT-cite", version: 2, name: "Citations", text: "Cite sources.", role: "OWNER", creatorId: "CU", visibility: .private))
        #expect(model.savedText(.part(partId: "PRT-cite", version: 2)) == "Cite sources.")
        #expect(model.savedText(.part(partId: "PRT-cite", version: nil)) == "Cite every source.")
        #expect(model.known["PRT-cite"]?.latestVersion == 4, "an older version doesn't lower the latest")
    }

    @Test func makeThisAPartPutsANamingBoxWhereTheSelectionWas() async {
        let model = editor([.text("Intro.\nYour thought process -\n1. Look at data.\nOutro.")])
        let text = textItem(model)
        let content = "Intro.\nYour thought process -\n1. Look at data.\nOutro." as NSString
        let range = content.range(of: "Your thought process -\n1. Look at data.")
        model.makePart(text.id, range: range, selected: content.substring(with: range))
        #expect(model.snapshot.blocks == [.text("Intro."), .newPart(name: "Your thought process", text: "Your thought process -\n1. Look at data."), .text("Outro.")])
        #expect(model.naming?.value == "Your thought process")
        // The server can't be reached here: the box goes back to its text.
        for _ in 0..<50 where model.naming != nil { try? await Task.sleep(for: .milliseconds(20)) }
        #expect(model.naming == nil)
        #expect(model.snapshot.blocks == [.text("Intro.\nYour thought process -\n1. Look at data.\nOutro.")])
    }

    @Test func aCommitRefusedForADeletedPartTurnsItsBoxIntoTheFrozenText() {
        let model = editor([.text("Intro."), .part(partId: "PRT-cite", version: nil)], refs: [citations])
        var toasts: [String] = []
        model.toast = { toasts.append($0) }
        model.answer(ServerMessage(error: "gone", code: "PART_NOT_FOUND", params: ["name": "PRT-cite", "partId": "PRT-cite"]))
        #expect(model.snapshot.blocks == [.text("Intro.\nCite every source.")])
        #expect(toasts == ["Citations is gone, so its text is now part of the instruction. Commit again to save it."])
        model.answer(ServerMessage(error: "other", code: "VERSION_CHANGED_SINCE_DRAFT"))
        #expect(toasts.count == 1)
    }

    @Test func aDeletedPartsBoxSaysSoAndKeepsItsText() {
        let gone = InstructionPartRef(partId: "PRT-gone", name: "Tone", creatorName: "alex", unavailable: true, deleted: true, text: "Be kind.")
        let model = editor([.part(partId: "PRT-gone", version: nil)], refs: [gone])
        #expect(model.known["PRT-gone"]?.owner == "no longer available")
        #expect(model.savedText(.part(partId: "PRT-gone", version: nil)) == "Be kind.")
        let box = model.items.first { if case .box = $0.segment { return true }; return false }!
        model.removeBox(box.id)
        #expect(model.snapshot.blocks == [.text("Be kind.")])
    }

    @Test func adjacentTextBlocksReadAsOneSlot() {
        let model = editor([.text("One."), .text("Two.")])
        #expect(model.items.map(\.segment) == [.text("One.\nTwo.")])
    }

    @Test func aTextCutAtTheCaretLosesTheLineBreakEachSideOfTheBox() {
        #expect(InstructionEditorModel.split("Intro.\nMore.", at: 7) == ("Intro.", "More."))
        #expect(InstructionEditorModel.split("Intro.\n\nMore.", at: 7) == ("Intro.", "More."))
        #expect(InstructionEditorModel.split("Intro.", at: 99) == ("Intro.", ""))
    }

    @Test func aDraftBehindOnlyByReRendersCommitsWithoutTheStaleNotice() throws {
        let rebaseable = try JSONDecoder().decode(DraftState<InstructionSnapshot>.self, from: Data("""
        {"publishedVersion":6,"draft":{"baseVersion":4,"rev":3,"updatedAt":"2026-12-22T10:00:00Z"},"snapshot":{"name":"VC","blocks":[]},"rebaseable":true}
        """.utf8))
        #expect(VersionLabels.staleWarning(draftBase: rebaseable.draft?.baseVersion, published: rebaseable.publishedVersion, rebaseable: rebaseable.rebaseable == true) == nil)
        #expect(VersionLabels.staleWarning(draftBase: 4, published: 6, rebaseable: false) != nil)
        #expect(VersionLabels.draftStatus(changed: true, draftBase: nil, published: 0) == "Draft · not committed yet")
    }
}
