# Encoding Server (Lambdas) — Development Guide

## Python version

The Lambdas run the repository's one Python version, the series in the root `.python-version` (3.12): the `public.ecr.aws/lambda/python` base of every `Dockerfile.*`, the locks compiled for it (`--python-version`), and CI (`python-version-file: .python-version`). Make the local venv with the same series (`python3.12 -m venv .venv`); `python3 tools/ci/check-python-version.py .` fails on a pin that names another.

## The shared library

`encoding-library/` is installed from this repository, by path, by the Lambdas and the cloud's engine: `python3 tools/ci/check-installs.py .` (in `security-checks.yml`) fails on a requirement, a Dockerfile, a workflow or a script that would take it from an index, except the Mac engine's, which its `PENDING` lists.

- **The images** build from the repository's root (`docker build -f encoding-server/Dockerfile.ingestion .`; the root `.dockerignore` names what they may copy). Third-party packages come from the hash-pinned lock (`pip install --require-hashes --no-deps`), then the library from `encoding-library/` with `--no-index --no-build-isolation --no-deps`, built by the setuptools pinned in `encoding-library/requirements-build.lock.txt`. The engine's image does the same.
- **Which third-party packages:** each `requirements*.txt` names the folder with the extras that image needs (`../encoding-library[legacy]`; `[ml]`, `[zilliz]`), and its lock holds what those extras resolve to, without the library. `legacy` is what `encoding_library.utils`, `.chunkers` and `.processors` import, which the handlers still call. After changing a `requirements*.txt` or an extra in `encoding-library/pyproject.toml`, recompile the locks that use it: each lock's header has its command, run from the lock's service folder (`encoding-server/`, `genai-engine/`), and uv keeps every version that need not move.
- **A push that changes `encoding-library/**`** runs both deploys (`*-encoding-server.yml` for the Lambdas, `*-proxy-server.yml` for the engine) and `publish-encoding-library.yml`. The two deploys finish at different times, so for some minutes the Lambdas and the engine run different versions of the library: what one writes, the other's version before and after the change must be able to read. The Mac's engine gets a change when the library is published under a new version and its lock names that one.
- **Working on it:** `pip install -e '../encoding-library[legacy]'` in the service's venv (or `-e '.[dev]'` in `encoding-library/` for its own tests): the service then runs the source as you edit it.
- **The token encoding:** the library's chunker counts tokens with tiktoken's `gpt2`, which tiktoken would download on first use. `encoding-library/tiktoken_cache/` holds the two files `encoding_library.core.chunk.recursive.export_encoding()` writes, committed, so no build fetches them; tiktoken checked the downloads they came from against the sha256 its own source pins, and `encoding-library/tests/test_tiktoken_cache.py` exports them again and compares. The Lambda images and the engine's hold them in `/opt/tiktoken_cache`; `RAG_TIKTOKEN_CACHE_DIR` names that folder once a host runs the library's core. Each image's build loads the encoding from there, with no network, which checks the token table against the sha256 in its manifest.

**On the Mac.** The Mac's engine package carries `encoding-library/` as it is in the checkout it is built from (`genai-engine/hosts/mac/README.md`). Nothing here installs `genflowly-encoding-library` from PyPI; `publish-encoding-library.yml` still uploads a version once, on the push that first carries its number.

## Observability: metrics & logging

Metric naming, allowed dimensions and the canonical metric list are pinned in the repo-wide conventions doc — see the "Observability" section of `genai-proxy-server/development.md`. This page covers how to emit them from the lambdas.

Use the shared util from `encoding_library.observability`. In Lambda the metric backend auto-detects to **EMF** (CloudWatch Embedded Metric Format JSON lines on stdout — no API calls, no extra IAM), so there is no `configure_observability` call to make.

Checklist for every lambda handler in this service:

