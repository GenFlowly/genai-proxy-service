import SwiftUI

/// The agent's activity for one response (ActivityPanel.tsx): what it thought, what it ran
/// and why, what came back, how long each step took, and which sources the answer rests
/// on. Open while the agent thinks, folded to one summary line once the answer streams (the
/// log says so, never the answer text, so a tool-call preamble can't fold it) or the turn ends.
/// Two views of the same turn: Story, the agent's steps, and Evidence, every source grouped by
/// the step that found it.
struct ActivityPanel: View {
    let events: [ActivityEvent]
    let isLive: Bool
    var citedSources: [WebSource]?
    var stopReason: String?
    /// The server's clock for the turn when this client joined its run: after a reconnect
    /// the newest event can be long past, and the clock must not restart from it.
    var clock: RunClock?
    /// Fetches the steps' whole prompts and responses, kept with the message for its author.
    /// Called once, the first time someone opens a step or its text.
    var loadStepTexts: (() async -> StepTextsById?)?
    /// Told when the agent starts or stops thinking, and on appearing while it thinks.
    var onThinkingChange: ((Bool) -> Void)?

    @State private var open: Bool
    @State private var mode: Mode = .story
    @State private var filter: EvidenceFilter?
    @State private var focusedBeat: String?
    @State private var focusedStep: String?
    @State private var texts: StepTextsById?
    @State private var textsLoading = false
    @State private var textsAsked = false
    @State private var reader: ReaderTarget?
    /// The newest event's `at` and when it arrived, so the live clock runs on the
    /// server's timeline and never behind the events it shows.
    @State private var anchor = TurnClock.Anchor(at: 0, date: Date())
    /// Ticks while live, then holds where it stood when the reply stopped.
    @State private var turnClock = TurnClock()
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    enum Mode { case story, evidence }

    private struct ReaderTarget: Identifiable {
        var rowIndex: Int
        var part: ReaderPart
        var id: String { "\(rowIndex)-\(part.rawValue)" }
    }

    init(events: [ActivityEvent], isLive: Bool, citedSources: [WebSource]? = nil, stopReason: String? = nil,
         clock: RunClock? = nil, loadStepTexts: (() async -> StepTextsById?)? = nil,
         onThinkingChange: ((Bool) -> Void)? = nil) {
        self.events = events
        self.isLive = isLive
        self.citedSources = citedSources
        self.stopReason = stopReason
        self.clock = clock
        self.loadStepTexts = loadStepTexts
        self.onThinkingChange = onThinkingChange
        _open = State(initialValue: isLive)
        #if DEBUG
        // Headless capture: open every panel on a view via `-activityPanel story|evidence`, and
        // the reader on a step with `-activityReader <row>:prompt|response`.
        switch UserDefaults.standard.string(forKey: "activityPanel") {
        case "story": _open = State(initialValue: true)
        case "evidence":
            _open = State(initialValue: true)
            _mode = State(initialValue: .evidence)
        default: break
        }
        if let target = UserDefaults.standard.string(forKey: "activityReader")?.split(separator: ":"),
           target.count == 2, let row = Int(target[0]), let part = ReaderPart(rawValue: String(target[1])) {
            _reader = State(initialValue: ReaderTarget(rowIndex: row, part: part))
        }
        #endif
    }

    private var lastAt: Int { events.compactMap(\.at).max() ?? 0 }

    /// Whichever is later now: the newest event, or the server's clock for the turn.
    private func freshAnchor(_ date: Date = Date()) -> TurnClock.Anchor {
        TurnClock.Anchor(at: max(lastAt, clock?.now(date) ?? 0), date: date)
    }

    private func reduce(now: Int?) -> ActivityView {
        reduceActivity(events, isLive: isLive, nowMs: now, stopReason: stopReason,
                       citedFallback: citedSources?.map(\.index),
                       knowledgeSources: citedSources?.filter(\.isTraining))
    }

