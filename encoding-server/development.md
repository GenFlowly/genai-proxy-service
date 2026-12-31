# Encoding Server (Lambdas) — Development Guide

## Python version

The Lambdas run the repository's one Python version, the series in the root `.python-version` (3.12): the `public.ecr.aws/lambda/python` base of `Dockerfile.index`, the lock compiled for it (`--python-version`), and CI (`python-version-file: .python-version`). Make the local venv with the same series (`python3.12 -m venv .venv`); `python3 tools/ci/check-python-version.py .` fails on a pin that names another.

## The shared library

`encoding-library/` is installed from this repository, by path, by the Lambdas and the cloud's engine: `python3 tools/ci/check-installs.py .` (in `security-checks.yml`) fails on a requirement, a Dockerfile, a workflow or a script that would take it from an index, except the Mac engine's, which its `PENDING` lists.

- **The image** builds from the repository's root (`docker build -f encoding-server/Dockerfile.index .`; the root `.dockerignore` names what they may copy). Third-party packages come from the hash-pinned lock (`pip install --require-hashes --no-deps`), then the library from `encoding-library/` with `--no-index --no-build-isolation --no-deps`, built by the setuptools pinned in `encoding-library/requirements-build.lock.txt`. The engine's image does the same.
- **Which third-party packages:** each `requirements*.txt` names the folder with the extras that image needs (`requirements-index.txt` here; `[legacy,zilliz,prometheus]` in the engine's), and its lock holds what those extras resolve to, without the library. After changing a `requirements*.txt` or an extra in `encoding-library/pyproject.toml`, recompile the locks that use it: each lock's header has its command, run from the lock's service folder (`encoding-server/`, `genai-engine/`), and uv keeps every version that need not move.
- **A push that changes `encoding-library/**`** runs both deploys (`*-encoding-server.yml` for the Lambdas, `*-proxy-server.yml` for the engine) and `publish-encoding-library.yml`. The two deploys finish at different times, so for some minutes the Lambdas and the engine run different versions of the library: what one writes, the other's version before and after the change must be able to read. The Mac's engine gets a change with its next package.
- **Working on it:** `pip install --no-deps -e ../encoding-library` in the service's venv (or `-e '.[dev]'` in `encoding-library/` for its own tests): the service then runs the source as you edit it.
- **The token encoding:** the library's chunker counts tokens with tiktoken's `gpt2`, which tiktoken would download on first use. `encoding-library/tiktoken_cache/` holds the two files `encoding_library.core.chunk.recursive.export_encoding()` writes, committed, so no build fetches them; tiktoken checked the downloads they came from against the sha256 its own source pins, and `encoding-library/tests/test_tiktoken_cache.py` exports them again and compares. The Lambdas' image and the engine's hold them in `/opt/tiktoken_cache`; `RAG_TIKTOKEN_CACHE_DIR` names that folder once a host runs the library's core. Each image's build loads the encoding from there, with no network, which checks the token table against the sha256 in its manifest.

**On the Mac.** The Mac's engine package carries `encoding-library/` as it is in the checkout it is built from (`genai-engine/hosts/mac/README.md`). Nothing here installs `genflowly-encoding-library` from PyPI. It is published there for other projects: `publish-encoding-library.yml` uploads a version once, on the push that first carries its number.

## Observability: metrics & logging

Metric naming, allowed dimensions and the canonical metric list are pinned in the repo-wide conventions doc — see the "Observability" section of `genai-proxy-server/development.md`. This page covers how to emit them from the lambdas.

Use the shared util from `encoding_library.observability`. In a Lambda every count is **one plain JSON log line**, `{"metric": "index_events_total", "value": 1, "operation": "upsert", ...}` (the `json_log` backend, chosen by itself). The Grafana dashboards add these lines up with CloudWatch Logs Insights. Nothing here makes a CloudWatch custom metric, because AWS bills each of them every month, one for every set of labels. So never print a line with an `_aws` key and never call `PutMetricData` (`encoding-library/tests/test_metric_log_lines.py` holds the library to the first).

Checklist for every lambda handler in this service:

```python
from encoding_library.observability import count, setup_logging, track
from services.content_logging import default_log_level

setup_logging("encoding-server", level=default_log_level())   # module level: JSON log lines
logger = logging.getLogger()

@track("my_operation")                    # -> my_operation_total{status} + _duration_seconds
def handler(event, context):
    ...
    count("index_events_total", operation=event_name, result="done")
```

**Swallowed failures must still count.** If you catch and go on, emit a counter in the except block. A failure that is only told in words is on no dashboard.

**Logging**: emit structured context via `extra={...}` (rendered as JSON fields) for anything a CloudWatch Logs Insights query might filter on. Never rely on the wording of a message for an alert: that's what the counts and AWS's own metrics are for.

**Production logs problems only — and never user content.** Repo-wide policy: `genai-proxy-server/development.md` → "Logging policy". `services/content_logging.py` has the level: `default_log_level()` gives WARNING in production and INFO elsewhere, by `APP_ENV`, which the CDK sets from the deploy's `STAGE` (`LOG_LEVEL` overrides it). A line names a code: never a customer, an item, a word or an exception's message.

## Third-party calls: retry with exponential backoff

Every outbound call to a vendor or a cluster goes through the library, which tries again (`encoding_library.utils.retry`). Each retry emits `retry_attempt_total{operation}`; giving up emits `retry_exhausted_total{operation}`.

- **Milvus/Zilliz**: `get_milvus_client()` already returns a retry-wrapped client — use it, never construct `MilvusClient` directly.
- **boto3 (SQS, DynamoDB, Parameter Store)** has its own built-in backoff — don't double-wrap.

## The unified index: the write path

It is the only way anything is embedded in the cloud. The proxy sends an event for what a customer saves or deletes
(`genai-proxy-server/development.md`, "Telling the index"), and the vectors go into the collections named in
`encoding-library/README.md`. Setting a stage's database up is the owner's (`postgres/README.md`). Each run of a worker
notes in `rag.rag_sign_ins` that it reached the database: the engine searches only a database that this stage's own Lambdas
write to. The design is in `encoding-library/README.md`; the Lambdas here (`handlers/index_*_lambda.py`) wire it up.

```
proxy ── event (ids only) ──> index-events queue ──> indexer ──> Postgres (the words, at once)
                                   │  ▲                  │
                       5 failed    │  └─ second pass ────┤  instructions, parts: vectors at once
                       tries ──> DLQ + alert             └─ conversations, memories: the queue table
                                 (the sweep returns them)            │
                      sweep (30 min) ── batch jobs ──> vendor <──────┤
                      poll (10 min) ── results, and what waited 12 hours ──> the customer's vector database
                      embed (5 min) ── vectors a save could not make at once ──┘
```

| Event | What the indexer does |
| -- | -- |
| `upsert` | reads the item, writes its words, makes or queues its vectors. No record: removes it |
| `delete` with `itemKey` | removes the item if its record is gone |
| `delete` with `parentKey` only | removes every exchange of the conversation. When the chat is still there, nothing of it is removed, and its exchanges are indexed again. The proxy has no way to restore a deleted chat |
| `delete-vectors` | "Delete my indexed chats": the vectors go, the words stay. Chats that are newer than the event are indexed again, as far as the customer allows it |
| `delete-customer` | removes everything of the customer, and has the vendor delete their batch jobs |
| `queue-missing` | queues the items without vectors: after a first key, a new model, a first vector database, or a yes to "Search my chats by meaning". Also after a replaced key: it ends the wait the old one earned. The proxy sends it once, after the change is stored. Once it has worked, the indexer looks again by itself 15 minutes later, for what was being saved at that moment. While a move to another model family waits for the customer's answer (`embeddedFamily` of their preferences is another family than their model's) the proxy sends none, and one under way queues nothing: items with older vectors are embedded again only when they ask |
| `reindex` | sent for a whole customer when they ask for their older items to be embedded with a model of another family, or when an admin asks. Looks at every item the customer has, or at those of one `kind`, as if each had just been saved. While a move to another model family waits for the customer's answer, also one that comes in the middle, items with older vectors of their text of now keep these and get their words only; while the customer's key can't be read, such an event fails and comes again. With `kind: conversation` and `parentKey` at the exchanges of one chat: the indexer's own, after a `delete` that found the chat still there |

