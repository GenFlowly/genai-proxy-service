import Testing
import Foundation
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// UA-372: a reply's sources hold every kind — a web page, a knowledge-base hit (note, past
/// conversation, email), an attachment, the model's own knowledge. Each row and chip shows the
/// title (or what it is, when untitled) and opens what it can: a page, or the conversation at the
/// cited reply. A source without a page never becomes a link that goes nowhere.
@MainActor
struct SourceLinksTests {
    private static let listJSON = #"""
    [{"index":1,"title":"Lisbon guide","url":"https://lisbon.example/spring","origin":"web"},
     {"index":2,"title":"Trip plan","url":"","origin":"knowledge","ref":{"type":"note","key":"note-1"}},
     {"index":3,"title":"","url":"","origin":"knowledge","ref":{"type":"conversation","key":"conv-9","messageId":"msg-4"}},
     {"index":4,"title":"Invoice March","url":"","origin":"knowledge","ref":{"type":"email","key":"<a@mail>"}},
     {"index":5,"title":"Booking.pdf","url":"","origin":"attachment","ref":{"type":"attachment","key":"att-1","page":3}},
     {"index":6,"title":"Steves, Portugal, 2019","url":"","origin":"training"},
     {"index":7,"title":"Odd","url":"","origin":"knowledge","ref":{"type":7}}]
    """#

    private func parsed() throws -> [WebSource] {
        let json = try #require(JSONValue.parse(Data(Self.listJSON.utf8)))
        return try #require(json.array).compactMap(WebSource.init(json:))
    }

    @Test func theConversationApiAndTheStreamReadTheSameRefs() throws {
        let fromApi = try parsed()
        // The live `ws` frame decodes with a plain JSONDecoder; one odd ref never costs the list.
        let fromStream = try JSONDecoder().decode([WebSource].self, from: Data(Self.listJSON.utf8))
        #expect(fromApi.count == 7)
        #expect(fromStream.map(\.index) == fromApi.map(\.index))
        #expect(fromApi[1].ref == SourceRef(type: "note", key: "note-1"))
        #expect(fromStream[2].ref == SourceRef(type: "conversation", key: "conv-9", messageId: "msg-4"))
        #expect(fromApi[4].ref?.page == 3)
        #expect(fromApi[6].ref == nil)
        #expect(fromStream[6].ref?.key == "")
    }

    @Test func eachKindOpensWhatItCan() throws {
        let sources = try parsed()
        #expect(sources[0].destination == .page(URL(string: "https://lisbon.example/spring")!))
        #expect(sources[1].destination == nil)   // no note page in the app
        #expect(sources[2].destination == .conversation(id: "conv-9", messageId: "msg-4"))
        #expect(sources[3].destination == nil)   // email shows without a link
        #expect(sources[4].destination == nil)
        #expect(sources[5].destination == nil)
        #expect(sources[6].destination == nil)
        #expect(WebSource(index: 8, title: "No page", url: "").destination == nil)
        #expect(WebSource(index: 9, title: "Bad", url: "not a url").destination == nil)
        #expect(WebSource(index: 10, title: "Script", url: "javascript:alert(1)").destination == nil)
    }

    @Test func eachKindIsNamedByItsTitleOrWhatItIs() throws {
        let sources = try parsed()
        #expect(sources[0].displayTitle == "Lisbon guide")
        #expect(sources[0].kindLabel == nil)
        #expect(sources[1].kindLabel == "Note")
        #expect(sources[2].displayTitle == "Past conversation")
        #expect(sources[3].kindLabel == "Email")
        #expect(sources[4].kindLabel == "Attachment")
        #expect(sources[5].kindLabel == "From training knowledge")
        #expect(sources[6].kindLabel == "Knowledge base")
        #expect(WebSource(index: 1, title: "", url: "https://x.example/a").displayTitle == "https://x.example/a")
    }

    @Test func aSourceWithNowhereToOpenIsItsTitleAndWhatItIs() throws {
        let sources = try parsed()
        #expect(SourcesSection.reference(sources[1]).attributed.string == "Trip plan".webHyphenBreakable + " (note)")
        #expect(SourcesSection.reference(sources[3]).attributed.string == "Invoice March".webHyphenBreakable + " (email)")
        let untitled = WebSource(index: 2, title: "", url: "", origin: "knowledge", ref: SourceRef(type: "note", key: "n"))
        #expect(SourcesSection.reference(untitled).attributed.string == "Note")
    }

    @Test func knowledgeSourcesAreChipsLikeAnyOther() throws {
        let sources = try parsed()
        #expect(CitationText.linkify("Planned [2], discussed [3].", sources: sources)
                == "Planned [[2]](cite://2), discussed [[3]](cite://3).")
    }

    @Test func theThinkingPanelNamesAndOpensThemTheSameWay() throws {
        let json = try #require(JSONValue.parse(Data(Self.listJSON.utf8)))
        let sources = try #require(json.array).compactMap(ActivitySource.init(json:))
        #expect(sources[2].destination == .conversation(id: "conv-9", messageId: "msg-4"))
        #expect(sources[1].destination == nil)
        #expect(sources[1].kindIcon == "document-text")
        #expect(sources[2].kindIcon == "chat-bubble")
        #expect(sources[0].kindIcon == nil)
        let chip = ActivitySourceView(source: sources[1], domain: activityDomain(sources[1].url), cited: true, stepId: "t1", callSeq: 1)
        #expect(chip.answerChipLabel == "[2] Trip plan")
        let page = ActivitySourceView(source: sources[0], domain: activityDomain(sources[0].url), cited: true, stepId: "t1", callSeq: 1)
        #expect(page.answerChipLabel == "[1] lisbon.example")
        let cited = try parsed()[2]
        #expect(ActivitySource(cited).ref == SourceRef(type: "conversation", key: "conv-9", messageId: "msg-4"))
    }

    @Test func aConversationSourceOpensTheConversationAtTheCitedReply() {
        var opened: [(String, String?)] = []
        let previous = SourceOpener.shared.openConversation
        SourceOpener.shared.openConversation = { opened.append(($0, $1)) }
        defer { SourceOpener.shared.openConversation = previous }

        SourceOpener.shared.open(.conversation(id: "conv-9", messageId: "msg-4"))

        #expect(opened.count == 1)
        #expect(opened.first?.0 == "conv-9")
        #expect(opened.first?.1 == "msg-4")
    }

    @Test func theCitedReplyIsShownOnceItsTurnIsOnScreen() async {
        let store = ConversationStore()
        await store.openConversation("conv-9", revealing: "msg-4")
        #expect(store.revealMessageId == "msg-4")
        #expect(store.blockId(holding: "msg-4") == nil)
        store.blocks = [
            ConversationBlock(conversationBlockId: "b1", prompt: "Q1", responseMessages: [Message(aiVendor: .openai, text: "a", messageId: "msg-1")], isLoading: false, status: .resolved),
            ConversationBlock(conversationBlockId: "b2", prompt: "Q2", responseMessages: [Message(aiVendor: .openai, text: "b", messageId: "msg-4")], isLoading: false, status: .resolved),
        ]
        #expect(store.blockId(holding: "msg-4") == "b2")
    }
}
