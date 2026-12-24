# The Mac host: the engine as the Mac app's sidecar

`python -m hosts.mac` runs the engine on the Mac. Electron starts and supervises it. The sidecar holds no vendor key and makes no network call of its own: every vendor call goes through Electron's gateway on the host socket. This file is the contract between the two sides. Change it only together with the Electron side.

## Launch

Electron spawns `<engine>/bin/python3.11 -m hosts.mac` with the working directory at the engine's root. It writes one JSON line to the process's stdin, then closes stdin:

```json
{"token": "<base64 of 32 random bytes>", "apiSocket": "<path>", "hostSocket": "<path>",
 "dataDir": "<path>", "modelsDir": "<path>", "engineVersion": "<the version Electron expects>"}
```

* Paths are absolute. Socket paths are at most 103 bytes. Electron creates both sockets' folder with mode 0700.
* The sidecar compares `engineVersion` with its own version, which is `hosts/mac/VERSION` (the package build writes it). If they differ, the sidecar exits with code 65 before it opens anything.
* Other exit codes:
  * 64: a bad launch line.
  * 66: `engine.sqlite` was migrated by a newer engine. The app must not start an older engine on it.
  * 75: another sidecar holds `<dataDir>/engine.lock`.
  * 70: startup failed. This covers the data folder or its file, the API socket path (for example, a file that isn't a socket is in the way), and anything after the socket was open; in that last case health shows `"error"` for half a second first.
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
| `GET /engine/health` | `{"version", "ready", "modelLoaded", "pendingRuns"}` (+ `"error"` when startup failed) |
| `GET /engine/version` | `{"version"}` |
| `POST /engine/partitions/attach` | `{"from", "to"}`: This Mac's rows become the account's, in one transaction; the counts per table |
| `DELETE /engine/partitions/{accountId}` | every row and file of the account: our tables, its runs' DBOS rows (children included), checkpoints and `blobs/<accountId>/`; the counts |
| `POST /api/v1/generate-text-stream` | the web app's `GenerateTextStreamRequest`; NDJSON frames, see below |
| `POST /api/v1/generate-text` | the web app's `GenerateTextRequest`; `{"results": [{"text", "aiVendor", "messageId", "conversationId", "inputTokens", "outputTokens"}]}` |
| `POST /api/v1/generations/cancel?responseMessageId=<id>` | the X-Response-Message-Id or the client `generationId`; `{"cancelled": bool}` |
| `GET /api/v1/runs/{id}/stream?conversationId=&fromSeq=` | the run's frames from `fromSeq` |
| `POST /api/v1/runs/{id}/resume?conversationId=` | the raw reply body; `{"resumed": true}` |
| `GET /api/v1/search?q=&types=&space=&limit=` | the proxy's `SearchResponse`: conversations of `space` (chat by default, or build), memories, and the agent-data notes (`notes`), grouped by item, best first |
| `GET /api/v1/instructions/search?q=` | `{"instructions": [...]}`: the latest version of each, best first, at most 25; a blank `q` lists them all |
| `GET /api/v1/parts/search?q=&scope=&limit=` | `{"parts": [...]}` of `scope` mine (default) or all; shared and library are the cloud's and answer empty |
| `GET /engine/search/status` | the indexer: `{"phase", "pausedBy", "chunks": {"indexed", "total", "byKind"}, "model", "progress", "lastIndexedAt", "lastError"}` |
| `POST /engine/search/pause` | `{"reasons": ["battery" \| "job" \| "user", ...]}`, the whole set; the status |
| `POST /engine/search/reindex` | every row of the store checked against the index; `{"changed", "removed"}` |
| `GET /engine/search/revs?kind=turn\|note` | `{"revs": {"<kind>:<id>": "<rev>"}}`: the agent-data documents held, with the rev Electron sent |
| `POST /engine/search/documents` | `{"kind", "documents": [{"rev", "text", "workspaceId", "vendor", "createdAt", "title"?, "conversationId" + "seq" (turn) \| "path" (note)}]}`; `{"changed", "skipped", "refused"}` |
| `POST /engine/search/keep` | `{"kind", "ids": ["<conversation>:<seq>" \| "<path>"]}`: the others of the kind go; `{"removed"}` |
| `POST /engine/search/query` | `{"q", "kinds"?, "workspaceIds"?, "limit"?}` over the agent-data folder; `{"mode", "hits": [{"kind", "sourceId", "sourceRef", "workspaceId", "vendor", "createdAt", "text", "chunk", "score", "keywordRank", "vectorRank"}]}` |

| `GET POST DELETE /api/v1/memories`, `GET PUT DELETE /api/v1/memories/{id}`, `POST …/move`, `POST …/copy`, `GET …/usage`, `GET …/inference/{runId}` | the proxy's memory routes and shapes (MemoryActivity.kt); refusals with its MemoryMessage codes |
| `GET /api/v1/conversation/learned-facts?conversationId=&messageId=` | `{"status": "pending"}` until the reply is learned from, then `{"status": "done", "facts": [...]}` |

A path no route knows answers 404 `{"code":"ENGINE_ROUTE_UNKNOWN"}`. The routers are listed in `routes/__init__.py`, one module per line.

**Partitions:** both partition routes answer 409 `{"code":"PARTITION_BUSY"}` while any run is pending, because a pending run's input, checkpoints and reply name its partition. The app tells the person to let the runs finish or stop them, then calls again. Attach doesn't move `blobs/local/` yet; attachments sync in phase 4.

**While starting:** until durable runs are up, every `/api/v1` route answers 503 `{"code":"ENGINE_STARTING","retryAfterMs":1000}` with `Retry-After: 1`.

**Turn streams** are `text/plain`. They begin with one space byte, then one JSON frame per line, the proxy's protocol (`StreamChunkNdjson.kt`):

* `run` opens the run: `v` is the run id, `s` the from-seq, `ms` the turn clock.
* `c` content, `cr` content reset, `sr` stop reason, `ac` activity, `tc` tool calls, `ws` web sources, `ga` generated files, `ai` awaiting input.
* `err` an error: `v` text, `c` code, `p` params, `d` detail.
* `done` is terminal: `status` is `ok | error | cancelled`, with `m` and `c` for an error.
* Every frame carries `s`, the run event's seq. A bare space is a keepalive while the run waits on the person.

Headers on a turn stream: `X-Conversation-Id`, `X-Message-Id`, `X-Response-Message-Id`, `X-Ai-Vendor`, and `X-Instruction-Id` / `X-Instruction-Version` when the prompt names an instruction.

**Refusals:** a refusal is JSON `{"code", "params"?}`:

* The turn's own checks are the engine's (`engine/turn_semantics`), the same codes the proxy sends: 400 for a bad request (for example `GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL`), and 403 `CONVERSATION_WRITE_FORBIDDEN` for a conversation that isn't the account's.
* 400 `INVALID_BODY`.
* 404 `ATTACHMENT_NOT_FOUND` for an attachment key outside `<partition>/`, `GENERATION_RUN_NOT_FOUND`, `GENERATION_RUN_NOT_ACTIVE`.

## Host socket routes (Electron serves, the sidecar calls)

**Vendor gateway:** `ANY /vendor/{vendor}/<vendor-relative path>`.

* `vendor` is one of: openai, anthropic, google, xai, mistral, groq, deepseek, cohere, perplexity, together_ai, fireworks_ai, nvidia_nim, voyage, tavily, or `connector:<connectorId>`.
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
| openai | `/v1/chat/completions`; `/v1/responses` (the gpt-5 family runs on the Responses API); `/v1/embeddings`; `/v1/realtime` (WebSocket, voice) |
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

**Coding runner:**

* `POST /coding/jobs` with the job record: `{jobId, runId, nodeId, status, settings, prompt, preferences, lastSeq, createdAt, startedAt, endedAt, errorCode}`, the shape `coding_jobs.job_view` gives the runner today. Answers `{"jobId"}`.
* `GET /coding/jobs/{id}/events?from=<seq>` is SSE. Each message has `id: <seq>` and `event: <kind>`:
  * `event`: `data` is one CLI event, as the runner posts events today.
  * `question`: `data` is the question, as the runner posts it today, with `request_id`.
  * `finish`: `data` is `{"result": {...}}`, as `/finish` takes it today.
  * `fail`: `data` is `{"code", "params"}`.
  * The stream ends after `finish` or `fail`. A 404 means the runner has lost the job, and the sidecar fails the step with `CODING_AGENT_DISCONNECTED`. The sidecar reconnects with `from` after a drop.
* `POST /coding/jobs/{id}/answer` with `{"requestId", "reply", "selections"}`: the person's answer to the open question.
* `POST /coding/jobs/{id}/stop`: the run was stopped, or the step's time limit ran out.
* `GET /coding/jobs/{id}`: the record and its diff.

**MCP host:**

* `GET /mcp/servers` returns `{"servers": [{"id", "name", "tools": [{"name", "description", "inputSchema"}]}]}`, the Mac-run servers with their pinned manifests. A server's tools are offered to agents as `<name>_<tool>`.
* `POST /mcp/servers/{id}/call` with `{"tool", "arguments"}` returns the MCP result, `{"content": [...], "isError", "structuredContent"?}`.

**Keys:** there is no route. The sidecar never asks for a key.

## Storage

One SQLite file, `<dataDir>/engine.sqlite`: WAL, mode 0600, `journal_size_limit` set, the WAL truncated at each sweep. It holds:

* our tables: `runs`, `run_events`, `items`, `coding_jobs`, `vector_collections` and one `vec_*` table per embedding model;
* DBOS's system tables;
* the LangGraph saver's `checkpoints` and `writes`.

Rules:

* Every data table of ours has `account_id`.
* Our schema migrates forward only. A file from a newer engine is refused.
* Attachments and generated files are in `<dataDir>/blobs/`.
* Runs that ended are kept 7 days with their events, then swept with their checkpoints. A parked run stays until it is answered. VACUUM runs weekly while no run is live.
* There is no resume timeout on the Mac.
* DBOS runs with `application_version` = `<engine version>+runs<RUNS_FORMAT>`. DBOS recovers only its own version's runs, so at launch a parked or interrupted run of an earlier engine is handled in one of two ways:
  * With the same runs format, the run is adopted: it keeps its run id and is recovered from its recorded steps.
  * Otherwise it is cancelled with its children, and its stream ends with an error event (`error_type: engine_updated`).
* A reply whose run outlived its stream is finished at launch: every reply still `pending` gets its finalizer again.

Search (`search.py`, I-9 rules 29 to 31):

* One index over the store's Chat and Build messages, instructions (latest version), parts (latest version) and memories (`MEM#` rows), and the agent-data folder's turns and notes, which Electron sends (`/engine/search/documents`) under the partition `agent-data`: searched under every partition of this Mac, never attached, removed or synced with one.
* A row written or deleted through the storage port reaches the indexer (`SqliteStorage.add_listener`; `search.item_changed(account_id, table, pk)` for a write around the port; `search.register_source(table, extractor)` for another table). At start every row is checked against the index.
* Tables `search_docs` and `search_chunks` (both with `account_id`), an FTS5 word index (unicode61, `_` a token character) and an FTS5 trigram index over each chunk's identifiers, both external-content over `search_chunks`; vectors in the vectors port's table for the model. They carry their own version (`engine_meta.search_schema`): derived data, rebuilt from the store.
* A query runs the word index (all words, the last a prefix, bm25), then the trigram index, and cosine over the vectors, fused by reciprocal rank (k = 60). Keyword search works as soon as a document is chunked; the answer says `semantic` once vectors are in.
* Vectors are made in the background one chunk at a time, newest first, and stand still while a run of the sidecar is working, or Electron says the Mac is on battery, a coding job runs or the person paused it. Chunking goes on meanwhile.
* The engine's knowledge search, the memory node's recall and `search_memories` use the index through `ports.search` (`LocalSearchPort`).

Memory (`memory.py`, I-9 rule 32):

* CustomerMemory rows of the storage port: `MEM#` the memories (what the MEMORY node reads), `MEMOP#<ms>#<uuid>` the change log as operations (CREATE, SET_TEXT, SET_PLACEMENTS, DELETE, each with the version after it and its cause), `MEMUSE#` the replies a memory went into, `MEMRUN#` the extraction runs, `MEMMARK#` how much of a conversation was learned from. Deleting a memory removes its rows and history and leaves one DELETE operation, for sync.
* A turn gets memories when the request's `useLearnedPreferences` isn't false, the account's Use in replies is on and the AI-data consent is given (`turn_semantics.turn.memory_gate`); recall goes through `ports.search`.
* After a Chat or Build reply is written (`turn_semantics.turn.turn_finished`), the conversation is learned from with the turn's own model through the gateway, or, for a coding turn, the model of the account's newest answered LLM reply: the first exchange, then every two more, and a turn below that after `MEMORY_FLUSH_DELAY_SEC` (30 s). The prompts are the proxy's (`prompts/`, a test keeps them equal). No key, a failed call or learning switched off: nothing is learned and the reply's learned facts say so (empty).
* Other modules plug in with `register_settings`, `register_consent`, `register_projects` and `register_model_picker`; unset, the switches are on, consent is taken as given, every project exists and the turn's model is used.

Embeddings:

* Granite is read from `<modelsDir>/granite-embedding-small-english-r2/` (its `manifest.json` must name the pinned revision).
* CLS via `sentence_embedding`, cut at 512 tokens, unit length, at batch 1. The int8 model quantizes per batch, so batch 1 keeps a text's vector the same everywhere.
* Chunks come from the engine's one chunker (`graph/chunker.py`, the port of `desktop-app/src/search/chunker.ts`), with ids `<item id>#<n>`.

## Layout

* `config.py`: the launch line. `auth.py`: the token. `identity.py`: X-Identity.
* `db.py`: the file and its migrations. `durability.py`, `events.py`, `cleanup.py`: DBOS, LangGraph, run events and retention on SQLite.
* `coding.py`: the coding binding over the host socket. `storage.py`, `blobs.py`, `vectors.py`, `credentials.py`, `gateway.py`, `mcp.py`: the Mac's ports.
* `bind/`: the binding modules under the names the engine imports (`durable_runtime`, `run_events`, `run_cleanup`, `coding_jobs`).
* `search.py`: the index and its indexer, and `ports.search`; `memory.py`: memories, their change log and learning; `routes/`: the routers beside the turn routes (`routes/memory.py`, `routes/search.py`).
* `api.py`: health and partitions. `turns.py`: `/api/v1` on the engine's turn (`engine/turn_semantics/turn.py`, which the cloud serves at `/turns`), with the Mac's attachment check, run records and restart finalizers. `frames.py`: the relay over the engine's frames. `awake.py`: run activity for the power blocker.
* `bootstrap.py`: wiring. `__main__.py`: the process.
* The Mac tree is `requirements.txt` / `requirements.lock.txt` in this folder. It excludes boto3, pymilvus and the Postgres pool and saver, and is installed with `pip install --no-deps -r requirements.lock.txt`.

## Tests

On macOS, no docker:

```
uv venv --python 3.11 .venv-mac && uv pip install --python .venv-mac/bin/python --no-deps -r hosts/mac/requirements.lock.txt
ENGINE_TEST_MODELS_DIR=<folder with granite-embedding-small-english-r2/> .venv-mac/bin/python -m unittest discover -s hosts/mac/tests -t .
```

The suite runs real sidecar processes against a fake Electron host socket (`tests/harness.py`): DBOS scenarios a–g (crash mid-step, crash while parked, cancel with a child workflow, retention, ten concurrent runs), a graph with an LLM step, a Mac-run MCP tool and a Coding agent step, and Chat turns through the gateway.
