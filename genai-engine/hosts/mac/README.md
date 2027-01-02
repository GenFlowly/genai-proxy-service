# The Mac host: the engine as the Mac app's sidecar

`python -m hosts.mac` runs the engine on the Mac. Electron starts and supervises it. The sidecar holds no vendor key and makes no network call of its own: every vendor call and every call of the sync goes through Electron on the host socket, the one place its sandbox lets it connect to (`tests/test_connections.py` fails when code here opens a connection of its own). This file is the contract between the two sides. Change it only together with the Electron side.

## Launch

Electron spawns `<engine>/bin/python3.11 -m hosts.mac` with the working directory at the engine's root. It writes one JSON line to the process's stdin, then closes stdin:

```json
{"token": "<base64 of 32 random bytes>", "apiSocket": "<path>", "hostSocket": "<path>",
 "dataDir": "<path>", "modelsDir": "<path>", "engineVersion": "<the version Electron expects>",
 "crashReports": true, "wokeFromSleep": false, "downloadedModelsDir": "<path>"}
```

* `crashReports` is the person's "Send crash reports" setting at launch (Settings › Privacy). Absent counts as off.
* `wokeFromSleep` is true on the launch that follows a sleep which parked the sidecar mid-run (see Sleep). Absent counts as false.
* `downloadedModelsDir` holds the embedding models the person downloaded. Absent means none.
* Paths are absolute. Socket paths are at most 103 bytes. Electron creates both sockets' folder with mode 0700.
* The sidecar compares `engineVersion` with its own version, which is `hosts/mac/VERSION` (the package build writes it). If they differ, the sidecar exits with code 41 before it opens anything.
* A push to main that changes `hosts/mac/VERSION` publishes that version, and a published version is never replaced. So `VERSION` goes up only when main has both halves of the rule that a deleted conversation keeps no message on the Mac: `PortTurnStore.put_message` (`engine/turn_semantics/turn.py`) looks for the conversation again after it stored a message, and `apply_page` (`hosts/mac/sync/rows.py`) writes a pulled deletion, the conversation and its messages, in one `storage.db.write`. With one of them alone, a reply that ends while the deletion is pulled can stay without its conversation.
* Other exit codes (`exit_codes.py`; the app has the same list, and none is from 64 to 78, where `sandbox-exec` has its own):
  * 40: a bad launch line.
  * 42: `engine.sqlite` was migrated by a newer engine. The app must not start an older engine on it.
  * 45: another sidecar holds `<dataDir>/engine.lock`.
  * 43: the data of a removed account can't be deleted (`removals.py`).
  * 44: startup failed. This covers the data folder or its file, the API socket path (for example, a file that isn't a socket is in the way), and anything after the socket was open; in that last case health shows `"error"` for half a second first.
* Environment of the packaged engine: `PYTHONDONTWRITEBYTECODE=1` (the hash-checked `.pyc` files ship beside the sources, so there is no `PYTHONPYCACHEPREFIX`), `PYTHONNOUSERSITE=1`, `LITELLM_LOCAL_MODEL_COST_MAP=True` (the sidecar sets it when it is missing) and `TMPDIR=<dataDir>/tmp`. `LOG_LEVEL` is optional.
* The sidecar writes only under `dataDir`: the SQLite file, the lock, `blobs/`, and temporary files through `TMPDIR`.
* `import hosts.mac` has no side effects. The host starts only under `__main__`.
* The sidecar creates the API socket itself with mode 0600 and listens on it. A stale socket file at that path is removed first.
* SIGTERM stops it gracefully: DBOS is shut down and the files are closed. A SIGKILL is safe as well, because runs recover at the next start.

## The token, on every request in both directions (auth contract v2)

Four headers go on every request to the API socket and on every request the sidecar makes to the host socket:

```
X-Engine-Nonce:     <16 random bytes as 32 lowercase hex characters>
X-Engine-Time:      <unix seconds, a decimal integer>
X-Engine-Partition: <the account id>
X-Engine-Auth:      hex(HMAC-SHA256(token, METHOD + "\n" + TARGET + "\n" + NONCE + "\n" + TIME + "\n" + PARTITION))
```

* `METHOD` is upper case.
* `TARGET` is the path plus `?` and the query string exactly as sent on the request line, percent-encoding included. There is no fallback that signs the path alone.
* `PARTITION` is the value of the `X-Engine-Partition` header, or the empty string when that header is absent.
* `X-Engine-Partition` is required on every call from the sidecar to Electron. It names the account whose key, servers or runner the call is for: the run's own account, even after the app has switched to another one. The sidecar refuses to send a call that has no partition.
* On calls from Electron to the sidecar, `X-Engine-Partition` is optional. When it is present it must equal the `X-Identity` partition.
* The receiver answers with 401, `{"code":"ENGINE_UNAUTHORIZED"}` and `Connection: close` (close code 1008 on a WebSocket) when:
  * a header is malformed or not ASCII;
  * the MAC doesn't match;
  * `|now − TIME|` is more than 300 seconds;
  * the nonce was already seen. A nonce is kept until its own signed `TIME` + 300 s; after that, its time alone refuses a replay.
  * the nonce store is full (200,000 unexpired nonces). The receiver refuses rather than forget a nonce early.
* The HMAC key is the launch token's base64 text as UTF-8 bytes (not the 32 decoded bytes).
* A WebSocket upgrade with a bad MAC is refused with HTTP 401 before the handshake. Where the server can't answer HTTP there, it closes with 1008.
* The token lives only in memory on both sides. It is given to the sidecar on stdin only.

### Threat model

* The API socket is mode 0600, in a 0700 folder made for each launch. The sidecar is the only client of the host socket, and Electron is the only client of the API socket. The token and the time-bounded nonces keep any other client on the Mac out, as well as replays.
* What this does not stop: a process running as the same user outside any sandbox (a coding CLI run, for example) that edits the engine's code after the launch hash check. Such a process could *use* the vendor keys through the gateway as that engine, but never read them, because keys stay in Electron.
* Electron re-checks the engine tree's hashes before every launch and every restart.

## Identity

Every `/api/v1` request from Electron carries:

```
X-Identity: {"mode": "local" | "cached" | "signedIn", "partition": "local" | "<customerId>", "user": {"id", "name", "email"} | null}
```

* The partition is the `account_id` of every row the request reads or writes.
* Mode `local` always has partition `local`.
* Electron also sends `X-Engine-Partition`, equal to this partition, on every turn request.
* A missing or bad header gets 400 `{"code":"ENGINE_IDENTITY_MISSING"}`.

## API socket routes

| Route | Answer |
| -- | -- |
| `GET /engine/health` | `{"version", "ready", "modelLoaded", "pendingRuns"}` (+ `"error"` when startup failed, `"removalOpen"` while a noted removal wasn't made) |
| `GET /engine/version` | `{"version"}` |
| `POST /engine/partitions/attach` | `{"from", "to"}`: This Mac's rows become the account's, in one transaction, but for those of its vendor keys, which go one by one with `key-set`; the counts per table. What This Mac deleted before isn't deleted from the account. The account's keys are asked for from the start again (`cloud_keys_since`), so one that is deleted on the way comes down again. Nothing goes up before the app asks for a run |
| `GET /engine/partitions/{accountId}/keys-in-cloud` | the partition's vendor keys the cloud has a copy of as they are here: `{"keys": [{"namespace", "vendor"}], "answered"}`. The cloud may have others too, unless it `answered` since the sign-in; null while it is being asked for the first time. With `?ask=1` the cloud is asked once more before, for 8 s at most: one that doesn't say by then hasn't `answered` |
| `POST /engine/partitions/{accountId}/keys-quiet` | answers once no keys pull runs, before the app deletes the account's key; 503 when one runs too long |
| `POST /engine/partitions/{accountId}/key-set` | `{"namespace", "vendor"}`: the app deleted the account's key in the vault, and puts This Mac's there once this is done; the account's row takes over what This Mac's says of it and is set here now. This Mac's row stays. 503, and nothing written, when a keys pull holds it up too long |
| `GET /engine/partitions/{accountId}/key-address/{vendor}` | `{"address"}`: the address the partition's vector DB token was saved with, once no save of the two is under way; null without one |
| `GET /engine/partitions/{accountId}/connector-keys` | `{"connectorKeys": {name: savedAt}}`: the connector keys the cloud has as the last settings snapshot said, each `savedAt` as the server wrote it; null where the server doesn't say, or none came yet |
| `POST /engine/partitions/{accountId}/connectors/{connectorId}/call` | a coding run's call of the account's connector, for Electron's MCP bridge (`connector_calls.py`), signed without `X-Engine-Partition` like the other partition routes: the partition is the path's only. `{"tool": <an MCP server's own name of the tool, or the operation's name>, "arguments": {...}}`, with `x-engine-ticket` when the bridge has one for the call. The tools are the partition's own rows (only a server's approved tools, only active operations), the call the engine's own, every request of it through the connector gateway with the ticket (below). `{"text", "isError", "code"}`: an MCP server's answer whole, or McpTool's words for a call that got no answer (`code`: `MCP_NOT_CONNECTED`, `MCP_REQUEST_INVALID`, `MCP_URL_REFUSED`, `MCP_TIMEOUT`, `MCP_UNREACHABLE`, or a `TOOL_KEY_*` refusal of the key); an operation's is what the model would read, `isError` false. 404 `CONNECTOR_NOT_FOUND`, `CONNECTOR_TOOL_NOT_FOUND`; 400 `INVALID_BODY` (also for a ticket that isn't 1–256 printable ASCII characters without a space) |
| `DELETE /engine/partitions/{accountId}` | every row and file of the account: our tables, its runs' DBOS rows (children included), checkpoints, `blobs/<accountId>/` and `blobs/customers/<accountId>/`; the counts. The account's running sync ends first, its keys pull too |
| `GET /engine/partitions/{accountId}/counts` | what the partition holds here: `{"conversations", "projects", "agents", "instructions", "parts", "connectors", "jobs"}`; of an account also `onlyHere`, how much of it exists only on this Mac, null when that can't be told (Sync, below) |
| `POST /engine/sync/account` | `{"mode", "partition", "user", "runnerId", "deviceName", "accounts"}` (+ `"leaving"` while the app signs out of an account it removed) on every identity change (UA-630): `signedIn` starts the account's sync loop, `cached` waits offline and probes, `local`/`none` stops it; what still works for the account before it (a run, a file, an ask for its keys) ends there (UA-840); the runner id and device name are this Mac's in `macKeys`; the SyncStatus |
| `POST /engine/sync/now` | a forced sync run (a halted one tries too); the SyncStatus after it |
| `POST /engine/sync/changed` | something of this Mac's the sidecar doesn't see changed (a Mac-run server's secret kept or removed, its registration): a run follows as after a local write, and asks for the account's keys again |
| `GET /engine/sync/status` | the SyncStatus: `{"seq": higher for a later one, "account", "phase": signedOut\|idle\|syncing\|offline\|backoff\|halted, "online", "lastSyncAt", "pendingCount", "notApplied": how many of the cloud's rows couldn't be applied here and are kept to be tried again, "lastError", "nextRetryAt", "local": {counts}, "offer": null, "detached": false, "keysAsked": asking for the account's keys has ended once since it signed in, answered or not, "unregistered": the account has no row of this Mac}` |
| `POST /api/v1/generate-text-stream` | the web app's `GenerateTextStreamRequest`; NDJSON frames, see below |
| `POST /api/v1/generate-text` | the web app's `GenerateTextRequest`; `{"results": [{"text", "aiVendor", "messageId", "conversationId", "inputTokens", "outputTokens"}]}` |
| `POST /api/v1/generations/cancel?responseMessageId=<id>` | the X-Response-Message-Id or the client `generationId`; `{"cancelled": bool}` |
| `GET /api/v1/runs/{id}/stream?conversationId=&fromSeq=` | the run's frames from `fromSeq` |
| `POST /api/v1/runs/{id}/resume?conversationId=` | the raw reply body; `{"resumed": true}` |
| `GET /api/v1/search?q=&types=&space=&limit=` | the proxy's `SearchResponse`: conversations of `space` (chat by default, or build) and memories, grouped by item, best first. The agent-data notes answer only `/engine/search/query`; an older app's `types=notes` finds nothing. `mode`, here and in the next two: `hybrid`, `keyword_only` when it went by words alone, null when nothing was searched |
| `GET /api/v1/instructions/search?q=` | `{"instructions": [...], "mode"}`: the latest version of each, best first, at most 25; a blank `q` lists them all |
| `GET /api/v1/parts/search?q=&scope=&limit=` | `{"parts": [...], "mode"}` of `scope` mine (default) or all; shared and library are the cloud's and answer empty |
| `GET /engine/search/status` | the indexer: `{"phase", "pausedBy", "chunks": {"indexed", "total", "byKind"}, "model", "progress", "lastIndexedAt", "lastError", "failed": rows the last comparison couldn't index, "offline", "semantic", "counters"}`; `semantic`: `ready`, `rebuilding` while a model takes over from another, `paused_offline` when an account's vendor can't be asked; `counters`: the cloud's `rag_*` metrics since the engine started (`counters.py`), numbers with bounded labels |
| `POST /engine/search/pause` | `{"reasons": ["battery" \| "job" \| "user", ...], "offline"?}`, the whole set, and whether there is no internet; the status |
| `PUT /engine/search/model` | `{"id"}`: the local model that embeds from now on, one that is on this Mac; the status. 409 `EMBEDDING_MODEL_NOT_INSTALLED`, or `EMBEDDING_MODEL_CHUNKS_DIFFER` for one that needs other chunks |
| `GET /engine/partitions/{accountId}/embedding` | `{"useAccountKey", "hasKey"}`: whether the account's texts are embedded with its own key, and whether this Mac has one that could |
| `PUT /engine/partitions/{accountId}/embedding` | `{"useAccountKey"}`; the same answer. 409 `ACCOUNT_REQUIRED` for This Mac's own partition, 409 `ACCOUNT_NOT_SIGNED_IN` for an account whose data is being removed from this Mac |
| `POST /engine/search/reindex` | every row of the store checked against the index; `{"changed", "removed"}` |
| `GET /engine/search/revs?kind=turn\|note` | `{"revs": {"<kind>:<id>": "<rev>"}}`: the agent-data documents held, with the rev Electron sent |
| `POST /engine/search/documents` | `{"kind", "documents": [{"rev", "text", "workspaceId", "vendor", "createdAt", "title"?, "conversationId" + "seq" (turn) \| "path" (note)}]}`; `{"changed", "skipped", "refused"}` |
| `POST /engine/search/keep` | `{"kind", "ids": ["<conversation>:<seq>" \| "<path>"]}`: the others of the kind go; `{"removed"}` |
| `POST /engine/search/query` | `{"q", "kinds"?, "workspaceIds"?, "limit"?}` over the agent-data folder; `{"mode", "hits": [{"kind", "sourceId", "sourceRef", "workspaceId", "vendor", "createdAt", "text", "chunk", "score", "keywordRank", "vectorRank"}]}` |

| `GET POST DELETE /api/v1/memories`, `GET PUT DELETE /api/v1/memories/{id}`, `POST …/move`, `POST …/copy`, `GET …/usage`, `GET …/inference/{runId}` | the proxy's memory routes and shapes (MemoryActivity.kt); refusals with its MemoryMessage codes |
| `GET /api/v1/conversation/learned-facts?conversationId=&messageId=` | `{"status": "pending"}` until the reply is learned from, then `{"status": "done", "facts": [...]}`; without a vendor key on this Mac the list and a `done` answer carry `"notice": {"code": "MEMORY_NEEDS_KEY"}`, which the page shows |

**Routers:** `routes/__init__.py` lists the `/api/v1` router modules, one per line, alphabetical; `api.py` includes them in that order. Any other `/api/v1` path, or a served path with another method, answers 404 `{"code":"ENGINE_ROUTE_UNKNOWN"}`: Electron's relay then answers the call itself, with its route table, until this engine serves the route. A refusal raised with a code (`HTTPException(detail={"code": ...})`) answers that body itself, never FastAPI's `{"detail": ...}`. The relay's view of these answers is the golden file `desktop-app/test/facade/fixtures/relay.golden.json` (`tests/test_relay_contract.py`).

**Attachments** (`routes/attachments.py`, UA-622): the proxy's routes with same-origin URLs in place of presigned S3 ones, the bytes in `blobs/` under the cloud's own key, `customers/<partition>/attachments/<attachmentId>`, where `generate_pdf` puts its files too.

| Route | Answer |
| -- | -- |
| `POST /api/v1/attachments` | `{fileName, mediaType?, sizeBytes}` → `{attachmentId, s3Key, mediaType, uploadUrl}`; the type normalised as the proxy does (a passive image type or `application/pdf`, else `application/octet-stream`); 400 `ATTACHMENT_SIZE_TOO_SMALL`, `ATTACHMENT_UPLOAD_PDF_TOO_LARGE` (10 MiB), `ATTACHMENT_INVALID` |
| `PUT /api/v1/attachments/{id}/content` | the bytes with `Content-Type` the answer's `mediaType`: once, for the partition that presigned it, within 15 minutes (403 `ATTACHMENT_INVALID` otherwise), a PDF's real size checked again |
| `GET /api/v1/attachments/url?attachmentId=` | `{attachmentId, url}`, the content route; 404 `ATTACHMENT_NOT_FOUND` |
| `GET /api/v1/attachments/{id}/content` | the bytes, typed by their magic number, `nosniff`, `CSP: sandbox`; an untyped file as a download |

**Voice** (`routes/voice.py`, UA-621): the proxy's Realtime routes for a WebRTC call the page holds, every vendor call through the gateway with the partition's OpenAI key; the page's SDP offer comes here too, so its CSP stays `connect-src 'self'`.

| Route | Answer |
| -- | -- |
| `POST /api/v1/voice/client-secret` | `{model, instructions, voice?, inputTranscriptionModel?}` → `{value, expiresAt, model}`; transcription is best effort (retried once without it); 400 `VOICE_MODEL_AND_INSTRUCTIONS_REQUIRED`, 422 `VOICE_NO_OPENAI_KEY` or `VOICE_CLIENT_SECRET_FAILED` |
| `POST /api/v1/voice/calls` | `{sdp, model, instructions, voice?}` → `{sdp, callId}`: the vendor's answer and the call's id from its `Location`; 502 `VOICE_CALL_FAILED` |
| `POST /api/v1/voice/calls/attach` | `{callId, sessionUpdate?}`: the call's sideband, a WebSocket to the same session through the gateway (`voice/call_control.py`), usage counted from every `response.done`; a function call gets the no-webhook answer |
| `POST /api/v1/voice/calls/events` | `{callId, events}`: `session.update`, `conversation.item.create`/`delete`, `response.create`/`cancel` only |
| `POST /api/v1/voice/calls/status`, `/detach` | `{callId}` → `{attached, usage, tool_calls_relayed, …}`; a call of another partition is unknown |

**Item routes** (`routes/`, the engine's `items` package): every other `/api/v1` route the engine answers, in the proxy's shapes, the partition from `X-Identity`. A path no module answers is 404 `{"code":"ENGINE_ROUTE_UNKNOWN"}`, so the app answers it itself or forwards it. What the engine does not answer: a key value (the value half of `POST /tool-credentials`: the app keeps the value in its vault and sends the engine `{toolType, authType, settings}` only; a body with `credentials` or `sealed` is refused), what involves other people (`/instruction/share`, `/instruction/shared`, `/parts?scope=shared|library|all`, `/parts/share`, `/parts/shared`; `/instructions/search` and `/parts/search` are this engine's, see above), `/versioning/memories/...`, `PUT|DELETE /request-agents/{type}`, the account's usage (`GET /usage/*`), the blocked people (`GET /blocks`), and the coding job records the runner keeps (`GET /coding-jobs/{id}`, `/diff`). Electron's relay holds the same list (`LEFT_TO_APP`, `desktop-app/src/facade/routes.ts`) and answers these without asking; any other route that answers `ENGINE_ROUTE_UNKNOWN` is a gap Electron logs as an error. Electron may add `X-Device: {"id", "name"}` (this Mac) to name it in the connector list's `macs`.

**Discovery and preview** (`routes/connectors.py`, UA-963): `POST /api/v1/connectors/mcp/discover` (`{serverUrl, headers, credentialRef}`) and `POST /api/v1/connectors/openapi/preview` (`{specUrl, credentialRef?}`) are the cloud's own (`engine/connectors_discovery.py`) and answer its shapes (`{ok, server_name, tool_count, tools, error, code, params, detail}`, `{ok, title, server_url, operations, skipped, error, code, params, detail}`). The app relays the page's request with `x-connector-draft: <draftId>`, the draft it made of the page's URL, header templates and key name; every request of the discovery or the fetch goes to the gateway for that draft. Without the header: 400 `CONNECTOR_DRAFT_MISSING`; a field of the wrong type: 400 `INVALID_BODY`.

**Partitions:** both partition routes answer 409 `{"code":"PARTITION_BUSY"}` while any run is pending, because a pending run's input, checkpoints and reply name its partition. The app tells the person to let the runs finish or stop them, then calls again. A run counts as pending until DBOS has recorded its end, which is after its last event. An attach also waits for what still writes for This Mac once a run has ended: a reply being saved (one that takes longer than 10 s answers `PARTITION_BUSY` too, and nothing moves) and a chat's title; learning from a chat is ended, and the chat's next turn learns what it hadn't yet (UA-903). An attach moves `blobs/customers/local/` under the account and re-keys the moved messages' attachments with it (UA-638).

**While starting:** until durable runs are up, every `/api/v1` route answers 503 `{"code":"ENGINE_STARTING","retryAfterMs":1000}` with `Retry-After: 1`.

**Turn streams** are `text/plain`. They begin with one space byte, then one JSON frame per line, the proxy's protocol (`StreamChunkNdjson.kt`):

* `run` opens the run: `v` is the run id, `s` the from-seq, `ms` the turn clock.
* `c` content, `cr` content reset, `sr` stop reason, `ac` activity, `tc` tool calls, `ws` web sources, `ga` generated files, `ai` awaiting input.
* `err` an error: `v` text, `c` code, `p` params, `d` detail.
* `done` is terminal: `status` is `ok | error | cancelled`, with `m` and `c` for an error. With the code `TURN_REPLY_NOT_SAVED` the reply came whole and isn't stored, or not yet: the page keeps its text.
* Every frame carries `s`, the run event's seq. A bare space is a keepalive while the run waits on the person.

Headers on a turn stream: `X-Conversation-Id`, `X-Message-Id`, `X-Response-Message-Id`, `X-Ai-Vendor`, and `X-Instruction-Id` / `X-Instruction-Version` when the prompt names an instruction.

**Refusals:** a refusal is JSON `{"code", "params"?}`:

* The turn's own checks are the engine's (`engine/turn_semantics`), the same codes the proxy sends: 400 for a bad request (for example `GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL`), and 403 `CONVERSATION_WRITE_FORBIDDEN` for a conversation that isn't the account's.
* 400 `INVALID_BODY`.
* A turn's own attachments are checked as the proxy's `GenerationRequestValidator` checks them (400 `GENERATION_TOO_MANY_ATTACHMENTS`, `GENERATION_TOO_MANY_PDFS`, `GENERATION_ATTACHMENT_NOT_OWNED` for a key outside `customers/<partition>/`, `GENERATION_ATTACHMENT_TYPE_UNSUPPORTED`, `GENERATION_ATTACHMENT_NOT_UPLOADED`, `GENERATION_ATTACHMENT_NOT_PDF`, `GENERATION_PDF_TOO_LARGE`).
* 404 `GENERATION_RUN_NOT_FOUND`, `GENERATION_RUN_NOT_ACTIVE`.
* 400 `MAC_VENDOR_KEY_MISSING` `{vendor}` (the vendor's display name) before anything is written, when the turn's model or one of its agent's LLM steps runs on a vendor this Mac has no key for (`GET /host/keys`). A turn of only Coding agent steps needs no key.

**Try it (`POST /api/v1/agents/{graphId}/test-runs`):** the editor's run of an agent, as the cloud starts one (generate-text-stream with `testRun`): it runs the person's draft of the agent when there is one (`turn_semantics.turn.test_run_snapshot`, `items.agents.draft_to_run`), else the published version, and once it ends it is kept with the agent (`items.agents.save_test_run`, the proxy's `SavedTestRunDetail`: the run with the version it ran and whether that was the draft, the response, the activity log), so `GET .../test-runs` lists it.

**Titles (UA-617):** with a key, a new conversation's first-prompt title is replaced by the model's once the first reply is in (the primary vendor's configured model, else the turn's), unless it was renamed meanwhile. Without a key the first prompt stays.

**Sleep:** on powerMonitor `suspend` with a run live, Electron SIGKILLs the sidecar (`EngineSupervisor.sleep()`), so the run stops at its last DBOS step and checkpoint instead of failing on a vendor connection that dies while the Mac sleeps. On `resume` it starts the sidecar again (`wake()`) with `wokeFromSleep` in the launch line; the run is recovered and the page's reattach (`/runs/{id}/stream`) carries the reply on. Before the recovery, every run still going (not one parked on the person) gets two activity events in its stream, a finished step on the node `__run__` named by the code `RUN_PAUSED_FOR_SLEEP` with the summary `RUN_RESUMED_AFTER_SLEEP` (`activity.schema.run_notice`; `name_code` and `summary_code` on the events), which the thinking panel shows in the apps' words. Without a live run nothing happens.

## Host socket routes (Electron serves, the sidecar calls)

**Vendor gateway:** `ANY /vendor/{vendor}/<vendor-relative path>`.

* `vendor` is one of: openai, anthropic, google, xai, mistral, groq, deepseek, cohere, perplexity, together_ai, fireworks_ai, nvidia_nim, voyage, tavily.
* The gateway injects the partition's key and forwards to the vendor's host over TLS. Request and response bodies and SSE pass through unchanged.
* The sidecar sends the literal key `gateway` where an SDK puts the key (`Authorization: Bearer gateway`, `x-api-key: gateway`, `?key=gateway`). The gateway replaces it.
* WebSocket upgrade is used on `/vendor/openai/v1/realtime` and on the Gemini Live path.

Paths the engine uses:

| Provider | Base URL the SDK is given |
| -- | -- |
| openai | `/vendor/openai/v1` |
| anthropic | `/vendor/anthropic` (the SDK adds `/v1/messages`) |
| gemini | `/vendor/google` (the SDK adds `/v1beta/...`) |
| xai, mistral, deepseek, together_ai, nvidia_nim | `/vendor/<v>/v1` (OpenAI-compatible API) |
| groq | `/vendor/groq/openai/v1` |
| fireworks_ai | `/vendor/fireworks_ai/inference/v1` |
| cohere | `/vendor/cohere/compatibility/v1` |
| perplexity | `/vendor/perplexity` |
| tavily | `/vendor/tavily/search` |
| voyage, openai embeddings | `/vendor/<v>/v1/embeddings` |

LiteLLM's long-tail providers are not on the gateway and are refused on the Mac.

Vendor endpoints the gateway must pass through (paths below `/vendor/<vendor>`). All are POST unless marked:

| Vendor | Endpoints |
| -- | -- |
| openai | `/v1/chat/completions`; `/v1/responses` (the gpt-5 family runs on the Responses API); `/v1/embeddings`; `/v1/realtime/client_secrets` and `/v1/realtime/calls` (multipart: `sdp`, `session`) for voice; `/v1/realtime?call_id=` (WebSocket, a voice call's sideband) |
| anthropic | `/v1/messages` (streams as SSE) |
| google | `/v1beta/models/{model}:generateContent`, `/v1beta/models/{model}:streamGenerateContent` (with `?alt=sse`); the Gemini Live WebSocket path |
| xai, mistral, deepseek, together_ai, nvidia_nim | `/v1/chat/completions` |
| groq | `/openai/v1/chat/completions` |
| fireworks_ai | `/inference/v1/chat/completions` |
| cohere | `/compatibility/v1/chat/completions` |
| perplexity | `/chat/completions` |
| voyage | `/v1/embeddings` |
| tavily | `/search` |

**Run activity:** `POST /host/run-active {"active": bool}`, signed with `X-Engine-Partition` of the run that changed the count.

* `true` is sent when the first run of the process becomes active, `false` when the last one stops.
* A run is active from its first event until its terminal event, its cancel, or the end of its reply's finalizer.
* A run parked on the person (its newest event asks for input) is not active; its next event makes it active again.
* Electron holds a powerSaveBlocker against idle sleep while the count is above zero.
* The call is best effort: a failed call is logged and never fails a run.

**Crash reports:** `POST /host/crash-report`, the body one Sentry envelope (`application/x-sentry-envelope`), signed with the context's partition or `local`. Answers 202.

**Sync (UA-630, hosts/mac/sync):** the sidecar is the Mac half of Build sync; the proxy's `/api/v1/sync/build` stays the server, unchanged on the wire. Its calls go through the app (UA-829, below). Every status change goes to `POST /host/sync-status` with the SyncStatus body above. The schedule is the TypeScript engine's (10 s debounce after a local write, every 5 min while signed in, a probe every 30 s while unreachable or cached, backoff 1 m/5 m/30 m/2 h, at most 200 pushes a run), each number an `ENGINE_SYNC_*` env tunable. Local state: `sync_marks` (the rows the cloud doesn't have as they are here, pending, or `refused` with the code: a refused one isn't pushed again until it changes here; a versioned row's mark names its item, a coding job's its record, `<jobId>#<seq>` events and `<jobId>#<chunk>` diff chunks; written in the row's own write, storage.py `add_marker`) `sync_state` (cursor, last push/pull, last error, settings hash, halted) and `sync_gaps` (`sync/gaps.py`: a pulled row that couldn't be applied, as it came; the rows after it go on, it is tried again after 1 m/10 m/1 h/6 h/24 h, then only with another engine version or a Sync now, each time after the run's last page; past `ENGINE_SYNC_GAPS_MAX` rows an account is pulled from the start then; `notApplied` in the status counts them); an attach marks every moved row, a removal drops the account's marks and state. Rows a pull writes carry `syncOrigin: "cloud"`; a turn on one of those pulls first while online. The pull asks for both spaces (`spaces=build,chat`); every pushed conversation, pin, project and tombstone carries its `space`, and a pulled row lands in the space it names.

* **What is written here while a run is under way stays (UA-844):** a mark's number is later than every one before it, whatever the clock says. A mark is cleared or refused only while it is the one the batch read, and a pull leaves a row whose mark is later than the run's beginning as it is, looking at the row and writing it in one write. The cloud goes by time, and gives parts, instructions and agents its own: a row written again while a push carried it waits for the pull (`SYNC_AFTER_PULL`, also after a push with no answer and after a restart), takes a time after the cloud's copy, and goes up in the run's second push, under the id this Mac gave it if the server's isn't in place yet. Opening a chat is no edit and holds nothing against a pull; a deletion still beats an edit on either side.
* **One clock (UA-890, `clock.py`, `ports/clock.py`):** every time that is compared with the cloud's is stamped in the cloud's time, so of two changes the later stays whatever this Mac's clock says. The app says with each answer of our API how far the cloud's clock is ahead (`x-cloud-ahead-ms`); the last difference is kept (`engine_meta.cloud_clock_ahead_s`) and counts offline and after a restart, and a clock that is set while the sidecar runs changes it by as much. One under 5 s (`ENGINE_CLOCK_RIGHT_WITHIN_S`) is none. A new stamp on a synced row takes `ports.clock.now_iso()`, never the clock itself. Not covered: what was written before the first answer, and offline after the clock was set while the app was closed.
* **A change is later than what it changes, whatever this Mac's clock says (UA-844).** The storage sees to it (`storage.py` `_moved_on`): in every table a push carries, a row's `updatedAt` only moves on, so a new kind of item can't miss it; only what a pull writes keeps the time it came with. A part, an instruction or an agent that went up, or may have, has a time of the cloud's that isn't known here until the next pull: an edit until then waits for that pull, and the cloud's copy of what this Mac pushed is always taken, also where the clock here is ahead. A vendor key set here is later than the cloud's copy it replaces, and so is a connector made again under the name of a deleted one. A key's own time is this Mac's only until the cloud has answered about it: nothing corrects it there, and a clock that was ahead once would hold an old key against every newer one set on the website.
* **A change to what the cloud already has goes up after the run's pull (UA-848).** The cloud drops a push that isn't later than its own copy, and says nothing. A chat keeps what the cloud has of it (`cloudCopy` on its row: title, project, agent, read mark, pin, and the cloud's two times for them): what changed on one side is that side's, of two changes to one thing the later stays, and the push carries only what differs, at the time of the push. So neither the change nor a turn on the website is lost, and the row's own `updatedAt` stays the time the lists go by: a change moves a chat up here only when it does on the website (the proxy moves a Chat conversation up for whatever a Mac pushes of it, a Build one for none of it). A chat that was only opened isn't pushed.
* **An instruction and its part (UA-848):** an instruction that only renders a changed part again is no one's edit and is never pushed: the cloud renders it too. The cloud compares a pushed instruction with the last edit there, not with what a part's change made of it since, so an edit goes up at the time of the edit, not of the latest rendering here. One the cloud sends back (a part it lacks, `VERSION_DRAFT_CHANGED`) had the later time there, so the pull leaves it as it is. An edit the cloud refused (UA-859) stays, and is counted, while the cloud's copy is only what its parts' changes made of a version from below the edit (`items.py` `_deleted_there`): it takes the parts' new text, and a deleted part's in place of its box. An edit made on the website since wins, as everywhere. So does a part that was changed and then deleted there between two syncs: its last text was never here, so the cloud's copy counts as an edit and takes the place of the refused one, which stays in the instruction's history as an older version.
* Kinds (`rows.py`, `items.py`, `jobs.py`, `settings.py`): conversations with their pins, messages, projects and every kind's tombstones; parts, instructions and agents, whose ids the server maps on their first push (a Mac-made part, instruction or agent has a bare UUIDv4 id until then; each kind goes alone, part → instruction → agent, and the reply's map rewrites the local rows and everything naming them in one transaction); coding jobs (record, events, diff) from `coding_jobs`, `coding_job_events` and `coding_job_diffs`, a `DESKTOP_EVENTS_GAP` re-marking the events the server wants again; connectors, Mac-run servers and coding preferences last, with this Mac's `macKeys` when they change. A pull's settings snapshot replaces the three settings tables whole; a row the server refused stays until it is changed here again; a connector row's `syncCloudKey` is what the snapshot said about the cloud holding its key (the connector list's `cloud`).
* **A refused row and what hangs on it (UA-858).** The server refuses a row alone, with a code (`SYNC_ROW_TOO_LARGE` for one its database can't keep), and takes the rest. A refused row isn't sent again until it changes, and it is only on this Mac. Neither is a row refused for want of another it names (`rows.py` `WANTING`: a message behind its parent, an instruction with its part, an agent with its instruction, a chat with its agent, a preference with its chat, project, agent or servers): it goes again with one that waits to go up itself, or once after the run's pull where that may help, and then when the cloud has the row it names, whether this Mac pushed that or a pull brought it, a connector or Mac-run server in its settings included.
* Never pushed: a part or instruction this account may only read or that is a draft alone, a deleted, cloud-origin or `bundled:` agent, a bundled agent's preference, the deletion of a connector or a preference from before the account's first pull (both are known by a name, and the account may have its own by it; migration 8 drops those an earlier version left). A part or an instruction that other commits overtook on the server (`SYNC_UNKNOWN_PARENT` for an edit of one, which of a message says that its parent is missing; `VERSION_DRAFT_CHANGED` before UA-858) goes again after the pull and with the next runs, five times since it changed here, and is refused after that. A deletion of one goes again with every run until the server takes it, and is shown as waiting meanwhile: it is never undone for that (UA-859). A tombstone of a part or instruction refused for any other reason restores the item from the copy the tombstone kept (`kept` on the ItemTombstones row).
* Memories cross as operations (UA-632, `sync/memory_ops.py`): the account's `MEMOP#` rows made here go up as `memoryOps` after the settings, each once (`syncPushed` on the row once the server saw it; a refused one, an edit of a memory the cloud deleted or a lost race, is logged and not sent again; unless it lost a race, its memory keeps a refused mark until a later operation on it is taken). Every pull asks `kinds=memoryOps`; the first such pull brings one CREATE per live memory (`memory_history_pulled` in `sync_state`), and no operation goes up before it. Pulled operations apply in the order they happened (`memory.MemoryStore.apply_remote_op`): later wins by `createdAt`, a beaten edit still enters the log so the Memory page shows both texts, and each is kept as a `MEMOP#` row with `syncOrigin: "cloud"`, never pushed. This Mac's memories never go.
* Usage goes up as deltas (UA-639, `sync/usage.py`): after the other kinds, a push carries what the account's `CustomerAIUsage` rollup rows gained since the cloud took them, `usage[{seq, usageDate, counters}]`, each delta numbered from the account's `usage_seq` (`sync_state`) before it goes and kept in `usage_sync` with the totals it was taken to; the reply's `usageSeq` settles every number at or below it, a lost reply re-sends the same numbers (the server adds each number once), a refused row isn't sent again and its day keeps a refused mark. This Mac's rows never go.
* **What exists only on this Mac** (UA-829, `sync/only_here.py`): the `onlyHere` of an account's counts, which the app's window names before it deletes the account's data here. It counts marked rows, pending and refused (a coding job and a memory once each), drafts, waiting memory operations and days of usage, and attachments that haven't gone up. An answer that isn't the server's (a 200 without `rejected`) takes nothing, and a refusal naming a row this Mac didn't send makes the count null. Not counted: earlier versions of an item, saved Try it runs, a bundled agent's preferences.
* Keys both ways (UA-634, `sync/keys.py`): after each pull the sidecar asks `GET /api/v1/devices/{runner id}/keys?since=` and hands the cloud's blobs to Electron (`POST /host/keys/wrapped`); every delivered key's cloud time lands on its `VendorKeys` row as `cloudUpdatedAt`, and as the row's own time too when Electron took the key or has the same one (`{"accepted": [...], "kept": [{"kind", "vendor", "same"?}]}`). A vector DB's is the same one only at the same address, which the item brings as `localEndpoint`; with what settings the cloud has a web-search key it doesn't say, so the same key set here later goes up again with the ones here. Then the keys set on this Mac (`setOnId` is this Mac's runner id, whatever the Mac is called by now) the cloud lacks or has an older copy of go up by name: `POST /host/keys/upload` `{"keys": [{"kind", "vendor", "namespace", "name", "aiVendor"?, "settings"?, "settingsOnly"?, "knownSavedAt"?}]}`; Electron reads the vault, seals the value for the cloud under the row's AAD and posts it to the proxy's save route, answering `{"uploaded": [{"kind", "vendor"}], "failed": [{"kind", "vendor", "code", "permanent"}]}`; a vector DB's address it asks for (`key-address`) beside the token it reads, so one never goes with another's; a search limit that changed alone goes without the key (`settingsOnly`), until the cloud took or refused it; `knownSavedAt` is the time of the cloud's key this one may take the place of, or `none`: a cloud that has another one by then keeps it (`KEY_CHANGED_MEANWHILE`, UA-890), everything is asked for, the later of the two stays, and this Mac's goes up once more with the same run if that is the one; a key the cloud has but can't hand over it names in `undelivered` with its time: one set here before it waits (`cloudRefusedAt`) and isn't counted as in the cloud, and the next asks name it (`again=<kind>/<vendor>,…`, kept as `cloud_keys_again:*` beside the cursor) until it comes; a key goes with a time no later than the `now` of the ask before, whatever this Mac's clock says, which the row keeps as `cloudSentAt` until the cloud's copy is back; not every save route says a time, so the row takes that `now` as its own time and as `cloudUpdatedAt` (quiet until the key changes here), and one more ask right after brings the cloud's own; a permanent refusal gives it that `now` as its own time and as `cloudRefusedAt`. A key set here meanwhile is the later one, by whatever clock (its time is moved after the cloud's copy of the one that went), and goes up next. A key removed here (Hugging Face, web search) leaves this Mac only: the cloud keeps it, and its row keeps which one that was (`removedAt`), so that one doesn't come down again and a later one does. While the app hasn't said that the key is gone, the row says so (`removalUnsure`), and each ask of the cloud settles it: a key the vault still has wasn't removed, one it lacks was; after a sign-out or a new start of the sidecar nobody can tell, so the key counts as not removed, and the cloud's copy comes down. A key set here is later than the cloud's last answer, by whatever clock. No value passes here in either direction.
* Key values never pass here. `POST /host/mac-keys` `{"servers": [{"id", "secretNames"}]}` asks Electron which Mac-run servers this Mac holds every secret of; after a run that pushed connectors or applied a settings snapshot, `POST /host/sync-keys` `{"account", "removedKeys", "removedServers": [{"id", "secretNames"}]}` tells Electron to upload the connector keys the cloud lacks (sealed, in Electron) and to forget what the account removed.

**Our API and the bucket (UA-829, `sync/wire.py`; the app's side is `desktop-app/src/engine/cloud.ts`):** `/cloud/<path>` on the host socket, signed for the account, is the sidecar's only way to the cloud.

* The app sends on the methods and paths of its own list and no others (`tests/fixtures/cloud_routes.json`; the desktop suite holds the app's list to it): `GET /health`, `GET` and `POST /api/v1/sync/build`, `POST /api/v1/sync/blobs`, the account's embedding model, and the keys of this Mac's own runner id. An app paired with an engine up to 0.1.1 takes its vectors besides (`VECTOR_ROUTES`); of a later engine it refuses them, and this one sends none. Anything else is `403 CLOUD_NOT_ALLOWED`. A new call of the sync needs its row there.
* The app adds our API's address, the account's token and the desktop marker. The sidecar names no host and never sees the token; the app drops one our API refuses and refreshes one about to expire.
* A call names its account, and goes out only while the app is signed in to that one, asked in the moment the token is added or a file's address is used: `401 ACCOUNT_NOT_SIGNED_IN` otherwise, whoever has signed in since (UA-840). A run of the sync keeps the account and the line (`wire.Wire`) it began with.
* The answer's status and body come back as they are, with `x-cloud-ahead-ms`: how far the cloud's clock is ahead of this Mac's by the answer's `Date`, left out where it has none or took over 5 s. The app's own answers: `401 ACCOUNT_NOT_SIGNED_IN`, `413 SYNC_TOO_LARGE` over 5 MiB, `502 CLOUD_UNREACHABLE` for no answer (the sync is then offline and probes).
* A presigned address stays in the app: `/api/v1/sync/blobs` answers a name in its place, good for one `PUT` or `GET` of `/cloud/file?name=<name>` by the same account. An address that isn't https on our own bucket refuses the whole answer (`502 CLOUD_FILE_NOT_OURS`). The bytes stream through, 20 MiB at most (`413 CLOUD_FILE_TOO_LARGE`), no redirect followed.
* The app ends a call that stands still for 60 s (a file: 120 s), or takes 15 min in all; one whose answer keeps arriving is waited for, so a first sync gets through on a slow line. A push is given 1 s more for each 8 kB of it, since the app can't see how much has gone up. The sidecar's own limit is longer.

**Attachments through the sync (UA-638, `sync/blobs.py`):** messages cross with their attachment references (`attachments[].s3Key`); the proxy's `POST /api/v1/sync/blobs` (`{put: [key], get: [key]}` → `{put: {key: url}, get: {key: url}, missing: [key], expiresAt}`, at most 100 keys, the account's own prefix only) says where each file goes. After each run's pull the sidecar uploads the blobs it holds that a message named (once each, `blob_sync.uploaded_at`), under a per-file cap and a per-pass byte budget (`ENGINE_SYNC_BLOB_MAX_BYTES` 20 MB, `ENGINE_SYNC_BLOB_PASS_BYTES` 25 MB), and marks the keys of pulled messages it lacks `wanted`; the view route and a turn fetch a wanted key on demand, the rest drain in the background within the budget. A key the cloud lacks stays `ATTACHMENT_NOT_FOUND`; a blob over the cap is skipped once, with a log. Generated PDFs sync the same way. Removing the account drops its marks with its blobs.

* The sidecar sends one only when the launch line's `crashReports` is true. It has no DSN and no network: `crash_reports.py` runs sentry-sdk with this route as its transport.
* Only error events go: uncaught exceptions and ERROR log records. There are no traces, sessions, breadcrumbs, local variables or source lines.
* Each event is scrubbed before it is sent. Request, user, host name, extras and contexts other than os and runtime are dropped. An exception's text goes only when it is a message code. A log record goes as its template, without its arguments. Paths are made relative to the engine or to `~`, and every string goes through the log redaction.
* Electron scrubs the event again and sends it on with its own SDK while the setting is on, else drops it.

**Coding runner:**

* `POST /coding/jobs` with the job record: `{jobId, runId, nodeId, status, settings, prompt, preferences, lastSeq, createdAt, startedAt, endedAt, errorCode}`, the shape `coding_jobs.job_view` gives the runner today, but for the instruction the turn was picked with: it is only named (`instructionId`, `instructionVersion`), and the app reads its text from `GET /api/v1/instruction/version`, 404 `INSTRUCTION_NOT_FOUND` without it. Answers `{"jobId"}`.
* `GET /coding/jobs/{id}/events?from=<seq>` is SSE. Each message has `id: <seq>` and `event: <kind>`:
  * `event`: `data` is one CLI event, as the runner posts events today.
  * `question`: `data` is the question, as the runner posts it today, with `request_id`.
  * `finish`: `data` is `{"result": {...}}`, as `/finish` takes it today.
  * `fail`: `data` is `{"code", "params"}`.
  * The stream ends after `finish` or `fail`. A 404 means the runner has lost the job, and the sidecar fails the step with `CODING_AGENT_DISCONNECTED`. The sidecar reconnects with `from` after a drop.
* `POST /coding/jobs/{id}/answer` with `{"requestId", "reply", "selections"}`: the person's answer to the open question.
* `POST /coding/jobs/{id}/stop`: the run was stopped, or the step's time limit ran out.
* What a job writes (its record, events and diff) waits for the sync from the same write on, and a run that isn't over and wasn't told how its job ended is told at the engine's next start: a stop between the two loses neither. A run that waits for a person never takes a job's end for their answer (`engine/runs.py`).
* `GET /coding/jobs/{id}`: the record and its diff.

* The job record's `preferences` carry `conversationId`, `projectId` and `agentId` (where the person's saved level is looked up and saved; the runner resolves the level itself) and, when the Mac's composer picked a folder for the turn, `workspace`. A step whose agent says `"workspace": "{workspace}"` (the bundled Code agents) works in that folder; without one, the runner takes the conversation's last folder, or asks for one under a name of the conversation's own.
* A run whose graph has no step writing `generated_response` answers with its last Coding agent step's whole answer (`scratch.coding_reply`), as a Code agent's turn is answered by its coding agent.

**Agents Electron holds:** `GET /agents/{graphId}`, signed with the run's partition, answers `{"graph": <CustomerGraphs record with customerId>, "nodes": [...]}` or 404. The storage port asks for it when neither the partition nor System has the agent in `engine.sqlite`: the bundled Code agents (`desktop-app/resources/agents`, owned by System) and, until the item layer keeps them here, the Code agents the Build store holds (`hosts/mac/agents.py`).

**MCP host:**

* The Mac-run servers and their tools are the engine's own rows (`CustomerLocalMcpServers`, `items/mcp_servers.py`): it never asks Electron which there are, since that question would need this same engine to answer. A server's tools are offered to agents as `<name>_<tool>`, with the arguments the Mac reported (`PUT /api/v1/local-mcp-servers/{id}/tools`, `inputSchema` up to 16,000 characters).
* `askBeforeAgentUse` is the person's setting on the row. Unless it is `false`, the engine parks an agent's call to the server's tools on a `tool_approval` request (`label` is `<server> · <tool>`, `args` the call's arguments, `can_change` false) and calls the server only after Approve. Any other answer ends the step with `TOOL_CALL_DENIED`. Electron asks its own question besides, by the server's command line.
* `POST /mcp/servers/{id}/call` with `{"tool", "arguments", "agentName"?}` (the agent that calls, for the question the person may get) returns the MCP result, `{"content": [...], "isError", "structuredContent"?}`.

**Connector gateway (UA-963, `connector_net.py`):** a remote connector's call, an MCP discovery and a spec preview are the cloud's own code (`mcp_tool.py`, `http_tool.py`, `connectors_discovery.py`), and every request of them goes to these routes, signed for the context's partition, never to the network. The sidecar names a saved connector (`id` is an MCP server's row name, or an imported API's id as `/api/v1/connectors` lists it) or a draft (`x-connector-draft`, above), and never a destination: the address, an MCP server's headers and the key are what the app holds of the connector or the draft.

* `GET /host/connector-keys` → `{"keys": {"<credentialRef>": ["<name>", ...]}}`: the refs of the partition whose key the vault holds, with the names of each key's values; never a value. The sidecar keeps it 2 s per partition for a call, and asks again for `GET /api/v1/tool-credentials`, which lists a connector key only while the vault holds it (UA-994: the app removes it with its connector), web search's as before; 503 `KEY_STORE_UNAVAILABLE` when the app doesn't answer. A ref that isn't there has no key on this Mac: its tool reads as not connected, and nothing is sent. Web search's key is the vendor gateway's (`/vendor/tavily`), as before.
* Where a key goes, the sidecar puts the marker of each of its values, `gateway.key.<name>.` (`credentials.py`); the gateway replaces a marker with its value only where the saved template puts that value. Where a request puts it is checked in the sidecar too, as in the cloud (`keys.misplaced_key`, `TOOL_KEY_PLACE_NOT_ALLOWED` before anything is sent).
* `POST /connector/{id}/check` and `POST /connector-draft/{draftId}/check` (no body): `200 {}` when the connector (the draft's server) may be called now. The app resolves its address and asks the person about a private address or about sending the key there, and sees that the key is still there. The sidecar sends one before every MCP session.
* `POST | GET | DELETE /connector/{id}/mcp` and `/connector-draft/{draftId}/mcp`: one request of an MCP streamable-HTTP session, the SDK's own body as it is. Of the sidecar's headers only `accept`, `content-type`, `mcp-session-id`, `mcp-protocol-version` and `last-event-id` go (the sidecar sends no other); the gateway adds the saved headers, rendered with the key. The answer comes as upstream gave it (JSON whole, SSE event by event), every key value in it replaced by its marker; a 3xx is handed back, never followed.
* `<the operation's method> /connector/{id}/op/{operation}{path}?{query}`: an API operation. `operation` is the operation's name, percent-encoded; `path` is the path of the URL `HttpTool.build_request` rendered, exactly as rendered (an argument's value percent-encoded in its segment), `/` when it has none; `query` is the template's own query and the rendered query parameters after it. The headers and the body are as `HttpTool` rendered them, with markers, after `safe_client.sanitize_headers`. The answer is upstream's status, headers and body (capped by the app), every key value replaced by its marker; a 3xx is the answer, as in the cloud. The gateway makes its own checks of the address and the key on this route: the sidecar sends no `check` before it.
* `GET /connector-draft/{draftId}/spec`: the draft's spec URL, without a key, public addresses only: upstream's status and body, at most 4 MiB + 1 byte (the sidecar reads 4 MiB and calls more too large).
* The sidecar adds `x-engine-ticket: <ticket>` to every one of these while it makes a call for `POST /engine/partitions/{id}/connectors/{id}/call` with a ticket, and `x-engine-agent: <the agent's name, percent-encoded>` when an agent calls.
* A refusal is a 4xx or 5xx with `x-engine-refused: <CODE>` and `{"error": CODE, "code": CODE, "params": {...}}`. A code of `graph_tools/messages.py` (the cloud's `UNSAFE_REQUEST_*`, `TEMPLATE_*`, `TOOL_KEY_PLACE_NOT_ALLOWED` `{placeholder}`, and `CONNECTOR_ADDRESS_NOT_ALLOWED` / `CONNECTOR_KEY_NOT_ALLOWED` `{address}`, `CONNECTOR_ADDRESS_DENIED` / `CONNECTOR_KEY_DENIED` `{address, until}`, `CONNECTOR_KEY_NOT_ON_MAC`, `CONNECTOR_ACCOUNT_NOT_IN_USE`) is worded as the cloud words a refused request: on `check`, `op` and `spec` the person reads it. Any other code (`CONNECTOR_NOT_FOUND`, `CONNECTOR_ROUTE_UNKNOWN`, `CONNECTOR_DRAFT_UNKNOWN`, `CONNECTOR_UNREACHABLE`, `CONNECTOR_TLS`, `PARTITION_*`), any refusal within an MCP session, and no answer, is a call that didn't go through.

**Keys (UA-615):** values go in, never out. The sidecar never asks for a key's value. The page's Settings save a key through the sidecar's `/store-api-key` and the other key routes; the sidecar hands the value on at once and keeps only its name.

* `GET /host/keys` returns `{"keys": [{"namespace", "vendor"}]}`: the names the vault holds for the partition (`X-Engine-Partition`), staged ones left out. The sidecar caches it for 2 seconds; it answers whether a key exists (the credentials port's `has_key`, the model list, /onboard).
* `PUT /host/keys/{namespace}/{vendor}` with `{"value", "staged"?}` keeps a value under `<partition>/<vendor>` (`<partition>/<vendor>#staged` when staged). Namespaces: `llm`, `embedding`, `vectordb`, `search`. Vendors: `[a-z0-9_]{1,40}`. Values: at most 16 KiB. Answers `{"stored": true}`, or 503 `KEY_STORE_UNAVAILABLE` when the Keychain can't lock it.
* `POST /host/keys/{namespace}/{vendor}/promote` makes the staged value the key: `{"promoted": bool}`.
* `DELETE /host/keys/{namespace}/{vendor}` removes the key, `?staged=1` the staged one: `{"deleted": true}`.
* `POST /host/keys/not-taken` `{"names": [...]}` has the app tell the person, once a page listens for it, that the cloud keeps a later key of these vendors (by their labels) than the one set here, and can't hand it over (`KEY_CHANGED_MEANWHILE`). Not for a key that may be the very one the cloud has: one that went up and whose copy isn't back. The row keeps `untoldAt` until the app answered 200, and each ask says it again until then.
* **A key's row has one writer** (`keys.py` `change_row`): the row as it is now and the change, in one transaction, for the page, the cloud's answers and "Sync this Mac". `test_sync_keys.py` fails for a write that goes past it. Before a value changes in the vault, `keep` moves the row's time on by a millisecond (`_being_set`): were the app to end before the row is written, the key counts as only here, a sign-out asks before it deletes it, and it goes up, but a newer one of the cloud's still wins, as nobody can tell which key the vault has. A vector DB's token has no address in between, isn't sent and isn't listed until it is saved again.
* A vendor call with `x-engine-key-slot: staged` goes out on the staged key, with no fallback to the key in use. The key check uses it: a new key is staged, checked with one cheap call, then promoted or removed, so a refused key never replaces a working one.
* What the sidecar writes to stderr is the app's `engine.log`, which people send us. No line of the log has an error's text (`content_logging.py`), and each starts with `LOG_MARK`. The app keeps only those: what a library prints itself is "[left out]" there.
* Electron adds every value it is handed to the log's scrub list. A log line names the namespace and the vendor, never the value.

Vault names: `llm/<gateway vendor>` (openai, anthropic, google, xai, ...; an OpenAI key also serves embeddings), `embedding/voyage`, `embedding/huggingface`, `vectordb/<vendor>`, `search/tavily`.

## Storage

One SQLite file, `<dataDir>/engine.sqlite`: WAL, mode 0600, `journal_size_limit` set, the WAL truncated at each sweep. It holds:

* our tables: `runs`, `run_events`, `items`, `coding_jobs`, and the search index's `rag_*` (encoding_library's);
* DBOS's system tables;
* the LangGraph saver's `checkpoints` and `writes`.

Rules:

* Every data table of ours has `account_id`.
* Our schema migrates forward only. A file from a newer engine is refused.
* Attachments and generated files are in `<dataDir>/blobs/`.
* The Build store the app kept before (`agent-data/index.sqlite`) comes in once: at the first launch the app copies it to `<dataDir>/import/build-store.sqlite` (it makes `import/` once and never copies again); at boot the sidecar writes its rows as items, keeping ids and partitions, in one transaction with the `build_store_imported` mark, then deletes the copy (`build_import.py`).
* Runs that ended are kept 7 days with their events, then swept with their checkpoints. A parked run stays until it is answered. VACUUM runs weekly while no run is live.
* The files of an attach or a removal follow the rows, by a note that is written with them (`engine_meta.files_due:*`, the keys and where they go). What a crash cuts off between the two is finished at the next start, before anything reads the files, or by the next change of the kind; until then a sync doesn't take such a file for deleted, and it counts as only on this Mac (`SqliteStorage.finish_files`, UA-859).
* What still works for an account ends before its rows go (`DELETE /engine/partitions/{id}`): a reply being saved is waited for, learning from it and the sync are ended, and a row the search index had read isn't indexed any more. Every `/api/` call, and every write under `/engine/partitions/{id}/`, counts as writing for its account from its start until its answer begins (`at_work.py`, around all routes), and the rows wait for it. While it waits itself (its body, the sync before a turn, a key's check, between two models of one request) they don't: it is turned away with 409 `ACCOUNT_NOT_SIGNED_IN` when it goes on. What isn't written after 10 s, or a run that a turn started just before, answers the removal with 409 `PARTITION_BUSY`. Then the file is written anew (`cleanup.erase`: the word index merged, VACUUM, the WAL cut), since SQLite only marks a deleted row's pages as free. The answer doesn't wait for that: the app signs out first and then asks `GET /engine/partitions/erased`, which waits 30 s at most; what an exit or another reader held up stays due (`engine_meta.erase_due`) and is done at the next start (UA-841). From the beginning of the removal until the rows are gone and the app has said that it is somebody else, the account isn't taken as the app's (`SyncClient.leaving`): `POST /engine/sync/account` and every call with its identity answer 409 `ACCOUNT_NOT_SIGNED_IN`, since the app says who it is again with every new token, and a sync would bring everything back (UA-840). An account whose rows couldn't be removed is taken again.
* While no engine can start, the app names a removed account in `<dataDir>/removals.json`, with the time. The next start deletes its rows, runs and files before it recovers a run, syncs or takes a call, then takes it off the note; with rows that can't go it exits 43 and the note stays for the next try. An account with anything written since the time (an engine that doesn't know the note let it be used on) keeps everything. That, or a note that can't be read, is `removalOpen` in the health answer, until the account is removed again through the route; a note that can't be read stays while an account has rows here that the app doesn't list (`accounts`). An account removed this way isn't taken as the app's until `POST /engine/sync/account` names it without `leaving`, which the app sends while it still signs out (`removals.py`, UA-833).
* There is no resume timeout on the Mac.
* DBOS runs with `application_version` = `<engine version>+runs<RUNS_FORMAT>`. DBOS recovers only its own version's runs, so at launch a parked or interrupted run of an earlier engine is handled in one of two ways:
  * With the same runs format, the run is adopted: it keeps its run id and is recovered from its recorded steps.
  * Otherwise, or when 0.1.1 recorded the end of a coding job in the run itself (no replay passes that step), it is cancelled with its children, and its stream ends with an error event (`error_type: engine_updated`).
  * `tests/fixtures/engine_<version>/` holds such runs as that published engine left them, and `tests/test_earlier_engine.py` holds every later engine to them. `tests/earlier_engine.py` writes one: add it when a version is published.
* A reply whose run outlived its stream is finished at launch: every reply still `pending` gets its finalizer again.

Search (`rag.py`, `search.py`, `indexer.py`; UA-777):

* Everything is `encoding_library`'s (its README is the source of truth): it cuts, embeds, stores and finds, over the engine's one `Database`. `rag.py` puts it together: the SQLite adapters, granite from the models folder, the token table of the package. `search.py` is what the engine asks; `indexer.py` says when something is indexed.
* A search that finds nothing while a part of it failed (a vendor or the vector tables) answers 502 `SEARCH_UNAVAILABLE`, never an empty list; what it did find it returns. The engine's search port raises `SearchFailed` then: the knowledge and memory tools tell the model so, and memory recall goes on with the core memories. A switch that is off, a missing key, no internet, a local model that isn't there and items that still wait for their vectors are no failure: such a search goes by words.
* The partitions are the accounts, with the kinds `conversation` (an exchange: a question with its reply, under the reply's id), `memory`, `instruction` and `part`; and `agent-data`, the agents' own folder, with its `turn`s and `note`s, which Electron sends (`/engine/search/documents`). That one is never attached, removed or synced with an account, and always on the local model.
* `embedding.py` says which model embeds a partition: the local one (granite, or another in the app's folders that the person chose), or, for an account whose switch is on, the account's own through the gateway (`embed_gateway.py`). The switch is off by default. `sync/embedding.py` asks the cloud which model that is and the vault whether it has the vendor's key; without an answer nothing changes.
* A partition whose model changes is embedded again in the background, from the chunks in the word index, unless the two models are of one family. Until it is done a search asks both models' vectors, and then the earlier ones go. An item that the new model can't embed keeps them, unless the earlier model is out of use (a local one was removed, or the account's switch is off): such vectors find nothing, count as a model that can't be asked, and go as soon as nothing waits any more.
* While an account's switch is off no vendor is asked anything for it, not even a question for the vectors that vendor made before: until the local model has embedded everything, the search goes by words and by the local vectors that are there.
* Without internet a vendor's model embeds nothing and is not asked: the search goes by words and by the local vectors that are still there. What waits is embedded when Electron says the internet is back. On a network that is up but reaches nothing, the first call that gets no answer has Electron look at once (`Connectivity.suspect`); that one search counts as failed.
* A question without a reply is found under its own id until the reply is there; the knowledge tool leaves it out. An exchange of a few characters is found by its words and has no vectors.
* A row written or deleted through the storage port reaches the indexer (`SqliteStorage.add_listener`; `search.item_changed(account_id, table, pk)` for a write around the port). At start every row is compared with the index, so what a crash left out is put right. A row that raises is counted and passed over; everything is compared again 5 s later, and after twice as long each further time, up to an hour.
* Every hit is compared with its row (`Index.shows`), so a deleted item is found no more even before the indexer gets to it.
* An item is found by its words as soon as it is saved. Its vectors are made in the background, newest first, 16 chunks at a time, and stand still while a run of the sidecar is working, or Electron says the Mac is on battery, a coding job runs or the person paused it.
* The least cosine of a hit is the model's own (`rag.FLOORS` for granite, measured on `tests/search_fixture.py`); a hit by words alone has to match two of them for the tool and the recall.
* A partition's removal or attach leaves a mark in `engine_meta` (`index_due:<partition>`) with its rows; the index lets go of the partition right after, or first thing at the next start. An attached partition is indexed anew under its new name.
* An update from an engine with an index of its own (before 0.1.3) drops that one's tables with the migration and has the file written anew. The present index is made from the rows in the background, and Electron sends the agents' folder again: until an item is in it, no search finds it.
* The engine's knowledge search, the memory node's recall and `search_memories` use the index through `ports.search` (`LocalSearchPort`).

Memory (`memory.py`, I-9 rule 32):

* CustomerMemory rows of the storage port: `MEM#` the memories (what the MEMORY node reads), `MEMOP#<ms>#<uuid>` the change log as operations (CREATE, SET_TEXT, SET_PLACEMENTS, DELETE, each with the version after it and its cause), `MEMUSE#` the replies a memory went into, `MEMRUN#` the extraction runs, `MEMMARK#` how much of a conversation was learned from. Deleting a memory removes its rows and history and leaves one DELETE operation, for sync.
* A turn gets memories when the request's `useLearnedPreferences` isn't false, the account's Use in replies is on and the AI-data consent is given (`turn_semantics.turn.memory_gate`); recall goes through `ports.search`.
* After a Chat or Build reply is written (`turn_semantics.turn.turn_finished`), the conversation is learned from with the turn's own model through the gateway, or, for a coding turn, the model of the account's newest answered LLM reply: the first exchange, then every two more, and a turn below that after `MEMORY_FLUSH_DELAY_SEC` (30 s). The prompts are the proxy's (`prompts/`, a test keeps them equal). No key, a failed call or learning switched off: nothing is learned and the reply's learned facts say so (empty).
* What a person typed wins (UA-845): the model's change or removal of a memory is stored only if the memory is still as the model was shown it, looked at and written in one write; otherwise the run records it as `noop`. A chat's title from the model is kept under the same rule.
* Other modules plug in with `register_settings`, `register_consent`, `register_projects` and `register_model_picker`; unset, the switches are on, consent is taken as given, every project exists and the turn's model is used.

Embeddings: a local model is read from `<modelsDir>/<id>/` or `<downloadedModelsDir>/<id>/` (its `manifest.json`), at batch 1: the int8 model quantizes per batch, so batch 1 keeps a text's vector the same everywhere (`tests/test_embedding.py` holds the recorded ones).

## Layout

* `config.py`: the launch line. `auth.py`: the token. `identity.py`: X-Identity.
* `db.py`: the file and its migrations. `durability.py`, `events.py`, `cleanup.py`: DBOS, LangGraph, run events and retention on SQLite.
* `coding.py`: the coding binding over the host socket. `storage.py`, `blobs.py`, `credentials.py`, `gateway.py`, `mcp.py`, `connector_net.py`: the Mac's ports. `connector_calls.py`: a coding run's connector call.
* `bind/`: the binding modules under the names the engine imports (`durable_runtime`, `run_events`, `run_cleanup`, `coding_jobs`).
* `rag.py`, `search.py`, `indexer.py`: the search index over encoding_library, and `ports.search`. `counters.py`: its metrics, for the app's diagnostics export. `memory.py`: memories, their change log and learning.
* `routes/`: the `/api/v1` routers (`routes/memory.py`, `routes/search.py`, `routes/attachments.py`, `routes/voice.py`, ...), listed in `routes/__init__.py`, and the unknown-route answer (404 `ENGINE_ROUTE_UNKNOWN` for an /api/v1 path no module answers). `keys.py`: the key routes (`/store-api-key`, `/store-vendor-config`, `/embedding-keys*`, `/store-embedding-key`, `/store-vector-db-config`, and the WEB_SEARCH branch the `/tool-credentials` routes hand on). `models.py`: `/models`, `/providers`, `/validate-key` and the key check. `onboard.py`: `/onboard`, `/profile*`, `/save-ai-config`, consent and the first-run flags. These three live in this folder; `routes/` lists each with a one-line module.
* `api.py`: health and partitions. `turns.py`: `/api/v1` on the engine's turn (`engine/turn_semantics/turn.py`, which the cloud serves at `/turns`), with the Mac's attachment check, run records and restart finalizers. `frames.py`: the relay over the engine's frames. `awake.py`: run activity for the power blocker.
* `crash_reports.py`: crash and error reports through the host socket.
* `bootstrap.py`: wiring. `__main__.py`: the process.
* The Mac tree is `requirements.txt` / `requirements.lock.txt` in this folder. It excludes boto3, pymilvus and the Postgres pool and saver, and is installed with `pip install --no-deps -r requirements.lock.txt`.

## Tests

On macOS, no docker:

```
uv venv --python 3.11 .venv-mac && uv pip install --python .venv-mac/bin/python --no-deps -r hosts/mac/requirements.lock.txt
uv pip install --python .venv-mac/bin/python --no-deps -e ../encoding-library
ENGINE_TEST_MODELS_DIR=<folder with granite-embedding-small-english-r2/> .venv-mac/bin/python -m unittest discover -s hosts/mac/tests -t .
```

The suite runs real sidecar processes against a fake Electron host socket (`tests/harness.py`): DBOS scenarios a–g (crash mid-step, crash while parked, cancel with a child workflow, retention, ten concurrent runs), a graph with an LLM step, a Mac-run MCP tool and a Coding agent step, and Chat turns through the gateway.

A write to the database on an event loop's thread, in a test or in a sidecar it starts, ends the run with an error that names the test and the code (`tests/loop_writes.py`): make it with `threads.in_thread`.

Every sidecar process, and every `test_sync*.py` module as a whole, runs under the Seatbelt profile the app gives the sidecar (`tests/sandbox.py`). Such a module counts as one test of the suite; the log has the count of its own run, and one of which nothing ran fails. The profile is `tests/fixtures/sidecar.sb`, which `desktop-app/test/engine/sidecarFixtures.test.ts` holds to `desktop-app/src/engine/sandbox.ts`; after a change there, `UPDATE_SIDECAR_FIXTURES=1 npx jest test/engine/sidecarFixtures.test.ts` writes it again.
