import SwiftUI

// MARK: - Lists (the Parts card's Mine, Shared with me, Library)

/// One of the Parts card's lists: the parts you made, the ones shared with you by name, or the
/// Library's public parts.
struct PartsListView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    let scope: PartScope

    @State private var library: [PartResponse]?
    @State private var failed = false

    private var title: String {
        switch scope {
        case .shared: return L("instructionsPage.parts.shared")
        case .library: return L("instructionsPage.parts.library")
        case .mine, .all: return L("instructionsPage.parts.mine")
        }
    }

    private var parts: [PartResponse]? {
        switch scope {
        case .mine, .all: return auth.isPartsLoaded || !auth.myParts.isEmpty ? auth.myParts : nil
        case .shared: return auth.isPartsLoaded || !auth.sharedParts.isEmpty ? auth.sharedParts : nil
        case .library: return library
        }
    }

    var body: some View {
        DetailScaffold(title: title, onLeading: router.openPageMenu) {
            DetailIntro(text: L("instructionsPage.partsList.\(scope == .all ? "mine" : scope.rawValue)Intro"))
            if let parts {
                if parts.isEmpty {
                    Text(L("instructionsPage.partsList.\(scope == .all ? "mine" : scope.rawValue)Empty"))
                        .webText(14, lineHeight: 20).foregroundStyle(AppTheme.textMuted)
                        .frame(maxWidth: .infinity).padding(.top, 32)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("parts-list-empty")
                } else {
                    PartRowsView(parts: parts)
                }
            } else {
                Text(L(failed ? "instructionsPage.sheet.partsFailed" : "instructionsPage.loading"))
                    .webText(14).foregroundStyle(AppTheme.textMuted).frame(maxWidth: .infinity).padding(.top, 32)
            }
        }
        .task(id: scope) { await load() }
    }

    private func load() async {
        if scope != .library {
            await auth.refreshParts()
            return
        }
        guard let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            library = try await PartService.list(token: token, scope: .library).parts
        } catch {
            failed = true
        }
    }
}

/// Parts in a bordered list: name, whose it is and its version, the start of its text.
struct PartRowsView: View {
    let parts: [PartResponse]
    var onOpen: ((PartResponse) -> Void)?

    /// How much of a part's text a row shows.
    static let previewChars = 120

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
                Button { onOpen?(part) } label: { row(part) }
                    .buttonStyle(RowPressStyle())
                    .disabled(onOpen == nil)
                    .accessibilityIdentifier("part-row-\(part.id)")
                if index < parts.count - 1 {
                    Rectangle().fill(AppTheme.border).frame(height: 1)
                }
            }
        }
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("parts-list")
    }

    static func meta(_ part: PartResponse) -> String {
        let owner = PartLabels.owner(PartOwnership.of(role: part.role, visibility: part.visibility), creatorName: part.creatorName)
        let version = part.version > 0 ? L("instructionsPage.row.version", ["version": part.version]) : L("instructionsPage.row.draft")
        return owner + " · " + version
    }

    private func row(_ part: PartResponse) -> some View {
        HStack(spacing: 14) {
            WebIcon(name: "link", size: 18, color: AppTheme.primary)
                .frame(width: 36, height: 36)
                .background(AppTheme.primarySubtle)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 3) {
                let name = part.name.trimmingCharacters(in: .whitespacesAndNewlines)
                WebTruncatedLine(name.isEmpty ? L("instructionsPage.untitled") : name).webText(15.5, 600)
                    .foregroundStyle(name.isEmpty ? AppTheme.textMuted : AppTheme.textPrimary)
                WebTruncatedLine(Self.meta(part)).webText(13).foregroundStyle(AppTheme.textMuted)
                if !part.text.isEmpty {
                    Text(String(part.text.prefix(Self.previewChars)).split(whereSeparator: \.isNewline).joined(separator: " "))
                        .webText(13, lineHeight: 18)
                        .foregroundStyle(AppTheme.textMuted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if onOpen != nil {
                WebIcon(name: "alt-arrow-right", size: 16, color: AppTheme.textMuted)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(minHeight: 64)
        .contentShape(Rectangle())
    }
}
