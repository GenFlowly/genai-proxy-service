import Testing
import Foundation
@testable import AI_Wrapper

private final class FixtureBundle {}

/// One case of the proxy's render fixtures (genai-proxy-server/src/test/resources/render-fixtures).
private struct RenderCase: Decodable {
    struct Part: Decodable {
        var latest: Int
        var versions: [String: String]
    }

    var name: String
    var blocks: [InstructionBlock]
    var parts: [String: Part]
    var unreadable: [String]
    var frozen: [String: FrozenPart]
    var expected: String
}

/// The copy in the test bundle, made by `Tools/copy-render-fixtures.sh`.
private func bundledFixtures() throws -> Data {
    let bundle = Bundle(for: FixtureBundle.self)
    let url = try #require(bundle.url(forResource: "render_cases", withExtension: "json")
        ?? bundle.url(forResource: "render_cases", withExtension: "json", subdirectory: "RenderFixtures"))
    return try Data(contentsOf: url)
}

/// The instruction renderer gives the proxy's text for every shared fixture, byte for byte.
struct InstructionRendererTests {
    @Test func theBundledFixturesAreTheProxysFile() throws {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let proxy = try Data(contentsOf: repo.appendingPathComponent("genai-proxy-server/src/test/resources/render-fixtures/cases.json"))
        #expect(try bundledFixtures() == proxy, "Run IOS App/Tools/copy-render-fixtures.sh")
    }

    @Test func everyFixtureRendersItsExpectedBytes() throws {
        let cases = try JSONDecoder().decode([RenderCase].self, from: bundledFixtures())
        #expect(cases.count >= 15)
        for item in cases {
            let rendered = InstructionRenderer.render(item.blocks, frozen: item.frozen) { partId, version in
                if item.unreadable.contains(partId) { return nil }
                guard let part = item.parts[partId] else { return nil }
                return part.versions[String(version ?? part.latest)]
            }
            #expect(Array(rendered.utf8) == Array(item.expected.utf8), "\(item.name)")
        }
    }

    @Test func onlySpacesTabsCRAndLFAreTrimmed() {
        #expect(InstructionRenderer.trimSegment(" \t\r\n x \n") == "x")
        #expect(InstructionRenderer.trimSegment("\r\nLine.\r\n") == "Line.")
        #expect(InstructionRenderer.trimSegment("\u{00A0}x\u{2003}") == "\u{00A0}x\u{2003}")
        #expect(InstructionRenderer.trimSegment(" \r\n\t ").isEmpty)
    }

    @Test func aDraftPreviewUsesEachBoxsRenderedText() {
        let blocks: [InstructionBlock] = [.text("You are an analyst."), .part(partId: "PRT-1", version: nil), .newPart(name: "Tone", text: " Be kind. ")]
        let parts = [InstructionPartRef(partId: "PRT-1", name: "Citations", text: "Cite sources.\n")]
        #expect(InstructionRenderer.render(blocks, parts: parts) == "You are an analyst.\n\nCite sources.\n\nBe kind.")
    }
}

