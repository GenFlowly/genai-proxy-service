import Testing
import Foundation
import Observation
import SwiftUI
import UIKit
@testable import AI_Wrapper

/// A text-size change reaches every font in place: no screen is rebuilt for it, so open panels,
/// scroll positions and unsent text stay as they were (UA-297). Each test sizes text with its own
/// `TextScale`, so the tests beside it keep theirs.
struct TextScaleTests {
    private final class Flag: @unchecked Sendable {
        var raised = false
    }

    @Test func fontsFollowTheTextSize() {
        let scale = TextScale(factor: 1)
        DSFont.$textScale.withValue(scale) {
            #expect(DSFont.ui(16).pointSize == 16)
            scale.update(for: .accessibility1)
            #expect(scale.factor > 1)
            #expect(abs(DSFont.ui(16).pointSize - 16 * scale.factor) < 0.001)
            #expect(abs(DSFont.uiArial(14.4).pointSize - 14.4 * scale.factor) < 0.001, "CSS sizes survive the scale")
            #expect(abs(DSFont.scaledSize(28) - 28 * scale.factor) < 0.001)
        }
    }

    /// A view's body that builds a font is redrawn by a size change, the way SwiftUI tracks what
    /// a body read.
    @Test func buildingAFontWatchesTheTextSize() {
        let scale = TextScale(factor: TextScale.factor(for: .large))
        let redrawn = Flag()
        DSFont.$textScale.withValue(scale) {
            withObservationTracking {
                _ = DSFont.serif(17, weight: 500)
            } onChange: {
                redrawn.raised = true
            }
        }
        scale.update(for: .large)
        #expect(!redrawn.raised, "the same size again redraws nothing")
        scale.update(for: .xxLarge)
        #expect(redrawn.raised)
    }

    @Test func aReplyIsParsedAgainAtTheNewSize() throws {
        func firstFont(_ factor: CGFloat) throws -> UIFont {
            try DSFont.$textScale.withValue(TextScale(factor: factor)) {
                try MarkdownParser.withOwnCache {
                    let segments = MarkdownParser.segments(for: "Hello there", options: MarkdownParser.Options(turnTextSize: 16, reader: true))
                    guard case .text(_, let text, _, _)? = segments.first else { throw CancellationError() }
                    return try #require(text.attribute(.font, at: 0, effectiveRange: nil) as? UIFont)
                }
            }
        }
        let regular = try firstFont(1)
        let larger = try firstFont(1.25)
        #expect(abs(larger.pointSize - regular.pointSize * 1.25) < 0.001)
    }

    /// Rebuilding a screen for a size change threw away its state; text now follows in place.
    @Test func noScreenIsRebuiltForATextSizeChange() throws {
        let sources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("AI Wrapper")
        let files = try #require(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil))
            .compactMap { $0 as? URL }
            .filter { $0.pathExtension == "swift" }
        #expect(files.count > 10)
        for file in files {
            let code = try String(contentsOf: file, encoding: .utf8)
            #expect(!code.contains(".id(dynamicTypeSize)"), "\(file.lastPathComponent)")
        }
    }
}
