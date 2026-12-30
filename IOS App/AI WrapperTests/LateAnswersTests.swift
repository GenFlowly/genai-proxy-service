import Foundation
import Testing
@testable import AI_Wrapper

/// What each call asks the server for, whose data it carries, and what it leaves.
private let theirs = #"{"conversationId":"theirs","title":"Theirs","projectId":"theirs","pinnedAt":"2026-12-28T00:00:00Z"}"#
private let theirMemory = #"{"memoryId":"theirs","text":"Theirs","kind":"CORE","sourceType":"USER","createdAt":"","updatedAt":"","placements":[{"kind":"CORE"}],"version":1,"tracked":true,"hitCount":0}"#

/// The answers to the calls of somebody whose data goes by "Theirs".
private nonisolated func answer(to request: URLRequest) -> StubServer.Answer {
    let path = (request.url?.path ?? "").replacingOccurrences(of: "/api/v1/", with: "")
    let isRead = request.httpMethod == "GET"
    switch path {
    case "onboard":
        return .status(200, #"{"customerId":"theirs","customerName":"Theirs","customerInstructions":[],"aiConfigPreferences":{"preferredAgentId":"theirs"}}"#)
    case "conversations", "conversations/pinned", "projects/conversations": return .status(200, #"{"conversations":[\#(theirs)]}"#)
    case "projects": return .status(200, #"{"projects":[{"projectId":"theirs","name":"Theirs"}]}"#)
    case "project" where request.httpMethod == "POST": return .status(200, #"{"projectId":"new","name":"Theirs"}"#)
    case "memories" where isRead: return .status(200, #"{"memories":[\#(theirMemory)]}"#)
    case "memories/m" where request.httpMethod == "DELETE": return .status(200, #"{"deleted":true}"#)
    case "memories/m": return .status(200, #"{"memory":\#(theirMemory),"versions":[],"changes":[]}"#)
    case _ where path.hasPrefix("memories"): return .status(200, #"{"memory":\#(theirMemory)}"#)
    case "agents": return .status(200, #"{"agents":[]}"#)
    case "request-agents": return .status(200, #"{"entries":[]}"#)
    case "models": return .status(200, #"{"aiVendorModelList":[{"aiVendor":"OPENAI","modelsList":["theirs"]}]}"#)
    case "instructions": return .status(200, #"{"instructions":[{"id":"theirs","version":1,"name":"Theirs","instruction":""}]}"#)
    case "parts": return .status(200, #"{"parts":[{"id":"theirs","version":1,"name":"Theirs","text":"","role":"OWNER","creatorId":"theirs","visibility":"private"}]}"#)
    case "providers": return .status(200, #"{"providers":[{"id":"theirs","displayName":"Theirs","models":[]}]}"#)
    case _ where path.contains("fork"): return .status(200, theirs)
    case _ where path.contains("consent"): return .status(200, #"{"aiDataConsentAt":"theirs"}"#)
    default: return .status(200, "{}")
    }
}

/// Whatever the phone keeps, as text.
private struct Kept: Decodable {
    let text: String

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let object = try? value.decode([String: Kept].self) {
            text = "{\(object.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value.text)" }.joined(separator: ", "))}"
        } else if let list = try? value.decode([Kept].self) {
            text = "[\(list.map(\.text).joined(separator: ", "))]"
        } else if let string = try? value.decode(String.self) {
            text = string
        } else {
            text = (try? value.decode(Double.self)).map { "\($0)" } ?? (try? value.decode(Bool.self)).map { "\($0)" } ?? "null"
        }
    }
}

extension RepeatedChangesTests {
    /// Somebody signs out, and somebody else in, before the server has answered the first: nothing of the answer is the
    /// second one's (UA-865).
    @Suite("Late answers")
    @MainActor
    struct LateAnswers {
        let chat = PagedChat(["a": 3, "b": 3])
        let history = HistoryStore(), memories = MemoriesStore(), catalog = ProviderCatalog()
        private static let customers = ["late-first", "late-second"]

        init() {
            chat.auth.wipeDevice = { CacheStore.shared.removeAll(withPrefix: Self.customers[0]) }
            chat.ai.configure(auth: chat.auth)
            chat.store.configure(auth: chat.auth, ai: chat.ai, toasts: chat.toasts, history: history)
            history.configure(auth: chat.auth, toasts: chat.toasts)
            memories.configure(auth: chat.auth, history: history)
        }

        /// Signed in with a list of each kind, wired as the App does it.
        private func signIn(as customer: String) {
            chat.signIn(as: customer)
            chat.ai.attach(customerId: customer)
            chat.auth.onLogout = { [chat, history, memories, catalog] in
                chat.store.resetConversation()
                history.clear()
                memories.clear()
                catalog.reset()
                chat.ai.attach(customerId: nil)
            }
            let summary = ConversationSummary(conversationId: "c", title: "Of \(customer)", projectId: "p")
            history.items = [summary]
            history.pinned = [summary]
            history.projects = [Project(projectId: "p", name: "Of \(customer)")]
            history.projectItems = ["p": [summary]]
            history.lastKey = "more"
            history.hasMore = true
            memories.memories = [CustomerMemory(memoryId: "m", text: "Of \(customer)", kind: .core, placements: [MemoryPlacement(projectId: nil, kind: .core)])]
        }

        private func signOut() {
            chat.auth.logout()
            CacheStore.shared.removeAll(withPrefix: Self.customers[1])
            CacheStore.shared.remove(StorageSuffix.providerCatalogGlobal)
        }

        /// All that the stores show and keep on the phone.
        private var shown: [String] {
            let (auth, ai, store) = (chat.auth, chat.ai, chat.store)
            let texts: [Any?] = [
                history.items, history.pinned, history.projects, history.projectItems, history.lastKey, history.isLoading, history.loadFailed,
                memories.memories, memories.projects, memories.isLoading, memories.loadFailed,
                ai.agents, ai.agentsLoadFailed, ai.requestAgents, ai.modelsByVendor, ai.isLoadingModels, ai.selectedAgentId,
                auth.customerId, auth.customerName, auth.aiConfigPreferences, auth.customerInstructions, auth.isInstructionsLoaded, auth.myParts,
                auth.sharedParts, auth.isPartsLoaded, auth.aiDataConsentAt, auth.isOnboarding, auth.cacheVersions,
                store.conversationId, store.conversationTitle, catalog.providers, chat.toasts.toasts.map(\.message),
            ]
            let kept = Self.customers.flatMap { customer in
                [StorageSuffix.conversationHistory, StorageSuffix.memories, StorageSuffix.customerAgents, StorageSuffix.requestAgents, StorageSuffix.aiVendorModels,
                 StorageSuffix.instructions, StorageSuffix.parts, StorageSuffix.aiPreferences, StorageSuffix.selectedAgentId].map { suffix in
                    "\(customer) \(suffix) \(CacheStore.shared.read(Kept.self, key: StorageSuffix.customerKey(customer, suffix))?.text ?? "-")"
                }
            }
            return texts.map { "\($0 as Any)" } + kept
        }

        enum Call: String, CaseIterable {
            case lists, olderChats, projectsChats, deleteChat, pin, unpin, createProject, renameProject, deleteProject, move, removeFromProject
            case memories, createMemory, readMemory, moveMemory, copyMemory, deleteMemory
            case agents, requestAgents, models, chosenAgent
            case instructions, parts, consent, account, providers
            case fork

            /// Shows nothing new when it works, or changes what other tests read too.
            var isSilent: Bool { self == .chosenAgent || self == .account }
        }

        private func make(_ call: Call) async {
            let (auth, ai) = (chat.auth, chat.ai)
            let row = history.items[0], project = Project(projectId: "q", name: "Q")
            let memory = memories.memories[0], placement = MemoryPlacement(projectId: nil, kind: .core)
            switch call {
            case .lists:
                history.ensureProjectLoaded("p")
                await history.reload()
            case .olderChats: await history.loadMore()
            case .projectsChats: await history.fetchProjectConversations("p")
            case .deleteChat: try? await history.delete(row, activeId: "b") {}
            case .pin: await history.pin(row)
            case .unpin: await history.unpin(row)
            case .createProject: _ = await history.createProject(name: "Theirs")
            case .renameProject: _ = await history.renameProject(history.projects[0], to: "Theirs")
            case .deleteProject: _ = try? await history.deleteProject(history.projects[0])
            case .move: await history.move(row, to: project)
            case .removeFromProject: await history.removeFromProject(row)
            case .memories: await memories.load()
            case .createMemory: _ = try? await memories.create(text: "Theirs", kind: .core, projectId: nil)
            case .readMemory: await memories.reload("m")
            case .moveMemory: _ = try? await memories.move(memory, from: placement, toProjectId: "p", kind: .core)
            case .copyMemory: _ = try? await memories.copy(memory, fromProjectId: "p", toProjectId: "q", kind: .core)
            case .deleteMemory: _ = try? await memories.delete("m")
            case .agents: await ai.fetchAgents(version: nil, force: true)
            case .requestAgents: await ai.fetchRequestAgents(version: nil, force: true)
            case .models: await ai.fetchModels(vendors: [.openai])
            case .chosenAgent:
                await withCheckedContinuation { done in
                    ai.selectAgent(id: "theirs") { _ in chat.toasts.showToast("Not saved") }
                    Task { await settle { !StubServer.asked.isEmpty && !StubServer.isHolding }; done.resume() }
                }
            case .instructions: await auth.refreshInstructions(force: true)
            case .parts: await auth.refreshParts(force: true)
            case .consent: try? await auth.acceptAiDataConsent()
            case .account: await auth.onboard()
            case .providers: await catalog.load(auth: auth)
            case .fork: await chat.store.forkFromMessage("m")
            }
        }

        /// What is shown before the server answers `call`, and after, and how often it was asked on.
        private func answered(_ call: Call, with answer: @escaping (URLRequest) -> StubServer.Answer, meanwhile: () async -> Void) async -> (before: [String], after: [String], askedOn: Int) {
            signIn(as: Self.customers[0])
            chat.session.set(Self.identity, for: "id_token")
            await chat.store.loadConversation("a")
            defer { signOut() }
            return await onServer(answer) {
                StubServer.isHolding = true
                let late = Task { await make(call) }
                await settle { !StubServer.asked.isEmpty }
                try? await Task.sleep(for: .milliseconds(30))
                await meanwhile()
                let (before, asked) = (shown, StubServer.asked.count)
                StubServer.release()
                await late.value
                try? await Task.sleep(for: .milliseconds(30))
                return (before, shown, StubServer.asked.count - asked)
            }
        }

        private static let identity: String = {
            let claims = Data(#"{"sub":"auth0|late","email":"late@example.com"}"#.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
            return "e30.\(claims).x"
        }()

        private func theNextPersonSignsIn() async {
            chat.auth.logout()
            signIn(as: Self.customers[1])
            await chat.store.loadConversation("b")
            #expect(!history.isLoading && !memories.isLoading && !chat.ai.isLoadingModels && !chat.auth.isOnboarding, "the next person waits for nothing")
        }

        @Test(arguments: Call.allCases) func anAnswerIsNotTheNextPersons(call: Call) async {
            let (before, after, askedOn) = await answered(call, with: answer(to:), meanwhile: theNextPersonSignsIn)
            #expect(after == before)
            #expect(askedOn == 0, "nor does the call go on as the next person")
        }

        @Test(arguments: Call.allCases) func aRefusalIsNotTheNextPersons(call: Call) async {
            let refused: (URLRequest) -> StubServer.Answer = { _ in .status(403, #"{"error":"No"}"#) }
            let (before, after, askedOn) = await answered(call, with: refused, meanwhile: theNextPersonSignsIn)
            #expect(after == before)
            #expect(askedOn == 0)
        }

        /// Signed out, with nobody after them: nothing is written back to the phone after its wipe.
        @Test(arguments: Call.allCases) func anAnswerAfterTheWipeIsKeptNowhere(call: Call) async {
            let (before, after, _) = await answered(call, with: answer(to:)) { chat.auth.logout() }
            #expect(after == before)
        }

        /// The tests above would pass with answers that no store understands.
        @Test(arguments: Call.allCases.filter { !$0.isSilent }) func anAnswerIsShownToThePersonWhoAsked(call: Call) async {
            let (before, after, _) = await answered(call, with: answer(to:)) {}
            #expect(after != before)
        }

        @Test func theAnswerForTheAccountIsOneTheAppReads() throws {
            guard case .status(_, let body, _) = answer(to: URLRequest(url: Endpoints.onboardCustomer)) else { return }
            #expect(try JSONDecoder().decode(OnboardCustomerResponse.self, from: Data(body.utf8)).customerId == "theirs")
        }

        /// The chats of projects that are open, one project after another.
        @Test func theProjectsOfTheLastPersonAreNotAskedForAsTheNext() async {
            signIn(as: Self.customers[0])
            defer { signOut() }
            await onServer(answer(to:)) {
                let perProject = "/projects/conversations"
                await history.load()
                let before = StubServer.asked.count
                history.ensureProjectLoaded("p")
                history.ensureProjectLoaded("q")
                await settle { StubServer.asked(perProject) == 2 }
                StubServer.isHolding = true
                let late = Task { await history.reload() }
                await settle { StubServer.asked.count == before + 5 }
                StubServer.release()
                StubServer.isHolding = true
                await settle { StubServer.asked(perProject) == 3 }
                #expect(StubServer.asked(perProject) == 3)
                await theNextPersonSignsIn()
                StubServer.release()
                await late.value
                #expect(StubServer.asked(perProject) == 3)
            }
        }

        // MARK: A turn

        private static func headers(_ id: String) -> StreamMetadata {
            StreamMetadata(conversationId: id, messageId: "m", responseMessageId: "r", aiVendor: nil, instructionId: nil)
        }

        private func sendFirstMessage() -> Task<Void, Never> {
            chat.store.resetConversation()
            let id = chat.store.blocks[0].conversationBlockId
            return Task { await chat.store.generateResponsesStream(blockId: id, overridePrompt: "Hi") }
        }

        /// Signed out while the title is made, or before the chat was even opened.
        @Test(arguments: [true, false]) func theTitleAndTheReplyOfANewChatAreNotTheNextPersons(isOpened: Bool) async {
            signIn(as: Self.customers[0])
            defer { signOut() }
            let (opening, titling) = (Pause(), Pause())
            chat.store.streamTurn = { _, _, onMetadata, callbacks in
                if !isOpened { await opening.wait() }
                onMetadata(Self.headers("c"))
                callbacks.onDelta("Hello")
            }
            var titles = 0, read: [String] = []
            chat.store.createTitle = { _, _ in titles += 1; await titling.wait(); return CreateConversationTitleResponse(title: "Theirs") }
            chat.store.markReadOnServer = { _, id in read.append(id) }
            await onServer({ _ in .status(200, "{}") }) {
                let sending = sendFirstMessage()
                await settle { isOpened ? titling.isOn : opening.isOn }
                if isOpened { await sending.value }
                await theNextPersonSignsIn()
                let before = shown
                read = []
                opening.end()
                titling.end()
                await sending.value
                try? await Task.sleep(for: .milliseconds(30))
                #expect(shown == before)
                #expect(titles == (isOpened ? 1 : 0))
                #expect(!read.contains("c"))
            }
        }

        /// The first block of every new chat has the same id.
        @Test(arguments: [true, false], [true, false]) func aReplyThatEndsAfterItsChatWasLeftWritesNothingIntoTheNewOne(isOpened: Bool, fails: Bool) async {
            signIn(as: Self.customers[0])
            defer { signOut() }
            let ending = Pause()
            chat.store.streamTurn = { _, _, onMetadata, callbacks in
                if isOpened { onMetadata(Self.headers("c")) }
                await ending.wait()
                if fails { throw URLError(.networkConnectionLost) }
                if !isOpened { onMetadata(Self.headers("c")) }
                callbacks.onDelta("Hello")
            }
            await onServer({ _ in .status(404) }) {
                let sending = sendFirstMessage()
                await settle { ending.isOn }
                #expect(chat.store.blocks[0].prompt == "Hi")
                chat.store.resetConversation()
                ending.end()
                await sending.value
            }
            let block = chat.store.blocks[0]
            #expect(chat.store.blocks.count == 1 && chat.store.conversationId.isEmpty)
            #expect(block.prompt.isEmpty && block.responseMessages.isEmpty)
            #expect(block.status == .draft && !block.isLoading)
        }

        @Test func anAnswerToARunThatFailsLateIsNotTheNextPersons() async {
            signIn(as: Self.customers[0])
            defer { signOut() }
            await chat.store.loadConversation("a")
            chat.store.awaitingInputs["m"] = AwaitingInput(prompt: "", runId: "run")
            let pause = Pause()
            chat.store.sendRunAnswer = { _, _, _, _ in await pause.wait(); throw URLError(.networkConnectionLost) }
            let late = Task { await chat.store.submitRunAnswer(messageId: "m", answer: [:]) }
            await settle { pause.isOn }
            await theNextPersonSignsIn()
            pause.end()
            #expect(await late.value == false)
            #expect(chat.toasts.toasts.isEmpty)
        }

        // MARK: Who asks

        /// Without a token for the moment, the person's own instructions stay. The public list would take their place.
        @Test func aPersonNeverAsksAsAGuest() async {
            signIn(as: Self.customers[0])
            defer { signOut() }
            chat.auth.customerInstructions = [InstructionResponse(id: "own", version: 1, name: "Own", instruction: "")]
            chat.session.failures = [TestSession.offline]
            await onServer(answer(to:)) {
                await chat.auth.refreshInstructions(force: true)
                #expect(StubServer.asked.isEmpty)
                #expect(chat.auth.customerInstructions.map(\.id) == ["own"])
                await chat.auth.refreshInstructions(force: true)
                #expect(chat.auth.customerInstructions.map(\.id) == ["theirs"])
            }
        }

        @Test func aGuestsListIsNotThePersonsWhoSignsInMeanwhile() async {
            chat.auth.customerId = nil
            await onServer(answer(to:)) {
                await chat.auth.refreshInstructions(force: true)
                #expect(chat.auth.customerInstructions.map(\.id) == ["theirs"])

                StubServer.isHolding = true
                let late = Task { await chat.auth.refreshInstructions(force: true) }
                await settle { StubServer.asked.count == 2 }
                signIn(as: Self.customers[0])
                chat.auth.customerInstructions = []
                StubServer.release()
                await late.value
                #expect(chat.auth.customerInstructions.isEmpty)
            }
            signOut()
        }

        /// A page that saves later, such as a draft, does so as the person who opened it.
        @Test func aPageKeepsThePersonWhoOpenedIt() async throws {
            signIn(as: Self.customers[0])
            defer { signOut() }
            let token = chat.auth.tokenSource()
            #expect(try await token() == "token")
            chat.auth.logout()
            signIn(as: Self.customers[1])
            await #expect(throws: Auth0Service.AuthError.self) { try await token() }
        }

        // MARK: Every store

        /// The functions of a source file that `isMeant` holds for.
        private static func functions(in folder: String, _ isMeant: (String) throws -> Bool) throws -> Set<String> {
            let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AI Wrapper/\(folder)")
            let start = try Regex(#"^(?:    )?(?:(?:@\w+|private(?:\(set\))?|fileprivate|static|lazy|nonisolated|final|override|weak) )*(?:func|var|let|init|struct|class|enum|extension)\b ?(\w*)"#)
            var found: Set<String> = []
            for case let file as URL in try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)) where file.pathExtension == "swift" {
                var name = "", text = ""
                func close() throws { if try isMeant(text) { found.insert("\(file.deletingPathExtension().lastPathComponent).\(name)") } }
                for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") where !line.drop(while: { $0 == " " }).hasPrefix("//") {
                    if let match = try start.firstMatch(in: String(line)) {
                        try close()
                        (name, text) = (String(match.output[1].substring ?? ""), "")
                    }
                    text += line + "\n"
                }
                try close()
            }
            return found
        }

        /// A new store asks through `AuthStore.ask`, or it stands here with the reason why it needn't.
        @Test func everyStoreAsksThroughTheOneGuard() throws {
            let asking = try Self.functions(in: "State") { $0.contains("getAccessTokenSilently(") }
            #expect(asking == [
                "AuthStore.ask", "AuthStore.tokenSource", "AuthStore.getAccessTokenSilently",
                "AuthStore.checkSessionOnReturn",       // keeps nothing of the answer
                "ConversationStore.token",              // a guest reads chats too, and an opened chat has a guard of its own
                "ConversationStore.generateResponsesStream", // says why a message wasn't sent
            ])
            let handed = try Self.functions(in: "State") { text in
                let head = text.prefix { $0 != "{" }
                return head.contains("func ") && head.contains("token: String") && !head.contains("private ")
            }
            #expect(handed == ["AuthStore.ask", "AuthStore.askOrThrow", "ConversationStore.fetchPersistedResponse"], "a token from outside says nothing of whose store it is now")
        }

        /// What a page writes into a store after a wait is an answer too.
        @Test func aPageThatWritesIntoAStoreAsksThroughItToo() throws {
            let writes = try Regex(#"auth\.(?:update|remove|merge)\w+\(|auth\.onboardingCompleted = |auth\.logout\(|ai\.(?:apply\w+\(|selectedAgentId = )|memories\.memories = |CacheStore\.shared\.write"#)
            let unguarded = try Self.functions(in: "Views") { try $0.contains("getAccessTokenSilently(") && $0.firstMatch(of: writes) != nil }
            #expect(unguarded.isEmpty)
        }

        /// A key is sealed for the account whose token it is sent with, and is nobody else's once that person has left.
        @Test func aPageThatChangesAKeyAsksThroughItToo() throws {
            let changes = try Regex(#"Service\.(?:store\w+|delete(?:Key|\w*Credentials))\("#)
            let pages = try Self.functions(in: "Views") { try $0.firstMatch(of: changes) != nil }
            #expect(pages.isSuperset(of: ["ConnectorsSettings.saveKey", "ToolsSettings.saveCredential", "WebSearchKeySettings.store", "AIKeysSettings.saveKey", "OnboardingWizard.save"]))
            let unguarded = try Self.functions(in: "Views") { try $0.contains("getAccessTokenSilently(") && $0.firstMatch(of: changes) != nil }
            #expect(unguarded.isEmpty)
        }
    }
}
