"""A database of its own on the Milvus server RAG_TEST_MILVUS_URI names: the
collections by size have the same names for everybody, so tests that run at
once would share them in one database."""
import os
import uuid
from typing import Optional

URI = os.environ.get("RAG_TEST_MILVUS_URI")
TOKEN = os.environ.get("RAG_TEST_MILVUS_TOKEN", "")
SKIP_REASON = "RAG_TEST_MILVUS_URI names no Milvus server"


class MilvusDatabase:
    """`collections`: how many it takes at most, as a plan of Zilliz's limits it."""

    def __init__(self, collections: Optional[int] = None):
        from pymilvus import MilvusClient

        self.name = f"rag_test_{uuid.uuid4().hex[:12]}"
        self._server = MilvusClient(uri=URI, token=TOKEN)
        self._server.create_database(self.name, properties={"database.max.collections": collections} if collections else None)
        self.client = MilvusClient(uri=URI, token=TOKEN, db_name=self.name)

    def empty(self) -> None:
        for name in self.client.list_collections():
            self.client.drop_collection(name)

    def close(self) -> None:
        self.empty()
        self.client.close()
        self._server.drop_database(self.name)
        self._server.close()
