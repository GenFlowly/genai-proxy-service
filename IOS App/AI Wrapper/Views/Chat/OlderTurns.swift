import SwiftUI
import UIKit

// MARK: - Position

/// Keeps the text being read where it is on the screen while the content above it changes height:
/// older turns come in, or their attachments do later. A scroll view keeps its distance from the
/// content's top, so without this everything in view would move by that much.
///
/// The place is a mark: the last turn or response that starts at or above the page's top edge.
/// Whatever moves the mark moves the page by as much, in the same frame: SwiftUI says where the
/// mark goes before it draws it there, so the page waits for the content's new size.
@MainActor
final class ReadingPlace {
    /// The scroll view's own offset is changed, not SwiftUI's scroll position: that one ends a
    /// drag or a flick.
    weak var scrollView: UIScrollView? {
        didSet {
            guard scrollView !== oldValue else { return }
            sizeObservation = scrollView?.observe(\.contentSize, options: [.old, .new]) { [weak self] _, change in
                MainActor.assumeIsolated {
                    if change.oldValue != change.newValue { self?.drawn() }
                }
            }
        }
    }
    /// Off until the chat has older pages: a chat loaded whole scrolls as it always has.
    var isHeld = false

    private var tops: [String: CGFloat] = [:]
    private var mark: String?
    private var pageTop: CGFloat = 0
    /// The content is being laid out again. Some marks still have their old place, so none is picked.
    private var isSettling = false
    private var sizeObservation: NSKeyValueObservation?
    /// How far the mark has moved in a layout that isn't drawn yet.
    private var due: CGFloat = 0
    /// The layout the marks are told of is drawn already.
    private var isDrawn = false
    /// The page is on its way to a turn. Moving the offset would end that scroll, so nothing is held.
    private var jump: Jump?
    private struct Jump {
        let id = UUID()
        let again: () -> Void
        /// Turns moved on the way, so the page can miss the one it goes to.
        var hasMoved: Bool
    }
    /// SwiftUI animates a scroll now. It can take longer than it was asked to.
    var isAnimating = false {
        didSet { if oldValue, !isAnimating, let jump { endJump(jump.id) } }
    }

    /// The page's top edge is `top` into the content.
    func scrolled(to top: CGFloat) {
        guard !isSettling else { return }
        pageTop = top
        mark = Self.mark(in: tops, at: top)
    }

    /// A turn or a response starts at `top` in the content now.
    func moved(_ id: String, to top: CGFloat) {
        let previous = tops.updateValue(top, forKey: id)
        settle()
        guard isHeld, let previous, abs(top - previous) > 0.01 else { return }
        jump?.hasMoved = true
        guard jump == nil, id == mark else { return }
        due += top - previous
        if isDrawn {
            holdPlace()
        } else {
            // A layout that keeps the content's size has nothing else to wait for.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                if self?.due != 0 { self?.drawn() }
            }
        }
    }

    private func drawn() {
        isDrawn = true
        if due != 0 { holdPlace() }
        isSettling = false
        settle()
    }

    private func holdPlace() {
        guard let scrollView else { return }
        let inset = scrollView.adjustedContentInset
        let offset = Self.offset(
            scrollView.contentOffset.y, before: pageTop - inset.top, movedBy: due,
            range: -inset.top...max(-inset.top, scrollView.contentSize.height + inset.bottom - scrollView.bounds.height),
            isMoving: scrollView.isTracking || scrollView.isDecelerating
        )
        due = 0
        pageTop = offset + inset.top
        scrollView.contentOffset.y = offset
    }

    /// The page sets off to a turn. `again` takes it there once more at the end if turns moved on
    /// the way: the scroll had aimed at the turn's old place.
    func startJump(again: @escaping () -> Void) -> UUID {
        let jump = Jump(again: again, hasMoved: due != 0)
        self.jump = jump
        due = 0
        return jump.id
    }

    /// Does nothing while SwiftUI still animates; the jump ends with that.
    func endJump(_ id: UUID) {
        guard let jump, jump.id == id, !isAnimating else { return }
        self.jump = nil
        settle()
        if jump.hasMoved { jump.again() }
    }

    /// A finger took the page over.
    func cancelJump() { jump = nil }

    /// Less than `distance` of the content is left above the page. Asked of the scroll view itself:
    /// what it reports arrives after a page of turns has already moved it.
    func isNearStart(within distance: CGFloat) -> Bool {
        guard let scrollView else { return true }
        return scrollView.contentOffset.y + due + scrollView.adjustedContentInset.top < distance
    }

    /// The marks of the turns still in the chat.
    func keep(_ ids: Set<String>) {
        tops = tops.filter { ids.contains($0.key) }
    }

    private func settle() {
        guard !isSettling else { return }
        isSettling = true
        DispatchQueue.main.async { [weak self] in
            // While the mark's move is due, `drawn` settles.
            guard let self, due == 0 else { return }
            isSettling = false
            isDrawn = false
            if let scrollView { pageTop = scrollView.contentOffset.y + scrollView.adjustedContentInset.top }
            mark = Self.mark(in: tops, at: pageTop)
        }
    }

    /// The last mark at or above the page's top edge, or the first of all when the page starts above it.
    static func mark(in tops: [String: CGFloat], at pageTop: CGFloat) -> String? {
        let above = tops.filter { $0.value <= pageTop + 0.5 }.max { ($0.value, $0.key) < ($1.value, $1.key) }
        return (above ?? tops.min { ($0.value, $0.key) < ($1.value, $1.key) })?.key
    }

    /// Where the offset goes when the mark moved by `distance`. While a finger or a flick moves the
    /// page, the scroll view keeps it in `range` itself. At rest it doesn't, and an offset from
    /// `before` the layout that no longer fits (the device was turned) has been cut already.
    static func offset(_ offset: CGFloat, before: CGFloat, movedBy distance: CGFloat, range: ClosedRange<CGFloat>, isMoving: Bool) -> CGFloat {
        guard !isMoving else { return offset + distance }
        return max(range.lowerBound, (before > range.upperBound ? before : offset) + distance)
    }
}

