import Combine
import QuickLook
import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

/// The whole app in a window, wired as the App does it.
@MainActor
private final class Phone {
    let chat: PagedChat
    let history = HistoryStore(), memories = MemoriesStore()
    let window: UIWindow
    private let screen = Screen(router: AppRouter(signedIn: true))

    /// Holds the router, as the App does.
    @MainActor private final class Screen: ObservableObject {
        @Published var router: AppRouter
        init(router: AppRouter) { self.router = router }
    }

    private struct App: View {
        let chat: PagedChat, history: HistoryStore, memories: MemoriesStore
        @ObservedObject var screen: Screen

        var body: some View {
            ContentView()
                .environmentObject(chat.auth)
                .environmentObject(chat.ai)
                .environmentObject(chat.store)
                .environmentObject(chat.toasts)
                .environmentObject(screen.router)
                .environmentObject(history)
                .environmentObject(memories)
        }
    }

    var router: AppRouter { screen.router }

    init() throws {
        chat = PagedChat([:])
        chat.auth.wipeDevice = {}
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        signIn(as: "first")
        window.rootViewController = UIHostingController(rootView: App(chat: chat, history: history, memories: memories, screen: screen))
        window.makeKeyAndVisible()
    }

    func close() {
        chat.auth.logout()
        window.isHidden = true
    }

    func signIn(as customer: String) {
        chat.signIn(as: customer)
        chat.auth.forgetOnLogout(ai: chat.ai, conversation: chat.store, history: history, memories: memories, toasts: chat.toasts) { [screen] in screen.router = $0 }
    }

    func theNextPersonSignsIn() {
        chat.auth.logout()
        signIn(as: "second")
        router.navigate(.chat)
    }

    /// Where a message is written.
    var composer: ComposerUITextView? {
        func find(in view: UIView) -> ComposerUITextView? { view as? ComposerUITextView ?? view.subviews.lazy.compactMap(find).first }
        return find(in: window)
    }

    func theComposer(otherThan last: ComposerUITextView? = nil) async throws -> ComposerUITextView {
        await settle { self.composer != nil && self.composer !== last }
        let composer = try #require(composer)
        #expect(composer !== last)
        return composer
    }
}

extension RepeatedChangesTests {
    /// Nothing that somebody left on a page is there for whoever signs in next, and nothing that a page of theirs still does
    /// reaches the next one (UA-865).
    @Suite("After a sign-out")
    @MainActor
    struct SignedOutPages {
        private let ok: (URLRequest) -> StubServer.Answer = { _ in .status(200, "{}") }

        private func pass(_ milliseconds: Int = 60) async { try? await Task.sleep(for: .milliseconds(milliseconds)) }

        // MARK: The page

        @Test func aMessageBeingWrittenIsNotTheNextPersons() async throws {
            let phone = try Phone()
            defer { phone.close() }
            let written = try await phone.theComposer()
            written.insertText("Only mine")
            await pass()
            #expect(written.text == "Only mine")

            phone.theNextPersonSignsIn()
            let next = try await phone.theComposer(otherThan: written)
            // Longer than a draft waits to be saved.
            await pass(700)
            #expect(next.text.isEmpty)
            #expect(phone.chat.store.editorPrompt.isEmpty)
            #expect(phone.chat.store.savedDraft(for: phone.chat.store.blocks[0].conversationBlockId) == nil)
        }

        /// It is made smaller first: nobody has been asked for a token yet.
        @Test(arguments: [true, false]) func aPictureThatWasAddedGoesUpOnlyForThePersonWhoAddedIt(staysSignedIn: Bool) async throws {
            let phone = try Phone()
            defer { phone.close() }
            let composer = try await phone.theComposer()
            let picture = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { $0.fill(CGRect(x: 0, y: 0, width: 8, height: 8)) }
            await onServer(ok) {
                composer.onPasteImages?([picture])
                if !staysSignedIn { phone.theNextPersonSignsIn() }
                if staysSignedIn { await settle { StubServer.asked("/attachments") == 1 } } else { await staysAway { StubServer.asked("/attachments") > 0 } }
            }
        }