/// What the server's instruction and part answers decode to, and what the app sends.
struct InstructionPartModelTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private func object(_ value: some Encodable) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
    }

    @Test func aSnapshotStoredBeforeBlocksReadsAsOneTextBlock() throws {
        let old = try decode(InstructionSnapshot.self, #"{"name":"Helper","instruction":"Be brief."}"#)
        #expect(old == InstructionSnapshot(name: "Helper", blocks: [.text("Be brief.")]))
        let published = try decode(InstructionSnapshot.self, """
        {"name":"VC","instruction":"Rendered.","blocks":[{"type":"text","text":"Rendered."},{"type":"part","partId":"PRT-1","version":2}],
         "frozen":{"PRT-1":{"name":"Citations","version":2,"text":"Cite."}}}
        """)
        #expect(published.blocks == [.text("Rendered."), .part(partId: "PRT-1", version: 2)])
    }

    @Test func aDraftIsSentAsItsNameAndBlocks() throws {
        let draft = InstructionSnapshot(name: "VC", blocks: [.text("Intro."), .part(partId: "PRT-1", version: nil), .newPart(name: "Tone", text: "Kind.")])
        let json = try object(draft)
        #expect(Set(json.keys) == ["name", "blocks"])
        let blocks = try #require(json["blocks"] as? [[String: Any]])
        #expect(blocks[0]["type"] as? String == "text")
        #expect(blocks[1]["type"] as? String == "part")
        #expect(blocks[1]["partId"] as? String == "PRT-1")
        // `version: null` follows the latest, as the contract writes it.
        #expect(blocks[1].keys.contains("version") && blocks[1]["version"] is NSNull)
        #expect(blocks[2]["type"] as? String == "newpart")
        let back = try JSONDecoder().decode(InstructionSnapshot.self, from: JSONEncoder().encode(draft))
        #expect(back == draft)
    }

    @Test func anUnknownBlockTypeIsRefused() {
        #expect(throws: DecodingError.self) { try decode(InstructionBlock.self, #"{"type":"image","url":"x"}"#) }
    }

    @Test func theListsInstructionsDecodeWithAndWithoutBlocks() throws {
        let list = try decode(GetCustomerInstructionListResponse.self, """
        {"instructions":[
          {"id":"INS-new","version":0,"name":"Seed Pitch Reviewer","instruction":"You review decks.","role":"OWNER",
           "blocks":[{"type":"text","text":"You review decks."}],"parts":[],"draft":{"baseVersion":0,"updatedAt":"2026-12-22T10:00:00Z"},
           "usageCount":null,"lastUsedAt":null},
          {"id":"INS-vc","version":4,"name":"Early-Stage AI/Tech VC","instruction":"You are a VC.\\n\\nCite.","role":"OWNER","createdAt":"2026-11-30T09:04:00Z",
           "blocks":[{"type":"text","text":"You are a VC."},{"type":"part","partId":"PRT-cite","version":null}],
           "parts":[{"partId":"PRT-cite","name":"Citations","creatorName":"nkrt","visibility":"private","role":"OWNER","version":null,
                     "renderedVersion":4,"latestVersion":4,"unavailable":false,"text":"Cite."}],
           "draft":null,"usageCount":44,"lastUsedAt":"2026-11-30T09:04:00Z"},
          {"id":"INS-old","version":2,"name":"Helper","instruction":"Be brief.","role":"VIEW"}
        ]}
        """)
        let fresh = list.instructions[0], vc = list.instructions[1], old = list.instructions[2]
        #expect(fresh.version == 0 && fresh.draft?.baseVersion == 0)
        #expect(vc.content == [.text("You are a VC."), .part(partId: "PRT-cite", version: nil)])
        #expect(vc.part("PRT-cite")?.visibility == .private && vc.part("PRT-cite")?.latestVersion == 4)
        #expect(vc.usageCount == 44)
        #expect(old.blocks == nil && old.content == [.text("Be brief.")])
        #expect(vc.part("PRT-cite")?.deleted == nil, "a server that doesn't say leaves it unset")
        let gone = try decode(InstructionPartRef.self, #"{"partId":"PRT-x","name":"Tone","unavailable":true,"deleted":true,"text":"Be kind."}"#)
        #expect(gone.deleted == true && gone.creatorName == nil)
    }

    @Test func thePartsAnswersDecode() throws {
        let list = try decode(PartListResponse.self, """
        {"parts":[{"id":"PRT-1","version":3,"name":"Concise markdown answers","text":"Respond in markdown.","role":"VIEW",
                   "creatorId":"CU-maria","creatorName":"maria","visibility":"public","createdAt":"2026-11-01T00:00:00Z","updatedAt":"2026-11-12T00:00:00Z"},
                  {"id":"PRT-2","version":0,"name":"","text":"","role":"OWNER","creatorId":"CU-me","visibility":"private",
                   "draft":{"baseVersion":0,"updatedAt":"2026-12-22T10:00:00Z"}}],
         "nextCursor":"abc"}
        """)
        #expect(list.parts[0].visibility == .public && list.parts[0].creatorName == "maria")
        #expect(list.parts[1].version == 0 && list.parts[1].draft != nil)
        #expect(list.nextCursor == "abc")
        let followers = try decode(PartFollowersResponse.self, """
        {"followers":[{"instructionId":"INS-1","name":"VC","mode":"latest","pinnedVersion":null},
                      {"instructionId":"INS-2","name":"Trader","mode":"pinned","pinnedVersion":2}],
         "hidden":3,"failed":[{"instructionId":"INS-3","name":"Shared","code":"CONTENT_BLOCKED"}]}
        """)
        #expect(followers.followers.map(\.pinned) == [false, true])
        #expect(followers.hidden == 3 && followers.failed.first?.code == "CONTENT_BLOCKED")
        #expect(try decode(CreatedDraftResponse.self, #"{"id":"PRT-9"}"#).id == "PRT-9")
        let draft = try decode(DraftState<PartSnapshot>.self, """
        {"publishedVersion":5,"draft":{"baseVersion":4,"rev":2,"updatedAt":"2026-12-22T10:00:00Z"},"snapshot":{"name":"Citations","text":"Cite."},"rebaseable":true}
        """)
        #expect(draft.rebaseable == true && draft.snapshot == PartSnapshot(name: "Citations", text: "Cite."))
        let older = try decode(DraftState<InstructionSnapshot>.self, #"{"publishedVersion":3,"draft":null,"snapshot":null}"#)
        #expect(older.rebaseable == nil)
    }

    @Test func thePartRoutesAreTheContracts() throws {
        let base = AppConfig.backendBaseURL.absoluteString + "/api/v1"
        #expect(Endpoints.parts(scope: "mine", limit: 100).absoluteString == "\(base)/parts?scope=mine&limit=100")
        #expect(Endpoints.parts(scope: "library", cursor: "a b").absoluteString == "\(base)/parts?scope=library&cursor=a%20b")
        #expect(Endpoints.searchParts("cite or say", scope: "shared", limit: 8).absoluteString == "\(base)/parts/search?q=cite%20or%20say&scope=shared&limit=8")
        #expect(Endpoints.part("PRT-1").absoluteString == "\(base)/parts/PRT-1")
        #expect(Endpoints.partVersion("PRT-1", version: 2).absoluteString == "\(base)/parts/PRT-1/version?version=2")
        #expect(Endpoints.partFollowers("PRT-1").absoluteString == "\(base)/parts/PRT-1/followers")
        #expect(Endpoints.deletePart("PRT-1", freezeOwn: true).absoluteString == "\(base)/parts/PRT-1?freezeOwn=true")
        #expect(Endpoints.deletePart("PRT-1", freezeOwn: false).absoluteString == "\(base)/parts/PRT-1")
        #expect(Endpoints.partShare.absoluteString == "\(base)/parts/share")
        #expect(Endpoints.partUnshare("PRT-1", targetCustomerId: "PUBLIC").absoluteString == "\(base)/parts/share?partId=PRT-1&targetCustomerId=PUBLIC")
        #expect(Endpoints.partSharedUsers("PRT-1").absoluteString == "\(base)/parts/shared?partId=PRT-1")
        #expect(Endpoints.createPart.absoluteString == "\(base)/part")
        #expect(Endpoints.createPartDraft.absoluteString == "\(base)/part/draft")
        #expect(Endpoints.createInstructionDraft.absoluteString == "\(base)/instruction/draft")
        #expect(Endpoints.instructionTemplates.absoluteString == "\(base)/instructions/templates")
        #expect(Endpoints.instructionVersion("INS-1", version: 3).absoluteString == "\(base)/instruction/version?instructionId=INS-1&version=3")
        let create = try object(CreatePartRequest(name: "Citations", text: "Cite.", fromInstructionId: "INS-1"))
        #expect(create["name"] as? String == "Citations" && create["fromInstructionId"] as? String == "INS-1")
        let draft = try object(CreateInstructionDraftRequest(name: "VC", blocks: [.text("Intro.")]))
        #expect((draft["blocks"] as? [[String: Any]])?.first?["type"] as? String == "text")
        let commit = try object(CreateInstructionRequest(instruction: "", instructionName: "VC", existingInstructionId: "INS-1", blocks: [.part(partId: "PRT-1", version: 2)]))
        #expect((commit["blocks"] as? [[String: Any]])?.first?["version"] as? Int == 2)
    }
}

/// Labels and list handling that come with parts.
@MainActor
struct InstructionPartLabelTests {
    @Test func aReRenderNamesThePartAndWhoCommittedIt() {
        func title(_ reason: String, _ details: [String: String], author: String? = nil, authorId: String = "CU-me") -> String {
            VersionLabels.reason(
                VersionSummary(version: 5, authorId: authorId, authorName: author, reason: reason, details: details),
                type: "instructions",
                context: VersionLabels.ReasonContext(partName: { $0 == "PRT-cite" ? "Citations" : nil }, selfId: "CU-me")
            )
        }
        #expect(title("PART_UPDATED", ["partId": "PRT-cite", "from": "4", "to": "5"], author: "nkrt") == "Citations v5 · automatic")
        #expect(title("PART_UPDATED", ["partId": "PRT-cite", "to": "5"], author: "maria", authorId: "CU-maria") == "Citations v5 by maria · automatic")
        #expect(title("PART_UPDATED", ["partId": "PRT-gone", "to": "2"]) == "A part v2 · automatic")
        #expect(title("PART_REMOVED", ["partId": "PRT-cite"]) == "Citations became text · automatic")
    }

    @Test func aDraftBehindOnlyByReRendersIsNotStale() {
        #expect(VersionLabels.staleWarning(draftBase: 3, published: 5, rebaseable: true) == nil)
        #expect(VersionLabels.staleWarning(draftBase: 3, published: 5) != nil)
    }

    @Test func theStoreKeepsTheLatestOfEachInOrder() {
        let list = [
            InstructionResponse(id: "A", version: 1, name: "A", instruction: "a1"),
            InstructionResponse(id: "B", version: 2, name: "B", instruction: "b2"),
            InstructionResponse(id: "A", version: 3, name: "A", instruction: "a3"),
        ]
        #expect(AuthStore.latestOnly(list).map { "\($0.id)\($0.version)" } == ["A3", "B2"])
    }

    @Test func theServerCodesForPartsAreTranslated() {
        for code in ["PART_IN_USE", "PART_NOT_FOUND", "PART_VERSION_NOT_FOUND", "PART_DELETE_FORBIDDEN", "PART_SHARE_FORBIDDEN",
                     "PART_NAME_BLANK", "PART_NAME_TOO_LONG", "PART_TEXT_BLANK", "PART_TEXT_TOO_LONG", "PART_SCOPE_UNKNOWN",
                     "INSTRUCTION_HAS_PARTS", "INSTRUCTION_NEW_PART_EMPTY", "INSTRUCTION_PART_DUPLICATE"] {
            #expect(L("serverMessages.\(code)") != "serverMessages.\(code)", "\(code)")
        }
        let inUse = serverMessageText(ServerMessage(error: "x", code: "PART_IN_USE", params: ["names": "VC, Trader", "count": "2", "blocking": "1"]))
        #expect(inUse == "Instructions still use this part, so it can't be deleted: VC, Trader.")
    }
}
