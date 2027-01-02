import Testing
import SwiftUI
import UIKit
@testable import AI_Wrapper

// MARK: - WCAG AA contrast for every colour pairing the screens draw

/// A colour with the name failure messages use.
struct ThemeToken: Sendable {
    let name: String
    let color: Color

    init(_ name: String, _ color: Color) {
        self.name = name
        self.color = color
    }
}

/// A foreground the app draws on a background, and the component that draws it. The background is a stack of
/// layers, bottom first, so a translucent fill is measured over what shows through it.
struct ContrastPair: Sendable, CustomTestStringConvertible {
    static let text = 4.5
    static let graphic = 3.0

    let component: String
    let foreground: ThemeToken
    let background: [ThemeToken]
    let need: Double

    var testDescription: String { "\(component): \(foreground.name) on \(background.map(\.name).joined(separator: " + "))" }
}

enum ContrastPairs {
    private static let orangeTint = ThemeToken("orange 12%", Color(red: 243 / 255, green: 156 / 255, blue: 18 / 255).opacity(0.12))
    private static let greenTint = ThemeToken("green 12%", Color(red: 34 / 255, green: 197 / 255, blue: 94 / 255).opacity(0.12))
    private static let amberTint = ThemeToken("accentAmber 35%", Color(uiColor: UIColor { AppTheme.UI.accentAmber.resolvedColor(with: $0).withAlphaComponent(0.35) }))

    private static func t(_ name: String) -> ThemeToken { ThemeToken(name, tokens[name]!) }

    private static let tokens: [String: Color] = [
        "background": AppTheme.background, "surface": AppTheme.surface, "surfaceInset": AppTheme.surfaceInset,
        "sidebarSurface": AppTheme.sidebarSurface, "codeSurface": AppTheme.codeSurface, "canvas": AppTheme.canvas,
        "border": AppTheme.border, "primary": AppTheme.primary, "primaryFill": AppTheme.primaryFill, "primarySubtle": AppTheme.primarySubtle,
        "danger": AppTheme.danger, "dangerSubtle": AppTheme.dangerSubtle, "success": AppTheme.success,
        "successSubtle": AppTheme.successSubtle, "textPrimary": AppTheme.textPrimary,
        "textSecondary": AppTheme.textSecondary, "textMuted": AppTheme.textMuted, "textDisabled": AppTheme.textDisabled,
        "textOnPrimary": AppTheme.textOnPrimary, "textInverse": AppTheme.textInverse, "systemBadgeText": AppTheme.systemBadgeText,
        "composerText": Color(uiColor: AppTheme.UI.composerText), "composerEditorBackground": AppTheme.composerEditorBackground,
        "accentAmber": AppTheme.accentAmber, "accentViolet": AppTheme.accentViolet, "accentGreen": AppTheme.accentGreen,
        "accentTeal": AppTheme.accentTeal, "accentRose": AppTheme.accentRose, "accentIndigo": AppTheme.accentIndigo,
        "accentOrange": AppTheme.accentOrange, "accentLime": AppTheme.accentLime, "accentCyan": AppTheme.accentCyan,
        "accentFuchsia": AppTheme.accentFuchsia,
        "findMatch": AppTheme.findMatch,
    ]

    private static func pair(_ component: String, _ foreground: String, on background: String, _ need: Double) -> ContrastPair {
        ContrastPair(component: component, foreground: t(foreground), background: [t(background)], need: need)
    }

