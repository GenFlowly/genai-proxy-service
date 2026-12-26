import Foundation
import SwiftData
import UIKit

/// The on-device cache's folder, in Application Support: unreadable while the device is locked
/// (`complete`) and left out of backups. Core Data creates the database, its -wal and -shm with its
/// own default class (readable from the first unlock on), not the folder's, and a file moved in
/// keeps the class it had, so every store file is set to `complete` before the store opens, once it
/// has, and after every save: setting a class opens and closes the file, which drops this process's
/// POSIX locks on it, and no other process opens this store.
nonisolated enum ProtectedStorage {
    static let protection = FileProtectionType.complete
    static let storeName = "default.store"
    /// Core Data's folder beside the store, for data it keeps outside the database.
    static let supportFolderName = ".default_SUPPORT"

    static var applicationSupport: URL { URL.applicationSupportDirectory }
    static var defaultDirectory: URL { applicationSupport.appendingPathComponent("ProtectedCache", isDirectory: true) }

    /// Creates `directory` if needed, then sets the protection on it and its store files and
    /// leaves it out of backups.
    static func prepare(_ directory: URL, fileManager: FileManager = .default) throws {
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.protectionKey: protection])
        for url in [directory] + storeFiles(in: directory, fileManager: fileManager) {
            try fileManager.setAttributes([.protectionKey: protection], ofItemAtPath: url.path)
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var folder = directory
        try folder.setResourceValues(values)
    }

    /// Sets `complete` on every store file whose name isn't in `skipping`; returns the names set.
    @discardableResult
    static func protectStoreFiles(in directory: URL, skipping: Set<String> = [], fileManager: FileManager = .default) -> Set<String> {
        var protected: Set<String> = []
        for file in storeFiles(in: directory, fileManager: fileManager) where !skipping.contains(file.lastPathComponent) {
            if (try? fileManager.setAttributes([.protectionKey: protection], ofItemAtPath: file.path)) != nil {
                protected.insert(file.lastPathComponent)
            }
        }
        return protected
    }

    /// The store's database, its `-wal` and `-shm`, and Core Data's support folder.
    static func storeFiles(in directory: URL, fileManager: FileManager = .default) -> [URL] {
        let names = (try? fileManager.contentsOfDirectory(atPath: directory.path)) ?? []
        return names
            .filter { $0.hasPrefix(storeName) || $0 == supportFolderName }
            .map { directory.appendingPathComponent($0) }
    }

    /// Moves the store an earlier build kept in `legacyDirectory` into `directory`, before anything
    /// opens either. A move that fails part way, or a store already there, leaves no old copy: it is
    /// a cache the server fills again.
    static func moveLegacyStore(from legacyDirectory: URL, to directory: URL, fileManager: FileManager = .default) {
        let legacy = storeFiles(in: legacyDirectory, fileManager: fileManager)
        guard !legacy.isEmpty else { return }
        defer { legacy.forEach { try? fileManager.removeItem(at: $0) } }
        guard storeFiles(in: directory, fileManager: fileManager).isEmpty else { return }
        do {
            for file in legacy {
                try fileManager.moveItem(at: file, to: directory.appendingPathComponent(file.lastPathComponent))
            }
        } catch {
            removeStore(in: directory, fileManager: fileManager)
        }
    }

    static func removeStore(in directory: URL, fileManager: FileManager = .default) {
        storeFiles(in: directory, fileManager: fileManager).forEach { try? fileManager.removeItem(at: $0) }
    }
}

/// Owns the SwiftData stack. All on-device cache (history, notes, instructions,
/// catalogs, drafts, preferences) persists here, so lists paint instantly on launch
/// and read offline; every `@Model` type must be listed in `models`.
@MainActor
final class CacheStore {
    static let shared = CacheStore(directory: ProtectedStorage.defaultDirectory, legacyDirectory: ProtectedStorage.applicationSupport)

