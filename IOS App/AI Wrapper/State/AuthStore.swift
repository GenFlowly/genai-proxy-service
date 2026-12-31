import Foundation
import SwiftUI
import Combine

/// Mirrors src/context/AuthContext.tsx — Auth0 session + backend onboard sync, with
/// stale-while-revalidate caches in SwiftData (web uses localStorage).
@MainActor
final class AuthStore: ObservableObject {
    static let onboardRetryDelay: TimeInterval = 45

    let auth0: Auth0Service

    @Published var customerId: String? = CacheStore.shared.readString(StorageSuffix.customerIdGlobal) {
        didSet { APIClient.transport.changes.signedIn(as: customerId) }
    }
    @Published var aiVendorAPIKeyStatusList: [AIVendorAPIKeyStatus] = []
    /// Nil until the server has said which there are: it leaves them out when it can't read them.
    @Published private(set) var vectorDBConfigStatusList: [VectorDBConfigStatus]?
    @Published var aiConfigPreferences: AIConfigPreferences?
    /// Grows with every change made here: a sync that began before one has the old ones.
    private var preferenceChanges = 0
    /// The latest version of each instruction the account can see; its new ones that are only a
    /// draft as version 0.
    @Published var customerInstructions: [InstructionResponse] = []
    /// The account's own parts and the ones shared with it by name, latest version each.
    @Published var myParts: [PartResponse] = []
    @Published var sharedParts: [PartResponse] = []
    /// A list holds a page: more of the scope exist than it shows.
    @Published var partsHaveMore: Set<PartScope> = []
    @Published var isPartsLoaded = false
    @Published var customerName: String?
    @Published var customerPicture: String?
    @Published var isOnboarding = false
    @Published var isInstructionsLoaded = false
    @Published var isAuth0Authenticated = false
    /// Server cache-version counters from /onboard (agents, requestAgents, projects);
    /// nil until the sync settles. They gate the version-gated client caches.
    @Published var cacheVersions: [String: Int]?
    /// First-run onboarding gate (missing → true, mirroring the web).
    @Published var onboardingCompleted: Bool = true
    /// Holds the whole app behind the AI data consent screen.
    @Published var aiDataConsentRequired = false
    @Published var aiDataConsentAt: String?

    /// The session that the app was launched with; nil when nobody was signed in.
    private var launchSession: Int?
    /// At launch the session couldn't be read yet, and nobody has signed in since.
    private var isSessionUnread = false
    private var onboardRetryTask: Task<Void, Never>?
    private var onboardFailed = false
    /// `/instructions` carries each instruction's usage, draft and part boxes, `/onboard` only the
    /// instruction, and they can land in either order. Once the first has, the second mustn't
    /// overwrite it.
    private var hasFetchedInstructions = false
    /// The cache versions the lists in memory were fetched at.
    private var instructionsStamp: InstructionListStamp?
    private var partsStamp: Int?

    /// Lets the other stores drop what they hold in memory, before the wipe below.
    var onLogout: (() -> Void)?
    /// Replaced in tests: the device's data is every other test's too.
    var wipeDevice: () -> Void = { LocalSessionData.wipe() }
    /// Replaced in tests of pages: what a page starts by itself doesn't run on the test's own server.
    lazy var sync: () async -> Void = { [weak self] in await self?.onboard() }

    /// Strict authentication: Auth0 session AND onboarded customerId.
    var isAuthenticated: Bool { isAuth0Authenticated && customerId != nil }
    var canShare: Bool { isAuthenticated }

    var user: Auth0Service.AuthUser? {
        guard let auth0User = auth0.currentUser() else { return nil }
        // Strict display: prefer backend name/picture over Auth0 claims.
        return Auth0Service.AuthUser(
            sub: auth0User.sub,
            email: auth0User.email,
            name: customerName ?? "",
            picture: customerPicture
        )
    }