    static let text: [ContrastPair] = [
        pair("PageScaffold, chat replies", "textPrimary", on: "background", ContrastPair.text),
        pair("SettingsPageView section headings, reply meta", "textMuted", on: "background", ContrastPair.text),
        pair("AgentTileView, settings cards, ModelPickerSheet", "textPrimary", on: "surface", ContrastPair.text),
        pair("AgentTileView descriptions, MemoryPageView rows", "textMuted", on: "surface", ContrastPair.text),
        pair("ComposerView instruction chip, ShareSheetView rows, L2Menu neutral action", "textPrimary", on: "surfaceInset", ContrastPair.text),
        pair("AgentBadge neutral, ComposerView placeholder", "textMuted", on: "surfaceInset", ContrastPair.text),
        pair("ChatView prompt bubble, DetailParts selected row", "textPrimary", on: "primarySubtle", ContrastPair.text),
        pair("AgentBadge selected", "primary", on: "primarySubtle", ContrastPair.text),
        pair("AgentBadge outlined, OnboardingWizard and Markdown links", "primary", on: "background", ContrastPair.text),
        pair("ConnectorsSettings and ProfilePages links", "primary", on: "surface", ContrastPair.text),
        pair("PillButton primary, MobileHeader action pill, L1Menu login, L2Menu floating +", "textOnPrimary", on: "primaryFill", ContrastPair.text),
        pair("PillButton danger, DeleteConfirmModal", "textInverse", on: "danger", ContrastPair.text),
        pair("OnboardingWizard errors, SettingsPageView sign out", "danger", on: "background", ContrastPair.text),
        pair("DeleteDataSettings, SupportView errors, VersionHistoryView", "danger", on: "surface", ContrastPair.text),
        ContrastPair(component: "AgentBadge system, AgentSystemBadge", foreground: t("systemBadgeText"), background: [t("surface"), orangeTint], need: ContrastPair.text),
        pair("ThinkingViews facts and meta lines", "textSecondary", on: "background", ContrastPair.text),
        pair("ThinkingViews step cards", "textSecondary", on: "surface", ContrastPair.text),
        ContrastPair(component: "ToolsSettings active chip", foreground: t("success"), background: [t("surface"), greenTint], need: ContrastPair.text),
        pair("SettingsChip default", "textMuted", on: "surfaceInset", ContrastPair.text),
        pair("ToolsSettings draft chip", "textPrimary", on: "surfaceInset", ContrastPair.text),
        pair("ToolsSettings disabled chip", "textMuted", on: "surfaceInset", ContrastPair.text),
        pair("ToolsSettings test result", "success", on: "surface", ContrastPair.text),
        pair("StatusPill ok (CredentialStatusPill key set)", "success", on: "successSubtle", ContrastPair.text),
        pair("StatusPill warn", "danger", on: "dangerSubtle", ContrastPair.text),
        pair("InstructionDetailViews editor", "composerText", on: "composerEditorBackground", ContrastPair.text),
        pair("ComposerView text", "composerText", on: "surface", ContrastPair.text),
        pair("MarkdownView code blocks", "textPrimary", on: "codeSurface", ContrastPair.text),
        pair("ConversationHistorySheet titles", "textPrimary", on: "sidebarSurface", ContrastPair.text),
        pair("ConversationHistorySheet headings", "textMuted", on: "sidebarSurface", ContrastPair.text),
        pair("L2Menu muted action", "textOnPrimary", on: "canvas", ContrastPair.text),
        pair("ThinkingViews find bar current match", "textInverse", on: "findMatch", ContrastPair.text),
        ContrastPair(component: "ThinkingViews find bar other matches", foreground: t("textPrimary"), background: [t("background"), amberTint], need: ContrastPair.text),
    ]

    static let graphics: [ContrastPair] = [
        pair("NavbarView menu icon", "textOnPrimary", on: "canvas", ContrastPair.graphic),
        pair("ComposerView send icon", "textOnPrimary", on: "primaryFill", ContrastPair.graphic),
        pair("ThinkingViews and ActivityViews check marks", "success", on: "background", ContrastPair.graphic),
        pair("RunRequestViews check mark", "success", on: "surface", ContrastPair.graphic),
        pair("RunRequestViews error bar", "danger", on: "surface", ContrastPair.graphic),
        pair("RunRequestViews asked-you outline", "accentTeal", on: "surface", ContrastPair.graphic),
    ]

    static let phases: [ContrastPair] = [
        ("setup", "textMuted"), ("memory", "primary"), ("plan", "accentAmber"),
        ("search", "accentViolet"), ("reason", "accentGreen"), ("answer", "accentTeal"),
    ].map { phase, token in
        pair("ActivityViews PhaseBar \(phase)", token, on: "background", ContrastPair.graphic)
    }