    private(set) var container: ModelContainer
    var context: ModelContext { container.mainContext }
    /// Where the store's files are; nil for a store in memory.
    let directory: URL?
    private let fileManager: FileManager
    /// The store on disk couldn't open, as when iOS launches the app before the device is first
    /// unlocked and the files are still shut, so one in memory stands in until `reopenIfNeeded`.
    private(set) var isStandIn = false
    /// False from just before iOS shuts `complete` files (about 10 s after the device locks) until
    /// it opens them again. Meanwhile nothing reads or writes the store: SQLite would be refused,
    /// and touching its memory-mapped -shm can crash the app. Changes wait in `pending`.
    private(set) var isDataAvailable = true
    /// Changes made while the files were shut, oldest first, written when they open again.
    private(set) var pending: [PendingChange] = []
    private var observers: [NSObjectProtocol] = []

    enum PendingChange: Equatable {
        case write(key: String, data: Data, version: Int?)
        case remove(key: String)
        case removeAll(prefix: String)
        case removeEverything
    }

    static let models: [any PersistentModel.Type] = [
        CacheEntry.self
    ]
    private static var schema: Schema { Schema(models) }

    /// `inMemory` is used by unit tests so they never touch the on-disk store.
    init(inMemory: Bool) throws {
        fileManager = .default
        if inMemory {
            directory = nil
            container = try Self.memoryContainer()
        } else {
            directory = ProtectedStorage.defaultDirectory
            container = try Self.diskContainer(in: ProtectedStorage.defaultDirectory, fileManager: .default)
        }
        container.mainContext.autosaveEnabled = false
    }

