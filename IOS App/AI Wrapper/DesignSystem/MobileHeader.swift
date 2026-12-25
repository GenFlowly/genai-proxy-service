import SwiftUI

/// A circle button on the right when the header has no kebab menu (the settings ⓘ).
struct MobileHeaderTrailingAction {
    let icon: String
    let label: String
    var identifier = "mobile-header-trailing"
    let action: () -> Void
}

struct MobileHeaderMenuItem: Identifiable {
    let id = UUID()
    let label: String
    var disabled = false
    var destructive = false
    let action: () -> Void
}

/// MobileHeader.module.scss: a transparent overlay pinned to the top — only the floating
/// controls (circles and the center pill) have a surface and catch taps, so content
/// scrolls underneath. Hamburger left, title + subtitle pill center, kebab right.
struct MobileHeader<Subtitle: View>: View {
    let title: String
    var menuItems: [MobileHeaderMenuItem] = []
    /// Makes the whole pill one button, with a chevron ending its last line (e.g. to open the
    /// list of a conversation's turns).
    var onPillClick: (() -> Void)? = nil
    /// The tappable pill's accessibility label.
    var pillActionLabel: String? = nil
    /// What the pill opens is showing: the chevron turns up.
    var pillExpanded = false
    /// When set, the left circle goes back instead of opening the menu; this is its label.
    var backLabel: String? = nil
    /// Shown on the right when there is no kebab menu.
    var trailingAction: MobileHeaderTrailingAction? = nil
    let onMenuClick: () -> Void
    @ViewBuilder var subtitle: Subtitle

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var isMenuOpen = false
    @State private var height = mobileHeaderHeight

    /// How far down the page the header reaches: the web's band while the text is at its default
    /// size or smaller, the header's own height once larger text grows the pill past it.
    private var inset: CGFloat {
        dynamicTypeSize > .large ? max(mobileHeaderHeight, height) : mobileHeaderHeight
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            circleButton(icon: backLabel == nil ? "menu" : "alt-arrow-left", label: backLabel ?? L("layout.mobileMenu.menu"), action: onMenuClick)

            centerPill
                .frame(maxWidth: .infinity)

            if menuItems.isEmpty, let trailingAction {
                circleButton(icon: trailingAction.icon, label: trailingAction.label, action: trailingAction.action)
                    .accessibilityIdentifier(trailingAction.identifier)
            } else if menuItems.isEmpty {
                Color.clear.frame(width: 40, height: 40).allowsHitTesting(false)
            } else {
                circleButton(icon: "more-vertical", label: L("layout.mobileHeader.moreActions")) { isMenuOpen.toggle() }
                    .overlay(alignment: .topTrailing) {
                        if isMenuOpen { dropdown.offset(y: 45.6) }
                    }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .preference(key: MobileHeaderInsetKey.self, value: inset)
        .background(alignment: .top) {
            // Any tap outside closes the kebab menu.
            if isMenuOpen {
                Color.black.opacity(0.001)
                    .frame(width: 4000, height: 4000)
                    .onTapGesture { isMenuOpen = false }
            }
        }
    }

    private func circleButton(icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            WebIcon(name: icon, size: 22, color: AppTheme.textPrimary)
                .frame(width: 40, height: 40)
                .background(AppTheme.overlayHover)
                .background(BackdropBlur())
                .clipShape(Circle())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var centerPill: some View {
        if let onPillClick {
            Button(action: onPillClick) {
                pillLines.contentShape(.accessibility, RoundedRectangle(cornerRadius: 20))
            }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(pillActionLabel ?? title)
                .accessibilityIdentifier("mobile-header-pill")
        } else {
            pillLines
                .accessibilityElement(children: .contain)
                .contentShape(.accessibility, RoundedRectangle(cornerRadius: 20))
                .accessibilityIdentifier("mobile-header-pill")
        }
    }

    private var hasSubtitle: Bool { Subtitle.self != EmptyView.self }

    private var chevron: some View {
        WebIcon(name: "alt-arrow-right", size: 12, color: AppTheme.textMuted)
            .rotationEffect(.degrees(pillExpanded ? 270 : 90))
    }

    private var pillLines: some View {
        VStack(spacing: 1.6) {
            HStack(spacing: 4) {
                WebTruncatedLine(title)
                    .webText(15.2, 600)
                    .foregroundStyle(AppTheme.textPrimary)
                    // Larger text wraps the title, and its lines stay centered in the pill.
                    .multilineTextAlignment(dynamicTypeSize.isLargerThanDefault ? .center : .leading)
                    .webTextAccessibilityFrame()
                    .accessibilityIdentifier("mobile-header-title")
                if onPillClick != nil && !hasSubtitle { chevron }
            }
            if hasSubtitle {
                HStack(spacing: 4.8) {
                    subtitle.webTextAccessibilityFrame()
                    if onPillClick != nil { chevron }
                }
                .webText(12)
                .foregroundStyle(AppTheme.textPrimary)
                .lineLimit(1)
            }
        }
        .padding(.horizontal, 14.4)
        .padding(.vertical, 4)
        .frame(minHeight: 40)
        .background(AppTheme.overlayHover)
        .background(BackdropBlur())
        .clipShape(RoundedRectangle(cornerRadius: 20))
    }

    private var dropdown: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(menuItems) { item in
                Button {
                    isMenuOpen = false
                    item.action()
                } label: {
                    Text(item.label)
                        .webText(arial: 14.4)
                        .foregroundStyle(item.destructive ? AppTheme.danger : AppTheme.textPrimary)
                        .lineLimit(1)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 9.6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(MenuRowStyle())
                .disabled(item.disabled)
                .opacity(item.disabled ? 0.5 : 1)
            }
        }
        .padding(.vertical, 4)
        .padding(1)
        .frame(width: menuItems.contains(where: \.destructive) ? 220 : 160)
        .background(AppTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        .shadow(color: .black.opacity(0.5), radius: 7.5, y: 10)
    }
}

/// How far the page's overlay header reaches down the page, for the page's content to start
/// below it. The app's root hands it back to the page as `mobileHeaderInset`.
struct MobileHeaderInsetKey: PreferenceKey {
    static var defaultValue: CGFloat { mobileHeaderHeight }
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

extension EnvironmentValues {
    /// How far the page's overlay header reaches down the page: `mobileHeaderHeight`, or more
    /// once larger text grows its pill (`MobileHeaderInsetKey`).
    @Entry var mobileHeaderInset: CGFloat = mobileHeaderHeight
}

extension View {
    /// A `MobileHeader` subtitle: one line, cut off as the web's is, while the text is at its
    /// default size or smaller. Larger text wraps it instead, its lines centered in the pill as
    /// the title's are.
    func mobileHeaderSubtitle() -> some View {
        modifier(MobileHeaderSubtitleLines())
    }
}

private struct MobileHeaderSubtitleLines: ViewModifier {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content
            .webLineLimit(1)
            .multilineTextAlignment(dynamicTypeSize.isLargerThanDefault ? .center : .leading)
    }
}

extension MobileHeader where Subtitle == EmptyView {
    init(title: String, menuItems: [MobileHeaderMenuItem] = [], backLabel: String? = nil, onMenuClick: @escaping () -> Void) {
        self.title = title
        self.menuItems = menuItems
        self.backLabel = backLabel
        self.onMenuClick = onMenuClick
        self.subtitle = EmptyView()
    }
}

/// `.dropdownItem:active { background: hover }`.
private struct MenuRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(configuration.isPressed ? AppTheme.overlayHover : Color.clear)
    }
}

