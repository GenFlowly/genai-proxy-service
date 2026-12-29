# Encoding Server

Serverless embedding pipeline (Python + AWS Lambda). Takes customer content
(notes, conversations, memories, instructions, parts), chunks it, creates
vector embeddings, and stores them in Zilliz/Milvus collections for retrieval.

Deployed via CDK from the sibling `encoding-server-cdk` package.

## Core concepts

### Collections

One collection per **customer × data type × embedding model**:

```
{customerId}_notes_{modelName}     e.g. CU20EA760EBA18_notes_voyage_4_large
```

Collections are created only by the `/create-collections` endpoint (called by
genai-proxy-server on every login/onboard, fire-and-forget). The embedding
model determines the vector dimension baked into the collection schema, and the
model metadata is stored as JSON in the collection description so the
retrieval-server can pick the matching query encoder. Content is **never**
allowed to create collections implicitly — inserts into a missing collection
fail.

### Embedding models

Resolved per request via `encoding_library.utils.model_registry`:

| model_type             | example model_name | dim  | runs                  |
|------------------------|--------------------|------|-----------------------|
| `sentence-transformer` | `all-MiniLM-L6-v2` | 384  | locally in the lambda |
| `openai`               | `text-embedding-3-small` | 1536 | OpenAI API (needs `OPENAI_API_KEY`) |
| `voyage`               | `voyage-4-large`   | 1024 | Voyage API (needs `VOYAGE_API_KEY`) |

The registry default is `sentence-transformer / all-MiniLM-L6-v2`, but the
platform standard is **voyage / voyage-4-large** — genai-proxy-server sends it
explicitly on every call. The model in an encode
request must match the model the customer's collection was created with.

## The two processing modes

### Realtime mode (default)

Content is embedded within seconds of the API call, one pipeline execution per
document:

```
API Gateway (JWT auth)
  POST /encode-notes ─▶ ingest_notes_lambda ─┐
                                             ▼
                                        SQS queue
                                             ▼
                                     trigger_lambda
                                             ▼
                            Step Function (state-machine-v2)
                          parse_and_chunk ─▶ Map (concurrency 3):
                                              create_and_store
                                                    ▼
                                              Zilliz/Milvus
```

- `parse_and_chunk` chunks the text and fans out batch plans: each batch's
  chunk offset and count, the chunk total, the chunk size/overlap used and a
  hash of the chunked text. It never returns the chunks themselves.
- `create_and_store` reloads the text, re-chunks it with the plan's values,
  embeds its slice (local model or provider API) and writes vectors
  (`id = {noteKey}_{chunkIndex}`, so re-encodes overwrite instead of
  duplicating). For notes it marks the note synced in the `CustomerNotes`
  DynamoDB table.

**The pipeline carries ids, not text.** For notes, conversations, instructions,
parts and memories, the SQS message, the Step Functions input and state, and so
the dead-letter queue, hold only the record's keys, the customer id, the model
and the request id. Both steps load the text from the record's DynamoDB table
(`services/content_source.py`), and only when the record belongs to the
message's customer. A deleted record embeds nothing. A batch whose record
changed after planning is skipped, because the save that changed it queued its
own run. A data type without a source table (email) would carry its text, so
nothing accepts it: `/encode-notes` refuses it with 400
`DATA_TYPE_NOT_ACCEPTED`, the trigger deletes such a message from the queue
without starting an execution, and parse-and-chunk plans no batch for it.

Use realtime when content must be searchable immediately. Cost profile: the
full lambda/Step Functions machinery runs **per document**.

### Batch mode (Voyage only, notes only, customer-level)

Batch mode is **not a request parameter** — there is deliberately no
`processingMode` field on the encode APIs, and the ingestion pipeline has no
batch branch. Per-request batch jobs would cost the full realtime compute plus
batch bookkeeping while embedding a single document; the option was removed so
nobody reaches for it by mistake.

Instead, batch mode is enabled **per customer** by setting
`embeddingMode: "batch"` (and optionally `embeddingModel`) in the customer's
AIConfigPreferences via the genai-proxy-server preferences API / admin panel.
Once set, note saves never hit `/encode-notes` at all:

```
genai-proxy-server (note save)
  └─ flags note in CustomerNotes: embedding_status = "pending"  (sparse GSI)

every 30 min: accumulate_voyage_notes_lambda
  └─ sweeps ALL pending notes (≤ 2000/run), chunks in-process,
     uploads one JSONL to S3 (_staging/), creates ONE Voyage Batch API job,
     records a row in the VoyageBatchJobs table (status = pending)

every 10 min: poll_voyage_batches_lambda
  └─ reconciles in-flight jobs; on completion downloads results and stores
     them via the same store_embeddings logic, marks notes synced,
     resets failed notes back to pending
```

Why it's cheaper: a note save costs one DynamoDB update; the background sweep
cost is flat regardless of volume (50 notes or 2,000 notes = one Voyage job),
and the Voyage Batch API prices tokens at 67% of the synchronous rate. The
trade-off is latency — a note becomes searchable minutes-to-hours after
saving (sweep interval + Voyage batch turnaround + poll interval).