    static let lanes: [ContrastPair] = [
        ("memory", "accentAmber"), ("reasoning", "accentViolet"), ("search", "primary"),
        ("knowledge", "accentGreen"), ("subagent", "accentRose"), ("files", "accentIndigo"),
        ("documents", "accentOrange"), ("todos", "accentLime"), ("similarity", "accentCyan"),
        ("human", "accentTeal"), ("other", "textMuted"), ("failed", "danger"),
    ].map { lane, token in
        pair("ThinkingViews timeline \(lane)", token, on: "surfaceInset", ContrastPair.graphic)
    }

    /// The agent editor's value tags (`VariableTagView`, `NameField`, `TaggedText`), in every color a step gives them.
    static let tags: [ContrastPair] = ["success", "primary", "danger", "accentViolet", "accentAmber", "accentTeal", "accentFuchsia", "accentGreen"].flatMap { token in
        ["background", "surface", "surfaceInset"].map { under in
            let color = tokens[token]!
            return ContrastPair(
                component: "Editor tag \(token)", foreground: ThemeToken("tagText(\(token))", AppTheme.tagText(color)),
                background: [t(under), ThemeToken("\(token) 13%", color.opacity(0.13))], need: ContrastPair.text
            )
        }
    }

    static let all = text + graphics + phases + lanes + tags
}

enum Contrast {
    struct RGBA {
        var red, green, blue, alpha: Double

        var hex: String {
            String(format: "#%02X%02X%02X", Int((red * 255).rounded()), Int((green * 255).rounded()), Int((blue * 255).rounded()))
        }

        func over(_ under: RGBA) -> RGBA {
            RGBA(red: red * alpha + under.red * (1 - alpha), green: green * alpha + under.green * (1 - alpha),
                 blue: blue * alpha + under.blue * (1 - alpha), alpha: 1)
        }

        var luminance: Double {
            func linear(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
        }
    }

    static func resolve(_ color: Color, _ scheme: ColorScheme) -> RGBA {
        let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
        var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
        return RGBA(red: Double(r), green: Double(g), blue: Double(b), alpha: Double(a))
    }

    static func ratio(_ foreground: RGBA, on background: RGBA) -> Double {
        let top = foreground.over(background).luminance, bottom = background.luminance
        return (max(top, bottom) + 0.05) / (min(top, bottom) + 0.05)
    }

    /// The pair's ratio in one appearance, and a line naming the colours, for failure messages.
    static func measure(_ pair: ContrastPair, _ scheme: ColorScheme) -> (ratio: Double, line: String) {
        let base = pair.background.dropFirst().reduce(resolve(pair.background[0].color, scheme)) { under, layer in
            resolve(layer.color, scheme).over(under)
        }
        let foreground = resolve(pair.foreground.color, scheme)
        let ratio = ratio(foreground, on: base)
        let line = String(format: "%@: %@ %@ on %@ %@ is %.2f:1 in %@, needs %.1f:1", pair.component, pair.foreground.name,
                          foreground.over(base).hex, pair.background.map(\.name).joined(separator: " + "), base.hex, ratio,
                          scheme == .dark ? "dark" : "light", pair.need)
        return (ratio, line)
    }
}

@Suite("Contrast")
struct ContrastTests {
    @Test func theMathsMatchesWCAG() {
        let white = Contrast.RGBA(red: 1, green: 1, blue: 1, alpha: 1), black = Contrast.RGBA(red: 0, green: 0, blue: 0, alpha: 1)
        #expect(abs(Contrast.ratio(white, on: black) - 21) < 0.001)
        #expect(abs(Contrast.ratio(white, on: white) - 1) < 0.001)
        let halfBlack = Contrast.RGBA(red: 0, green: 0, blue: 0, alpha: 0.5)
        #expect(halfBlack.over(white).hex == "#808080")
    }

    @Test func tokensResolvePerAppearance() {
        #expect(Contrast.resolve(AppTheme.textPrimary, .light).hex == "#2C2C2C")
        #expect(Contrast.resolve(AppTheme.textPrimary, .dark).hex == "#FFFFFF")
        #expect(Contrast.resolve(AppTheme.textSecondary, .light).alpha < 1)
    }

    @Test(arguments: ContrastPairs.all)
    func pairMeetsAA(_ pair: ContrastPair) {
        for scheme in [ColorScheme.light, .dark] {
            let (ratio, line) = Contrast.measure(pair, scheme)
            #expect(ratio >= pair.need, "\(line)")
        }
    }
}