/// Finds the scroll view this is laid out in.
struct ScrollViewReporter: UIViewRepresentable {
    let onFound: (UIScrollView) -> Void

    func makeUIView(context: Context) -> Probe {
        let probe = Probe()
        probe.isUserInteractionEnabled = false
        probe.onFound = onFound
        return probe
    }

    func updateUIView(_ probe: Probe, context: Context) { probe.onFound = onFound }

    final class Probe: UIView {
        var onFound: ((UIScrollView) -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil else { return }
            var view = superview
            while let current = view, !(current is UIScrollView) { view = current.superview }
            if let found = view as? UIScrollView { onFound?(found) }
        }
    }
}

/// The chat on screen and its answered turns, in order.
struct ChatLanding: Equatable {
    let chat: UUID
    let load: UUID
    let ids: [String]

    /// The turns the view hasn't gone to yet. Those before one it has been to are older ones that
    /// came in later: they never move the view.
    func fresh(seen: Set<String>) -> [String] {
        guard let last = ids.lastIndex(where: seen.contains) else { return ids }
        return Array(ids[(last + 1)...])
    }
}

// MARK: - Loader

/// Above the first loaded turn while there are older ones.
struct OlderTurnsLoader: View {
    @EnvironmentObject private var conversation: ConversationStore

    var body: some View {
        ZStack {
            switch conversation.olderState {
            case .idle: Color.clear
            case .loading: ProgressView().controlSize(.small).accessibilityLabel(L("conversation.olderTurns.loading"))
            case .failed:
                if let refusal = conversation.olderRefusal {
                    Text(refusal)
                        .webText(13)
                        .foregroundStyle(AppTheme.textMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 12)
                } else {
                    OlderTurnsRetry { await conversation.loadOlderTurns(retrying: true) }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 56)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("older-turns-loader")
    }
}

struct OlderTurnsRetry: View {
    let action: () async -> Void

    var body: some View {
        HStack(spacing: 10) {
            Text(L("conversation.olderTurns.failed")).webText(13).foregroundStyle(AppTheme.textMuted)
            PillButton(label: L("conversation.openFailure.retry"), style: .secondary, size: .sm) { Task { await action() } }
                .accessibilityIdentifier("older-turns-retry")
        }
        .padding(.horizontal, 12)
    }
}

/// Under the header while the chat loads back to a cited reply.
struct OlderTurnsPill: View {
    var body: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(L("conversation.olderTurns.loading")).webText(13).foregroundStyle(AppTheme.textPrimary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(AppTheme.surface)
        .clipShape(Capsule())
        .overlay(Capsule().strokeBorder(AppTheme.border, lineWidth: 1))
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("older-turns-pill")
    }
}

// MARK: - Failed opening

/// A chat that couldn't be opened, in place of itself.
struct ChatOpenFailureView: View {
    @EnvironmentObject private var conversation: ConversationStore
    let failure: ConversationStore.OpenFailure
    @State private var isRetrying = false

    var body: some View {
        VStack(spacing: 12) {
            Text(L("conversation.openFailure.title")).webText(16, 600).foregroundStyle(AppTheme.textPrimary)
            if let reason = failure.reason {
                Text(reason)
                    .webText(14, lineHeight: 21)
                    .foregroundStyle(AppTheme.textMuted)
                    .multilineTextAlignment(.center)
            }
            PillButton(label: L("conversation.openFailure.retry"), style: .secondary, disabled: isRetrying) {
                isRetrying = true
                Task {
                    await conversation.retryOpen()
                    isRetrying = false
                }
            }
            .accessibilityIdentifier("chat-open-retry")
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-open-failure")
    }
}