// MARK: - MobileMenu (the L2 Menu)

/// The page's create action: a floating + at the bottom right, over the context.
struct MobileMenuAction {
    let label: String
    let action: () -> Void
}

/// The page's context (history, saved notes) on the standard surface, full width. Its hamburger
/// leads to the L1 Menu; a pick in the context leads to the page, there is no close button. The
/// bar: a 44 tall circle button, padding 8, no border. The create action is a 56pt + floating
/// over the content's bottom right, above the search pill. Dialogs its context raises cover the
/// whole menu, as the web's `position: fixed` modals cover the viewport wherever they're raised.
struct MobileMenu<Context: View>: View {
    @EnvironmentObject var router: AppRouter
    var action: MobileMenuAction?
    @ViewBuilder var context: Context

    /// The floating + sits above the search pill (44) and the content's bottom padding (8).
    private var actionBottomInset: CGFloat { 8 + 44 + 16 }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                circleButton("menu", L("layout.mobileMenu.menu")) { router.isAppMenuOpen = true }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            context
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
                .environment(\.modalsCoverMenu, true)
        }
        .overlay(alignment: .bottomTrailing) {
            if let action {
                floatingAction(action)
            }
        }
        .background(AppTheme.background.ignoresSafeArea())
        .overlayPreferenceValue(MenuModalKey.self) { modal in
            ZStack {
                if let modal {
                    WebModal(title: modal.title, maxWidth: modal.maxWidth, scrollsContent: modal.scrollsContent, onClose: modal.onClose) {
                        modal.content
                    }
                }
            }
            .animation(.easeOut(duration: 0.3), value: modal?.title)
        }
        // The page stays mounted underneath; VoiceOver mustn't reach it.
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
    }

    /// MobileMenu.module.scss `.fab`: 56pt primary circle with a 26pt +, named after the action.
    private func floatingAction(_ action: MobileMenuAction) -> some View {
        Button(action: action.action) {
            WebIcon(name: "add-icon", size: 26, color: AppTheme.textOnPrimary)
                .frame(width: 56, height: 56)
                .background(AppTheme.primaryFill)
                .clipShape(Circle())
                .shadow(color: .black.opacity(0.28), radius: 8, y: 6)
                .contentShape(Circle())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityLabel(action.label)
        .accessibilityIdentifier("mobile-menu-action")
        .padding(.trailing, 16)
        .padding(.bottom, actionBottomInset)
    }

    private func circleButton(_ icon: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            WebIcon(name: icon, size: 20, color: AppTheme.textPrimary)
                .frame(width: 44, height: 44)
                .background(AppTheme.overlayHover)
                .clipShape(Circle())
                .contentShape(Circle())
        }
        .buttonStyle(WebPressStyle())
        .accessibilityLabel(label)
    }
}

