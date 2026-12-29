"""The record stores against one suite (tests/conformance/record_store.py)."""
import unittest

import records_fixtures as fx
from conformance.record_store import CHILD, CREATED, ITEM, OWNED, SCOPE, RecordStoreConformance
from encoding_library.adapters.dynamo_records import DynamoRecords
from encoding_library.adapters.memory import MemoryRecords
from encoding_library.adapters.sqlite_records import SqliteRecords
from encoding_library.core import metrics
from encoding_library.core.types import Doc


class MemoryRecordsConformance(RecordStoreConformance, unittest.TestCase):
    adapter = MemoryRecords
    SERVES_EVERY_KIND = True

    def make(self):
        self.records = MemoryRecords()
        return self.records

    def seed(self, partition, kind, key, *, text, title=None, parent=None, revision=1, scope=SCOPE):
        scope = scope if kind == CHILD else None
        self.records.put(Doc(partition, kind, key, text, revision, CREATED, scope=scope, parent=parent), title)

    def hide(self, partition, kind, key, parent=None):
        self.records.hidden.add((partition, kind, key))

    def remove(self, partition, kind, key, parent=None):
        self.records.remove(partition, kind, key)


class _Rows(RecordStoreConformance):
    """Seeds rows as the proxy's repositories write them, into `self.sandbox`."""

    def setUp(self):
        metrics.set_sink(metrics.MemorySink(), strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.versions = {}
        super().setUp()

    def make(self):
        return self.sandbox.records()

    @staticmethod
    def _question(key):
        return f"{key}-question"

    def seed(self, partition, kind, key, *, text, title=None, parent=None, revision=1, scope=SCOPE):
        if kind == ITEM:
            self.sandbox.put("instruction", fx.instruction_row(partition, key, revision, title, text))
            self.versions.setdefault((partition, key), set()).add(revision)
            return
        if kind == OWNED:
            self.sandbox.put("memory", fx.memory_row(partition, key, text))
            return
        updated = f"2026-12-20T10:00:{10 + revision}Z"
        self.sandbox.put("conversation", fx.conversation_row(partition, parent, title=title, updated=updated, space=scope))
        self.sandbox.put("message", fx.message_row(partition, parent, self._question(key), "user", "What was asked?"))
        self.sandbox.put("message", fx.message_row(partition, parent, key, "assistant", text,
                                                   previous=self._question(key), updated=updated))

    def hide(self, partition, kind, key, parent=None):
        if kind == ITEM:
            for version in self.versions[(partition, key)]:
                self.sandbox.put("instruction", {**fx.instruction_row(partition, key, version, "Hidden", "hidden"),
                                                 "is_delete": True})
        else:
            self.sandbox.put("conversation", fx.conversation_row(partition, parent, archived_at="2026-12-21T00:00:00Z"))

    def remove(self, partition, kind, key, parent=None):
        if kind == ITEM:
            for version in self.versions.pop((partition, key)):
                self.sandbox.delete("instruction", {"instructionId": key, "version": version}, account=partition)
            return
        if kind == OWNED:
            self.sandbox.delete("memory", {"customerId": partition, "memoryId": key}, account=partition)
            return
        self.sandbox.delete("message", {"conversationId": parent, "messageId": key}, account=partition)
        self.sandbox.delete("conversation", {"customerId": partition, "conversationId": parent}, account=partition)


class SqliteRecordsConformance(_Rows, unittest.TestCase):
    adapter = SqliteRecords

    def setUp(self):
        self.sandbox = fx.SqliteSandbox()
        self.addCleanup(self.sandbox.close)
        super().setUp()


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class DynamoRecordsConformance(_Rows, unittest.TestCase):
    adapter = DynamoRecords
    LOOKS_ELSEWHERE = False

    @classmethod
    def setUpClass(cls):
        cls.sandbox = fx.DynamoSandbox()
        cls.addClassCleanup(cls.sandbox.close)


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class LocatingDynamoRecordsConformance(DynamoRecordsConformance):
    """The host's locator knows every message's conversation, as it was saved."""
    LOOKS_ELSEWHERE = True

    def make(self):
        self.parents = {}
        return self.sandbox.records(locate=lambda *item: self.parents.get(item))

    def seed(self, partition, kind, key, *, parent=None, **fields):
        self.parents[(partition, kind, key)] = parent
        super().seed(partition, kind, key, parent=parent, **fields)


if __name__ == "__main__":
    unittest.main()
