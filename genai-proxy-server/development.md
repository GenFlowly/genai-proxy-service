# Genai Proxy Server - Development Guide

## Dependency Injection (Koin)

We use Koin for dependency injection. All shared resources and services should be registered in `src/main/kotlin/di/Modules.kt`.

### HTTP Client Guidelines

We have a centralized, resilient Ktor `HttpClient` configured in the Koin module. This shared client comes pre-configured with:
- **Exponential Backoff:** Up to 3 retries for server errors (500, 502, 503, etc.).
- **Global Timeouts:** 60 seconds default.
- **Content Negotiation:** Kotlinx JSON serialization.

**DO NOT instantiate your own `HttpClient` inside a service class.** Instead, request the shared client via your class constructor. 

#### Example: Creating a new Service

**1. Ask for `HttpClient` in the constructor:**
```kotlin
package com.genflowly.service

import io.ktor.client.HttpClient
import io.ktor.client.request.post

class MyNewService(
    private val httpClient: HttpClient // <-- Inject the shared client
) {
    suspend fun callExternalApi() {
        // This call automatically inherits retries, timeouts, and JSON serialization
        httpClient.post("https://api.example.com")
    }
}
```

**2. Register it in `Modules.kt`:**
```kotlin
// Inside src/main/kotlin/di/Modules.kt
fun appModule(): Module = module {
    // ... other dependencies ...
    
    // Koin's get() automatically grabs our shared HttpClient and injects it
    single { MyNewService(get()) } 
}
```

By following this pattern, all network calls across the backend remain highly resilient and centrally manageable.

## Authentication (API / Activities)

When creating new authenticated routes in Ktor (`Activity` files), you must ensure that the incoming requests are properly authenticated and that you correctly retrieve the user's `customerId`.

### Retrieving `customerId`

Do **NOT** attempt to parse the `customerId` directly as a custom claim from the Auth0 JWT. The JWT typically only contains the user's Auth0 `sub` (subject), and the actual `customerId` must be looked up in DynamoDB.

To simplify this, use the `requireAuthenticatedCustomerId` extension function on `ApplicationCall`, which handles extracting the `sub` and calling the `CustomerProfileService` dynamically.

**1. Inject `CustomerProfileService` into your Route:**

