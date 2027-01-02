import SwiftUI

/// The 30-token colour palette, mirroring component-library styles/themes.scss (light `:root` /
/// `[data-theme='dark']`). The Figma "color-palette" file's Color variables are the source of truth;
/// names follow the CSS (`--color-text-muted` is `textMuted`). `AppTheme.UI` holds the same tokens
/// as dynamic UIColors for the UIKit views.
enum AppTheme {
    enum UI {
        static func dynamic(light: String, dark: String) -> UIColor {
            UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) }
        }

        static func dynamic(light: (CGFloat, CGFloat, CGFloat, CGFloat), dark: (CGFloat, CGFloat, CGFloat, CGFloat)) -> UIColor {
            UIColor {
                let c = $0.userInterfaceStyle == .dark ? dark : light
                return UIColor(red: c.0 / 255, green: c.1 / 255, blue: c.2 / 255, alpha: c.3)
            }
        }

        // Primary
        static let primary = dynamic(light: "#0067E1", dark: "#3E95FF")
        /// Blue fills under `textOnPrimary` (buttons, send, badges); `primary` is for blue text, borders and rings.
        static let primaryFill = dynamic(light: "#0067E1", dark: "#0073E3")
        static let primaryHover = dynamic(light: "#1674E1", dark: "#0060C2")
        static let primaryPressed = dynamic(light: "#005BC5", dark: "#005A9E")
        static let primarySubtle = dynamic(light: "#E6F3FF", dark: "#1C2A3A")

        // Danger
        static let danger = dynamic(light: "#C62828", dark: "#FF6B6B")
        static let dangerHover = dynamic(light: "#B91C1C", dark: "#E65F5F")
        static let dangerPressed = dynamic(light: "#991B1B", dark: "#CC5454")
        static let dangerSubtle = dynamic(light: "#FBEAEA", dark: "#432A2B")

        // Success
        static let success = dynamic(light: "#3C7267", dark: "#32D74B")
        static let successSubtle = dynamic(light: "#E8EEED", dark: "#2D4732")

        // Surfaces
        static let canvas = dynamic(light: "#687077", dark: "#121214")
        static let background = dynamic(light: "#F5F5F5", dark: "#1C1C1E")
        static let surface = dynamic(light: "#FFFFFF", dark: "#2C2C2E")
        static let surfaceInset = dynamic(light: "#ECECEC", dark: "#3A3A3C")
        static let surfaceTranslucent = dynamic(light: (243, 243, 246, 0.78), dark: (38, 38, 42, 0.72))
        static let surfaceInverse = dynamic(light: "#252526", dark: "#E5E5E7")

        // Text
        static let textPrimary = dynamic(light: "#2C2C2C", dark: "#FFFFFF")
        static let textMuted = dynamic(light: "#696969", dark: "#9FA6B2")
        static let textDisabled = dynamic(light: "#454545", dark: "#636366")
        static let textOnPrimary = dynamic(light: "#FFFFFF", dark: "#FFFFFF")
        static let textInverse = dynamic(light: "#FFFFFF", dark: "#1C1C1E")

        // Borders and overlays
        static let border = dynamic(light: "#CFCFCE", dark: "#48484A")
        static let borderSubtle = dynamic(light: (0, 0, 0, 0.08), dark: (255, 255, 255, 0.09))
        static let overlayHover = dynamic(light: (0, 0, 0, 0.05), dark: (255, 255, 255, 0.07))
        static let overlayPressed = dynamic(light: (0, 0, 0, 0.10), dark: (255, 255, 255, 0.14))
        static let overlayStrong = dynamic(light: (0, 0, 0, 0.22), dark: (255, 255, 255, 0.25))

        // Categorical accents (activity phases, graph node types, charts)
        static let accentAmber = dynamic(light: "#B3680A", dark: "#C47A10")
        static let accentViolet = dynamic(light: "#8A3FC4", dark: "#B160EB")
        static let accentGreen = dynamic(light: "#1D8A3A", dark: "#22A040")
        static let accentTeal = dynamic(light: "#1A7FA8", dark: "#2A9AC4")
        // Thinking-panel tool lanes (subagent, files, documents, to-dos, similarity,
        // earlier turns)
        static let accentRose = dynamic(light: "#C2185B", dark: "#FF6B9D")
        static let accentIndigo = dynamic(light: "#3F51B5", dark: "#7B8CFF")
        static let accentOrange = dynamic(light: "#D9480F", dark: "#FF8A3D")
        static let accentLime = dynamic(light: "#5C8D1B", dark: "#A3D65C")
        static let accentCyan = dynamic(light: "#0E7C86", dark: "#3EC9D6")
        static let accentGold = dynamic(light: "#8A7400", dark: "#E3C41F")
        // A coding agent's work (the Coding agent step and its lane)
        static let accentFuchsia = dynamic(light: "#C2189F", dark: "#FF6FDC")
        /// The current match of a find (StepReader `.markCurrent`), under `textInverse`: the amber,
        /// a shade darker in light so white text on it reads at 4.5:1.
        static let findMatch = dynamic(light: "#A86209", dark: "#C47A10")

        /// TextContainer code blocks: `surface-inset` in light, `surface` in dark.
        static let codeSurface = UIColor { $0.userInterfaceStyle == .dark ? surface.resolvedColor(with: $0) : surfaceInset.resolvedColor(with: $0) }
        static let rule = UIColor(hex: "#808080")
        static let composerText = dynamic(light: "#24292F", dark: "#C9D1D9")
        static let composerActiveLine = dynamic(light: (175, 184, 193, 0.2), dark: (110, 118, 129, 0.4))
    }

    static func dynamic(light: String, dark: String) -> Color {
        Color(uiColor: UI.dynamic(light: light, dark: dark))
    }

    // Primary
    static let primary = Color(uiColor: UI.primary)
    static let primaryFill = Color(uiColor: UI.primaryFill)
    static let primaryHover = Color(uiColor: UI.primaryHover)
    static let primaryPressed = Color(uiColor: UI.primaryPressed)
    static let primarySubtle = Color(uiColor: UI.primarySubtle)

    // Danger
    static let danger = Color(uiColor: UI.danger)
    static let dangerHover = Color(uiColor: UI.dangerHover)
    static let dangerPressed = Color(uiColor: UI.dangerPressed)
    static let dangerSubtle = Color(uiColor: UI.dangerSubtle)

    // Success
    static let success = Color(uiColor: UI.success)
    /// The letters of a tag on a faint fill of its own `color`: the accents alone are too light for text there.
    static func tagText(_ color: Color) -> Color {
        let accent = UIColor(color)
        return Color(uiColor: UIColor { traits in
            var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            var (tr, tg, tb, ta): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            accent.resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
            UI.textPrimary.resolvedColor(with: traits).getRed(&tr, green: &tg, blue: &tb, alpha: &ta)
            let share = 0.4
            return UIColor(red: r + (tr - r) * share, green: g + (tg - g) * share, blue: b + (tb - b) * share, alpha: a)
        })
    }
    static let successSubtle = Color(uiColor: UI.successSubtle)

    // Surfaces
    static let canvas = Color(uiColor: UI.canvas)
    static let background = Color(uiColor: UI.background)
    static let surface = Color(uiColor: UI.surface)
    static let surfaceInset = Color(uiColor: UI.surfaceInset)
    static let surfaceTranslucent = Color(uiColor: UI.surfaceTranslucent)
    static let surfaceInverse = Color(uiColor: UI.surfaceInverse)

    // Text
    static let textPrimary = Color(uiColor: UI.textPrimary)
    static let textMuted = Color(uiColor: UI.textMuted)
    static let textDisabled = Color(uiColor: UI.textDisabled)
    static let textOnPrimary = Color(uiColor: UI.textOnPrimary)
    static let textInverse = Color(uiColor: UI.textInverse)

    // Borders and overlays
    static let border = Color(uiColor: UI.border)
    static let borderSubtle = Color(uiColor: UI.borderSubtle)
    static let overlayHover = Color(uiColor: UI.overlayHover)
    static let overlayPressed = Color(uiColor: UI.overlayPressed)
    static let overlayStrong = Color(uiColor: UI.overlayStrong)

    // Categorical accents
    static let accentAmber = Color(uiColor: UI.accentAmber)
    static let accentViolet = Color(uiColor: UI.accentViolet)
    static let accentGreen = Color(uiColor: UI.accentGreen)
    static let accentTeal = Color(uiColor: UI.accentTeal)
    static let accentRose = Color(uiColor: UI.accentRose)
    static let accentIndigo = Color(uiColor: UI.accentIndigo)
    static let accentOrange = Color(uiColor: UI.accentOrange)
    static let accentLime = Color(uiColor: UI.accentLime)
    static let accentCyan = Color(uiColor: UI.accentCyan)
    static let accentGold = Color(uiColor: UI.accentGold)
    static let accentFuchsia = Color(uiColor: UI.accentFuchsia)
    static let findMatch = Color(uiColor: UI.findMatch)

    // Composites the web also derives from the palette
    static let codeSurface = Color(uiColor: UI.codeSurface)
    /// sidebar-card.scss `--sidebar-surface`: the translucent material over the page background as
    /// one opaque colour, for headings that stay put while the card's rows scroll beneath them.
    static let sidebarSurface = Color(uiColor: UIColor {
        let material = UI.surfaceTranslucent.resolvedColor(with: $0)
        let page = UI.background.resolvedColor(with: $0)
        var (mr, mg, mb, ma): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        var (pr, pg, pb, pa): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        material.getRed(&mr, green: &mg, blue: &mb, alpha: &ma)
        page.getRed(&pr, green: &pg, blue: &pb, alpha: &pa)
        return UIColor(red: mr * ma + pr * (1 - ma), green: mg * ma + pg * (1 - ma), blue: mb * ma + pb * (1 - ma), alpha: 1)
    })
    /// BarChart.module.scss: the touched bar is `primary-pressed` in light; dark has no lighter blue
    /// to step to, so it keeps `primary` and the other bars dim instead.
    static let chartBarActive = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UI.primary.resolvedColor(with: $0) : UI.primaryPressed.resolvedColor(with: $0) })

    // Outside the palette: the composer's CodeMirror GitHub theme, shadows and the system badge
    /// Prompt composer (CodeMirror) surface — GitHub theme background.
    static let composerEditorBackground = dynamic(light: "#F6F8FA", dark: "#161B22")
    /// Attach button: `$color-surface`.
    static let composerAttachButton = surface
    /// `--shadow-sm`.
    static let shadowSmall = Color(uiColor: UIColor { UIColor.black.withAlphaComponent($0.userInterfaceStyle == .dark ? 0.3 : 0.05) })
    /// sidebar-card.scss drop shadow.
    static let sidebarShadow = Color(uiColor: UIColor { UIColor.black.withAlphaComponent($0.userInterfaceStyle == .dark ? 0.35 : 0.05) })
    static let systemBadgeText = dynamic(light: "#9A6100", dark: "#F0B44C")
}

extension UIColor {
    convenience init(hex: String) {
        var value: UInt64 = 0
        Scanner(string: hex.replacingOccurrences(of: "#", with: "")).scanHexInt64(&value)
        self.init(
            red: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: 1
        )
    }
}

extension Color {
    init(hex: String) {
        var value: UInt64 = 0
        Scanner(string: hex.replacingOccurrences(of: "#", with: "")).scanHexInt64(&value)
        self.init(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255,
            opacity: 1
        )
    }
}

/// Mirrors src/context/ThemeContext.tsx — light | dark | system, persisted.
enum ThemeMode: String, CaseIterable, Identifiable {
    case light, system, dark

    var id: String { rawValue }

    var colorScheme: ColorScheme? {
        switch self {
        case .light: return .light
        case .dark: return .dark
        case .system: return nil
        }
    }
}