    var body: some View {
        Group {
            // The clock stands still while the run waits on the person: that wait isn't the
            // agent's time.
            if isLive, !isWaitingOnPerson(events) {
                SwiftUI.TimelineView(.periodic(from: .now, by: 0.25)) { context in
                    content(now: turnClock.reading(events, isLive: true, anchor: anchor, at: context.date))
                }
            } else {
                content(now: turnClock.reading(events, isLive: isLive, anchor: anchor, at: Date()))
            }
        }
        .onAppear {
            anchor = freshAnchor()
            #if DEBUG
            if reader != nil { needTexts() }
            #endif
        }
        .onChange(of: lastAt) { _, _ in anchor = freshAnchor() }
        .onChange(of: clock) { _, _ in anchor = freshAnchor() }
        .onChange(of: isLive) { wasLive, live in
            if !live && wasLive {
                open = false
                onThinkingChange?(false)
            }
        }
        .sheet(item: $reader) { target in
            let now = turnClock.held(events)
            let view = reduce(now: now)
            let rows = thinkingRun(events, view: view, isLive: isLive, nowMs: now, stopReason: stopReason).rows
            if !rows.isEmpty {
                StepReaderSheet(rows: rows, texts: texts, loading: textsLoading,
                                rowIndex: min(target.rowIndex, rows.count - 1), part: target.part) { reader = nil }
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
                    .presentationBackground(AppTheme.background)
            }
        }
    }

    /// The whole texts, asked for once: when a step first opens, only after the reply finished.
    private func needTexts() {
        guard let loadStepTexts, !textsAsked, !isLive else { return }
        textsAsked = true
        textsLoading = true
        Task {
            let found = await loadStepTexts()
            texts = found ?? [:]
            textsLoading = false
        }
    }

    @ViewBuilder private func content(now: Int?) -> some View {
        let view = reduce(now: now)
        let run = thinkingRun(events, view: view, isLive: isLive, nowMs: now, stopReason: stopReason)
        let thinking = view.status == .live && !view.answering
        if !(view.isEmpty && !isLive) {
            VStack(alignment: .leading, spacing: 12) {
                ActivityHeader(view: view, run: run, open: open) { open.toggle() }
                if open {
                    if view.hasReceipt { ActivityReceipt(view: view, run: run) }
                    if !view.isEmpty {
                        tabs(view, steps: run.rows.count)
                        switch mode {
                        case .story:
                            ThinkingStory(
                                run: run, view: view, texts: texts,
                                onNeedTexts: loadStepTexts == nil ? nil : { needTexts() },
                                onOpenReader: { index, part in reader = ReaderTarget(rowIndex: index, part: part) },
                                onShowEvidence: { stepId in
                                    filter = .all
                                    jump(to: .evidence, beat: nil, step: stepId)
                                },
                                focusedStepId: focusedBeat
                            )
                        case .evidence:
                            ActivityEvidence(view: view, run: run, filter: filter ?? defaultFilter(view),
                                             focusedStep: focusedStep,
                                             onFilter: { filter = $0 },
                                             onShowInStory: { beatId in
                                                 let row = run.rows.first { row in
                                                     row.rounds.contains { $0.stepId == beatId || $0.calls.contains { $0.stepId == beatId } }
                                                 }
                                                 jump(to: .story, beat: row?.rounds[0].stepId ?? beatId, step: nil)
                                             })
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L("conversation.activity.panelLabel"))
            .accessibilityIdentifier("activity-panel")
            .onChange(of: thinking, initial: true) { was, thinking in
                guard isLive else { return }
                open = thinking
                if thinking || was { onThinkingChange?(thinking) }
            }
        }
    }

    private func defaultFilter(_ view: ActivityView) -> EvidenceFilter {
        (view.sourcesCited ?? 0) > 0 ? .cited : .all
    }

    private func jump(to target: Mode, beat: String?, step: String?) {
        mode = target
        focusedBeat = beat
        focusedStep = step
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) {
            focusedBeat = nil
            focusedStep = nil
        }
    }

    /// At the accessibility sizes the two tabs go one above the other: side by side, a tab's name
    /// and count don't fit.
    private func tabs(_ view: ActivityView, steps: Int) -> some View {
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 3)) : AnyLayout(HStackLayout(spacing: 3))
        return layout {
            tab(L("conversation.activity.view.story"), count: steps, selected: mode == .story) { mode = .story }
                .accessibilityIdentifier("activity-tab-story")
            tab(L("conversation.activity.view.evidence"), count: view.sourcesFound, selected: mode == .evidence) { mode = .evidence }
                .accessibilityIdentifier("activity-tab-evidence")
        }
        .padding(3)
        .background(AppTheme.surfaceInset)
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func tab(_ title: String, count: Int, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(title).webText(13, lineHeight: 18.85)
                    .foregroundStyle(selected ? AppTheme.textPrimary : AppTheme.textPrimary)
                CountBadge(count: count)
            }
            .frame(maxWidth: .infinity, minHeight: 30)
            .background(selected ? AppTheme.primarySubtle : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(selected ? AppTheme.primary : Color.clear, lineWidth: 1))
            .contentShape(.accessibility, RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
    }
}

/// The panel's clock (the library's useTurnClock): milliseconds since the turn started on the
/// server's clock, ticking while live, then held where it stood when the reply stopped being live.
/// A reply stopped while a model thinks or writes got no timed event for a while, so its last
/// event's time would read short. The held time is kept per log, so a panel shown again for the
/// same log still knows when the reply stopped; a new log, such as the saved copy, has its own end.
@MainActor
final class TurnClock {
    /// The newest event's `at` and when it arrived.
    struct Anchor: Equatable {
        var at: Int
        var date: Date
    }

