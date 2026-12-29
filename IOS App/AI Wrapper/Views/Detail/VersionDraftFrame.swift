import SwiftUI

// MARK: - Draft frame (VersionDraftFrame.tsx)

/// The frame around a versioned item's own fields: the question before an older version
/// replaces your draft, whether you have a draft and how its autosave went, Discard, a
/// warning when a newer version was committed, and the optional commit message. Back and
/// Commit are `VersionDraftActions`, pinned below the page.
struct VersionDraftFields<Snapshot: Codable & Equatable, Fields: View>: View {
    @EnvironmentObject private var toasts: ToastCenter
    @ObservedObject var draft: VersionedDraft<Snapshot>
    /// The prefix of the controls' accessibility ids ("instruction-draft").
    let testId: String
    /// The line under the message, when it isn't the usual one (a first commit's).
    var hint: String?
    /// The draft was discarded.
    var onDiscarded: () -> Void = {}
    @ViewBuilder var fields: Fields

    @State private var confirmingDiscard = false

    var body: some View {
        Group {
            if let replacing = draft.replacing {
                VersionNotice(text: L("versionDraft.restoreConfirm", ["version": replacing.version]), id: "\(testId)-replace-notice") {
                    VersionTextButton(label: L("versionDraft.restoreYes"), id: "\(testId)-replace") { Task { await draft.replaceDraft() } }
                    VersionTextButton(label: L("versionDraft.keepDraft"), id: "\(testId)-keep") { draft.keepDraft() }
                }
            }
            fields
            status
            if let error = draft.error {
                Text(error).webText(14, lineHeight: 20).foregroundStyle(AppTheme.danger).padding(.horizontal, 4)
                    .accessibilityIdentifier("\(testId)-error")
                if draft.canTryAgain {
                    VersionTextButton(label: L("versionDraft.tryAgain"), id: "\(testId)-try-again") { Task { await draft.tryAgain() } }
                }
            }
            InputTextWithHint(placeholder: L("versionDraft.message"), text: $draft.message)
                .accessibilityIdentifier("\(testId)-message")
            Text(hint ?? L("versionDraft.hint", ["version": draft.publishedVersion + 1]))
                .webText(12.5, lineHeight: 18).foregroundStyle(AppTheme.textMuted).padding(.horizontal, 4)
        }
    }

    private var status: some View {
        let changed = draft.changed
        return FlowLayout(spacing: 12, lineSpacing: 0) {
            Text(VersionLabels.draftStatus(changed: changed, draftBase: draft.draftBase, published: draft.publishedVersion))
                .webText(13.5, changed ? 600 : 400)
                .foregroundStyle(changed ? AppTheme.textPrimary : AppTheme.textMuted)
                .frame(minHeight: 36)
            if let saveState = VersionLabels.saveState(draft.status) {
                Text(saveState).webText(13.5).foregroundStyle(draft.status == .failed ? AppTheme.danger : AppTheme.textMuted)
                    .frame(minHeight: 36)
            }
            if draft.canDiscard {
                if confirmingDiscard {
                    Text(L("versionDraft.discardConfirm")).webText(13.5).foregroundStyle(AppTheme.textPrimary)
                        .frame(minHeight: 36)
                    VersionTextButton(label: L("versionDraft.discardYes"), id: "\(testId)-discard-confirm") {
                        Task {
                            guard let discarded = await draft.discard() else { return }
                            confirmingDiscard = false
                            if discarded == .gone { onDiscarded() } else { toasts.showToast(L("versionDraft.discardedForOther")) }
                        }
                    }
                    VersionTextButton(label: L("versionDraft.cancel")) { confirmingDiscard = false }
                } else {
                    VersionTextButton(label: L("versionDraft.discard"), id: "\(testId)-discard") { confirmingDiscard = true }
                }
            }
        }
        .frame(minHeight: 36)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(testId)-status")
    }
}

/// Back (your draft stays) and "Commit vN+1".
struct VersionDraftActions<Snapshot: Codable & Equatable>: View {
    @ObservedObject var draft: VersionedDraft<Snapshot>
    let testId: String
    /// The draft can't be committed as it is (blank or too long).
    var invalid = false
    /// The button beside Commit; none when nil.
    var backLabel = L("versionDraft.back")
    var backIcon: String?
    let onBack: (() -> Void)?
    let onCommitted: (Int) -> Void

    var body: some View {
        HStack(spacing: 12) {
            if let onBack {
                PillButton(label: backLabel, icon: backIcon, style: .secondary, disabled: draft.committing, fullWidth: true, action: onBack)
                    .accessibilityIdentifier("\(testId)-back")
            }
            PillButton(
                label: draft.committing ? L("versionDraft.committing") : L("versionDraft.commit", ["version": draft.publishedVersion + 1]),
                disabled: draft.committing || !draft.changed || invalid,
                fullWidth: true
            ) {
                Task { if let version = await draft.commit() { onCommitted(version) } }
            }
            .accessibilityIdentifier("\(testId)-commit")
        }
    }
}