    init(auth0: Auth0Service = Auth0Service()) {
        #if DEBUG
        // `--mock-backend`: signed in as its fixture account.
        let auth0 = DebugBackend.signsIn ? DebugBackend.signedInAuth0() : auth0
        #endif
        self.auth0 = auth0
        var debugAuthed = false
        #if DEBUG
        // Headless testing: install a session from launch-argument tokens
        // (`-debugAccessToken`, `-debugIdToken`, `-debugRefreshToken`) when the
        // interactive login can't run. Foundation maps `-key value` launch args
        // into UserDefaults' (volatile) argument domain, so nothing is persisted.
        if AppEnvironment.acceptsLaunchTokens(appEnv: AppConfig.reader.optionalString("APP_ENV")),
           let accessToken = UserDefaults.standard.string(forKey: "debugAccessToken"),
           !accessToken.isEmpty {
            auth0.installDebugSession(
                accessToken: accessToken,
                idToken: UserDefaults.standard.string(forKey: "debugIdToken"),
                refreshToken: UserDefaults.standard.string(forKey: "debugRefreshToken"),
                expiresAt: Date().addingTimeInterval(86_400)
            )
            debugAuthed = true
        }
        if CommandLine.arguments.contains("--debug-expire-access-token") { auth0.debugExpireAccessToken() }
        if CommandLine.arguments.contains("--debug-break-refresh-token") { auth0.debugBreakRefreshToken() }
        #endif
        // Asked first: opened between the two, the Keychain has given the session.
        let isLocked = auth0.isSessionLocked
        let isSignedIn = debugAuthed || auth0.hasSession
        launchSession = isSignedIn ? auth0.sessionGeneration : nil
        isAuth0Authenticated = isSignedIn
        isSessionUnread = !isSignedIn && isLocked
        APIClient.transport.changes.signedIn(as: customerId)
        if let customerId {
            loadCaches(customerId: customerId)
        }
        if isAuth0Authenticated {
            Task { await onboard() }
        }
    }

    /// Reads the session that couldn't be read at launch, once it can be. Whether somebody turns out to be signed in.
    func restoreSession() -> Bool {
        guard isSessionUnread, !auth0.isSessionLocked else { return false }
        isSessionUnread = false
        guard !isAuth0Authenticated, auth0.hasSession else { return false }
        launchSession = session
        isAuth0Authenticated = true
        restoreCachedAccount()
        Task { await onboard() }
        return true
    }

    /// The cache's files were shut at launch, so the account's id and lists couldn't be read; they
    /// are once the files open. They are of the person the app was launched for: somebody who has
    /// signed in since waits for the server to say who they are.
    func restoreCachedAccount() {
        guard isAuth0Authenticated, launchSession == session, customerId == nil,
              let cached = CacheStore.shared.readString(StorageSuffix.customerIdGlobal) else { return }
        customerId = cached
        loadCaches(customerId: cached)
    }

    // MARK: - Session

    func login() async throws {
        isSessionUnread = false
        _ = try await auth0.login()
        isAuth0Authenticated = true
        await onboard()
    }

    /// The session that is there now. A call takes it before it waits, and tells by it whether the person has signed out
    /// since, and perhaps in again.
    var session: Int { auth0.sessionGeneration }

    /// Asks the server as the person signed in now. Nil when they have signed out before it answered: nothing of theirs, not
    /// even a failure, is the next person's. `session` is the one the question belongs to, when that began before. Every
    /// store asks this way (LateAnswersTests). Until the question's first wait `customerId` is the account of the token.
    func ask<Answer>(in session: Int? = nil, _ question: (_ token: String) async throws -> Answer) async -> Result<Answer, Error>? {
        let session = session ?? self.session
        guard session == self.session else { return nil }
        let answer: Result<Answer, Error>
        do {
            let token = try await getAccessTokenSilently()
            guard session == self.session else { return nil }
            answer = .success(try await question(token))
        } catch {
            answer = .failure(error)
        }
        guard session == self.session else { return nil }
        askForUnknownKeys()
        return answer
    }

    /// After a save that didn't tell which key is stored now. The next one names it when it is sent again.
    private func askForUnknownKeys() {
        let kinds = APIClient.transport.changes.keyVersions.takeToBeAsked(by: customerId)
        if !kinds.isDisjoint(with: [.provider, .vectorDb]) { resyncAccount() }
        if kinds.contains(.embedding) { Task { await ask { try await EmbeddingService.getKeys(token: $0) } } }
        if kinds.contains(.tool) { Task { await ask { try await ToolsService.getCredentialStatuses(token: $0) } } }
    }

    /// The same for a caller that needs an answer: the end of the session is thrown.
    func askOrThrow<Answer>(_ question: (_ token: String) async throws -> Answer) async throws -> Answer {
        guard let answer = await ask(question) else { throw Auth0Service.AuthError.loginRequired }
        return try answer.get()
    }

