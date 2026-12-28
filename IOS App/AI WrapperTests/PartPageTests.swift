import Testing
import Foundation
@testable import AI_Wrapper

/// A part's page and lists: who can use it, where it's used, what deleting it does, and a part
/// picked elsewhere landing in its instruction.
@MainActor
struct PartPageTests {
    private func part(visibility: PartVisibility, role: String = "OWNER", version: Int = 3) -> PartResponse {
        PartResponse(id: "PRT-1", version: version, name: "Citations", text: "Cite.", role: role, creatorId: "CU", creatorName: "maria", visibility: visibility)
    }

    @Test func sharingSaysOnlyYouOthersOrTheLibrary() {
        let alex = SearchUserResponse(customerId: "CU-alex", username: "alex")
        let everyone = SearchUserResponse(customerId: "PUBLIC", username: "public")
        #expect(PartPageLabels.sharing(part(visibility: .private), shares: []) == "Only you")
        #expect(PartPageLabels.sharing(part(visibility: .shared), shares: [alex]) == "Shared with 1 person")
        #expect(PartPageLabels.sharing(part(visibility: .shared), shares: nil) == "Shared")
        #expect(PartPageLabels.sharing(part(visibility: .shared), shares: []) == "Shared", "the list was read before the last change")
        #expect(PartPageLabels.sharing(part(visibility: .public), shares: nil) == "In the Library")
        #expect(PartPageLabels.sharing(part(visibility: .shared), shares: [everyone]) == "In the Library")
        #expect(PartPageLabels.sharing(part(visibility: .shared, role: "VIEW"), shares: nil) == "Shared with you")
        #expect(PartPageLabels.sharing(part(visibility: .shared, role: "VIEW"), shares: nil, isKnown: false) == "Shared with you")
        for visibility in [PartVisibility.private, .shared, .public] {
            #expect(PartPageLabels.sharing(part(visibility: visibility), shares: [], isKnown: false) == "Couldn't load who can open this.")
        }
    }

    @Test func usedInCountsTheInstructionsSeenAndUnseen() {
        let followers = PartFollowersResponse(
            followers: [PartFollower(instructionId: "INS-1", name: "VC", mode: "latest"), PartFollower(instructionId: "INS-2", name: "Trader", mode: "pinned", pinnedVersion: 2)],
            hidden: 1,
            failed: [PartFollowerFailure(instructionId: "INS-3", name: "Shared notes", code: "CONTENT_BLOCKED")]
        )
        #expect(PartPageLabels.usedIn(followers) == "3 instructions")
        #expect(PartPageLabels.usedIn(PartFollowersResponse(followers: [], hidden: 0, failed: [])) == "Not in an instruction yet")
        #expect(PartPageLabels.mode(followers.followers[0]) == "follows latest")
        #expect(PartPageLabels.mode(followers.followers[1]) == "pinned to v2")
        #expect(PartPageLabels.couldntUpdate(followers.failed) == "Couldn't update 1 instruction: Shared notes")
    }

    @Test func deletingNamesTheInstructionsWhoseBoxBecomesText() {
        let followers = PartFollowersResponse(
            followers: [PartFollower(instructionId: "INS-1", name: "VC", mode: "latest"), PartFollower(instructionId: "INS-2", name: "Trader", mode: "pinned", pinnedVersion: 2)],
            hidden: 0, failed: []
        )
        #expect(PartPageLabels.deleteConfirm("Citations", followers)
            == "Delete Citations? 2 of your instructions use it: VC, Trader. Their boxes become text, so nothing in them is lost.")
        #expect(PartPageLabels.deleteConfirm("Citations", nil) == "Delete Citations? Every version of it goes. This can't be undone.")
        let refused = serverMessageText(ServerMessage(error: "x", code: "PART_IN_USE", params: ["names": "Shared notes", "count": "3", "blocking": "1"]))
        #expect(refused == "Instructions still use this part, so it can't be deleted: Shared notes.")
    }

    @Test func aRowSaysWhoseThePartIsAndItsVersion() {
        #expect(PartRowsView.meta(part(visibility: .private)) == "yours · v3")
        #expect(PartRowsView.meta(part(visibility: .public, role: "VIEW")) == "by maria · in the Library · v3")
        #expect(PartRowsView.meta(part(visibility: .private, version: 0)) == "yours · draft")
    }

    @Test func aLibraryPartPickedElsewhereGoesInPinnedAtTheEnd() {
        let model = InstructionEditorModel(draft: VersionedDraft(type: "instructions", id: "INS-1", delay: .seconds(3600)))
        model.sync(InstructionSnapshot(name: "VC", blocks: [.text("Intro.")]))
        model.add(part(visibility: .public, role: "VIEW", version: 4), library: true)
        #expect(model.snapshot.blocks == [.text("Intro."), .part(partId: "PRT-1", version: 4)])
        model.add(part(visibility: .public, role: "VIEW", version: 4), library: true)
        #expect(model.snapshot.blocks.count == 2, "a part already there isn't placed again")
    }

    @Test func aTemplateFillsAnEmptySheetWithItsBlocksAndName() {
        let model = InstructionEditorModel(draft: VersionedDraft(type: "instructions", id: "", delay: .seconds(3600)))
        model.sync(InstructionSnapshot(name: "", blocks: []))
        let template = InstructionResponse(
            id: "INS-tpl", version: 1, name: "Research assistant", instruction: "x",
            blocks: [.text("You research."), .part(partId: "PRT-2", version: 1)],
            parts: [InstructionPartRef(partId: "PRT-2", name: "Cite or say", creatorName: "jlee", visibility: .public, role: "VIEW", version: 1, renderedVersion: 1, latestVersion: 1, text: "Cite or say.")]
        )
        model.start(from: template)
        #expect(model.snapshot == InstructionSnapshot(name: "Research assistant", blocks: [.text("You research."), .part(partId: "PRT-2", version: 1)]))
        #expect(model.known["PRT-2"]?.name == "Cite or say")
        model.setName("Mine")
        model.start(from: template)
        #expect(model.name == "Mine", "a name already typed stays")
    }

    @Test func thePartRoutesHaveTheInstructionsMenu() {
        let router = AppRouter()
        for route in [AppRouter.Route.partDetail("PRT-1"), .partDetail(nil), .partHistory("PRT-1"), .partFollowers("PRT-1")] {
            router.navigate(route)
            #expect(router.pageMenu == .l2)
            #expect(router.activeNavItem == "Instructions")
        }
    }
}