    /// `legacyDirectory`: where an earlier build kept the store, moved in before it opens.
    /// `notifications` posts UIApplication's protected-data notifications.
    init(directory: URL, legacyDirectory: URL? = nil, fileManager: FileManager = .default, notifications: NotificationCenter = .default) {
        self.directory = directory
        self.fileManager = fileManager
        if let legacyDirectory, (try? ProtectedStorage.prepare(directory, fileManager: fileManager)) != nil {
            ProtectedStorage.moveLegacyStore(from: legacyDirectory, to: directory, fileManager: fileManager)
        }
        do {
            container = try Self.diskContainer(in: directory, fileManager: fileManager)
        } catch {
            container = Self.standIn()
            isStandIn = true
            AppObservability.capture(error, context: ["where": "CacheStore.open"])
        }
        // Every change is saved by `save()`, so none waits for a save iOS would run while the files are shut.
        container.mainContext.autosaveEnabled = false
        func observe(_ name: Notification.Name, _ handle: @escaping (CacheStore) -> Void) {
            observers.append(notifications.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    handle(self)
                }
            })
        }
        observe(UIApplication.protectedDataWillBecomeUnavailableNotification) { $0.protectedDataAvailability(false) }
        observe(UIApplication.protectedDataDidBecomeAvailableNotification) { $0.protectedDataAvailability(true) }
    }

    private static func diskContainer(in directory: URL, fileManager: FileManager) throws -> ModelContainer {
        try ProtectedStorage.prepare(directory, fileManager: fileManager)
        let configuration = ModelConfiguration(schema: schema, url: directory.appendingPathComponent(ProtectedStorage.storeName))
        let container = try ModelContainer(for: schema, configurations: [configuration])
        container.mainContext.autosaveEnabled = false
        ProtectedStorage.protectStoreFiles(in: directory, fileManager: fileManager)
        return container
    }

    private static func memoryContainer() throws -> ModelContainer {
        try ModelContainer(for: schema, configurations: [ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)])
    }

    private static func standIn() -> ModelContainer {
        do { return try memoryContainer() }
        catch { fatalError("CacheStore: failed to create ModelContainer — \(error)") }
    }

    /// The device locked or unlocked. When the files open again, the store reopens if it had to
    /// stand in and the changes made meanwhile are written.
    func protectedDataAvailability(_ available: Bool) {
        guard available != isDataAvailable else { return }
        isDataAvailable = available
        guard available else { return }
        reopenIfNeeded()
        writePending()
    }

    /// Back on disk once the files can open. What the stand-in held is dropped; the server fills it again.
    func reopenIfNeeded() {
        guard isStandIn, isDataAvailable, let directory,
              let disk = try? Self.diskContainer(in: directory, fileManager: fileManager) else { return }
        container = disk
        isStandIn = false
    }

    /// Logout: the store's files go and an empty store starts. A row deleted inside SQLite stays
    /// readable in its free pages and its WAL until they are reused; a deleted file takes its
    /// encryption key with it. While the files are shut, the new store waits for them to open.
    func reset() {
        pending = []
        guard let directory else {
            deleteAll()
            return
        }
        if isDataAvailable { deleteAll() }
        // The store on disk is let go before its files are.
        container = Self.standIn()
        isStandIn = true
        ProtectedStorage.removeStore(in: directory, fileManager: fileManager)
        reopenIfNeeded()
    }

    func save() {
        guard isDataAvailable, context.hasChanges else { return }
        do { try context.save() }
        catch { AppObservability.capture(error, context: ["where": "CacheStore.save"]) }
        protectFiles()
    }

    /// Core Data and SQLite create and re-create the -wal and -shm (on a checkpoint, a reopen) at
    /// their own class, under the same names: after every save, every store file gets it again.
    private func protectFiles() {
        guard let directory, !isStandIn else { return }
        ProtectedStorage.protectStoreFiles(in: directory, fileManager: fileManager)
    }

    private func writePending() {
        guard isDataAvailable, !pending.isEmpty else { return }
        let changes = pending
        pending = []
        for change in changes {
            switch change {
            case .write(let key, let data, let version): put(data, key: key, version: version)
            case .remove(let key): if let existing = entry(key) { context.delete(existing) }
            case .removeAll(let prefix): entries(withPrefix: prefix).forEach { context.delete($0) }
            case .removeEverything: CacheStore.models.forEach { try? context.delete(model: $0) }
            }
        }
        save()
    }

    // MARK: - Key/value

    private func entry(_ key: String) -> CacheEntry? {
        var descriptor = FetchDescriptor<CacheEntry>(predicate: #Predicate { $0.key == key })
        descriptor.fetchLimit = 1
        return try? context.fetch(descriptor).first
    }

    private func entries(withPrefix prefix: String) -> [CacheEntry] {
        (try? context.fetch(FetchDescriptor<CacheEntry>(predicate: #Predicate { $0.key.starts(with: prefix) }))) ?? []
    }

    /// A key's stored bytes and version. While the files are shut: what a change made meanwhile
    /// left, or nothing, never the store.
    private func stored(_ key: String) -> (data: Data, version: Int?)? {
        for change in pending.reversed() {
            switch change {
            case .write(key: key, data: let data, version: let version): return (data, version)
            case .remove(key: key): return nil
            case .removeAll(let prefix) where key.hasPrefix(prefix): return nil
            case .removeEverything: return nil
            default: continue
            }
        }
        guard isDataAvailable, let entry = entry(key) else { return nil }
        return (entry.data, entry.version)
    }

    private func put(_ data: Data, key: String, version: Int?) {
        if let existing = entry(key) {
            existing.data = data
            existing.version = version
            existing.updatedAt = Date()
        } else {
            context.insert(CacheEntry(key: key, data: data, version: version))
        }
    }

    func read<T: Decodable>(_ type: T.Type = T.self, key: String) -> T? {
        guard let stored = stored(key) else { return nil }
        return try? JSONDecoder().decode(T.self, from: stored.data)
    }

    func readEnvelope<T: Decodable>(_ type: T.Type = T.self, key: String) -> (value: T, version: Int?)? {
        guard let stored = stored(key), let value = try? JSONDecoder().decode(T.self, from: stored.data) else { return nil }
        return (value, stored.version)
    }

    func write(_ value: some Encodable, key: String, version: Int? = nil) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        guard isDataAvailable else {
            pending.append(.write(key: key, data: data, version: version))
            return
        }
        put(data, key: key, version: version)
        save()
    }

    func readString(_ key: String) -> String? {
        read(String.self, key: key)
    }

    func writeString(_ value: String?, key: String) {
        if let value { write(value, key: key) } else { remove(key) }
    }

    func remove(_ key: String) {
        guard isDataAvailable else {
            pending.append(.remove(key: key))
            return
        }
        if let existing = entry(key) {
            context.delete(existing)
            save()
        }
    }

    func removeAll(withPrefix prefix: String) {
        guard isDataAvailable else {
            pending.append(.removeAll(prefix: prefix))
            return
        }
        entries(withPrefix: prefix).forEach { context.delete($0) }
        save()
    }

    /// Deletes every row in place; `reset` also deletes the files.
    func deleteAll() {
        guard isDataAvailable else {
            pending = [.removeEverything]
            return
        }
        for model in CacheStore.models {
            try? context.delete(model: model)
        }
        save()
    }
}

/// Earlier builds let `URLSession.shared` keep responses on disk, attachment thumbnails among them.
/// The cache now lives in memory; its old files go at launch, before anything opens them.
nonisolated enum LegacyURLCache {
    static let names = ["Cache.db", "Cache.db-wal", "Cache.db-shm", "fsCachedData"]

    /// `Library/Caches/<bundle id>`, where `URLCache.shared` kept them.
    static var defaultDirectory: URL? {
        Bundle.main.bundleIdentifier.map { URL.cachesDirectory.appendingPathComponent($0, isDirectory: true) }
    }

    static func removeFiles(in directory: URL? = defaultDirectory, fileManager: FileManager = .default) {
        guard let directory else { return }
        for name in names { try? fileManager.removeItem(at: directory.appendingPathComponent(name)) }
    }
}

/// Older builds cached account data in UserDefaults, which only logout cleared. It lives in
/// SwiftData now, so an upgraded install shouldn't keep those copies on disk.
enum LegacyDefaults {
    private static let globalKeys: Set<String> = [StorageSuffix.customerIdGlobal]
    private static let customerKeySuffixes = [
        "_ai_preferences", "_ai_vendor_models", "_instructions", "_selected_agent_id",
        "_selected_instruction_id", "_system_prompt", "_vendor_api_key_statuses"
    ]

    static func removeStaleValues(from defaults: UserDefaults = .standard) {
        for key in defaults.dictionaryRepresentation().keys
        where globalKeys.contains(key) || customerKeySuffixes.contains(where: key.hasSuffix) {
            defaults.removeObject(forKey: key)
        }
    }
}

/// Everything the app keeps on this device for a signed-in user. Mirrors the web's
/// `localStorage.clear()` + `queryClient.clear()`. Theme is the one survivor: it's a device
/// display preference (storageKeys.ts).
enum LocalSessionData {
    /// `completion` runs once all of it is gone, the URL cache included.
    static func wipe(
        defaults: UserDefaults = .standard,
        domain: String? = Bundle.main.bundleIdentifier,
        temporaryDirectory: URL = FileManager.default.temporaryDirectory,
        completion: @escaping @Sendable () -> Void = {}
    ) {
        let theme = defaults.string(forKey: "theme")
        if let domain { defaults.removePersistentDomain(forName: domain) }
        if let theme { defaults.set(theme, forKey: "theme") }

        CacheStore.shared.reset()

        HTTPCookieStorage.shared.removeCookies(since: .distantPast)

        MarkdownParser.clearCache()
        MathRenderer.clearCache()

        // Files from the pickers.
        let fileManager = FileManager.default
        for file in (try? fileManager.contentsOfDirectory(at: temporaryDirectory, includingPropertiesForKeys: nil)) ?? [] {
            try? fileManager.removeItem(at: file)
        }

        // `AsyncImage` keeps images in the shared session's URL cache, attachments among them.
        // `URLCache.removeAllCachedResponses()` can return and leave a response there for good.
        // Resetting the session empties its cache, cookies and credentials, then calls back.
        URLSession.shared.reset(completionHandler: completion)
    }
}

