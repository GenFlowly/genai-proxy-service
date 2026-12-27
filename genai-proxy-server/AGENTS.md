# genai-proxy-server: contract for the public API (Kotlin, Ktor)

Read the root `AGENTS.md` first. This is the only service the internet reaches; it decides who
the caller is and what they may touch. `development.md` is the developer guide.

## Layout (`src/main/kotlin`)

- `activity/<domain>/XxxActivity.kt`: one `fun Route.registerXxxRoutes(...)` per file, wired in
  `Routing.kt` (`configureRouting`). Route paths are constants in `object Routes` (`Routing.kt`).
- `service/`: business logic and access checks. `repository/`: DynamoDB access.
- `models/api/`: `@Serializable` DTOs. `messages/`: `XxxMessage` enums (server message codes).
- `utils/`: identity helpers (`AuthorizationUtils.kt`, `AdminAuthorizationUtils.kt`), redaction.
- `config/`: `AppConfig`, `Cors.kt`, `RequestErrors.kt`, `PublicRoute.kt`. `providers/`: outbound
  clients (engine, encoding server, KMS, S3). `di/Modules.kt`: Koin, including the one shared
  `HttpClient` (services never build their own).

## Routes: copy this shape

```kotlin
fun Route.registerThingRoutes(service: ThingService, customerProfileService: CustomerProfileService) {
    authenticate("auth0", "apiKey") {             // "auth0" only for web-app-only routes
        get(Routes.GET_THING, { /* OpenAPI: tags, summary, request, responses */ }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)  // 403 + throws when unknown
            call.respond(service.get(customerId, call.request.queryParameters["thingId"]))
        }
    }
}
```

- Route builders come from `io.github.smiley4.ktoropenapi` (`get`, `post`, ...), not Ktor's.
- Identity: `getAuthenticatedCustomerId` / `requireAuthenticatedCustomerId` (developer key or
  JWT), `authenticatedSub()`, `authenticatedAzp()`. Never a `customerId`, `email`, `role`,
  `isAdmin`, `command` or `level` from the body: the semgrep rules
  `privilege-field-from-request` and `request-dto-privilege-field` block them. A target id is
  `targetCustomerId`; a privilege enum is whitelisted before use (`ShareRole` in VIEW/EDIT only).
- Admin routes: only inside `adminRoutes(adminGuard) { ... }` (`activity/admin/AdminGuard.kt`:
  auth0 only, then origin, azp, profile, allowlist, rate limit, audit). Handlers read
  `call.adminCustomerId`, wrap work in `respondingAdminErrors`, and call `auditTarget()` /
  `auditRead()`. Never decide admin status anywhere else (`isAdminProfile` reads the stored
  profile email, which must never come from a client-supplied body).
- Mac app routes: inside `desktopRunnerRoutes(releases) { ... }` (auth plus the version gate).
- Errors: `call.respondMessage(status, XxxMessage.CODE, "param" to value)`,
  `call.respondInternalError(e)`, or throw `invalidInput`/`notFound`/`forbidden`. A 4xx body is
  a code plus params, never exception text; a 5xx carries only the request id. Register new
  enums in `messages/AllServerMessages.kt` and add the text to
  `genai-react-app/src/i18n/locales/en/translation.json` (`serverMessages`) and
  `IOS App/AI Wrapper/en.lproj/Localizable.strings`.
- Tokens come from the `Authorization` header only; no route reads one from the URL (semgrep
  `access-token-query-param`, F-28; `config/AccessTokenQueryTest.kt`).
