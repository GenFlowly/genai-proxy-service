import Foundation
import UniformTypeIdentifiers

/// A person's attachment opened inside the app. Safari would keep its signed link in its history
/// and the file in its cache; here it is downloaded with a session that keeps nothing (no cache,
/// cookies or credentials) into a folder of its own under tmp, unreadable while the device is
/// locked, and deleted when the preview closes, at every launch and at logout.
nonisolated enum AttachmentFiles {
    static var root: URL { FileManager.default.temporaryDirectory.appendingPathComponent("Attachments", isDirectory: true) }

    static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        #if DEBUG
        // `--mock-backend`: the fixture account's attachments come from Debug fixtures too.
        if DebugBackend.isEnabled { configuration.protocolClasses = [DebugBackend.self] }
        #endif
        return URLSession(configuration: configuration)
    }()

    /// The file's own name, cut to its last path component so a name from the server can't reach
    /// outside its folder, or `fallback`; with the media type's extension when it has none, since the
    /// preview tells the type by it.
    static func fileName(_ name: String?, mediaType: String?, fallback: String) -> String {
        var last = ((name ?? "") as NSString).lastPathComponent
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: CharacterSet(charactersIn: ".").union(.whitespacesAndNewlines))
        if last.isEmpty || last == "/" { last = fallback }
        if (last as NSString).pathExtension.isEmpty, let ext = mediaType.flatMap({ UTType(mimeType: $0) })?.preferredFilenameExtension {
            last += ".\(ext)"
        }
        return last
    }

    /// Downloads a signed link (http or https only) into a new folder under `root`; `remove` deletes it.
    static func download(_ url: URL, named name: String, session: URLSession = session, root: URL = root) async throws -> URL {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { throw URLError(.unsupportedURL) }
        let (data, response) = try await session.data(from: url)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            throw URLError(.badServerResponse)
        }
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        let file = folder.appendingPathComponent(name)
        try data.write(to: file, options: [.completeFileProtection])
        return file
    }

    /// The same for the person signed in now, by the `link` that the server gives them. Nil once they have signed out: every
    /// file of theirs is deleted by then, and this one too.
    @MainActor static func download(
        for auth: AuthStore, named name: String, session: URLSession = session, root: URL = root, link: (_ token: String) async throws -> URL
    ) async throws -> URL? {
        var file: URL?
        guard let answer = await auth.ask({ file = try await download(try await link($0), named: name, session: session, root: root) }) else {
            if let file { remove(file, root: root) }
            return nil
        }
        try answer.get()
        return file
    }

    /// Deletes a downloaded file's folder.
    static func remove(_ file: URL, root: URL = root) {
        let folder = file.deletingLastPathComponent()
        guard folder.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL else { return }
        try? FileManager.default.removeItem(at: folder)
    }

    static func removeAll(root: URL = root) {
        try? FileManager.default.removeItem(at: root)
    }
}