    /// Logs whose reply stopped while a panel showed them, newest last.
    private static var stops: [(log: [ActivityEvent], ms: Int)] = []
    private static let kept = 16

    private var sawLive = false
    private var stopped: (log: [ActivityEvent], ms: Int)?

    /// Where the clock stands: now while live, then where it stood when the reply stopped; nil for a
    /// log no panel saw stop.
    func reading(_ events: [ActivityEvent], isLive: Bool, anchor: Anchor, at date: Date) -> Int? {
        // It stands still while the run waits on the person. On Stop the reply is no longer live,
        // so the pause is judged from the log alone: otherwise the held time would count the wait.
        let now = isWaitingOnPerson(events)
            ? (events.compactMap(\.at).max() ?? 0)
            : anchor.at + Int((date.timeIntervalSince(anchor.date) * 1000).rounded())
        if isLive {
            sawLive = true
            return now
        }
        if sawLive {
            sawLive = false
            stopped = (events, now)
            Self.remember(events, now)
        }
        return held(events)
    }

    /// Where the clock stood when this log's reply stopped. Events that reached this panel's log
    /// after the stop keep it; another log doesn't.
    func held(_ events: [ActivityEvent]) -> Int? {
        if let stopped, events.count >= stopped.log.count, events.starts(with: stopped.log) { return stopped.ms }
        return Self.stops.last { $0.log == events }?.ms
    }

    private static func remember(_ log: [ActivityEvent], _ ms: Int) {
        guard !log.isEmpty else { return }
        stops.removeAll { $0.log == log }
        stops.append((log, ms))
        if stops.count > kept { stops.removeFirst(stops.count - kept) }
    }
}

private struct CountBadge: View {
    let count: Int

    var body: some View {
        Text("\(count)")
            .webText(11, lineHeight: 15.95)
            .monospacedDigit()
            .foregroundStyle(AppTheme.textMuted)
            .padding(.horizontal, 6)
            .background(AppTheme.surfaceInset)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .contentShape(.accessibility, RoundedRectangle(cornerRadius: 8))
            .accessibilityIdentifier("activity-tab-count")
    }
}

// MARK: - Header

private struct ActivityHeader: View {
    let view: ActivityView
    let run: ThinkingRun
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        let header = ActivityFormat.header(view)
        let parts = (title: header.title, summary: ActivityFormat.stepsSummary(view, run: run, parts: header.summary))
        Button(action: toggle) {
            HStack(alignment: .top, spacing: 8) {
                // The mark follows the text size, as the line beside it does.
                switch view.status {
                case .live:
                    PulseDot(size: DSFont.scaledSize(8), color: AppTheme.primary).padding(.top, DSFont.scaledSize(6))
                case .done:
                    CheckMark(size: DSFont.scaledSize(14), lineWidth: 3).foregroundStyle(AppTheme.success).padding(.top, DSFont.scaledSize(3))
                default:
                    EmptyView()
                }
                parts.summary.reduce(Text(parts.title).font(DSFont.roboto(14, 500)).foregroundColor(AppTheme.textPrimary)) { text, part in
                    text + Text(" · \(part)").font(DSFont.roboto(14)).foregroundColor(AppTheme.textMuted)
                }
                .webText(14, lineHeight: 20.3)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                Chevron(expanded: open).padding(.top, 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L(open ? "conversation.activity.header.hide" : "conversation.activity.header.show"))
        .accessibilityValue(([parts.title] + parts.summary).joined(separator: ", "))
        .accessibilityIdentifier("activity-header")
    }
}

/// lucide `check`, drawn: the web panel's done mark. `lineWidth` is lucide's `strokeWidth`, in the
/// icon's 24-unit grid, so the stroke scales with `size` as lucide's does without `absoluteStrokeWidth`.
struct CheckMark: View {
    var size: CGFloat = 14
    var lineWidth: CGFloat = 2