- **Every deletion has a second pass** 15 minutes later, for what a Lambda that was killed while it wrote has left. It
  removes only what has no record any more (`services/index_deletes.py`).
- **A reindex** (`services/index_reindex.py`) reads the customer's records, a page of 2,700 at a time, and sends one
  `upsert` for each: three a second. 10,000 items take about an hour. An item that is as it was costs no embedding, also
  when the vector database was away as it was looked at: the workers look there again before they buy. One without words
  or vectors gets them, one that was given up is tried again. A reindex ends no wait (`queue-missing` does), and does
  not look for what is in the index without a record. When the customer's key can't be read, the words are
  written all the same, and the event comes again for the vectors. If what is stored is broken it does not: the
  `queue-missing` of a new key finds those items.
- **Reindexes do not hold up saves.** The upserts of all customers' reindexes have one message group, `reindex`. SQS
  hands out the messages of a group that has many in work after everybody else's, so ten customers at once are no more
  in the way than one. It does not run them one after the other: each sends three a second, and together they wait.
- **How far a customer's deletion is** stands in the queue table (`services/index_progress.py`): one row, `pk =
  deletion#<customerId>`, `sk = deletion`, for the event with its `occurredAt`. `open` lists the parts that are not done.
  A later `delete-customer` starts the row anew, and what an earlier one finishes then changes nothing. What the proxy
  makes of it is [below](#deleting-a-customer).
- **Consent.** "Search my chats by meaning" (`CustomerPreferences.indexChats`) decides whether a chat's text goes to a vendor.
  Only a stored yes does. The words are written either way.
- **Model and key** follow the library's rule (`core/account_model.py`), which is the search's and the proxy's too, with
  `EMBEDDING_DEFAULT_MODELS` as there.
  Without a key or a vector database of their own a customer's items have words only. Platform keys are not used here.
  Items whose model `EmbeddingModelRegistry` does not have yet have their words too, and wait for it.
- **Usage** is written at the model's list price, and for a batch job at the vendor's share of it (`BATCH_PRICE` in
  `services/index_customers.py`).
- **Batch jobs of a deleted customer** hold their texts at the vendor. Each is deleted with the stored key of its own
  vendor, also of one the customer does not use any more. A vendor may still be stopping a job, or refuse the key, or
  fail. The deletion then asks again every 15 minutes for a day, which is no failure and raises no alert. After that the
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
  first write of a vector size makes the collection and may take 90. Every AWS call ends in some 20 seconds
  (`services/index_aws.py`).
- **A customer with two clusters**, their own and one of the platform's, has both cleared by every deletion, ours
  first. One that is away keeps the event, not the other cluster's vectors.
- **One customer's trouble stays theirs.** A run takes one event, so nothing waits behind a cluster that hangs. Whoever
  sends to the queue sets `MessageGroupId` to the customer's id: SQS then hands out the others' events first while one
  customer has many (fair queues).
- **A failed event** comes again after 1, 4, 16 and 60 minutes, then goes to `...-index-events-dlq`, and
  [comes back from there](#failed-events-come-back) by itself.
- **Older vectors** are copied to the collections by size when the sweep's own work is done, up to 500 items or two minutes
  a run, and after a run that was cut short or killed another customer comes first
  (`services/index_copy.py`, and "Older vectors in Zilliz" in the library's README). How far a customer's copy is stands in
  the queue table (`pk = copy#<customerId>`, `sk = copy`), and `done` ends it for good. One that cannot go on, as in a
  full cluster (`VectorStoreFull`), is tried again after half an hour, then after twice as long each time, a day at most
  and with a full cluster an hour.
  Nothing else waits for it. The customer's deletion takes the row first. Nobody drops a collection but the owner.
- **How a customer's items stand** is told by the Lambda `encoding-service-<stage>-index-status-lambda`
  (`services/index_status.py`): counts, times and codes from the queue table. It has no route: AWS lets the proxy's
  identity call it by its name, and nobody else is given that right. Each worker keeps when its last run ended, and how, in
  the same table (`pk = worker#<operation>`, `sk = run`).
- **Postgres**: the roles, their passwords and what happens without them are in `postgres/README.md`.

What the Lambdas count (a log line each, with the name in `metric`), besides the library's own `rag_*`:

| Metric | Means |
| -- | -- |
| `index_events_total` (`operation`, `result`, `code`) | events taken: `done` or `failed` |
| `index_events_dead_total` (`operation`, `code`, `source`) | events that failed for the fifth time: at the `customer`'s own cluster or vendor, or by a cause of ours (`service`) |
| `index_events_returned_total` | failed events that the sweep sent again |
| `index_events_return_failed_total` (`code`) | sweeps that could not read or empty the dead letter queue |
| `rag_partition_deleted_total` | customers whose first pass is done |
| `index_worker_runs_total` (`operation`, `result`, `code`) | runs of the workers: `done`, `stopped` at the deadline, `failed`, `not_configured` |
| `index_schema_total` (`result`) | `ready`, `not_configured` or `rolling_back`, once per deploy |
| `index_settings_unreadable_total` (`source`, `code`) | times a customer's settings, key or cluster address could not be read: because KMS or a table failed (`service`), or because what is stored can never be read (`customer`) |
| `index_deletions_unattended_total` | deletions of customers that are open and have not been sent again for two days, counted by each sweep |
| `index_vendor_jobs_left_total` (`code`) | batch jobs of a deleted customer that no stored key can delete at the vendor (`key_missing`) |
| `index_long_holds_total` (`code`) | customers for whom nothing has worked for hours: counted after six or more, and then about once a day |
| `index_copied_items_total` (`result`) | older items the sweep looked at: `copied`, or why not: `has_vectors`, `not_the_items` (no record, or vectors of another text), `waits` in the queue, `not_allowed`, `taken_back` (it changed meanwhile) |
| `index_copies_total` (`result`, `code`) | customers whose copy is `done`, and tries that got no further (`held`): the `code` is `VectorStoreFull`, `NameTaken` or their cluster's failure |
| `index_copy_failed_total` (`code`) | sweeps that could not read or keep how far the copies are |
| `index_usage_unpriced_total` (`vendor`, `model`) | embeddings recorded without a cost: `AIModelCatalog` has no price for the model |

Their tests run over a real Postgres and DynamoDB Local; the command is in `AGENTS.md`.

### Runbook

**Where to look**

- **Numbers:** two Grafana dashboards of the stage (`observability/grafana/`): "Unified RAG write path" charts the
  counts above, "Unified RAG search" the engine's searches. The first reads logs each time a row is opened and doesn't
  refresh by itself: use the refresh button.
- **Logs of the Lambdas:** CloudWatch, `/aws/lambda/encoding-service-<stage>-index-<lambda>-lambda`, where `<lambda>` is
  `events`, `sweep`, `poll`, `embed`, `status`, `schema` or `heartbeat`. Kept three months (`LOG_RETENTION_DAYS`).
- **Logs of the proxy and the engine:** Fly (`fly logs -a <app>`). No server log is in Loki, so do not look there.

| Line in the log | Says |
| -- | -- |
| `index_event_failed operation= code= try= message=` | one try of an event. After the fifth, the message with this id is in the dead letter queue |
| `index_events_returned events=` | so many failed events were sent again |
| `index_worker operation= report=` | what a run of a worker did, in counts |
| `index_worker_skipped operation= code=` | there is no parameter with the address of Postgres yet (`postgres/README.md`) |
| `index_target_unreadable code=` | a customer's settings, key or cluster address could not be read |
| `index_consent_unreadable code=` | "Search my chats by meaning" could not be read, or is neither yes nor no (`index_chats_unreadable`) |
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

Any count, here the runs by result:

```
filter metric = "index_worker_runs_total"
| stats sum(value) by operation, result
```

#### The alerts

There are no CloudWatch alarms. Grafana has four rules on the index, for production only
(`observability/grafana/alerts/alerts-production.json`). They reach a person only once a contact point is set in Grafana
(`observability/grafana/README.md`, "Alerts").

| Alert | Means | Do |
| -- | -- | -- |
| Saved items are stuck | events have stood ready for more than ten minutes, twice in a row: what is saved cannot be found | look whether the indexer runs, is throttled, or hangs on Postgres |
| Saved items failed | events failed five times, whoever caused it. On until the dead letter queue is empty | the `code` under "Failed events by code"; repair the cause; [they come back](#failed-events-come-back) by themselves |
| A Lambda of the search index is failing | a run ended with an error or was cut off at its time limit within the last hour. The alert names the Lambda | the code in its log. For `schema`: `postgres/README.md`. A killed run writes no code: the last line before the cut |
| The search database is unreachable | the engine has had no answer from it for ten minutes | whether the Supabase project is paused or down; the code of `rag_not_ready` in the engine's log |

While a stage has no database yet, the first two are quiet, though events do fail then: the rules ask the `embed` Lambda's
log whether it ended with `not_configured`. The last one is quiet too: the engine calls a database unreachable only when it
has the address of one. After the set-up "Saved items failed" can come on, until the events from before it have returned.

The first three are looked at every 15 minutes, because each look at CloudWatch costs (`observability/grafana/README.md`).

#### What no alert tells

Look at the dashboard "Unified RAG write path" now and then, and after a deploy:

| Chart | When it shows something | Do |
| -- | -- | -- |
| Runs of the workers by result | for hours no `done` of `sweep`, `poll` or `embed_pending` | none at all: its schedule. Only `failed`: the code. Only `stopped`: more comes in than it can take, or what it waits for is slow |
| Settings or keys that cannot be read | customers' items wait. `service`: KMS or a table refuses the Lambdas (`CustomerPreferences`, `CustomerVendorApiKeys`, `CustomerVectorDBConfig`). `customer`: what is stored can never be read | look first whether it is one customer or all: many at once are a failure of ours, as a wrong KMS key or a proxy that seals wrongly. `index_chats_unreadable`: `CustomerPreferences.indexChats` is neither yes nor no. Any other: a key or cluster address that does not decrypt. The customer has to set it again. Who it is: the `pk` of the rows with an old `queuedAt` in the queue table's `queue-index` (`queue` is `batch#pending` or `sync#pending`) |
| Deletions that nobody sends again | a customer's deletion is open and the proxy has not sent it again for two days: nothing goes on with it | why the proxy does not (UA-766). Who it is: the `pk` of the rows with an old `turn` in the queue table's `queue-index` (`queue = deletion`), when they have `open` |
| Customers on hold for long | nothing has worked for a customer for six hours or more | the `code`: a class name is their vector database, a word like `key_rejected` the vendor. Mostly theirs to repair. `VectorDbEndpointRefused`: its address is not one we connect to, or its name does not resolve, as after the cluster was deleted. With many customers at once, name lookup fails for the Lambdas. The queue table's rows with `sk = hold` and `waits` from 9 on are the customers |
| Errors by code: `unknown_model` | a customer chose a model that `EmbeddingModelRegistry` lacks | add its row. The waiting items go on by themselves within the hour |
| Items given up | after eight tries. Their words are found, their meaning is not | the `code`. Repair the cause, then [reindex](#reindex-a-customer) |
| Errors by adapter and operation: `batch_off` | nobody can read the results of a model's batch jobs, so for a day none are sent and its items cost the full price | its `code` |
| Batch jobs left after a deletion | a deleted customer's batch jobs, with their texts, are left at a vendor, because no stored key can delete them | nothing: the vendor deletes them after 30 days. Whoever deleted the customer may have to know |

#### Failed events come back

`services/index_returns.py`: once the index answers, the `sweep` Lambda sends the events of the dead letter queue to the
index's queue again. An event waits there for six hours, and after each further failure twice as long: it returns after
about 6, 12, 24, 48, 96 and 192 hours. While the database is away or not set up, none is sent.

- **The limit** is 14 days from the save or deletion the event tells of. An event that is older stays in the dead letter
  queue, with the alert on, until SQS drops it 14 days after it was last put there.
- **What a person does:** find the code in the log by the message's id, and repair the cause. Nothing has to be moved by
  hand, and nobody has a right to: the queue takes messages from the proxy, the indexer and the sweep only. Of the messages
  that stay (SQS console, `encoding-service-<stage>-index-events-dlq`, "Poll for messages"; they hold ids and times, no
  texts) a lost `upsert` is made up for by a [reindex](#reindex-a-customer). The proxy sends an open deletion of a customer
  again. Of any other deletion the item may be left in the index, which a reindex does not find.
- **The order does not matter**, and neither does an event that has been overtaken: the indexer reads what is there now. A
  late `delete-vectors` still takes all vectors of the chats, and then has those that are newer than itself indexed again.

#### Reindex a customer

After items were given up or events were lost: the admin panel's page of the customer, "Search index". It costs nothing for
items that are as they were, and takes about an hour for 10,000. Several customers' reindexes share what the saves leave free,
so they take longer and the saves do not. The alert "Saved items are stuck" may be on meanwhile. It is at work while the dashboard's "Events
by result" shows `reindex done` and many `upsert done`.

#### Switch a kind between batch and direct

`TYPE_MODES` in `encoding-server-cdk/lib/index-lambda-stack.ts` sets `RAG_TYPE_MODES` for all of the Lambdas:
`<kind>:<sync|batch>`, separated by commas. `sync` makes the vectors when the item is saved, at the full price. A kind
that is not listed is `batch`: its vectors come with the next batch job, at the vendor's lower price, or after 12 hours
without one. Change it there and deploy, not in the Lambda console, where the next deploy undoes it. With a value that
is not of this form every run fails.

What already waits keeps the way it was queued with, until it is saved again or the customer is reindexed.

### The stacks of the earlier pipeline

No deploy makes or removes them any more. Until a person deletes them, for each stage, they run without being used. Do it once
the first deploy without them is through.

1. **Look first** whether the deployed stack keeps its tables. The index and the proxy need `EmbeddingModelRegistry`. Both
   tables this prints, that one and `encoding-service-<stage>-voyage-batch-jobs`, must say `Retain`. If not, stop.

   ```sh
   aws cloudformation get-template --stack-name encoding-service-LambdaStack --query TemplateBody --output json \
     | jq '(if type == "string" then fromjson else . end).Resources[] | select(.Type == "AWS::DynamoDB::Table")
           | {name: .Properties.TableName, kept: .DeletionPolicy}'
   ```

2. **Take the API off its own address.** A custom domain that a person mapped to the API stops `ApiGatewayStack` with
   `DELETE_FAILED` on its `Stage`. This deletes the mappings to this API only:

   ```sh
   API=$(aws cloudformation describe-stack-resources --stack-name encoding-service-ApiGatewayStack \
     --query "StackResources[?ResourceType=='AWS::ApiGatewayV2::Api'].PhysicalResourceId" --output text)
   for domain in $([ -n "$API" ] && aws apigatewayv2 get-domain-names --query 'Items[].DomainName' --output text); do
     for id in $(aws apigatewayv2 get-api-mappings --domain-name "$domain" --query "Items[?ApiId=='$API'].ApiMappingId" --output text); do
       echo "$domain $id" && aws apigatewayv2 delete-api-mapping --domain-name "$domain" --api-mapping-id "$id"
     done
   done
   ```

   The domain itself, its certificate and its DNS record in Cloudflare have no use after that.
3. **Delete them in this order**, since each uses what the next ones export. Wait for each to be gone.

   ```sh
   for stack in ApiGatewayStack StepFunctionsV2Stack LambdaStack SqsStack; do
     aws cloudformation delete-stack --stack-name "encoding-service-$stack" &&
       aws cloudformation wait stack-delete-complete --stack-name "encoding-service-$stack" || break
   done
   ```

   It stops at a `DELETE_FAILED`. With "concurrent update operation" (409) as the reason, start it again: it goes on where it was.

   With `SqsStack` go the earlier queue, its dead letter queue and what is in them.
4. **What stays:** the two tables of step 1, which then belong to no stack; the table `VectorSyncPending`; the buckets
   `encoding-service-<stage>-bucket` and `genflowly-<stage>-customer-documents`; the vectors of the customers.
5. **Last, the five earlier image repositories.** `lib/ecr-stack.ts` keeps them, and their `exportValue` lines, only for these
   stacks: take both out, and those of `lib/s3-stack.ts`. Where they are kept after that deploy, as on production,
   `aws ecr delete-repository --force --repository-name <name>` removes one.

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
   what is open. When an open deletion has not been sent for two days, the dashboard's chart "Deletions that nobody sends again"
   shows it until the row expires. An event is in the dead letter queue after some 80 minutes, and comes back from there a few times
   at most; the row expires 30 days after the deletion began. A deletion that is sent again goes on with the parts that are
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
| Its right to | comes with the proxy's sending (`FlyioIamStack`); the queue's own policy lets it in already | is there (the Lambda's permission) |
| Answer | 202. The end is not announced: the status shows it | the Lambda's, as it is. It takes up to 30 seconds after a pause, so the client waits longer than that |
| Refuse | a `kind` that is none of the four; a second one while the first may still run (three items a second); one while the customer has not decided about older items (`409 ADMIN_REINDEX_OLDER_ITEMS_UNDECIDED`) | an id that is no customer's. The Lambda answers `{"v": 1, "refused": "<code>"}` to it, and to a request with other fields |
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
`key_rejected` their vendor), `waits` in a row, and `until`. A copy of older vectors that cannot go on is told there too,
though nothing else waits for it. `workers` has the last run of `sweep`, `poll` and
`embed_pending`: `at`, `result` (`done`, `stopped` at its deadline, `failed`, `not_configured`) and, when it failed,
`code`; null before the first one. A run that was cut off leaves the one before it, so an old `at` is a warning too:
they run every 30, 10 and 5 minutes. Every time is in UTC.
