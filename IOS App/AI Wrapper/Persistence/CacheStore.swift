import Foundation
import SwiftData

/// The on-device cache's folder, in Application Support: unreadable while the device is locked
/// (`complete`) and left out of backups. Files SQLite creates in it take the folder's class; a file
/// moved in keeps its own, so `prepare` sets it on every store file. It never touches a file of an
/// open store: opening and closing a file SQLite has open drops SQLite's locks on it.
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
    /// The store on disk couldn't open, as when iOS launches the app before the device is first
    /// unlocked and the files are still shut, so one in memory stands in until `reopenIfNeeded`.
    private(set) var isStandIn = false

    static let models: [any PersistentModel.Type] = [
        CacheEntry.self
    ]
    private static var schema: Schema { Schema(models) }

    /// `inMemory` is used by unit tests so they never touch the on-disk store.
    init(inMemory: Bool) throws {
        directory = inMemory ? nil : ProtectedStorage.defaultDirectory
        container = try directory.map(Self.diskContainer(in:)) ?? Self.memoryContainer()
    }

    /// `legacyDirectory`: where an earlier build kept the store, moved in before it opens.
    init(directory: URL, legacyDirectory: URL? = nil) {
        self.directory = directory
        if let legacyDirectory, (try? ProtectedStorage.prepare(directory)) != nil {
            ProtectedStorage.moveLegacyStore(from: legacyDirectory, to: directory)
        }
        do {
            container = try Self.diskContainer(in: directory)
        } catch {
            container = Self.standIn()
            isStandIn = true
            AppObservability.capture(error, context: ["where": "CacheStore.open"])
        }
    }

    private static func diskContainer(in directory: URL) throws -> ModelContainer {
        try ProtectedStorage.prepare(directory)
        let configuration = ModelConfiguration(schema: schema, url: directory.appendingPathComponent(ProtectedStorage.storeName))
        return try ModelContainer(for: schema, configurations: [configuration])
    }

    private static func memoryContainer() throws -> ModelContainer {
        try ModelContainer(for: schema, configurations: [ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)])
    }

    private static func standIn() -> ModelContainer {
        do { return try memoryContainer() }
        catch { fatalError("CacheStore: failed to create ModelContainer — \(error)") }
    }

    /// Back on disk once the files can open. What the stand-in held is dropped; the server fills it again.
    func reopenIfNeeded() {
        guard isStandIn, let directory, let disk = try? Self.diskContainer(in: directory) else { return }
        container = disk
        isStandIn = false
    }

    /// Logout: the store's files go and an empty store starts. A row deleted inside SQLite stays
    /// readable in its free pages and its WAL until they are reused; a deleted file takes its
    /// encryption key with it.
    func reset() {
        deleteAll()
        guard let directory else { return }
        // The store on disk is let go before its files are.
        container = Self.standIn()
        isStandIn = true
        ProtectedStorage.removeStore(in: directory)
        reopenIfNeeded()
    }

    func save() {
        guard context.hasChanges else { return }
        do { try context.save() }
        catch { AppObservability.capture(error, context: ["where": "CacheStore.save"]) }
    }

    // MARK: - Key/value

    private func entry(_ key: String) -> CacheEntry? {
        var descriptor = FetchDescriptor<CacheEntry>(predicate: #Predicate { $0.key == key })
        descriptor.fetchLimit = 1
        return try? context.fetch(descriptor).first
    }

    func read<T: Decodable>(_ type: T.Type = T.self, key: String) -> T? {
        guard let entry = entry(key) else { return nil }
        return try? JSONDecoder().decode(T.self, from: entry.data)
    }

    func readEnvelope<T: Decodable>(_ type: T.Type = T.self, key: String) -> (value: T, version: Int?)? {
        guard let entry = entry(key), let value = try? JSONDecoder().decode(T.self, from: entry.data) else { return nil }
        return (value, entry.version)
    }

    func write(_ value: some Encodable, key: String, version: Int? = nil) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        if let existing = entry(key) {
            existing.data = data
            existing.version = version
            existing.updatedAt = Date()
        } else {
            context.insert(CacheEntry(key: key, data: data, version: version))
        }
        save()
    }

    func readString(_ key: String) -> String? {
        read(String.self, key: key)
    }

    func writeString(_ value: String?, key: String) {
        if let value { write(value, key: key) } else { remove(key) }
    }

    func remove(_ key: String) {
        if let existing = entry(key) {
            context.delete(existing)
            save()
        }
    }

    func removeAll(withPrefix prefix: String) {
        let matches = (try? context.fetch(FetchDescriptor<CacheEntry>(predicate: #Predicate { $0.key.starts(with: prefix) }))) ?? []
        matches.forEach { context.delete($0) }
        save()
    }

    /// Deletes every row in place;  also deletes the files.
    func deleteAll() {
        for model in CacheStore.models {
            try? context.delete(model: model)
        }
        save()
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