    /// The drawn stroke in points: `lineWidth` scaled from the 24-unit grid to `size`.
    static func strokeWidth(size: CGFloat, lineWidth: CGFloat) -> CGFloat { lineWidth * size / 24 }

    var body: some View {
        Path { path in
            path.move(to: CGPoint(x: 20, y: 6))
            path.addLine(to: CGPoint(x: 9, y: 17))
            path.addLine(to: CGPoint(x: 4, y: 12))
        }
        .applying(CGAffineTransform(scaleX: size / 24, y: size / 24))
        .stroke(style: StrokeStyle(lineWidth: Self.strokeWidth(size: size, lineWidth: lineWidth),
                                   lineCap: .round, lineJoin: .round))
        .frame(width: size, height: size)
    }
}

// MARK: - Receipt

private struct ActivityReceipt: View {
    let view: ActivityView
    let run: ThinkingRun
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let tiles = ActivityFormat.receiptTiles(view)
            // At the accessibility sizes one tile a row: two to a row, a label such as SEARCHES
            // breaks inside the word.
            let row = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: ActivityTile.gridGap)) : AnyLayout(HStackLayout(spacing: ActivityTile.gridGap))
            VStack(spacing: ActivityTile.gridGap) {
                ForEach([0, 2], id: \.self) { first in
                    row {
                        ForEach(tiles[first..<first + 2], id: \.id) { tile in
                            ActivityTile(label: tile.label, value: tile.value, sub: tile.sub, identifier: tile.id)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            let total = view.phases.reduce(0) { $0 + $1.ms }
            if let timeline = run.timeline {
                ActivityTimelineView(timeline: timeline)
            } else if total > 0 {
                PhaseBar(phases: view.phases, total: total)
                    .accessibilityHidden(true)
                PhaseLegend(view: view)
                    .accessibilityLabel(L("conversation.activity.phase.barLabel", ["parts": view.phases.map {
                        "\(ActivityFormat.phaseLabel($0.id, view: view)) \(ActivityFormat.duration($0.ms))"
                    }.joined(separator: ", ")]))
            }
        }
        .accessibilityIdentifier("activity-receipt")
    }
}

/// StatTile as the web computes it in the panel: StatTile's own rule wins over the panel's `.tile`,
/// so a white card (the surface) with a 1pt border and 12/14 padding. Label and sub take the
/// panel's line height (1.45). Two to a row, 12 apart (the receipt's `Grid gap="sm"`).
struct ActivityTile: View {
    let label: String
    let value: String
    let sub: String?
    let identifier: String

    static let gridGap: CGFloat = 12
    static let padding = EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14)
    static let borderWidth: CGFloat = 1
    static let cornerRadius: CGFloat = 8
    static let fill = AppTheme.surface
    static let labelLineHeight: CGFloat = 11 * 1.45
    static let subLineHeight: CGFloat = 12 * 1.45

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            // Letter spacing as tracking: the same spacing drawn the same, and Apple's audit
            // reports the label with kerning as clipped text.
            Text(label.uppercased())
                .webText(11, 600, lineHeight: Self.labelLineHeight)
                .tracking(0.66)
                .foregroundStyle(AppTheme.textMuted)
                .webTextAccessibilityFrame()
                .webLineLimit(1)
            Text(value)
                .webText(20, 500, lineHeight: 25)
                .monospacedDigit()
                .foregroundStyle(AppTheme.textPrimary)
                .webTextAccessibilityFrame()
                .webLineLimit(1)
            if let sub {
                Text(sub).webText(12, lineHeight: Self.subLineHeight).foregroundStyle(AppTheme.textMuted)
                    .webTextAccessibilityFrame()
            }
        }
        .padding(Self.padding)
        // A CSS border sits inside the box, outside the padding.
        .padding(Self.borderWidth)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Self.fill)
        .clipShape(RoundedRectangle(cornerRadius: Self.cornerRadius))
        .overlay(RoundedRectangle(cornerRadius: Self.cornerRadius).strokeBorder(AppTheme.border, lineWidth: Self.borderWidth))
        .contentShape(.accessibility, RoundedRectangle(cornerRadius: Self.cornerRadius))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }
}

private struct PhaseBar: View {
    let phases: [ActivityPhase]
    let total: Int

    var body: some View {
        GeometryReader { geo in
            let gaps = CGFloat(max(0, phases.count - 1)) * 2
            HStack(spacing: 2) {
                ForEach(phases, id: \.id) { phase in
                    PhaseSegment(color: AppTheme.activityPhase(phase.id), running: phase.running)
                        .frame(width: max(3, (geo.size.width - gaps) * CGFloat(phase.ms) / CGFloat(total)))
                }
            }
        }
        .frame(height: 10)
    }
}

