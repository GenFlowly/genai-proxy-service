# encoding-library

This library makes a customer's items searchable. It cuts text into pieces, turns the pieces into
vectors, stores both, and searches both.

This README is the source of truth for search and embedding work in this repository. If the code and
this file disagree, one of them is a bug: fix it in the same change. `AGENTS.md` beside it holds the
rules for changing the code.

- [1. What it is](#1-what-it-is)
- [2. How it is built](#2-how-it-is-built)
- [3. Decisions](#3-decisions)
- [4. How to use it](#4-how-to-use-it)
- [5. Configuration](#5-configuration)
- [6. How to change it](#6-how-to-change-it)
- [7. What the host does](#7-what-the-host-does)
- [8. Known limits](#8-known-limits)
- [9. Security](#9-security)
- [10. What a new version changes for a host](#10-what-a-new-version-changes-for-a-host)

## 1. What it is

**Who uses it.** A *host* is a program that uses the library.

| Host | Its job | On the core | Still uses of the earlier API |
| -- | -- | -- | -- |
| Index Lambdas (`encoding-server/`) | write the cloud's indexes | yes | keys and clusters |
| Cloud engine (`genai-engine/hosts/cloud`) | search the cloud's indexes | yes | keys, clusters, deletions, usage, and embeddings that are not the index's |
| Mac sidecar (`genai-engine/hosts/mac`) | write and search, on SQLite, offline | yes | |
| A later desktop app | the same as the Mac | | |

- The projects are those of Linear initiative I-11, "Unified RAG".
- The *earlier API* is `utils/`, `chunkers/`, `processors/` and `models/`. The Lambdas and the engine use parts of
  `utils/`. `processors/` is what the tests hold the rows of the stored collections to. Project 5 removes it. Do not add to it. (`utils/retry.py` stays: the adapters use it.)

**Goals.**

- One implementation of chunking, embedding, batching, indexing and search. No second copy in a host.
- No tie to one vendor. A vendor or a store is one module, and it can be replaced.
- Offline works like the cloud: the same chunks, the same words, the same ranking rules.
- An item is found by its words as soon as it is saved. Search by meaning follows.
- Vendors' batch endpoints are used where the wait is fine, because they cost less.

**Words used here.**

| Word | Meaning |
| -- | -- |
| partition | whose data it is: a customer id in the cloud, an account on the Mac |
| kind | a type of item, such as `memory` or `conversation`; the host names them |
| item | one memory, one instruction, one exchange of a conversation. A `Doc` is an item handed to the library |
| chunk | a piece of an item's text, about 1,000 tokens long. A token is a word or part of a word |
| vector | a list of numbers that stands for a chunk's meaning. *Embedding* is making it |
| cosine | how close two vectors are: 1 is the same direction, 0 is unrelated |
| text index | the store that finds chunks by their words |
| vector index | the store that finds chunks by their meaning |
| target | the embedding model a partition uses, and its key (`EmbedTarget`) |
| sync, batch | embed now with a normal call, or later in a vendor's batch job |
| port | a Python `Protocol` that says what a store or a vendor must do. An *adapter* is a class that does it |

## 2. How it is built

### The packages

```
encoding_library/
├── core/                 the algorithms and the ports; imports only the standard library
│   ├── rag.py            Rag, the one object a host builds
│   ├── config.py         the RAG_* variables; nothing else reads the environment
│   ├── account_model.py  which model an account embeds with: one rule for writing and for searching
│   ├── registry.py       what is known about a model: size, chunk sizes, floor, prefixes
│   ├── types.py          Doc, Chunk, Hit, Item, EmbedTarget
│   ├── metrics.py        the metric names and the labels they may carry
│   ├── records.py        port: the items themselves, the source of truth
│   ├── chunk/            the one chunker
│   ├── index/            ports: the text index, the vector index
│   ├── embed/            ports: a vendor, its batch endpoint; how calls and jobs are sized
│   ├── pipeline/         save, delete, sweep, poll; ports: the queue, the jobs
│   ├── search/           words of a query, the hybrid search, the policies
│   └── net/              the only outbound HTTP client; how long its requests may take
├── adapters/             one module per vendor or store
├── observability/        metrics (log lines in a Lambda, else Prometheus) and JSON logs
└── utils/ chunkers/ processors/ models/      the earlier API
```

| Port | Cloud adapter | Mac adapter | In memory (tests) | Conformance suite in `tests/conformance/` |
| -- | -- | -- | -- | -- |
| `TextIndex` | `PostgresText` | `SqliteText` | `MemoryText` | `text_index.py` |
| `VectorIndex` | `ZillizVectors` | `SqliteVectors` | `MemoryVectors` | `vector_index.py` |
| `RecordStore` | `DynamoRecords` | `SqliteRecords` | `MemoryRecords` | `record_store.py` |
| `PendingStore`, `JobStore` (the queue) | `DynamoPending`, `DynamoJobs` | `SqlitePending`, `SqliteJobs` | `MemoryPending`, `MemoryJobs` | `pending_store.py` |
| `Vendor` | `VoyageVendor`, `OpenAIVendor` | `OnnxVendor` (local models) | `HashVendor` | `vendor.py` |
| `BatchEmbedder` | `VoyageBatch`, `OpenAIBatch` | none | `HashBatch` | `batch_embedder.py` |
| `ModelRegistry` | `DynamoRegistry` | `ManifestRegistry` | `StaticRegistry` | none |
| `Transport` | `DirectTransport` | `GatewayTransport` of the engine (`hosts/mac/embed_gateway.py`): the app's gateway | | none |

- `adapters/s3vectors.py` is a stub for Amazon S3 Vectors. It has never called AWS and is not used.
- A vendor without a batch endpoint still works in batch mode: the sweep embeds the rows itself, with
  normal calls.

### Where the vectors are

In the cloud a customer has a Zilliz cluster of their own, and a free one takes five collections. So there is one
collection for each vector *size*, `rag_vectors_1024`, `rag_vectors_1536` and `rag_vectors_3072` for the hosted models,
and every kind, model and customer shares it.

- **Each entry is labelled** with its customer, its kind and its model's *family*: the models that share a vector space
  (`ModelSpec.space`). A model without a family is its own. The exact model stands beside it, for information.
- **`ZillizVectors` sets the filter on customer, kind and family itself**, from the arguments every call must have
  (`partition`, `kinds`, `spec`). No caller passes a filter, so none can leave one out: two models of one size, two
  customers and two kinds never see each other's entries. `kinds=None` means every kind of that customer and family.
- **An entry's id names the same three**, the item and the chunk: Milvus deletes by id, so entries that differ in a label
  must not share one.
- **A collection of that name that is not ours** (another shape, or another description) is never read, written or
  cleared. A write raises `NameTaken`, and the customer is on hold with that code.
- **A cluster without room** for the collection raises `VectorStoreFull`. The customer is on hold with that code: their
  items are found by their words and wait, and nothing is bought meanwhile.

The Mac keeps its vectors in SQLite, where a row has the same labels.

**The collections of before** are one for each type and model (`conversation_voyage_4_large`). Nothing writes to them,
and no search reads them. A deletion clears them, and the host
[copies their vectors once](#older-vectors-in-zilliz). The library never drops one.

### The cloud write path

The Lambdas around it, their queue and their alerts: `encoding-server/development.md`.

```
item saved ─▶ Lambda ─▶ rag.ingest(doc)
                          1. cut the text into chunks
                          2. write the chunks to the text index (Postgres)    found by words from here on
                          3. write a row to the queue (DynamoDB)
                          4. sync kind:  call the vendor ─▶ write the vectors (Zilliz) ─▶ close the row
                             batch kind: stop here

every 30 min   rag.sweep()           queue ─▶ a vendor batch job per customer
every 10 min   rag.poll()            finished job ─▶ write the vectors ─▶ close the rows
                                       ─▶ ask the vendor to delete its copy
                                     waited over 12 h and in no running job ─▶ embed with a normal call
every 5 min    rag.embed_pending()   sync rows that could not be embedded when they were saved
```

Before each of these sends a text or stores a vector, it asks the host whether that customer allows it
(`may_embed`, see [Consent](#consent)).

### The read path

The Mac and the cloud engine both search with it (`genai-engine/development.md`).

```
query
  ├─ words ───▶ text index ─────────────────────▶ keyword hits
  └─ meaning ─▶ embed the query ─▶ vector index ─▶ drop hits under the floor,
                                                  and leftovers of edited items
both lists ─▶ fuse by rank ─▶ record store: add titles, drop hidden items ─▶ results
```

- *Fuse by rank* is reciprocal rank fusion: an item scores `1 / (60 + its rank)` in each list, and the
  two scores are added. An item that both lists hold rises.
- Two hits by meaning whose cosines round to the same thousandth are a tie, and their keys decide which comes
  first. So one search gives one order, whatever a store rounds in the last digits. Two hits on either side of a
  rounding step can still change places. And a store cuts its own list to `top_k` before the library sees it, so
  at that edge the store decides which hit is in. The floor and the score of a result use the cosine as it is.
- An item saved before the text index existed has vectors only. It is found by its meaning when the record store
  still shows it. Its text comes from the vector store.
- The part by meaning never fails a search. If the key, the vendor or the vector store does not
  answer, the search goes on by words. `result.mode` says what the answer was made from, and
  `result.part_failed` that a part of it is missing.

### The Mac path

- The host is `genai-engine/hosts/mac` (`rag.py`, `search.py`, `indexer.py`).
- The calls are the same as in the cloud: `ingest`, `search` and `delete`. A save writes the words and queues the item,
  and `embed_pending` in a loop of the sidecar makes the vectors while the Mac may work. There are no batch jobs, so no
  `sweep` and no `poll`.
- Text index, vectors, queue and items are in one SQLite file.
- A local model makes the vectors, so there is no network and no key. The account's vendor key can be
  used instead. That is off by default.

## 3. Decisions

| Decision | Why |
| -- | -- |
| Lambdas own every cloud write | One writer means one queue, one set of retries, and one place to check. |
| One chunker for every model, the Mac's included: the recursive splitter, 1,000 tokens with 200 of overlap | A text has the same chunks on every host. The cloud's stored vectors were made from these chunks, so they stay valid. A model whose limit is under 1,000 tokens gets smaller chunks. |
| The text index is Postgres in the cloud and SQLite on the Mac | The cloud already has a Postgres (Supabase) covered by a BAA, the contract HIPAA asks for. SQLite needs no server. The library cuts the words itself, so both stores find and rank the same. |
| Old items are not copied into the text index (owner, 2026-12-26) | The vectors the customer already has find them. An item enters the text index when it is saved again. Until then only its owner finds it: for whoever it is shared with, words are all there is. |
| A shared item is found by its words only (2026-12-29) | Its vectors are in its owner's cluster. Asking there would send one customer's question to another's server, and let a slow or missing cluster of theirs fail the search. |
| In Zilliz one collection for each vector size, and labels on each entry (UA-879) | A customer's free cluster holds five collections, and the hosted models need three sizes. One collection for each type and model filled it with a second model. The library sets the labels' filter itself, so that sharing a collection mixes nothing. |
| The label is the model's family, not the model | A family's models share a vector space, so a switch within one embeds nothing again. Vectors of two families of one size say nothing about each other. |
| Older vectors are copied, never made again, and no search reads the collections of before | A vector stays valid wherever it is kept, and a second place to search would stay for good. Until its copy, an older item is found by its words only, if the text index has it. |
| No stemming: `run` does not find `running` | Stemming follows one language's rules and damages names and codes. Search by meaning covers other forms of a word. |
| Hybrid search everywhere: words and meaning | Words find names, codes and rare terms. Meaning finds the same idea in other words. |
| The similarity floor is applied before the two lists are fused | The floor judges a cosine. A fused score is only a rank, so a floor on it means nothing. |
| In the knowledge tool and in memory recall, a hit found by words alone needs two matching words | One shared word is too weak a reason to put a text in front of a model. |
| Batch for conversations and memories. Immediate for instructions and parts | Batch costs less, and the item is already found by its words. Instructions and parts are few, and people use them right after saving. |
| A cutoff of 12 hours | No item waits for a cheap batch without end. After the cutoff it is embedded with a normal call. See [Known limits](#8-known-limits) for the exceptions. |
| Vectors made on the Mac never sync to the cloud | The cloud embeds synced items itself, so it has one writer and one model per customer. The text is embedded twice, and that cost is accepted. |
| Python 3.12, and 3.11 until the Mac app is on it | One version on every host, so one tested library runs everywhere. Until then the whole suite runs on 3.12 (`encoding-library-tests.yml`), and without the services also on 3.11 and 3.13 (`publish-encoding-library.yml`). |
| Hosts install the library from this repository, never from PyPI. The cloud's engine and the Lambdas install the checkout's folder; the Mac app's package build copies its source in (`desktop-app/scripts/engine/build.js`) | A host always runs the library of its own commit. |
| Contextual models (`voyage-context-*`) are supported. They read 25 chunks of a document at a time | Such a model reads a chunk together with its neighbours. The stored vectors were made 25 chunks at a time, and another number would give other vectors. |
| "Search my chats by meaning" is about the embedding of stored chats only. With it off, a chat is still found by its words, but its text goes to no vendor and it has no vectors | Embedding sends the text to a vendor. The text index does not. |
| Own keys only (the owner's rule). The index and the search embed with the customer's own key and never with a platform key | An account without an embedding key of its own is searched by words. Both sides follow the rule, so neither has vectors that the other does not know of. |
| "Search my chats by meaning" does not cover questions (owner, 2026-12-27). What a customer searches for is embedded with their own key, whatever the setting says, and the library does not store it | Memories can be found by their meaning, also by a customer whose chats are not embedded. |
| The library asks the host for that setting at every step of an item's embedding: when it is saved, before it is sent, and before its vectors are stored | An item can wait a day in the queue, and the customer may change their mind meanwhile. The library knows no settings; the host answers (`may_embed`). |
| A customer's trouble is judged by a real embed or a real write, never by a batch job that cannot be read | One unreadable job must not stop the customer's other items. |

## 4. How to use it

The Python blocks in this file run in order, as one program, in `tests/test_readme_examples.py`. They
use SQLite and `HashVendor`, a stand-in vendor that needs no model and no network.

### Build a `Rag` and register the kinds

```python
from encoding_library.adapters.memory import HashBatch, HashVendor
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.adapters.sqlite_vectors import SqliteVectors
from encoding_library.core import ModelSpec, Rag, RagConfig, StaticRegistry

db = Database(":memory:")  # a host gives a file path
batch = HashBatch()
vendor = HashVendor(batch=batch)
model = ModelSpec(id="hash/demo", vendor="hash", name="demo", dims=64, max_tokens=8000, floor=0.3, batch_capable=True)

usage = []


def on_usage(partition, spec, tokens, calls, input_type, mode):
    usage.append((partition, spec.id, tokens, input_type, mode))


switched_off = set()  # a host reads its settings table


def may_embed(partition, kind):
    return (partition, kind) not in switched_off


rag = Rag(
    RagConfig(),
    text=SqliteText(db), vectors=SqliteVectors(db), pending=SqlitePending(db), jobs=SqliteJobs(db),
    vendors={"hash": vendor}, registry=StaticRegistry([model]), on_usage=on_usage, may_embed=may_embed,
)
rag.register_kind("memory")                    # batch, the default
rag.register_kind("instruction", mode="sync")  # embedded in the save
rag.validate()                                 # fails when RAG_TYPE_MODES names a kind nobody registered
```

- Only `text` and `may_embed` are required. Without `vectors`, `pending` or a target, items are found by words only.
- `records` is the store of the items themselves. With it, results get titles, and items that are
  deleted or archived are dropped.
- `on_usage` runs after every embed a vendor answered, for documents and for queries. The host records
  the cost there. `tokens` is `None` when the vendor gave no count. `mode` is `batch` for a batch job, which costs less,
  and `sync` for normal calls. A function without a parameter of that name is called without it.
- `may_embed` says whether a customer's items of a kind may be embedded. It is required. See [Consent](#consent).
- `batch_capable` lets a model use its vendor's batch endpoint. Without it, a batch item is embedded with
  normal calls inside the sweep.

### Save an item

```python
from encoding_library.core import Doc, EmbedTarget

target = EmbedTarget("hash/demo", key="the customer's vendor key")

report = rag.ingest(Doc("customer-1", "memory", "memory-1", "Call the dentist on Tuesday", version=1), target=target)
assert report.queued  # its vectors come with the next batch

result = rag.search(["customer-1"], "dentist")
assert [item.key for item in result.items] == ["memory-1"]  # found by its words already
assert result.mode == "keyword_only"
```

- The target goes with every call. The library never looks up a model or a key. On the Mac the key is
  `None`.
- **Without a target nothing is queued.** The item stays found by words only until `queue_missing`
  queues it (see [Items without vectors](#items-without-vectors)).
- **A model the registry does not have costs no words.** The item is found by them at once, and `report.queued` says
  that it waits. The customer is on hold with the code `unknown_model`. Every pass looks again, and embeds the item once
  the registry has the model. The item is cut as for no model: 1,000 tokens a chunk
  (see [Known limits](#8-known-limits)).
- `saved_at` is the time of the save, in epoch seconds, when the host's event has it. The metric
  `rag_text_index_lag_seconds` counts from it.
- `ingest` never fails because of a vendor or because the vector store is away. The item waits in the queue
  (`report.queued`), and the customer is on hold after the vector store failed. While that lasts, a save buys no
  vectors and does not ask the vector store. `ingest` does raise when the text index, the queue or the record store is
  away. Make the same call again then.
- **The same save made again buys nothing.** `report.unchanged` says that the vectors made from these very chunks are
  there. Another text, version, model or cutting is embedded. A new title alone is shown and not embedded. The two
  exceptions are under [Known limits](#8-known-limits): lost words, and vectors of the earlier API.
- **What waits in the queue is looked for before it is bought.** A save that cannot ask the vector store queues its item.
  The workers ask the store once per page and kind which items have vectors, and then once about each item it names.
  They close the rows of those that have all of theirs. While the store does not answer they buy nothing. For that, a
  failed connection must raise [the right kind of error](#7-what-the-host-does).
- **A short exchange is found by its words, never embedded.** An exchange whose two sides hold fewer than 20
  characters together ("ok", "thanks") says too little to be found by its meaning. The record stores mark it
  `WORDS_ONLY` in `Doc.meta`, and a host may mark any `Doc` so. Nothing of it is queued, sent to a vendor or kept in
  the vector index, and `queue_missing` leaves it out. An edit that makes it longer embeds it. An exchange without a
  word is not indexed.
- A text over `RAG_MAX_DOCUMENT_CHARS` raises `DocumentTooLarge` (`document_too_large`) and changes nothing.
  Making the same call again does not help.
- With `records`, `ingest` asks whether the item still exists, before it writes the text and again at the end.
  An item that is gone is removed from everything (`report.deleted`). So save the record first, then call `ingest`.

| `Doc` field | Meaning |
| -- | -- |
| `partition`, `kind`, `key` | whose item, which type, which one |
| `text` | what is indexed. An empty text removes the item |
| `version` | a number that grows with every edit. An older version than the stored one changes nothing |
| `created_at` | ISO time. When too many chunks hold a word, the newest are looked at first |
| `scope` | a part of a kind to filter by: `chat` or `build` for conversations |
| `parent` | what the item belongs to: the conversation id of an exchange |
| `meta` | extra fields stored with each chunk |

### Make the vectors

```python
def targets(partition):
    """The host's lookup of a customer's model and key. None: leave the customer's items waiting."""
    return target if partition == "customer-1" else None


swept = rag.sweep(targets=targets)
assert (swept.jobs, swept.submitted) == (1, 1)

sent = batch.submitted[-1].job_id
batch.complete(sent)  # the stand-in vendor finishes; a real one takes minutes to hours

polled = rag.poll(targets=targets)
assert polled.stored == 1
assert batch.discarded == [sent]  # the vendor was asked to delete its copy
```

A sync item is embedded in the save. When the vendor is away it waits, and `embed_pending` picks it up:

```python
vendor.online = False
report = rag.ingest(Doc("customer-1", "instruction", "inst-1", "Answer in short sentences", version=1), target=target)
assert report.queued and not report.embedded

vendor.online = True
assert rag.embed_pending(targets=targets).items == 1

again = rag.ingest(Doc("customer-1", "instruction", "inst-1", "Answer in short sentences", version=1), target=target)
assert again.unchanged  # an event that is delivered twice is paid for once
```

What happens to an item that cannot be embedded:

- **The item's own fault** (for example, the vendor refuses this text). It is tried again after 10
  minutes, then after twice as long each time, up to 12 hours. After 8 tries it is *parked*: nothing
  tries it again until it is saved again or `queue_missing` queues it. It stays found by words.
- **The process ended while it worked on the item** (out of memory, a time limit). Every try is counted before
  the work and given back when it ends for another reason than the item's. So such an item is parked after 8
  tries too, with the code `interrupted`, and an item that failed before is embedded in a call of its own.
- **A long item was cut short.** It takes several calls of the vendor, and a later one was refused, by a rate
  limit for example. Nothing of it is stored: a search would show half an item. The process keeps the vectors it
  has, and the next try goes on from there. A try that could not go on from an earlier one is counted. After 8
  of them the item is parked, with the code `cut_short`.
- **Not the item's fault** (the key, the quota, the vendor, the vector store). No try is counted. The
  customer is put *on hold*, longer each time, up to one hour. The hold can reach 12 hours when vectors
  were paid for and the vector store refused them. A hold that ended more than 12 hours ago does not count: the
  next one is short again. Neither does one after which an item was stored, or, when the vector store was the
  reason, after which a worker found an item's vectors there. A refused key or an empty account stops everything of
  the customer. Any other hold stops normal calls only. Batch jobs go on, but none is sent while the vector store
  does not answer.
- **The item changed meanwhile**, by another text or a new cutting, also under the version it had. The vectors made
  from the old chunks are not stored, or are embedded over. The item waits again and goes out as it is now.
- One customer's trouble takes a bounded part of a pass. The others go on.

Customers take turns:

- A pass shares the rows it takes (`RAG_SWEEP_MAX_ITEMS`) and the chunks it embeds evenly between the customers who
  wait. What one does not need goes to the others. An item behind 20,000 of another customer's goes out in the next
  sweep.
- One customer gets at most `RAG_PARTITION_MAX_ITEMS` rows a pass.
- A customer on hold or without a target is passed over, and none of their rows is read. `report.passed_over`
  counts these customers.

What happens to a batch job:

- **It is recorded before it is sent**, under a random id of its own. If the process ends in between, a poll finds
  the job an hour later. It asks the vendor to delete what was left there and puts the items back. That uses up one
  try of each of them, and they go out in smaller jobs from then on.
- **It is forgotten when the vendor holds nothing of it any more**, and not when its results are stored. Until then
  every `poll` asks again, after longer and longer waits. After the vendor's own limit of 30 days it is forgotten
  in any case.

What happens to a batch job that cannot be read:

- **No later try could read it** (the vendor redirects the download, or the file is too large). The job is
  given up at once and its items are embedded with normal calls. No more batch jobs are sent for that model:
  this process never sends one again, the others wait a day and then send one to find out.
- **The vendor does not know the job any more.** It is given up at once too.
- **The results do not arrive before the deadline.** The next poll asks for them again, 8 times in a row at most
  ([more](#in-a-lambda)).
- **Any other failure.** Every poll tries again. At the 12-hour cutoff one of the job's items is embedded with
  a normal call. If that works, the job is given up and the others follow. If the key is refused there as well,
  the job is kept: its results are paid for, and can still be read when the key works again.

### Consent

`may_embed(partition, kind)` is asked once per customer and kind in every call that sends the text of stored
items or stores a vector. Only `True` is a yes. There is no default: a host that embeds everything passes
`embed_everything`. `search` does not ask it: with a target, the question itself is sent to be embedded, and is not
stored.

```python
switched_off.add(("customer-1", "memory"))  # the customer turned it off

report = rag.ingest(Doc("customer-1", "memory", "memory-2", "Buy a new kettle", version=1), target=target)
assert report.not_allowed and not report.queued
assert [item.key for item in rag.search(["customer-1"], "kettle").items] == ["memory-2"]  # found by its words
```

| The answer | What happens |
| -- | -- |
| `True` | the item is embedded |
| `False` | nothing is sent or stored. The item's queue row is closed, and results that come back later are dropped. The item is still found by its words. `rag_embed_not_allowed_total` counts it |
| an error, or anything else | nothing is sent or stored, and nothing is lost: the item waits and is asked about again |

- Vectors that exist already stay. `rag.delete_vectors(partition, kind)` removes them and the kind's queue
  rows. The text index keeps the items. A [second pass](#delete) belongs to it too.
- A text that is at a vendor in a running batch job stays there until the job ends. Its result is dropped and
  the vendor is asked to delete it.

### Items without vectors

`queue_missing` queues the items of a kind that the text index holds and that have no vectors of the
target's model. Use it when a customer turns consent on, adds a first key, or changes the model. It reads the
text index only, never the source tables, and it sends nothing itself. Vectors of another model of the same
`family` count as the target's own, so a change within a family embeds nothing again.

```python
switched_off.clear()  # the customer turned it on again

after = None
while True:
    page = rag.queue_missing("customer-1", "memory", target, after=after, limit=100)
    after = page.next
    if after is None:
        break
assert (page.looked, page.present, page.queued) == (2, 1, 1)  # memory-1 has its vectors

assert rag.sweep(targets=targets).submitted == 1
batch.complete(batch.submitted[-1].job_id)
assert rag.poll(targets=targets).stored == 1
```

- It is safe to repeat. An item that waits already is not queued twice. A parked item starts afresh.
- **A customer who has to be asked first** gets targets with `EmbedTarget(..., older_stay=True)` after a move to a model
  of another family, until they say yes. `queue_missing` queues nothing for such a target (`not_allowed`), and a pass that
  ends an item for the former model does not queue it again. Items saved from then on are embedded with the new model.
  A host that goes through items nobody has saved now says so, `rag.ingest(doc, ..., looked_at=True)`: one with vectors
  of the former model alone keeps them then (`report.older`), also where only `VectorIndex.keys` still names them, and so
  does one whose vectors cannot be asked for. Only its words are written.
- **After a change of model, one call is enough**, made when `targets` answers with the new model. An item whose vectors
  are being made for the old one at that moment is queued again: `sweep`, `poll` and `embed_pending` ask `targets` once
  more after they have stored something. A save that embeds the item itself does the same when it gets them too:
  `rag.ingest(doc, target=target, targets=targets)`. A host that does not give them calls `queue_missing` a second time,
  when every save that began before the change has ended. For what can go wrong at that moment, see
  [Known limits](#8-known-limits).
- It raises when `may_embed` gives no answer, and when the registry does not have the model. Nothing was queued then:
  call it again later.

### Search

```python
from encoding_library.core import recall_policy, tool_policy

mine = {"customer-1": target}

result = rag.search(["customer-1"], "dentist tuesday", kinds=["memory"], targets=mine, top_n=5)
item = result.items[0]
assert result.mode == "hybrid"
assert (item.key, item.match) == ("memory-1", "both")  # found by words and by meaning
assert item.score > 0.3                              # the cosine; None when found by words alone

for policy in (tool_policy(rag.config), recall_policy(rag.config)):
    def found(query):
        return rag.search(["customer-1"], query, policy=policy).items

    assert found("dentist tuesday")          # two words are enough
    assert not found("dentist invoice")      # one of two is not
    assert not found("what is it about")     # words that every text holds do not count
```

| Policy | Made for | A keyword hit must hold | One result per |
| -- | -- | -- | -- |
| `search_policy` (default) | a search bar | every word, in one chunk; the last may be half typed | item |
| `tool_policy` | the model's knowledge tool | two telling words, or be found by meaning too | chunk |
| `recall_policy` | memory recall | two telling words, or be found by meaning too | item |

- **Filters:** `kinds`, `scopes`, `parents`. An empty list matches nothing. `None` does not filter.
- **The floor** is the first of these that is set: the call's (`search_policy(rag.config, floor=0.5)`), the policy's in
  `RAG_FLOORS`, the model's, `RAG_FLOOR`.
- **One result per chat:** `search_policy(rag.config, granularity="parent")` gives the best item under each parent. An
  item without a parent is a result of its own.
- **`mode`** is `hybrid`, `keyword_only`, or `semantic_only` (the query holds no usable word).
- **`part_failed`** is true when a vendor or the vector store failed for any part of the search: one model of
  several, a second look for more. `mode` can be `hybrid` all the same. It is
  one flag without a reason; the log and `rag_adapter_errors_total{adapter="search"}` have the code. Every host
  follows this rule:

  | Found | `part_failed` | The host |
  | -- | -- | -- |
  | something | either | returns it |
  | nothing | `False` | says that nothing was found |
  | nothing | `True` | answers with an error, never with "nothing found" |

  A partition without a target or a key, a model that cannot be asked here (`can_embed` is `False`), and items
  that still wait to be embedded are no failure. Nor are the vectors of a local model that is not installed any more:
  it can be asked no more than one without a key. Vectors of a vendor's model the registry does not know are a failure:
  they are there and were not searched. An error of the text index or of the record store is raised, also
  when the search by meaning would have found something: without them it is not known what the searcher may see.
- **Only a customer's own key embeds.** The index and the search never use a platform key. An account without an
  embedding key of its own has no target: its texts are written without vectors and are found by their words. A host
  passes no other key in `targets`, not even when it has one.
- **A very long query** is read from its start: `RAG_QUERY_MAX_CHARS` characters of it are embedded, and
  `RAG_QUERY_MAX_WORDS` words of those are looked at for the words to search for.

An account that moved to another model still has vectors of the earlier one. `earlier` has them searched too, until the
items are embedded again:

```python
result = rag.search(["customer-1"], "dentist", targets=mine, earlier=lambda partition, spec: EmbedTarget(spec.id, "a key"))
assert result.items
```

- Once an item's vectors are stored, those it has in other models **of a text it no longer has** are deleted, so that no
  search finds it by them. Only that item's, and only while `targets` says that the partition embeds with the model just
  stored; without `targets` nothing is deleted. Vectors of the same text stay, where the store can tell: they do no
  harm, and a customer who goes back to that model has them.
  - Zilliz compares the entries' texts with the item's, put together again from its chunks. That is only reliable when both
    models cut a text alike: with other chunk sizes an unchanged text can be taken for a changed one, and its other
    vectors go too. Going back to that model then embeds the item again; the vectors just stored are never at risk. SQLite and S3 keep none and go by the version, so an item saved again unchanged
    under a new version loses its other vectors too, and a text changed under the same version keeps them.
  - It costs a save one list of the collections, and one query for each vector size.
  - **What stays:** when the deletion fails (`rag_adapter_errors_total{operation="drop_outdated"}` counts it), or the
    process ends between the two steps, the old rows stay until the item is saved with another text.
- It is called only for a model the partition has vectors of (`VectorIndex.models`), and gives the target for it, or
  `None` without a key. Those items are then found by words, and `rag_search_models_skipped_total` counts it.
- Models of one `family` (Voyage's 4 series) share a vector space: the query is embedded once for all of them. Every
  other family is one more embedding, with a floor of its own.
- Cosines of two families cannot be compared. Each family makes its own list, and an item stands where its better list
  has it.
- `embedded={"voyage/voyage-4-large": vector}` gives a query's vectors that the host has already.

`grants` adds single items that other partitions shared with the searcher:

```python
rag.ingest(Doc("customer-2", "memory", "shared", "Dentist prices", version=1))
rag.ingest(Doc("customer-2", "memory", "private", "Dentist complaint", version=1))

result = rag.search(["customer-1"], "dentist", grants={"customer-2": [("memory", "shared")]})
assert {item.key for item in result.items} == {"memory-1", "shared"}  # and never "private"
```

- The host decides what is shared. The library returns the named items and nothing else of that partition.
- **A shared item is found by its words, never by its meaning.** Only the searcher's own vectors are searched. The owner's
  may be in a cluster of the owner's, and the question, as text or as a vector, never goes to another customer's cluster.
  A slow cluster of one owner, or none at all, therefore changes nothing for anybody else. `VectorIndex.search` takes
  one partition, so an adapter cannot be asked for more.
- What that costs: a shared item that says the same in other words is not found, and one that is not in the text index
  yet is not found at all. An old item enters it when its owner saves it again ([Decisions](#3-decisions)).
- `targets` holds the searcher's one target: the question is embedded with the searcher's key and on
  their bill, never with the owner's. Another partition's target raises `ValueError`. The searcher is the first of
  `partitions`; any other partition there is searched by words too.
- To search only some of the searcher's own items, leave `partitions` empty, name them in `grants` too, and say who
  searches: `rag.search([], "dentist", grants={"customer-1": [...], ...}, targets=mine, searcher="customer-1")`.

### Delete

```python
assert rag.delete("customer-1", "instruction", "inst-1").text == 1  # the queue, the text and every model's vectors

rag.delete_partition("customer-2")
report = rag.delete_partition("customer-1", target=target)  # with the target, jobs at the vendor are deleted too
assert (report.text, report.vectors, report.undiscarded) == (2, 2, 0)
assert not rag.search(["customer-1"], "dentist", targets=mine).items

assert rag.text.erase_deleted(vacuum=True)  # SQLite only: nothing deleted is left in the file or its log
```

| The host deletes | Call | Later, once |
| -- | -- | -- |
| an item | `rag.delete(partition, kind, key)` | `rag.remove_leftovers(partition, kind, key=key, parent=its_parent, target=target)` |
| everything of one parent, as the exchanges of a conversation | `rag.delete_parent(partition, kind, parent)` | `rag.remove_leftovers(partition, kind, parent=parent, target=target)`, page by page |
| a customer | `rag.delete_partition(partition, target=target)` | `rag.remove_leftovers(partition, kind, target=target)` for every kind, page by page, and `rag.end_jobs(partition, target=target)` |
| the vectors of a kind | `rag.delete_vectors(partition, kind)` | `rag.remove_leftover_vectors(partition, kind, target=target)` |

- Delete the item's record first, then call `rag.delete`. A save that runs at the same time then finds the item
  gone and takes back what it wrote.
- `delete_parent` needs no list of the items: it asks the text index, and the vector store where that records the
  parent (Zilliz does). It works when the host's rows are gone already.
- **Neither `delete` nor `delete_parent` asks the record store.** They remove what they are told to, also when it is there
  again. So a host that can restore a conversation looks whether it is there before it calls `delete_parent`, and
  looks again afterwards. When it is there, the host ingests its exchanges again. A deletion that was cut short may have
  taken their words already, so do that also when the first look finds it. `DynamoRecords.has_conversation(partition,
  conversation_id)` answers with one read. `SqliteRecords` has no such method: a Mac host asks its own table.
- When a store is away, the call raises. Make the same call again then. `delete_partition` clears the other stores
  first, and has the customer's batch jobs ended.

**The second pass.** A process that was writing an item while it was deleted takes back what it wrote. If it dies in
those few seconds, the text or the vectors stay. So the host calls once more, later than any process of that time
can still run: 15 minutes for a Lambda. **Never repeat the deletion itself then: it also removes what the customer
has saved since.** The calls in the last column remove only what has no record any more:

```python
rag.ingest(Doc("customer-1", "memory", "memory-3", "Call the plumber", version=1), target=target)  # saved again since

after = None
while True:
    page = rag.remove_leftovers("customer-1", "memory", target=target, after=after, limit=100)
    after = page.next
    if after is None:
        break
assert [item.key for item in rag.search(["customer-1"], "plumber").items] == ["memory-3"]  # it stays

assert rag.end_jobs("customer-1", target=target).undiscarded == 0
assert not rag.remove_leftover_vectors("customer-1", "memory", target=target).vectors  # the customer allows them
```

- It asks the record store for each item, so it needs `records` that serve the kind. Without `records` it removes only
  the vectors of items that have no text. Of a kind the record store does not serve, it removes nothing.
- `parent` only says where to look for the record. An item that is there under another parent keeps its text, and so
  does one whose first save runs at the same time. The same goes for an `ingest` that names a wrong parent. Only an old
  item without a text loses its vectors, where the record store finds a record by its parent alone.
- `unknown` counts the items it left alone because their record can be found under its parent only and no store says
  which that is.
- What is saved while it runs is put back, and embedded with the `target`.
- The pass over all of a kind also closes the queue rows of items that have no text. The workers would, but they pass
  over a customer without a target.
- Each page of a kind reads the vector store's whole list of items once. Do not make the `limit` small without need.
- `remove_leftover_vectors` asks `may_embed` again. When the customer allows the vectors by now, it removes nothing.
- **Repeat `end_jobs` while `undiscarded` is above `no_key`**, some minutes apart and with a limit of time. A vendor
  refuses to delete a job that it is still stopping. Keep the customer's key until then: without it nobody can ask the
  vendor.
- **A customer who changed vendor or account may have jobs at both.** Give all their targets, the present one and those
  of before: `rag.end_jobs(partition, targets=[target, old_target])`. `delete_partition` takes them too. Each job is
  deleted with a key of its own vendor, and no vendor sees another one's key.
- **`no_key` counts the jobs that can never be deleted with these targets**, out of the `undiscarded` ones. It is said
  only when it is certain. There is no key of the job's vendor among them, or the vendor has said of each for an hour
  that it refuses it or that its account does not have the job. Such an answer can be wrong for a moment, so until then
  the job is only `undiscarded`. So repeat `end_jobs` for more than an hour before you give up. To ask again after that
  does not help. Say so where the deletion is recorded: the vendor keeps its copy until its own limit of 30 days.
- A job that is being sent, and one whose vendor this process has no adapter for, are never in `no_key`.

```python
report = rag.end_jobs("customer-1", targets=[target])
assert report.undiscarded - report.no_key == 0  # nothing to try again
```

### Metrics

```python
from encoding_library.core import metrics

sink = metrics.MemorySink()  # a host uses metrics.ObservabilitySink()
metrics.set_sink(sink, host="lambda")
rag.search(["customer-1"], "dentist")
assert sink.total(metrics.SEARCH_REQUESTS, host="lambda", policy="search") == 1
metrics.set_sink(metrics.NullSink())  # the default: metrics go nowhere
```

- Every host emits the same names. The `host` label tells them apart.
- `core/metrics.py` lists all names. These are the ones to watch:

| Metric | Says |
| -- | -- |
| `rag_items_parked_total` (`kind`, `code`) | an item is not tried any more. Alarm on it. `code="interrupted"`: it ended the process that worked on it. `code="cut_short"`: it takes more calls than its key may make in a while. Any other code is the vendor's or the store's refusal |
| `rag_pending_items` (`mode`, `state`) | the size of the queue, counted up to `RAG_SWEEP_MAX_ITEMS`. `state="failed"` is the parked items |
| `rag_adapter_errors_total{adapter="pipeline"}` | `operation="batch_off"`: no more batch jobs are sent for a model. **Alarm on it.** `operation="hold"`: a customer is on hold. `code="unknown_model"`: the registry does not have a customer's model; with `operation="ingest"` once a save. **Alarm on it.** `operation="ingest"`: a sync save has succeeded and its item is not embedded yet, because the customer is on hold (`code="on_hold"`) or the vector store failed (any other code). `operation="is_embedded"`: the vector store could not say whether a repeated save has its vectors. `operation="is_older"`: it could not say whether an item the host only looks at has older vectors. None were bought, and `rag.ingest` raised `OlderUnknown` so that the host asks again. `operation="results"`: a finished job could not be read. `operation="store_group"`: a write of several items was refused and was made again one item at a time. `operation="may_embed"`: the consent setting could not be read |
| `rag_adapter_errors_total{adapter="postgres_text"}` | `code="connection_lost"`: a call was made again on a new connection. A few after a failover or a deploy of the pooler are normal |
| `rag_batch_jobs_total{state="not_discarded"}` | a vendor still has a copy after it was asked three times to delete it, or could not be asked. Counted once a job. `rag_adapter_errors_total{operation="discard"}` has the reason. `code="key_missing"`: a deletion had no key for the job |
| `rag_batch_jobs_total{state="abandoned"}` | a job was given up: its vendor's time was over, or the process that sent it had ended |
| `rag_embed_not_allowed_total` (`kind`) | items that were not embedded because the customer does not allow it |
| `rag_text_index_lag_seconds` | the time from the save to being found by words. Only for saves that came with `saved_at` |
| `rag_vector_index_lag_seconds` | the time from being queued to having vectors |
| `rag_search_requests_total` (`policy`, `mode`) | how many searches ran without meaning (`mode="keyword_only"`) |
| `rag_search_models_skipped_total` (`model`, `code`) | a search left out vectors of an earlier model. `code="no_key"`: the account has no key for it any more. `code="not_installed"`: it is a local model that was removed. `code="unknown_model"`: the registry does not have it |
| `rag_collection_param_mismatch_total` | a customer has vectors of one model from chunks cut in two ways, or of two revisions of it |

### The adapters of the cloud and of the Mac

The index Lambdas build theirs in `encoding-server/services/index_rag.py`, the Mac's sidecar in
`genai-engine/hosts/mac/rag.py`. Building the objects opens no connection. A host installs the extras of the adapters
it uses (`pyproject.toml`): `[sqlite,onnx]` for the Mac's, `[aws,dynamo,postgres,zilliz,voyage,openai]` for the cloud's.

```python
from encoding_library.adapters import openai, voyage
from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.dynamo_records import DynamoRecords
from encoding_library.adapters.dynamo_registry import DynamoRegistry
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.postgres_text import PostgresText
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.embed.estimate import TokenEstimate
from encoding_library.core.net.safe_client import DirectTransport

config = RagConfig.from_env({  # a host calls from_env() and sets these in its environment
    "RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo", "RAG_METRICS_HOST": "lambda",
    "RAG_POSTGRES_DSN": "postgresql://rag@db.example.com/rag?sslmode=verify-full",
    "RAG_TYPE_MODES": "instruction:sync,part:sync",
})


def zilliz_client(partition):
    """The host returns a client for this customer's own cluster."""
    raise NotImplementedError


def index_my_chats(partition, kind):
    """The host reads the customer's setting. It raises when it cannot: the item then waits."""
    raise NotImplementedError


transport = DirectTransport({voyage.NAME: voyage.BASE_URL, openai.NAME: openai.BASE_URL})
count = TokenEstimate(config.tiktoken_cache_dir)  # VoyageVendor and VoyageBatch must get the same counter

cloud = Rag(
    config,
    text=PostgresText.from_dsn(  # keeps its connections: build it once per process
        config.postgres_dsn, max_connections=config.postgres_max_connections, wait_seconds=config.postgres_wait_seconds,
        idle_seconds=config.postgres_idle_seconds, max_age_seconds=config.postgres_max_age_seconds),
    vectors=ZillizVectors(zilliz_client, timeout_seconds=config.vector_timeout_seconds),
    records=DynamoRecords(),
    pending=DynamoPending("rag-queue"), jobs=DynamoJobs("rag-queue"),
    vendors={
        voyage.NAME: voyage.VoyageVendor(transport, batch=VoyageBatch(transport, tokens=count), tokens=count),
        openai.NAME: openai.OpenAIVendor(transport, batch=OpenAIBatch(transport)),
    },
    registry=DynamoRegistry("EmbeddingModelRegistry"),
    may_embed=index_my_chats,
)
for kind in ("conversation", "memory", "instruction", "part"):
    cloud.register_kind(kind)
cloud.validate()
assert (cloud.mode_for("conversation"), cloud.mode_for("instruction")) == ("batch", "sync")
```

```python
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.adapters.sqlite_records import SqliteRecords
from encoding_library.core import ManifestRegistry

config = RagConfig.from_env({
    "RAG_TEXT_INDEX": "sqlite", "RAG_VECTORS": "sqlite", "RAG_RECORDS": "sqlite", "RAG_SQLITE_PATH": ":memory:",
    "RAG_MODELS_DIR": "/path/to/models", "RAG_METRICS_HOST": "mac",
})
db = Database(config.sqlite_path)
mac = Rag(
    config,
    text=SqliteText(db), vectors=SqliteVectors(db), records=SqliteRecords(db),
    pending=SqlitePending(db), jobs=SqliteJobs(db),
    vendors={"onnx": OnnxVendor(local_batch=config.local_batch, max_input_tokens=config.local_max_input_tokens)},
    registry=ManifestRegistry([config.models_dir]), may_embed=index_my_chats,
)
```

`SqliteRecords(db, unanswered=True)` also gives a user's message that no reply answers, as a document under its own id.
It is gone from the records once a reply is there. The host then ingests the reply and deletes the question's document,
and at every start deletes those whose record is gone: it may have died between the two.

## 5. Configuration

Four layers. Each one wins over the one before:

1. The defaults in `core/config.py`.
2. The model registry: chunk sizes, floor and prefixes of a model.
3. The host's environment: the `RAG_*` variables, read by `RagConfig.from_env()`.
4. What the host passes per call: the partition, the `EmbedTarget`, a policy.

One exception: a floor in the model registry wins over `RAG_FLOOR`.

"Used by" says who acts on the value. The library only checks the ones marked *host*. The host passes
them to an adapter or to its scheduler.

| Variable | Default | Used by | Meaning |
| -- | -- | -- | -- |
| `RAG_TEXT_INDEX` | none | host | which text index: `postgres` or `sqlite` |
| `RAG_VECTORS` | none | host | which vector index: `zilliz`, `sqlite` or `s3vectors` |
| `RAG_RECORDS` | none | host | which record store: `dynamo` or `sqlite` |
| `RAG_POSTGRES_DSN` | none | host | the Postgres address. Required with `RAG_TEXT_INDEX=postgres`. A secret; it is never shown |
| `RAG_POSTGRES_MAX_CONNECTIONS` | `4` | host | the most connections one process keeps to Postgres. `1` in a Lambda |
| `RAG_POSTGRES_WAIT_SECONDS` | `5` | host | how long a call waits for one of them. Then it fails and may be tried again |
| `RAG_POSTGRES_IDLE_SECONDS` | `120` | host | a connection not used for this long is closed |
| `RAG_POSTGRES_MAX_AGE_SECONDS` | `1800` | host | a connection this old is closed, also when it is in constant use |
| `RAG_SQLITE_PATH` | none | host | the SQLite file. Required when a store is `sqlite` |
| `RAG_MODELS_DIR` | none | host | the folder of the local models |
| `RAG_TIKTOKEN_CACHE_DIR` | none | library, host | the folder of the exported tokenizer. Without it the tokenizer is downloaded on first use |
| `RAG_METRICS_HOST` | none | host | the `host` label: `lambda`, `engine` or `mac` |
| `RAG_DEFAULT_MODE` | `batch` | library | `sync` or `batch`, for a kind that has no mode of its own |
| `RAG_TYPE_MODES` | none | library | modes by kind: `instruction:sync,part:sync`. `register_kind(mode=)` wins over it |
| `RAG_FLOOR` | `0.6` | library | the least cosine of a hit by meaning, for a model without its own floor |
| `RAG_FLOORS` | none | library | the floor by policy, over the models' own: `search:0.5,recall:0.6` |
| `RAG_MIN_TERMS` | `search:1,tool:2,recall:2` | library | the words a keyword-only hit must hold, by policy |
| `RAG_CANDIDATES` | `50` | library | how many hits each of the two searches gives |
| `RAG_QUERY_MAX_CHARS` | `32000` | library | the characters of a query that are read and embedded. The rest is left out |
| `RAG_QUERY_MAX_WORDS` | `1000` | library | the words of a query that are looked at for the search by words |
| `RAG_RRF_K` | `60` | library | the constant of the rank fusion. Higher: the first places count less |
| `RAG_BATCH_CUTOFF_HOURS` | `12` | library | after this wait an item is embedded with a normal call |
| `RAG_SWEEP_INTERVAL_MIN` | `30` | host | how often the host runs `sweep` |
| `RAG_POLL_INTERVAL_MIN` | `10` | library, host | how often the host runs `poll`. Also the first wait after a failure |
| `RAG_SWEEP_MAX_ITEMS` | `2000` | library | the most queue rows one pass takes, shared between the customers. Also the most jobs one `poll` looks at |
| `RAG_PARTITION_MAX_ITEMS` | `1000` | library | the most of these rows that are one customer's. In a `poll`, also of the jobs it looks at |
| `RAG_EMBED_PASS_CHUNKS` | `256` | library | the most chunks one `embed_pending`, or the cutoff in one `poll`, embeds |
| `RAG_PROGRESS_CHUNKS` | `2000` | library | the most chunks of long items cut short whose vectors one process keeps for the next try. 24 MB at 3,072 numbers a vector. An item keeps its room until it is done; the ones that find none wait. `0` keeps none |
| `RAG_STORE_ROWS` | `200` | library | the most rows of the vector store written together. An item is never cut |
| `RAG_VECTOR_TIMEOUT_SECONDS` | `10` | host | what one request to a cluster may take, its repetitions included, and what connecting to it may |
| `RAG_AWS_TIMEOUT_SECONDS` | `2` | library | what one request for a customer's connection may take, to DynamoDB or to KMS. Each is made four times at most. Read when `utils/vector_db.py` is imported |
| `RAG_MAX_DOCUMENT_CHARS` | `2000000` | library | the longest text `ingest` takes. A longer one raises `DocumentTooLarge` |
| `RAG_MAX_ATTEMPTS` | `8` | library | failed tries before an item is parked |
| `RAG_GIVE_UP_FAILURES` | `25` | library | failures in a row after which a pass leaves a customer for the next pass |
| `RAG_GIVE_UP_SECONDS` | `30` | library | the time a customer's failures may take before the same happens |
| `RAG_LOCAL_BATCH` | `1` | host | texts a local model embeds together. Above 1, a text's vector changes with the texts beside it |
| `RAG_LOCAL_MAX_INPUT_TOKENS` | `2048` | host | the most tokens of one text a local model reads. Memory and time grow with the square of the length |

A bad value raises `ConfigError`, and the message names the variable.

## 6. How to change it

### Add a vendor

1. Add `adapters/<vendor>.py`. The vendor's host, paths, limits and request shape live there and
   nowhere else.
2. For an HTTPS endpoint like the others, subclass `HostedVendor`. It brings the retries, the error
   codes, the split into calls, the metrics and the host's deadline (`core/net/time_limit.py`: an adapter that makes
   its requests itself must keep to `seconds_left()`). The request body is yours:

```python
from encoding_library.adapters._hosted import HostedVendor


class AcmeVendor(HostedVendor):
    name = "acme"
    path = "/v1/embeddings"

    def __init__(self, transport, **options):
        super().__init__(transport, max_inputs=128, max_tokens_per_call=100_000, **options)

    def _body(self, texts, spec, input_type):
        return {"model": spec.name, "input": list(texts)}


acme = AcmeVendor(DirectTransport({"acme": "https://api.acme.example"}))
spec = ModelSpec(id="acme/one", vendor="acme", name="one", dims=1024, max_tokens=8000)
assert acme.available(spec, "a key") and not acme.available(spec, None)
```

3. If the vendor has a batch endpoint, subclass `HostedBatch` (`adapters/_hosted_batch.py`) and hold it
   to `tests/conformance/batch_embedder.py`. Set `batch_capable` on its models. Without one, leave `batch`
   as `None`.
4. Test with a fake transport, never against the real vendor. `tests/test_vendor_adapters.py` shows how.
   Add a class to `tests/test_vendor_conformance.py`: every vendor passes the same suite.
5. Add the vendor to the hosts' `vendors` and `DirectTransport` maps, and its models to the registry.

### Add a store

1. Read the port, then the in-memory adapter in `adapters/memory.py`. Where the port's text is not
   clear, the in-memory adapter says what is right.
2. Write `adapters/<store>.py`. Take names and limits as constructor arguments. Import the driver inside
   the method that uses it, and add it to `pyproject.toml` as an extra.
3. Inherit the port's conformance suite. It must pass without a change to the suite:

```python
import unittest

from conformance.text_index import TextIndexConformance


class MyTextIndexTest(TextIndexConformance, unittest.TestCase):
    adapter = SqliteText

    def make(self):
        return SqliteText(Database(":memory:"))  # your adapter, empty
```

   Put the class in the `tests/test_*_conformance.py` of the port. `tests/test_adapters_conform.py`
   fails while an adapter has no suite, or its suite runs only over a fake.
4. Add its name to `core/config.py` and to the table in section 5.

### Add a kind

1. Call `register_kind` in every host that writes or searches it. A kind's name holds no `#`.
2. Pick its mode: `sync` when people use it seconds after saving, else `batch`.
3. If the record stores should load it, say in `adapters/_documents.py` what its text and title are. Then
   read its rows in `dynamo_records.py` and `sqlite_records.py`. Else name it in their
   `passthrough_kinds`.
4. The vector stores need nothing: a kind is a label on an entry.

### Add a model, or change its chunk sizes

- **Hosted model:** a row in the `EmbeddingModelRegistry` table, keyed `modelType` (the vendor) and
  `modelName`. It needs `dims` and `maxTokens`. Optional: `chunkSize`, `chunkOverlap`, `floor`,
  `family` (the name of a vector space it shares with other models), `contextual`, `batchCapable`, `queryPrefix`, `documentPrefix`. Well-known models are in `HOSTED_MODELS` in
  `adapters/dynamo_registry.py` and need no row.
- **Local model:** a folder `<RAG_MODELS_DIR>/<model id>/` with a `manifest.json` and the files it lists,
  with their hashes. The names there are `chunkSizeTokens` and `chunkOverlapTokens`. `ManifestRegistry` reads the
  folders once: call its `reload()` after a model was installed or removed.
- **Another model for a customer, or new chunk sizes, mean embedding everything again.** The library does
  not do that by itself:
  1. Another model with the same chunk sizes: [`rag.queue_missing`](#items-without-vectors) for every kind. New
     sizes: ingest every item again, because the text has to be cut again. `iter_docs(partition, kind)` of
     `DynamoRecords` and `SqliteRecords` lists them. The same version is fine. `DynamoRecords` reads chats in the
     order of their conversations' ids, and a run that was cut short goes on with `from_conversation`.
  2. After a change of model, delete the old vectors: `rag.vectors.delete(partition, model=old_id)`. Do it when the
     passes that ran at that moment have ended, since they may still store some. Vectors that stay are taken for good
     ones when the customer comes back to that model: `queue_missing` compares versions, not texts.
  3. Until an item is done, it is found by words only (another model), or by its old chunks (new sizes).
- A change to the splitter itself changes every index. `tests/test_chunk_recursive.py` fails when the
  output changes by one byte.

### Run the tests

```sh
cd encoding-library
python3.12 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/python -m pytest -q                                # everything that needs no service (1 minute)
.venv/bin/python -m pytest -q tests/test_readme_examples.py  # this file
.venv/bin/python -m flake8 src tests --count --select=E9,F63,F7,F82,B019 --show-source --statistics
```

The suites of the real stores are skipped until a variable names a service. Use throwaway containers,
never a shared database:

| Variable | Service |
| -- | -- |
| `RAG_TEST_POSTGRES_DSN` | Postgres 16 |
| `RAG_TEST_PGBOUNCER_DSN` | the same server and database behind PgBouncer in transaction mode |
| `RAG_TEST_DYNAMODB_ENDPOINT` | DynamoDB Local |
| `RAG_TEST_MILVUS_URI` (`RAG_TEST_MILVUS_TOKEN` if it needs one) | a Milvus server. Milvus Lite does not pass |
| `RAG_TEST_MODELS_DIR` | a folder of local models. The default is `desktop-app/resources/models` |

```sh
eval "$(tests/services.sh up)"      # starts them all on free ports, waits, and sets the variables
.venv/bin/python -m pytest -q -n 4 --dist loadgroup     # everything
tests/services.sh down
```

- `.github/workflows/encoding-library-tests.yml` runs the same on a pull request to `main` that touches the
  library, and by hand, with `RAG_REQUIRE_SERVICES=1`: a test that skips then fails. The skips that are
  allowed are listed in `tests/conftest.py`. It takes many of the account's CI minutes, so a push runs only what
  needs no service (`publish-encoding-library.yml`): run the whole suite here before you push a change of an adapter.
- With `-n 4` tests run at the same time against the same services. So whatever a test makes in one has a name
  that no other test uses, and it counts or deletes only its own.
- CI installs `requirements-dev.lock.txt`. After a change of the dependencies in `pyproject.toml`, make it
  again: the command is in its first lines.
- `tests/test_stacks_agree.py` runs the Mac's stack and the cloud's stack whole, over the same items, and
  compares what they answer. The Mac keeps shorter numbers, so two hits whose cosines are less than 0.002
  apart may change places, and a hit within 0.001 of the floor, or of the last hit that is kept, may be
  missing from one of the two. Any other difference fails.

## 7. What the host does

The library does none of this for you:

- **Consent.** Give `Rag` a `may_embed` that reads "Search my chats by meaning" for conversations and raises when it cannot
  read it. The library asks it at every step, so ingest every chat, with the target, whatever the setting. When a
  customer turns it on, call `queue_missing`. When a customer asks to delete the vectors, call `delete_vectors`.
- **Identity.** The partition comes from the signed-in customer, never from a request body.
- **Keys.** Decrypt the customer's vendor key and pass it in the `EmbedTarget`. On the Mac pass none: a local model
  needs none, and for a vendor the gateway adds it. The gateway's `Transport` says so with `injects_key = True`. Without
  that, a vendor that gets no key is not asked, and the item waits.
- **The model.** `core.account_model.account_models(settings)` gives the models an account may embed with; the first it
  has a key for is its model. Whoever writes its vectors and whoever searches them take it from there.
- **Each customer's own clients.** `ZillizVectors` asks the host for a client per partition. The host
  checks the address first: https only, never a private address
  (`encoding-server/services/vector_db_endpoints.py`). For a cluster that customers share, it returns the
  `TenantGuardedClient` of `utils/vector_db.py`. On such a cluster two customers may hold the same item key: the
  id of an entry carries its customer. Some rows in the collections of before do not have such ids. There, deleting one
  customer's item can delete another's vectors under the same key (`adapters/zilliz_by_type.py` says why). Never call Milvus's own `upsert` on these collections: it does the same to every customer at once.
  Every request to a client carries a `timeout`, and the clients of `utils/vector_db.py` connect within it.
- **A failed connection is not a wrong value.** What the host raises when it has no client to give must not be a
  `ValueError`, `TypeError`, `LookupError` or `ArithmeticError`, nor a subclass of one, as `KeyError` is. The library
  takes these for the item's own fault: it buys the vectors, up to 8 times, and then parks the item. After any other
  error the customer is on hold, and nothing more is bought until the store answers. So take another error for an
  address the host refuses, a name that does not resolve and a setting that is missing. The same goes for a store you
  write.
- **Two clusters.** A customer who has connected their own cluster may still have vectors on ours.
  `get_milvus_clients_for_delete(customer)` of `utils/vector_db.py` gives a client for each, ours first. Delete from
  one after the other. Their own is then opened by the first call on it. When it cannot be used, that call raises, and
  ours is cleared by then: make the deletion again later. A cluster of their own that is the only one is opened at once,
  and `get_milvus_clients_for_delete` raises. Only `VectorDBNotConfigured` says that there is nothing to delete.
- **Older vectors in Zilliz.** Copy them once for each customer, [as below](#older-vectors-in-zilliz).
- **Schedules.** Run `sweep` every `RAG_SWEEP_INTERVAL_MIN`, `poll` every `RAG_POLL_INTERVAL_MIN`, and
  `embed_pending` every few minutes. Without `embed_pending`, a sync item whose first call failed waits
  for the 12-hour cutoff.
- **A time limit.** `sweep`, `poll` and `embed_pending` take a `deadline` in epoch seconds. By then they are done with
  the vendor, and they leave the rest for the next call (`report.stopped`). Everything they stored is closed. Always
  set it [in a Lambda](#in-a-lambda): one that is stopped at its limit uses up a try of every item it had in hand.
- **One at a time.** Run one `sweep` and one `poll` at once (reserved concurrency 1). Two together lose
  nothing, but they can pay for the same vectors twice.
- **A new key.** When a customer replaces a key, end the hold, so that the items are tried at once and not
  after up to an hour. When a customer adds a *first* key, or changes the model, call `queue_missing` for every
  kind: the items saved before have no queue row.
- **The old key.** Only a key of the account a job was sent to can delete it there. `poll` asks with the present one. So
  after a change of the vendor or of the account, keep the old key until the old jobs are gone. Give `poll` the
  customer's old targets too: `rag.poll(targets=targets, former_targets=old_targets)`. `old_targets(partition)` returns
  a list, and is asked only for a customer whose job ends. Nothing is embedded with these keys. A host that does not
  give them repeats `end_jobs` with the old target after the next `poll`, while
  [there is something to wait for](#delete).

```python
rag.pending.hold("customer-1", None)  # the key was replaced

old_target = target
# It ends the jobs of a model the customer no longer uses.
rag.poll(targets=targets, former_targets=lambda partition: [old_target])
assert rag.end_jobs("customer-1", target=old_target).undiscarded == 0
```

- **Alarms.** Watch parked items, `batch_off`, holds and failed deletions (the table under [Metrics](#metrics)).
- **The tables.** Call `PostgresText.ensure_schema()` once per deploy. It needs the `pg_trgm` extension. Its role
  needs `CREATE` on the database, or on a schema `rag` that is there already.
  Create the DynamoDB queue table as `adapters/dynamo_pending.py` describes it. Its `job-index` can only be
  made together with the table, and the sort key of its `queue-index` is the text `turn`. The SQLite adapters make
  their own tables.
- **The SQLite file.** Call `SqliteText.erase_deleted()` in the regular maintenance, and with `vacuum=True` after
  a customer's data was deleted. It returns `False` when another connection was reading; call it again then.
- **The connections to Postgres.** Build one `PostgresText` per process, in a Lambda outside the handler. It
  opens connections when they are needed and keeps them. All processes together must stay under the limit of
  the pooler. A transaction pooler in front of Postgres is fine: no call leaves anything in the session. A call
  whose connection dies is made once more on a new one, writes too: all of them can run twice.
  A forked process opens its own.
- **The tokenizer.** Every host carries `tiktoken_cache/`, what `core.chunk.recursive.export_encoding(folder)`
  writes: `/opt/tiktoken_cache` in the images, `tiktoken_cache/` at the root of the Mac's engine package. Set
  `RAG_TIKTOKEN_CACHE_DIR` to it. Else the first chunking downloads it.
- **Logs.** Set the `httpx` logger to WARNING. At INFO it logs each URL, which holds the vendor's file and
  batch ids.

### Older vectors in Zilliz

`adapters.zilliz_copy.copy_older(rag, vectors, partition, stored=, keep=, undescribed_model=, limit=, deadline=)` copies a
customer's vectors from the collections of before to those by size. No model is asked and no text is sent. The Lambdas do
it at the end of their `sweep`, for two minutes at most (`encoding-server/services/index_copy.py`).

- **The stored item decides.** Copied is what has a record, vectors of all of that record's present text, the customer's
  permission, no row in the queue and no vectors of the model's family yet. Everything else stays as it is, so nothing
  newer is replaced and nothing deleted comes back. The text index is not filled.
- **It can be stopped at any point and called again.** `keep` is given how far it is, as a text, before each group of items
  is written; give the last one back as `stored`. `limit` and `deadline` end a call early, and `report.done` says whether
  anything is left. Run one copy of a customer at a time.
- **Saves and deletions may run beside it.** It looks at each item again after it has written it, and takes its own entry
  back when the item has changed. So `keep` must fail once the customer's deletion has begun: the host takes the stored
  progress away *before* it calls `delete_partition`, and stores none for a customer who is being deleted.
- `vectors` is the customer's own cluster, and only that. `undescribed_model` is the model of collections that do not say
  which one they were made with.
- `report.code` is `VectorStoreFull` or `NameTaken` when a size could not be copied. The other sizes were. A store that
  fails raises. Try again later in both cases.
- `report.items` counts the items by what became of them, and `report.skipped` the collections nothing will be copied from:
  `not_ours`, `unknown_model` (the registry does not have it), `wrong_dims`.

### In a Lambda

**The deadline.** No request to a vendor goes on past the `deadline` of `sweep`, `poll` and `embed_pending`, whatever
the vendor's own time limits are. The library gives each request only the time that is left, and begins none that
embeds documents or moves a file with less than 15 seconds left. A search's query, one short text, needs one second, and
a search leaves the last two of its limit to what the words found: a vendor that hangs costs only the meaning. What the deadline cuts is not counted as a failure of the
item, the key or the vendor. It is there for the next call. `rag.until` does the same for a call that takes no
`deadline`: a save whose vectors do not come in time is queued.

```python
import time

seconds_left = 15 * 60  # context.get_remaining_time_in_millis() / 1000
deadline = time.time() + seconds_left - 60

assert not rag.poll(targets=targets, deadline=deadline).stopped
with rag.until(deadline):
    rag.delete_partition("customer-2", target=target)
```

**What is left to do after the deadline** is to store what is paid for and to close its rows. That is the margin, 60
seconds in the example:

- `poll` makes one write to the vector store for each kind it has in hand, and one more. The others make one for each
  kind of the last vendor call, and with a contextual model one for every `RAG_STORE_ROWS` chunks of it: 5 at most.
- All that these writes ask of the cluster ends `RAG_VECTOR_TIMEOUT_SECONDS` (10) after the deadline at the latest.
  For what is not stored by then, the vector store has failed: the results of a job are downloaded again, the vectors of
  a normal call are paid for again. Only the first write of a vector size can take longer. It makes the collection in
  three steps. Together they take a second or two, and each is given up after 30.
- The library sets no time limit on the DynamoDB client of the queue and the records. Give it a short one, about 10
  seconds. `PostgresText` stops a statement after 15 seconds.
- The first call on a customer's cluster looks up the connection, in DynamoDB and then in KMS. When one of them does not
  answer, it is given up after four tries of `RAG_AWS_TIMEOUT_SECONDS` (2) and the waits between them: 15 seconds at
  most. Nothing is written then.
- Rows are closed or given back one by one, 1,000 at most. That takes DynamoDB about 10 seconds.
- The lookup of a vendor's address is the one wait of a request that has no limit of ours.

So the margin is `RAG_VECTOR_TIMEOUT_SECONDS`, 10 seconds for the rows, and 30 for a collection that is not made.

Give a call a minute or more before its deadline. One that never has 15 seconds left when it comes to a job's results
never reads them.

**A job's results that are cut** are downloaded again from the start by the next `poll`. The vendor does not charge for
that. They are not read in parts: a job holds 1,000 chunks at most, which is up to 70 MB and takes seconds. When 8
downloads in a row are cut before anything could be stored, the job is given up. Its items are then embedded with
normal calls, so they are paid for a second time.

- **Look at `report.deleted` after a save.** It says that the record store did not have the item, and nothing of it is
  in the index. When the host knows better, because the record came a moment later, it makes the call again.
- **Give a deletion a limit of time**, not only the condition that nothing is left. `delete_partition` raises as long
  as a store is away, and `undiscarded` stays above 0 while the vendor is. After a day, raise an alarm and stop. The
  vendor deletes its copies itself after 30 days.
- **Schedule all three**, `sweep`, `poll` and `embed_pending`, also when every kind is embedded in the save. They are
  what picks up a save that was cut short.
- **`targets` must be cheap, and its answer the present one.** Each call asks it for every customer that has rows or
  jobs, and once more after each write of vectors: that is how it sees a change of model. Read the settings of a
  customer with one key lookup, do not keep the answer from call to call, and do not call a vendor or list all customers
  in it.

## 8. Known limits

**Not in this library:** customer settings, sharing rules, key storage, schedules, sync between devices, reading PDFs
or images. Only the earlier API has code for email.

**Search**

- **An item from before the text index is found by its meaning only, not by its words, until it is saved again.**
  Where the customer has no vectors, or the query cannot be embedded, it is not found at all. A `Rag` without
  `records` does not find it either: only the record store can say that the item still exists.
- The vectors of some items that were archived or deleted long ago are still there. They are never shown. When
  they fill the 50 hits and fewer hits than `top_n` are left, the search asks once more, for up to 1,000 hits.
- **Languages without spaces.** Chinese, Japanese, Korean, Thai, Lao, Khmer and Burmese are cut into
  pairs of letters. A word inside a sentence is found, and now and then a pair that spans two words too.
- In the knowledge tool and in recall, words such as `the` and `is` do not count as matching words. The list
  is English only.
- There, a query with one telling word finds nothing by that word alone, only by meaning. Where nothing can be
  searched by meaning, as for a customer without an embedding key or for an item that somebody shared, one such word is
  enough.
- In a search bar, all words must be in the same chunk. A query uses 8 words at most, the longest ones.
- **The text index scores 1,000 chunks at most per search.** The chunks that hold the most and the rarest
  words of the query go first, then the newest. For a very common word in a large partition, an older chunk
  that would score better can be left out.
- Each of the two searches gives 50 hits at most (`RAG_CANDIDATES`), whatever `top_n` asks for.
- **A very long query is cut.** Its meaning is taken from the start: the model's own limit at a vendor,
  `RAG_LOCAL_MAX_INPUT_TOKENS` for a local model.

**Writes**

- **An edited item keeps its old vector until the new one is stored.** Until then its new words find it, and
  so does its old meaning. The text shown is always the new one.
- **The 12-hour cutoff does not cut a running job short.** A job gets its vendor's window plus one hour,
  counted from when it was sent: 13 hours at Voyage, 25 hours at OpenAI.
- **A finished job whose results cannot be downloaded was paid for in vain.** Its items are embedded again with
  normal calls: at once when no later try could help, else at the cutoff. When a key may send jobs but not read
  their results, that repeats for every batch item of the customer. Watch
  `rag_adapter_errors_total{operation="results"}`.
- **No real Voyage batch job has been run through this code yet.** One must show whether the result download
  redirects. The client never follows a redirect, so a redirect would turn batch mode off for the model
  (`operation="batch_off"`), and everything would be embedded with normal calls. Check this before batch mode
  goes live.
- **`queue_missing` goes by the version.** It does not see that a text or its cutting changed under the version it had. A
  repeated save sees both.
- **`queue_missing` and the workers embed the chunks as they were cut.** An item saved without a target, or while the
  registry did not have the model, has the default chunks (1,000 tokens). A model with smaller chunks needs those items
  ingested again.
- A crash can make the library pay for a vector twice. No item is lost, as long as the host repeats a save that
  was cut short.
- **A sync item whose words the text index has lost is embedded once more when it is saved again**, also when its
  vectors are there: such a save does not look for them. A batch item goes through the queue, where they are looked for.
- **Vectors that the earlier API stored do not say what they were made from**, copied or not. A repeated save of such an item embeds
  it once more. From then on it is known.
- **Without a record store, a late or repeated save brings a deleted item back.** Nothing else remembers that it was
  deleted. The same happens with a record store when the host calls `rag.delete` before it removes the record, or
  when the record store answers from an old copy. The words are then in the text index, and the text goes to the
  vendor, until the item is deleted again.
- **A deletion can leave vectors behind when a process dies.** An item that is deleted while its vectors are
  being written loses them right after the write. If the process dies in those few seconds, they stay in the
  customer's vector store until the item is deleted again or the customer is. Search does not show them, because
  the host's record is gone. A host closes this gap with the [second pass](#delete), later than any process that was
  writing can still run.
- **An older text's vectors can stay when a process dies at the wrong moment.** A process asks after its write whether
  the item is still the same, and once more after it has closed the row. When the item has changed, or when another
  process has stored the newer text's vectors before this write, it is embedded again. If the process dies right there,
  or its request arrives after it was given up, the older text's vectors stay. The words found and the text shown are
  the new ones. A repeated save of the item finds it. So does `queue_missing`, when the two texts have different
  versions. The library cannot
  refuse such a write, because Zilliz has no write with a condition.
- **A change of model can miss an item once in a while.** An item whose vectors for the old model are being stored at
  that moment is queued for the new one right after. That does not happen when the process dies in between, when the
  queue fails, or when `targets` gives no answer. The item is then found by its words only. A second `queue_missing`
  finds it. Call it about 15 minutes after the change, when no process of that time can still run.
- **An item that is deleted and saved again while its vectors are being stored can end without vectors** when the
  process that stores them dies right then. It is found by its words, and `queue_missing` queues it.
- **An item that is deleted and saved again within a few milliseconds can lose the new text** when a worker is removing
  the deleted one at that very moment. The report of the save then says `deleted`, or the item is missing from search
  until it is saved again.
- A batch job holds 1,000 chunks and 50 MB at most. An item over that is embedded with normal calls.
- **Such a long item needs a process that stays, when the key has a low rate limit.** What was made of it is kept in
  memory only. Where every pass runs in a new process, it is bought anew up to 8 times and then parked. When the item
  is deleted by another process, these vectors stay in memory until another item needs the room or the process ends.
- **Long items of a low rate limit are finished one after the other** when they need more room together than
  `RAG_PROGRESS_CHUNKS`. The first try of each may be paid for in vain, once. The others wait then until there is room.
- A customer without a target keeps the queue rows until there is a target or the customer is deleted.
- **A very large import goes partly through normal calls.** With the defaults one customer gets 1,000 items into
  batch jobs per sweep, 24,000 in the 12 hours before the cutoff. What is older than that is also embedded with normal
  calls. Raise `RAG_PARTITION_MAX_ITEMS` and `RAG_SWEEP_MAX_ITEMS` for an import.
- **What a process left at a vendor when it died while it sent a job can stay there for up to 30 days** when the account
  is busy. A poll finds it by its name in the vendor's lists of files and batches, and only the first page of a list can
  be read. The same happens when the customer has changed the key by then, unless the host asks with
  [the old one](#7-what-the-host-does). A job that was not sent yet is forgotten at once.

**Stores**

- **An older item that the text index does not hold is not found until its vectors are copied**, and one whose copy is
  refused ([why](#older-vectors-in-zilliz)) not until it is saved again.
- **A Zilliz cluster that is full takes no new size.** The library drops nothing to make room. Whoever drops a collection
  of before that is not copied yet loses its vectors: those items are embedded again, or found by their words only.
- Zilliz: a partition is 64 bytes at most, an item key 256. The copy of the text in a
  vector row is cut at 65,535 bytes. An upsert deletes and then inserts, so a failure between the two leaves
  the item without vectors until the retry.
- DynamoDB queue: a kind and a key together stay under 1,024 bytes.
- SQLite vectors are compared one by one. That takes 3.5 ms for 100,000 vectors of 384 numbers.

## 9. Security

**One way out.** Every vendor call goes through `DirectTransport` in `core/net/safe_client.py`, because the
request carries a customer's key and text. (The stores' own drivers connect to Postgres, Zilliz and DynamoDB.)
It enforces:

- https only, and TLS is always verified
- only the vendor addresses given when the client was built; a path is plain segments, so nothing a vendor
  answers can send a request elsewhere
- no redirects: following one would send the key to another address
- no proxy or certificate setting from the environment, and no cookies
- no TLS secrets in a file: `SSLKEYLOGFILE` is ignored. (boto3 does read it, so a host never sets it.)
- a time limit of 300 seconds and a size limit of 128 MB per answer. Both hold for everything the server sends,
  the headers and what follows a packed body included. The size counts before and after unpacking

On the Mac the engine's `GatewayTransport` takes this place. The engine has neither a key nor a network: the call
goes to the app over a local socket, and the app adds the key of the account that it names and calls the vendor.

**Every read is scoped.** Every search and every read of an item names its partitions. The hybrid search checks
each hit again, so a store that answers too much leaks nothing. Shared items come only from `grants`, and
are looked for in the text index only: no search opens another customer's vector store. Only the
sweeps read the queue across partitions, and its rows hold ids, versions and times, never text.

**Never logged, never in a metric label:** text, queries, keys, the Postgres address, customer ids and item
keys. Logs carry counts and stable codes. `core/metrics.py` drops every label that is not on its list. The
errors of a vendor call and of a text search hold a code only. The Zilliz and DynamoDB drivers' own errors pass
through as they are, so a host logs their class, not their message. A retry logs the class and a code. The `repr`
of a record or of a vendor's answer (`Doc`, `Chunk`, `HttpResponse` and the others) shows no text.

**What a vendor sees.**

- Of stored items, only what the customer allows (`may_embed`): the text of the chunks, with random-looking ids
  in place of ours.
- Of a search, the question. `may_embed` is not asked about it. A search without a target sends nothing.
- The customer's own key. It is never used for another customer's text or question, and never shown to another
  vendor.

**Vendor copies are deleted.**

- After a job's vectors are stored, the library deletes the job's files at the vendor.
- `delete_partition` does the same for running jobs, when it gets the customer's targets, and `end_jobs` goes on
  with it.
- If the vendor refuses, every later `poll` asks again until the vendor's own limit of 30 days is over.
- "Not found" counts as deleted only when the same key can see the job. After a change to another account's key the
  copy is still in the old account: the job stays on the list and is counted as not deleted. For this the job's row
  keeps a mark of the key it was sent with: 16 characters made with the job's random id. The key cannot be found out
  from it, nor whether two jobs had the same one. Of the keys the vendor has refused for a job, the row keeps such a
  mark too, and since when.
- `DeleteReport.undiscarded` says of how many jobs something may still be at the vendor. For `no_key` of them it is
  certain that no given key can delete them.
- The ids a vendor and its results carry are made with a random part that only the job's row holds. Nobody can find out
  from them which customer or item they stand for.

**Deleted text on SQLite.**

- What the text index and the vectors delete or replace is overwritten with zeros (`secure_delete`), whoever
  opened the file.
- The words of deleted chunks stay in the word index, and older pages in the write-ahead log, until the host
  calls `SqliteText.erase_deleted()`. It works in short writes. `remove_partition` takes the words out itself.
- Rarely, a copy of a row stays in the unused part of a page. `erase_deleted(vacuum=True)` writes the whole file
  anew, and nothing deleted is left. Other writes wait meanwhile.

**Tables.**

- The Postgres tables are in a schema of their own, `rag`. `PostgresText` refuses `public`: hosted databases open it
  to other roles. In Supabase, never add `rag` to the API's exposed schemas.
- `ensure_schema()` takes away what the database's default privileges give to others, and turns row level security
  on with no policy. So only the role that ran it can use the tables, and also Supabase's `service_role`, which
  bypasses row level security, is refused.
- `PostgresText.from_dsn` refuses a remote address without `sslmode=verify-full`.

A host may use a role that can only search. The owner role gives it this once, after the first `ensure_schema()`. A
policy is needed besides the grant:

```sql
GRANT USAGE ON SCHEMA rag TO rag_reader;
GRANT SELECT ON rag.rag_chunks TO rag_reader;
CREATE POLICY reads ON rag.rag_chunks FOR SELECT TO rag_reader USING (true);
```

## 10. What a new version changes for a host

A host names a version in its lock, or takes the library from the checkout. Whoever moves it to a newer one switches
on what is listed here under every version in between. A change of the earlier API that a host can notice is added
here, in the same commit.

**0.2.1**

| Where | What a host notices |
| -- | -- |
| `rag.ingest` with `looked_at` | With the target's `older_stay` it raises `ingest.OlderUnknown` when the vector store cannot say whether the item has older vectors. The store's error is the cause. The words are written by then. Before, the item counted as an older one and got no vectors. Call it again. |

**0.2.0**, after 0.1.55 (the first version with `core/` and `adapters/`)

| Where | What a host notices |
| -- | -- |
| `utils/vector_db.py` | DynamoDB and KMS are given `RAG_AWS_TIMEOUT_SECONDS` for each of at most 4 tries, not the driver's 60 seconds. Connecting to a cluster ends within `core.net.time_limit`, where the host has set one. |
| `get_milvus_clients_for_delete` | The platform's cluster comes first. The customer's own cluster behind it is opened by the first call made on it, so what is wrong with it is raised then. A row whose connection is not whole raises `VectorDBUnusable`, which is no `VectorDBNotConfigured`: nothing is deleted yet, so try again. |
| `TenantGuardedClient.upsert` | It is refused. Use `delete` and `insert`. |
| `utils/retry.py` | `retry` and `retry_call` take `time_left`, and begin no try that would come too late. Through `RetryingProxy`, a call's `timeout` is the time for all its tries together. Before, each try had it anew. |
| `rag.search` | `SearchResult.part_failed` is new. Nothing found with it set is an error and not "nothing found" (§4). |
| `rag.search` | It takes `earlier`, which has the vectors of an account's earlier models searched too, and `embedded`, a query's vectors the host has already. Without them nothing changes (§4). |
| `SearchPolicy`, `RAG_FLOORS` | `granularity="parent"` gives one result under each parent. `RAG_FLOORS` sets the floor of each policy. |
| `VectorIndex.search`, `VectorIndex.texts` | They take one `partition`, the searcher's, and no list of them. Shared items are found by words only (§4). |
| `VectorIndex.models` | It is new, and every adapter of a host's own needs it for `earlier`. |
| `VectorIndex.delete_outdated` | It is new, and every adapter of a host's own needs it: a save deletes an item's vectors of an earlier text in other models (§4). |
| `ZillizVectors` | It keeps vectors in one collection for each size, and searches no other (§2). `kinds=`, `own_cluster=` and `undescribed_model=` are gone. A host copies the older vectors once (§7). `VectorStoreFull` and `NameTaken` are new codes of a hold. |
| `VectorIndex.ready` | It is new, and every adapter of a host's own needs it: it makes room for a model's vectors before any are bought. |
| `VectorIndex.models`, `VectorIndex.delete_outdated` | They take `besides` as `ModelSpec`s, not as ids of models. |
| `rag.remove_leftovers` | It takes `targets`, as `rag.ingest` does. |
| `observability` | `ErrorWithoutText` stands in a log record for an exception whose text must reach no handler. `describe_error` and `JsonFormatter` then tell the class and code of the exception it stands for. |
| the token chunker | A text that quotes a special token, such as `<\|endoftext\|>`, is cut like any other text. Before, it was refused. |
| `utils/usage_tracking.py` | Log lines and errors name a code or a status, and no longer the customer, the row or the vendor's answer. |
| `processors`, `chunkers`, `models`, `utils/embedding_utils.py`, `utils/voyage_batch.py`, `utils/text_preprocessor.py` | They are gone, with every name `import encoding_library` had: nothing embeds or writes but `core/` and its adapters. The rows they left in customers' clusters are described in `tests/engine_rows.py`. |
| `utils` | `vendor_keys` gives a customer's own key or none: `resolve_embedding_key` and `effective_embedding_model` are gone. So are `platform_keys`' `exact_model`, `locked_model_for`, `has_key` and `secret_of`, `retry.is_retriable_vendor_error`, and what named collections and rows in `vector_db` and `model_registry`. |
| the package | It needs Python 3.11, and `httpx` and `tiktoken` are all it depends on. A host names an extra for each driver it uses: `aws` for the keys, `zilliz`, `postgres`, and so on. `legacy`, which the cloud's engine names, holds what `aws` does. The extra `ml` and `encoding_library/test.py` are gone. |