```python
from encoding_library.observability import count, set_request_id, setup_logging, track
from services.content_logging import default_log_level

setup_logging("encoding-server", level=default_log_level())   # module level: JSON log lines
logger = logging.getLogger()

@track("my_operation")                    # -> my_operation_total{status} + _duration_seconds
def handler(event, context):
    # First thing: bind the correlation id for this invocation's logs.
    # API Gateway handlers:  set_request_id(request_id_from_lambda_event(event))
    # Pipeline lambdas:      set_request_id(state.request_id)
    ...
    count("vector_store_chunks_total", n, data_type=state.data_type)   # value metrics
```

**Request-id propagation**: the id originates from the proxy's `X-Request-Id` header. Ingest lambdas stamp it into `MemoryRequestInternalState.request_id`, which rides the SQS message and Step Functions payloads to every downstream lambda. When adding a new lambda or constructing a new state object, **preserve `request_id`** and call `set_request_id` first thing in the handler — otherwise the correlation chain breaks at your step.

**Swallowed failures must still count.** If you catch-and-continue (e.g. the DDB write-back after a successful Milvus insert), emit a counter in the except block — see `vector_store_ddb_writeback_failure_total` in `store_embeddings_lambda.py`. A failure that only produces a log line is invisible to alarms.

**Logging**: emit structured context via `extra={...}` (rendered as JSON fields) for anything a CloudWatch Logs Insights query might filter on. Never rely on log-message wording for alarms — that's what the counters are for.

**Production logs problems only — and never user content.** Repo-wide policy: `genai-proxy-server/development.md` → "Logging policy". The lambda wiring lives in `services/content_logging.py`, driven by `APP_ENV` (stamped on every lambda by the CDK stacks from the deploy `STAGE`; unset — a local run — means development): `default_log_level()` gives WARNING in production / INFO elsewhere (explicit `LOG_LEVEL` env overrides), `LOG_USER_CONTENT` gates content dumps, `mask_sub()` masks auth subs in WARN/ERROR lines. **Never log the raw `event`** of an API-Gateway handler outside a `LOG_USER_CONTENT` guard — it carries the user's note/email content *and* the `Authorization` header. Caveat for the selectively-copied images (`Dockerfile.create_and_store`, `.parse_and_chunk`, `.store_embeddings`): they `COPY services/content_logging.py` (and the first two `services/content_source.py`) explicitly — a new handler dependency on another `services/` module needs its own COPY line.

**Pipeline payloads carry ids, never text.** SQS messages, Step Functions input and state, and the dead-letter queue (which receives the execution input) hold record keys only; AWS keeps Step Functions execution history for 90 days whatever the log settings, so text must never enter it. `services/content_source.py` enforces this: `to_pointer_state()` cuts `raw_data` down to the per-type allowlist in `_POINTER_FIELDS` (ingest and trigger both apply it), and `load_raw_data()` reloads the text from the source table with a consistent read, checking it belongs to the message's customer. `parse_and_chunk` returns chunk plans, not chunks; `create_and_store` reloads, verifies the plan's `content_sha256` and re-chunks. A new indexed data type needs a `_POINTER_FIELDS` entry, a loader with its ownership check, the table's env var and a `GetItem` grant on both pipeline lambdas (`encoding-server-cdk/lib/lambda-stack.ts`), and a case in `tests/test_content_source.py`. Production state-machine logging is `ERROR` without execution data; dev keeps `ALL` with data. One `cdk deploy` updates every lambda, in parallel unless told otherwise, so a change to a payload's shape needs either consumers that read both shapes or an update order: `lambda-stack.ts` pins create-and-store → parse-and-chunk → ingest-notes with `addDependency` for this reason.

## Third-party calls: retry with exponential backoff

Every outbound call to a third-party API MUST go through `encoding_library.utils.retry`. Each retry emits `retry_attempt_total{operation}`; giving up emits `retry_exhausted_total{operation}`.