        @Test func theNextPersonStartsWhereTheAppStarts() async throws {
            let phone = try Phone()
            defer { phone.close() }
            let last = phone.router
            last.memoryScope = .project("p")
            last.addingPartTo = .instruction("i")
            last.revealAgentId = "a"
            last.agentsOwnership = .mine
            last.navigate(.settings(.account))
            phone.chat.toasts.showToast("Shared with @ada")

            phone.chat.auth.logout()
            let next = phone.router
            #expect(next !== last)
            #expect(next.route == .chat && next.isAppMenuOpen && !next.hasEnteredPage && !next.isMobileMenuOpen)
            #expect(next.memoryScope == .profileCore && next.addingPartTo == nil && next.revealAgentId == nil && next.agentsOwnership == .all)
            #expect(phone.chat.toasts.toasts.isEmpty)
        }

        /// They lie over the page.
        @Test(arguments: [true, false]) func anOpenSheetOrFileGoesWithItsPerson(isFile: Bool) async throws {
            struct Page: View {
                let file: URL?, isTheirs: Bool
                @State private var isOpen = false
                @State private var preview: URL?

                var body: some View {
                    Color.clear
                        .sheet(isPresented: $isOpen) { Text(verbatim: "Only mine") }
                        .quickLookPreview($preview)
                        .onAppear {
                            guard isTheirs else { return }
                            preview = file
                            isOpen = file == nil
                        }
                }
            }
            struct App: View {
                let toasts: ToastCenter, file: URL?
                @ObservedObject var auth: AuthStore
                var body: some View { PersonsPage(toasts: toasts, auth: auth) { Page(file: file, isTheirs: auth.customerId == "first") } }
            }
            let chat = PagedChat([:])
            chat.auth.wipeDevice = {}
            chat.signIn(as: "first")
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("SignedOutPagesTests-\(UUID().uuidString).txt")
            try Data("Only mine".utf8).write(to: file)
            defer { try? FileManager.default.removeItem(at: file) }
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            let page = UIHostingController(rootView: App(toasts: chat.toasts, file: isFile ? file : nil, auth: chat.auth))
            window.rootViewController = page
            window.makeKeyAndVisible()
            await settle { page.presentedViewController != nil }
            #expect(page.presentedViewController != nil)
            // One that is still on its way in can't be taken away.
            await pass(700)

            chat.auth.logout()
            chat.signIn(as: "second")
            await settle { page.presentedViewController == nil }
            #expect(page.presentedViewController == nil)
        }

        /// The card with them lies on the window, over every page.
        @Test func theSourcesOfAReplyGoWithItsPerson() async throws {
            let phone = try Phone()
            defer { phone.close() }
            let text = MarkdownUITextView(frame: CGRect(x: 20, y: 200, width: 300, height: 100))
            text.attributedText = NSAttributedString(string: "Only mine 1")
            phone.window.addSubview(text)
            defer { text.removeFromSuperview() }
            let sources = CitationLookup(sources: [1: WebSource(index: 1, title: "Only mine", url: "https://example.com")])
            CitationTooltipPresenter.shared.toggle(
                url: try #require(URL(string: "\(CitationText.scheme)://1")), range: NSRange(location: 10, length: 1), in: text, lookup: sources
            )
            let card = try #require(phone.window.subviews.last)
            #expect(card !== text)

            phone.chat.auth.logout()
            await settle { card.superview == nil }
            #expect(card.superview == nil)
        }

        /// A page that hears late that something failed, or was done.
        @Test func aPageSpeaksOnlyToItsOwnPerson() {
            let chat = PagedChat([:])
            chat.auth.wipeDevice = {}
            chat.signIn(as: "first")
            func page() -> PageToasts { PageToasts(app: chat.toasts, auth: chat.auth) }
            var told: [String] { chat.toasts.toasts.map(\.message) }

            let first = page()
            first.showToast("There")
            #expect(told == ["There"])
            chat.auth.logout()
            first.showToast("Signed out")
            #expect(told == ["There"])

            chat.signIn(as: "second")
            let second = page()
            chat.auth.endSession(chat.auth.session)
            second.showToast("Not saved")
            #expect(told == ["There", "Not saved"], "the server ended the session: the person is still there")
            chat.signIn(as: "third")
            second.showToast("Late")
            #expect(told == ["There", "Not saved"])
        }

        // MARK: Blocking, removing, reporting

        private static let items = [SharedItem.conversation("c"), .instruction("i"), .part("p")]

