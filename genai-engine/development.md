# Retrieval Server — Development Guide

## Layout: engine, ports, hosts

The engine runs in two places (I-9): in the cloud behind the proxy, and on the Mac as a sidecar. The folder is `genai-engine/` at the repo root (UA-659); the Fly app, its image and env names stay `retrieval-server`. The cloud image builds from the repo root, because it installs `encoding-library/` from there: `docker build -t <name> -f genai-engine/Dockerfile .`, and on Fly `flyctl deploy --config genai-engine/fly.toml` from the root. The root `.dockerignore` names what the build may copy.

- `engine/` — graph runtime, nodes, LLM factory, tools, streaming, activity, turn setup (`turn_setup.py`), durable workflows (`runs.py`). A source root: its modules keep their own top-level names (`graph`, `streaming`, `runs`, ...), so log lines, pickled step outputs and checkpoints are what they were. `engine.<name>` imports are refused.
- `ports/` — the few places the engine touches the world. Object ports (`storage`, `blobs`, `vectors`, `credentials`, `gateway`, `mcp`, `sync`, `clock`) are Protocols a host installs with `ports.install()`; with none installed the engine's own cloud path runs, unchanged. `ports/cloud/` wraps that path as explicit implementations. Durability and coding are binding modules the engine imports by name (`durable_runtime`, `run_events`, `run_cleanup`, `coding_jobs`); each host puts its own on the path.
- `hosts/cloud/` — the FastAPI app as deployed (`app.py`, `routes/`) and the Postgres bindings. A source root too; the Dockerfile copies `engine/` and `hosts/cloud/` flat into `/app`, so the image is laid out as before the split (`tests/test_layout.py` checks every imported module is copied).
- `hosts/mac/` — the sidecar (`python -m hosts.mac`); `hosts/mac/README.md` is the contract with Electron. How the Mac app runs it (the sockets and the token, the engine package, the supervisor, running the sidecar from this tree in development, the hidden live check) is in `desktop-app/README.md`, section "Engine".

Boto3, botocore, pymilvus, psycopg-pool and the Postgres saver are imported on first use only (`ports/cloud/lazy.py`), so the Mac tree leaves them out; `tests/test_layout.py` imports every engine module with them blocked. Tests run against the cloud host: `tests/__init__.py` puts both source roots on the path.

## Python version

The cloud image runs the series in the repository's `.python-version` (3.12): its base (`Dockerfile`, pinned by digest), `requirements.lock.txt` (its header has the compile command) and the workflows (`python-version-file: .python-version`). The Mac's engine still runs 3.11 (`hosts/mac/requirements.lock.txt`, `desktop-app/scripts/engine/build.js`), so the code here must run on both. `python3 tools/ci/check-python-version.py .` fails on any other pin.

## The encoding library

The cloud image installs `encoding_library` from this repository's `encoding-library/`, never from an index: `requirements.txt` names the folder with the extras the engine needs (`../encoding-library[legacy,zilliz,prometheus]`), the lock holds their third-party packages, and the image builds and installs the folder with `--no-index`. So a push that changes `encoding-library/**` deploys the engine. The Mac app's package build copies the same folder in (`desktop-app/scripts/engine/build.js`).

The library's chunker counts tokens with tiktoken's `gpt2`, which tiktoken would download on first use. The image holds the files of `encoding-library/tiktoken_cache/` in `/opt/tiktoken_cache`, and its build loads them once without a network. `RAG_TIKTOKEN_CACHE_DIR` names that folder once the engine runs the library's core.

A venv for the cloud suite: `pip install --require-hashes --no-deps -r requirements.lock.txt`, then `pip install --no-deps -e ../encoding-library`, whose source it then runs as you edit it.

## The unified index (search, the tools, memory recall)

`ports/cloud/rag.py` asks the one hybrid search of encoding-library: Postgres for the words, each customer's own cluster
for the vectors, DynamoDB for what an item is now. The Lambdas write it (encoding-server); the engine only reads.
encoding-library's README has the search itself, its settings and its `rag_*` metrics.

Both stages name every use (`fly.toml`, `fly.production.toml`; `tests/test_deploys_agree.py` holds them to it). They count only
while `RAG_INDEX_FED` is `on`: the live proxy sends the index what people save. No file sets that. `deploy/index_switch.py`, which
the proxy workflows run around the proxy's deploy, does. It switches a stage over by itself once the steps of
`encoding-server/postgres/README.md` are done, the proxy first and the engine after it, and it takes the engine back before a
proxy that stops feeding the index. It then also sets `RAG_INDEX_BEHIND`, a secret that the engine does not read: while it is
there, the deploy does not switch the engine to the index again. A process without these settings, a local one for example, builds and imports nothing of it.

**The emergency brake** is `RAG_SEARCH_USES = ""` in the stage's file and a deploy: every use is then answered as it was before
the unified index.

What was last saved before the index took its text has a vector and no words there. In an account with an embedding key and a
vector database it is found by its meaning, under every use; its words alone do not find it.

| Env var | Default | Meaning |
|---|---|---|
| `RAG_SEARCH_USES` | none | What it answers: any of `search` (`POST /search`), `tool` (`search_knowledge_base`, `search_memories`), `recall` (the MEMORY node). |
| `RAG_INDEX_FED` | none | `on` while the live proxy feeds the index. A Fly secret that only the deploy sets and removes. Without it the uses above are answered as before, and the log says `rag_not_fed`. |
| `RAG_COMPARE_USES` | none | What is answered as before and compared with it: the same names. |
| `RAG_TEXT_INDEX`, `RAG_VECTORS`, `RAG_RECORDS` | none | `postgres`, `zilliz`, `dynamo`. |
| `RAG_POSTGRES_DSN` | none | The address of the text index. A secret. Its role may only read: `rag_reader`, in encoding-library's README. A server elsewhere needs `sslmode=verify-full`. On Supabase it must be the transaction pooler, port 6543: another port is refused at the start with `DATABASE_TRANSACTION_POOLER_REQUIRED` (see [the connection budget](#rag-connections)). |
| `RAG_POSTGRES_SSL_ROOT_CERT` | none | The PEM of the CA that signed the server's certificate, unless the DSN has an `sslrootcert`. |
| `RAG_POSTGRES_MAX_CONNECTIONS` | 4 | How many connections the searches of a process may open. The comparison has `RAG_COMPARE_PARALLEL` more of its own. |
| `RAG_FLOORS` | none | The least similarity by use: `search:0.5,recall:0.6`. |
| `RAG_COMPARE_SECONDS` | 5 | How long a comparison may take. |
| `RAG_COMPARE_PARALLEL` | 2 | How many run at a time, on as many connections of their own. One more is left out. |

A use that is named is answered as before until the index is ready: built from these settings, and its text table has
answered. What is in the way is logged as `rag_not_ready` with a code when the server starts, and counted in
`rag_not_ready_total`: `text_table_missing` until the table is made (`ensure_schema()`), `ConfigError` or a
`DATABASE_...` code for a setting. A setting is read again at the next start only. A database that is away, or without
the table, is asked again every minute, and so is one that this stage's Lambdas never signed in to (`index_of_another_stage`: the
address of the wrong stage). `rag_ready` says when the uses were switched over. From then on a store that
fails is an error of the search, never an empty answer.

A customer without an embedding key or a cluster of their own is answered by words: `mode` is `keyword_only`. So is one whose key,
model or cluster setting cannot be read (`rag_target_unreadable_total`); when the words find nothing either, that is an
error. Items that others shared are found by their words only: no customer's cluster is ever asked another's question.

<a id="rag-connections"></a>
**Connections.** The durable runs use 7 connections per machine (`DBOS_POOL_SIZE` 4, `CHECKPOINTER_POOL_MAX` 3) of the
session pooler, 14 with two machines, and it has 15. One is left, so the text index goes over the transaction pooler,
where a connection takes a place in the database only while a statement runs:

| | per machine | two machines | over |
|---|---|---|---|
| durable runs, checkpoints | 4 + 3 = 7 | 14 | session pooler (5432), 15 places |
| searches, comparisons | 4 + 2 = 6 | 12 | transaction pooler (6543), 200 clients, 15 places of its own for the role `rag_reader` |