- **Milvus/Zilliz**: `get_milvus_client()` already returns a retry-wrapped client — use it, never construct `MilvusClient` directly.
- **Embeddings**: `create_embeddings()` retries internally (covers the realtime and batch paths); the Voyage HTTP call retries transient failures. A refused key (401/403, an invalid key) or exhausted credits is never retried; a refused key raises `EmbeddingKeyRejected`, which names only the provider, so the vendor's text stays out of the logs and the Step Functions history. Semantic chunking's embed calls follow the same rule.
- **HTTP calls**: pass `retry_if=is_transient_http_error` so only connection errors, 429 and 5xx retry. Call `raise_for_status()` *inside* the retried function, or 429/5xx responses won't trigger a retry.
- **boto3 (SQS/DynamoDB/S3/Step Functions)** has its own built-in backoff — don't double-wrap.

Note: these are call-level retries. The Step Functions tasks themselves have no `addRetry`/`addCatch` yet (`encoding-server-cdk/lib/stepfunctions-v2-stack.ts`) — a crashed invocation (timeout/OOM) is not re-driven.

## The unified index: the write path

It replaces the pipeline above. On a stage that is switched over, the proxy
sends its events here and nothing to `/encode-*` (`genai-proxy-server/development.md`,
"Telling the index"), so each text is embedded once; elsewhere it is the other way round.
The vectors go into the same collections as before, and items saved earlier keep theirs. The
owner sets a stage up (`postgres/README.md`), and the next deploy of the proxy workflow switches
the proxy and the engine's search over by itself. Each run of a worker notes in `rag.rag_sign_ins`
that it reaches the database, and about every half an hour the embedding worker sends the indexer the event `sign-in`, for
which it notes the same; that is how the deploy knows. The design is in
`encoding-library/README.md`; the Lambdas here (`handlers/index_*_lambda.py`) wire it up.

```
proxy ── event (ids only) ──> index-events queue ──> indexer ──> Postgres (the words, at once)
                                   │  ▲                  │
                       5 failed    │  └─ second pass ────┤  instructions, parts: vectors at once
                       tries ──> DLQ + alarm             └─ conversations, memories: the queue table
                                                                     │
                      sweep (30 min) ── batch jobs ──> vendor <──────┤
                      poll (10 min) ── results, and what waited 12 hours ──> the customer's vector database
                      embed (5 min) ── vectors a save could not make at once ──┘
```

| Event | What the indexer does |
| -- | -- |
| `upsert` | reads the item, writes its words, makes or queues its vectors. No record: removes it |
| `delete` with `itemKey` | removes the item if its record is gone |
| `delete` with `parentKey` only | removes every exchange of the conversation. One that is there again was restored: nothing of it is removed, and its exchanges are indexed again |
| `delete-vectors` | "Delete my indexed chats": the vectors go, the words stay |
| `delete-customer` | removes everything of the customer, and has the vendor delete their batch jobs |
| `queue-missing` | queues the items without vectors: after a first key, a new model, a first vector database, or a yes to "Index my chats". Also after a replaced key: it ends the wait the old one earned. The proxy sends it once, after the change is stored. Once it has worked, the indexer looks again by itself 15 minutes later, for what was being saved at that moment. While a move to another model family waits for the customer's answer (`embeddedFamily` of their preferences is another family than their model's) the proxy sends none, and one under way queues nothing: items with older vectors are embedded again only when they ask |
| `reindex` | sent for a whole customer when they ask for their older items to be embedded with a model of another family, or when an admin asks. Looks at every item the customer has, or at those of one `kind`, as if each had just been saved. With `kind: conversation` and `parentKey` at the exchanges of one chat: **the proxy sends that when a chat is taken out of the archive**, after its row is stored, with the customer's id as `MessageGroupId`. No other event brings its words back |

- **Every deletion has a second pass** 15 minutes later, for what a Lambda that was killed while it wrote has left. It
  removes only what has no record any more (`services/index_deletes.py`).
