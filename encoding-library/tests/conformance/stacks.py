"""The two stacks a host builds, each a Rag over real stores, and what is
driven through both.

    MacStack      one SQLite file: text, vectors, records, queue and jobs
    CloudStack    Postgres, Milvus, DynamoDB (source tables, and the queue table)

A Stack is given the same specs, vendors and items as the other one, so what
they answer differently comes from their stores. The cloud needs the services
of RAG_TEST_POSTGRES_DSN, RAG_TEST_DYNAMODB_ENDPOINT and RAG_TEST_MILVUS_URI
(MISSING says which are not there).
"""
import importlib.util
import os
from typing import Callable, Mapping, Optional, Sequence

import dynamo_queue_table
import records_fixtures as rows_fx
import text_fixtures as text_fx
from conformance.library import Entry
from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.adapters.sqlite_vectors import SqliteVectors
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.config import RagConfig
from encoding_library.core.embed.protocol import Vendor
from encoding_library.core.rag import Rag, embed_everything
from encoding_library.core.registry import ModelSpec, StaticRegistry
from encoding_library.core.search.policy import Policy
from encoding_library.core.types import Doc, EmbedTarget, SearchResult

KINDS = ("conversation", "memory", "instruction", "part")
EVERYTHING = 10_000
# The attributes a row is deleted by in each host's store.
_CLOUD_KEYS = {"message": ("conversationId", "messageId"), "memory": ("customerId", "memoryId"),
               "instruction": ("instructionId", "version"), "part": ("partId", "version")}
MILVUS_ENV = "RAG_TEST_MILVUS_URI"
_NEEDED = ((text_fx.DSN_ENV, text_fx.postgres_dsn()), (rows_fx.ENDPOINT_ENV, rows_fx.dynamo_endpoint()),
           (MILVUS_ENV, os.environ.get(MILVUS_ENV)))
MISSING = [name for name, value in _NEEDED if not value]
MISSING += [f"the {module} package" for module in ("numpy", "psycopg", "boto3", "pymilvus")
            if importlib.util.find_spec(module) is None]


class Stack:
    """`rows` keeps the source rows and `rag` indexes them. `targets` says
    what each partition embeds with."""
    name = ""

    def __init__(self, specs: Sequence[ModelSpec], vendors: Mapping[str, Vendor], targets: Mapping[str, EmbedTarget],
                 config: RagConfig, clock: Callable[[], float]):
        self.specs, self.targets, self.clock = list(specs), dict(targets), clock
        self._closing: list[Callable[[], None]] = []
        try:
            self.rag = Rag(config, vendors=vendors, registry=StaticRegistry(specs), may_embed=embed_everything,
                           **self._stores())
        except BaseException:
            self.close()
            raise
        self.records = self.rag.records
        for kind in KINDS:
            self.rag.register_kind(kind)

    def _stores(self) -> dict:
        raise NotImplementedError

    def close(self) -> None:
        while self._closing:
            self._closing.pop()()

    # --- the host's part -------------------------------------------------------
    def write(self, entry: Entry) -> None:
        for what, row in entry.rows:
            self.rows.put(what, row)

    def erase(self, entry: Entry) -> None:
        """The item's rows are gone, every version of them; its conversation stays."""
        for what, row in entry.rows:
            if what != "conversation":
                self.rows.delete(what, self._row_key(what, row), account=entry.partition)

    def _row_key(self, what: str, row: dict) -> dict:
        raise NotImplementedError

    def load(self, entry: Entry) -> Optional[Doc]:
        return self.records.load(entry.partition, entry.kind, entry.key, parent=entry.parent)

    def index(self, entry: Entry, *, mode: Optional[str] = None, now: Optional[float] = None):
        """What a host does when an item was saved: the row as it is now, into the index."""
        return self.rag.ingest(self.load(entry), target=self.targets.get(entry.partition), mode=mode,
                               now=self.clock() if now is None else now)

    def save(self, entry: Entry, *, mode: Optional[str] = None):
        self.write(entry)
        return self.index(entry, mode=mode)

    def search(self, partitions: Sequence[str], query: str, policy: Policy, *, targets=None, **filters) -> SearchResult:
        """Every fused hit, not the first page of them. Asked with the
        searcher's own targets, as a host does."""
        if targets is None:
            targets = {partition: self.targets[partition] for partition in partitions if partition in self.targets}
        return self.rag.search(partitions, query, policy=policy, top_n=EVERYTHING, targets=targets, **filters)

    def drop(self, entry: Entry):
        return self.rag.delete(entry.partition, entry.kind, entry.key)

    # --- the workers -----------------------------------------------------------
    def embed_pending(self, **options):
        return self.rag.embed_pending(targets=self.targets.get, now=self.clock(), **options)

    def sweep(self):
        return self.rag.sweep(targets=self.targets.get, now=self.clock())

    def poll(self):
        return self.rag.poll(targets=self.targets.get, now=self.clock())


class MacStack(Stack):
    name = "mac"

    def _row_key(self, what: str, row: dict) -> dict:
        if what not in ("instruction", "part"):
            return row
        # Its item's id and its version, as SqliteSandbox.put writes it.
        return {f"{what}Key": f"{row[f'{what}Id']}#{int(row['version']):010d}"}

    def _stores(self) -> dict:
        self.rows = rows_fx.SqliteSandbox()
        self._closing.append(self.rows.close)
        db = self.rows.db
        return {"text": SqliteText(db), "vectors": SqliteVectors(db), "records": self.rows.records(),
                "pending": SqlitePending(db, clock=self.clock), "jobs": SqliteJobs(db)}


class CloudStack(Stack):
    """Its Milvus collections are named by the models: a spec's name must be this run's own."""
    name = "cloud"

    def _row_key(self, what: str, row: dict) -> dict:
        return {name: row[name] for name in _CLOUD_KEYS[what]}

    def _stores(self) -> dict:
        import uuid

        from pymilvus import MilvusClient

        postgres = text_fx.PostgresSandbox()
        self._closing.append(postgres.close)
        text = postgres.index()
        text.ensure_schema()
        self.rows = rows_fx.DynamoSandbox()
        self._closing.append(self.rows.close)
        client = self.rows.client
        queue = f"rag-queue-stack-{uuid.uuid4().hex[:12]}"
        client.create_table(**dynamo_queue_table.table_request(queue))
        self._closing.append(lambda: client.delete_table(TableName=queue))
        milvus = MilvusClient(uri=os.environ[MILVUS_ENV], token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self._closing += [milvus.close, lambda: self._drop_collections(milvus)]
        return {"text": text, "vectors": ZillizVectors(lambda partition: milvus, consistency_level="Strong"),
                "records": self.rows.records(), "pending": DynamoPending(queue, client=client, clock=self.clock),
                "jobs": DynamoJobs(queue, client=client)}

    def _drop_collections(self, milvus) -> None:
        mine = tuple("_" + spec.name.replace("-", "_") for spec in self.specs)
        for name in milvus.list_collections():
            if name.endswith(mine):
                milvus.drop_collection(name)
