import Combine
import SwiftUI
import UIKit
import WebKit

/// Renders LaTeX with KaTeX, the engine and version the web app uses, so math matches the web.
/// One web view, kept behind the app's content, typesets each formula and is snapshotted into a
/// black-on-clear image that callers tint as a template. Rendering is asynchronous: a miss queues
/// the formula and reports `.pending`, and `revision` changes once the queue drains so views
/// showing a stand-in lay out again.
///
/// The LaTeX is model output: it reaches the page only as a `callAsyncJavaScript` argument, the
/// page's CSP allows no fetch of any kind, the web view navigates nowhere but its own page, and
/// it keeps no website data.
@MainActor
final class KaTeXRenderer: NSObject, ObservableObject, WKNavigationDelegate {
    static let shared = KaTeXRenderer()

    enum Result {
        case image(UIImage)
        case pending
        /// KaTeX can't parse it either, or the page couldn't run.
        case failed
    }

    @Published private(set) var revision = 0

    private struct Job: Hashable {
        let latex: String
        let fontSize: CGFloat
        let display: Bool

        var key: NSString { "\(display ? "D" : "I")\(fontSize)|\(latex)" as NSString }
    }

    /// Big enough that a formula's snapshot never falls outside the web view; it grows for
    /// anything wider.
    private static let canvas = CGSize(width: 1600, height: 1200)

    private let images = NSCache<NSString, UIImage>()
    private var failures = Set<Job>()
    private var queue: [Job] = []
    private var queued = Set<Job>()
    private var webView: WKWebView?
    /// The web view's own window, below the app's and never key, so nothing that walks the app's
    /// windows or a window's views meets it.
    private var host: UIWindow?
    private var loaded = false
    /// The render in progress; a result that comes back under another token is dropped.
    private var inFlight: UUID?
    private var attempts: [Job: Int] = [:]

    /// A render that hasn't answered by then has a web view that can't paint (its window went
    /// away, its process hung): the web view is replaced and the formula tried again.
    private static let renderTimeout: UInt64 = 10_000_000_000
    private static let maxAttempts = 3

    /// `fontSize` is the formula's own size, `.katex`'s em already applied.
    func render(latex: String, fontSize: CGFloat, display: Bool) -> Result {
        let job = Job(latex: latex, fontSize: fontSize, display: display)
        if let image = images.object(forKey: job.key) { return .image(image) }
        if failures.contains(job) { return .failed }
        if queued.insert(job).inserted {
            queue.append(job)
            // Callers are view bodies; the web view and its window must not change mid-update.
            Task { pump() }
        }
        return .pending
    }

    /// Sign-out: formulas are account content, in this cache and in the page.
    func clear() {
        images.removeAllObjects()
        failures.removeAll()
        queue.removeAll()
        queued.removeAll()
        attempts.removeAll()
        inFlight = nil
        discardWebView()
    }

    private func discardWebView() {
        webView?.navigationDelegate = nil
        webView?.removeFromSuperview()
        webView = nil
        host?.isHidden = true
        host = nil
        loaded = false
    }

    private func pump() {
        guard inFlight == nil, !queue.isEmpty else { return }
        guard let webView = attachedWebView() else {
            Task {
                try? await Task.sleep(nanoseconds: 100_000_000)
                pump()
            }
            return
        }
        guard loaded else { return }
        let job = queue.removeFirst()
        let token = UUID()
        inFlight = token
        Task {
            let finished = await render(job, in: webView)
            complete(token, job, finished: finished)
        }
        Task {
            try? await Task.sleep(nanoseconds: Self.renderTimeout)
            guard inFlight == token else { return }
            discardWebView()
            complete(token, job, finished: false)
        }
    }

    /// `finished` false: the web view went away mid-render, so the formula is tried again, up to
    /// `maxAttempts`, after which it is left to the fallback.
    private func complete(_ token: UUID, _ job: Job, finished: Bool) {
        guard inFlight == token else { return }
        inFlight = nil
        if finished {
            queued.remove(job)
            attempts[job] = nil
        } else if attempts[job, default: 0] + 1 >= Self.maxAttempts {
            failures.insert(job)
            queued.remove(job)
            attempts[job] = nil
        } else {
            attempts[job, default: 0] += 1
            queue.insert(job, at: 0)
        }
        if queue.isEmpty { revision += 1 }
        pump()
    }

    /// WebKit only paints a web view that is in a visible window, so it gets a window of its own
    /// behind the app's. A web view whose window has gone is replaced.
    private func attachedWebView() -> WKWebView? {
        if let webView, webView.window != nil { return webView }
        discardWebView()
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first,
              let html = NSDataAsset(name: "katex").flatMap({ String(data: $0.data, encoding: .utf8) })
        else { return nil }
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: Self.canvas)
        window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue - 1)
        window.backgroundColor = .clear
        window.isUserInteractionEnabled = false
        window.accessibilityElementsHidden = true
        window.rootViewController = UIViewController()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: CGRect(origin: .zero, size: Self.canvas), configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        // Safe-area insets would shift the page under the snapshot rect.
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        view.navigationDelegate = self
        window.rootViewController?.view.addSubview(view)
        window.isHidden = false
        view.loadHTMLString(html, baseURL: nil)
        webView = view
        host = window
        return view
    }

    /// False when the web process died mid-render: the job goes back in the queue for the next web view.
    private func render(_ job: Job, in webView: WKWebView) async -> Bool {
        do {
            let value = try await webView.callAsyncJavaScript(
                "return await renderMath(tex, display, size, color)",
                arguments: ["tex": job.latex, "display": job.display, "size": Double(job.fontSize), "color": "#000000"],
                contentWorld: .page
            )
            guard let box = value as? [String: Any],
                  (box["error"] as? Bool) == false,
                  let left = (box["left"] as? NSNumber)?.doubleValue,
                  let top = (box["top"] as? NSNumber)?.doubleValue,
                  let right = (box["right"] as? NSNumber)?.doubleValue,
                  let bottom = (box["bottom"] as? NSNumber)?.doubleValue,
                  let baseline = (box["baseline"] as? NSNumber)?.doubleValue,
                  right > left, bottom > top
            else {
                failures.insert(job)
                return true
            }
            let rect = CGRect(x: left, y: top, width: right - left, height: bottom - top)
            if rect.maxX > webView.frame.width || rect.maxY > webView.frame.height {
                webView.frame.size = CGSize(width: max(webView.frame.width, rect.maxX + 32), height: max(webView.frame.height, rect.maxY + 32))
                host?.frame.size = webView.frame.size
            }
            let snapshotConfiguration = WKSnapshotConfiguration()
            snapshotConfiguration.rect = rect
            snapshotConfiguration.afterScreenUpdates = true
            let snapshot = try await webView.takeSnapshot(configuration: snapshotConfiguration)
            guard webView === self.webView else { return false }
            images.setObject(snapshot.withBaselineOffset(fromBottom: bottom - baseline), forKey: job.key)
        } catch {
            guard webView === self.webView else { return false }
            failures.insert(job)
        }
        return true
    }


    /// The page is loaded from a string; anything else it tries to open is refused.
    nonisolated func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        MainActor.assumeIsolated {
            decisionHandler(navigationAction.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
        }
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        MainActor.assumeIsolated {
            guard webView === self.webView else { return }
            loaded = true
            pump()
        }
    }

    nonisolated func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        MainActor.assumeIsolated {
            guard webView === self.webView else { return }
            discardWebView()
            pump()
        }
    }
}