- **A reindex** (`services/index_reindex.py`) reads the customer's records, a page of 2,700 at a time, and sends one
  `upsert` for each: three a second. 10,000 items take about an hour. An item that is as it was costs no embedding, also
  when the vector database was away as it was looked at: the workers look there again before they buy. One without words
  or vectors gets them, one that was given up is tried again. A reindex ends no wait (`queue-missing` does), and does
  not look for what is in the index without a record.
- **Reindexes do not hold up saves.** The upserts of all customers' reindexes have one message group, `reindex`. SQS
  hands out the messages of a group that has many in work after everybody else's, so ten customers at once are no more
  in the way than one. It does not run them one after the other: each sends three a second, and together they wait.
- **How far a customer's deletion is** stands in the queue table (`services/index_progress.py`): one row, `pk =
  deletion#<customerId>`, `sk = deletion`, for the event with its `occurredAt`. `open` lists the parts that are not done.
  A later `delete-customer` starts the row anew, and what an earlier one finishes then changes nothing. What the proxy
  makes of it is [below](#deleting-a-customer).
- **Consent.** "Index my chats" (`CustomerPreferences.indexChats`) decides whether a chat's text goes to a vendor.
  Only a stored yes does. The words are written either way.
- **Model and key** follow the library's rule (`core/account_model.py`), which is the search's and the proxy's too, with
  `EMBEDDING_DEFAULT_MODELS` as there.
  Without a key or a vector database of their own a customer's items have words only. Platform keys are not used here.
  Items whose model `EmbeddingModelRegistry` does not have yet have their words too, and wait for it.
- **Usage** is written at the model's list price, and for a batch job at the vendor's share of it (`BATCH_PRICE` in
  `services/index_customers.py`).
- **Batch jobs of a deleted customer** hold their texts at the vendor. Each is deleted with the stored key of its own
  vendor, also of one the customer does not use any more. A vendor may still be stopping a job, or refuse the key, or
  fail. The deletion then asks again every 15 minutes for a day, which is no failure and raises no alarm. After that the
  `poll` Lambda asks, less and less often, and so does the deletion each time the proxy sends it again, which it does
  while `jobs` is open. No event waits that long: it is the proxy that keeps the deletion going. A stored key that
  cannot be decrypted, now or ever, is no proof that there is none: the deletion asks again in the same way, and ends
  with the vendor's 30 days.
- **It ends** in one of three ways. The vendor deletes the jobs. Or it is certain that no stored key can do it, because
  there is none of that vendor, or the vendor has refused it for an hour: that is counted, and the vendor deletes the job
  itself after 30 days. Or these 30 days are over, and the library forgets the job.
- **Batch jobs of a customer who has changed the vendor** are deleted by the `poll` Lambda with the stored key of the
  former one. Nothing is embedded with it.
- **Time.** Nothing is asked of a vendor after a run's deadline, which lies `SPARE_SECONDS` before the Lambda's limit
  (100 of 180 seconds for the indexer, 120 of 900 for the workers). In them what was brought is stored. A request to a
  cluster, or connecting to it, has `RAG_VECTOR_TIMEOUT_SECONDS` (10), and may end that long after the deadline; the
  first write of a kind and model makes the collection and may take 90. Every AWS call ends in some 20 seconds
  (`services/index_aws.py`).
- **A customer with two clusters**, their own and one of the platform's, has both cleared by every deletion, ours
  first. One that is away keeps the event, not the other cluster's vectors.
- **One customer's trouble stays theirs.** A run takes one event, so nothing waits behind a cluster that hangs. Whoever
  sends to the queue sets `MessageGroupId` to the customer's id: SQS then hands out the others' events first while one
  customer has many (fair queues).
- **A failed event** comes again after 1, 4, 16 and 60 minutes, then goes to `...-index-events-dlq`. Fix the cause and
  redrive it from the SQS console. Only the identity in `INDEX_EVENTS_OPERATOR_ARN` can do that. An old
  `delete-vectors` still deletes when it is redriven, also vectors made since; the next `queue-missing` brings
  those back.
- **How a customer's items stand** is told by the Lambda `encoding-service-<stage>-index-status-lambda`
  (`services/index_status.py`): counts, times and codes from the queue table. It has no route: AWS lets the proxy's
  identity call it by its name, and nobody else is given that right. Each worker keeps when its last run ended, and how, in
  the same table (`pk = worker#<operation>`, `sk = run`).
- **Postgres**: the roles, the secrets and what happens without them are in `postgres/README.md`.

What to look at, in CloudWatch metrics (`GenFlowly`), besides the library's own `rag_*`:

| Metric | Means |
| -- | -- |
| `index_events_total` (`operation`, `result`, `code`) | events taken: `done` or `failed` |
| `index_events_dead_total` (`operation`, `code`, `source`) | events that failed for the fifth time: at the `customer`'s own cluster or vendor, or by a cause of ours (`service`) |
| `rag_partition_deleted_total` | customers whose first pass is done |
| `index_worker_runs_total` (`operation`, `result`, `code`) | runs of the workers: `done`, `stopped` at the deadline, `failed`, `not_configured` |
| `index_schema_total` (`result`) | `ready`, `not_configured` or `rolling_back`, once per deploy |
| `index_settings_unreadable_total` (`source`, `code`) | times a customer's settings, key or cluster address could not be read: because KMS or a table failed (`service`), or because what is stored can never be read (`customer`) |
| `index_deletions_unattended_total` | deletions of customers that are open and have not been sent again for two days, counted by each sweep |
| `index_vendor_jobs_left_total` (`code`) | batch jobs of a deleted customer that no stored key can delete at the vendor (`key_missing`) |
| `index_long_holds_total` (`code`) | customers for whom nothing has worked for hours: counted after six or more, and then about once a day |
| `index_usage_unpriced_total` (`vendor`, `model`) | embeddings recorded without a cost: `AIModelCatalog` has no price for the model |

Their tests run over a real Postgres and DynamoDB Local; the command is in `AGENTS.md`.

### Runbook

**Where to look**

- **Numbers:** the Grafana dashboard "Unified RAG write path" of the stage (`observability/grafana/`). It charts the
  metrics above.
- **Logs of the Lambdas:** CloudWatch, `/aws/lambda/encoding-service-<stage>-index-<lambda>-lambda`, where `<lambda>` is
  `events`, `sweep`, `poll`, `embed`, `status` or `schema`. Kept three months (`LOG_RETENTION_DAYS`).
- **Logs of the proxy and the engine:** Fly (`fly logs -a <app>`). No server log is in Loki, so do not look there.

| Line in the log | Says |
| -- | -- |
| `index_event_failed operation= code= try= message=` | one try of an event. After the fifth, the message with this id is in the dead letter queue |
| `index_worker operation= report=` | what a run of a worker did, in counts |
| `index_worker_skipped operation= code=` | the secret has no address of Postgres yet (`postgres/README.md`) |
| `index_target_unreadable code=` | a customer's settings, key or cluster address could not be read |
| `index_consent_unreadable code=` | "Index my chats" could not be read, or is neither yes nor no (`index_chats_unreadable`) |
| `index_deletions_unattended deletions=` | so many open deletions have not been sent again for two days |
| `index_stored_key_unusable vendor= code=` | a stored vendor key could not be decrypted |
| `index_long_hold code= waits=` | nothing works for a customer, and has not for hours |

No line and no metric names a customer. The message in the dead letter queue does, and so does the queue table.

CloudWatch Logs Insights, what the events fail with:

```
filter @message like "index_event_failed"
| parse @message "operation=* code=* try=*" as operation, code, tries
| stats count() by operation, code
```

**The alarms** mail the subscribers of the pipeline's alerts topic (`encoding-server-cdk/lib/index-*.ts`). Each name starts
with `encoding-service-<stage>-`:

| Alarm | Means | Do |
| -- | -- | -- |
| `index-events-dlq-not-empty` | events failed five times, whoever caused it. On until the queue is empty | [redrive them](#redrive-the-dead-letter-queue) |
| `index-event-dead` | another event failed for good, by a cause of ours | its `code` in the log, then the same |
| `index-event-dead-customer` | another one, at the customer's own vector database or vendor | wait until theirs works again, then the same |
| `index-events-too-old` | events have stood ready for more than ten minutes: what is saved cannot be found | whether the indexer runs, is throttled, or hangs on Postgres |
| `index-<lambda>-failed` | a run ended with an error | the code in the Lambda's log. For `schema`: `postgres/README.md` |
| `index-<lambda>-timeout` | a run was cut off at its time limit | the last line before the cut. A killed run writes no code |
| `index-<worker>-not-through` | for three hours no run of `sweep`, `poll` or `embed` got through its work | `index_worker_runs_total`. None at all: its schedule. Only `failed`: the code. Only `stopped`: more comes in than it can take, or what it waits for is slow. A new alarm is on until the first run after the deploy |
| `index-settings-unreadable` | sweep after sweep, settings, keys or cluster addresses cannot be read, and the customers' items wait | `index_target_unreadable` and `index_consent_unreadable` in the log: KMS or a table refuses the Lambdas (`CustomerPreferences`, `CustomerVendorApiKeys`, `CustomerVectorDBConfig`) |
| `index-settings-broken` | what is stored for a customer can never be read, and their items wait. On until it is repaired, and other customers' trouble still raises the alarm above | look first whether it is one customer or all: many at once are a failure of ours, as a wrong KMS key or a proxy that seals wrongly. Then the `code` of `index_settings_unreadable_total`. `index_chats_unreadable`: `CustomerPreferences.indexChats` is neither yes nor no. Any other: a key or cluster address that does not decrypt. The customer has to set it again. Who it is: the `pk` of the rows with an old `queuedAt` in the queue table's `queue-index` (`queue` is `batch#pending` or `sync#pending`) |
| `index-deletion-unattended` | a customer's deletion is open and the proxy has not sent it again for two days: nothing goes on with it | why the proxy does not (UA-766). Who it is: the `pk` of the rows with an old `turn` in the queue table's `queue-index` (`queue = deletion`), when they have `open` |
| `index-customer-on-hold` | nothing has worked for a customer for six hours or more | the `code` of `index_long_holds_total`: a class name is their vector database, a word like `key_rejected` the vendor. Mostly theirs to repair. `VectorDbEndpointRefused`: its address is not one we connect to, or its name does not resolve, as after the cluster was deleted. With many customers at once, name lookup fails for the Lambdas. The queue table's rows with `sk = hold` and `waits` from 9 on are the customers |
| `index-model-unknown` | a customer chose a model that `EmbeddingModelRegistry` lacks | add its row. The waiting items go on by themselves within the hour |
| `index-items-parked` | items were given up after eight tries. Their words are found, their meaning is not | the `code` of `rag_items_parked_total`. Repair the cause, then [reindex](#reindex-a-customer) |
| `index-batch-off` | nobody can read the results of a model's batch jobs, so for a day none are sent and its items cost the full price | the `code` of `rag_adapter_errors_total` with `operation` `batch_off` |
| `index-vendor-jobs-left` | a deleted customer's batch jobs, with their texts, are left at a vendor, because no stored key can delete them | nothing: the vendor deletes them after 30 days. Whoever deleted the customer may have to know |

#### Redrive the dead letter queue

1. Look at the messages (SQS console, `encoding-service-<stage>-index-events-dlq`, "Poll for messages"). They hold ids and
   times, no texts.
2. Find the code in the log by the message's id, and repair the cause. Without that they fail again within 80 minutes.
3. "Start DLQ redrive", to the source queue. AWS sends as you, and the queue takes messages only from the proxy, the
   indexer, the embedding worker and the identity in `INDEX_EVENTS_OPERATOR_ARN` (`postgres/README.md`, step 1).

The order does not matter, and neither does an event that has been overtaken: the indexer reads what is there now. Only an
old `delete-vectors` still deletes, also vectors made since. The next `queue-missing` brings those back.

Messages are gone 14 days after they were sent. A [reindex](#reindex-a-customer) makes up for a lost `upsert`, and the
proxy sends an open deletion of a customer again. Any other event has to be sent once more, as a reindex is below: a
reindex does not find what is in the index without a record.

#### Reindex a customer

After items were given up or events were lost. It costs nothing for items that are as they were, and takes about an
hour for 10,000. Several customers' reindexes share what the saves leave free, so they take longer and the saves do not.
`index-events-too-old` may be on meanwhile. Until the admin panel can (UA-766), the identity in
`INDEX_EVENTS_OPERATOR_ARN` sends the event itself:

```sh
aws sqs send-message --queue-url <the output IndexEventsQueueUrl> --message-group-id reindex \
  --message-body '{"v": 1, "event": "reindex", "customerId": "<customerId>", "occurredAt": "<now, as 2026-12-27T17:00:00Z>"}'
```

`"kind"` narrows it to one of `instruction`, `part`, `conversation` and `memory`. It is at work while the dashboard's
"Events by result" shows `reindex done` and many `upsert done`.

#### Switch a kind between batch and direct

`TYPE_MODES` in `encoding-server-cdk/lib/index-lambda-stack.ts` sets `RAG_TYPE_MODES` for all of the Lambdas:
`<kind>:<sync|batch>`, separated by commas. `sync` makes the vectors when the item is saved, at the full price. A kind
that is not listed is `batch`: its vectors come with the next batch job, at the vendor's lower price, or after 12 hours
without one. Change it there and deploy, not in the Lambda console, where the next deploy undoes it. With a value that
is not of this form every run fails.

What already waits keeps the way it was queued with, until it is saved again or the customer is reindexed.

### Deleting a customer

The contract for the proxy (UA-766). It deletes the customer's records first, then sends `delete-customer`, and keeps
their vendor keys and their `CustomerVectorDBConfig` row until the deletion is done: what is open needs both.

The proxy's side is `CustomerIndexDeletion.kt`. It keeps the vendor keys no longer than a day, also when the deletion is
still open: a key that is not there is believed at once, so the deletion then ends, and what a vendor had not deleted by
then stays there for up to 30 days. The keys it keeps are marked `heldForDeletion`. `get_customer_embedding_key` gives
such a key only to a caller that says `for_deletion=True`, so nothing is embedded with it.

1. **One `occurredAt` for each deletion.** The proxy makes it once, stores it with the deletion, and sends the same one
   every time it sends the event again. A new time is a new deletion, which starts from the beginning.
2. **Done** is a row that is there, has this deletion's `occurredAt`, and has no `open`: a `GetItem` with
   `ConsistentRead` on `encoding-service-<stage>-embedding-queue`, `pk = deletion#<customerId>`, `sk = deletion`. The
   proxy's identity may read that table with `GetItem` only, and only keys that begin with `deletion#`
   (`FlyioIamStack`). The row keeps the time to the microsecond, always with six digits
   (`2026-12-27T17:00:00.500000Z`): cut the stored time to that, do not round it, and compare the text.
3. **A row with another `occurredAt`** says nothing about this deletion, whether it is `open` or not. If its time is
   later, that deletion has taken this one's place, and this one never gets a row again: follow the later one.
4. **A missing row never means done.** The event has not been taken yet, or the row has expired.
5. **While it is open, send the event again once a day.** This is a must: after the first day only a new sending closes
   what is open. When an open deletion has not been sent for two days, the alarm `index-deletion-unattended` is raised,
   until the row expires. An event fails for good after some 80 minutes and is gone from the dead letter queue after 14
   days; the row expires 30 days after the deletion began. A deletion that is sent again goes on with the parts that are
   open, one whose row has expired begins anew, and for one that is done nothing happens. Sent again within 12 hours it
   does no harm, and only the first pass goes on.
6. **It takes** 15 minutes when all is well, 30 when a vendor was working on a batch job, some hours when a vendor
   refuses the stored key, up to 31 days when a vendor deletes nothing or a stored key cannot be decrypted, and as long
   as the customer's vector database is away.
7. **A vector database that is gone for good is waived.** Until then the deletion stays open, with up to seven dead
   letters a day. Whoever decides it removes the `CustomerVectorDBConfig` row before the deletion is done: the one
   exception from the rule above. The same event, with the same `occurredAt`, sent once more the next day ends the
   deletion 15 minutes later. A row with a `platformClusterId` keeps it and loses only `endpoint` and `token`: it leads
   to our own cluster. What was in the customer's database stays there.

### What the admin panel gets through the proxy (UA-766)

The proxy's side is `service/CustomerIndexAdminService.kt`. The examples its tests read too are `tests/fixtures/index_events.json` and
`tests/fixtures/index_status.json`. Both routes belong inside `adminRoutes(adminGuard)`, with the customer as
`targetCustomerId` and an entry in the audit log; the Lambdas believe the customer id they are given.

| | Reindex | Status |
| -- | -- | -- |
| Route | `POST /api/v1/admin/customers/{targetCustomerId}/index/reindex`, body `{}` or `{"kind": "memory"}` | `GET /api/v1/admin/customers/{targetCustomerId}/index` |
| The proxy | sends `{"v": 1, "event": "reindex", "customerId", "kind"?, "occurredAt"}` to `encoding-service-<stage>-index-events`, `MessageGroupId` = `reindex` | invokes `encoding-service-<stage>-index-status-lambda` (`RequestResponse`) with `{"customerId"}` and nothing else |
| Its right to | comes with the proxy's sending (`FlyioIamStack`); the queue's own policy lets it in already | is there (the Lambda's permission). The AWS SDK's `lambda` module is new to the proxy |
| Answer | 202. The end is not announced: the status shows it | the Lambda's, as it is. It takes up to 30 seconds after a pause, so the client waits longer than that |
| Refuse | a `kind` that is none of the four; a second one while the first may still run (three items a second) | an id that is no customer's. The Lambda answers `{"v": 1, "refused": "<code>"}` to it, and to a request with other fields |
| When it fails | the event is tried again by itself | `FunctionError` is set and `errorMessage` is a code, or the call is throttled (`TooManyRequestsException`: two answers at once). Show "not available now" and log the code |

The status, for each kind (`conversation`, `memory`, `instruction`, `part`):

| Field | Means |
| -- | -- |
| `mode` | `sync`: vectors at once. `batch`: with the next batch job |
| `pending`, `submitted` | items that wait here, and in a job at the vendor. Both are found by their words already |
| `overdue` | those of them that should be done by now: after 2 hours, or 14 for a `batch` kind (it may wait 12, then it goes without its job) |
| `parked` | items given up after eight tries. A reindex tries them again |
| `oldestAt` | since when the oldest pending or submitted one waits, or null |

`holds` says why nothing is tried for the customer now: `code` (a class name is their vector database, a word like
`key_rejected` their vendor), `waits` in a row, and `until`. `workers` has the last run of `sweep`, `poll` and
`embed_pending`: `at`, `result` (`done`, `stopped` at its deadline, `failed`, `not_configured`) and, when it failed,
`code`; null before the first one. A run that was cut off leaves the one before it, so an old `at` is a warning too:
they run every 30, 10 and 5 minutes. Every time is in UTC.
