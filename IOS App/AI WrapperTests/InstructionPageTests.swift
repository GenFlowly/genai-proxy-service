import Testing
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// The Instructions page's words and rules: the menu's rows, the heading rule, the part boxes,
/// the dock rows, and where `/instructions` lands.
@MainActor
struct InstructionPageLabelTests {
    private func instruction(_ id: String, version: Int, usage: Int? = nil, lastUsed: String? = nil, created: String? = nil, draftAt: String? = nil) -> InstructionResponse {
        InstructionResponse(id: id, version: version, name: id, instruction: "", createdAt: created,
                            draft: draftAt.map { DraftInfo(baseVersion: 0, updatedAt: $0) }, usageCount: usage, lastUsedAt: lastUsed)
    }

    @Test func aRowSaysDraftChatsAgentsOrItsVersion() {
        #expect(InstructionLabels.rowDetail(instruction("A", version: 0), agentCount: 3) == "draft")
        #expect(InstructionLabels.rowDetail(instruction("A", version: 4, usage: 44), agentCount: 2) == "44 chats")
        #expect(InstructionLabels.rowDetail(instruction("A", version: 4, usage: 1), agentCount: 0) == "1 chat")
        #expect(InstructionLabels.rowDetail(instruction("A", version: 2, usage: 0), agentCount: 2) == "2 agents")
        #expect(InstructionLabels.rowDetail(instruction("A", version: 2), agentCount: 1) == "1 agent")
        #expect(InstructionLabels.rowDetail(instruction("A", version: 3), agentCount: 0) == "v3")
    }

    @Test func draftsComeFirstThenTheMostRecentlyUsedThenTheNewest() {
        let list = [
            instruction("old", version: 1, created: "2026-09-01T00:00:00Z"),
            instruction("used-long-ago", version: 2, usage: 131, lastUsed: "2026-10-01T00:00:00Z"),
            instruction("draft", version: 0, draftAt: "2026-12-22T10:00:00Z"),
            instruction("new", version: 1, created: "2026-12-01T00:00:00Z"),
            instruction("used-today", version: 4, usage: 2, lastUsed: "2026-12-23T08:00:00Z"),
        ]
        #expect(InstructionLabels.sortedForMenu(list).map(\.id) == ["draft", "used-today", "used-long-ago", "new", "old"])
    }

