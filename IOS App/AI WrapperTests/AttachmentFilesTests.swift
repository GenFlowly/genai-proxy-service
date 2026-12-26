import Testing
import Foundation
@testable import AI_Wrapper

/// Answers every request with a fixed body, so a download never leaves the test.
private final class FixedResponse: URLProtocol {
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var body = Data("%PDF-1.7 attachment".utf8)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Self.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// UA-712: an attachment opens inside the app from a protected temporary file, never in Safari.
@Suite(.serialized)
struct AttachmentFilesTests {
    private func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FixedResponse.self]
        return URLSession(configuration: configuration)
    }

    private func temporaryRoot() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("AttachmentFilesTests-\(UUID().uuidString)", isDirectory: true)
    }

    private let signed = URL(string: "https://bucket.s3.amazonaws.com/a/report.pdf?X-Amz-Signature=abc")!

    @Test func theSessionKeepsNothing() {
        let configuration = AttachmentFiles.session.configuration
        #expect(configuration.urlCache == nil)
        #expect(configuration.httpCookieStorage == nil)
        #expect(configuration.urlCredentialStorage == nil)
        #expect(!configuration.httpShouldSetCookies)
        #expect(configuration.requestCachePolicy == .reloadIgnoringLocalCacheData)
    }

    @Test func aFileGoesIntoAFolderOfItsOwnAndLeavesWithIt() async throws {
        let root = temporaryRoot()
        defer { AttachmentFiles.removeAll(root: root) }
        FixedResponse.status = 200
        let file = try await AttachmentFiles.download(signed, named: "report.pdf", session: session(), root: root)
        #expect(file.lastPathComponent == "report.pdf")
        #expect(file.deletingLastPathComponent().deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL)
        #expect(try Data(contentsOf: file) == FixedResponse.body)
        let other = try await AttachmentFiles.download(signed, named: "report.pdf", session: session(), root: root)
        #expect(other.deletingLastPathComponent() != file.deletingLastPathComponent())

        AttachmentFiles.remove(file, root: root)
        #expect(!FileManager.default.fileExists(atPath: file.deletingLastPathComponent().path))
        #expect(FileManager.default.fileExists(atPath: other.path))
        AttachmentFiles.removeAll(root: root)
        #expect(!FileManager.default.fileExists(atPath: root.path))
    }

    @Test func aFailedDownloadWritesNothing() async {
        let root = temporaryRoot()
        defer { AttachmentFiles.removeAll(root: root) }
        FixedResponse.status = 403
        defer { FixedResponse.status = 200 }
        await #expect(throws: URLError.self) {
            try await AttachmentFiles.download(signed, named: "report.pdf", session: session(), root: root)
        }
        #expect(!FileManager.default.fileExists(atPath: root.path))
    }

    @Test func onlyWebLinksAreDownloaded() async {
        await #expect(throws: URLError.self) {
            try await AttachmentFiles.download(URL(string: "file:///etc/hosts")!, named: "hosts", session: session(), root: temporaryRoot())
        }
    }

    @Test func removeDeletesOnlyAnAttachmentsOwnFolder() throws {
        let root = temporaryRoot()
        let elsewhere = temporaryRoot().appendingPathComponent("keep", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: elsewhere.deletingLastPathComponent()) }
        AttachmentFiles.remove(elsewhere.appendingPathComponent("file.pdf"), root: root)
        #expect(FileManager.default.fileExists(atPath: elsewhere.path))
    }

    @Test func aNameFromTheServerStaysInsideItsFolder() {
        #expect(AttachmentFiles.fileName("../../Library/Preferences/x.plist", mediaType: nil, fallback: "attachment") == "x.plist")
        #expect(AttachmentFiles.fileName("..", mediaType: "application/pdf", fallback: "document") == "document.pdf")
        #expect(AttachmentFiles.fileName(nil, mediaType: "image/png", fallback: "image") == "image.png")
        #expect(AttachmentFiles.fileName("scan", mediaType: "image/jpeg", fallback: "image") == "scan.jpeg")
        #expect(AttachmentFiles.fileName("lab results.pdf", mediaType: "application/pdf", fallback: "document") == "lab results.pdf")
        #expect(AttachmentFiles.fileName("a:b.pdf", mediaType: nil, fallback: "document") == "a_b.pdf")
    }

    nonisolated private static let runsOnSimulator: Bool = {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }()

    /// The class the folder and file really have; the simulator keeps none, a device does.
    @Test(.disabled(if: AttachmentFilesTests.runsOnSimulator, "the simulator keeps no protection class"))
    func onADeviceADownloadHasCompleteProtection() async throws {
        let root = temporaryRoot()
        defer { AttachmentFiles.removeAll(root: root) }
        FixedResponse.status = 200
        let file = try await AttachmentFiles.download(signed, named: "report.pdf", session: session(), root: root)
        for url in [file.deletingLastPathComponent(), file] {
            let reported = try FileManager.default.attributesOfItem(atPath: url.path)[.protectionKey] as? FileProtectionType
            #expect(reported == .complete, "\(url.lastPathComponent)")
        }
    }

    @Test func theAppStartsWithNoAttachmentLeft() {
        #expect(!FileManager.default.fileExists(atPath: AttachmentFiles.root.path))
    }
}
