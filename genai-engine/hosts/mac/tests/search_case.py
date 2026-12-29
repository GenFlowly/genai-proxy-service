"""The Mac's search over a file of its own, for tests: a model made of hashes
stands in for granite, and nothing opens a connection."""
import os
import shutil
import socket
import tempfile
import unittest
from unittest import mock

import ports
from encoding_library.adapters.memory import HashVendor
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.core.registry import StaticRegistry, spec_from_manifest
from hosts.mac import db, rag, search
from hosts.mac.routes import search as routes
from hosts.mac.storage import SqliteStorage

MODEL = spec_from_manifest({"id": rag.GRANITE, "dims": 256, "maxTokens": 8192})


def no_network():
    def refuse(*args, **kwargs):
        raise AssertionError("a connection was opened")

    return mock.patch.multiple(socket.socket, connect=refuse, connect_ex=refuse)


class SearchCase(unittest.TestCase):
    MODELS_DIR = None
    SPECS = [MODEL]

    def vendors(self):
        return {OnnxVendor.name: self.vendor}

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="srch")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "engine.sqlite")
        self.prepare()
        self.vendor = HashVendor()
        self.open()

    def prepare(self):
        """The file the engine starts on."""
        db.migrate(self.path)

    def open(self):
        self.database = db.Database(self.path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)
        self.rag = self.make_rag()
        self.index = search.install(self.database, self.rag, self.store)
        self.indexer = search.indexer()
        self.addCleanup(search.reset)
        ports.install("storage", self.store)
        self.addCleanup(ports.uninstall, "storage")
        self.port = search.LocalSearchPort(self.index, self.store)

    def make_rag(self):
        if self.MODELS_DIR:
            return rag.open_rag(self.database, self.MODELS_DIR)
        return rag.open_rag(self.database, None, vendors=self.vendors(), registry=StaticRegistry(self.SPECS))

    def restart(self):
        """The engine again, on the file as it is."""
        search.reset()
        self.database.close()
        self.open()

    def settle(self):
        """One pass of the indexer: everything that is to be done now."""
        self.indexer.work()

    def conversation(self, account, cid, space="chat", title=None):
        self.store.put_item(account, "Conversation", {"conversationId": cid, "title": title or cid,
                                                       **({"space": space} if space == "build" else {})})

    def question(self, account, cid, mid, text, at="2026-12-20T10:00:00Z", prev=""):
        self.store.put_item(account, "Message", {"messageId": mid, "conversationId": cid, "text": text,
                                                  "role": "user", "createdAt": at, "previousMessageId": prev})

    def reply(self, account, cid, mid, text, prev, at="2026-12-20T10:00:05Z"):
        self.store.put_item(account, "Message", {"messageId": mid, "conversationId": cid, "text": text,
                                                  "role": "assistant", "createdAt": at, "previousMessageId": prev})

    def exchange(self, account, cid, n, question, reply):
        self.question(account, cid, f"Q{n}", question)
        self.reply(account, cid, f"R{n}", reply, f"Q{n}")

    def agent(self, kind, **raw):
        return self.index.put_agent_document(**routes._agent_doc(kind, raw))

    def note(self, path, text, rev="1", workspace=None):
        return self.agent("note", path=path, text=text, rev=rev, workspaceId=workspace)

    def found(self, query, account="local", kinds=("conversation",), **kw):
        return [hit.ref.key for hit in self.index.find(query, account, kinds=list(kinds), top_n=50, **kw)[0]]

    def held(self, account):
        """What the index has of a partition, whatever store it is in."""
        conn = self.database.conn()
        out = {}
        for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").fetchall():
            columns = [r[1] for r in conn.execute(f'PRAGMA table_info("{table}")')]
            if "partition" in columns and (n := conn.execute(f'SELECT count(*) FROM "{table}" WHERE "partition" = ?',
                                                             (account,)).fetchone()[0]):
                out[table] = n
        return out