private struct PhaseSegment: View {
    let color: Color
    let running: Bool
    @State private var dim = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RoundedRectangle(cornerRadius: 3)
            .fill(color)
            .opacity(running && dim ? 0.45 : 1)
            .onAppear {
                guard running, Pulse.mayRun(reduceMotion: reduceMotion) else { return }
                withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) { dim = true }
            }
    }
}

private struct PhaseLegend: View {
    let view: ActivityView

    var body: some View {
        FlowLayout(spacing: 14, lineSpacing: 4) {
            ForEach(view.phases, id: \.id) { phase in
                HStack(spacing: 5) {
                    RoundedRectangle(cornerRadius: 2).fill(AppTheme.activityPhase(phase.id)).frame(width: 8, height: 8)
                    Text(ActivityFormat.phaseLabel(phase.id, view: view)).foregroundStyle(AppTheme.textMuted)
                    Text(ActivityFormat.duration(phase.ms) + (phase.running ? "…" : ""))
                        .monospacedDigit()
                        .foregroundStyle(AppTheme.textPrimary)
                }
                .webText(11, lineHeight: 15.95)
            }
        }
        .accessibilityElement(children: .ignore)
    }
}

extension ActivitySourceView {
    /// A page shows its site; a source without a site (training knowledge, a note, a past
    /// conversation) shows its title, or what it is when untitled.
    var answerChipLabel: String {
        guard source.kindLabel != nil else { return "[\(source.index)] \(domain)" }
        return "[\(source.index)] \(source.displayTitle)"
    }
}

struct MemoryTexts: View {
    let core: [String]
    let recalled: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            group(L("conversation.activity.evidence.recalledLabel"), recalled)
            group(L("conversation.activity.evidence.coreLabel"), core)
        }
        .accessibilityIdentifier("activity-memory-texts")
    }

    @ViewBuilder private func group(_ label: String, _ items: [String]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).webText(11, lineHeight: 15.95).foregroundStyle(AppTheme.textMuted)
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("•").webText(13)
                        Text(item).webText(13, lineHeight: 18.85)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .foregroundStyle(AppTheme.textPrimary)
                    .padding(.leading, 6)
                }
            }
        }
    }
}

// MARK: - Sources

/// The site's own icon, or its first letter when there is none or it fails to load.
struct SiteIcon: View {
    let url: String
    let favicon: String?
    var size: CGFloat = 16
    /// A source cited from the model's own knowledge has no site and shows the thinking icon.
    var training = false
    /// A source without a site (a note, a past conversation) shows the icon of what it is.
    var kindIcon: String?

    /// The icon follows the text size, as the source's name beside it does, and its monogram fits it.
    private var box: CGFloat { DSFont.scaledSize(size) }

    var body: some View {
        if training {
            WebIcon(name: "lucide-brain", size: box, color: AppTheme.textMuted)
                .frame(width: box, height: box)
                .accessibilityIdentifier("activity-training-icon")
        } else if let kindIcon {
            WebIcon(name: kindIcon, size: size, color: AppTheme.textMuted)
                .frame(width: size, height: size)
                .accessibilityIdentifier("activity-kind-icon")
        } else {
            siteIcon
        }
    }

    @ViewBuilder private var siteIcon: some View {
        let monogram = Text(ActivityFormat.monogram(activityDomain(url)))
            .font(DSFont.roboto(size * 0.625, 700))
            .foregroundStyle(AppTheme.textPrimary)
            .frame(width: box, height: box)
            .background(AppTheme.overlayHover)
            .clipShape(RoundedRectangle(cornerRadius: box / 4))
        if let iconURL = ActivityFormat.usableFavicon(favicon) {
            AsyncImage(url: iconURL) { phase in
                if let image = phase.image {
                    image.resizable().scaledToFit()
                        .frame(width: box, height: box)
                        .clipShape(RoundedRectangle(cornerRadius: box / 4))
                } else {
                    monogram
                }
            }
            .frame(width: box, height: box)
        } else {
            monogram
        }
    }
}

struct SourceRow: View {
    enum Variant { case compact, ledger }

    let source: ActivitySourceView
    var variant: Variant = .compact
    var meta: String?
    /// A ledger row without its own padding and top rule, for a list that spaces and rules its rows.
    var plain = false