        /// What `leave` of a shared item does when its person signs out as the server is asked `call`.
        private func gone(
            _ item: SharedItem, signsOutAt call: String?, _ leave: @escaping (SharedItemModeration, PagedChat, @escaping () -> Void) async -> Void
        ) async -> (times: Int, told: [String], refused: String?) {
            let chat = PagedChat([:]), moderation = SharedItemModeration()
            chat.auth.wipeDevice = {}
            chat.signIn(as: "first")
            var times = 0
            await onServer({ request in
                switch request.url?.lastPathComponent {
                case "owner": .status(200, #"{"ownerCustomerId":"mara","canBlock":true,"canRemove":true,"alreadyReported":false}"#)
                case "instructions": .status(200, #"{"instructions":[]}"#)
                case "parts": .status(200, #"{"parts":[]}"#)
                default: .status(200, "{}")
                }
            }) {
                await moderation.load(item: item, auth: chat.auth)
                #expect(moderation.owner != nil)
                StubServer.isHolding = call != nil
                let leaving = Task { await leave(moderation, chat) { times += 1 } }
                if let call {
                    await settle {
                        if StubServer.asked.last?.contains(call) == true { return true }
                        StubServer.release()
                        StubServer.isHolding = true
                        return false
                    }
                    #expect(StubServer.asked.last?.contains(call) == true)
                    chat.auth.logout()
                    chat.toasts.clear()
                    chat.signIn(as: "second")
                    StubServer.release()
                }
                await leaving.value
            }
            chat.auth.logout()
            return (times, chat.toasts.toasts.map(\.message), moderation.blockError)
        }

        /// It closes the chat on the page and drops what is written there.
        @Test(arguments: items, [nil, "/blocks", "/instructions"]) func aBlockClosesOnlyThePageOfThePersonWhoBlocked(item: SharedItem, signsOutAt: String?) async {
            let (times, told, _) = await gone(item, signsOutAt: signsOutAt) { await $0.block(auth: $1.auth, toasts: $1.toasts, onGone: $2) }
            #expect(times == (signsOutAt == nil ? 1 : 0))
            #expect(told.count == (signsOutAt == nil ? 1 : 0))
        }

        @Test(arguments: items, [nil, "DELETE", "/instructions"]) func aRemovalClosesOnlyThePageOfThePersonWhoRemoved(item: SharedItem, signsOutAt: String?) async {
            let (times, told, _) = await gone(item, signsOutAt: signsOutAt) { await $0.remove(auth: $1.auth, toasts: $1.toasts, onGone: $2) }
            #expect(times == (signsOutAt == nil ? 1 : 0))
            #expect(told.count == (signsOutAt == nil ? 1 : 0))
        }

        // MARK: Files

        /// Its folder was emptied as its person signed out, before the file was there.
        @Test func aFileThatIsThereAfterItsPersonSignedOutIsDeleted() async throws {
            let chat = PagedChat([:])
            chat.auth.wipeDevice = {}
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("SignedOutPagesTests-\(UUID().uuidString)", isDirectory: true)
            defer { AttachmentFiles.removeAll(root: root) }
            func files() -> [URL] { (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] }
            func download(link: @escaping (String) async throws -> URL) async throws -> URL? {
                try await AttachmentFiles.download(for: chat.auth, named: "report.pdf", session: APIClient.session, root: root, link: link)
            }
            let signed = try #require(URL(string: "https://bucket.s3.amazonaws.com/a/report.pdf"))
            try await onServer({ _ in .status(200, "%PDF") }) {
                chat.signIn(as: "first")
                let file = try #require(try await download { #expect($0 == "token"); return signed })
                #expect(try Data(contentsOf: file) == Data("%PDF".utf8))
                #expect(files().count == 1)
                AttachmentFiles.remove(file, root: root)

                StubServer.isHolding = true
                let late = Task { try await download { _ in signed } }
                await settle { StubServer.asked("report.pdf") == 2 }
                chat.auth.logout()
                chat.signIn(as: "second")
                StubServer.release()
                #expect(try await late.value == nil)
                #expect(files().isEmpty)
                await #expect(throws: APIError.self) { _ = try await download { _ in throw APIError(status: 404, message: "") } }
            }
            chat.auth.logout()
        }

        /// The link is asked for, and the file with it, by the views.
        @Test func aViewDownloadsForThePersonSignedInNow() throws {
            let views = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AI Wrapper/Views")
            for case let file as URL in try #require(FileManager.default.enumerator(at: views, includingPropertiesForKeys: nil)) where file.pathExtension == "swift" {
                let calls = try String(contentsOf: file, encoding: .utf8).components(separatedBy: "AttachmentFiles.download(").dropFirst()
                #expect(calls.allSatisfy { $0.hasPrefix("for: auth") }, "\(file.lastPathComponent)")
            }
        }
    }
}
