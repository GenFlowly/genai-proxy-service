import SwiftUI
import UIKit

/// Where tapping a source goes: its page, or the conversation a knowledge-base hit came from, at
/// the reply it cites. A note, an email, an attachment and the model's own knowledge have nowhere
/// to open in the app, so they show as text, never as a link that goes nowhere.
enum SourceDestination: Equatable {
    case page(URL)
    case conversation(id: String, messageId: String?)

    init?(url: String, origin: String?, ref: SourceRef?) {
        if origin == "training" { return nil }
        if let ref, !ref.key.isEmpty {
            guard ref.type == "conversation" else { return nil }
            self = .conversation(id: ref.key, messageId: ref.messageId)
            return
        }
        guard let page = URL(string: url.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = page.scheme?.lowercased(), scheme == "http" || scheme == "https",
              page.host?.isEmpty == false else { return nil }
        self = .page(page)
    }
}

/// What a source without a page is: named where a page shows its site, and beside its title in
/// the reply's source list. Nil for a page.
enum SourceKind {
    static func label(origin: String?, ref: SourceRef?) -> String? {
        switch origin {
        case "training": return L("conversation.activity.evidence.training")
        case "knowledge", "attachment":
            switch ref?.type {
            case "note": return L("conversation.activity.evidence.note")
            case "conversation": return L("conversation.activity.evidence.conversation")
            case "email": return L("conversation.activity.evidence.email")
            case "attachment": return L("conversation.activity.evidence.attachment")
            default: return L(origin == "attachment" ? "conversation.activity.evidence.attachment" : "conversation.activity.evidence.knowledge")
            }
        default: return nil
        }
    }

    /// The muted note after a page-less source's title in the reply's source list.
    static func note(origin: String?, ref: SourceRef?) -> String? {
        switch origin {
        case "training": return L("conversation.response.fromTraining")
        case "knowledge", "attachment":
            switch ref?.type {
            case "note": return L("conversation.response.fromNote")
            case "conversation": return L("conversation.response.fromConversation")
            case "email": return L("conversation.response.fromEmail")
            case "attachment": return L("conversation.response.fromAttachment")
            default: return L(origin == "attachment" ? "conversation.response.fromAttachment" : "conversation.response.fromKnowledge")
            }
        default: return nil
        }
    }

    /// The repo icon a source without a site shows in place of the site's.
    static func icon(origin: String?, ref: SourceRef?) -> String? {
        switch origin {
        case "training": return "lucide-brain"
        case "knowledge", "attachment":
            switch ref?.type {
            case "conversation": return "chat-bubble"
            case "note": return "document-text"
            case "attachment": return "attachment"
            default: return origin == "attachment" ? "attachment" : "lucide-database"
            }
        default: return nil
        }
    }
}

extension WebSource {
    var destination: SourceDestination? { SourceDestination(url: url, origin: origin, ref: ref) }
    /// Nil for a page: it shows its site.
    var kindLabel: String? { SourceKind.label(origin: origin, ref: ref) }
    /// The title, or what the source is when it has none (a page falls back to its url).
    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return title }
        return kindLabel ?? url
    }
}

extension ActivitySource {
    var destination: SourceDestination? { SourceDestination(url: url, origin: origin, ref: ref) }
    var kindLabel: String? { SourceKind.label(origin: origin, ref: ref) }
    var kindIcon: String? { SourceKind.icon(origin: origin, ref: ref) }
    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return title }
        return kindLabel ?? url
    }
}

/// Opens a source's destination from anywhere a source shows, the citation card over the window
/// included (it sits outside the view tree, so it can't reach the stores itself). The app shell
/// installs how a conversation opens.
@MainActor
final class SourceOpener {
    static let shared = SourceOpener()

    /// Opens the conversation and shows the reply with this id, when there is one.
    var openConversation: ((_ id: String, _ messageId: String?) -> Void)?

    func open(_ destination: SourceDestination) {
        CitationTooltipPresenter.shared.close()
        switch destination {
        case .page(let url): UIApplication.shared.open(url)
        case .conversation(let id, let messageId): openConversation?(id, messageId)
        }
    }
}

/// A source's title as what it opens: a link to its page, a button to its conversation, or plain
/// text when it has nowhere to open.
struct SourceLink<Label: View>: View {
    let destination: SourceDestination?
    @ViewBuilder let label: () -> Label

    var body: some View {
        switch destination {
        case .page(let url):
            Link(destination: url, label: label)
        case .conversation:
            Button {
                if let destination { SourceOpener.shared.open(destination) }
            } label: {
                label()
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isLink)
        case nil:
            label()
        }
    }
}