// MARK: - Modal (Modal.module.scss)

/// Centered dialog: 90% width (max 500 by default), 1pt border, radius 12, header with a
/// 20/600 title and ×, scrolling content with 24pt padding; dim + light blur behind. It hugs
/// its content up to 90% of the height left above the keyboard.
struct WebModal<Content: View>: View {
    let title: String
    var maxWidth: CGFloat = 500
    /// False for content that scrolls itself and can shrink when space runs out.
    var scrollsContent = true
    let onClose: () -> Void
    @ViewBuilder var content: Content

    @State private var contentHeight: CGFloat = 0

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                Color.black.opacity(0.5)
                    .background(BackdropBlur(fraction: 0.14))
                    .ignoresSafeArea()
                    .onTapGesture(perform: onClose)
                    // A tap on the dimmed page closes the dialog, and the page under it takes none.
                    .accessibilityElement()
                    .accessibilityLabel(L("layout.mobileMenu.close"))
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction { onClose() }

                VStack(spacing: 0) {
                    header
                    if scrollsContent {
                        ScrollView {
                            content
                                .padding(24)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                        }
                        .scrollBounceBehavior(.basedOnSize)
                        .frame(maxHeight: contentHeight)
                    } else {
                        content
                            .padding(24)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(1)
                .background(AppTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(AppTheme.border, lineWidth: 1))
                .shadow(color: .black.opacity(0.2), radius: 12.5, y: 10)
                .frame(width: min(proxy.size.width * 0.9, maxWidth))
                .frame(maxHeight: proxy.size.height * 0.9)
                .transition(.opacity.combined(with: .offset(y: 20)))
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .preference(key: DialogShownKey.self, value: true)
    }

    private var header: some View {
        HStack(spacing: 12) {
            WebTruncatedLine(title)
                .webText(20, 600)
                .foregroundStyle(AppTheme.textPrimary)
                .webTextAccessibilityFrame()
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onClose) {
                Text("×").webText(arial: 24, lineHeight: 24).foregroundStyle(AppTheme.textPrimary)
                    // A 44pt target around the glyph, which keeps its own place in the row.
                    .contentShape([.interaction, .accessibility], Rectangle().inset(by: -15))
            }
            .buttonStyle(WebPressStyle())
            .accessibilityLabel(L("layout.mobileMenu.close"))
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 16)
        .padding(.bottom, 1)
        .overlay(alignment: .bottom) { Rectangle().fill(AppTheme.border).frame(height: 1) }
    }
}

extension EnvironmentValues {
    /// True inside the L2 Menu's context, whose dialogs the menu shows over itself.
    @Entry var modalsCoverMenu = false
}

/// A dialog raised inside the L2 Menu, for `MobileMenu` to show.
struct MenuModal {
    let title: String
    let maxWidth: CGFloat
    let scrollsContent: Bool
    let onClose: () -> Void
    let content: AnyView
}

struct MenuModalKey: PreferenceKey {
    static var defaultValue: MenuModal? { nil }
    static func reduce(value: inout MenuModal?, nextValue: () -> MenuModal?) { value = value ?? nextValue() }
}

private struct WebModalPresenter<ModalContent: View>: ViewModifier {
    @Environment(\.modalsCoverMenu) private var coversMenu
    @Binding var isPresented: Bool
    let title: String
    let maxWidth: CGFloat
    let scrollsContent: Bool
    let modalContent: () -> ModalContent

    func body(content: Content) -> some View {
        if coversMenu {
            // A transform, not `preference(_:value:)`, which would hide the dialogs of the
            // modifiers this one wraps.
            content.transformPreference(MenuModalKey.self) { modal in
                guard isPresented, modal == nil else { return }
                modal = MenuModal(
                    title: title,
                    maxWidth: maxWidth,
                    scrollsContent: scrollsContent,
                    onClose: { isPresented = false },
                    content: AnyView(modalContent())
                )
            }
        } else {
            content
                .overlay {
                    if isPresented {
                        WebModal(title: title, maxWidth: maxWidth, scrollsContent: scrollsContent, onClose: { isPresented = false }, content: modalContent)
                    }
                }
                .animation(.easeOut(duration: 0.3), value: isPresented)
        }
    }
}

extension View {
    /// Presents a `WebModal` above this (full-screen) view, or above the whole L2 Menu when this
    /// view is inside it.
    func webModal<Content: View>(isPresented: Binding<Bool>, title: String, maxWidth: CGFloat = 500, scrollsContent: Bool = true, @ViewBuilder content: @escaping () -> Content) -> some View {
        modifier(WebModalPresenter(isPresented: isPresented, title: title, maxWidth: maxWidth, scrollsContent: scrollsContent, modalContent: content))
    }
}