> Note: this snippet is simplified for the auth flow. Real routes must also carry an OpenAPI
> documentation block — see [API Documentation (OpenAPI / Swagger)](#api-documentation-openapi--swagger) below.

```kotlin
fun Route.registerMyNewRoutes(customerProfileService: CustomerProfileService) {
    // Protect the route with Auth0
    authenticate("auth0") {
        post("/api/v1/my-new-endpoint") {
            // This safely retrieves the customerId, or responds with 401/403 if invalid
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            
            // Proceed with your logic using customerId
            call.respond(HttpStatusCode.OK)
        }
    }
}
```

**2. Don't forget to import the utility:**
```kotlin
import com.genflowly.utils.requireAuthenticatedCustomerId
```

If you only need to check if a user is authenticated without forcing an error response, you can use `call.getAuthenticatedCustomerId(customerProfileService)` which returns a nullable `String?`.

### Developer API keys (second auth method)

Besides Auth0 JWTs, customers can authenticate with developer API keys (`gfy_...`), created in the web app under Settings → Developer and sent the same way (`Authorization: Bearer gfy_...`). The `"apiKey"` bearer provider in `Application.kt` resolves them via `DeveloperApiKeyService` (SHA-256 hash lookup in the `CustomerDeveloperApiKeys` table; the key itself is never stored, in any form). A key works until its `expiresAt`, `DEVELOPER_API_KEY_TTL_DAYS` (default 90) after it was made; past it every route answers 401 `KEY_DEVELOPER_EXPIRED`. A key made before expiry existed gets an `expiresAt` the first time it is used (one WARN per key and process). Older rows still hold an `encryptedKey` attribute nothing reads.

- **Developer keys work on an allowlist**, `DEVELOPER_API_ROUTES` in `utils/DeveloperApiSurface.kt` (the data plane: generation and runs, conversations, projects, instructions, parts, agents and versions, helpers, search, attachments, models, voice). Such a route declares `authenticate("auth0", "apiKey") { ... }` and is added to the list; every other route is `authenticate("auth0")`. The "apiKey" provider refuses a key on a route the list doesn't name whatever the route declares, and `DeveloperApiSurfaceTest` walks the route table and fails on any difference. Credential, tool and connector routes, account settings and preferences, sharing, the Mac app's routes, coding records and memories (their versions too) are never on it, and a key's chat turn never targets a Mac's runner (`turnRunnerId`). `requireAuthenticatedCustomerId` / `getAuthenticatedCustomerId` handle both principal types transparently.
- **Web-app-only routes** (onboarding, profile, user search, and the key-management endpoints themselves) stay `authenticate("auth0")` and should say "Web-app only" in their OpenAPI description.
- **The Mac app's routes** (`/desktop/runners/**`, `/devices/**`, `/sync/**`) are declared through `desktopRunnerRoutes`, which takes an Auth0 JWT only: they hand out the account's vendor keys (sealed to a device), its Build data and coding jobs that run on the user's Mac. `DesktopAuthRouteTableTest` walks the route table and fails if a developer key is accepted there. A device registers a P-256 SPKI key once (`isP256PublicKey`); a live device's key is never replaced (409 `DEVICE_KEY_CHANGED`), a revoked device refuses its old key and comes back with a new one as a new registration, and new registrations are capped per account (`DEVICE_MAX_ACTIVE`, default 10, 409 `DEVICE_LIMIT_REACHED`; `DEVICE_REGISTRATIONS_PER_HOUR` per clock hour, default 5, 429 `DEVICE_REGISTRATIONS_RATE_LIMITED`). The caps are counted in the account's `LIMITS#devices` row, changed in the same DynamoDB transaction as the device row (a new registration, a start over, a revoke), so parallel registrations can't pass them; an account whose row doesn't exist yet starts from the Macs it holds. Keys are stored and compared as their DER (`canonicalP256PublicKey`, `sameDeviceKey`), never as the base64 text they arrived in.
- **Key delivery is bound to the device key** (`DeviceAccess`): `POST /devices/{deviceId}/challenge` stores a one-use challenge (120 s) on the device row; the Mac signs `gfy-device-proof:v1\n<customerId>\n<deviceId>\n<challenge>` (UTF-8) with its device key (ECDSA P-256 SHA-256, DER, base64) and sends `X-Device-Challenge` and `X-Device-Signature` with `GET /devices/{deviceId}/keys`. A proof is always checked when sent (403 `DEVICE_PROOF_INVALID`, the challenge is used up on success); `DEVICE_KEY_PROOF_REQUIRED=true` refuses a delivery without one (403 `DEVICE_PROOF_REQUIRED`), and the runner id in the user agent stops counting. Turn it on once the Mac app sends the proof. `AUTH0_DESKTOP_CLIENT_IDS` (the Mac app's own Auth0 applications; their tokens act on the web-app account) keeps registration, challenges and key delivery to those tokens (403 `DEVICE_CLIENT_NOT_ALLOWED`); listing and revoking Macs stay open to the web app. Empty, the default, accepts any signed-in app: today the Mac signs in with the web app's client id.
- The key-management endpoints (`/api/v1/developer/api-keys`) are marked `hidden = true` — keep them out of the public spec.

### Resolving a token is cached

`requireAuthenticatedCustomerId` resolves an Auth0 token through `CustomerProfileService.resolveIdentity`, which keeps `(sub, client) → customerId, accountClass, tier, admin flag` in `AuthCache` for 60 s (at most 50,000 entries, concurrent misses share one read). A signed-in customer costs one `CustomerProfile` read a minute, not one per request. A missing profile is never cached, so a just-onboarded account resolves on its next request. Any code that changes or deletes a profile row must call `CustomerProfileService.forgetIdentity(sub, client)` (or `AuthCache.invalidate`) so this instance stops serving the old identity at once; other instances catch up when their entry expires.

`auth_identity_total{status=cached|read|missing, source=react_app|admin_panel|sub_only}` counts every resolution; `status!="cached"` are the DynamoDB reads, so profile reads per request = `sum(rate(auth_identity_total{status!="cached"}[5m])) / sum(rate(auth_identity_total[5m]))`.

### Customer class and tier

Every `CustomerProfile` row carries `accountClass` (`BYOK`: brings every key, never touches the platform's; `PAYGO`: runs on the platform's keys) and, for PAYGO, `tier` (`FREE`: capped, see "FREE caps" below; `PAID`: uncapped). `models/AccountClass.kt` holds the enums and `CustomerAccount`.

- **Switch**: `PAYGO_ENABLED` (`fly.toml` / `fly.production.toml` `[env]`; on only when `"true"`, off by default and on both stages today). Off, every customer runs as BYOK whatever their row stores: `CustomerAccountCache` hands every account out unclassified, keeping only whether it is the admin panel's own; the auth identity carries no class or tier; sign-ups get none; `/onboard` and `GET /api/v1/profile` return none and no usage; `PaygoCapService` caps no one and reads nothing; `ChatKeyResolver` and `CustomerEntitlementService` skip the class lookup; the migration never starts; `GET /api/v1/admin/paygo-limits` says `enabled: false`, and the admin class change and caps save answer 409 `PAYGO_DISABLED`. The retrieval server and the encoding lambdas read the same variable (`encoding_library.utils.paygo.enabled()`). Stored classes stay as data.
- **New sign-ups** are written PAYGO / FREE by onboarding while PAYGO is on; an admin-panel account is PAYGO / PAID, since the panel's own generations are the platform's to pay for.
- **A row with no class** (one the migration has not reached) reads as unclassified and is treated as BYOK: no cap, no platform key, as before classes existed.
- **Enforcement**: see "FREE caps" under "DynamoDB access rules".
- **Reading it**: the auth path already reads both on its one profile read (`AuthIdentity.accountClass`, `.tier`). Code that holds only a customer id (a developer API key, an internal generation) calls `CustomerAccountCache.accountOf(customerId)` (or `CustomerProfileService.accountOf`): 60 s in memory, filled by every auth profile read, so a signed-in customer's lookup costs nothing; a miss is one Query on `customerIdIndex`.
- **Changing it**: only `PATCH /api/v1/admin/customers?customerId=` (body `{accountClass?, tier?}`), which writes every profile row holding that customer id with a conditional `UpdateItem` each and then drops this instance's cached identity of each row and the cached class (`forgetIdentity`, `forgetAccount`); other instances catch up within a minute. Nothing global is bumped. PAYGO sent without a tier gives a tierless row FREE; switching to BYOK keeps the stored tier.
- `/onboard` and `GET /api/v1/profile` return `accountClass` and `tier`.
- **Migration**: `CustomerClassBackfill` gives every row without a class its first one, on boot, in the background, once. BYOK when the customer stored any key of their own: a non-empty `apiKey` in `CustomerVendorApiKeys` (LLM or embedding; the placeholder rows onboarding writes hold none), a `CustomerVectorDBConfig` row, or `WEB_SEARCH` credentials in `CustomerToolCredentials`; else PAYGO / FREE (PAYGO / PAID for an admin-panel row). It Scans `CustomerProfile` for rows without `accountClass` (a one-time job), reads the key tables by key with filters and projections that never return a ciphertext, and writes with `attribute_not_exists(accountClass)`, so a class set by onboarding or an admin is never overwritten. A failed key read fails the run rather than reading as keyless; the marker item `SYSTEM#MIGRATION#CUSTOMER_CLASS` in `CustomerPreferences` is written only after a full applied run, and the next boot resumes otherwise. `CUSTOMER_CLASS_MIGRATION` (in `fly.toml` / `fly.production.toml`) picks the mode: `apply` writes, `off` skips, anything else (unset included) is a dry run that writes nothing and logs the counts it would write. The summary line is counts only, at WARN so production shows it.

### Admin routes (`/api/v1/admin`)

Declare every admin route inside `adminRoutes(adminGuard) { ... }` (`activity/admin/AdminGuard.kt`), never inside a plain `authenticate` block, and mark it `hidden = true`. `adminRoutes` is Auth0-JWT only and installs `AdminGuardPlugin`, which runs before the handler and before the body is read:

1. an `Origin` outside `ADMIN_PANEL_ORIGINS` → 403 `ADMIN_ORIGIN_NOT_ALLOWED`
2. no valid JWT → 401 `NOT_SIGNED_IN`
3. the token's `azp` is not an admin-panel client (`AUTH0_ADMIN_PANEL_CLIENT_IDS`) → 403 `ADMIN_CLIENT_NOT_ALLOWED`
4. no admin-panel profile for the login → 403 `CUSTOMER_PROFILE_NOT_FOUND`
5. not on the allowlist (`ADMIN_EMAILS` on `ADMIN_EMAIL_DOMAIN`, or `ADMIN_CUSTOMER_IDS`) → 403 `ADMIN_ACCESS_REQUIRED`. The email counts only with `emailVerified` true on the profile: onboarding writes the email Auth0's `/userinfo` returns for the caller's token, and only when Auth0 marks it verified; the body's `email` is never read. A profile written before that rule is re-read from `/userinfo` at its next onboarding, and an admin-panel profile at every admin-panel onboarding (Auth0 must answer with a verified email on `ADMIN_EMAIL_DOMAIN`, else 403 `ADMIN_ACCOUNT_REQUIRED`), so an address changed or removed in Auth0 stops being admin. The email is matched only when it is plain printable ASCII that NFKC leaves unchanged (`adminEmailOf`): lowercasing would map look-alikes such as the Kelvin sign onto ASCII letters. `AUTH0_ADMIN_CONNECTIONS` (comma-separated sub prefixes, e.g. `google-oauth2,auth0`; empty, the default, allows any) limits email admins to the Auth0 connections that really verify email; `ADMIN_CUSTOMER_IDS` are not limited by it.
6. over the per-admin limit (60 a minute, burst 10, in process) → 429 `ADMIN_RATE_LIMITED` with `Retry-After`

Missing config refuses everyone. The one admin action outside `/api/v1/admin` is editing a System agent through `PUT /api/v1/agents/{graphId}`: it passes only when `AdminGuard.decide` lets the call through (the same checks, so a web-app token or a developer API key never does) and the guard has an audit log, and it writes the same audit row (`recordAdminAction`). Handlers read the admin's id from `call.adminCustomerId` and wrap their body in `call.respondingAdminErrors(logger, "...") { }`, which answers every failure with a message code and never sends or logs exception text a request body could have put there. A failure that may quote a key goes through `Throwable.redacting(secret)` before it is rethrown. `admin_guard_total{status}` counts the guard's decisions.

Audit: every POST, PUT, PATCH and DELETE the guard lets through writes one `AdminAuditLog` row after its response (`AdminAuditService.record`, in the background, failures logged and counted in `admin_audit_write_total{status}`, never thrown): admin id, route template, method, target, request id, response status, outcome (`ok` or the message code) and a SHA-256 of the JSON body with secret fields (`apiKey`, `token`, `secret`, `password`, `credentials`, …) removed. Nothing else of the body is kept. The target comes from the path (`keyId`, `customerId`, `aiVendor`, `vendor`, `requestType`, `entityId`, `graphId`, `helperId`); a route whose target is in the body calls `call.auditTarget(id)`. A GET that hands data out in bulk calls `call.auditRead(detail, target)` and is recorded the same way, refused or not, with `detail` saying what it covered (the usage export: `usage.csv <from>..<to>`). `GET /api/v1/admin/audit?admin=&target=&from=&to=&cursor=&limit=` reads it back: one Query by target on `targetIndex`, else by admin (the caller by default) on the table key, newest first, paged.

Conventions every admin route follows:

- **Lists are versioned.** A list of a System resource answers through `call.respondVersioned(cacheVersionService, Resource.X) { load }` (`activity/admin/AdminEtag.kt`): `ETag: "X:<version>"`, `Cache-Control: no-store`, and 304 with no body, before `load` reads anything, when `If-None-Match` names that ETag. The resources are `CacheVersionRepository.Resource.SYSTEM_KEYS`, `VENDOR_ALLOWLIST`, `RATE_CARD`, `REQUEST_AGENTS` and `REPORTS`; every write to one, admin or not (a vendor rejecting a system key, a customer filing a report), must `cacheVersionService.bumpSystem` it, or the panel keeps a stale list.
- **Lists that grow are paged** with `utils/PageCursor`: `?cursor=` is an opaque base64url LastEvaluatedKey that must carry the queried partition, `?limit=` defaults to 50 and is capped at 200.
- **Errors are message codes**, never free text (`respondingAdminErrors`, `respondMessage`).
- **Hidden**: `RouteTableTest` walks the route table and fails on any `/api/v1/admin` route that is in the public OpenAPI spec or outside `adminRoutes`.
- **X-Request-Id** is on every response (`config/RequestIds.kt`): the caller's own when it is a token of up to 64 letters, digits, `.`, `_` or `-`, else a new one.

Customers page endpoints:

- `GET /api/v1/admin/customers/lookup?q=` finds customers by exact email (an `@` in `q`: one Query on `emailIndex`), else by customer id (`CU` and 12 hex digits in any case, or the id as typed: one Query on `customerIdIndex`) and username (one GetItem on `UsernameLookup`) at once; then one Query on `customerIdIndex` per customer found, in parallel. At most 25 customers, `Cache-Control: no-store`. There is no listing by class or tier: that would need a Scan.
- `PATCH /api/v1/admin/customers?customerId=` changes class and tier (see "Customer class and tier"); audited with the customer id as target.
- `GET` / `PUT /api/v1/admin/paygo-limits` read and replace the FREE caps (see "FREE caps"); the PUT is audited with the target `paygo-limits`. Each match of the lookup carries its `usage` against the caps.
- `GET /api/v1/admin/customers/{targetCustomerId}/index` says how the customer's items stand in the index: `setUp` (the stage has one), `takesSaves` (it embeds what is saved) and `status`, what the `INDEX_STATUS_FUNCTION` Lambda answers: counts, times and codes, and nothing else of it is passed on (`encoding-server/development.md`, "What the admin panel gets through the proxy"). It can take half a minute; when the index is busy or away it is 503 `ADMIN_INDEX_STATUS_UNAVAILABLE`, with the reason's code in the log. Audited.
- `POST /api/v1/admin/customers/{targetCustomerId}/index/reindex` (body `{}` or `{"kind": "memory"}`) has all items, or those of one kind, looked at again and answers 202. What has no vectors gets them on the customer's own key; items of another model's family stay as they are until the customer asks. 409 `ADMIN_INDEX_NOT_IN_USE` where the index doesn't embed what is saved, 409 `ADMIN_REINDEX_TOO_SOON` within an hour of the last one (`indexReindexedAt` of `CustomerPreferences`, written with the event). Audited.
- `GET /api/v1/admin/customers/usage?customerId=&from=&to=` is everything the customer used between two UTC dates (both inclusive, `YYYY-MM-DD`, at most 90 days; without `to` the window ends today, without `from` it is the 30 days up to `to`): `totals`, `llm` per vendor and model with every bucket (`requests`, `inputTokens`, `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `audioInputTokens`, `audioOutputTokens`, `extra` by the vendor's name, `costUsd`, `reasoningCostUsd`), `embeddings` per vendor and model (`calls`, `tokens`, `costUsd`), `vectorDb` per operation (`count`, no dollars), `webSearch` per depth (`searches`, `credits`, `costUsd` from the rate card, `isEstimate`), `byDay` per date and category (`count`, `tokens`, `costUsd`) and `extraBuckets` (the extra names seen, for the table's columns). Reads, in parallel: one Query on `customerIdIndex` (Limit 1: unknown is 404 `PAYGO_CUSTOMER_NOT_FOUND`), one range Query on `CustomerAIUsage` for every category (`UsageSummaryService.getCustomerUsageReport`), one Query of the web_search rates; aggregated in memory by `CustomerUsageReport`. A bad window is 400 `USAGE_RANGE_INVALID` (param `max`). `ETag` is a hash of the body and `If-None-Match` with it answers 304: that saves the transfer, not the read (there is no per-customer usage version to key it on without a write per turn). Developer-key rows are left out (they re-count LLM turns).
- `GET /api/v1/admin/customers/usage.csv?…` is the same window as an attachment `usage-<customerId>-<from>-<to>.csv`, one line per day, category, vendor, model and bucket: `date,category,vendor,model,bucket,value`, buckets under their stored names (`inputTokens`, `extra.cache_1h`, `opCount`, …), `model` holding the operation for vector_db and the depth for web_search, plus an `estimatedCostUsd` line per web_search row. Summed, it gives the JSON's numbers. A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, and one with a comma, quote or line break is quoted. Audited as a read with the window.

System agent editing endpoints (`activity/admin/SystemAgentVersionsActivity.kt`, `SystemHelpersActivity.kt`), for the admin panel's agent editor:

- `GET /api/v1/admin/agents/{graphId}/versions?before=&limit=`, `GET .../versions/{version}`, `GET` / `PUT` / `DELETE .../draft` (`?rev=` on DELETE), `POST .../commit` and `POST .../restore` are the versioning API of `/api/v1/versioning/agents/{graphId}` (same bodies and answers) for a System agent: `VersioningService` with `admin = true` finds System-owned agents only (anything else is 404 `VERSION_ITEM_NOT_FOUND`) and lets the admin edit them. The draft is the admin's own (keyed by the admin's customer id, so a Try it test run from the admin panel runs it); a commit is recorded as `ADMIN` with the admin as author, keeps `restoredFrom` in its details when it came from Restore, and is what every customer runs. A draft the agent checks refuse at commit is 400 with its `issues`, as the customer routes answer it. Every PUT, DELETE and POST is audited with the graphId as target.
- `GET /api/v1/admin/helpers` is the helper library System agents call: the built-ins, then System's own helpers (System's seeded copies of the built-ins are listed once, as built-ins), each with the System agents that use it. `POST` creates a System helper (audited with its new id), `PUT` / `DELETE .../{helperId}` change or delete one (audited with the helperId); built-ins are 403 `HELPER_BUILT_IN_READ_ONLY` and a helper a System agent still lists is 409 `HELPER_IN_USE` with `usedBy`.
- The editor reads the rest through the customer routes, which already serve a System agent to any caller: `GET /api/v1/agents/{graphId}/validation` and `POST /api/v1/agents/check` (what each step can read), and `/api/v1/agents/{graphId}/test-runs` plus `POST /api/v1/generate-text-stream` with `testRun` (Try it, on the admin panel account's keys and quota, running the admin's draft).

Vendor allowlist endpoints:

- The allowlist is the `SYSTEM#VENDOR_ALLOWLIST` item in `CustomerPreferences`: `allowedVendors` (catalog ids; empty or absent means every vendor), `vendorModels` (catalog id → the models customers may pick, only for vendors with a list; a vendor without one shows every model), `updatedAt`, `updatedBy`. `VendorAllowlistService.current()` reads it once per 30 s per process and fails open (an unreadable item allows everything); the admin GET reads it fresh (`fresh()`), so its body always matches its ETag, and fails closed.
- `GET /api/v1/admin/vendor-allowlist` lists every catalog vendor with `allowed`, `models`, `modelCount` and `pricingUrl`, plus `configured`, `updatedAt` and `updatedBy`; ETag `VENDOR_ALLOWLIST:<version>`.
- `PUT /api/v1/admin/vendor-allowlist` takes `{allowedVendors: [{id, models}]}` or the older `{allowedVendors: [id, ...]}` (each element either form). Unknown vendors are 400 `ADMIN_VENDOR_IDS_UNKNOWN`, models the vendor's catalog doesn't list 400 `ADMIN_VENDOR_MODELS_UNKNOWN`. Bumps `VENDOR_ALLOWLIST`; audited with the target `vendor-allowlist`; answers the saved list.
- `GET /api/v1/admin/vendor-allowlist/models?vendor=` is one vendor's catalog chat models with capabilities, context and in/out rates: the `AIModelCatalog` row's (one Query on the vendor's rows), else the provider catalog's, and `ratesAsOf`, the newest row's `updatedAt`.
- `POST /api/v1/admin/model-catalog/refresh?vendor=` refreshes that vendor alone (its platform key's metadata when it has one, else the provider catalog's prices; no embedding refresh), every vendor without `vendor`. Answers `modelsStored` (stored vendor name → count, as text) and `vendors: [{vendor, modelsStored, refreshedAt}]`.
- Customers see the allowlist through `GET /api/v1/providers` (allowed vendors, each narrowed to its models) and the model picker's `/api/v1/models` (each vendor's list narrowed to its models). Neither changes what a generation may run: a model off the list is hidden, not refused.
- `pricingUrl` on each provider comes from `resources/config/vendor-pricing-urls.json` (catalog id → https URL; anything else is dropped at load).

System API keys endpoints (`activity/admin/SystemVendorApiKeysActivity.kt`, `SystemApiKeyService`; the rows are described under "`SystemApiKeys` and `SystemApiKeyUsage` items"):

- `GET /api/v1/admin/system-api-keys?kind=` lists the keys of one kind (`LLM`, `EMBEDDING`, `VECTOR_DB`, `CONNECTOR`; every kind without `kind`), grouped by vendor, each with its last-30-days and month-to-date usage. Read from the in-memory pool plus one `SystemApiKeyUsage` Query per key, in parallel, cached 60 s; ETag `SYSTEM_KEYS:<version>` plus the usage window.
- `POST /api/v1/admin/system-api-keys` adds a key: `{kind, aiVendor, apiKey, label?, tier?, lockedModel?, endpoint?}` (`tier` defaults to `ANY`; `endpoint` only for `VECTOR_DB`). The key is checked against its vendor first and stored ACTIVE only if accepted: a refusal is 400 `ADMIN_KEY_REJECTED` with the vendor's reason redacted as the detail, a check that can't run 503 `ADMIN_KEY_VALIDATION_UNAVAILABLE`. Answers 201 with the key's view (`keyLast4`, never the key).
- `PATCH /api/v1/admin/system-api-keys/{keyId}` changes `label`, `tier`, `lockedModel` (null clears the lock) or `status` (ACTIVE ⇄ STANDBY only) in one conditional write; a key changed since it was read is 409 `ADMIN_KEY_CHANGED`.
- `POST .../{keyId}/validate` checks a stored key again: rejected → INVALID with the redacted reason; an INVALID key the vendor accepts again → ACTIVE.
- **Rotation**, `POST .../{keyId}/rotate` `{apiKey, graceDays?}`: the new key is checked, then stored ACTIVE with the old one's kind, vendor, tier and lock and the next `-nn` label, while the old one becomes RETIRING until `retireAt` = now + `graceDays` (default 7, at most 90), all in one transaction. Traffic moves to the new key at once and calls already running on the old one finish. A STANDBY or INVALID key, or `graceDays` 0, is RETIRED at once. A `VECTOR_DB` cluster's token rotates in place on the same row.
- `POST .../{keyId}/retire` `{graceDays?, now?}` (body optional): an ACTIVE key becomes RETIRING for the grace period, a STANDBY or INVALID one (or `now`) RETIRED at once. A daily sweep (`startRetirementSweep`, first run 5 minutes after boot) moves RETIRING keys past `retireAt` to RETIRED; until it runs, every pool already skips them.
- `GET .../{keyId}/usage?days=` is the key's days (default 30, at most 366), per day and per model, one Query on `SystemApiKeyUsage`, cached 60 s.
- `GET /api/v1/admin/system-api-keys/models?aiVendor=` lists a vendor's models through one of its ACTIVE LLM keys (the agent editor's model field and a key's lock); no key is 404 `ADMIN_SYSTEM_API_KEY_NOT_FOUND`.

Every write bumps `SYSTEM_KEYS`, which the other instances' pools follow within 10 s, and is audited with the key id as its target. No request body is logged, and a failure that may quote the key or the endpoint goes through `Throwable.redacting` before it is.

CORS (`config/Cors.kt`): a browser page may call the API only from an origin in `CORS_ALLOWED_ORIGINS` or `ADMIN_PANEL_ORIGINS` (comma-separated; set per stage in `fly.toml` / `fly.production.toml`). The allowed origin is echoed back (never `*`), no `Access-Control-Allow-Credentials` is sent (bearer tokens, no cookies), and any other origin gets 403 with no `Access-Control-Allow-Origin`. Callers without an `Origin` header (iOS, the Mac app's own calls, servers) are unaffected. A preflight may name any request header: a browser extension's own header once 403'd every preflight and emptied a user's sidebar (11-14, 11-17, 11-23), and with bearer tokens and no credentials header an extra header gets a caller nothing. One naming a header outside the clients' own (Authorization, Content-Type, Accept, Accept-Language, If-None-Match, X-Request-Id, X-Requested-With and the tracing headers `sentry-trace`, `baggage`, `traceparent`, `tracestate`) is logged at WARN with the headers it named. For the local web app (CRA on :3000, which proxies to :8080) and the Mac app's local page (:3500), set `CORS_ALLOWED_ORIGINS=http://localhost:3000,http://localhost:3500` in `genai-proxy-server/.env`.

Request limits (`config/RequestBodyLimits.kt`, `config/RateLimits.kt`): no route reads a body over `REQUEST_BODY_LIMIT_BYTES` (8 MiB by default; `/api/v1/sync/vectors` takes `SYNC_VECTORS_BODY_LIMIT_BYTES`, 16 MiB), answered 413 `REQUEST_TOO_LARGE`. A body is read only when its route reads it (after authentication), a chunk at a time: no byte for `REQUEST_BODY_IDLE_TIMEOUT_SECONDS` (15) or not all there after `REQUEST_BODY_READ_TIMEOUT_SECONDS` (120) is 408 `REQUEST_TIMEOUT`. Each chunk is reserved before it is kept: the bodies of all calls in flight on one instance may hold `REQUEST_BODY_BUDGET_BYTES` together (64 MiB by default: with -Xmx512m and each body held about three times while it is parsed, 75 calls of 8 MiB would not fit), and one client (the signed-in account, else its IP) `REQUEST_BODY_CLIENT_BUDGET_BYTES` (16 MiB) of it; past either a call is 503 `SERVER_BUSY` with `Retry-After: 1`. A call that reads no body reserves nothing, and what a call reserved is released when it is answered. Netty's own read timeout stays off: it would also close a streamed reply the client sends nothing during. Each client IP (`Fly-Client-IP`, else the socket's peer; an IPv6 client by its /64) may make `RATE_LIMIT_PER_IP_PER_MINUTE` requests a minute (1200 by default, 0 turns it off), refilled evenly; over it a call is 429 `RATE_LIMITED` with `Retry-After`, before routing and authentication. `/health`, `/metrics` and CORS preflights are never counted. The Cloudflare router worker drops client-sent `Fly-*`, `X-Forwarded-*`, `X-Real-IP` and `Forwarded` headers before it forwards `/api`. A WebSocket frame over `WEBSOCKET_MAX_FRAME_BYTES` (256 KiB) closes the voice session with 1009, and a `session.init` over 64 KiB is refused with `REQUEST_TOO_LARGE`. Attachments are capped at 50 MB (PDFs 10 MB) at presign and again by the generation validator's HEAD.

Database time limits (`config/DatabaseTimeLimits.kt`): the SDK alone waits 30 seconds for each of nine tries, so a database that takes a call and never answers would hold a request for minutes.

- **A try** without an answer is given up after `DATABASE_TRY_TIMEOUT_SECONDS` (5) and sent again: every read, and every write that ends the same sent twice (a transaction, a batch, a whole row put or deleted without a condition, an update that sets values of its own). A counter, a conditional write or one that returns the old row may have been done unseen, so it is sent again only as the SDK alone would. `endsTheSameTwice` decides; a write it doesn't recognise waits.
- **What is sent again** (`DynamoDbRetries`): besides what the SDK repeats by itself, a try without an answer and a transaction cancelled only for a conflict with another one or a table without capacity. A call is sent nine times at most, whatever each try met, so a transaction that meets silence and conflicts in turn is over within a minute. These repeats cost nothing of the retry budget that the client's calls share: a hundred of them would use it up, and every call after that would have a single try. A caller that makes a cancelled transaction again itself, with other items, says so (`cancelledForItsCaller`), or the client's tries would multiply with its own. Limits and repeats are set together in `timeLimited`: a second `overrideConfiguration` on a client's builder replaces the first.
- **A read** for a request that has stored nothing yet is given up after `DATABASE_READ_TIMEOUT_SECONDS` (15, and never more than eight tries take): 503 `SERVER_BUSY` with Retry-After, counted in `database_read_timeout_total`. The apps send such a request again by themselves, so from its first write on a request waits for its reads instead, and so does work outside a request.
- **A route or repository that catches every failure** lets `e.refusal()` through first. A read without an answer must never look like a missing row, a wrong key or the route's own 500.

Conversation limits (`config/ConversationReads.kt`, `config/HeldResponse.kt`, `utils/HeapWeight.kt`; every variable is in `ConversationLimits`): a conversation has no natural end, so nothing reads one whole outside a budget.

- **What a read takes** is estimated from the content (`HeapWeight`), in bytes of heap and not of storage: text costs 2 to 3 times its stored size, and at worst `HeapWeight.OPENED_PER_STORED_BYTE` (8). JSON parsed into elements costs up to 80 times its size, so a stored log is never parsed whole: `StoredJson.rewritten` takes it one element at a time and `StoredJson.verbatim` puts it into the answer as text. `./gradlew heapTest` measures the real route beside the estimate; run it after a change to how a conversation is read or answered.
- **Every whole message is read inside `ConversationReads.leased`**, or takes a lease of its own while it is read. One conversation may take `CONVERSATION_READ_HEAP_BYTES` (64 MiB); past it the read stops there with 413 `CONVERSATION_TOO_LARGE`, and opening one answers with its newest turns that fit instead. All reads in flight together may take `CONVERSATION_READ_BUDGET_BYTES` (144 MiB) and one client `CONVERSATION_READ_CLIENT_BUDGET_BYTES` (72 MiB; everyone reading without an account is one client, so public links can't crowd out customers); a read with no room waits `CONVERSATION_READ_WAIT_MS` (3000, five times that behind the same customer's other requests), then is 503 `SERVER_BUSY` with `Retry-After`. `gather` takes the room in steps, and a read that has to wait for its next step gives back what it holds first, so requests of one customer never each hold a part and wait for the rest. Whatever is read is charged to who asked, never to the conversation. The answer goes out through `respondHeld`, which keeps the share until the client has taken the bytes, and gives up on one slower than 30 s plus 1 s per 32 KB.
- **The apps open a chat in pages** (`GET /chat?limit=50`, `ConversationService.getConversationPage`): whole turns, up to 50 messages or 1 MB of stored text, at least one turn, whatever the load. `older` says how many turns lie before, what they used and where the page before starts; without it nothing lies before. Order, turns, aliases and usage come from the chat's map (`ChatMap`, from `conversationSequenceIndex`), and only the page's messages are read, ten at a time from the newest, since a message's size shows only in reading it. So a page numbers, names and counts as the whole chat does. Two parallel copies of a prompt are one turn only if their texts are the same: the oldest 8 MiB of those prompts alone are compared, read by id, or for more than 200 in one pass through the chat that ends at 16 MiB; the ones it didn't reach count as different. `view=outline` is every turn as one line; its prompts are read by id, or for more than 200 turns in one pass through the chat, a page at a time, and past 64 MiB read the rest have no preview. Access is checked on every page, before the cursor is looked at; the cursor names the chat and a turn of it, and any other is 400 `CONVERSATION_CURSOR_INVALID`.
- **A message is in the map from the moment it is saved.** The index is eventually consistent, so each writer also names the message on the conversation's row (`recentMessages`: the newest 16 to 32, and up to 200 while they are younger than 10 seconds, so none of a burst is missed; the engine's `turn_store.py` writes the same form), and a page reads by id what the row names and the index doesn't list. The row is read before the messages: a reply saved in between is named or listed, and one saved later still has its pending run. A fork's row is made with the names of its newest 16 copies, so what follows it is numbered after them, and the fork is answered once the index lists them all, or after 3 seconds.
- **Whose a chat is** when two accounts have a row by its id (both pushed the same new id at once) is told by the message the server received first (`ownersRow`), which takes a read of the whole chat: the index can miss that message for a moment, and messages pushed at once get equal numbers. The answer is remembered for 5 minutes per instance once that message is a minute old and none of the rows is a deleted one. The read counts towards the share of everyone without an account; saving a message asks on its author's.
- **The index is read only when it is filled** (`MessageSequenceIndex`): DescribeTable says `ACTIVE` and not `Backfilling`, asked again every 5 minutes, and a query that says the index is gone counts at once. A query of it that fails for another reason, such as throttling, reads the table for that request, and is 503 `SERVER_BUSY` where the chat is too long for that or a part of it was read already. Until then the map is read from the table, consistently, at the price of the whole chat and refused where the chat couldn't be opened whole either (`conversation_index_fallback_total`). So the index has to be `ACTIVE` before this version of the proxy goes out, and after a rollback to a version that caps a chat at 6 MiB, chats over 6 MiB take no messages until the newer version is back.
- **What a message keeps besides its content is short**, since `conversationSequenceIndex` holds it for every message: `GenerationRequestValidator.validateLengths` refuses a turn with a vendor, model, thinking level or id over 200 characters or more than 50 models, as voice and the engine's `/turns` route do. A Mac's message is never refused for it: `BuildSyncService` cuts the model and leaves out an instruction that long.
- **A new message reads the end of the chat only** (`getNewestMessages`: the newest 51 of the index and those the row names), which gives its number, whether there is room for it, and the turn it joins. A reply is never refused for it: when the end can't be read, it is numbered by the messages the row names and the one it answers. Two messages saved at the same moment may get the same number: `createdAt`, then the id, decide the order everywhere (`chatOrder`). A turn's replies are read from its prompt's number on, and learning counts a thread on the map and reads the text of its last 12 messages.
- **Read only what you use.** A list row's vendors, the texts a share is checked against and what a memory was learned from each have their own projected read in `ConversationRepository`, a page at a time, keeping nothing. `messagesToOpen` is for an answer that shows the whole conversation, `getMessagesToOpen` for a page of it, `getThreadMessage` for a turn: it cuts a reply's logs to the searches it ran and the sources it cites (`Message.forThread`) as each message is read.
- **A conversation takes no new turn past `CONVERSATION_MAX_MESSAGES`** (20,000), however much it stores: 413 `CONVERSATION_FULL`, on the engine path too; a message a Mac pushes into one is `SYNC_CONVERSATION_FULL` and stays on the Mac, as does whatever answers one that stays (a Mac pushes again only what is `SYNC_UNKNOWN_PARENT`). Messages are counted by the number of the newest one, and a turn that was accepted still gets its replies.
- **One turn has a maximum of its own** (`TurnRoom`), since a page brings turns whole and one that outgrew a read could never be opened, nor anything before it: a turn of 50 messages, or one that stores more than `ConversationLimits.turnBytes` (6 MiB: what weighs three quarters of `CONVERSATION_READ_HEAP_BYTES` at the worst ratio, so replies still on their way fit too), takes no further reply. Generating again is 413 `CONVERSATION_TURN_FULL`, and so is the same prompt in answer to itself; a Mac's message is `SYNC_CONVERSATION_FULL`. A new prompt always goes. No app reaches it: a turn has one reply per vendor, and one generated again takes its place. A larger turn from before the maximum comes with its prompt, its newest replies that fit, and `CONVERSATION_REPLY_TOO_LARGE` as the error of each of the others, so the turns before it can be reached.
- **A prompt fits one row of the table** with everything stored beside it (its instruction's text, tool results, file references): `requireStorable` refuses it with 400 `GENERATION_MESSAGE_TOO_LONG` before a conversation is made, 4 KB below DynamoDB's 400 KB, which is what the row gets later. The engine's `/turns` route does the same (`has_room_for`); a Mac's own store has no such limit.
- **A turn is sent what its model reads.** A thread goes out whole while it fits the model's input window beside the system prompt, the tools and the memories (`ContextEstimate.largest`), or, once a snapshot is pinned, the snapshot and the turns after it. Only a longer one is cut (`ContextWindowBuilder`), to the newest whole turns that fit what is left beside a reply (`ContextEstimate.budget`), read from the newest back and hardly further, and so is one that takes more than a customer's share of the thread memory. The prompt then says that older turns are missing: in the snapshot's block, or in `LeftOutNote`. A thread that is cut begins at the same prompt for a while, so a vendor's prompt cache goes on working, and at most a quarter of what would fit is given up for it. Tool results are never sent without the calls they answer. Voice sessions take their thread the same way. The engine reads a whole conversation for a turn it runs itself, so `mayEngineRunTurn` leaves one that stores more than `turnBytes` to the proxy.
- **A chat goes on over a reply that isn't stored.** The apps name the reply on the screen, also one that couldn't be saved. One rule says what a message follows then (`MissingParent`): the prompt whose reply is missing, which its id tells, since a reply's id is made of its prompt's and its vendor's (`MessageIds`); and when no prompt of the chat fits, as for another chat's id or a reply that was generated again, the newest message before it: by `sequence`, or by `createdAt` for a prompt with number 0, which is how earlier releases stored the one after such a reply. A new prompt is stored as following what the rule finds (`ConversationService.parentOf`), and whoever walks back over a stored message that names one that isn't there (`ContextWindowBuilder`, `threadHeads`, the fold, a fork) goes on from it, up to `MOST_GAPS` times. The newest 51 messages are looked at first, and only when they don't have the prompt the whole chat's heads. The same text sent again after such a reply, naming it, is a new prompt. The engine has the same rule (`items/messages.py`, `Parents`); `genai-engine/tests/fixtures/chat_parents.json` holds both to it.
- **A row a Mac pushes that the database refuses for its size** (`isTooLargeForDynamoDb`: an item over 400 KB, a key over its limit, a transaction over 4 MB) is refused alone, whatever its kind: `SYNC_ROW_TOO_LARGE`, and the Mac keeps it. A message is refused so when it leaves less than a prompt does of its row (`ROW_RESERVE_BYTES`). Every row of a push is applied inside `BuildSyncService.refusing`, and one written in several steps takes back what it wrote, so nothing of it stays. Any other failure still fails the whole push, because a Mac never sends a refused row again.
- **A Mac's pull page** ends once its messages take `SYNC_PULL_PAGE_HEAP_BYTES` (24 MiB) or it has read `SYNC_PULL_PAGE_READ_BYTES` (32 MiB), inside a conversation when need be: the cursor says where, and which version of the conversation it had read. The next page goes on from there, and once the conversation is listed with a newer version, it sends what was written since: a message can sort before the place where the page stopped. So a conversation of any size reaches a Mac whole, and every page moves the cursor. A first pull lists conversations by their newest activity, so one written to between two of its pages can leave its place before the listing reaches it: the first changes after the history carry each conversation whole (Build with `floor` -2 in the cursor; Chat for what changed before `chatHistoryTo`), and a Mac inserts each message once. What was written in the last half minute may not be in the listing at all, so those changes begin at the highest number older than that: `buildSyncTimes`, beside the account's counter, says when the last numbers were taken. What isn't in a conversation is counted on the same page: a first pull lists projects, agents, parts and instructions by id (`items` in the cursor), then memories (`memAt`), over as many pages as they take, and a later one sends them in the order of their sync numbers (`NumberedRows`), so a page can end at any of them. That feed never passes the account's counter as the pull read it first, and it moves by the number a conversation was listed at, not the one its row has once it is read: anything written in between comes with the next pull. Conversations are listed past the counter, since one written again has left its earlier number and is the only way to the messages it had there. The listing is a DynamoDB index, a moment behind the table, so `buildSyncRecent`, beside the counter and written with it, names the conversations and agents of the last 100 numbers, and a pull takes those the index doesn't show yet from there. A pull that has sent everything still goes back over the numbers it can't be sure of, and what they number comes again: the last two seconds, since a transaction's rows become readable one by one, and the last half minute when more than 100 numbers were taken in it, since nothing names what the index lacks then. `floor` stays until a pull has surely seen every conversation: one it missed may hold older messages. An agent that takes more than half of what one answer may goes to no Mac, with a warning in the log. A pull with nothing new holds one page's room.
- **A fork** copies at most `CONVERSATION_MAX_MESSAGES`, 25 messages or 1.6 MB at a time (`createCopies` writes again what DynamoDB puts off), with the snapshots of its newest 8 MiB, and one customer at most `CONVERSATION_FORK_BYTES_PER_HOUR` (128 MiB, kept per instance): 429 `CONVERSATION_FORK_LIMIT`, or 413 `CONVERSATION_FORK_TOO_LARGE` for a copy that is more than that alone. Anyone with a link can ask for one, so the place of the fork point and the number of messages come from the index, only the messages to copy are measured, no further than the quota, and measuring uses the quota too: a refused fork counts for a quarter of what it measured and 256 KiB. It takes its room before it creates anything; one that fails, also because a message is no longer there, is deleted and counts for the batches it had begun to write, and at least for that quarter. A copy of a message that fills its row goes without `forkedFromMessageId` (`copyItem`), which only keeps knowledge search from finding the source of a reply the prompt already holds.
- **A running generation or voice session** holds its thread in a budget of its own, `CONVERSATION_THREAD_BUDGET_BYTES` (48 MiB, half of it one customer's), since it keeps it for minutes; past it a turn waits, then is 503 `SERVER_BUSY`. The last quarter is for customers whose threads take up to 1 MiB together, however small each is, so a few customers with many chats never stop everyone else. `readThread` takes the place before the read's lease ends. A thread over a customer's whole half is sent without its oldest turns. On the route that answers several models at once each ends on its own: one that is refused carries `error`, and only when none answers is the request refused.

Item lists (`service/PublicItems.kt`, `repository/VersionedRows.kt`, `utils/TextCache.kt`; every variable is in `ItemLimits`): an instruction or part version can be 400 KB and an account can have any number of them, so their lists take from the same budget.

- **Heads first.** A list reads the newest version of each id without its text (`ItemHead`), then only those rows whole, about 1 MB at a time as a `Flow`. `versionsBy` (every version) is for `GET /instructions?all=true`, which only developer API callers use.
- **`ConversationReads.gather` counts what an answer keeps** (`HeapWeight.ofInstruction`, `ofPart`) and refuses past `CONVERSATION_READ_HEAP_BYTES`: 413 `INSTRUCTIONS_TOO_LARGE` or `PARTS_TOO_LARGE`. The caller's own items, and those shared with them by name, are never left out without that error. A page of parts ends early instead (`nextCursor` goes on from there). Answer with `respondLeased`, so the share is held until the client has the bytes. A sign-in whose instructions are refused goes on without them (`customerInstructions: null`).
- **Agents are counted the same way** (350 KB of steps each, any number of them): `GraphRepository.graphPages` and `nodePages` stream an owner's rows, and name the attributes when a caller needs only an id or a type (`nodeTypes` for the types alone). The list is 413 `AGENTS_TOO_LARGE` past the limit, and one agent's export, which carries the text of every instruction it uses, 413 `AGENT_EXPORT_TOO_LARGE`; either agent still opens in the editor.
- **Memories** are 500 characters each, any number of them: the list is 413 `MEMORIES_TOO_LARGE` past the limit. Everything else that goes through all of them (extraction, deletion, the reindex) reads them as a `Flow` and keeps ids, or the ones it shows its model.
- **Public items are capped, because anyone can publish.** One answer looks at `PUBLIC_ITEMS_MAX` of them (1,000) and takes `PUBLIC_ITEMS_HEAP_BYTES` of their texts (16 MiB), one customer's at most a quarter of either: System's first, then those public the longest, so a later one never pushes out an earlier one. The rest are left out and counted in `public_items_left_out_total{kind}`.
- **Caches of texts are capped by bytes**, not entries: `TEXT_CACHE_BYTES` each (8 MiB); a text over a sixteenth of that is served and not kept.

`/api/v1/admin/*` accepts browser calls only from `ADMIN_PANEL_ORIGINS`. Empty refuses every cross-origin admin call. For a local run of the admin panel (http://localhost:4000) against a local proxy, set in `genai-proxy-server/.env`:

```
ADMIN_PANEL_ORIGINS=http://localhost:4000
```

### Admin e2e

A live run of the admin panel against the dev data needs four local pieces: an admin proxy, a customer proxy, the retrieval server and the panel. The recipe (ports, env, how the run signs in, the rules that keep it off shared settings, and the checks per page) is in `admin-panel/README.md` under "End-to-end test on the local stack". Env files for it stay in a scratch folder at mode 600, never in the repo.

## API Documentation (OpenAPI / Swagger)

The OpenAPI spec is **generated from code at runtime** by the [Smiley4 ktor-openapi](https://github.com/SMILEY4/ktor-openapi-tools) plugin (installed in `Application.kt`). There is no separate YAML file to maintain and no codegen step. The three docs routes below are routed only when `API_DOCS_ENABLED=true`: off by default on every stage, so a missing or misspelled `APP_ENV` can't publish them. The dev Fly app sets it (`fly.toml`); for a local run, set it in `genai-proxy-server/.env`.

- Spec (JSON): `http://localhost:8080/api.json`
- Swagger UI (internal/dev): `http://localhost:8080/swagger` (redirects to `/swagger/index.html`)
- Scalar (customer-facing docs): `http://localhost:8080/docs` — served from `src/main/resources/docs/index.html`, loads the [Scalar](https://github.com/scalar/scalar) bundle from jsdelivr at a pinned version with its SRI hash (bump both together) and reads `/api.json`. The `/docs` route itself is marked `hidden = true` so it stays out of the spec.

JSON schemas are derived automatically from the `@Serializable` request/response data classes referenced in the route documentation — never hand-write a schema.

### Checklist when adding a new API in `activity/`

**1. Import the documented route builders — not Ktor's.**

The documentation DSL only works with the route builders from `io.github.smiley4.ktoropenapi`. If you import `io.ktor.server.routing.get/post/put/delete`, the route still works but silently disappears from the spec.

```kotlin
import io.github.smiley4.ktoropenapi.get     // ✅
import io.github.smiley4.ktoropenapi.post    // ✅
// import io.ktor.server.routing.post        // ❌ route won't be documented
```

(`io.ktor.server.routing.Route` is still needed for the `fun Route.registerXxxRoutes` receiver — only the method builders change.)

**2. Define request/response DTOs as `@Serializable` data classes** in `models/api/` (package `com.genflowly.models.api`). For error and status payloads, reuse the shared doc models from `models/api/CommonResponses.kt` instead of creating new ones:

- `ErrorResponse` — for `mapOf("error" to ...)` responses
- `StatusResponse` — for `mapOf("status" to "success")` responses
- `SuccessResponse` — for `mapOf("success" to true)` responses

**3. Add the documentation block** as the second argument to the route builder, before the handler lambda:

```kotlin
fun Route.registerMyNewRoutes(customerProfileService: CustomerProfileService) {
    authenticate("auth0") {
        post("/api/v1/my-new-endpoint", {
            tags("MyGroup")                      // groups the endpoint in Swagger UI
            summary = "One-line summary"
            description = "Longer explanation of behavior, side effects, preconditions."
            request {
                pathParameter<String>("id") { description = "..." }      // for {id} in path
                queryParameter<Int>("pageSize") {                        // for query params
                    description = "..."
                    required = false
                }
                body<MyNewRequest> {                                     // JSON request body
                    description = "..."
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "What a success returns"
                    body<MyNewResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "When/why this happens"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            // handler exactly as before
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            call.respond(HttpStatusCode.OK)
        }
    }
}
```

Document every status code the handler can actually respond with (including the error branches in `catch` blocks) — the spec is only as truthful as this block.

**4. Authentication is picked up automatically.** Routes inside an `authenticate("auth0") { }` block are marked as protected with the `auth0` bearer scheme in the spec — no per-route security config needed. For `authenticate("auth0", optional = true)` routes, mention the unauthenticated behavior in the `description`.

**5. Register the route in `Routing.kt`** (same as always). Nothing extra is needed for the docs — the plugin discovers routes from the routing tree.

**6. Verify.** Start the server, open `/swagger`, and check the new endpoint: correct tag, request/response schemas render, and the lock icon shows for authenticated routes. Existing tag names are defined in `Application.kt` (`Generation`, `Conversations`, `Instructions`, `Customer`, `Tool Credentials`, `Agents`); if you introduce a new tag, add it there with a description so it renders properly in Swagger UI.

### Special cases

- **Path parameters** come from the route path (`{graphId}`) but still need a matching `pathParameter<T>("graphId")` entry to get a description and type in the docs.
- **Streaming/non-JSON responses**: document the media type and any metadata headers explicitly, e.g.:

```kotlin
code(HttpStatusCode.OK) {
    description = "Plain-text stream of generated chunks"
    body<String> { mediaTypes(ContentType.Text.Plain) }
    header<String>("X-Conversation-Id") { description = "..." }
}
```

See `activity/generation/GenerateTextStreamActivity.kt` for a complete example, or any existing activity file for the standard pattern.

## Default actions (request-agent registry)

An **action** is an internal generation flow the server runs on the user's behalf — not a chat turn the user typed. Current actions: instruction-persona creation, conversation-title generation, and memory extraction ("Learn about User"). Each action resolves the agent (prompt + model + optional graph) that serves it at call time instead of hardcoding prompts.

### Where things live

- **Registry**: the `RequestType` enum (`models/RequestType.kt`) is the single source of truth. Each value carries a `displayName` and the `templateVariables` the server supplies to that action's prompts. Both admin panel and react app render actions straight from this registry via the map APIs — nothing action-specific is hardcoded client-side (the clients keep only fallback labels).
- **Bundled defaults**: `resources/config/request-agent-defaults.json` + prompt files under `resources/config/prompts/`. This is what serves an action when no DDB mapping exists.
- **Mappings**: the `RequestAgentMap` DDB table, keyed `(scope, requestType) → graphId`. Two scopes:
  - `SYSTEM` — the global default, managed in the admin panel ("Default Actions Mapping" page, `RequestAgentMapAdminService`). Mapping a graph transfers it to System ownership.
  - `<customerId>` — a per-user override, managed from the react app's Settings → Default Actions (`CustomerRequestAgentMapService`, `/api/v1/request-agents`). No ownership transfer; the user maps their own agents.
- **Resolution**: `AgentResolutionService.resolve(requestType, customerId)` — customer scope → `SYSTEM` scope → bundled default, cached ~60s per (scope, requestType). Execution goes through `GenerationAgentExecutor` on the **customer's** AI keys; a customer with no key of their own runs on the platform key pool only when their profile's `accountClass` is `PAYGO` (keys of their `tier` and `ANY`), and admin-panel accounts on any platform key. Multi-node graphs run on the retrieval-server LangGraph runtime.
- Note: the customer-chat **default agent is NOT an action** — chat serves the System graph flagged `isDefault=true` directly and never goes through this map.

### Adding a new action

1. Add the enum value to `RequestType` **with its `displayName` and `templateVariables`** — the admin panel's mapping page and the react app's Settings section pick it up automatically from the registry; no client change needed.
2. Add its bundled default to `request-agent-defaults.json` (mapKey, outputFormat, modelPreference, maxTokens) and its prompt files under `config/prompts/` (`{{var}}` placeholders must match the registry's `templateVariables`).
3. At the call site, resolve with `agentResolutionService.resolve(RequestType.NEW_ACTION, customerId)` and execute via `GenerationAgentExecutor.executeWithCustomerKey(...)`, passing exactly the registered variables.
4. Template syntax caveat: the local single-call path renders `{{var}}` (`PromptTemplateRenderer`); the LangGraph path substitutes single-brace `{var}` in node prompts (`genai-engine/routes/retrieve.py`). Agents built in the UI should use single-brace placeholders in their input templates.
5. Emit the standard metrics for the new flow (see Observability below) and never log prompt content in production.

## Deleting user data

Deleting a conversation is permanent and reaches everywhere it is stored; so does deleting an account. There is no archive and no restore. The code:

- `service/ContentDeletionService.kt` deletes one conversation. No app has notes any more, but it still finishes a note's deletion that is open in `PurgeJobs`, and deleting an account still covers the notes that are left (`CustomerNotes`, their vectors and batch documents).
- `service/AccountDeletionService.kt` deletes an account.
- Each deletion is a job in the `PurgeJobs` table, with one row per account or conversation. `PurgeJobWorker` resumes a job a restart or failure interrupted, with backoff, and runs its final sweep 15 minutes later. Deleting the same conversation or test run again starts a finished job again (`PurgeJobRepository.createOrRestart`); one still to finish goes on as it is. What an attempt records is conditional on the request it runs (`requestedAt`): one that was asked for again meanwhile ends that attempt. A memory's job (`service/MemoryCleanup.kt`) leaves vectors it can't delete to one `MEMORY_VECTORS` job per account, so support hears of an unreachable vector DB once. In a sweep, an account whose jobs took a minute leaves its others to the next sweep. Finished jobs stay in the table.

Rules for new code:

- **A new store of conversation, note or account data must be deleted too.** Add it to the matching stage in `ContentDeletionService` or `AccountDeletionService`, with a test. The test should cover what "everywhere" means today:
  - DynamoDB rows and their bookkeeping rows (vector-sync queue, memory-extraction progress, instruction usage).
  - Attachment files.
  - Vectors in the customer's vector DB, and on the platform vector DB cluster a PAYGO customer is assigned to (`get_milvus_clients_for_delete` reaches both; account deletion then gives the assignment back with `PlatformVectorDbAssignmentRepository.release`).
  - Batch-mode note documents.
- **A write must never bring a deleted row back.** An `UpdateItem` on a missing key creates the item. So a write to a row that might have been deleted (anything after the request that created it, such as a title, a pending-run cleanup, a learned-facts marker, or an encoding-pipeline "synced" flag) needs `attribute_exists(<key>)` in its condition, and must treat the conditional failure as "deleted".
- **A deleted conversation stores nothing.** Its row stays as a tombstone: `archivedAt` is set, and only a deletion sets it. So "the row exists" isn't enough. Every write of a message, a run, a title or a coding record checks in the same transaction or condition that the row is live (`LIVE_ROW` in `ConversationRepository`, `_LIVE_ROW` in the engine's `turn_store.py`), since the deletion can come between a turn's start and its reply. A turn is refused with 403 `CONVERSATION_DELETED` before a model is called; a reply that ends later is dropped with the files it made, and only its cost is counted. Reads treat the row as no conversation (403).
- **A coding job's events, diff chunks and connector calls are stored only under its record.** They carry only the job id, so without the `CodingJobs` row no deletion finds them, not even the account's. `CodingAuditRepository` writes them in a transaction that checks the row (`OPEN_JOB`). `deleteJob` closes the row first, then deletes what is under it, and the row last, so nothing is stored behind a running deletion and one that stops halfway is found again. A job's record belongs to the chat it ran in, whoever ran it: it is checked against the chat owner's row.
- **A search must check each hit against its source row.** Vectors can outlive their source until a delete reaches the customer's vector DB:
  - The searches of the apps check rows through `service/IndexHits.kt` (see "What a search shows").
  - Agent knowledge search checks them in `genai-engine/graph/visibility.py`.
  - A new vector-backed read needs the same check.
- **Files are shared along forks.** A fork copies its messages' file references, so a file is deleted only once no conversation in its fork tree still references it.
- **Agent scratch files expire.** Nothing records which conversation an agent's scratch folder belongs to. They're tagged `retention=scratch` and the attachments bucket expires them after a day; see `genai-proxy-server-cdk/lib/s3-stack.ts`.

## Telling the index

The keyword and vector index (`encoding-server/development.md`, "The unified index: the write path") learns of every change through one queue. The proxy sends ids only; the indexer reads the record itself, so an event that comes late, twice or out of order leaves the index as the records are. Messages: `models/IndexEvent.kt`, checked against `encoding-server/tests/fixtures/index_events.json`, which the indexer's tests read too.

- **Saves need no call.** `config/IndexedWrites.kt` sees every successful write of the one `DynamoDbClient` and hands the event to `service/IndexEvents.kt`: `upsert` for an exchange, memory, instruction or part, and `queue-missing` for a stored embedding key, a chosen embedding model, a connected vector DB and a yes to "Index my chats". It reads nothing, and an error in it leaves the write as it is.
- **A write that doesn't show whose rows it writes says so** on its request: `.overrideConfiguration { it.indexed(IndexWrite.Of(customerId)) }`. A message is its conversation's owner's, not its author's.
- **A deletion needs a stored event.** Delete through `IndexEvents.deleting`, which stores the event before anything goes, or in a deletion job that calls `IndexEvents.request` once the records are gone; then mark the request `IndexWrite.DeletedByJob`.
- A write that does neither fails every contract test that runs it (`contract/DynamoDbLocal.kt`), and in production counts in `index_write_unseen_total`, which raises an alarm.
- **What can be lost.** A save's event waits in memory; one the queue doesn't take becomes an `INDEX_EVENT` row of `PurgeJobs`, which the sweep sends and then deletes. Only a server that is killed between the write and the send loses it, and the item's next save repairs that. Deletions and `queue-missing` from a stored row are never lost.
- **A reply the engine stores itself** never passes the proxy's client: the generation routes say `ExchangeSideEffects.expectReply` as it starts and `replySaved` when it is there. When nobody says so (the client left early, or the stream ended without word that the reply is stored), the sweep sends the event half an hour after the start and again, every half hour at least, while the conversation names the reply's run as pending (a run can wait an hour for an answer, more than once; it ends after seven days at most), then once more. A client that watches the run to its end through the reattach route has the event sent at once: the engine takes the run out only after it has stored the reply or given it up. **One reply can still be missed:** the engine names the reply, so when its first answer to a turn is lost for good (`TURN_CONNECTION_LOST`), or the server is killed before it came, there is nothing to look for. That exchange isn't in the index until it is saved again or the customer is reindexed.
- **Deleting an account** (`service/CustomerIndexDeletion.kt`) sends `delete-customer` once the content is gone and again after the final sweep, then once a day until the indexer's row says it is done. Until then the job keeps the customer's embedding keys, 24 hours at most, and their vector DB row. `PurgeRepository.holdEmbeddingKeys` marks those keys `heldForDeletion`; every reader of a key (here, `genai-engine/engine/graph/credentials.py`, `encoding_library/utils/vendor_keys.py`) takes a marked one for none, and only the indexer's deletion asks for it.
- **Another model family is the customer's choice** (`service/OlderItems.kt`). Vectors of two families can't be compared, so after such a change older items are found by their words only until they are embedded again, which the customer's provider charges for. `embeddedFamily` of `CustomerPreferences` holds the family that all items have; it is noted before a key or a model changes. While it differs from the family of the model of now, no `queue-missing` is sent, whatever asks for one, and the Lambdas queue nothing by themselves. `GET /api/v1/embedding-models/older-items` says whether there is something to embed again, and `POST .../embed-again` moves the family on and stores one `reindex` in the same write, so a second press starts nothing. Only this and an admin's request (`service/CustomerIndexAdminService.kt`) send a `reindex`, and an admin's leaves the older items as they are. A change within a family, a first key and a replaced one offer nothing.
- **One of two ways embeds a text.** Where the queue is on, the index does; elsewhere the encoding server and the engine do. `service/EmbeddingPath.kt` is the one place that says which, for the whole stage. With the queue on, no save, edit, version, sync or key change calls `/encode-*`, `ensure-collections` or `/vectors/reembed`; a Mac's own vectors (`POST /sync/vectors`) are answered as sent and stored nowhere; and an embed still waiting in `VectorSyncPending` goes to the index. A new call that embeds asks `CustomerEntitlementService.embedsIntoCollections` (`contract/OneEmbeddingPathContractTest.kt` lists them all).
- **Deletions go to both**, whichever way is on.
- **On and off.** The stage has an index once the secret `INDEX_SET_UP` is `done`. A deploy sets it when it has proven the set-up, and no deploy removes it. Until then the proxy behaves as if `INDEX_EVENTS_QUEUE` in `fly.toml` and `fly.production.toml`, which always names the stage's queue, weren't there. With both and without `INDEX_QUEUE_TABLE`, `INDEX_STATUS_FUNCTION`, `AWS_REGION` or `AWS_ACCOUNT_ID` (the deploy sets the last two), or with another value of `INDEX_SET_UP` or `INDEX_SAVES`, the server doesn't start. `INDEX_SAVES` says who embeds what is saved: `on`, the index; `off`, the encoding server. `GET /health` says it as `X-Index-Saves`, and has no such header on a stage without an index.

### Switching a stage over, and back

A stage switches itself, at the first deploy after the steps of `encoding-server/postgres/README.md` are done:

1. The deploy proves the set-up, then sets `INDEX_SET_UP` and deploys the proxy. From then on the index embeds what is saved. It writes its vectors into the same collections, in the same rows, so the engine's search finds new items by meaning before it changes itself.
2. When the live proxy says `X-Index-Saves: on`, the engine's search follows (`RAG_INDEX_FED`, `genai-engine/development.md`).

When something is wrong with the search, **the engine goes back first** (`RAG_SEARCH_USES = ""`) and the proxy keeps sending: search answers as before, and nothing is lost.

**Turning the proxy's saves back is the last resort**: `INDEX_SAVES = "off"` in the stage's file, and a deploy, which takes the engine back first by itself. The queue still hears of deletions. The collections then get what is saved, and the index keeps the text it had. So the deploy leaves a note on the engine, `RAG_INDEX_BEHIND`.

#### `RAG_INDEX_BEHIND`: the index missed something

A Fly secret of the engine that only the deploy reads. It is set when the proxy stops feeding an index that was in use: before a deploy with `INDEX_SAVES = "off"`, and before or after one where the live proxy says on `/health` that it doesn't feed the index. While it is there, searches are answered as before the index, also when the proxy feeds it again. Otherwise an item that was edited in between would be found by its old text. No deploy removes it.

To end it:

1. Set `INDEX_SAVES = "on"` and deploy, so that the index misses nothing more. The run says that the engine still waits.
2. Find out who saved something in between: from the start of the deploy that turned the saves off to the end of the one of step 1, in UTC. This reads four whole tables, so run it once. It prints customer ids, which belong in no issue or chat:

   ```sh
   FROM=2026-12-27T17:00 TO=2026-12-27T19:00
   for t in Conversation:customerId CustomerMemory:customerId Instructions:creator Parts:creator; do
     aws dynamodb scan --table-name "${t%%:*}" --projection-expression "#who" \
       --filter-expression "#at BETWEEN :from AND :to" \
       --expression-attribute-names '{"#who": "'"${t##*:}"'", "#at": "updatedAt"}' \
       --expression-attribute-values '{":from": {"S": "'"$FROM"'"}, ":to": {"S": "'"$TO"'"}}' \
       --query "Items[].${t##*:}.S" --output text
   done | tr '\t' '\n' | sort -u
   ```

3. Reindex each of them (`encoding-server/development.md`, "Reindex a customer"), **only with the owner's OK**: it embeds what changed on the customer's own key, which their provider charges for, and takes in items the index never had. Wait until the dashboard shows that the events are done.
4. Remove the note, then run the stage's proxy workflow, which switches the engine to the index:

   ```sh
   flyctl secrets unset RAG_INDEX_BEHIND --stage --app genai-retrieval-server-<stage>
   ```

Step 4 may come at once, without a reindex:

- when nobody saved anything in between (step 2 prints nothing);
- when the index's table was emptied, because it then holds no old text;
- when the note was set and nothing was missed: a deploy with `INDEX_SAVES = "off"` took the engine back, the proxy's own deploy then failed, and `INDEX_SAVES` was set to `"on"` again before another one succeeded. The old release went on feeding the index all the time. Be sure of that: the run says "The proxy's deploy did not succeed", and `/health` says `X-Index-Saves: on`.

#### By hand

**After a manual rollback of the proxy** to a release from before the switch, also set `RAG_SEARCH_USES = ""` and deploy the engine: such a release doesn't feed the index, and its `/health` has no `X-Index-Saves`. What is saved while it is live, the index misses, so a reindex comes before `RAG_SEARCH_USES` is set back:

1. Bring the proxy forward with its deploy workflow. It sees that the live release doesn't feed the index, and sets `RAG_INDEX_BEHIND`. When the new release was put back by hand instead, set the note yourself: `flyctl secrets set RAG_INDEX_BEHIND=on --stage --app genai-retrieval-server-<stage>`, then run the workflow.
2. Go through the steps under `RAG_INDEX_BEHIND`, from step 2 on. "In between" begins with the rollback.
3. Set `RAG_SEARCH_USES` back, and deploy.

**Before `INDEX_SET_UP` is unset**, set `INDEX_SAVES = "off"` and deploy, then follow the order of `encoding-server/postgres/README.md`, "Off again". Unset directly, the saves that were still on their way to the index are dropped, and the encoding server never embedded them either: nothing finds those items by meaning until they are saved again.

A stage whose `INDEX_SET_UP` is unset has no index again. The sweep drops the saves that were still stored for it and keeps the deletions for the next one. What is deleted from then on isn't noted for the index, which still holds it: empty the index's tables before `INDEX_SET_UP` is set again.

## DynamoDB access rules

Every table is PAY_PER_REQUEST, so each read is paid for and adds latency. Rules for every repository, in the proxy and in the Python services:

- **No `Scan` outside a scheduled job or a one-time migration.** Every read in a request path is a `GetItem`, a `BatchGetItem` or a `Query` on a table key or a GSI in the catalog below. The scans that exist are jobs: the weekly vendor-key probe over `CustomerVendorApiKeys`, the nightly Zilliz heartbeat over `CustomerVectorDBConfig`, and one-time migrations such as `MemoryRepository.scanUnversioned`.
- **Every repository method names the key or index it uses in its KDoc** (docstring in Python), for example "One Query on `emailIndex` (PK email)". A reviewer should be able to check the access pattern without reading the request builder.
- **List reads set a `ProjectionExpression`** naming only the attributes the caller uses.
- **A read that promises every row goes through `queryAll`** (`repository/DynamoSupport.kt`) or the SDK's `queryPaginator`: one `query` answers at most 1 MB and leaves the rest out without an error. **One that promises the first N matching rows goes through `queryFirst`**: a `limit(...)` counts rows before the filter, and the 1 MB counts attributes the projection leaves out. A bare `query` is for a row found by its key alone, or for one page whose key goes back to the caller.
- **Rows that hold what customers wrote have no bound on their number or size.** Never collect them all without a budget: read them a page at a time and keep only what is needed, or count them ("Conversation limits" above).
- **Reads are eventually consistent**, except a read whose result decides a conditional write that follows it: that read sets `consistentRead(true)`. GSI queries are always eventually consistent.
- **Attribute names go through `#name` placeholders** when they are reserved words (`status`, `name`, `data`, …) or contain a dot (`extra.*`, see below): an unescaped dot is a map path.
- **New tables and indexes go in `genai-proxy-server-cdk/lib/dynamodb-stack.ts`**, appended at the end of `dynamoDbTableList`. `FlyioIamStack` grants that list to the proxy and retrieval-server users in groups of 40 tables per managed policy (IAM caps a policy at 6,144 characters); appending keeps every existing table in its policy. CloudFormation adds one GSI per table per deploy, so two new indexes on one existing table ship in two deploys. Encoding lambdas get per-table grants by name in `encoding-server-cdk/lib/lambda-stack.ts`.
- **After any table or index change**, run `npm run ddb-schema` in `genai-proxy-server-cdk` and commit `genai-proxy-server/src/test/resources/ddb-schema.json`. The proxy workflow runs `npm run ddb-schema:check` and fails on a stale file.

### Access catalog (new and changed)

| Table | Keys | New index or item | Access pattern it serves |
| -- | -- | -- | -- |
| `CustomerProfile` | PK `sub`, SK `client` | GSI `emailIndex` PK `emailLower`, projection `customerId`, `username`, `client`, `createdAt` | admin lookup by email (Customer usage) |
| `CustomerProfile` |  | attributes `accountClass`, `tier` on the item | read free on the per-request profile read (System API keys) |
| `SystemApiKeys` (new) | PK `keyId` | GSI `kindIndex` PK `kind`, SK `kindSort` = `vendor#status#keyId` | pool load: four queries, one per kind, at boot and on refresh; admin list by kind (System API keys) |
| `SystemApiKeyUsage` (new) | PK `keyId`, SK `usageDate` | — | per-key usage, one query per key for the window, run in parallel, cached 60 s (System API keys) |
| `CustomerPreferences` | PK `customerId` | items `#paygo-limits`, `SYSTEM#VENDOR_ALLOWLIST` (exists) | one `GetItem`, cached 30 s (System API keys, Admin panel redesign) |
| `CustomerAIUsage` | PK `customerId`, SK `usageDate` | items `cap#{YYYY-MM}` and `cap#{YYYY-MM-DD}` kept with `ADD` by the same writers | FREE cap check: one `BatchGetItem` of two keys, cached 10 s per customer (System API keys) |
| `CustomerAIUsage` |  | attributes `audioInputTokens`, `audioOutputTokens`, `extra.*` | per-customer usage page, one range query (Customer usage) |
| `AdminAuditLog` (new) | PK `adminCustomerId`, SK `sk` = `ts#requestId`; GSI `targetIndex` PK `targetId`, SK `ts`; TTL `expiresAt`, 400 days | — | who changed what, by admin and by target |
| `UsernameLookup` | PK `username` | exists | admin lookup by username (Customer usage) |
| `CustomerVectorDBConfig` | PK `customerId` | attributes `platformClusterId`, `platformTier`, `platformAssignedAt` on the item | a PAYGO customer's platform vector DB cluster, read with the `GetItem` every vector operation already makes, then cached 60 s (Vector DB clusters) |
| `SystemApiKeys` |  | VECTOR_DB rows: `encryptedEndpoint`, `endpointHint`, `assignedCustomers` (ADD), `collectionCount`, `rowCount`, `capacityCheckedAt` | platform vector DB clusters, loaded with the pool's `kindIndex` query (Vector DB clusters) |
| `Message` | PK `conversationId`, SK `messageId` | GSI `conversationSequenceIndex` PK `conversationId`, SK `sequence` (number), projection `role`, `previousMessageId`, `customerId`, `createdAt`, `instructionId`, `instructionVersion`, `aiConfig` and the token and cost attributes, never content | a chat's order, turns and usage in one small query; a page's messages are then read by id (chats in parts, UA-815) |
| `CustomerToolCredentials` | PK `customerId`, SK `toolType` | attribute `keyAddresses` on the item; item `SYSTEM#MIGRATION#KEY_ADDRESSES` / `DONE` | read with the key itself; the marker with one `GetItem`: by the engine for a connector's key until it is there, by the proxy for a key without a list (Where a connector's key may be sent) |

The table and index names are constants in `constants.kt` (`SYSTEM_API_KEYS_TABLE`, `SYSTEM_API_KEYS_KIND_INDEX`, `SYSTEM_API_KEY_USAGE_TABLE`, `ADMIN_AUDIT_LOG_TABLE`, `ADMIN_AUDIT_LOG_TARGET_INDEX`, `CUSTOMER_PROFILE_EMAIL_GSI`, `CUSTOMER_PROFILE_EMAIL_LOWER_KEY`).

`conversationSequenceIndex` decides what may be written to `Message`: DynamoDB refuses a row whose `sequence` is there but isn't a number (`NULL` included), so every writer (`ConversationRepository.messageItem`, the engine's `turn_semantics/rows.py`) writes one, and `MessageSequenceIndexContractTest` saves a message in each way. A row without `sequence` is stored but not listed. An index's projection can't be changed, only the whole index dropped and built again. CloudFormation doesn't wait until a new index is filled, so it is read only through `MessageSequenceIndex`, which copes with its absence.

`emailIndex` keys on `emailLower`, the email trimmed and lowercased (`CustomerProfileRepository.emailLowerOf`, the same comparison the admin allowlist makes), never on `email`:

- DynamoDB refuses an empty string as an index key, so an item whose key attribute is `""` takes no write at all. Legacy rows may hold `email = ""`; keyed on `email`, they would stop accepting updates once the index exists.
- Every writer that sets `email` also sets `emailLower` and `emailVerified`, and only when it is non-blank. Today that is onboarding alone (a new profile, and the re-verification of one without `emailVerified`, which also removes an email Auth0 doesn't verify). `email` itself is never written blank.
- `findByEmail` normalizes its input the same way, so the lookup ignores case and surrounding spaces.
- `ProfileEmailLowerBackfill` gives rows written before `emailLower` existed their value: on boot, in the background, once. It checks the marker item `SYSTEM#MIGRATION#PROFILE_EMAIL_LOWER` in `CustomerPreferences`, scans `CustomerProfile` (allowed: a one-time job), sets `emailLower` with `attribute_not_exists(emailLower)` and writes the marker. Instances racing are harmless, and a failure retries on the next boot.

### `CustomerAIUsage` items

One partition per customer; every item kind is told apart by its sort key (`usageDate`), all UTC:

- **Rollup rows**, `{YYYY-MM-DD}#{category}#{vendor}#{dim3}`: one per day, category (`llm`, `embedding`, `vector_db`, `web_search`, `developer`), vendor and model, op type or search depth. Writers `ADD` their numeric deltas and `SET` `category`, `vendor`, `dim3`. `UsageRollupRepository.queryRange` reads a date window with one `Query` (`usageDate BETWEEN from AND "to~"`).
- **What each category counts.** `llm`: `requestCount` (one per reply), tokens by bucket, `costUsd`, `reasoningCostUsd`. `embedding` (encoding library `record_embedding_usage`): `requestCount` = the vendor API calls one `create_embeddings` made, or the requests a finished Voyage batch job served; `totalTokens`, `costUsd` (the catalog's embedding rate). Voyage tokens are the vendor's own counts; OpenAI's are counted with tiktoken the way langchain_openai's wrapper splits and batches them (it drops the response's `usage`). `create_embeddings` records at once in a Lambda and off the caller's thread in the retrieval server, so an embedding on the chat path waits on no catalog read or usage write. `vector_db` (vendor `milvus`, dim3 the MilvusClient method): `opCount` for every call through `get_milvus_client` (`search`, `query`, `get`, `insert`, `upsert`, `delete`, `create_collection`, `drop_collection`, `has_collection`, `describe_collection`, `list_collections`, `flush`, …), failed ones included, local helpers (`create_schema`, `prepare_index_params`, `close`) not. A Lambda writes each op at once; the retrieval server adds them up in process and writes one `ADD opCount :n` per customer, day and op every 5 s from a background thread (and at exit), so a search waits on no usage write. `web_search` (vendor `tavily`, dim3 the depth): `requestCount` (searches) and `creditCount`.
- **All-time developer key rows**, `total#developer#apikey#{keyId}`.
- **Cap counters**, `cap#{YYYY-MM}` and `cap#{YYYY-MM-DD}` (UTC): `costUsd` (number, USD) and `requestCount` (number), LLM and embedding usage together, kept with `ADD` by the usage writers in the same post-response write (the first `ADD` creates the item), for every customer whatever their class, so a class or tier change counts the day already under way. One request is one LLM reply (one vendor's answer in a turn, a test run) or one embedding call. They carry no `category`, `vendor` or `dim3`. Writers: the proxy's `UsageRollupRepository.incrementLlmUsage` (`addCapUsage`, two `UpdateItem`s run beside the rollup write, `ADD #count :one, #cost :cost` with `#count` = `requestCount`, `#cost` = `costUsd`, the cost written as a plain decimal and left out when unpriced); the encoding library's `record_embedding_usage` (`ADD #count :n, #cost :cost`, `n` the vendor requests the call made: the API calls of one `create_embeddings`, or a finished Voyage batch job's requests for that customer; at once in a Lambda, off the caller's thread in the retrieval server). The FREE cap check reads both with one `BatchGetItem` (`PaygoCapRepository.getCounters`; in Python `paygo.read_counters`).
- **Audio buckets** on LLM rows: `audioInputTokens`, `audioOutputTokens`, added like the other token counts.
- **`extra.*` buckets** on LLM rows: a token count the vendor reports with no standard field is added as a top-level number attribute named `extra.<the vendor's name>` (`extra.accepted_prediction_tokens`, `extra.cache_5m`, …) in the same `UpdateItem`, always through a placeholder: `ADD #x0 :x0` with `#x0` = `extra.accepted_prediction_tokens`. `queryRange` returns them in `UsageRollupRow.metrics` under the full name (`UsageRollupRow.extraBuckets()` strips the prefix).
- Both come from the message: the retrieval server normalizes each vendor's usage (`graph/token_usage.py`, see its development guide) and streams `audio_input_tokens`, `audio_output_tokens` and `extra`; `parseRetrievalEvent` / `usageExtras` read them into `Message.audioInputTokens`, `audioOutputTokens` and `extraTokens` (voice turns from the adapters' usage events), the message item keeps them, and `incrementLlmUsage` adds them through `addTokenBuckets`. `TokenBuckets.sanitize` gates every extra name (`^[A-Za-z][A-Za-z0-9_]{0,63}$`, positive counts, at most 32) before it becomes an attribute name. A chat turn's audio share is priced at the catalog's audio rates (`TokenUsageBreakdown.audioInputTokens` / `audioOutputTokens`).

Sort keys starting with a letter (`cap#`, `total#`) sort after every date, so a date window never returns them.

### FREE caps

PAYGO FREE customers are stopped at a cap until it resets; PAID, BYOK and unclassified customers are never checked.

- **The caps** live in one item of `CustomerPreferences`, `customerId = "#paygo-limits"`: `free` (map: `usdPerDay`, `usdPerMonth`, `requestsPerDay`, numbers), `updatedAt` (ISO-8601 UTC), `updatedBy` (admin customer id). A missing item or field means the default: $1.00 a day, $10.00 a month, 200 requests a day (`PaygoCapService.DEFAULT_FREE_CAPS`). Admins read and replace it with `GET` / `PUT /api/v1/admin/paygo-limits` (body `{"free": {"usdPerDay", "usdPerMonth", "requestsPerDay"}}`, each from 0; 0 stops every FREE request). The proxy caches it 30 s per process; a save applies at once on the instance that took it.
- **The counters** are the `cap#` items above. Days and months are UTC: a day cap resets at the next UTC midnight, the month cap at midnight UTC on the first of the next month.
- **The check** (`PaygoCapService.check`) runs before a chat turn starts (`GenerationOrchestrator.processTextGenerate*`, both routes, developer API keys included) and before every internal generation (`GenerationAgentExecutor`: titles, memory, personas). The customer's class comes from `CustomerAccountCache`, so a BYOK or PAID customer costs no read at all. For a FREE customer it is one `BatchGetItem` of their two counters, cached 10 s per customer and UTC day, and the caps from their 30 s cache, loaded at once on a miss. At or over any cap (`usdToday >= usdPerDay`, `usdMonth >= usdPerMonth`, `requestsToday >= requestsPerDay`; when several are reached the one that resets last is named) the request is refused: a chat route answers 429 with `LIMIT_REACHED`, params `cap` (`daily_usd` | `monthly_usd` | `daily_requests`) and `resetsAt` (ISO-8601 UTC), and `Retry-After` in seconds; an internal generation throws `PaygoLimitReachedException`, a `NoCustomerAIKeyException`, which its callers already skip silently (no title, no memory). Counters are written after each response, so a customer can pass a cap by what is in flight and by the last 10 s. A failed read lets the request through (counted as `result="error"`): a counters outage must not stop every FREE customer.
- **`/onboard`** carries `usage` for PAYGO FREE customers only: `{usdToday, usdMonth, requestsToday, caps: {usdPerDay, usdPerMonth, requestsPerDay}, resetsAt, dayResetsAt, monthResetsAt, limitReached}`, where `resetsAt` is the reached cap's reset or else the next daily reset, and `limitReached` is the cap code or null. The admin lookup returns the same object for every customer it finds (one `BatchGetItem` for all of them), with `limitReached` only for FREE.
- `NO_PLATFORM_KEY` is the code for a PAYGO request no platform key can serve.
- **Python** (`encoding-library/src/encoding_library/utils/paygo.py`, shared by the retrieval server and the encoding lambdas) applies the same rules with the same reads and caches: class and tier from one Query on `customerIdIndex` (Limit 1, cached 60 s), the counters with one `BatchGetItem` (10 s per customer and UTC day) and `#paygo-limits` with one `GetItem` (30 s), a failed counter read letting the request through. Only PAYGO FREE customers are checked, before any key is picked: an embedding (`vendor_keys.resolve_embedding_key`) raises `EmbeddingLimitReached`, an `EmbeddingKeyMissing`, so the encode stops with nothing embedded and the record stays pending (`create-and-store` returns `code`, `parse-and-chunk` returns no batches, the Voyage accumulator leaves the note `pending`; the retrieval server's `/encode-memory` and `/encode-conversation` answer 429 with the proxy's error body `{"error", "code": "LIMIT_REACHED", "params": {"cap", "resetsAt"}}` and `Retry-After`, and the proxy keeps the memory or exchange in VectorSyncPending and retries it at `resetsAt` (`VectorRetryService.limitRetryAt`: no sooner than a minute, no later than 32 days, an attempt like any other); `/search` answers the same body, 429 with `Retry-After` at a cap and 503 for `NO_PLATFORM_KEY`, and the proxy's `/search` and instruction search relay it to the app with the same status, code and checked params (`SearchRefusedException`, `respondSearchFailure`), which the web and iOS apps show as their PAYGO banner); an LLM call whose key the retrieval server resolves itself (`graph.credentials.resolve_credentials`: durable runs, helpers on another vendor) raises `LimitReached`, sent on the stream as `{"error", "code": "LIMIT_REACHED", "params": {"cap", "resetsAt"}, "error_type": "paygo"}`.

### `SystemApiKeys` and `SystemApiKeyUsage` items

`SystemApiKeys` holds one row per platform key (`SystemApiKeysRepository`, the in-memory `PlatformKeyPool` and `SystemApiKeyService`):

- `aiVendor` is the lowercase provider id the retrieval server uses (`openai`, `anthropic`, `gemini`, `groq`, `voyage`, …), never the uppercase `AIVendor` name.
- `kindSort` is `<aiVendor>#<status>#<keyId>` and is rewritten with every status change, in the same conditional `UpdateItem`.
- `encryptedKey` is the KMS ciphertext; `keyLast4` is the only visible part. `tier` is `FREE`, `PAID` or `ANY`; `status` is `ACTIVE`, `STANDBY`, `RETIRING`, `RETIRED` or `INVALID`; `retireAt`, `lockedModel`, `validatedAt`, `lastUsedAt`, `invalidAt`, `invalidReason`, `migratedFrom`, `createdAt`/`By`, `updatedAt`/`By` are optional strings.
- A key serves traffic while `ACTIVE`, or `RETIRING` until `retireAt`. Readers outside the proxy pick ACTIVE before RETIRING and treat a RETIRING row past `retireAt` as retired.

`SystemApiKeyUsage` holds one item per key per UTC day, SK `usageDate` = `YYYY-MM-DD`. Every writer `ADD`s, so the first write of a day creates the item:

- Day totals: `requestCount`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costUsd` (the same rate-card and catalog arithmetic as the per-message cost).
- The same counters per model, as top-level attributes named `model#<model>#<counter>` (`model#gpt-5-mini#inputTokens`), always through a placeholder (`ADD #m0 :v0`). A reader splits the name at the first and last `#`, so a model name may contain `#` or `.`.
- `requestCount` and the model's `requestCount` go up by one per call; a count the call didn't report is left out.
- Writers: `UsageRollupRepository.incrementLlmUsage` for a message with `platformKeyId` (a chat reply on the key the proxy picked), and `PlatformKeyUsageRecorder` for the proxy's own generations (titles, personas, memory). In Python, only keys a Python pool picked, which the proxy never learns: `usage_tracking.record_embedding_usage(..., platform_key_id=)` for every embedding call on a platform key (retrieval server and encoding lambdas: `requestCount` += the vendor requests, `inputTokens` = the embedding tokens, `costUsd`, at the batch rate for a Voyage batch job), and `usage_tracking.record_platform_key_llm_usage` for an LLM call the retrieval server ran on a key its pool picked (one request, the token buckets, `costUsd` from `AIModelCatalog` with the proxy's arithmetic, left out when unpriced). Python finds a model's catalog row in the proxy's order (`embedding_pricing._catalog_item`, like `ModelCatalogService.getCatalogEntry`): the id's own row, else the newest dated snapshot of an alias (`claude-opus-4-5` → `claude-opus-4-5-20251101`); a dated id the catalog lacks is never priced as its base model. Both sides test against the same cases, `encoding-library/tests/fixtures/model_catalog_lookup_cases.json` (`ModelCatalogLookupCasesTest`, `test_llm_pricing.py`): change the lookup on both sides and the cases together. A call Python can't price counts in `llm_cost_unpriced_total` and is logged once per model per process. A call on the key the proxy named is never written in Python, and neither are LLM cap counters: the run's usage reaches the proxy, which writes them. So that each token lands on exactly one key, a run's usage names the calls that ran on a key the retrieval server's own pool picked (a helper or a step on another vendor) under `other_keys`, shaped like `by_model` (`"provider/model"` to token buckets; `graph.other_keys`: `get_llm` marks a chat model built on `PooledCredentials`, and a callback handler in the run's config adds up the marked calls, streamed and non-streamed runs alike). The proxy writes the turn's key only the rest: tokens less those, cost less theirs at their models' rates (`Message.usageOnOtherKeys`, `UsageRollupRepository.platformKeyShare`; `GenerationAgentExecutor` likewise for internal generations). A proxy that predates the field ignores it; the customer's rollup and cap counters always get the whole turn.

- **VECTOR_DB rows** are platform Zilliz clusters: `aiVendor` `zilliz`, the token in `encryptedKey`, the endpoint (a secret too) in `encryptedEndpoint`, `endpointHint` the only visible part of it. `assignedCustomers` counts the customers assigned to the cluster (see "Platform vector DB clusters"); the daily Zilliz heartbeat writes `collectionCount`, `rowCount` (Milvus's row count per collection, summed) and `capacityCheckedAt`. Their `SystemApiKeyUsage` days count operations only: `requestCount` and `model#<operation>#requestCount` (the MilvusClient method: `search`, `insert`, `delete`, …), no tokens or dollars.

### Platform vector DB clusters (PAYGO)

A PAYGO customer with no vector DB of their own gets a platform cluster (`encoding_library.utils.platform_vector_db`, used through `vector_db.get_milvus_client`). Vectors stay in the shared `{type}_{model}` collections every cluster has, with tenancy in the `customer_id` partition key.

- **Sticky assignment.** On a PAYGO (or admin-panel) customer's first vector operation, the library picks an ACTIVE cluster their tier may use (fewest `assignedCustomers`, then fewest rows) and records it with one `TransactWriteItems`: an `UpdateItem` on their `CustomerVectorDBConfig` row setting `platformClusterId` conditional on `attribute_not_exists(platformClusterId)`, and an `UpdateItem` `ADD assignedCustomers 1` on the cluster conditional on it being ACTIVE. A racing process reads the winner back. Later operations read the assignment with the `GetItem` they already make, cache it 60 s per customer, and take the cluster's credentials from the in-memory pool: no DynamoDB or KMS call per operation. A STANDBY, RETIRING or INVALID cluster keeps serving the customers on it; only new assignments skip it. No cluster for the tier: `NoPlatformVectorDB` (a `VectorDBNotConfigured` with code `NO_PLATFORM_KEY`).
- **A row with only an assignment is not the customer's vector DB.** `CustomerCredentialsRepository.hasVectorDBConfig`, the `/onboard` status list and the class backfill read a row as configured only when it has an `endpoint`. Saving their own config is an `UpdateItem` that keeps the assignment; removing it keeps the assignment too. The customer can neither see nor edit it.
- **Own cluster wins.** A customer whose row holds an endpoint and token uses their own cluster, as before. A PAYGO customer who later connects their own cluster writes and reads there from then on (within the 60 s cache); the vectors they wrote while on PAYGO stay on the platform cluster, unsearched, until they are deleted, and every delete reaches both clusters. A tier change moves nothing. A customer switched to BYOK without a cluster of their own gets no vector DB; their old assignment only serves deletes.
- **Isolation.** Every client issued for a platform cluster is a `TenantGuardedClient` bound to one customer: `search`, `query` and `delete` must carry exactly `customer_filter(customer)` (optionally `and (…)` one parenthesized group), `insert`/`upsert` rows must carry the customer's `customer_id`, `create_collection` only a shared name with the partition key, metadata calls pass, and everything else (`get`, `ids=`, `drop_collection`, `flush`, iterators, …) is refused before it reaches Milvus. The unified search's instruction allow-list (`instruction_key in [...]`, keys the proxy checked) is the one cross-customer read it lets through.
- **Admin.** Clusters are managed on the System API keys routes with `kind=VECTOR_DB` (body adds `endpoint`; `apiKey` is the token). The proxy validates by listing collections over the cluster's REST API (`ZillizRestClient`, https only, host under `PLATFORM_VECTOR_DB_HOST_SUFFIXES` or Zilliz Cloud's domains, no redirects, 5 s). Rotate replaces the token on the same row. Retire is refused while `assignedCustomers` > 0 or the cluster holds rows (counted live, else the heartbeat's count), and its status change is conditional on no customer being assigned meanwhile.

### What a search shows, and what a Mac may push

- **The index finds, DynamoDB shows.** Every search asks the engine through `RetrievalServerClient.found` (`service/IndexHits.kt`): the search bar (`UnifiedSearchService`), the instruction search (`searchInstructions`) and the part search (`searchParts`). `RetrievalServerClient.search` gives the engine's hits as they come, so it is marked `@UncheckedHits` and code that calls it doesn't compile.
- **A hit is a result only by what the item says now.** An instruction or a part, the customer's own or shared with them, goes through `Hit.answeredBy`: `CurrentText` picks the passage out of the current text, where a line or a sentence of the found chunk still stands and the query has no word that only the chunk says, else where all the query's words are. A hit with neither is left out. `Hit.ofTheirOwn` is for what nobody else can open (conversations, memories). `found` asks for 50 hits more than the caller wants; `shown` looks them up only when others are left out, and the next one takes the place. When the unified index answered (`mode` is set), "all the query's words" goes by that index's own rule (`IndexWords`). The engine says with every answer, of the unified index and of the collections, whether a part of the search failed (`part_failed`). When it did and nothing can be shown, `shown` throws: an empty answer always means no match.
- **What may be shown is decided after the engine answered.** It can take seconds, so the instruction and the part search read the found items' newest versions, shares and blocks then (`rolesNow`, one batched read of each of the last two).
- **`POST /api/v1/sync/vectors`** takes the instructions and parts the account may read at that moment, its own and those shared with it (`ReadableItems`, by the check the search uses), and chats only with the `indexChats` preference. Rows it doesn't take are left out without a word: a released Mac app marks a push as sent on a 200, whatever `upserted` says, and sends it all again on any other answer. When it can't read whether it may take a row, it answers 503 and takes none.

### Platform keys in the proxy

`service/PlatformKeyPool.kt` holds every `SystemApiKeys` row in memory so that picking a key costs no DynamoDB and no KMS call:

- **Loading**: one `kindIndex` Query per kind at boot, every 60 s, and within 10 s of the `SYSTEM_KEYS` cache version moving (one GetItem). ACTIVE and RETIRING keys are decrypted as they load, once per ciphertext; a reload reuses the plaintext of an unchanged row. A write this process makes is applied to the pool at once.
- **Selection** (`select(kind, vendor, tier, model)`): the tier rules above (FREE: FREE or ANY; PAID: PAID or ANY; ANY: all), ACTIVE before RETIRING (a RETIRING row past `retireAt` is out), not cooling down, least recently picked in this process. A locked key runs its locked model.
- **Who runs on it**: the same rules as in Python (a customer's own key always wins; BYOK and unclassified customers never use the pool). The admin panel's own account runs on any tier; the model-catalog refresh and the panel's model list take any ACTIVE key of the vendor (`peek`, not counted as a pick).
- **Vendor errors** (`KeyFailure.classify`, the stream's `error_type` first): a 401 stops the key being picked at once and marks it INVALID in the background (`reportRejected` → `markInvalid`: conditional on ACTIVE or RETIRING, the reason redacted, `SYSTEM_KEYS` bumped); a 429 cools it down for 30 s; either way the turn starts over on the vendor's next key (`ChatKeyResolver.next`; at most 5 keys for an internal generation). A 403 leaves the key alone.

### Platform keys in the Python services

`encoding_library.utils.platform_keys.PlatformKeyPool` is the Python `PlatformKeyPool`: same table, same reads, same selection.

- **Loading**: one `kindIndex` Query per kind (projected to the row attributes), the first time a kind is asked for and every 60 s after (a Lambda reloads on the next call; the retrieval server reloads in a background thread and warms LLM and EMBEDDING at boot). ACTIVE and RETIRING keys are decrypted through `secrets_cache.kms_decrypt` once per ciphertext. Nothing about a key is logged but its `keyId`.
- **Selection** (`select(kind, vendor, tier, model)`): the caller's tier may use the key's (FREE: FREE or ANY; PAID: PAID or ANY; ANY: all), ACTIVE before RETIRING (a RETIRING row past `retireAt` is out), not cooling down, least recently picked in the process. A locked LLM key runs its locked model. EMBEDDING keys are picked with `exact_model`: a key locked to another model never embeds under this one, since vectors must match their collection's model; an encode adopts a lock up front instead (`vendor_keys.effective_embedding_model`, called by `parse-and-chunk`, the Voyage accumulator and the retrieval server's encode routes), so the chunk plan, the vectors and the collection all use the key's model.
- **Who runs on it**: a customer's own key always wins. A PAYGO customer (FREE or PAID tier) or an admin-panel account (tier ANY) without one runs on the pool; BYOK and unclassified customers never do. No key fits: `NO_PLATFORM_KEY` (`EmbeddingNoPlatformKey` for embeddings, an `EmbeddingKeyMissing`; `NoPlatformKey` for LLM calls, sent on the stream as `{"error", "code": "NO_PLATFORM_KEY", "error_type": "paygo"}`).
- **Vendor errors** on a key a Python pool picked: a 401 marks it INVALID with a conditional `UpdateItem` (from ACTIVE or RETIRING only, `kindSort` rewritten, `updatedBy` = `system`) and bumps `cacheVersionSystemKeys` on `SYSTEM#CACHE_VERSIONS`; a 429 cools it down for 30 s in the process. A key the proxy named is the proxy's to react to (it reads the stream's auth and rate-limit errors). `lastUsedAt` is written at most once a minute per key per process.
- **Voyage batch jobs** are grouped per key and model: one job on a platform key holds every PAYGO customer it was picked for, a customer's own key only their notes. The job row names `platform_key_id` or `customer_id`; the poller polls on that key (a platform key whatever its status now) and splits the job's tokens and requests by customer (`voyage_batch.parse_batch_results_itemized`).
- **Retrieval request contract**: `RetrieveRequest` and `RunRequest` take an optional `platform_key_id`, the key the proxy picked for `llm_provider`, sent only for platform keys. `/retrieve` (stateless) still carries the plaintext in `llm_credentials` as for own keys; `/runs` (checkpointed) carries only the id. An LLM call's credentials come, in order, from the request's `llm_credentials`, the key `platform_key_id` names (`graph.credentials.platform_key_credentials`: one GetItem by `keyId` per key per 60 s, an LLM key of the step's vendor that is ACTIVE, or RETIRING before `retireAt`), then `resolve_credentials` (the customer's own key, else for PAYGO a key the pool picks). A helper's child run on the same vendor inherits `platform_key_id`; one on another vendor resolves its own.

### Contract tests on DynamoDB Local

`src/test/kotlin/contract/` runs repositories against DynamoDB Local (`amazon/dynamodb-local`, through Testcontainers) with the tables created from `ddb-schema.json`, so key conditions, GSIs, projections and `ADD` semantics are exercised, not mocked. The tests are tagged `contract` and run with the rest of `./gradlew test`; `./gradlew test --tests 'com.genflowly.contract.*'` runs only them. They need a Docker daemon and fail without one.

A new test class that needs Docker, or one that got heavier, runs once with two processors before it goes to `development`, as on GitHub's runners: `docker run --rm --cpus 2 --memory 5g -v /var/run/docker.sock:/var/run/docker.sock -v "$COPY":/w -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal -w /w/genai-proxy-server gradle:8.5-jdk17 ./gradlew test --no-daemon --tests '<class>'`, where `$COPY` holds a `git archive` of the branch. A test that depends on a row's exact size sets the times in it itself: `Instant.now().toString()` has 20 to 30 characters, by the clock.

To cover a repository: call `DynamoDbLocal.recreate(<tables it touches>)` in `@BeforeTest` and pass `DynamoDbLocal.client` to the repository. The container starts once per test JVM.

`src/test/kotlin/heap/` runs the real routes in a second JVM with production's heap (`HeapServer`) and many clients at once.

- **Its own database.** A class extends `HeapTests` and gets a `HeapDatabase`: tables on disk, 1.5 GB of memory on every machine, closed after the class. The shared one keeps everything in memory until the suite ends, so no test stores tens of megabytes there.
- **Nothing rests on timing.** `heldAtOnce` leaves every admitted answer with the server until all requests have their status, and `turnsHeldAtOnce` the turns with the engine. "Never out of memory, only the allowed statuses, at least one 200" is asserted for every wave (`assertNeverOutOfMemory`); that somebody is refused only where what is held can't fit.
- **Every wait ends.** The server's start, each answer and each wave have a limit, and a failure prints the last lines the server wrote.
- **The database is the clock.** DynamoDB Local reads about 13 MB/s on one thread, and an index query reads the whole items: count the megabytes a new wave reads.
- `./gradlew test --tests '*HeapTest' -PheapServerOptions=-Dunlimited=true` runs them without the limits and must fail. Do it after a change to these tests.

### Tests that run on request

Two tags are left out of `./gradlew test` and run by their own tasks, both over `src/test/kotlin/lane/InstructionsStack.kt` (parts and instructions on DynamoDB Local, wired as `di/Modules.kt` wires them, only the encoding server, retrieval search and persona model stubbed):

- `./gradlew budgetTest` (tag `budget`): the Instructions Page budgets through the service layer, a part with 20 followers committed and part search over own, shared and Library parts, printed as p50/p95 with the DynamoDB calls each makes. These are DynamoDB Local numbers, not dev's; the call counts are what carries over.
- `./gradlew walkthroughTest` (tag `walkthrough`, needs `python3`): `scripts/instructions-walkthrough.py --budgets` against the part, instruction and versioning routes served on a local port, with two made-up credentials only that server accepts.

`scripts/instructions-walkthrough.py` is the same walkthrough against a real proxy (`API_BASE`, `TOKEN_FILE`, optional `SECOND_TOKEN_FILE`; its docstring has the usage, `--dry-run` prints the plan). It deletes what it made and only that: every name carries the run's tag.

## Decrypting secrets (KMS)

Every stored secret (customer vendor and embedding keys, vector DB endpoint and token, tool credentials, system keys) is a KMS ciphertext, and every decrypt reads through a process-local cache, so a secret costs one KMS `Decrypt` per process every 15 minutes at most instead of one per request:

- **Kotlin proxy**: `KMSProvider.decrypt` goes through `providers/SecretsCache.kt`. Call `kmsProvider.decrypt(...)`; never call `KmsClient.decrypt` directly.
- **Python (retrieval server, encoding lambdas)**: `encoding_library.utils.secrets_cache.kms_decrypt(ciphertext_b64, kms_client=None)`; never call boto3 `kms.decrypt` directly. The cache is module-level, so a warm lambda container and the retrieval server each keep theirs for the life of the process.

Both caches key entries by the SHA-256 of the ciphertext and hold the plaintext in a buffer that is zeroed when the entry expires (15 minutes after its Decrypt) or is evicted (over 5,000 entries, oldest first). Concurrent misses for one ciphertext share one Decrypt; a failed Decrypt is never cached. Storing or rotating a secret writes a new ciphertext, so nothing needs invalidating. Nothing about a key (plaintext, ciphertext or its hash) is ever logged or used as a metric label. Metrics: `kms_decrypt_total{result}` and `secrets_cache_entries` (see the table below), charted in the "Secrets cache (KMS)" row of the Backend Services dashboard.

### Where a connector's key may be sent (UA-810)

Someone signed in to an account can name any address and any key of that account, so a connector's key goes only to the addresses it was typed for.

- **The list**: `keyAddresses` on the key's row in `CustomerToolCredentials`, `{"key", "addresses"}`. `key` is the SHA-256 of the stored credentials, so a list never applies to a key that replaced the one it was written for. An address is `https://` + host, and the port unless it is 443 (`utils/KeyAddress.kt`; the engine's `graph_tools/providers/keys.py` reads a URL alike, and `genai-engine/tests/fixtures/key_addresses.json` holds both to it).
- **Who enforces it**: the engine, at the one place that opens a key (`graph/tool_credentials.py`). A built-in tool's key goes to that tool's provider only, and no connector can name it (400 `KEY_NAME_RESERVED`). A name with U+0085 in it is refused by both (`KEY_NAME_INVALID`): Python takes that character off the ends of a name and Kotlin doesn't, so the two would read different names (`genai-engine/tests/fixtures/key_names.json`).
- **Where in a request**: a key stands in a header's value, or in a query parameter named for a key (`api_key`, `access_token`, `sig`, ...). Anywhere else its own provider could publish it (a public snippet, a chat message) to whoever has the account. The proxy refuses such a tool when it is saved, imported or tested (400 `TOOL_KEY_PLACE_NOT_ALLOWED`, `service/KeyPlaces.kt`); the engine refuses the key itself once the migration is done (`misplaced_key` in `keys.py`). `genai-engine/tests/fixtures/key_places.json` holds both to it. A tool saved before that works until then, and can still be turned off or described anew.
- **Which headers go with it**: the proxy refuses two kinds when a connector is saved or its tools are looked up (`tests/fixtures/tool_headers.json`), and for the connectors saved before, the engine tells them apart (`safe_client.py`):
  - From no request: what belongs to the connection (`Host`, `Content-Length`, the hop-by-hop headers, `Proxy-Authenticate`, `Proxy-Authorization`), what our own services know each other by (`X-Service-Timestamp`, `-Nonce`, `-Scope` and `-Signature`, the sidecar's `X-Engine-*` headers, each by its name, and `X-Genflowly-*`), and `Fly-*`, by which Fly's edge picks the machine behind an address and names the caller's.
  - From a request with a key, once the migration is done: what can tell a proxy on the way where the request goes or who sends it (`Cookie`, `Forwarded`, `Via`, `X-Real-IP`, `X-Forwarded-*`, any other `Proxy-*`, `X-Service-*` or `X-Engine-*`, `X-Customer-Id`, `X-Client-App`, ...). Some may be a provider's own, so until then a saved connector still sends them.
- **What comes back**: the engine takes the key out of every answer, also as a URL, JSON, HTML or base64 writes it (`safe_client.redact`), before anything is cut, shown or logged. JSON is read first, and then each text and number in it is cleaned, so it stays JSON. Beside its key a connector may store what only says which account it is for: a value stored as `account_id`, `tenant`, `region`, `email` and the like (`_PLAIN_VALUE` in `keys.py`) stays readable (not `project_id`, which is the whole key of some APIs), unless the request uses it as a key, in `Authorization` or `?app_id=` for example, or nothing else is stored with it that could be the key. So a second secret stored under such a name is not hidden from someone in the account. Every other value is taken for a secret, so one that is also an ordinary word (a `username` such as `default`) is missing from the answers it stands in; stored under one of those names, it isn't. A value of fewer than 6 characters is never taken out. Logs name a connector's address, never its whole URL.
- **Who writes it**: `POST /tool-credentials` with a value and its `addresses`, which replace the old list. An app sends them when `GET /tool-credentials/sealing-key` answers `takesAddresses: true`. Saving a connector never adds an address: `ConnectorKeyAddresses.settle` first gives a key without a list the addresses of the connectors that use it already. It leaves the key without one, to go anywhere until the migration, where a list would stop what works today: when no connector uses the key yet, when one uses it at an address no list can name (an IPv6 address), and when the key was typed within the last hour, because an app that names no address saves the key first.
- **From a Mac app that names no addresses**: it sends its own copy of a key by itself, whenever the stored one doesn't go to the address of a connector that uses it. That copy is taken while no key is stored, or one without a list. Where the stored key has a list it is refused (400 `KEY_TYPE_ON_WEBSITE`, `CustomerCredentialsService.storeToolCredentials`), and the key and its list stay: the copy may be older, and without a list it would go anywhere. The condition is part of the write, the other keys of the same round go through, and the answer says nothing about the stored key. The person types the key again on the website; runs on their Mac go on with the Mac's own copy.
- **Which of two keys is the newer one**: one rule for every kind of key (AI and embedding providers', the vector database's, the search key, connectors'), and one place, `StoredKeys`, which stores all of them. A key's version is when it was saved: `updatedAt` on its row in `CustomerVendorApiKeys`, `CustomerVectorDBConfig` and `CustomerToolCredentials`, read through `KeyPlace.savedAt`. Only another key moves it, always to a later time; the model, the priority, the settings and a connector's addresses beside it never do. The vector database's address is saved in one with its token, so another one is another key. The apps see the version as `savedAt` in every list of keys and in the answer to a save, a Mac as `updatedAt` in `GET /devices/{id}/keys` (under `undelivered` for a key the engine can't open) and, for connector keys, in the sync's `settings.connectorKeys`. A save can name the version it knew when its key was typed (`knownSavedAt`, or `"none"`). If another key is stored by then, it is refused (409 `KEY_CHANGED_MEANWHILE`) and nothing changes; the condition is part of the write. Every save has the key and the version it read as a condition and is tried again when another one came between, so a version never goes back, whatever the servers' clocks say. A provider's key that was checked is stored and taken out of its staging item in one transaction, so a key removed while it is being checked or stored stays removed. A write is given up after `StoredKeys.WRITTEN_WITHIN` (45 s), below the minute that a Mac's ask goes back (`SAVE_VISIBLE_WITHIN`). The same sealed key sent again, because an answer was lost, is taken and keeps its version. An app sends the field when `GET /tool-credentials/sealing-key` answers `takesKnownSavedAt: true`. A removal of one key can name its version too (`DELETE /tool-credentials/{toolType}?knownSavedAt=`, and the same for `/embedding-keys/HUGGINGFACE`): another key stays, with a 409 `KEY_CHANGED_NOT_REMOVED`. The website names the version its page showed with every save and removal, and nothing when it doesn't know it (the list couldn't be loaded, or an answer was lost); its half is `genai-react-app/src/services/keyChanges.ts`. The one exception is a save or a removal without the field, which replaces or removes whatever is stored: older apps. `setOn` on the row says where the key was set, for every kind: the name of the Mac, else `website`. A new kind of key goes through `StoredKeys` and into `EveryKeyKindContractTest`, which fails for a request with a key that it doesn't know.
- **Keys from before**: a key without a list goes anywhere until `KeyAddressMigration` is done, and nowhere after it. `KEY_ADDRESS_MIGRATION` (in `fly.toml` / `fly.production.toml`) is the one switch. `apply` refuses a connector's key that comes without addresses (400 `KEY_PLAINTEXT_REFUSED`), and ten minutes after boot gives every key without a list the addresses of the connectors that use it, then writes the marker `SYSTEM#MIGRATION#KEY_ADDRESSES` in the same table, which the engine reads. `off` does neither. Anything else is a dry run that logs counts only: the connector keys, those with and without a list, those used at several addresses, those no connector uses, the connectors that name a built-in tool's key, those at an address no key goes to, those that put their key where none goes, those that send a header that is left out from then on, and those that put a stored value in a header not named for a key.
- **Before `apply`**: a Mac app that sends the addresses with a key is released, and people have it: from `apply` on, a key typed in an older one no longer reaches the cloud, and that app doesn't say so. Until then `KEY_ADDRESS_MIGRATION` stays `dry-run` in both files. Also, the engine that reads the list is live, `connector_key_without_addresses_total{result="accepted"}` has stopped growing (panel "Connector keys saved without addresses" of the Backend Services dashboard), and the dry run's counts are read. The connectors at an address no key goes to, and those that put their key where none goes, stop working; those that send a left-out header may (a session in `Cookie`, a provider's own `X-Customer-Id`). Those with a stored value in another header go on: the count says how many depend on the last point of "What this doesn't stop". A connector planted before the switch is taken over with the others.
- **After `apply`** the marker counts, not the switch: while it is there, a connector's key without addresses is refused and the engine sends one that has none nowhere, also with `KEY_ADDRESS_MIGRATION` back on `dry-run` or `off`.
- **What the apps show**: `connected` in `GET /tool-credentials` is false for a key that works for none of the connectors and tools that use it, so an app that reads nothing else (the installed iPhone apps, older pages) shows "No secret". The key stays stored, and nothing removes or replaces one because of it. There is one answer per key: with a shared key, one that works for one of its tools counts as saved for all of them there. The web app and newer iPhone apps read the key's addresses, answer per tool, and show "Its key is for another address" for one that goes only elsewhere. Their tool forms name the address beside the field a key is typed into.
- **The way back**, if `apply` broke something that can't wait: (1) set `KEY_ADDRESS_MIGRATION = "dry-run"` and deploy the proxy, else its next boot writes the marker again; (2) delete the item `customerId = SYSTEM#MIGRATION#KEY_ADDRESSES`, `toolType = DONE` from `CustomerToolCredentials`; (3) restart every engine machine, as each one that has seen the marker remembers it. Keys without addresses are taken again, a tool may put its key anywhere again, and the left-out headers are sent again. The keys that got a list keep it: one that has to go to another address is typed again.
- **Who has to type a key again**: whoever changes a connector's address; whoever's key no connector used when the migration ran; whoever deleted the connector of a key that others share and adds it again at an address the key doesn't have. A connector at an address without a plain host name (an IPv6 address, a user name before the host, or letters such as "ü" that aren't written as `xn--...`) can't have a key at all: its address has to be changed first.
- **What this doesn't stop**: a list holds hosts, not paths. Where a provider keeps every customer under one host and tells them apart by the path (`https://hooks.zapier.com/...`), someone in the account can still send the key to their own path there. They can also still use the key at its own address, through the connector, for whatever the key allows. And the rule about places says where in a request a key stands, not what the provider does with it there: one that hands on what it receives (a webhook service that shows or forwards the query, its `?token=` included) shows the key to whoever reads it there, and one that makes something public from a header (`X-File-Name`, `Content-Disposition`, a title) publishes a key put in it. Headers can't be told apart by name alone, as providers name theirs for keys freely, so only the dry run counts those.

## Observability — metrics & logging conventions

All services follow ONE set of metric-naming and dimension conventions, pinned here and implemented for Python in `encoding-library/src/encoding_library/observability/`. Dashboards and alarms live in Grafana (fed by Fly Prometheus for the Fly apps and CloudWatch for the lambdas), so a metric must mean the same thing no matter which service emitted it.

Dashboard JSONs live in `observability/grafana/`. All charts share a global status color scheme (green = success/2xx, yellow = warnings, red = errors/4xx/5xx) defined once in `observability/grafana/color-scheme.json` and stamped into every panel by `apply_color_scheme.py` — see the README there; never hand-edit colors in the dashboard JSONs.

### Logging policy — production logs problems only, never user content

Two independent layers keep production logs clean, and a third keeps content out of the records AWS writes for us. The first two key off `APP_ENV`: set in each Fly service's toml (`production` in `fly.production.toml`, `development` in `fly.toml`) and stamped on every encoding lambda by the CDK stacks from the deploy `STAGE`; unset — e.g. a local machine — means development.

1. **Level.** Production emits WARN/WARNING and above only; development logs the full INFO narrative (per-node traces, prompts, responses). Wiring:
   - **Kotlin proxy**: logback levels are `${LOG_LEVEL:-INFO}`; `fly.production.toml` sets `LOG_LEVEL=WARN`.
   - **retrieval-server**: `app.py` derives the level from `APP_ENV` (production → WARNING); an explicit `LOG_LEVEL` env var overrides it — e.g. a temporary INFO window while debugging production, which is safe because of layer 2.
   - **encoding-server lambdas**: every handler passes `default_log_level()` from `encoding-server/services/content_logging.py` to `setup_logging` (same WARNING/INFO/`LOG_LEVEL` semantics).
2. **Content gate (defense in depth).** Lines carrying user content — prompts, system prompts/instructions, LLM responses, memories, queries, request payloads, raw lambda events — are *additionally* gated per environment, so content cannot leak even when production runs at INFO: Python `content_logging.py` in each service (`if LOG_USER_CONTENT:` for whole-line dumps, `redact(value, limit)` for a single field), Kotlin `appConfig.logContent` threaded to where it's needed (see `Routing.kt`, `di/Modules.kt`): on only when `LOG_CONTENT=true` is set, and refused (with a WARN at startup) when `APP_ENV` is production, so a deploy whose `APP_ENV` is missing logs no content either. `LogSanitize.sub` likewise shows a whole sub only when `APP_ENV` names a non-production stage.
3. **Queues and workflow state carry ids only (all stages).** Step Functions keeps every execution's input and state for 90 days whatever the logging settings, and the encoding dead-letter queue receives the execution input. So the encoding pipeline's SQS messages and Step Functions payloads hold record keys only, and the lambdas reload the text from DynamoDB: see `encoding-server/development.md` → "Pipeline payloads carry ids, never text". Production state-machine logging is `ERROR` without execution data.

Rules for every log line you add:

- **Never log PII or message content at any level** — emails, names, user/AI message text, tool payloads, API keys. ERROR lines included: if an error needs a content snippet to be debuggable, wrap it in `redact()` (Python) or gate it on `logContent` (Kotlin).
- **IDs are the correlators** — `customerId`, `conversationId`, `messageId`, `request_id` are fine at any level; ids + counts + error text is how production issues are traced (search `request_id:<id>`, see Request-id propagation below).
- **Auth subs are masked in production** — a sub is a pseudonymous *user* identifier, one step closer to a person than a customerId. In any WARN/ERROR line (they survive the production level cut), pass it through `LogSanitize.sub(...)` (Kotlin) or `mask_sub(...)` (lambdas) — production then shows `auth0|ab…`.
- **Write WARN/ERROR lines to stand alone** without the surrounding INFO story — in production they are all you get.
- INFO lines are dev-only by construction, but still gate any that embed user content: they must stay safe under a temporary `LOG_LEVEL=INFO` in production.
- **A route's unexpected failure goes to `call.respondInternalError(e)`** (`messages/ServerMessage.kt`), and a failure no route caught reaches it through `config/RequestErrors.kt`. It answers 500 with the code and `requestId` (the X-Request-Id) and logs the failure once, at ERROR, under that request id, with `Throwable.redactedForLog()` (every message down the cause chain through `SecretRedaction.redact`, stack traces kept). Don't log the failure again at the call site. No 5xx body carries a `detail` or any exception text (`respondMessage` and `respondError` drop it for a 5xx); log a failure you answer with your own 5xx code with `e.redactedForLog()`.

### API metrics & dashboards (proxy server)

Every proxy API automatically emits success/failure and latency metrics — the `MicrometerMetrics` plugin records each request on the `ktor_http_server_requests_seconds` timer with `route`, `method` and `status` labels (counts + duration histogram buckets). Nothing needs to be emitted by hand for a new route.

**Route naming convention: resource ids go in query parameters, never in the path.** A path-embedded id gives every request its own metric identity and fragments the per-API dashboards (`/api/v1/chat/84b6da46-...` instead of one `/api/v1/chat` series).

#### Creating a new API endpoint

1. **Flat, static path** under `/api/v1/`, named `resource` or `resource/action` (e.g. `/api/v1/conversation/pin`). Every segment is a fixed word — the full path is the API's identity in metrics, logs and dashboards.
2. **Identifiers go in query parameters** (`?conversationId=xx&messageId=xx`) for GET/POST-action routes, or in the JSON body for create/update payloads. Read them with `call.request.queryParameters["conversationId"]`, respond 400 when a required one is missing.
3. **Document query params** in the OpenAPI block with `queryParameter<String>(...) { required = true }` (see the checklist above for the full block).
4. Add the path constant to the `Routes` object in `Routing.kt` — don't build paths inline or append segments to a constant at the call site.
5. Frontend: URL-encode every query value (`encodeURIComponent`) in `endpoints.ts`.

**Antipattern — do NOT create routes like these.** Each of the following used to exist and fragmented the dashboards into one chart per UUID before being renamed to the query-param form next to it:

| ❌ Antipattern (path-embedded ids) | ✅ Replaced by |
|---|---|
| `/api/v1/chat/{conversationId}` | `/api/v1/chat?conversationId=` |
| `/api/v1/conversation/{conversationId}/pin` (+ `/unpin`) | `/api/v1/conversation/pin?conversationId=` |
| `/api/v1/conversation/{conversationId}/messages/{messageId}/learned-facts` | `/api/v1/conversation/learned-facts?conversationId=&messageId=` |
| `/api/v1/conversation/{conversationId}/shared` | `/api/v1/conversation/shared?conversationId=` |
| `/api/v1/conversation/{conversationId}/unarchive` | `/api/v1/conversation/unarchive?conversationId=` |
| `/api/v1/generations/{responseMessageId}/cancel` | `/api/v1/generations/cancel?responseMessageId=` |
| `/api/v1/instruction/{instructionId}/shared` | `/api/v1/instruction/shared?instructionId=` |
| `/api/v1/instruction/{instructionId}/{version}` | `/api/v1/instruction/version?instructionId=&version=` |
| `/api/v1/attachments/{attachmentId}/url` | `/api/v1/attachments/url?attachmentId=` |
| `/api/v1/admin/system-api-keys/{aiVendor}/models` | `/api/v1/admin/system-api-keys/models?aiVendor=` |

(A few `{param}` routes still remain, e.g. plain DELETE-by-id routes; they predate this convention — don't add new ones.)

**Dashboards**: the dedicated "Proxy Server APIs" (`observability/grafana/proxy-apis-*.json`) and "Retrieval Server APIs" (`retrieval-apis-*.json`) dashboards hold a chart pair per API — requests by status (colored by the global scheme) and p50/p90/p95/p99 latency — grouped into rows by subresource (`/api/v1/agents/...`, `/api/v1/conversation/...`, ...). They are generated, not hand-maintained: after adding or renaming a route in either server, run

```
python3 observability/grafana/generate_api_dashboards.py
```

and commit the regenerated dashboard JSONs. The script discovers proxy routes from `Routing.kt`/`activity/` and retrieval routes from `routes/*.py` decorators, and re-applies the color scheme, so the new API's charts show up automatically. CI deploys the JSONs to Grafana on push (`*-development.json` from `development`, `*-production.json` from `main`).

### Metric naming

- `snake_case`. Counters end in `_total`; duration histograms end in `_duration_seconds` (seconds, not ms).
- One operation = one counter + one duration histogram, e.g. `web_search_total{status=...}` + `web_search_duration_seconds`.
- `status` values: `ok` | `error` (plus operation-specific values like `missing_key` where meaningful).

### Dimensions (labels)

Only these dimension keys are allowed: `operation`, `status`, `vendor`, `model`, `data_type`, `tool`, `direction`, `source`, `result` (+ an automatic `service`). The Kotlin util also allows `kind` (a platform key's kind), `category` (a usage category) and `path` (which code ran a turn: `kotlin` or `engine`); the Python util silently drops anything not in the first list.

**Never add `customer_id` (or any per-customer / per-request value) as a metric dimension.** Per-customer label values explode Prometheus series cardinality and CloudWatch per-metric billing. Customer context belongs in *logs* (structured field + request id), not metrics — per-customer cost/usage questions are answered from DynamoDB, not from dashboards.

### Canonical metrics (emit these names, don't invent variants)

| Metric | Dimensions | Emitted by |
|---|---|---|
| `llm_request_total` / `llm_request_duration_seconds` | vendor, model, status; the counter also carries source (`conversation`\|`internal`\|a RequestType lowercased — the purpose forwarded from the proxy as `request_source`) and operation (graph node type) | retrieval-server LLM nodes — one increment per LLM API call, including agent-graph iterations, reflection passes and tool round trips |
| `llm_tokens_total` | vendor, model, direction (`input`\|`output`\|`cache_read`\|`cache_creation`) | retrieval-server LLM nodes |
| `llm_cost_usd_total` | vendor, model | Kotlin proxy (`CostCalculationService`) |
| `llm_cost_unpriced_total` | vendor, model | Kotlin proxy — turns with no catalog pricing (cost silently null); retrieval server (`encoding_library.utils.embedding_pricing`) — LLM calls on a key its pool picked that the catalog can't price |
| `generation_total` | vendor, model, path (`kotlin`\|`engine`), status (`ok`\|`cancelled`\|`interrupted` (durable-run stream lost, reply saved with that stop reason)\|`relay_closed` (engine path: the client left before the end; the run goes on)\|`not_saved` (the reply was written and could not be stored; on the engine path it counts as `error`)\|failure kind: `transport_error`\|`rate_limit`\|`model_not_found`\|`provider_error`\|`exception`\|…) | Kotlin proxy (`GenerationOrchestrator`, `EngineTurnRelay`) — one per generation outcome; the ONLY alertable signal for mid-stream deaths, which never become HTTP 5xx. LLM Metrics dashboard → "Generations by path" |
| `index_event_total` | status (`sent`\|`not_sent` (the queue was away or refused it; it is stored and sent later)\|`lost` (neither sent nor stored)) | Kotlin proxy (`IndexEventQueue`, `IndexSaves`, `IndexEvents`) — events for the index; any `lost` raises an alarm (UA-766) |
| `index_write_unseen_total` | status (`undeclared`\|`failed`), kind (the table) | Kotlin proxy (`IndexedWrites`) — a write to an indexed table the index wasn't told of; any raises an alarm (UA-766) |
| `public_items_left_out_total` | kind (`ins`\|`prt`) | Kotlin proxy (`PublicItems`) — publicly shared instructions or parts an answer had no room for; steady growth means `PUBLIC_ITEMS_*` is too low, or someone publishes in bulk |
| `key_plaintext_received_total` | kind (`llm`\|`embedding`\|`vector_db`\|`token`) | Kotlin proxy (`CustomerCredentialsService`) — an LLM, embedding or vector-DB key (or a Hub token) that arrived typed in instead of sealed on the device, counted whether accepted or refused; `REFUSE_PLAINTEXT_VENDOR_KEYS=true` refuses them with 400 `KEY_PLAINTEXT_REFUSED`, once the "Vendor keys received in plaintext (per day)" panel of the Backend Services dashboard reads zero for every kind for a week (UA-635) |
| `credential_plaintext_received_total` | result (`accepted`\|`refused`) | Kotlin proxy (`CustomerCredentialsService`) — a tool key that arrived as a plain map instead of sealed on the device; `REFUSE_PLAINTEXT_TOOL_CREDENTIALS=true` refuses them with 400 `KEY_PLAINTEXT_REFUSED`, once this reads zero on prod for 24 h (UA-593) |
| `connector_key_without_addresses_total` | result (`accepted`\|`refused`) | Kotlin proxy (`CustomerCredentialsService`) — a connector's key that came without the addresses it may be sent to, from an app that doesn't name them; `KEY_ADDRESS_MIGRATION=apply`, and the marker it leaves, refuse them with 400 `KEY_PLAINTEXT_REFUSED`; before that, one from the Mac app that would replace a key with a list is refused with 400 `KEY_TYPE_ON_WEBSITE` (UA-810) |
| `build_sync_numbering_total` | kind (`message`\|`conversation`\|`project`\|`agent`\|`item` (an instruction or a part)\|`readers` (everyone who has one)\|`memory`), result (`failed`\|`late`\|`kept`\|`lost`) | Kotlin proxy (`BuildSyncSequenceRepository`) — a stored row whose sync number its request didn't see taken, because the first try failed or took more than three seconds (`failed`), then taken in the background (`late`), left to a `READERS` job of PurgeJobs that takes it (`kept`, an instruction or a part only) or not within ten minutes (`lost`: it reaches no Mac until it is written again). Any `lost`, or more `failed` than `late`, `kept` and `lost` for longer than that, needs a look |
| `database_read_timeout_total` | operation (`GetItem`\|`Query`\|…) | Kotlin proxy (`DatabaseTimeLimits`) — a read the database didn't answer within `DATABASE_READ_TIMEOUT_SECONDS`, its request refused with 503 `SERVER_BUSY`. More than a stray one means the database or the network to it is in trouble; charted in the "Database (DynamoDB)" row of the Backend Services dashboard, alerted on once they go on for ten minutes |
| `generation_path_fallback_total` | path | Kotlin proxy (`EngineTurnRelay`) — an engine-path turn whose run didn't start, run on the Kotlin path instead |
| `engine_turn_unanswered_total` | status (`nobody`\|`engine`\|`older_engine`\|`unknown`) | Kotlin proxy (`EngineRunRecord`) — a turn whose answer didn't say whether the engine had it, by what the run's row said; `unknown`: the engine couldn't be asked, and nobody ran the turn again |
| `vector_store_total` / `_duration_seconds` | status | store_embeddings lambda |
| `vector_store_chunks_total` | data_type | store_embeddings lambda |
| `vector_store_ddb_writeback_failure_total` | data_type | store_embeddings lambda |
| `vector_store_skipped_total` | data_type, status (`missing_vector_db`\|`missing_key`\|`limit_reached`\|`no_platform_key`) | create_and_store and parse_and_chunk lambdas — an encode ended without embedding because the customer has no vector DB or no embedding key, is PAYGO FREE at a cap, or no platform key serves them (the record stays pending) |
| `voyage_batch_paygo_stopped_total` | status (`limit_reached`\|`no_platform_key`) | Voyage accumulator lambda — a pending note left pending because its PAYGO customer is at a FREE cap or no platform key serves them |
| `create_embeddings_total` / `_duration_seconds`, `embedding_chunks_total` | status | create_embeddings lambda |
| `vector_retrieval_total` / `_duration_seconds` | status, source (`retrieve`\|`search`) | retrieval-server |
| `embedding_failure_total` | source, model | retrieval-server |
| `zilliz_credential_fallback_total` | — | encoding-library (both runtimes) |
| `agent_run_restarted_total` | source | retrieval-server `runs.py` — a durable run DBOS recovered after a crash/redeploy and reran from the top |
| `agent_run_recovery_given_up_total` | — | engine `runs.py` — a run that is not run again, since engines broke down again and again while it was recovered; its reply ends as interrupted |
| `turn_done_unsaved_total` | reason (`late`\|`failed`) | retrieval-server `turn_semantics/turn.py` — an engine-path reply's `done` that went out before the reply was saved, with `TURN_REPLY_NOT_SAVED`: the save takes longer than `SAVE_WAIT_SEC` and goes on (`late`), or has failed (`failed`) |
| `turn_reply_taken_up_total` | source (`own`\|`other`) | retrieval-server `replies_due.py` — a reply saved for a process that no longer waits for it, by the same machine or by another one |
| `turn_runs_left_behind` | — | retrieval-server `replies_due.py` — gauge: engine-path runs that no machine brings to their end; their replies are lost |
| `turn_reply_lost_total` | — | retrieval-server `turn_semantics/turn.py` — an engine-path reply that was given up, by the machine that saved it or because no machine can any more: it is stored nowhere |
| `agent_run_adopted_total` | — | retrieval-server `durable_runtime.py` — runs an earlier release left pending on this machine, taken over at start-up (only with `ENGINE_RELEASE` set) |
| `agent_run_start_given_up_total` | — | retrieval-server `runs.py` — starts whose run had no row in the database in time: the proxy ran those turns itself |
| `run_event_write_duration_seconds`, `run_event_write_pieces` | — | engine `event_writer.py` — what one write of a run's events to its database takes, and how many events it took along (before the pieces of text in it became one) |
| `agent_run_recovery_wait_duration_seconds` | — | retrieval-server `runs.py` — how long a recovered run waited for one of the `RUN_RECOVERY_CONCURRENCY` slots (DBOS hands back every in-flight run at once after a crash) |
| `attachment_cache_total` | data_type (`image`\|`pdf`), status (`hit`\|`reused`\|`joined`\|`prepared`) | retrieval-server `graph/attachment_cache.py`, `graph/s3_images.py` — how each attachment request was served: `reused` = another vendor's passthrough image that fits, `joined` = waited on a concurrent preparation, `prepared` = fetched/converted |
| `memory_released_bytes_total` / `memory_release_duration_seconds` | operation (`run_end`\|`periodic`) | retrieval-server `graph/allocator.py` — RSS returned to the OS by `gc.collect()` + `malloc_trim(0)`, and the event-loop pause it cost |
| `web_search_total` / `_duration_seconds` | status (`ok`\|`error`\|`missing_key`) | retrieval-server `web_search` tool — calls that reached (or tried to reach) Tavily; calls served from the lookup pool are not counted, so this is the spend to watch |
| `tool_execution_total` / `_duration_seconds` | tool, status (`ok`\|`error`\|`pooled`\|`budget_skipped`\|`budget_exhausted`) | retrieval-server TOOL_EXECUTOR — `pooled` = answered from the per-message lookup pool without running the tool |
| `lookup_pool_total` | tool, status (`executed`\|`shared`\|`deduplicated`\|`fallback`\|`bypassed`) | retrieval-server `graph/lookup_pool.py` — one per call to a shareable tool: how the per-message pool served it (`shared` + `deduplicated` = provider calls avoided; `bypassed` = no turn id, i.e. regenerate / internal) |
| `lookup_pool_wait_duration_seconds` | tool | retrieval-server — time a run waited on a sibling run's in-flight lookup |
| `stream_zero_tokens_total`, `stream_error_total` | vendor | retrieval-server streaming |
| `retry_attempt_total`, `retry_exhausted_total` | operation | encoding-library retry util (all services) |
| `ingest_notes/ingest_email/trigger_ingestion/parse_and_chunk/create_collections/voyage_batch_accumulate/voyage_batch_poll` (`_total`/`_duration_seconds`) | status | remaining encoding lambdas (`@track` on each handler) |
| `http_response_total` | operation (handler), status (actual HTTP statusCode, e.g. `202`\|`400`) | API-facing encoding lambdas — real HTTP outcome; `@track` alone reports ok for handled 4xx |
| `ingest_item_total` | data_type, status (`ok`\|`validation_error`\|`error`) | ingest handler, per item — catches partial failures inside 202 responses |
| `memory_load_failure_total` | — | retrieval-server memory node (swallowed by design, counted) |
| `memory_extraction_total` / `_duration_seconds` | source (`conversation`), status | Kotlin proxy (`MemoryExtractionService`) |
| `memory_extraction_skipped_total` | source, status (`disabled`\|`empty`\|`debounced`\|`too_short`) | Kotlin proxy — extraction not attempted, by reason |
| `memory_extraction_unparseable_total` | source | Kotlin proxy — agent output blank or not valid JSON |
| `memory_extraction_existing_trimmed_total` | source | Kotlin proxy — a run showed its agent only the existing memories most related to the content (the rest didn't fit `MAX_EXISTING_MEMORY_CHARS`) |
| `memory_operation_total` | operation (`add`\|`update`\|`delete`\|`unknown`), status (`ok`\|`noop`\|`error`) | Kotlin proxy — one per proposed memory operation |
| `memory_vector_failure_total` | operation (`encode`\|`delete`) | Kotlin proxy — memory vector push/delete failed (swallowed, counted) |
| `memory_learned_facts_write_failure_total` | — | Kotlin proxy — learned-facts marker write onto the message failed |
| `memory_user_change_total` | operation (`create`\|`edit`\|`move`\|`copy`\|`remove_from_project`\|`delete`) | Kotlin proxy (`MemoryService`) — one per memory change the customer made on the Memory page |
| `memory_usage_recorded_total` | source (`node`\|`tool`) | retrieval-server — memories logged as used in a reply (usage row + hit counter) |
| `memory_usage_write_failure_total` | source (`node`\|`tool`) | retrieval-server — usage-log write failed (swallowed, counted); a duplicate for the same reply is not a failure |
| `graph_stale_serve_total` | — | retrieval-server graph_loader (DDB failure papered over by cache) |
| `voice_session_total` / `voice_session_duration_seconds` | vendor, status (`ok`\|`error`\|`connect_failed`) | retrieval-server voice sessions |
| `internal_client_total` / `_duration_seconds` | operation (path), status (`ok`\|`4xx`\|`5xx`\|`error`=transport failure, plus `not_configured` on skipped encoding calls) | Kotlin proxy shared HttpClient → retrieval/encoding servers |
| `kms_decrypt_total` | result (`hit`\|`miss`\|`error`) | Kotlin proxy (`SecretsCache`), retrieval-server and encoding lambdas (`encoding_library.utils.secrets_cache`) — one per read of a KMS-encrypted secret: `hit` = served from the in-process cache (including a caller that joined an in-flight Decrypt), `miss` = a Decrypt call made, `error` = a Decrypt that failed. `miss` + `error` is the KMS traffic |
| `service_auth_unsigned_total` | operation (route template) | retrieval-server `service_auth.py` — requests without a signature let through under `ENGINE_SERVICE_AUTH=report`; zero before switching to `enforce` |
| `service_auth_rejected_total` | result (`unsigned`\|`malformed`\|`stale`\|`bad_signature`\|`replayed`\|`customer_mismatch`\|`not_configured`) | retrieval-server `service_auth.py` — requests refused before any route ran |
| `secrets_cache_entries` (gauge) | — | Kotlin proxy, retrieval-server — decrypted secrets held in memory right now |
| `paygo_cap_check_total` | result (`allowed`\|`limit_reached`\|`error`), source (`cached`\|`read`) | Kotlin proxy (`PaygoCapService`), retrieval-server and encoding lambdas (`encoding_library.utils.paygo`) — one per FREE cap check of a PAYGO FREE customer (other classes are never checked); `source="read"` are the counter reads, `error` a failed read that let the request through |
| `platform_key_pool_refresh_total` | status (`ok`\|`error`) | Kotlin proxy (`PlatformKeyPool`), retrieval-server and encoding lambdas (`encoding_library.utils.platform_keys`, per kind loaded) — one per reload of the platform key pool (every 60 s, and when the SYSTEM_KEYS version moves) |
| `platform_key_pool_keys` (gauge) | — | Kotlin proxy — platform keys decrypted and ready to pick (ACTIVE and RETIRING) |
| `platform_key_invalidated_total` | kind (Kotlin only) | Kotlin proxy, retrieval-server and encoding lambdas — platform keys marked INVALID after the vendor rejected them (a generation, an embedding, a batch job or the catalog refresh) |
| `platform_key_rate_limited_total` | — | Kotlin proxy, retrieval-server and encoding lambdas — platform keys put in a 30 s cool-down after a vendor rate limit |
| `platform_key_retired_total` | — | Kotlin proxy — RETIRING platform keys the daily sweep retired |
| `usage_rollup_write_total` | category (`llm`\|`cap`\|`developer`\|`platform_key`), result (`ok`\|`error`) | Kotlin proxy (`UsageRollupRepository.incrementLlmUsage`) — one per usage write after a reply: the `CustomerAIUsage` rollup row, a cap counter, a developer key's row, a platform key's `SystemApiKeyUsage` day. An `error` is usage lost (the reply is unaffected); alerted on |
| `admin_guard_total` | status (`allowed` or the refusal reason) | Kotlin proxy (`AdminGuardPlugin`) — one per admin request, before its handler |
| `admin_audit_write_total` | status (`ok`\|`error`) | Kotlin proxy (`AdminAuditService`) — one per audit row written after an admin mutation |

The admin and secrets paths reuse these names rather than add their own: admin request counts and latency are `ktor_http_server_requests_seconds` narrowed to `route=~".*/api/v1/admin/.*"` (count by `status`, p95 from the `_bucket` series, by `method`); auth cache hits are `auth_identity_total{status="cached"}` (see "Resolving a token is cached"); KMS decrypts are `kms_decrypt_total{result}`; a platform key a vendor rejected is `platform_key_invalidated_total` (401) and `platform_key_rate_limited_total` (429). They are charted in the "Admin and platform keys" and "Secrets cache (KMS)" rows of the Backend Services dashboard (`fly-backend-*.json`), with the latency budgets as threshold lines: admin GETs 250 ms, admin writes 300 ms (adding, validating and rotating a key and the catalog refresh, which wait on a vendor, are left out), customer usage 400 ms (p95, server time). `observability/grafana/alerts/alerts-production.json` alerts on a platform key going INVALID, any KMS decrypt failure or usage write failure in 5 minutes, and an admin class over its p95 budget for 10 minutes.

### Python services (retrieval-server, encoding lambdas)

Service-specific usage guides live next to each service — how to emit metrics, the swallowed-failure pattern, per-handler checklists and the retry rules:

- `genai-engine/development.md`
- `encoding-server/development.md`

### Request-id propagation (end-to-end)

One request id follows a user request through every backend; search `request_id:<id>` in any service's logs to see the whole story:

1. **Kotlin proxy**: the `CallId` plugin adopts the caller's `X-Request-Id` or generates one, puts it in the MDC (so it's on every JSON log line) and echoes it in the response.
2. **Proxy → retrieval-server / encoding-server**: the shared `HttpClient` (Modules.kt) forwards the MDC id as `X-Request-Id` on every outbound call automatically — services never set the header by hand.
3. **Retrieval-server**: an app middleware adopts the incoming `X-Request-Id` (or mints one), binds it to the logging contextvar and echoes it back.
4. **Encoding lambdas**: the ingest lambdas read the header, call `set_request_id(...)` and stamp it into `MemoryRequestInternalState.request_id`, which rides the SQS message and Step Functions payloads — every downstream lambda (`trigger`, `parse_and_chunk`, `create_embeddings`, `store_embeddings`) calls `set_request_id(state.request_id)` on entry.

When adding a new lambda to the pipeline, preserve `request_id` on any state object you construct and call `set_request_id` first thing in the handler.

### Third-party calls: retry with exponential backoff

Every outbound call to a third-party API from Python code MUST go through `encoding_library.utils.retry` (`@retry` decorator, `retry_call`, or a `RetryingProxy`-wrapped client). Defaults: 3 attempts, 0.5s base delay, 2× backoff, 8s cap, equal jitter. Each retry emits `retry_attempt_total{operation}`; giving up emits `retry_exhausted_total{operation}`.

- **Milvus/Zilliz**: `get_milvus_client()` already returns a retry-wrapped client — use it, never construct `MilvusClient` directly.
- **Embeddings**: `create_embeddings()` retries internally (covers realtime and batch paths).
- **HTTP calls**: pass `retry_if=is_transient_http_error` so only connection errors, 429 and 5xx retry — a 401/404 must fail fast. Call `raise_for_status()` *inside* the retried function, or 429/5xx responses won't trigger a retry.
- **LLM chat calls are the exception**: they retry inside the vendor SDKs (`max_retries` in `graph/llm_factory.py`), not through this util — re-issuing a generation from our layer can double-bill when the original request actually succeeded. Same for key validation (SDK-level; auth errors must not retry).
- **boto3 (DynamoDB/S3/KMS)** has its own built-in backoff — don't double-wrap.
- **Voice realtime websockets** are stateful sessions; reconnection is session logic, deliberately not covered by this util.

### Kotlin proxy

The Kotlin twin of the Python util is `com.genflowly.observability.Metrics` (Micrometer + Prometheus registry, initialized in `Application.kt`, scraped by Fly via the `[metrics]` block in fly.toml; the `/metrics` route 404s for public fly-proxy traffic). It enforces the same conventions — allowed dimensions only, `_total` counters, `_duration_seconds` summaries recording seconds:

```kotlin
Metrics.count("llm_cost_usd_total", costUsd, "vendor" to vendor.metricVendor(), "model" to model)
Metrics.observe("some_op_duration_seconds", elapsedSeconds, "status" to "ok")
val result = Metrics.tracked("some_op") { doWork() }   // = Python @track
```

- **Vendor labels**: always use `AIVendor.metricVendor()` (`CLAUDE` → `"anthropic"`) so one Grafana query spans the proxy and the retrieval-server.
- **Cost** is emitted inside `CostCalculationService.computeCostUsd` — one point covers non-streaming, streaming and voice; do not add per-call-site emissions. `llm_cost_unpriced_total` counts turns that produced no cost for lack of catalog pricing.
- **HTTP metrics** come free from the `MicrometerMetrics` Ktor plugin (`ktor_http_server_requests_*`); per-request access logs come from `CallLogging`, JSON-formatted by logback's LogstashEncoder with a `request_id` MDC field from the `CallId` plugin (honors/returns `X-Request-Id`).

## Python dependency locking & memory-safety review rules

Born out of the October 2026 retrieval-server OOM incident
(`documents/Incidents/RetrievalServerMemoryLeakIncidentOct2026.md`): a cache
removal whose cost was asserted rather than measured, amplified by an
unpinned dependency's bug, leaked ~31 MB per embedding call for four days
before a user report surfaced it.

### Lockfiles (retrieval-server, encoding-server)

- `requirements*.txt` are the human-edited intent (floor pins); the images and
  CI install ONLY from the committed `requirements*.lock.txt` exact-pin locks.
- After editing any `requirements*.txt`, recompile its lock with the command in
  the lock's header and commit the lock diff alongside.
- A dependency bump is therefore always a reviewable lock diff — "what changed
  between deploys" is `git diff` on the lock, not registry-image forensics.
- `encoding-library` itself is a library and deliberately keeps ranges, no
  lock.
- The engine's image and the Lambdas' install `encoding-library/` from this
  repository, by path (`encoding-server/development.md`, "The shared library");
  the locks hold the third-party packages its extras need. The Mac's engine
  package carries the folder too (`genai-engine/hosts/mac/README.md`).

### Memory-safety review rules (Python)

- Removing or weakening any cache is a **perf-sensitive change**: it needs a
  measurement, not a docstring assertion ("cheap API wrapper" cost 31 MB/call).
- Constructing a third-party SDK client per call is **presumed expensive until
  benchmarked** — prefer a bounded cache keyed by credential hash when clients
  carry per-customer secrets (see `encoding_library.utils.embedding_utils`).
- `functools.lru_cache`/`functools.cache` on an instance method pins `self`
  in a class-level cache forever — CI enforces flake8-bugbear **B019** on the
  Python services.
- Module-level dict caches must be bounded: use
  `genai-engine/graph/bounded_cache.py` (LRU + TTL eviction), never a bare
  `dict` that only ever grows.
- **Stopgaps carry a leash**: any mitigation that masks a defect (RAM bump,
  retry loop, timeout raise) ships with a tracked follow-up issue AND an alert
  that fires if the defect persists — a stopgap with neither silently becomes
  the status quo.

## Activity log relay and persistence

The retrieval server's `{"activity": …}` stream events (contract v2, see `genai-engine/development.md`) become `StreamChunk.Activity`, are relayed to clients as the `{"t":"ac","v":…}` NDJSON frame, and are persisted in stream order as `Message.activityJson` (read back as `GenerateTextResponse.activity`).

- **Size:** `utils/ActivityLog.kt` keeps the stored log under 250 KB (the item shares DynamoDB's 400 KB limit with the message), shrinking in a fixed order and stopping at the first step that fits: developer excerpts, then result excerpts, then sources beyond 10 per call, then argument strings over 500 chars, then memory texts (counts stay).
- **Privacy:** for any viewer who is not the turn's author, `utils/MemoryRedaction.kt` strips memory texts (counts stay), developer excerpts and subagent traces, on both the conversation read (`ConversationService`) and the live reattach relay (`RunActivity`). A live frame that doesn't parse is dropped, not relayed.
- The retired `ks` / `k` / `kd` frames and `thinkingStepsJson` / `thinkingDurationMs` are no longer read or written. Dev history was converted once (`activityJson` added, old attributes kept); prod conversion waits for an explicit go-ahead.


## The engine path switch (I-9 phase 1)

The turn semantics move from the Kotlin `GenerationOrchestrator` into the Python engine behind a per-account switch (`service/EnginePathSwitch.kt`, UA-583). `generate-text-stream`, `generate-text`, `generations/cancel`, `runs/{id}/stream` and `runs/{id}/resume` ask it which path a turn takes:

1. the account's own `enginePath` BOOL on its CustomerPreferences item (`EnginePathRepository`), true or false, wins; it is read at most every 30 s, so flipping it back restores the Kotlin path within that time without a deploy;
2. else the account is on `ENGINE_PATH_ACCOUNTS` (comma-separated customer ids);
3. else `ENGINE_PATH_ALL=true` sends everyone. Both env settings are unset by default: every account stays on the Kotlin path.

On the engine path the proxy authenticates and applies the consent gate, then `EngineTurnRelay` forwards the web app's body as it came to the engine's turn route on the retrieval server (`/turns/generate-text-stream`, `/turns/generate-text`, `/turns/runs/{id}/stream`; `EngineTurnsClient`), with the identity in `X-Customer-Id`, `X-Client-App` and `X-Runner-Id`. The engine (`genai-engine/engine/turn_semantics`) checks the request, resolves the conversation, writes the user message and the reply as this proxy writes them, prices the reply, and answers with the same NDJSON frames and X-* headers; the relay passes them through, keeps the run id (`X-Engine-Run-Id`, not passed on) for cancel, and counts the `done` status. A turn the engine doesn't take (its route is down, older, or refuses, as for a conversation shared with the caller, which the engine path can't continue yet) runs on the Kotlin path (`generation_path_fallback_total`), so the switch never costs a reply. A turn it has taken is the engine's: its run has started and is paid for. The proxy gives each turn the id of its run (`?runId=`) and asks for it once, without the client's repeats. When the answer doesn't say who has the turn (it breaks off, or is a 409 or a 5xx other than 503), `EngineRunRecord` asks `/turns/runs/{id}/withdraw`: 204 means that nobody ran the turn and the engine never will, so the Kotlin path does; 200 means that the engine has it, and a stream is followed from its start. A turn that the engine has and whose answer can't be had, or an engine that says nothing for 45 seconds, ends with a 500 `TURN_CONNECTION_LOST` and, when known, the `conversationId` to look in; nobody runs it again (`engine_turn_unanswered_total`). An engine older than the question answers 404, and the Kotlin path takes the turn. The Kotlin path asks the same way for the durable run of its own turns (`RunsClient.startRun`): it names the run (`run_<random>`, which names no customer, since whoever reads a shared chat sees it), and streams the answer statelessly only when the engine doesn't have it. Its runs carry `eng_<customerId>_…` ids (`EngineRuns`), so reattach and resume check the owner from the id; `generations/cancel` tries the relay first. What the engine path doesn't do yet is listed in `turn_semantics/turn.py`.

**A reply that can't be stored never ends as `ok`**, on either path. Its stream closes with `done`, `status` `error` and the code `TURN_REPLY_NOT_SAVED`, after the whole text, and the apps keep that text with the message under it. They don't look for a saved copy: a regenerated reply can have the id of the one it was to replace. Only the write of the reply row counts: a reply dropped with its deleted conversation, and a failure after the write, end as before, and a run that failed keeps its own error. On the engine path a save that isn't through in time ends the stream the same way and goes on in the background (`genai-engine/development.md`), so the message says that the reply may not be saved; without a stream, `/turns/generate-text` answers 200 with the text and that code beside it. A model that fails there after another was asked, or whose run fails, is a result with `error` and no `messageId`, as on the Kotlin path. The usage is counted all the same. The run leaves the conversation's pending set, with a few later tries when the store refuses that too, since a run left there shows on every reload as a reply still being written. A stream that reattaches to the run ends the same way (`ReplySaves`; `_unsaved` in `turn.py`), as far as the instance that ran the turn answers it: the outcome is kept in memory only.