    var body: some View {
        let title = source.source.displayTitle
        let training = source.source.isTraining
        let domain = source.source.kindLabel ?? source.domain
        switch variant {
        case .compact:
            HStack(spacing: 8) {
                SiteIcon(url: source.source.url, favicon: source.source.favicon, training: training, kindIcon: source.source.kindIcon)
                Text(domain).webText(12).foregroundStyle(AppTheme.textMuted).lineLimit(1).fixedSize()
                linked {
                    Text(title).webText(13).foregroundStyle(AppTheme.textPrimary).webLineLimit(1).truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if source.cited == true { citedBadge }
            }
            .opacity(source.cited == false ? 0.7 : 1)
            .accessibilityIdentifier("activity-source")
        case .ledger:
            let line = [domain, ActivityFormat.sourceDate(source.source.publishedDate), meta].compactMap { $0 }.joined(separator: " · ")
            let cited = source.cited == true ? L("conversation.activity.evidence.citedBadge", ["index": source.source.index]) : nil
            // The whole row is the page's link, so it is one target as tall as the row.
            linked {
                HStack(spacing: 10) {
                    if cited != nil {
                        Text("[\(source.source.index)]").webText(11).monospacedDigit()
                            .foregroundStyle(AppTheme.textPrimary)
                            .webTextAccessibilityFrame()
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(AppTheme.primarySubtle)
                            .clipShape(Capsule())
                            .overlay(Capsule().strokeBorder(AppTheme.primary, lineWidth: 1))
                    }
                    SiteIcon(url: source.source.url, favicon: source.source.favicon, size: 20, training: training, kindIcon: source.source.kindIcon)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(title).webText(13, lineHeight: 18.85).foregroundStyle(AppTheme.textPrimary)
                            .webLineLimit(1).truncationMode(.tail)
                        Text(line).webText(11, lineHeight: 15.95).foregroundStyle(AppTheme.textMuted).webLineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, plain ? 0 : 8)
                .contentShape(Rectangle())
                // The badge's text declares its own line box, so the row declares its whole box:
                // the link's frame is the union of the shapes its contents declare.
                .contentShape(.accessibility, Rectangle())
                .accessibilityElement(children: .combine)
            }
            .accessibilityLabel([title, cited].compactMap { $0 }.joined(separator: ", "))
            .accessibilityValue(line)
            .overlay(alignment: .top) {
                if !plain { Rectangle().fill(AppTheme.border).frame(height: 1) }
            }
            .accessibilityIdentifier("activity-evidence-source")
        }
    }

    /// What the source opens (its page, its conversation); one with nowhere to open is plain text.
    private func linked<Label: View>(@ViewBuilder _ label: @escaping () -> Label) -> some View {
        SourceLink(destination: source.source.destination, label: label)
    }

    private var citedBadge: some View {
        Text(L("conversation.activity.evidence.citedBadge", ["index": source.source.index]))
            .webText(11)
            .foregroundStyle(AppTheme.textPrimary)
            .padding(.horizontal, 7).padding(.vertical, 1)
            .background(AppTheme.primarySubtle)
            .clipShape(Capsule())
            .overlay(Capsule().strokeBorder(AppTheme.primary, lineWidth: 1))
            .fixedSize()
    }
}

// MARK: - Evidence

enum EvidenceFilter: String { case all, cited, notCited, failed }

private struct ActivityEvidence: View {
    let view: ActivityView
    let run: ThinkingRun
    let filter: EvidenceFilter
    let focusedStep: String?
    let onFilter: (EvidenceFilter) -> Void
    let onShowInStory: (String) -> Void