## API

All routes sit behind API Gateway with Auth0 JWT auth. `AuthorizationService`
resolves the caller to a `customerId` the way genai-proxy-server does: the
token's `azp` names the app (`AUTH0_REACT_APP_CLIENT_IDS` /
`AUTH0_ADMIN_PANEL_CLIENT_IDS`, the proxy's lists) and the profile is the
`CustomerProfile` row `(sub, client)`; an `azp` no app claims falls back to
the sub's web-app profile. A missing profile gets 403 `PROFILE_NOT_FOUND`.

The API has no CORS (only genai-proxy-server calls it), a stage-wide throttle
(`ENCODING_API_RATE_LIMIT` / `ENCODING_API_BURST_LIMIT` at deploy, default
50 / 100) and an access log per call (request id, route, status, the token's
`sub` and `azp`, source IP; never a body or query string) kept
`LOG_RETENTION_DAYS` (default 90).

Every route that takes an embedding model accepts a registry model or a
hosted model named by its vendor's convention (`voyage-*` for voyage,
`text-embedding-*` for openai); anything else, including any
sentence-transformer model outside the registry (it would be downloaded and
run in the Lambda), gets 400 `EMBEDDING_MODEL_NOT_ALLOWED`.

### POST /create-collections

Creates the customer's collections for the given model (skips existing ones):
one for memories, one for conversations and one for instructions, which holds
the parts too (a part's rows have an empty `instruction_key` and a `part_key`).
A database without room for all of them keeps and gets those that fit; the
answer is then 409 `VECTOR_DB_FULL` with the kinds in `no_room`.

```json
{ "modelType": "voyage", "modelName": "voyage-4-large" }
```

Omitting the model falls back to the registry default (MiniLM, 384-dim) — 
always pass it explicitly.

On a platform cluster the shared collections belong to every tenant on it, so
only a registry model (`EMBEDDING_MODEL_DIMENSIONS`) may define one, at the
registry's dimension: a body `dimension` is ignored and any other model gets
400 `EMBEDDING_MODEL_NOT_ALLOWED`. On the customer's own cluster an explicit
`dimension` still wins. The route has its own API Gateway throttle
(`ENCODING_API_CREATE_COLLECTIONS_RATE_LIMIT` / `_BURST_LIMIT` at deploy,
default 5 / 10). Collections of a model the warm-up refuses are created on
first write, with the dimension of the real vectors.

### POST /encode-notes (and /encode-memories, /encode-conversations, /encode-instructions, /encode-parts)

Accept a single envelope or an array of envelopes; `dataType` (NOTE, MEMORY,
CONVERSATION, INSTRUCTION, PART) picks the processor. snake_case key variants are
also accepted.

```json
{
  "client": "REACT_APP",
  "modelType": "voyage",
  "modelName": "voyage-4-large",
  "chunkSize": 1500,
  "chunkOverlap": 150,
  "data": {
    "note_key": "abc123",
    "note_value": "note text ...",
    "title": "My note",
    "created_at": "2026-08-23T00:00:00Z"
  }
}
```

`chunkSize` / `chunkOverlap` (tokens) are optional per-request chunking
overrides for experimentation. Resolution order: request override →
per-model row in the **EmbeddingModelRegistry** DynamoDB table
(PK `modelType`, SK `modelName`; seed with
`python scripts/seed_model_registry.py`, tune rows without a code deploy;
values cache per lambda process) → code defaults (1000/200).

Responses are 202-style: items are validated and queued; embedding happens
asynchronously.

## Repository layout

```
handlers/
  ingest_notes_lambda.py           # /encode-notes (and the other /encode-* routes) → SQS
  create_collections_lambda.py     # /create-collections
  zilliz_heartbeat_lambda.py       # daily one-row read per customer cluster (free-tier idle suspend)
  trigger_lambda.py                # SQS → starts Step Function
  parse_and_chunk_lambda.py        # chunking step
  create_embeddings_lambda.py      # realtime embedding step
  store_embeddings_lambda.py       # Milvus insert + CustomerNotes sync
  accumulate_voyage_notes_lambda.py# batch mode: 30-min sweep → one Voyage job
  poll_voyage_batches_lambda.py    # batch mode: 10-min reconcile + store
  voyage_batch_store.py            # shared: map batch results → store logic
services/
  authorization_service.py         # JWT (sub, azp) → customerId
  embedding_models.py              # which embedding models a request may name
tests/                             # unittest suite (see Local development)
Dockerfile.*                       # one image per pipeline step (see below)
```

Shared chunking/embedding/model logic lives in the sibling `encoding-library`
package (`encoding_library.utils.embedding_utils`, `model_registry`,
`voyage_batch`, `processors/*`), installed from this repository and never from
an index (`development.md`, "The shared library").

## Local development

```bash
python3.12 -m venv .venv                     # the repository's .python-version
source .venv/bin/activate
pip install --require-hashes --no-deps -r requirements.lock.txt   # what CI tests with
pip install --no-deps -e ../encoding-library                      # edits to it apply at once
```

Handlers can be invoked directly with a synthesized API Gateway v2 event:

```python
import json
from handlers.ingest_notes_lambda import handler

event = {
    "requestContext": {"authorizer": {"jwt": {"claims": {"sub": "<auth0 sub>"}}}},
    "body": json.dumps({
        "client": "LOCAL_DEV",
        "modelType": "voyage",
        "modelName": "voyage-4-large",
        "data": {
            "note_key": "test-1",
            "note_value": "hello world",
            "title": "test",
            "created_at": "2026-08-23T00:00:00Z",
        },
    }),
}
print(handler(event, None))
```

Requires AWS credentials (DynamoDB for auth) and `QUEUE_URL` pointing at a
queue you can write to.

Tests need no AWS access or network (the vector store is faked). From this
directory, with the venv above (the engine's works too):

```bash
python -m unittest discover -s tests -t .
```

## Build and deploy

Each pipeline step is a Docker image (separate ECR repos, built from the
matching `Dockerfile.*`, from the repository's root because each installs
`encoding-library/`: `docker build -f encoding-server/Dockerfile.ingestion .`;
milvus-base first, tagged `milvus-base`, for the two images on it):

| Image | Dockerfile | Backs |
|---|---|---|
| milvus-base | `Dockerfile.milvus_base` | base layer (pymilvus etc.) |
| ingestion | `Dockerfile.ingestion` | ingest-notes lambda |
| parse-and-chunk | `Dockerfile.parse_and_chunk` | parse_and_chunk, trigger lambda |
| create-and-store | `Dockerfile.create_and_store` | realtime embed and store step |
| store-embeddings | `Dockerfile.store_embeddings` | store step + batch accumulator + poller |
| create-collections | `Dockerfile.create_collections` | /create-collections + Zilliz heartbeat (CMD override) |
| index | `Dockerfile.index` | the unified index's write path: indexer, sweep, poll, embed, schema (CMD override); see [development.md](development.md#the-unified-index-the-write-path) |

Infrastructure (lambdas, SQS, Step Function, API Gateway, EventBridge
schedules, `VoyageBatchJobs` table) is defined in `../encoding-server-cdk`:

```bash
cd ../encoding-server-cdk
npm install
VOYAGE_API_KEY=... npx cdk deploy --all   # key is baked into lambda env at deploy time
```

`VOYAGE_API_KEY` must be present in the deploy environment for any voyage
embedding (realtime `create_embeddings`, batch accumulator/poller). Batch-mode
schedules (30-min accumulate, 10-min poll) are EventBridge rules in
`lambda-stack.ts` if you need to tune cadence.

Every Lambda's log group, and the API access log group, keeps events for
`LOG_RETENTION_DAYS` (deploy-time, default 90; never infinite). The Lambda
groups (`/aws/lambda/<name>`) already exist in the accounts, so their
retention is set with `Custom::LogRetention`, not by new LogGroup resources.

The daily Zilliz heartbeat is an EventBridge rule there too. Zilliz suspends a
free cluster after 7 days of inactivity, so the heartbeat runs a one-row query
(scoped to the customer) against every cluster in `CustomerVectorDBConfig`,
outside the Cost and Usage rollup. It can't resume a cluster that is already
suspended: the customer does that from the Zilliz console.

## Key environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `QUEUE_URL` | ingest lambdas | SQS ingestion queue |
| `STATE_MACHINE_ARN` | trigger lambda | Step Function to start |
| `ZILLIZ_ENDPOINT` / `ZILLIZ_TOKEN` | store, poller, create-collections | global Zilliz cluster (per-customer override via `CustomerVectorDBConfig` + KMS) |
| `CUSTOMER_PROFILE_TABLE_NAME` | auth | JWT (sub, azp) → customerId |
| `AUTH0_REACT_APP_CLIENT_IDS` / `AUTH0_ADMIN_PANEL_CLIENT_IDS` | auth | azp → profile client, as on the proxy (unset = the sub's web-app profile) |
| `CUSTOMER_NOTES_TABLE` | store, accumulator, poller | note sync flags / batch queue |
| `NOTES_EMBEDDING_STATUS_INDEX` | accumulator | sparse GSI of pending notes |
| `EMBEDDING_MODEL_REGISTRY_TABLE` | parse_and_chunk, accumulator | per-model chunking params table |
| `VOYAGE_BATCH_TABLE` | accumulator, poller | in-flight Voyage job tracking |
| `DOCUMENTS_BUCKET` / `STAGING_PREFIX` | accumulator, poller | batch payload staging + per-note documents |
| `VOYAGE_API_KEY` / `OPENAI_API_KEY` | embed lambdas | hosted embedding providers |
| `MAX_NOTES_PER_RUN` | accumulator | notes per sweep (default 2000) |