- CORS (`config/Cors.kt`): origins come from config (`CORS_ALLOWED_ORIGINS` plus
  `ADMIN_PANEL_ORIGINS`), echoed exactly, never with credentials. Any request header passes a
  preflight (an extension's header once emptied the web app); unlisted ones are logged. No
  `anyHost()` or `allowCredentials = true` (semgrep `cors-anyhost`, `config/CorsTest.kt`).

## Public routes (no credential, or optional credential)

A route outside `authenticate(...)` / `adminRoutes` / `desktopRunnerRoutes`, or under
`optional = true`, is accepted by semgrep only when its registration function carries
`@PublicRoute("<reason>")` (`config/PublicRoute.kt`), or it is one of the infrastructure
endpoints the rule itself allows (`/`, `/health`, `/metrics`, `/docs`). Add a row here in the
same change. `tools/security/check-public-routes.py` (commit hook and CI) fails when a file
carries `@PublicRoute` without a row marked `@PublicRoute`, when such a row's file has no
annotation, and when a pending row's file has been annotated.

| Route | Registered in | Why it is public | What an anonymous caller gets | Marked by |
| -- | -- | -- | -- | -- |
| `GET /`, `/health` | `Routing.kt` | liveness probes | a fixed string; `/health` also `X-Engine-Calls-Signed: v1` when the proxy signs its engine calls (the deploy workflows read it) | rule allowlist |
| `GET /metrics` | `Application.kt` | Fly's Prometheus scrape over 6PN | 404 when it arrives through fly-proxy | rule allowlist |
| `GET /docs`, `/api.json`, `/swagger` | `Routing.kt` | API documentation; routed only when `API_DOCS_ENABLED=true` (off by default on every stage; dev's fly.toml sets it) | the OpenAPI spec | rule allowlist |
| `GET /api/v1/desktop/releases`, `/desktop/releases/download` | `DesktopReleaseActivity` | the Mac app's update feed is read before sign-in | presigned links (no-store) | pending (UA-730) |
| `GET /api/v1/chat`, `/chat/meta` (optional auth) | `GetConversationActivity`, `GetConversationMetaActivity` | PUBLIC shares | the shared conversation as every non-author gets it: senders as per-conversation aliases with a display name (no picture through the link), no customer ids, storage keys, instruction ids, tokens or costs; in-flight run ids only to a signed-in reader, whose reattach stream (`GET /api/v1/runs/{runId}/stream`) gives anyone but the run's author (recorded on the pending run when it starts) an allowlist: the text, how it ended, the run's position and a generic failure, never the activity log, tool calls, input requests, sources, files or usage; `/chat/meta` the title only | `@PublicRoute` |
| `GET /api/v1/instructions`, `/instructions/recent`, the templates route (optional auth) | `GetCustomerInstructionListActivity`, `GetRecentInstructionsActivity` | public instruction lists | public instructions only | `@PublicRoute` |

The pending rows still need their `@PublicRoute` annotation; until then the semgrep inventory
lists them. When one is annotated, change its row to `@PublicRoute` in the same commit.

## Data access

- Repository methods take `customerId` first and put it in the key condition
  (`ProjectRepository.getProject(customerId, projectId)`,
  `ConversationRepository.getConversationRow(customerId, conversationId)`). A lookup by
  another key (`getConversationById`) is followed by the access check in the service before any
  side effect.
- An instruction read by an id that a request or a stored item names goes through
  `ReadableInstructions`: one the customer can't read is answered as one that doesn't exist, after
  the same reads. Give the two one answer in every other lookup by id as well.
- Messages are read whole only inside `ConversationReads.leased`, and answered with `respondHeld`
  (`development.md`, "Conversation limits"): one conversation can be larger than the heap.
  A stored log goes through `StoredJson`, never parsed whole, and a read is charged to its caller.
- A list of items with texts (instructions, parts, agents) reads heads first, counts what it keeps
  with `ConversationReads.gather` and answers with `respondLeased` (`development.md`, "Item lists").
  A cache of texts is a `TextCache`, capped by bytes.
- Every new route, repository method or share path gets a negative test: another customer gets
  403/404. Copy `src/test/kotlin/activity/GenerationWriteAccessRoutesTest.kt` (routes) or
  `src/test/kotlin/contract/*ContractTest.kt` (DynamoDB Local).
- Invariant tests to extend: `activity/RouteRegistryTest.kt` (every route authenticated unless
  in the public-route table above), `activity/admin/RouteTableTest.kt` (walks the real route tree),
  `messages/ServerMessageTest.kt`, `config/InternalErrorsTest.kt`, `config/CorsTest.kt`,
  `contract/DynamoDbSchemaContractTest.kt`.

## Logs and outbound calls

- Never log a token, key, email, prompt or message text in production: user content is logged
  only when `logContent` is set (`LOG_CONTENT=true`, off by default and refused in production,
  `config/ServingConfig.kt`); use `LogSanitize.sub()`, `SecretRedaction`
  and `redactedForLog()`; `LogValueMasker` scrubs every line as a last resort. Prove it with a
  `ListAppender` test (`utils/SecretRedactionTest.kt`).
- The proxy never fetches a customer-supplied URL itself: previews and discovery go to the
  engine's `safe_client`. Customer endpoints are validated on write with `utils/PublicUrls.check`
  (https, a public DNS name, no IP literals or internal names, every resolved address public):
  vector-DB endpoints, custom tool and MCP URLs, voice webhooks. `VectorDbEndpoints.normalize`
  adds a host allowlist for platform clusters. Tool headers never carry `{{args.*}}` or a header
  the connection or the platform owns (`CustomerToolValidator`).
- Calls to the engine (`providers/Engine*Client.kt`, `RunsClient`, `CodingJobsClient`,
  `RetrievalServerClient`) must carry the signed service identity the engine verifies (F-02);
  never rely on the private network, and never send a customer id the engine trusts without it.

## Commands

```sh
./gradlew test                                   # JDK 17, Docker running (contract tests)
./gradlew test --tests 'com.genflowly.activity.admin.RouteTableTest'
./gradlew compileKotlin
```