    /// The token of the person signed in now, for what goes on asking later, such as the saves of a draft. Never the next
    /// person's.
    func tokenSource() -> () async throws -> String {
        let session = session
        return { [weak self] in
            guard let self, session == self.session else { throw Auth0Service.AuthError.loginRequired }
            return try await getAccessTokenSilently()
        }
    }

    /// The last session that the server ended. Not one that the person signed out of.
    private(set) var expiredSession: Int?

    /// Whether the server ended `session`, and nobody has signed in since.
    func hasExpired(_ session: Int) -> Bool { expiredSession == session && !isAuth0Authenticated }

    /// Signs out when `session`, which the server refused, is still the one that is there.
    func endSession(_ session: Int) {
        guard session == self.session else { return }
        logout()
        expiredSession = session
    }

    func logout() {
        onboardRetryTask?.cancel()
        isOnboarding = false
        onLogout?()
        // In-memory state
        customerId = nil
        aiVendorAPIKeyStatusList = []
        aiConfigPreferences = nil
        customerInstructions = []
        hasFetchedInstructions = false
        instructionsStamp = nil
        myParts = []
        sharedParts = []
        partsHaveMore = []
        isPartsLoaded = false
        partsStamp = nil
        vectorDBConfigStatusList = nil
        cacheVersions = nil
        customerName = nil
        customerPicture = nil
        isInstructionsLoaded = false
        onboardingCompleted = true
        aiDataConsentRequired = false
        aiDataConsentAt = nil
        PaygoStore.shared.setCustomer(nil)
        APIClient.transport.changes.leave()
        // Tokens (Keychain)
        auth0.clearSession()
        isAuth0Authenticated = false
        ProviderCatalog.shared.reset()
        wipeDevice()
    }

    /// Mirrors getAccessTokenSilently with logout-on-login_required. A refresh that ends after its session is no word on
    /// the one that is there now, and a guest has none to end.
    func getAccessTokenSilently() async throws -> String {
        let session = session
        do {
            return try await auth0.getAccessTokenSilently()
        } catch Auth0Service.AuthError.loginRequired {
            if !auth0.isSessionLocked, !auth0.hasSession, isAuth0Authenticated || customerId != nil {
                logout()
                expiredSession = session
            }
            throw Auth0Service.AuthError.loginRequired
        }
    }

    /// Not optimistic: the consent screen stays up until the server has recorded the agreement.
    func acceptAiDataConsent() async throws {
        guard let agreedAt = try await ask({ try await OnboardingService.acceptAiDataConsent(token: $0) })?.get() else { return }
        aiDataConsentAt = agreedAt
        aiDataConsentRequired = false
    }

    // MARK: - Onboard sync