Give the text index its own role: Supabase counts places by role and database. Its statements need no session: nothing
is prepared, and every setting is made inside the transaction it is for.

**To compare, with the brake on:** name the uses in `RAG_COMPARE_USES`; one that `RAG_SEARCH_USES` names too is not compared.
A comparison runs beside the answer, embeds nothing, and counts:

| Metric | Labels | Says |
|---|---|---|
| `rag_compare_hits_total` | `policy` (the use), `result` | results in both (`kept`), only in today's because of the floor (`below_floor`) or for another reason (`lost`), only in the new one (`added`) |
| `rag_compare_first_total` | `policy`, `result` | the same of today's first result |
| `rag_compare_total` | `policy`, `result`, `code` | comparisons that ended (`ok`), took too long (`late`), were left out (`skipped`) or failed |

## Observability: metrics & logging

Metric naming, allowed dimensions and the canonical metric list are pinned in the repo-wide conventions doc — see the "Observability" section of `genai-proxy-server/development.md`. This page covers how to emit them from this service.

Use the shared util from `encoding_library.observability` — decorator for the ok/error/duration triple, imperative calls for values produced inside the operation:

```python
from encoding_library.observability import track, count, observe

@track("vector_retrieval", source="retrieve")   # -> vector_retrieval_total + vector_retrieval_duration_seconds
async def _retrieval_impl(...): ...

count("vector_store_chunks_total", len(chunks), data_type="NOTE")
observe("llm_request_duration_seconds", elapsed, vendor=provider)
```

Setup is already done once in `app.py` — `configure_observability(service="retrieval-server", backend="prometheus")` + `setup_logging(...)` — do not repeat it in modules. The Prometheus registry is exposed at `/metrics` (prometheus-fastapi-instrumentator) and scraped by Fly's org Prometheus via the `[metrics]` block in `fly.toml`.

**Swallowed failures must still count.** When an operation degrades instead of raising (graph nodes returning empty results), put `@track` on a raising inner function and catch around the call — a metric that can never record `status=error` is useless for alarming. See `graph/nodes/retrieval.py` / `graph/nodes/web_search.py` for the pattern. Existing degradation counters: `memory_load_failure_total`, `memory_recall_failure_total`, `graph_stale_serve_total`, `stream_zero_tokens_total`, `stream_error_total`, `vector_db_not_configured_total`.

**Logging**: emit structured context via `extra={...}` (rendered as JSON fields), not f-string interpolation, for anything a dashboard or Logs Insights query might filter on. Never rely on log-message wording for alarms — that's what the counters are for.

**Request id**: the middleware in `app.py` adopts the proxy's `X-Request-Id` (or mints one) and binds it to the logging contextvar, so every log line of a request carries `request_id` automatically — nothing to do per-module.

**Production logs problems only — and never user content.** Two layers, both keyed off `APP_ENV` (`production` in `fly.production.toml`; the dev Fly app and local machines are development). (1) Level: `app.py` sets WARNING+ in production, INFO in development; an explicit `LOG_LEVEL` env var overrides. (2) Content gate: lines carrying user content — prompts, system prompts/instructions, LLM responses, memories, queries — are gated by `content_logging.py`: wrap whole-line dumps in `if LOG_USER_CONTENT:` and single content fields in `redact(value, limit)`. The gate is independent of level, so content stays out of production logs even under a temporary `LOG_LEVEL=INFO`. When adding a log line, ask: could this contain something a user typed or the model generated for them? If yes, gate it — and never log emails or names at any level. Repo-wide policy: `genai-proxy-server/development.md` → "Logging policy".

## Nothing blocks the event loop

One loop writes every reply of a server, so a blocking call inside an `async def` stops them all for as long as it waits.

- Our own tables, KMS and S3: `await asyncio.to_thread(fn, ...)`.
- A customer's vector DB or an embedding vendor: `await off_loop.search(customer_id, seconds, fn, ...)` (`engine/graph/off_loop.py`). It has a pool of its own (16 threads, at most 4 per customer) and a time limit: 8 s for the memory step's recall, 20 s for the `search_memories` and `search_knowledge_base` tools and for `POST /search`, 50 s for the Mac's vectors (`/vectors/upsert`, `/vectors/delete`), 120 s for the `similarity` tool. The routes then answer 504. Out of time counts as a failed search (`memory_recall_failure_total`, `vector_retrieval_total{status="error"}`), and the reply goes on without it. A thread can't be stopped, so wrap the Milvus client in `off_loop.limited(client)` (each call then has the time that is left; without that Milvus waits without end) and call `off_loop.check()` before a vendor's call: a search whose reply is gone ends there. `create_embeddings` gives the vendor the time that is left. The library repeats a failed call: `vector_db_endpoints.install()` gives each of its tries only the time that is left, and none after it.
- The name of a host that a customer or a model chose: `await safe_client.beside_the_loop(check, url, customer_id=...)`, 10 s, then refused (`UNSAFE_REQUEST_HOST_UNRESOLVED`). At most 2 of its 8 threads per customer; a name that no thread was free for is `UNSAFE_REQUEST_LOOKUPS_BUSY`.

`tests/test_off_loop.py` reads the source (`tests/blocking_calls.py`) and fails on a new blocking call in an `async def`, however many functions lie between.

## Per-message lookup pool (multi-model turns)

A turn with N selected models is N independent graph runs of the same user message, each free to call `web_search`. `graph/lookup_pool.py` makes them fetch once: the proxy sends the user message id as `turn_id` on `/retrieve` and `/runs` (null on regenerate and for internal generations), the executor keys the pool by `(turn_id, tool)`, and a run's **first** call to a `shareable` tool is served from the results its siblings already fetched — or are fetching, the waiter blocks on the in-flight call — instead of running. Later calls from that run execute normally and join the pool ("refine and retry" still works), and an identical query is never fetched twice within a turn by any run. Only results that carry sources are shared; a failed or empty lookup makes the waiter fall back to its own call.

- Opt a tool in with `shareable = True` on the `GraphTool` (today: `web_search`). It must be a pure lookup — result determined by its arguments, no side effects.
- The run identity inside the pool is the scratch `fs_namespace`, so subagents count as their parent's run.
- The per-run search budget (`max_web_searches`, hard cap) is unchanged and still counts a pooled call as issued — the pool only ever removes provider calls, never adds any.
- State is in-process (`BoundedCache`, 10-minute TTL); with more than one retrieval machine, siblings landing on different machines simply search as before.
- Metrics: `lookup_pool_total{tool,status}` (outcomes above), `lookup_pool_wait_duration_seconds{tool}`, and `web_search_total` now counts only calls that reached Tavily. Backend Services dashboard → "Web search, tools, streaming, voice" row: *Web search*, *Web search pool*, *Searches avoided 24h*.

## Token usage: every bucket a vendor reports

`graph/token_usage.py` is the one place an LLM call's usage is read. `usage_of(reply)` takes LangChain's `usage_metadata` (streamed and non-streamed replies both carry it) and, when a non-streamed reply kept the vendor's own usage object in `response_metadata` (OpenAI-compatible `token_usage`, Anthropic `usage`), adds what LangChain leaves out. `from_vendor_usage(raw)` reads a vendor's own object directly (the voice adapters use it). Both give:

- fixed buckets `input_tokens`, `output_tokens`, `total_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `reasoning_tokens`, `audio_input_tokens`, `audio_output_tokens` (cache, reasoning and audio are parts of input or output, never added to them);
- `extra`: every other integer count, under the vendor's own field name (`accepted_prediction_tokens`, `num_sources_used`, `web_search_requests`); Anthropic's cache writes by lifetime as `cache_5m` / `cache_1h`, Gemini's `toolUsePromptTokenCount` as `tool_use_prompt_tokens` and its non-text, non-audio modalities as `<modality>_input_tokens` / `<modality>_output_tokens`. Counts that restate a bucket (`text_tokens`, `prompt_cache_miss_tokens`) and non-integers (Groq timings, LiteLLM's cost) are left out. Names match `^[A-Za-z][A-Za-z0-9_]{0,63}$`, at most 32 per call.

`add_usage` sums two usage dicts (and `extra` name by name); `graph.state._merge_usage`, `merge_by_model`, the tool executor and the stream all use it. The proxy rolls `audio_*` and each `extra` name up per customer (see "CustomerAIUsage items" in `genai-proxy-server/development.md`). A new vendor bucket needs no code change; a new bucket that belongs in a fixed column does (`tests/test_token_usage.py` holds one recorded payload per vendor and modality).

## Activity log (the thinking panel's data)

Every turn streams an activity log next to its content: `{"activity": <event>}` from `stream_events_dicts`, relayed by the proxy as the `{"t":"ac","v":<event>}` NDJSON frame and persisted, in stream order, as `Message.activityJson`. The response card's thinking panel (component library `ActivityPanel`, iOS `ActivityViews.swift`) renders nothing else.

- **One module.** `activity/` is the only code that knows the wire shape: `schema.py` (contract v2, builders, `validate`), `recorder.py` (LangGraph `astream_events` → events; one `ActivityRecorder` per turn, `pause`/`resume` around human-input waits on `/runs`), `facts.py` (`report_call`, a LangGraph custom event a node sends when one tool call finishes), `legacy.py` (v1 `thinkingStepsJson` → v2, used by the one-off history migration).
- **Nodes record facts, never wording.** The tool executor puts each call's id, order, budget mode (`run` / `note` / `skip` / `exhausted`), duration, result count, result excerpt and numbered sources (with `favicon` and `published_date`) on its trace entry, plus `budget: {used, max}`; LLM nodes keep their prompt and response excerpts. Titles, phases and beats are decided by the clients' reducers.
- **Events:** `turn.start`, `step.start`, `step.progress` (a streaming llm step's first text), `step.call` (one tool call finished), `step.end` (kind `memory` / `llm` / `tools` / `input`), `turn.end` (with `cited`, the source indices the final answer cites). `at` is milliseconds since the turn started; clients order by array position.
- **The fixtures are the contract.** `tests/activity_scenarios.py` scripts turns as LangGraph events on a fake clock; `tests/fixtures/activity/*.json` are the logs the recorder writes from them. The component library and the iOS test bundle keep byte-identical copies and test their reducers against them. A deliberate contract change: `REGENERATE_ACTIVITY_FIXTURES=1 .venv/bin/python -m unittest tests.test_activity_recorder`, then copy the files to both clients.
- **Privacy:** memory texts, developer excerpts and subagent traces in the log belong to the turn's author; the proxy strips them for every other viewer (`MemoryRedaction.kt`).
- **Tool schemas** ask for a required `purpose` (one sentence for the user: what the call should establish). The tools ignore it and the lookup pool leaves it out of its dedupe key.

## Third-party calls: retry with exponential backoff

Every outbound call to a third-party API MUST go through `encoding_library.utils.retry` (`@retry`, `retry_call`, or a `RetryingProxy`-wrapped client). Each retry emits `retry_attempt_total{operation}`; giving up emits `retry_exhausted_total{operation}`.

- **Milvus/Zilliz**: `get_milvus_client()` already returns a retry-wrapped client — use it, never construct `MilvusClient` directly.
- **The vector store in tests** is `tests/fake_zilliz.py`. `tests/test_vector_store_contract.py` runs the same tests on it and on a real Milvus 2.6 in a container (`tests/real_milvus.py`; skipped without Docker, `RAG_TEST_MILVUS_URI` names a running server instead). A deploy tests with the stand-in only, so run them before a push that changes what the engine asks of Milvus: `RAG_TEST_MILVUS_REQUIRED=true .venv/bin/python -m unittest tests.test_vector_store_contract` (about two minutes; it fails, not skips, when there is no Milvus). Something new the engine relies on goes into those tests first, then into the stand-in.
- **A row's id** in the shared collections comes from `row_id` (`ports/cloud/vectors.py`, the library's `utils/vector_db.py`) and nowhere else.
- **Embeddings**: `create_embeddings()` retries internally, never on a refused key or exhausted credits (`EmbeddingKeyRejected`).
- **HTTP calls**: pass `retry_if=is_transient_http_error` so only connection errors, 429 and 5xx retry — a 401/404 must fail fast. Call `raise_for_status()` *inside* the retried function, or 429/5xx responses won't trigger a retry.
- **LLM chat calls are the exception**: they retry inside the vendor SDKs (`max_retries` in `graph/llm_factory.py`), not through this util — re-issuing a generation from our layer can double-bill when the original request actually succeeded server-side. Same for key validation (SDK-level; auth errors must not retry).
- **boto3 (DynamoDB/S3/KMS)** has its own built-in backoff — don't double-wrap.
- **Voice realtime websockets** are stateful sessions; reconnection is session logic, deliberately not covered by this util.

## Image attachments: any type, any size

Uploads are unrestricted: the proxy accepts any image type (blank, non-image or SVG declarations are stored as `application/octet-stream`) and any size. The retrieval server makes the bytes acceptable to the LLM vendor at call time. `graph/s3_images.image_data_url(s3_key, limits)` reads the S3 object and runs `graph/image_normalize.normalize_image` (pure, no S3), returning the `data:<media type>;base64,…` URL every request sending that image shares. The original S3 object is never modified.

- **Sniffed, never trusted.** The format comes from the bytes (Pillow + `pi-heif` for HEIC/HEIF). Only common formats are opened at all: JPEG (incl. MPO), PNG, GIF, WebP, HEIF/HEIC, AVIF, TIFF, BMP, PSD (merged composite), JPEG 2000, TGA, PPM, QOI. Pillow's other decoders (ICO/ICNS decode inside `open()`, FITS/BLP decode in Python loops, EPS runs Ghostscript) are refused, with the format named and an "export it as PNG or JPEG" hint. The data URL always carries the media type of the bytes actually sent.
- **Limits are per request.** Every image in a request (current turn, replayed history, Claude tool results) shares the vendor's request limit. `llm_node.request_image_limits` counts them, and `image_normalize.limits_for_request(provider, count)` gives each an even share, rounded down to a tier (5, 4, 3, 2.5, 2, 1.5, 1, ¾, ½ MiB of base64) so the share only changes at a few counts as a thread grows. Image budgets per request: Anthropic 24 MiB (32 MB limit), OpenAI 40 MiB, Gemini and unknown/LiteLLM vendors 15 MiB, Groq 3 MiB (4 MB). Edges: 8000 px; 2000 px once a request has more than 20 images (Anthropic's rule, applied to every provider since Claude is also reachable through routers); 5760 px for Groq (33 MP). A request carries at most `max_images_for_request` images: the vendor's count limit (Anthropic 100, Groq 5) and no more than fit its budget at the smallest tier (Anthropic 48, OpenAI 80, Gemini/others 30). Beyond that the **oldest history attachments** are replaced by a text note, in blocks of a quarter of the cap, so the replayed history (and the vendor's prompt cache over it) only changes every few image turns. Current-turn and tool-result images are always sent.
- **Passthrough** (bytes untouched): the vendor documents the format (`passthrough_formats_for`: Anthropic/OpenAI JPEG/PNG/GIF/WebP, Gemini JPEG/PNG/WebP, everyone else incl. xAI JPEG/PNG), the base64 fits the per-image budget, edges fit, no EXIF rotation, not animated. Decided from the header, plus a cheap integrity check (PNG chunk CRCs through IEND, JPEG decoded at 1/8 scale, GIF trailer). A file that fails the check isn't refused; it takes the conversion path, whose full decode is lenient (a bad ancillary-chunk CRC or a missing IEND still converts) and reports real truncation readably, instead of a broken file breaking every later turn at the vendor.
- **Otherwise: lossless PNG** (accepted by every vendor). The first frame is decoded, EXIF orientation applied, and the mode normalized to 8-bit L/RGB/RGBA. 16-bit/32-bit greyscale maps by the smallest standard depth (8/10/12/14/16 bits) holding its maximum, so 12-bit camera/medical data in a 16-bit container isn't black; float greyscale as 0..1. The ICC profile is kept when it matches the colour space; EXIF (incl. GPS) is dropped. If it is over budget, it is downscaled (LANCZOS) and re-encoded losslessly; a 6×6 tile-mosaic size estimate picks the size, so a typical photo needs one full encode. Downscaling stops at the size Claude's standard tier works at (1568 px long edge / ~1.2 MP). Only if lossless can't fit there does it fall back to **JPEG at a 1568 px long edge, q90→50**, then smaller (alpha flattened onto white). In practice that happens with roughly 20+ images in one request.
- **Camera RAW** (DNG incl. phone ProRAW/Expert RAW, CR2/CR3, NEF, ARW, RAF, ORF, RW2, PEF, X3F, … — whatever LibRaw reads) is recognized by its structure (`camera_raw_kind`). That means a RAW format's signature (CR3, RAF, ORF, RW2, X3F, MRW, CRW, Phase One/Leaf IIQ — also TIFF-wrapped), or a TIFF whose first IFD only a RAW has: a DNG version tag, a CR2 header, colour-filter-array or linear-raw photometric, a camera maker's compression, or SubIFDs under a preview IFD or an IFD with no image of its own (Samsung SRW). Bytes nothing recognizes also go to LibRaw when they are declared with a RAW media type. Nothing else does: LibRaw also "reads" headerless sensor dumps identified by file size alone, i.e. any file of such a size, and demosaics plain 16-bit TIFFs as if they were Bayer data.
  - `graph/raw_decode.py` renders it **in a child process**, which reads the file from a temporary file on disk. LibRaw is a large C++ parser with a history of memory-safety bugs, so a crash, runaway allocation, hang or exploited parser bug costs the child, not the shared server:
    - when the server runs as root (as in its container), the child runs as `nobody` (`IMAGE_RAW_UID`), so it can't read the server's environment through `/proc` or signal the server. Its own temporary file is handed to `nobody` only while it runs; every other request's file stays the server's, and the disk cache directory is `0700`;
    - it runs in its own session, with `python -I` and `OMP_NUM_THREADS=1`, under a wall-clock timeout that kills the whole session. The server reads at most one image's worth of its output;
    - it caps its own address space (decode budget + 256 MiB), CPU time and core dumps, sets no-new-privs and `oom_score_adj=1000`;
    - before LibRaw parses a byte, it locks itself down with limits it can't lift: no new processes or threads, and a seccomp filter that refuses sockets (no network, not even the server's own port), exec, ptrace and every file system change (opening for write, creating, renaming, linking, deleting, chmod/chown). It fails closed if the filter can't be installed. Reading world-readable files is all that is left.
  - It renders, in order:
    - the **camera's embedded preview**, when its long edge is at least 1568 px. That is the camera's own rendering (white balance, tone curve, picture style), and it is what galleries show for RAW files. It is decoded at 1/2–1/8 scale when large and oriented once (the preview's own EXIF orientation, else LibRaw's flip — unless camera software already turned its pixels upright, as Nikon Transfer does; a DNG's previews are always turned, since they may be cropped). A bitmap preview whose orientation can't be told (LibRaw turns some itself) loses to the demosaic. A preview that can't be decoded counts as none;
    - otherwise a **LibRaw demosaic** of the sensor data (camera white balance, sRGB, 8-bit, half size when that still covers 1568 px), if its estimated memory fits the decode budget. Bayer data is costed at 6 B per sensor pixel at half size and 14 at full size. Non-Bayer data (linear DNG such as ProRAW/Expert RAW, Canon sRAW, Foveon) is costed at 28, since half size doesn't shrink it. rawpy can't tell the two apart before unpacking the sensor data, so the unpack itself is held to the decode budget;
    - otherwise any preview at least 128 px long: when the demosaic is over budget, or LibRaw can't decode the sensor data (e.g. a truncated file). The preview is read before the demosaic is tried, because a failed demosaic leaves LibRaw's handle unusable.
  - The upright RGB result (≤ 3200 px) then goes through the normal lossless-PNG path. `IMAGE_RAW_RENDER=demosaic` always renders the sensor data instead of the preview.
  - Camera RAW objects larger than `IMAGE_MAX_SOURCE_BYTES` are common: 50 MP phone DNGs are ~100–150 MB, and uncompressed or medium-format RAWs ~120–300 MB. Above `IMAGE_MAX_SOURCE_BYTES`, the first 256 KiB of an object is read to recognize a camera RAW by its structure (plus a ranged read of the first TIFF IFD when it lies further in, as in dnglab's DNGs; a RAW media type alone isn't enough). A RAW up to `IMAGE_MAX_RAW_SOURCE_BYTES` is then streamed from S3 straight to the temporary file, never into memory; anything else is refused.
  - LibRaw's verdict on a file (unreadable, or too large to render) is remembered per S3 key for 6 hours, whatever the request's limits, so a large RAW isn't downloaded again each time a conversation's per-image limits change. Remembered failures are kept apart from the result LRU, so other conversations' images don't push them out.
  - Measured on one core (child CPU time / child peak RSS): a 21 MP CR2 0.2 s / 84 MB (preview), a 12 MP NEF 0.5 s / 141 MB (preview), an X3F 0.7 s / 131 MB (demosaic), a 60 MP Bayer DNG without a preview 1.7 s / 365 MB, and a 293 MB 48 MP linear DNG 0.2 s / 43 MB (its preview: unpacking it would exceed the budget).
- **Unusable files fail the turn with a readable message.** These are `ImageNormalizationError` (a `ValueError`) and its subclasses `UnsupportedImageError` (SVG, PDF, unreadable camera RAW, video, unsupported formats, corrupt/truncated), `ImageTooLargeError`, and `ImageTemporarilyUnavailableError` (S3 unreachable, local disk full; never remembered). Streaming: `streaming.user_facing_llm_error` passes the message through verbatim as `error_type: "attachment_error"`. Non-streaming `/retrieve` returns 422 `{"detail": {"error_type": "attachment_error", "message": ...}}`, which the proxy returns as the response text. In history replay (`strict=False`) a failed image degrades to `[attached image unavailable]`.
- **Resource guards** (one process, 1 GB RAM, one shared CPU serves everyone):
  - Before decoding, the memory a decode → resize → encode will need is estimated from the header: decoded pixels × a measured per-format cost (PNG/TIFF/PSD 6 B/px, JPEG 7.5 of its drafted size, WebP 17, JPEG 2000 20; ×2 with alpha or >8-bit samples). HEIF and AVIF costs come from the file's bit depth and chroma subsampling (HEIF: 7.2 for 8-bit 4:2:0 up to 15.2 for 10-bit 4:4:4; unknown layouts get the worst case). Anything over `IMAGE_MAX_DECODE_BYTES` is refused. This admits a 48 MP iPhone HEIC (8-bit 4:2:0) and refuses a 48 MP 10-bit 4:2:2 camera HEIF. The limit for WebP is ~22 MP, and for 8-bit 4:2:0 AVIF ~41 MP.
  - Baseline JPEGs up to 256 MP decode at 1/2–1/8 scale via `draft()`, and JPEG 2000 via OpenJPEG's reduce (stepping down for codestreams with fewer resolution levels). Progressive JPEGs, and sequential ones whose scans aren't interleaved (detected by walking the markers up to the first scan), keep a full coefficient buffer: 3 B/px at 4:2:0 up to 6 at 4:4:4, read from the header. That buffer is sized against the same budget, and `JPEGMEM` (matched to the budget) is the backstop.
  - The source size is checked from S3 `ContentLength` before the body is read. Over the limit, only a peek at the start is read (camera RAWs, see above).
  - Fetch + normalize run on one dedicated worker thread (not asyncio's default executor), so one source is resident and decoding at a time.
  - Results are cached by `(s3_key, ImageLimits)` in the shared attachment cache (`graph/attachment_cache.py`, `ATTACHMENT_CACHE_BYTES`) over a local-disk tier (`IMAGE_DISK_CACHE_BYTES` in `IMAGE_DISK_CACHE_DIR`). Without the disk tier, several image-heavy conversations taking turns defeat the LRU, because each replay walks its images in order. Failures are remembered for 10 minutes, then retried, since they may have been transient.
  - **Prepared once per turn, not once per vendor.** A turn sent to several vendors runs one graph per vendor, all asking for the same images within a second. Concurrent requests for one key share a single preparation (single flight), and every caller gets the same data-URL string. A passthrough result (the uploaded bytes) is also kept under the image alone, on disk as well, and served to every vendor whose limits it fits (`image_normalize.fits_limits`: format, size, edge), so the usual ≤ 3 MiB PNG from the clients is fetched and encoded once for all of them. The per-vendor request bodies are the only copies left; see `graph/allocator.py` for why those are released explicitly.
  - PDFs (`graph/pdf_input.py`) go through the same cache: the raw base64 (Anthropic, Gemini), the data URL (OpenAI), the rendered pages and the extracted text are each prepared once per file and expire after 5 idle minutes, since history turns don't re-send documents. Rendered pages are images of the request: each gets a share of the vendor's budget counted with the turn's other images (`limits_for_request(provider, images + pages)`).

| Env var | Default | Meaning |
|---|---|---|
| `IMAGE_MAX_BASE64_BYTES` | 5 MiB | Per-image cap on the **base64** string (Anthropic's 5 MB limit on Bedrock/Vertex is measured on base64). Per-request shares are tiers at or below it. |
| `IMAGE_MAX_EDGE_PX` | 8000 | Anthropic's max dimension. |
| `IMAGE_MAX_DECODE_BYTES` | 370,000,000 | Decompression-bomb / OOM guard: estimated peak bytes for one conversion. |
| `IMAGE_MAX_SOURCE_BYTES` | 100 MiB | Operational OOM guard, not a product limit. Covers 200 MP JPEGs (~25–60 MB) and 48 MP PNGs (~75 MB). |
| `IMAGE_MAX_RAW_SOURCE_BYTES` | 400 MiB | Camera RAW objects over `IMAGE_MAX_SOURCE_BYTES` are streamed to disk for the RAW child, up to this size. |
| `ATTACHMENT_CACHE_BYTES` | 64 MiB | In-memory cache of prepared attachments: image data URLs and PDF forms (base64 bytes; one string shared by several keys counts once). |
| `IMAGE_DISK_CACHE_BYTES` | 512 MiB | Local-disk normalized-image cache (0 disables). |
| `IMAGE_DISK_CACHE_DIR` | `$TMPDIR/attachment-images` | Where the disk cache lives. |
| `IMAGE_RAW_RENDER` | `preview` | Camera RAW: `preview` (the camera's embedded rendering when ≥ 1568 px, else demosaic) or `demosaic` (always render the sensor data). |
| `IMAGE_RAW_TIMEOUT_S` / `IMAGE_RAW_CPU_SECONDS` | 90 / 60 | Camera RAW child: wall-clock timeout / CPU-time cap. |
| `IMAGE_RAW_UID` | 65534 | The uid/gid the camera RAW child runs as when the server runs as root (`nobody`). `0` keeps root, e.g. in a dev container whose interpreter `nobody` can't reach. Never use `0` in production. |

Measured on one core (`taskset -c 0`, synthetic photo-like fixtures; output for a single image to Claude unless noted):

| Input | Wall time | Peak RSS growth | Output |
|---|---|---|---|
| 12 MP HEIC | 1.4 s | +93 MB | 2005×1504 lossless PNG |
| 12 MP HEIC, 10 images in the request | 1.0 s | +92 MB | 1275×956 lossless PNG (1.8 MiB) |
| 12 MP HEIC, 20+ images | 1.2 s | +93 MB | 1568×1176 JPEG (0.25 MiB) |
| 48 MP HEIC | 2.8 s | +335 MB | 2123×1592 lossless PNG |
| 48 MP JPEG / 200 MP JPEG | 1.0 / 1.2 s | +85 MB | ~2000 px lossless PNG |
| 48 MP CMYK JPEG | 1.3 s | +93 MB | |
| 48 MP progressive JPEG (4:2:0 / 4:4:4) | 1.3 / 1.6 s | +188 / +327 MB | |
| 48 MP 10-bit HEIC (4:2:0) | 4.3 s | +362 MB | |
| 48 MP JPEG 2000 | 2.4 s | +241 MB | |
| 48 MP PNG (77 MB) | 2.3 s | +249 MB | |
| 24 MP RGBA PNG | 2.1 s | +229 MB | |
| 48 MP WebP / AVIF, 10-bit 4:2:2 or 4:4:4 HEIF | — | +4–6 MB | refused: over the decode budget |

In-budget JPEG/PNG pass through in under 30 ms (integrity check included).

The HEIC test fixtures are committed; `tests/fixtures/make_heic_fixtures.py` regenerates them (it needs the full pillow-heif encoder, not a runtime dependency).

## Pricing: the bundled LiteLLM price map

The engine prices from the map bundled with the pinned `litellm` (I-9 rule 15). `LITELLM_LOCAL_MODEL_COST_MAP=True` is set in the Dockerfile and by `price_map.py`, which `app.py` imports before anything that imports litellm; without it, importing litellm fetches the map from GitHub (about 2 s per cold start, and a network call at launch on the Mac). `price_map.assert_local()` runs at start-up and refuses to boot when litellm loaded, or tried to load, a remote map. `/health` reports the map in use (`price_map: {source, litellm, revision}`), so the map's version sits next to the release. A model missing from the bundled map prices as null, never as a guess. A newer price map arrives with a litellm bump in `requirements.lock.txt`. `POST /models/metadata` still reads the live map at request time (cached 6 h, the bundled map as fallback); that is a request, not start-up.

## Customer-defined tools

A customer's tool is a stored RECORD, not code, so adding one costs a row rather
than a deploy. `graph/tools_runtime.tools_for` is the single seam that resolves
a request's enabled names to tools: built-ins first, then the customer's own.
A built-in always wins a name collision, so nobody can redefine `web_search`.

| Provider | A record is | Interpreter |
|---|---|---|
| `http` | one HTTP call | `graph_tools/providers/http_tool.py` |
| `mcp` | one MCP server, many tools | `graph_tools/providers/mcp_tool.py` |

Two properties carry the security, because a tool's arguments are written by the
model and a user can steer the model with pasted text.

**The destination is pinned when the tool is defined.** Placeholders are rejected
in the URL scheme and host; only the path, query, headers and body may be
templated, and the assembled origin is re-checked before the call. A
prompt-injected argument can change what a request says, never where it goes.

**Substitution is not evaluation.** No expression language, no second pass. A
value that is itself `{{credential.api_key}}` is not re-substituted, and a
placeholder naming an unknown key is an error rather than an empty string.

Credentials never enter graph state (the durable runtime checkpoints it) and
never a process env var (one event loop serves every tenant). They are resolved
per run by `graph/tool_credentials.py` — a sibling of `graph/credentials.py`,
same rules — and reach a tool only through `ToolContext.secrets`.

### Endpoints

| Endpoint | Does | Writes |
|---|---|---|
| `POST /tools/dry-run` | run one tool definition, returning the outbound request with credentials masked, the raw response, and the exact string the model would see | nothing |
| `POST /connectors/openapi/preview` | fetch an OpenAPI spec and return the tools it would produce | nothing |
| `POST /connectors/mcp/discover` | connect to an MCP server and list the tools it offers, for the user to approve | nothing |

All three are read-only by design: they return proposals the proxy then saves.
The two connector endpoints take a URL the USER typed, which is why they live
here rather than in the proxy — this is where the SSRF-hardened client
(`graph_tools/providers/safe_client.py`) is. That module refuses non-https
destinations, any host resolving to loopback/private/link-local/reserved space or
to a special-purpose block spelled out in the module (CGNAT, NAT64, benchmarking,
IPv4-mapped, ...), internal names (`.internal`, `.local`, `.flycast`,
single labels; `SAFE_CLIENT_DENIED_HOST_SUFFIXES` adds more), redirects,
unbounded time or size, and caller-set transport headers. The connection goes to
the address the check approved (`pinned_transport`), so a DNS answer that changes
after the check is never used; MCP connections (`mcp_tool.mcp_session`) are
validated and pinned the same way each time they open.

A tool stays `draft` until a dry run succeeds. Only `active` records are ever
bound, and a customer-defined tool is never enabled implicitly — see
`_enabled_builtin_tools` in `routes/retrieve.py`, whose no-config fallback
covers built-ins only.

## Agent-loop graphs

The same engine runs two graph shapes. A **pipeline** graph wires retrieval
decisions into the topology (query → RETRIEVAL → rank → generate): fixed
latency, predictable cost, retrieval on every turn. An **agent** graph is the
degenerate two-node form — response generator cycling with TOOL_EXECUTOR until
the model stops calling tools — where retrieval, search rounds, and when to
answer are the model's per-turn decisions. Template (topology, node configs,
loop-budget rationale): `graph/templates/agent_loop.json`; it is published as
ordinary `CustomerGraphs`/`CustomerGraphNodes` records, so the request API,
streaming, and the durable /runs path treat both shapes identically. To
publish it fleet-wide, use the admin panel's Agents page ("Publish Agent
Loop" → proxy `POST /admin/system-agents`, a System-owned NON-default agent
every customer can select); the TS mirror of the template lives in
`admin-panel/src/constants/agentTemplates.ts` — keep the two in sync.

The bridge between the shapes is `search_knowledge_base`
(`graph/knowledge_tool.py`): the RETRIEVAL node's exact search core
(`graph.nodes.retrieval.search_knowledge`) exposed as a built-in tool, so the
model writes its own queries and can refine them after reading results —
multi-hop retrieval a feed-forward pipeline cannot express. It is
**explicit-only**: excluded from the all-built-ins enablement default
(`_EXPLICIT_ONLY_TOOLS` in `graph/tools_runtime.py`) so an existing pipeline
graph with an unscoped TOOL_EXECUTOR node never starts retrieving twice; a
TOOL_EXECUTOR config must name it in `"tools"`. `generate_pdf` is explicit-only
too, and in production it exists only while `PDF_TOOL_ENABLED=true`
(`fly.production.toml` sets it): it renders
model-written markdown, with raw HTML escaped and every resource the document
asks for refused except inline `data:` images.

A turn's tool calls execute **concurrently** (`asyncio.gather` in
`graph/nodes/tool_executor.py`) with per-call error isolation; rendering and
citation numbering stay sequential in the model's call order, so
`loop_messages` and `[n]` source indices are deterministic regardless of
completion order.

### The harness

The agent harness is a **thin code kernel + prompts-as-data**. The kernel
(own it, nothing external to track):

| Piece | Where | What |
|---|---|---|
| `write_todos` | `graph_tools/tools/write_todos.py` | the agent's plan as a checklist; full-list replace; current list lands in `scratch["todos"]`, rides the tools step of the activity log (`todos` field) and is persisted by the proxy with the turn's `activityJson` |
| scratch FS | `graph/fs_tools.py` | `fs_write`/`fs_read`/`fs_list` on run-scoped S3 keys `customers/{cid}/agent-fs/{namespace}/…`; one namespace per request, pinned in scratch, shared down the subagent tree |
| result spill | `tool_executor.py` | tool results over `max_tool_result_chars` (default 8k) spill: full content → scratch FS, head+tail excerpt + fs path → `loop_messages`; messages are never dropped, `tool_call_id` pairing never breaks |
| compaction | `llm_node.py` | past `compaction_threshold_tokens` (default 40k) older loop rounds fold into an LLM-written summary (durable-step billed, `operation=compaction`), pinned in `scratch["compaction"]`; whole rounds fold as a unit so pairing stays vendor-legal; a failed summarization degrades to clipping and retries next iteration |
| turn budget | `llm_node.py` | past `max_turn_tokens` the generator binds no tools and must answer with what it has |
| `spawn_agent` | `graph/spawn_tool.py` + `graph/subagent.py` | child agent loops (same generator⇄executor engine): context-isolated, depth-capped (2), usage merged back, artifacts forwarded, child trace in the call's `details`; concurrent per turn on /retrieve, sequential on durable /runs (DBOS step-order determinism) |

Tool-side contracts: `ToolResult.state_patch` (merged into scratch),
`ToolResult.usage` (joins the run's usage channel), `ToolResult.details`
(trace-only), `ToolContext.runtime` (host-injected fs prefix / depth /
subagent profiles / spawn callable).

**Prompts are data.** The harness prompt is `harness_prompt` on the generator
node config (or `harness_instruction_id` → a versioned instruction record,
resolved per request; inline text is the fallback), prepended before the
customer persona. Subagent profiles (`subagents` on the TOOL_EXECUTOR config:
`{name, description, prompt|instruction_id, tools, model?, max_turn_tokens?}`)
are listed in the model's system prompt for description-driven dispatch; the
built-in `general` profile always exists. Updating any of it is a DDB edit
with ~60s propagation, not a deploy.

**Evals, not parity.** `evals/` is the behavioral suite (multi-hop KB, don't-
retrieve chitchat, long research loop, delegation, compaction survival,
budget exhaustion) run against a live server — see `evals/README.md`. Fold
ideas from Claude Code / Deep Agents release notes into the prompt records on
a periodic review; the evals decide whether they helped on OUR workloads.

Planned next: a `run_graph` tool exposing a pipeline graph as one callable
step for agents; an AGENT node type so pipelines can embed a bounded agent
loop as one node; concurrent spawn on the durable path (step names keyed by
agent path); first-class agent-path fields on streamed events.

## Durable agentic runs (planned)

Full design and rationale: `DURABLE_AGENTS_DBOS_PLAN.md`. Goal: evolve this service from a
stateless-per-call graph runner into a durable runtime — runs that survive process crash/redeploy,
in-graph human-in-the-loop, exactly-once LLM steps, reattachable streams — using DBOS (durable
workflows, MIT-licensed library) plus a LangGraph Postgres checkpointer on a managed Supabase
database. No new always-on infra on Fly.

| Phase | What | Where |
|---|---|---|
| P0 | Spike: prove DBOS + checkpointer + Supabase locally (crash-resume, reattach, `interrupt()`) | here, throwaway branch |
| **P1a** | Secrets out of `RetrievalState` — resolve `llm_credentials` from DynamoDB by `customer_id` at call time instead of carrying them in graph state | **here — start here, independent of everything else** |
| P1b | Extract the proxy's SSE→chunk parser into a shared function (reused by the new run-stream reattach path later) | genai-proxy-server |
| P1c | Durable `/runs` path — checkpointer-backed compile variant, a DBOS workflow driving `astream_events`, a reattach channel, `POST /runs` / `GET /runs/{id}/stream` / `POST /runs/{id}/cancel`. Ships dark (unused). | here |
| P1d | Proxy wires one flow to `/runs` behind a flag | genai-proxy-server |
| P2 | Exactly-once LLM step (wrap the vendor call as a `@DBOS.step()`) + in-graph `interrupt()`/resume for HITL and client-fulfilled tools | both |
| P3 | Queue concurrency/retry tuning, run inspection, checkpoint/event TTL, cron | both |

**Start with P1a.** It's a pure security refactor, ships independently, and is a hard prerequisite
for checkpointing (state that will be persisted to Postgres must never carry secrets). New
`graph/credentials.py`: resolve creds by `customer_id` from the `CustomerVendorApiKeys` DynamoDB
table (PK=`customerId`, SK=`aiVendor`) and KMS-decrypt (no explicit key ARN needed — it's embedded
in the ciphertext), memoized per run so a looping graph does one DDB+KMS round-trip, not one per
node. Mirrors the proxy's own `CustomerCredentialsRepository`/`KMSProvider` path; needs
`dynamodb:GetItem` on that table + `kms:Decrypt` granted to this service's IAM role.

**Supabase connection mode matters.** Use the Supabase **session pooler** URL (port 5432) for
`DATABASE_URL` — never the **transaction pooler** (6543), which breaks advisory locks. In production
(`APP_ENV=production`) the URL must carry `sslmode=verify-full` and the server's CA must be given:
either `sslrootcert=` in the URL or the CA's PEM text in the `DATABASE_SSL_ROOT_CERT` Fly secret
(Supabase dashboard → Database settings → SSL configuration → download the certificate). Without
both, `durable_runtime` logs `DATABASE_TLS_UNVERIFIED` and leaves durable runs off (the proxy then
streams statelessly); development accepts any `sslmode`. P0 confirmed `LISTEN/NOTIFY` does **not** work over Supabase's pooler in any mode,
so DBOS runs with `use_listen_notify=False` (it polls) and the reattach channel polls the events
table; neither needs NOTIFY. DBOS keeps its tables in a schema via `dbos_system_schema`, so the one
Supabase `postgres` database is sufficient.

**Service identity (UA-679).** Every route but `/health` and `/metrics` needs the proxy's HMAC; `hosts/cloud/service_auth.py` states the contract and `tests/fixtures/service_auth_vectors.json` pins it for both sides.

- `ENGINE_SERVICE_KEY`: the shared key (32+ characters), the same Fly secret on the proxy and the engine app of a stage; without one the engine answers 503 to everything but `/health` and `/metrics`.
- `ENGINE_SERVICE_AUTH`: `enforce` (default); `report` lets unsigned requests through, logged, counted in `service_auth_unsigned_total`, shown by the gauge `service_auth_report_mode` and reminded of with an ERROR every 10 minutes, until `ENGINE_SERVICE_AUTH_REPORT_UNTIL` (an ISO 8601 date or date and time at most 7 days ahead; without it report mode enforces), while a rollout deploys the engine before the proxy (the deploy workflows set and clear both themselves, with a 2-hour deadline); `off` runs without a key and trusts the headers it is sent, for a local stack only (refused in production).
- Key rotation: put a new version of the stage's `EngineServiceKeySecretArn` secret in Secrets Manager (64 random letters and digits) and deploy within 7 days; the deploy gives the engine the replaced key as `ENGINE_SERVICE_KEY_PREVIOUS`, which only verifies (nothing signs with it), until `ENGINE_SERVICE_KEY_PREVIOUS_UNTIL` (2 hours), and removes it once the new proxy is live.
- `ENGINE_MAX_BODY_BYTES`: the largest request body the engine reads (default 32 MiB, above a Mac's 200-row vector push); a larger one gets 413 before or as it streams in.
- Residual: the nonce store is per process, so a request replayed to the other production machine within 300 s is not caught.
- Transport: the proxy reaches the engine over flycast on Fly's WireGuard-encrypted private network (6PN); that is the hop's encryption today, and the signature its authentication.

**Required config — `DATABASE_URL` (the Supabase session-pooler connection string).** Without it
the server starts normally and durable `/runs` is simply inactive; with it, durable runs are
enabled.

- **Local dev:** put it in `genai-engine/.env.local` (gitignored — see `.env.example`).
- **Deployed:** it's a **Fly secret on the `genai-retrieval-server-<stage>` app** (note: the CI app
  name is `genai-retrieval-server-<stage>`, not the `retrieval-server` in `fly.toml`). Set it via
  the Fly dashboard or `flyctl secrets set --app genai-retrieval-server-<stage> DATABASE_URL=…`.
  CI (`dev`/`prod-proxy-server.yml`, "Deploy Retrieval Server" step) also sets it from an
  environment-scoped **`SUPABASE_URL` GitHub Actions secret** if that secret exists — so add it per
  environment (dev/prod point at different Supabase projects) to keep deploys reproducible.

**Idle polling and cleanup.** DBOS polls Postgres on fixed timers even when no run exists, and
Supabase bills what those polls return as egress: at DBOS's 1-second defaults, one always-on
process uses up the free plan's egress. So runs start directly rather than through a DBOS queue
(startup deletes any queue registered under this app), and `durable_runtime._quiet_idle_polling`
slows DBOS's remaining loops to about one statement per second per process. It sets DBOS
internals, which is why `dbos` is pinned exactly; re-check those internals before bumping it.

Ended runs don't linger. Each workflow deletes its LangGraph checkpoints when it ends, and a sweep
(`run_cleanup.sweep`, at startup and then every `RUN_CLEANUP_INTERVAL_SEC`, default 10 minutes)
deletes runs that ended more than `RUN_RETENTION_SEC` (default 30 minutes) ago, plus any checkpoint
or event rows left without a run. An ended run's streamed events (tokens, sources, tool calls,
activity) go sooner, once `RUN_EVENT_CONTENT_RETENTION_SEC` (default 5 minutes) has passed; its
terminal event, which carries the answer, stays for status reads and reattach. A run whose reply is still
`due` (below) keeps its row and all its events, because the reply is made of them; `replies_due.py` saves it or
gives it up, and the next sweep deletes the rest. Customer content
therefore stays in Supabase only while a run is in flight and for under an hour after, which is what
the privacy policy promises; keep the two settings' sum under an hour.

**What DBOS stores is JSON.** `graph/durable_serializer.py` is the serializer: it writes JSON and
reads back only plain values and the few types it rebuilds itself (an LLM step's message, a tool
step's `ToolResult`, `PersistedError` and DBOS's own exceptions); it refuses anything else when it
is written. DBOS's pickle path is replaced by one that refuses, so a `py_pickle` row is never
unpickled, and at startup runs an earlier serializer left pending end `CANCELLED` without being
read. Startup also turns on row-level security for every table in the DBOS schema.

**Saving a cloud reply.** A stream's `done` waits at most `SAVE_WAIT_SEC` (5 s,
`turn_semantics/turn.py`) for the reply to be in DynamoDB. A reply that isn't there by then ends with
`TURN_REPLY_NOT_SAVED`, which says that it may not be saved, and its save goes on in the background for
up to `REPLY_SAVE_SEC` (2 minutes). The replies that wait together take at most `MAX_WAITING_BYTES`
(32 MiB, and 512 of them); one beyond that is tried for 5 s only. `turn_done_unsaved_total` counts the
streams that ended so, `turn_reply_lost_total` the replies that were given up in the end. A reply has
the time of its run's last event, however late that is read, and never replaces one with its id that
ended later (`NewerReplyStored`): then only its cost counts, and it isn't a lost one.

A clean stop closes the open streams within `STOP_STREAMS_SEC` (5 s, `hosts/cloud/app.py`) and then
waits for the replies whose run has ended, as long as they are tried for. `kill_timeout` in
`fly.toml` and `fly.production.toml` is longer than the two together.

**One row says whose a turn is.** The proxy gives a turn the id of its run (`?runId=`, with the signed
customer in it; the engine mints one for a proxy that gives none), and DBOS commits the run's row
before a model is called. When an answer doesn't say whether the turn was taken, the proxy asks
`POST /turns/runs/{id}/withdraw`: 200 with the turn's headers when the run is there, else 204, and
then no run starts under that id any more. That is DBOS's own rule that an id is given once: a
withdrawal starts a workflow that does nothing under it (`runs.withdraw`), so of a start and a
withdrawal that meet, one gets the id and the other hears so (409 `GENERATION_RUN_ID_TAKEN`). Another
customer's run answers as one that doesn't exist. The run that the proxy starts for a turn of its own
path (`POST /runs`) has its id from the proxy too, and the same question answers for it; its id names
no customer, so the row's input says whose it is. The row also names the reply (`Turn.record`: ids, no
text), the machine that saves it, and whether that is `due`, `saved` or `lost`.

**A start without a row is given up.** DBOS writes a run's row again and again for as long as its database is
away, and no answer could say in that time whose the turn is. So a start waits `RUN_START_WAIT_SEC` (10) for its
row, then the engine answers 503 `ENGINE_RUNS_AWAY` and the proxy runs the turn itself, without the run. A row that
comes later ends without a model call and says `never_ran`, so nothing runs twice (`runs.start_run`). After a restart only
the row is left: a run whose start had that limit says so in it (`start_limited`), and another process runs it only
if it has published an event. A run publishes `run_began`, which no reader shows, before it loads its agent, so only
one whose engine crashes between its row and that isn't run again: its stream ends as interrupted.

A turn asks the database before anything of it is written (`runs.can_start`), so one that is refused leaves no chat
behind; only a database that goes away between that and the start does. After a start without a row every start
asks it, for 2 s at most. For `POST /runs` the refusal has the header `X-Engine-Runs-Away`, which tells the proxy not
to ask again. `agent_run_start_given_up_total` counts the starts that were given up.

An engine that starts while its database is away answers the same way, and tries again every `START_AGAIN_SEC`
(30 s, `durable_runtime.py`). DBOS launches once in a process: if that itself fails, the runs stay off until the
next restart, and an error says so.

**A reply outlives the machine that waits for it.** `replies_due.py` looks at the runs' rows at start-up
and then every `RUN_CLEANUP_INTERVAL_SEC`, and saves a reply that is due and that nobody waits for: a
machine its own at once, another machine's 10 minutes after the run ended. It is saved as any other:
once, with the time its run ended, never over a newer one, and never in a deleted conversation. One that is
stored with that time already, by a machine that didn't get to note it, is only noted. A machine whose database
is away for longer than it asks for a run's events leaves the reply `due` for a later look.

No reply is lost without a count and a log line. A run that has ended and whose reply nobody can save any more is
noted `lost`, `turn_reply_lost_total` counts it and an error names its id: its row lacks what a reply is saved by,
or the machine that took it up (`runs.take`, an id that is given once) hasn't noted its end after 10 minutes. A run
whose machine is gone for good, or that DBOS doesn't recover (below), comes to no end: `turn_runs_left_behind`
counts it once it was silent for `LEFT_AFTER_SEC` (2 hours), which is longer than it waits for a person's answer,
and a warning names its id. The Mac's engine keeps no such record: at its launch it finds the turns without a reply in its own store
(`resume_finalizers`, `hosts/mac/turns.py`).

**A run that has started is paid for.** So what can fail in a request comes before `runs.start_run`:
whatever it needs from the database, and the headers of its answer, which leave out a value that no
header takes (`turn_headers`). Nothing after it fails the request:
`test_what_fails_after_a_run_was_started_never_fails_its_request` lets one step after the other fail.
A turn without a stream (`/turns/generate-text`) is answered 200 once its first model's run has
started. A space every `KEEPALIVE_SEC` keeps the connection open until all its
models have answered, then the JSON follows. A later model that is refused, or a run that fails, is a
result of its own in it, with `error` and no `messageId` (`turn_semantics/results.py`). A reply that
isn't saved has its text and the code `TURN_REPLY_NOT_SAVED`.

The calls a turn waits for use a client of their own with `TURN_SAVE_CONNECT_TIMEOUT_SEC` (default
0.5) and `TURN_SAVE_READ_TIMEOUT_SEC` (0.9). One that met another transaction, a busy table or no
answer is made again, a message's with the same client token: a prompt, a pending run and a price as
long as one more try fits into `_WAITED_SEC` (3.8 s), so a try's two timeouts together should stay
well under half of that; a reply by its turn, which holds a thread for one try only. A transaction
cancelled by a condition or for its content is never made again, and a reply never replaces one with
its id that ended later. The saves of replies have threads of their own, so a database that doesn't
answer a turn's other writes holds no reply up.

Usage (`add_usage`) is added by one call of the usual client. Its own repeat after a timeout can count
a reply's usage twice, when the database had taken the first try.

**Connection budget.** The session pooler refuses new clients once the project's pool is full (15
on the smallest compute), counting every machine and laptop pointed at that project. Each process
opens at most `DBOS_POOL_SIZE` (default 4) connections for DBOS plus `CHECKPOINTER_POOL_MAX`
(default 3) for checkpoints and run events, so two machines use at most 14. DBOS keeps every
connection it opens until the process exits; when all are busy, a statement waits in the process
for one to free up instead of being refused by Supabase. Raise the caps only together with the
project's pool size.

**Releases, recovery and replay.** DBOS recovers only runs whose `application_version` matches the
process. Unset, that version is a hash of the workflow source, so a deploy that changed it left
every run in flight pending until the proxy's 180 s reconnect window ran out. `ENGINE_RELEASE`
pins it: the release identifier (the git sha in the cloud, set by the deploy; the engine version on
the Mac, whose frozen build has no source to hash). With it set, each Fly machine uses its
`FLY_MACHINE_ID` as its DBOS executor id (a machine keeps its id across deploys; before, every
machine shared `local` and a booting machine re-ran its peer's live runs), and start-up adopts the
runs a different release left pending on this machine
(`durable_runtime.adopt_earlier_releases`, `agent_run_adopted_total`): they move to the new release
and recover like a crash. The runs under `local`, which a release without the setting left, name no
machine and can be of any age: they are never run again. One ends `CANCELLED` once it was silent for 2 hours, or
twice `RUN_RESUME_TIMEOUT_SEC` when that is more (`LEFT_AFTER_SEC`). No run is silent for that long, so a machine that
the deploy hasn't reached, or that went back, keeps its live ones. A
replay that reaches a different step than the old release recorded ends in `DBOSUnexpectedStepError` at once, which the client sees as a failed reply within seconds rather
than after the window. Unset, DBOS keeps its defaults. Recovered runs wait for DBOS's internal queue,
polled every `DBOS_INTERNAL_QUEUE_POLL_SEC` (default 10; the Mac host sets 1).

**A reply doesn't wait for the runs' database.** Each statement takes as long as the database is far, some 90 ms from
another region, and a model writes many pieces of text in that time. So a run's workflow hands its events to
`event_writer.py`: one task per run that writes, in order and in one statement (`run_events.append`), all that came since
the statement before. Pieces of text that follow each other become one `content` event of the same shape; the others stay
as they are. The run's last event, a question to the person and a step's end return only when everything is written. A run
holds at most about 1 MB (`MAX_HELD_CHARS`), then it waits; what a write raises ends it; one that is stopped writes nothing
more. Stop (`POST /runs/{id}/cancel`) drops what is held (`event_writer.stop`), lets the finalizer of this process read what
is written, and only then deletes the events. Characters that Postgres refuses (NUL, half a surrogate pair) are replaced
(`hosts/cloud/storable.py`); of a statement refused for another value everything before that event is kept. What is raised
is `EventsNotStored`: the class and SQLSTATE of the database's error, which itself quotes the row. How pieces fall together differs between two attempts of a run, so nothing that DBOS records may depend on it.
`run_event_write_duration_seconds` is what a statement takes, `run_event_write_pieces` how many events it took along.
What is left is the readers' part: they ask every 0.25 s (`turn.POLL_SEC`) or 0.4 s (`/runs/{id}/stream`), and an ask that
finds nothing reads the run's status too, several statements. That delays a text, and doesn't slow a reply.
A reader that goes in the middle of a statement leaves it to end by itself: a connection cut off in one is closed, and the
pool has `CHECKPOINTER_POOL_MAX` (3); one that has no connection yet waits for none.

**A run that brings its engine down is given up.** It takes the replies of everybody on that machine along, so a run
is recovered only until `RUN_RECOVERY_ATTEMPTS` (3, `ports/durability.py`) engines broke down while it worked. Then its
row ends `ERROR`, its stream and its reply end as interrupted, and its helpers and coding jobs are stopped
(`agent_run_recovery_given_up_total`). `agent_run` counts this in its own row (`runs._crashes`), which says `at_work`
exactly while the recovered run holds a slot. So a crash doesn't count against a run that waits for a slot, a person or a
coding job, and an engine that is stopped in order (a deploy, the Mac app's end) takes the mark back (`runs.engine_stops`).
A run that has recorded a new step since its last recovery starts at 0 again. From the first crash that counts on it
goes alone: the other recovered runs wait.

New runs don't wait, and nothing tells whose fault a crash was. So a crash that a new run or the machine itself causes
counts against the recovered run that works at that moment; one long step that is cut off this way three times in a
row ends the run.

DBOS's own count (`max_recovery_attempts`) goes up with every restart, a deploy's too, and while a run waits. It is the only one that
`request_agent_run` and `subagent_run` have, so their limit is higher (10, `RESTARTS`). A helper that brings the engine
down ends sooner, with the run it belongs to.

**Development and production are deployed alike.** `dev-proxy-server.yml` and `prod-proxy-server.yml`
are written out separately, and so are `fly.toml` and `fly.production.toml`. A setting that only one
of a pair has is one the other environment runs without, so `tests/test_deploys_agree.py`, which each
deploy runs first, holds each pair to the same names.

After a crash LangGraph runs the graph again from START (agent_run hands it its input again); only
DBOS steps replay. LLM calls, tool calls (`tool_call:<name>`, at ids reserved in call order),
child workflows and `DBOS.recv` are steps, so a finished call never repeats; a call cut off by the
crash runs again. Tool calls inside a For each branch still run plain (branches reach their tool
rounds in no fixed order). `tests/test_durable_recovery.py` SIGKILLs a run on DBOS over SQLite and
checks both. See the `runs.py` docstring for why the graph doesn't resume from its checkpoint.
