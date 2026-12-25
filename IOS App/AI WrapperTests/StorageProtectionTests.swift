import Testing
import Foundation
import UIKit
@testable import AI_Wrapper

/// UA-696: the on-device cache (drafts, memories, history, profile) is unreadable while the device
/// is locked, never in a backup, and gone from disk after logout.
@MainActor
struct StorageProtectionTests {
    private func temporaryFolder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("StorageProtectionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// Every file under `folder` that holds `text`.
    private func files(in folder: URL, containing text: String) -> [String] {
        let needle = Data(text.utf8)
        let enumerator = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)
        return (enumerator?.allObjects as? [URL] ?? []).compactMap { url in
            guard let data = try? Data(contentsOf: url), data.range(of: needle) != nil else { return nil }
            return url.lastPathComponent
        }
    }

    /// The class the file system reports. The simulator keeps none, so there only what was asked
    /// for (`RecordingFileManager`) is checked; a device reports it.
    private func expectComplete(_ url: URL) throws {
        let reported = try FileManager.default.attributesOfItem(atPath: url.path)[.protectionKey] as? FileProtectionType
        if let reported { #expect(reported == .complete, "\(url.lastPathComponent)") }
    }

    private final class RecordingFileManager: FileManager, @unchecked Sendable {
        var protections: [String: FileProtectionType] = [:]

        override func createDirectory(at url: URL, withIntermediateDirectories createIntermediates: Bool, attributes: [FileAttributeKey: Any]? = nil) throws {
            if let protection = attributes?[.protectionKey] as? FileProtectionType { protections[url.lastPathComponent] = protection }
            try super.createDirectory(at: url, withIntermediateDirectories: createIntermediates, attributes: attributes)
        }

        override func setAttributes(_ attributes: [FileAttributeKey: Any], ofItemAtPath path: String) throws {
            if let protection = attributes[.protectionKey] as? FileProtectionType { protections[(path as NSString).lastPathComponent] = protection }
            try super.setAttributes(attributes, ofItemAtPath: path)
        }
    }

    @Test func theCacheFolderIsLockedWithTheDeviceAndLeftOutOfBackups() throws {
        let base = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: base) }
        let folder = base.appendingPathComponent("ProtectedCache", isDirectory: true)
        let files = RecordingFileManager()
        try ProtectedStorage.prepare(folder, fileManager: files)
        #expect(files.protections == ["ProtectedCache": .complete])
        #expect(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        try expectComplete(folder)
    }

    @Test func theStoreAndItsJournalAreProtected() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        var store: CacheStore? = CacheStore(directory: folder)
        #expect(store?.isStandIn == false)
        store?.writeString("draft", key: "c1_prompt_editor_content_conv-1")
        store = nil
        let stored = ProtectedStorage.storeFiles(in: folder)
        #expect(stored.contains { $0.lastPathComponent == ProtectedStorage.storeName })
        // What opening the store sets on every file it finds.
        let files = RecordingFileManager()
        try ProtectedStorage.prepare(folder, fileManager: files)
        for file in stored {
            #expect(files.protections[file.lastPathComponent] == .complete, "\(file.lastPathComponent)")
            try expectComplete(file)
        }
    }

    @Test func theAppsStoreLivesInTheProtectedFolder() throws {
        #expect(CacheStore.shared.directory == ProtectedStorage.defaultDirectory)
        #expect(!CacheStore.shared.isStandIn)
        let folder = ProtectedStorage.defaultDirectory
        #expect(FileManager.default.fileExists(atPath: folder.appendingPathComponent(ProtectedStorage.storeName).path))
        #expect(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        try expectComplete(folder)
        #expect(ProtectedStorage.storeFiles(in: ProtectedStorage.applicationSupport).isEmpty)
    }

    @Test func anUpgradeMovesTheOldStoreWithItsJournal() throws {
        let legacy = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: legacy) }
        var old: CacheStore? = CacheStore(directory: legacy)
        old?.writeString("CU-1", key: StorageSuffix.customerIdGlobal)
        old?.writeString("unsent words", key: "CU-1_prompt_editor_content_conv-1")
        old = nil
        #expect(!ProtectedStorage.storeFiles(in: legacy).isEmpty)

        let folder = legacy.appendingPathComponent("ProtectedCache", isDirectory: true)
        let store = CacheStore(directory: folder, legacyDirectory: legacy)
        #expect(!store.isStandIn)
        #expect(store.readString(StorageSuffix.customerIdGlobal) == "CU-1")
        #expect(store.readString("CU-1_prompt_editor_content_conv-1") == "unsent words")
        #expect(ProtectedStorage.storeFiles(in: legacy).isEmpty)
        for file in ProtectedStorage.storeFiles(in: folder) { try expectComplete(file) }
    }

    @Test func anOldStoreBesideANewOneIsDeleted() throws {
        let legacy = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: legacy) }
        let folder = legacy.appendingPathComponent("ProtectedCache", isDirectory: true)
        var current: CacheStore? = CacheStore(directory: folder)
        current?.writeString("new", key: "k")
        current = nil
        var old: CacheStore? = CacheStore(directory: legacy)
        old?.writeString("old", key: "k")
        old = nil

        let store = CacheStore(directory: folder, legacyDirectory: legacy)
        #expect(store.readString("k") == "new")
        #expect(ProtectedStorage.storeFiles(in: legacy).isEmpty)
    }

    /// Row deletion leaves the text in SQLite's free pages and WAL; logout deletes the files.
    @Test func logoutLeavesNothingOnDisk() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = CacheStore(directory: folder)
        let marker = "unsent-\(UUID().uuidString)"
        store.writeString(marker, key: "c1_prompt_editor_content_conv-1")
        store.write(["a memory about \(marker)"], key: "c1_memories_cache_v1")
        #expect(!files(in: folder, containing: marker).isEmpty)

        store.reset()
        #expect(files(in: folder, containing: marker).isEmpty)
        #expect(store.readString("c1_prompt_editor_content_conv-1") == nil)
        #expect(!store.isStandIn)
        store.writeString("after", key: "k")
        #expect(store.readString("k") == "after")
    }

    @Test func aStoreThatCannotOpenStandsInMemory() throws {
        let base = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: base) }
        let file = base.appendingPathComponent("not-a-folder")
        try Data().write(to: file)
        let store = CacheStore(directory: file.appendingPathComponent("ProtectedCache"))
        #expect(store.isStandIn)
        store.writeString("kept", key: "k")
        #expect(store.readString("k") == "kept")
        store.reopenIfNeeded()
        #expect(store.isStandIn)
    }

    /// Core Data creates the database, -wal and -shm at its own class: each is set once the store
    /// has opened and written, and again after logout's fresh store.
    @Test func everyStoreFileIsSetCompleteAfterTheStoreOpensAndAfterReset() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let files = RecordingFileManager()
        let store = CacheStore(directory: folder, fileManager: files)
        #expect(!store.isStandIn)
        store.writeString("draft", key: "c1_prompt_editor_content_conv-1")
        let name = ProtectedStorage.storeName
        let created = Set(ProtectedStorage.storeFiles(in: folder).map(\.lastPathComponent))
        #expect(created.isSuperset(of: [name, "\(name)-wal", "\(name)-shm"]))
        for file in created { #expect(files.protections[file] == .complete, "\(file)") }

        files.protections = [:]
        store.reset()
        store.writeString("after", key: "k")
        let recreated = Set(ProtectedStorage.storeFiles(in: folder).map(\.lastPathComponent))
        #expect(recreated.contains(name))
        for file in recreated { #expect(files.protections[file] == .complete, "\(file) after reset") }
    }

    @Test func theOldURLCachesFilesAreDeleted() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "keep.txt"] {
            try Data("cached".utf8).write(to: folder.appendingPathComponent(name))
        }
        let blobs = folder.appendingPathComponent("fsCachedData", isDirectory: true)
        try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
        try Data("thumbnail".utf8).write(to: blobs.appendingPathComponent("A1B2"))
        LegacyURLCache.removeFiles(in: folder)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["keep.txt"])
    }

    @Test func theAppsOldURLCacheHoldsNothing() throws {
        let folder = try #require(LegacyURLCache.defaultDirectory)
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("fsCachedData").path))
    }

    /// SQLite's -wal and -shm come back under the same names (a checkpoint, a reopen): every save
    /// sets the class on every store file, not only on names it hasn't seen.
    @Test func everySaveSetsTheClassOnEveryStoreFileAgain() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let files = RecordingFileManager()
        let store = CacheStore(directory: folder, fileManager: files)
        store.writeString("one", key: "k1")
        files.protections = [:]
        store.writeString("two", key: "k2")
        let current = Set(ProtectedStorage.storeFiles(in: folder).map(\.lastPathComponent))
        #expect(current.contains("\(ProtectedStorage.storeName)-wal"))
        for file in current { #expect(files.protections[file] == .complete, "\(file)") }
    }

    private func post(_ name: Notification.Name, on center: NotificationCenter) {
        center.post(name: name, object: nil)
    }

    /// From about 10 s after the device locks, SQLite is refused the `complete` files and touching
    /// the mapped -shm can crash: nothing reaches the store until the files open again.
    @Test func whileTheFilesAreShutChangesWaitInMemory() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let center = NotificationCenter()
        let store = CacheStore(directory: folder, notifications: center)
        store.writeString("before", key: "c1_kept")
        store.writeString("old", key: "c1_draft")

        post(UIApplication.protectedDataWillBecomeUnavailableNotification, on: center)
        #expect(!store.isDataAvailable)
        let marker = "written-while-locked-\(UUID().uuidString)"
        store.writeString(marker, key: "c1_history")
        store.removeAll(withPrefix: "c1_d")
        store.writeString("new", key: "c1_draft_2")
        #expect(store.pending.count == 3)
        // Only what changed meanwhile is known; the store isn't read.
        #expect(store.readString("c1_history") == marker)
        #expect(store.readString("c1_draft") == nil)
        #expect(store.readString("c1_draft_2") == "new")
        #expect(store.readString("c1_kept") == nil)
        #expect(files(in: folder, containing: marker).isEmpty)

        post(UIApplication.protectedDataDidBecomeAvailableNotification, on: center)
        #expect(store.isDataAvailable)
        #expect(store.pending.isEmpty)
        #expect(store.readString("c1_history") == marker)
        #expect(store.readString("c1_draft") == nil)
        #expect(store.readString("c1_draft_2") == "new")
        #expect(store.readString("c1_kept") == "before")
        #expect(!files(in: folder, containing: marker).isEmpty)
    }

    @Test func aLogoutWhileTheFilesAreShutDeletesThemAndStartsAgainOnUnlock() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let center = NotificationCenter()
        let store = CacheStore(directory: folder, notifications: center)
        let marker = "account-\(UUID().uuidString)"
        store.writeString(marker, key: "c1_profile")
        post(UIApplication.protectedDataWillBecomeUnavailableNotification, on: center)
        store.writeString("pending", key: "c1_history")
        store.reset()
        #expect(store.isStandIn)
        #expect(store.pending.isEmpty)
        #expect(ProtectedStorage.storeFiles(in: folder).isEmpty)

        post(UIApplication.protectedDataDidBecomeAvailableNotification, on: center)
        #expect(!store.isStandIn)
        #expect(store.readString("c1_profile") == nil)
        #expect(store.readString("c1_history") == nil)
        #expect(files(in: folder, containing: marker).isEmpty)
        store.writeString("after", key: "k")
        #expect(store.readString("k") == "after")
    }

    @Test func clearingEverythingWhileShutReadsAsEmpty() throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let center = NotificationCenter()
        let store = CacheStore(directory: folder, notifications: center)
        store.writeString("x", key: "c1_a")
        post(UIApplication.protectedDataWillBecomeUnavailableNotification, on: center)
        store.deleteAll()
        #expect(store.readString("c1_a") == nil)
        post(UIApplication.protectedDataDidBecomeAvailableNotification, on: center)
        #expect(store.readString("c1_a") == nil)
    }

    nonisolated private static let runsOnSimulator: Bool = {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }()

    /// The class the files really have. The simulator keeps none, so this runs on a device (a
    /// TestFlight or device test run).
    @Test(.disabled(if: StorageProtectionTests.runsOnSimulator, "the simulator keeps no protection class"))
    func onADeviceEveryStoreFileHasCompleteProtection() throws {
        CacheStore.shared.writeString("device-check", key: "StorageProtectionTests_device")
        defer { CacheStore.shared.remove("StorageProtectionTests_device") }
        let folder = ProtectedStorage.defaultDirectory
        let files = [folder] + ProtectedStorage.storeFiles(in: folder)
        #expect(files.count >= 3)
        for file in files {
            let reported = try FileManager.default.attributesOfItem(atPath: file.path)[.protectionKey] as? FileProtectionType
            #expect(reported == .complete, "\(file.lastPathComponent)")
        }
    }

    @Test func urlLoadsAreCachedInMemoryOnly() {
        #expect(URLCache.shared.diskCapacity == 0)
    }
}