    @Test func agentsCountTheInstructionsTheirStepsRun() {
        let node = { (id: String, instruction: String) in AgentNode(nodeId: id, nodeType: "GENERATION", name: id, config: #"{"instruction_id":"\#(instruction)"}"#) }
        var one = Agent.blank
        one.nodes = [node("a", "INS-1"), node("b", "INS-1"), node("c", "INS-2")]
        var two = Agent.blank
        two.nodes = [node("d", "INS-1"), AgentNode(nodeId: "e", nodeType: "TOOL_EXECUTOR", name: "e", config: "not json")]
        #expect(InstructionLabels.agentCounts([one, two]) == ["INS-1": 2, "INS-2": 1])
    }

    @Test func sharingSaysWhoCanUseIt() {
        let alex = SearchUserResponse(customerId: "CU-alex", username: "alex")
        let everyone = SearchUserResponse(customerId: "PUBLIC", username: "public")
        #expect(InstructionLabels.sharingSummary(role: "OWNER", shares: .success([])) == "Only you")
        #expect(InstructionLabels.sharingSummary(role: "OWNER", shares: .success([alex])) == "You and 1 other")
        #expect(InstructionLabels.sharingSummary(role: "OWNER", shares: .success([alex, everyone])) == "Everyone with the link")
        #expect(InstructionLabels.sharingSummary(role: "OWNER", shares: nil) == "Loading…")
        #expect(InstructionLabels.sharingSummary(role: "OWNER", shares: .failure(URLError(.notConnectedToInternet))) == "Couldn't load who can open this.")
        #expect(InstructionLabels.sharingSummary(role: "VIEW", shares: nil) == "Shared with you · view only")
        #expect(InstructionLabels.sharingSummary(role: "EDIT", shares: nil) == "Shared with you · you can edit")
    }

    @Test func aCommitThisMinuteReadsJustNow() {
        let now = ServerDate.parse("2026-12-23T09:00:30Z")!
        #expect(InstructionLabels.committedWhen("2026-12-23T09:00:00Z", now: now) == "just now")
        #expect(InstructionLabels.committedWhen("2026-11-30T09:00:00Z", now: now) == "Nov 30, 2026")
        #expect(InstructionLabels.versionLabel(4, at: "2026-11-30T09:00:00Z") == "v4 · Nov 30, 2026")
        #expect(InstructionLabels.versionLabel(4, at: nil) == "v4")
    }

    @Test func theInstructionsRouteOpensTheLastOneElseTheFirstElseANewOne() {
        let list = [instruction("draft", version: 0, draftAt: "2026-12-22T10:00:00Z"), instruction("vc", version: 4, usage: 44, lastUsed: "2026-11-30T00:00:00Z")]
        #expect(InstructionsPageView.target(list, remembered: "vc") == .instructionDetail("vc"))
        #expect(InstructionsPageView.target(list, remembered: "gone") == .instructionDetail("draft"))
        #expect(InstructionsPageView.target([], remembered: nil) == .instructionEdit(nil))
    }
}

/// The sheet's text rules, the same as the web's block editor.
struct InstructionTextRuleTests {
    @Test func headingLinesAreMarkdownHeadingsOrShortLinesEndingInADashOrColon() {
        #expect(InstructionText.isHeadingLine("Your thought process -"))
        #expect(InstructionText.isHeadingLine("Output:"))
        #expect(InstructionText.isHeadingLine("## Citations"))
        #expect(InstructionText.isHeadingLine("  Traits -  "))
        #expect(!InstructionText.isHeadingLine("1. You are a VC."))
        #expect(!InstructionText.isHeadingLine("Traits-"))
        #expect(!InstructionText.isHeadingLine("#NoSpace"))
        #expect(!InstructionText.isHeadingLine(String(repeating: "word ", count: 13) + "-"))
        #expect(!InstructionText.isHeadingLine(""))
        #expect(!InstructionText.isHeadingLine(" -"))
    }

    @Test func wordsSkipMarkdownPunctuation() {
        #expect(InstructionText.countWords("Your profession -\n1. You are a VC.") == 7)
        #expect(InstructionText.countWords("## Title\n- one\u{00A0}two") == 3)
        #expect(InstructionText.countWords("") == 0)
    }

    @Test func aPartIsNamedAfterItsFirstLine() {
        #expect(InstructionText.nameFromText("\n  Your thought process -\n1. You look at customer anecdotes") == "Your thought process")
        #expect(InstructionText.nameFromText("## Citations:\n1. Cite.") == "Citations")
        let long = "When you see a business idea which may not be a billion dollar exit but has adjacent opportunities"
        #expect(InstructionText.nameFromText(long) == "When you see a business idea which may not be a billion")
    }

    @Test func changesCountAsAPersonCountsThem() {
        let published = InstructionSnapshot(name: "VC", blocks: [.text("Intro."), .part(partId: "P1", version: nil)])
        #expect(InstructionText.countChanges(published: published, draft: published) == 0)
        #expect(InstructionText.countChanges(published: published, draft: InstructionSnapshot(name: "VC2", blocks: published.blocks)) == 1)
        let edited = InstructionSnapshot(name: "VC", blocks: [.text("Intro, longer."), .part(partId: "P1", version: 3), .part(partId: "P2", version: nil), .newPart(name: "", text: "")])
        #expect(InstructionText.countChanges(published: published, draft: edited) == 4)
        #expect(InstructionText.emptyNewParts(edited.blocks) == 1)
        #expect(InstructionText.boxCount(edited.blocks) == 3)
        #expect(InstructionText.isBlank(InstructionSnapshot(name: " ", blocks: [.text("\n")])))
        #expect(!InstructionText.isBlank(InstructionSnapshot(name: "", blocks: [.part(partId: "P1", version: nil)])))
    }
}

/// What a part box says of its part, and how it looks in each theme.
@MainActor
struct PartBoxStateTests {
    @Test func aBoxSaysWhoseThePartIs() {
        let yours = PartBoxContent(partId: "P1", ref: InstructionPartRef(partId: "P1", name: "Citations", creatorName: "nkrt", visibility: .private, role: "OWNER", latestVersion: 4, text: "Cite."))
        #expect(yours.owner == "yours" && yours.ownership == .yours && !yours.unavailable)
        let library = PartBoxContent(partId: "P2", ref: InstructionPartRef(partId: "P2", name: "Concise", creatorName: "maria", visibility: .public, role: "VIEW", version: 3, latestVersion: 4, text: "Respond."))
        #expect(library.owner == "by maria · public" && library.ownership == .public)
        let shared = PartBoxContent(partId: "P3", ref: InstructionPartRef(partId: "P3", name: "Risk", creatorName: "alex", visibility: .shared, role: "VIEW"))
        #expect(shared.owner == "by alex · shared")
        let gone = PartBoxContent(partId: "P4", ref: InstructionPartRef(partId: "P4", name: "Output format", unavailable: true, text: "Use bullet points."))
        #expect(gone.unavailable && gone.owner == "not shared with you" && gone.text == "Use bullet points.")
        let unshared = PartBoxContent(partId: "P6", ref: InstructionPartRef(partId: "P6", name: "Risk", creatorName: "alex", unavailable: true, deleted: false, text: "Size small."))
        #expect(unshared.unavailable && !unshared.deleted && unshared.owner == "by alex · not shared with you")
        let deleted = PartBoxContent(partId: "P7", ref: InstructionPartRef(partId: "P7", name: "Tone", creatorName: "alex", unavailable: true, deleted: true, text: "Be kind."))
        #expect(deleted.deleted && deleted.unavailable && deleted.owner == "no longer available")
        let unknown = PartBoxContent(partId: "P5", ref: nil)
        #expect(unknown.name.isEmpty && unknown.owner.isEmpty)
    }

    private func pixel(_ image: UIImage, x: Int, y: Int) -> (UInt8, UInt8, UInt8)? {
        guard let cg = image.cgImage else { return nil }
        var bytes = [UInt8](repeating: 0, count: 4)
        guard let context = CGContext(data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.draw(cg, in: CGRect(x: -x, y: -(cg.height - 1 - y), width: cg.width, height: cg.height))
        return (bytes[0], bytes[1], bytes[2])
    }

    private func rgb(_ color: UIColor, _ style: UIUserInterfaceStyle) -> (UInt8, UInt8, UInt8) {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).getRed(&r, green: &g, blue: &b, alpha: &a)
        return (UInt8((r * 255).rounded()), UInt8((g * 255).rounded()), UInt8((b * 255).rounded()))
    }

    /// The box draws from the theme's tokens: its header on the surface and its saved text on the
    /// page's ground, in light and in dark.
    @Test(arguments: [ColorScheme.light, .dark])
    func theBoxPaintsTheThemesTokens(_ scheme: ColorScheme) throws {
        let box = PartBoxView(name: "Citations", owner: "yours", latestVersion: 4, savedText: "Cite every source.\nSecond line.", testId: "part-box")
            .frame(width: 360)
            .environment(\.colorScheme, scheme)
        let renderer = ImageRenderer(content: box)
        renderer.scale = 1
        let image = try #require(renderer.uiImage)
        let style: UIUserInterfaceStyle = scheme == .dark ? .dark : .light
        let height = Int(image.size.height)
        #expect(height > 120)
        let header = try #require(pixel(image, x: 4, y: 8))
        let text = try #require(pixel(image, x: 350, y: height - 6))
        let surface = rgb(AppTheme.UI.surface, style), ground = rgb(AppTheme.UI.background, style)
        #expect(header == surface, "header \(header) vs surface \(surface)")
        #expect(text == ground, "text \(text) vs background \(ground)")
    }
}
