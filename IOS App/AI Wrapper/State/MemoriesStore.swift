import Foundation
import Combine

/// The Memory page's data (src/hooks/queries/useMemories.ts + memoriesService.ts): every
/// memory and the projects they can apply in. The last known list paints first and a fresh
/// fetch replaces it on every visit, since the assistant keeps learning in the background;
/// each mutation writes its result into the list and the cache itself.
@MainActor
final class MemoriesStore: ObservableObject {
    @Published var memories: [CustomerMemory] = []
    @Published var projects: [Project] = []
    @Published var isLoading = false
    @Published var loadFailed = false

    private weak var auth: AuthStore?
    private weak var history: HistoryStore?

    func configure(auth: AuthStore, history: HistoryStore) {
        self.auth = auth
        self.history = history
    }

    /// Logout wipe.
    func clear() {
        memories = []
        projects = []
        loadFailed = false
        isLoading = false
    }

    private var cacheKey: String? {
        auth?.customerId.map { StorageSuffix.customerKey($0, StorageSuffix.memories) }
    }

    var counts: [String: Int] { memoryCounts(memories) }

    func projectName(_ id: String) -> String {
        projects.first { $0.projectId == id }?.name
            ?? history?.projects.first { $0.projectId == id }?.name
            ?? L("memoryPage.scopes.unknownProject")
    }

    func load() async {
        if memories.isEmpty, let key = cacheKey, let cached = CacheStore.shared.read([CustomerMemory].self, key: key) {
            memories = cached
        }
        if projects.isEmpty, let known = history?.projects, !known.isEmpty {
            projects = known
        }
        guard let auth, auth.isAuthenticated else { return }
        isLoading = true
        async let fetchedProjects = auth.ask { try await ConversationHistoryService.getProjects(token: $0) }
        guard let list = await auth.ask({ try await MemoriesService.list(token: $0) }) else { return }
        do {
            memories = try list.get()
            loadFailed = false
            persist()
        } catch is CancellationError {
            isLoading = false
            return
        } catch {
            loadFailed = true
        }
        guard let answer = await fetchedProjects else { return }
        if case .success(let fresh) = answer { projects = fresh }
        isLoading = false
    }

    private func persist() {
        if let key = cacheKey { CacheStore.shared.write(memories, key: key) }
    }

    private func apply(_ memory: CustomerMemory) {
        memories.removeAll { $0.memoryId == memory.memoryId }
        memories.insert(memory, at: 0)
        persist()
    }

    /// The new memory, or nil when the person has signed out since, as for each change below.
    func create(text: String, kind: MemoryKind, projectId: String?) async throws -> CustomerMemory? {
        try await change { try await MemoriesService.create(token: $0, text: text, kind: kind, projectId: projectId) }
    }

    private func change(_ make: (_ token: String) async throws -> CustomerMemory) async throws -> CustomerMemory? {
        guard let memory = try await auth?.ask(make)?.get() else { return nil }
        apply(memory)
        return memory
    }

    /// The memory as the server has it now, after a commit.
    func reload(_ memoryId: String) async {
        _ = try? await change { try await MemoriesService.detail(token: $0, memoryId: memoryId).memory }
    }

    func move(_ memory: CustomerMemory, from: MemoryPlacement, toProjectId: String?, kind: MemoryKind) async throws -> CustomerMemory? {
        try await change {
            try await MemoriesService.move(token: $0, memoryId: memory.memoryId, fromProjectId: from.projectId, toProjectId: toProjectId, kind: kind)
        }
    }

    func copy(_ memory: CustomerMemory, fromProjectId: String, toProjectId: String, kind: MemoryKind) async throws -> CustomerMemory? {
        try await change {
            try await MemoriesService.copy(token: $0, memoryId: memory.memoryId, fromProjectId: fromProjectId, toProjectId: toProjectId, kind: kind)
        }
    }

    /// A project renamed from the history menu.
    func projectRenamed(_ projectId: String, to name: String) {
        for index in projects.indices where projects[index].projectId == projectId {
            projects[index].name = name
        }
    }

    /// A project deleted from the history menu: the server took it off every memory and deleted
    /// the memories it left in no project, so the cached list does the same.
    func projectDeleted(_ projectId: String) {
        projects.removeAll { $0.projectId == projectId }
        for index in memories.indices {
            memories[index].placements.removeAll { $0.projectId == projectId }
        }
        memories.removeAll { $0.placements.isEmpty }
        persist()
    }

    /// True when the memory is gone; false when it only left `projectId`.
    func delete(_ memoryId: String, projectId: String? = nil) async throws -> Bool? {
        guard let deleted = try await auth?.ask({ try await MemoriesService.delete(token: $0, memoryId: memoryId, projectId: projectId) })?.get() else { return nil }
        if deleted {
            memories.removeAll { $0.memoryId == memoryId }
        } else if let index = memories.firstIndex(where: { $0.memoryId == memoryId }) {
            memories[index].placements.removeAll { $0.projectId == projectId }
        }
        persist()
        return deleted
    }
}