    var body: some View {
        let citationsKnown = view.sourcesCited != nil
        let all = view.evidence.flatMap(\.sources) + view.knowledge
        let active: EvidenceFilter = (!citationsKnown && (filter == .cited || filter == .notCited)) ? .all : filter
        let groups = view.evidence.filter { !$0.calls.isEmpty }
        let knowledge = active == .all || active == .cited ? view.knowledge : []
        VStack(alignment: .leading, spacing: 12) {
            if !groups.isEmpty {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    chip(.all, L("conversation.activity.evidence.all", ["count": all.count]), active)
                    if citationsKnown {
                        chip(.cited, L("conversation.activity.evidence.cited", ["count": all.filter { $0.cited == true }.count]), active)
                        chip(.notCited, L("conversation.activity.evidence.notCited", ["count": all.filter { $0.cited == false }.count]), active)
                    }
                    chip(.failed, L("conversation.activity.evidence.failed", ["count": view.evidence.reduce(0) { $0 + $1.failedCalls.count }]), active)
                }
                .accessibilityIdentifier("activity-evidence-filter")
            } else if view.knowledge.isEmpty {
                Text(L("conversation.activity.evidence.noSources")).webText(13).foregroundStyle(AppTheme.textMuted)
            }
            ForEach(groups) { group in
                let step = ActivityFormat.stepOf(run, stepId: group.stepId)
                EvidenceGroupView(group: group, filter: active,
                                  stepNumber: step?.n ?? (view.beats.firstIndex { $0.id == group.beatId } ?? -1) + 1,
                                  beat: view.beats.first { $0.id == group.beatId },
                                  stepTitle: step?.title,
                                  focused: focusedStep == group.stepId,
                                  onShowInStory: onShowInStory)
            }
            if !knowledge.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Text(L("conversation.activity.evidence.knowledge", ["count": knowledge.count]))
                        .webText(13, 500).foregroundStyle(AppTheme.textPrimary).webLineLimit(1)
                        .padding(.vertical, 6)
                    ForEach(knowledge) { source in
                        SourceRow(source: source, variant: .ledger)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("activity-evidence-knowledge")
            }
            VStack(alignment: .leading, spacing: 8) {
                MemorySection(view: view)
                if !view.developer.isEmpty { DeveloperSection(entries: view.developer) }
            }
            .padding(.top, 10)
            .overlay(alignment: .top) { Rectangle().fill(AppTheme.border).frame(height: 1) }
        }
        .accessibilityIdentifier("activity-evidence")
    }