    func onboard() async {
        guard isAuth0Authenticated, let auth0User = auth0.currentUser() else { return }
        isOnboarding = true
        let changes = APIClient.transport.changes
        let keyVersions = changes.keyVersions, keyChanges = keyVersions.changes
        let preferenceSaves = changes.preferenceSaves, preferenceChanges = preferenceChanges
        guard let answer = await ask({ try await OnboardUserService.onboardCustomer(user: auth0User, token: $0) }) else { return }
        defer { isOnboarding = false }
        do {
            let data = try answer.get()

            if let newCustomerId = data.customerId {
                if newCustomerId != customerId {
                    hasFetchedInstructions = false
                    instructionsStamp = nil
                    partsStamp = nil
                }
                customerId = newCustomerId
                CacheStore.shared.writeString(newCustomerId, key: StorageSuffix.customerIdGlobal)
            }
            // Lists from before a key was changed would show it as it was.
            let showsLastKeys = keyVersions.changes == keyChanges
            if showsLastKeys, let statuses = data.aiVendorAPIKeyStatusList {
                // Key STATUSES are credential-adjacent — NEVER persisted; repopulated
                // from /onboard each launch (mirrors the web's storageKeys.ts rule).
                aiVendorAPIKeyStatusList = statuses
                keyVersions.learnAll(statuses, of: customerId)
            }
            if let instructions = data.customerInstructions {
                applyOnboardInstructions(instructions)
            }
            if let name = data.customerName { customerName = name }
            if let picture = data.customerPicture { customerPicture = picture }
            let showsLastPreferences = preferenceSaves.out == 0 && preferenceSaves == changes.preferenceSaves && preferenceChanges == self.preferenceChanges
            if showsLastPreferences, let prefs = data.aiConfigPreferences {
                aiConfigPreferences = prefs
                writeCache(prefs, key: preferencesCacheKey)
            }
            if showsLastKeys, let vectorConfigs = data.vectorDBConfigStatusList {
                vectorDBConfigStatusList = vectorConfigs
                keyVersions.learnAll(vectorConfigs, of: customerId)
            }
            // Not while a save is out: that would only give the same again.
            if !showsLastKeys || (!showsLastPreferences && changes.preferenceSaves.out == 0) { resyncAccount() }
            if let customerId = data.customerId {
                PaygoStore.shared.replace(customerId: customerId, accountClass: data.accountClass, tier: data.tier, usage: data.usage)
            }
            cacheVersions = data.cacheVersions ?? [:]
            // A moved counter means the lists changed elsewhere (a commit, a part's re-render, a
            // share): a new chat must send the current version.
            Task { [weak self] in
                await self?.refreshInstructions()
                await self?.refreshParts()
            }
            onboardingCompleted = data.onboardingCompleted ?? true
            aiDataConsentRequired = data.aiDataConsentRequired ?? false
            aiDataConsentAt = data.aiDataConsentAt
            onboardFailed = false
            // Names and options follow when it arrives; a slow catalog mustn't hold the app back.
            Task { await ProviderCatalog.shared.load(auth: self) }
        } catch {
            AppObservability.capture(error, context: ["where": "onboard"])
            onboardFailed = true
            // Transient failure: keep the session on cached data and retry later.
            onboardRetryTask?.cancel()
            onboardRetryTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(Self.onboardRetryDelay * 1_000_000_000))
                guard !Task.isCancelled else { return }
                await self?.onboard()
            }
        }
    }

    /// Mirrors the web's `checkSession`: on coming back, a failed sync doesn't wait out its retry
    /// timer, and a session that ended while away shows as signed out straight away.
    func applyOnboardInstructions(_ instructions: [InstructionResponse]) {
        guard !hasFetchedInstructions else { return }
        customerInstructions = Self.latestOnly(instructions)
        writeInstructionsCache()
    }

    func applyFetchedInstructions(_ instructions: [InstructionResponse], signedIn: Bool, stamp: InstructionListStamp? = nil) {
        if signedIn {
            hasFetchedInstructions = true
            instructionsStamp = stamp
        }
        customerInstructions = Self.latestOnly(instructions)
        writeInstructionsCache()
    }

    /// The newest version of each instruction, in the order the list first names them.
    static func latestOnly(_ list: [InstructionResponse]) -> [InstructionResponse] {
        var index: [String: Int] = [:]
        var order: [InstructionResponse] = []
        for item in list {
            if let at = index[item.id] {
                if item.version > order[at].version { order[at] = item }
            } else {
                index[item.id] = order.count
                order.append(item)
            }
        }
        return order
    }

    func checkSessionOnReturn() async {
        guard isAuth0Authenticated else { return }
        if onboardFailed {
            onboardFailed = false
            onboardRetryTask?.cancel()
            await onboard()
        }
        _ = try? await getAccessTokenSilently()
    }

    // MARK: - Instructions

    /// The current stamp of what the instructions list depends on: its own counter, and the parts'
    /// (a part's commit changes the boxes of the instructions that pin it too).
    private var currentInstructionsStamp: InstructionListStamp? {
        guard let cacheVersions else { return nil }
        return InstructionListStamp(instructions: cacheVersions["instructions"] ?? 0, parts: cacheVersions["parts"] ?? 0)
    }

    /// The list, fetched again only when the `/onboard` counters moved since it was (the gate the
    /// agents list uses); `force` after a change made here.
    func refreshInstructions(force: Bool = false) async {
        let stamp = currentInstructionsStamp
        if !force, hasFetchedInstructions, let stamp, stamp == instructionsStamp {
            isInstructionsLoaded = true
            return
        }
        let signedIn = isAuth0Authenticated
        guard let answer = signedIn
            ? await ask({ try await InstructionService.getCustomerInstructions(token: $0) })
            : await askAsGuest({ try await InstructionService.getCustomerInstructions(token: "") }) else { return }
        // A failure keeps the cached data.
        if case .success(let response) = answer { applyFetchedInstructions(response.instructions, signedIn: signedIn, stamp: stamp) }
        isInstructionsLoaded = true
    }

    /// Asks for what everyone may read. Nil when somebody has signed in before it answered: theirs is more than that.
    private func askAsGuest<Answer>(_ question: () async throws -> Answer) async -> Result<Answer, Error>? {
        let answer: Result<Answer, Error>
        do { answer = .success(try await question()) } catch { answer = .failure(error) }
        return isAuth0Authenticated ? nil : answer
    }

    /// The instruction as it is now, its latest version; an older one isn't kept.
    func updateInstruction(_ instruction: InstructionResponse) {
        if let index = customerInstructions.firstIndex(where: { $0.id == instruction.id }) {
            guard instruction.version >= customerInstructions[index].version else { return }
            var next = instruction
            if next.usageCount == nil { next.usageCount = customerInstructions[index].usageCount }
            if next.lastUsedAt == nil { next.lastUsedAt = customerInstructions[index].lastUsedAt }
            customerInstructions[index] = next
        } else {
            customerInstructions.insert(instruction, at: 0)
        }
        writeInstructionsCache()
    }

    func removeInstruction(_ instructionId: String) {
        customerInstructions.removeAll { $0.id == instructionId }
        writeInstructionsCache()
    }

    // MARK: - Parts

    /// Mine and Shared with me, fetched again only when the `/onboard` parts counter moved.
    func refreshParts(force: Bool = false) async {
        guard isAuth0Authenticated else { return }
        let stamp = cacheVersions?["parts"]
        if !force, isPartsLoaded, let stamp, stamp == partsStamp { return }
        guard let answer = await ask({ token in
            async let mine = PartService.list(token: token, scope: .mine)
            async let shared = PartService.list(token: token, scope: .shared)
            return try await (mine, shared)
        }) else { return }
        // A failure keeps the cached data.
        if case .success(let (mine, shared)) = answer { applyParts(mine: mine, shared: shared, stamp: stamp) }
        isPartsLoaded = true
    }

    func applyParts(mine: PartListResponse, shared: PartListResponse, stamp: Int?) {
        myParts = mine.parts
        sharedParts = shared.parts
        partsHaveMore = Set([mine.nextCursor != nil ? PartScope.mine : nil, shared.nextCursor != nil ? PartScope.shared : nil].compactMap { $0 })
        partsStamp = stamp
        writePartsCache()
    }

    private func writePartsCache() {
        writeCache(PartListsCache(mine: myParts, shared: sharedParts, moreMine: partsHaveMore.contains(.mine), moreShared: partsHaveMore.contains(.shared), stamp: partsStamp), key: partsCacheKey)
    }

    /// A part as it is now, after a change made here.
    func updatePart(_ part: PartResponse) {
        if let index = myParts.firstIndex(where: { $0.id == part.id }) {
            myParts[index] = part
        } else if let index = sharedParts.firstIndex(where: { $0.id == part.id }) {
            sharedParts[index] = part
        } else if part.role == "OWNER" {
            myParts.insert(part, at: 0)
        }
        writePartsCache()
    }

    func removePart(_ partId: String) {
        myParts.removeAll { $0.id == partId }
        sharedParts.removeAll { $0.id == partId }
        writePartsCache()
    }

    /// Write-through for model preferences: mirrors a successful save locally so every
    /// surface reflects it without waiting for the next /onboard sync.
    func mergePreferences(
        preferredModels: [AIConfig]? = nil,
        preferredAgentId: String? = nil,
        embeddingModelConversations: String? = nil,
        embeddingModelNotes: String? = nil,
        memoryLearnFromChats: Bool? = nil,
        memoryUseInReplies: Bool? = nil,
        indexChats: Bool? = nil,
        embeddingModel: String? = nil,
        context: ContextUpdate? = nil
    ) {
        var prefs = aiConfigPreferences ?? AIConfigPreferences()
        if let preferredModels { prefs.preferredModels = preferredModels }
        if let preferredAgentId { prefs.preferredAgentId = preferredAgentId }
        if let embeddingModelConversations { prefs.embeddingModelConversations = embeddingModelConversations }
        if let embeddingModelNotes { prefs.embeddingModelNotes = embeddingModelNotes }
        if let memoryLearnFromChats { prefs.memoryLearnFromChats = memoryLearnFromChats }
        if let memoryUseInReplies { prefs.memoryUseInReplies = memoryUseInReplies }
        if let indexChats { prefs.indexChats = indexChats }
        if let embeddingModel { prefs.embeddingModel = embeddingModel }
        if let context { prefs = context.applied(to: prefs) }
        preferenceChanges += 1
        aiConfigPreferences = prefs
        writeCache(prefs, key: preferencesCacheKey)
    }

    /// Runs the onboard sync again, after a change that makes the cached key statuses stale
    /// (AuthContext.resyncAccount).
    func resyncAccount() {
        Task { await sync() }
    }

    func updateVendorApiKeyStatus(_ status: AIVendorAPIKeyStatus) {
        if let index = aiVendorAPIKeyStatusList.firstIndex(where: { $0.aiVendor == status.aiVendor }) {
            aiVendorAPIKeyStatusList[index] = status
        } else {
            aiVendorAPIKeyStatusList.append(status)
        }
        // Not persisted — credential-adjacent (see onboard()).
    }

    func updateVectorDBConfigStatus(_ status: VectorDBConfigStatus) {
        vectorDBConfigStatusList = (vectorDBConfigStatusList ?? []).filter { $0.vendor != status.vendor } + [status]
    }

    /// Whether chats can be saved in a vector database of the person's own. Nil while nobody knows.
    var hasVectorDB: Bool? { vectorDBConfigStatusList?.contains { $0.status == "PRESENT" } }

    /// Every key was to be removed. What was here before says nothing any more, also when the next sync can't tell.
    func keysWereRemoved(_ removal: KeyRemoval?) {
        vectorDBConfigStatusList = nil
        if removal == .gone { aiVendorAPIKeyStatusList = [] }
        resyncAccount()
    }

    // MARK: - Caches

    private var instructionsCacheKey: String? { customerId.map { StorageSuffix.customerKey($0, StorageSuffix.instructions) } }
    private var partsCacheKey: String? { customerId.map { StorageSuffix.customerKey($0, StorageSuffix.parts) } }

    private func writeInstructionsCache() {
        writeCache(InstructionListCache(instructions: customerInstructions, stamp: instructionsStamp), key: instructionsCacheKey)
    }
    private var preferencesCacheKey: String? { customerId.map { StorageSuffix.customerKey($0, StorageSuffix.aiPreferences) } }

    private func loadCaches(customerId: String) {
        // NOTE: vendor API-key STATUSES are deliberately NOT cached (credential-adjacent).
        if let cached: InstructionListCache = CacheStore.shared.read(key: StorageSuffix.customerKey(customerId, StorageSuffix.instructions)) {
            customerInstructions = cached.instructions
            // A list fetched at known counters paints and stays until they move.
            instructionsStamp = cached.stamp
            hasFetchedInstructions = cached.stamp != nil
        }
        if let cached: PartListsCache = CacheStore.shared.read(key: StorageSuffix.customerKey(customerId, StorageSuffix.parts)) {
            myParts = cached.mine
            sharedParts = cached.shared
            partsHaveMore = Set([cached.moreMine ? PartScope.mine : nil, cached.moreShared ? PartScope.shared : nil].compactMap { $0 })
            partsStamp = cached.stamp
            isPartsLoaded = cached.stamp != nil
        }
        if let prefs: AIConfigPreferences = CacheStore.shared.read(key: StorageSuffix.customerKey(customerId, StorageSuffix.aiPreferences)) {
            aiConfigPreferences = prefs
        }
        PaygoStore.shared.setCustomer(customerId)
        ProviderCatalog.shared.paintFromCache()
    }

    private func writeCache(_ value: some Encodable, key: String?) {
        guard let key else { return }
        CacheStore.shared.write(value, key: key)
    }
}

/// The `/onboard` counters an instructions list was fetched at.
struct InstructionListStamp: Codable, Equatable {
    var instructions: Int
    var parts: Int
}

/// The instructions list as the device keeps it between launches.
struct InstructionListCache: Codable {
    var instructions: [InstructionResponse]
    var stamp: InstructionListStamp?
}

/// Mine and Shared with me as the device keeps them between launches.
struct PartListsCache: Codable {
    var mine: [PartResponse]
    var shared: [PartResponse]
    var moreMine: Bool
    var moreShared: Bool
    var stamp: Int?
}