    private func chip(_ id: EvidenceFilter, _ label: String, _ active: EvidenceFilter) -> some View {
        let on = id == active
        return Button { onFilter(id) } label: {
            Text(label).webText(12).monospacedDigit()
                .foregroundStyle(on ? AppTheme.textPrimary : AppTheme.textPrimary)
                .padding(.horizontal, 10).padding(.vertical, 3)
                .background(on ? AppTheme.primarySubtle : AppTheme.surfaceInset)
                .clipShape(Capsule())
                .overlay(Capsule().strokeBorder(on ? AppTheme.primary : Color.clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
    }
}

private struct EvidenceGroupView: View {
    let group: ActivityEvidenceGroup
    let filter: EvidenceFilter
    let stepNumber: Int
    let beat: ActivityBeat?
    /// The Story's title of the step whose round ran these calls.
    let stepTitle: String?
    let focused: Bool
    let onShowInStory: (String) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showNotCited = false

    private enum Row: Identifiable {
        case source(ActivitySourceView)
        case failed(ActivityCallView)

        var id: String {
            switch self {
            case .source(let s): return "s-\(s.source.index)"
            case .failed(let c): return "f-\(c.key)"
            }
        }
    }

    private func rows(_ filter: EvidenceFilter) -> [Row] {
        let sources = group.sources.map(Row.source)
        let failed = group.failedCalls.map(Row.failed)
        switch filter {
        case .cited: return group.sources.filter { $0.cited == true }.map(Row.source)
        case .notCited: return group.sources.filter { $0.cited == false }.map(Row.source)
        case .failed: return failed
        case .all: return sources + failed
        }
    }

    var body: some View {
        let visibleRows = rows(filter)
        let notCited = filter == .cited ? rows(.notCited) : []
        let shown = showNotCited ? visibleRows + notCited : visibleRows
        if !(shown.isEmpty && notCited.isEmpty && filter != .all) {
            VStack(alignment: .leading, spacing: 0) {
                Button { onShowInStory(group.beatId) } label: {
                    // At the accessibility sizes the step's counts go under its name: beside it,
                    // the name keeps a few letters a line.
                    let stacked = dynamicTypeSize.isAccessibilitySize
                    let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 8))
                    layout {
                        if stepNumber > 0 {
                            Text(L("conversation.activity.evidence.step", ["n": stepNumber])).webText(11).foregroundStyle(AppTheme.textMuted)
                        }
                        Text(stepTitle ?? beat.map(ActivityFormat.beatTitle) ?? group.stepId)
                            .webText(13, 500).foregroundStyle(AppTheme.textPrimary).webLineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(metaLine).webText(11).foregroundStyle(AppTheme.textMuted).webLineLimit(1)
                            .fixedSize(horizontal: !stacked, vertical: !stacked)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                ForEach(shown) { row in
                    switch row {
                    case .source(let source):
                        SourceRow(source: source, variant: .ledger,
                                  meta: L("conversation.activity.evidence.query", ["seq": source.callSeq]))
                    case .failed(let call):
                        VStack(alignment: .leading, spacing: 2) {
                            Text(call.query ?? call.name).webText(13).foregroundStyle(AppTheme.textPrimary)
                            Text(failureText(call)).webText(12)
                                .foregroundStyle(call.status == .failed ? AppTheme.danger : AppTheme.textMuted)
                        }
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .overlay(alignment: .top) { Rectangle().fill(AppTheme.border).frame(height: 1) }
                    }
                }
                if !notCited.isEmpty && !showNotCited {
                    Button { showNotCited = true } label: {
                        Text(L("conversation.activity.evidence.showNotCited", ["count": notCited.count]))
                            .webText(12).foregroundStyle(AppTheme.primary)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 4)
                }
            }
            .background(focused ? AppTheme.primarySubtle : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .animation(.easeInOut(duration: 0.6), value: focused)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("activity-evidence-group")
        }
    }

    private var metaLine: String {
        let found = group.cited.map { L("conversation.activity.evidence.stepSummary", ["found": group.found, "cited": $0]) }
            ?? L("conversation.activity.evidence.stepFound", ["count": group.found])
        let time = ActivityFormat.duration(group.durationMs)
        return time.isEmpty ? found : "\(found) · \(time)"
    }

    private func failureText(_ call: ActivityCallView) -> String {
        switch call.status {
        case .failed: return L("conversation.activity.call.failed", ["error": call.error ?? ""])
        case .skipped: return L("conversation.activity.call.skipped")
        default: return L("conversation.activity.call.denied")
        }
    }
}

private struct MemorySection: View {
    let view: ActivityView
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var open = false

    var body: some View {
        let total = view.memoriesCore + view.memoriesRecalled
        VStack(alignment: .leading, spacing: 8) {
            Button { if total > 0 { open.toggle() } } label: {
                HStack(spacing: 8) {
                    if total > 0 { Chevron(expanded: open) }
                    SectionTitleLine(stacked: dynamicTypeSize.isAccessibilitySize) {
                        Text(L("conversation.activity.evidence.memory", ["count": total])).webText(13).foregroundStyle(AppTheme.textPrimary)
                        if total > 0 {
                            Text(L("conversation.activity.evidence.memorySplit", ["core": view.memoriesCore, "recalled": view.memoriesRecalled]))
                                .webText(12).foregroundStyle(AppTheme.textMuted)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            if open {
                if view.memoryTextsCore != nil || view.memoryTextsRecalled != nil {
                    MemoryTexts(core: view.memoryTextsCore ?? [], recalled: view.memoryTextsRecalled ?? [])
                } else {
                    Text(L("conversation.activity.beat.memoryRedacted")).webText(13).foregroundStyle(AppTheme.textMuted)
                        .accessibilityIdentifier("activity-memory-redacted")
                }
            }
        }
        .accessibilityIdentifier("activity-memory-section")
    }
}

private struct DeveloperSection: View {
    let entries: [ActivityDeveloperEntry]
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { open.toggle() } label: {
                HStack(spacing: 8) {
                    Chevron(expanded: open)
                    SectionTitleLine(stacked: dynamicTypeSize.isAccessibilitySize) {
                        Text(L("conversation.activity.evidence.developer")).webText(13).foregroundStyle(AppTheme.textPrimary)
                        Text(L("conversation.activity.evidence.developerSub")).webText(12).foregroundStyle(AppTheme.textMuted)
                    }
                }
            }
            .buttonStyle(.plain)
            if open {
                ForEach(entries) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(entry.name).webText(11).foregroundStyle(AppTheme.textMuted)
                        if let prompt = entry.prompt { block(L("conversation.activity.evidence.prompt"), prompt) }
                        if let response = entry.response { block(L("conversation.activity.evidence.response"), response) }
                    }
                }
            }
        }
        .accessibilityIdentifier("activity-developer-section")
    }

    private func block(_ label: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).webText(11).foregroundStyle(AppTheme.textMuted)
            ScrollView {
                Text(text).webText(mono: 12, lineHeight: 17.4).foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).padding(.vertical, 8)
            }
            .frame(maxHeight: 256)
            .background(AppTheme.surfaceInset)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(AppTheme.border, lineWidth: 1))
        }
    }
}

/// A section's name and the note beside it, 8 apart. At the accessibility sizes the note goes
/// under the name: side by side, each keeps a word a line.
private struct SectionTitleLine<Content: View>: View {
    let stacked: Bool
    @ViewBuilder var content: Content

    var body: some View {
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 8))
        layout { content }
    }
}
