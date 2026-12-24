"""Vectors in the customer's Zilliz (BYOK).

The cloud's reads and writes still run through the engine's existing paths
(graph/nodes/retrieval.py, graph/nodes/memory.py, routes/notes.py and the
encoding server), which build their own per-model collections. This class
gives the port's search and delete over those collections, so new code can
take a VectorPort on either host; upsert follows with the shared chunker in
the cloud (UA-637).
"""


class ZillizVectors:
    def _client(self, account_id):
        from encoding_library.utils.vector_db import get_milvus_client
        return get_milvus_client(account_id)

    def upsert(self, model, rows, *, revision=None, chunk_params=None):
        raise NotImplementedError("cloud upserts go through the encoding server until UA-637")

    def search(self, model, vector, *, account_id, top_k=10, data_types=None, item_ids=None,
               exclude_item_ids=None, min_score=None):
        from encoding_library.utils.vector_db import customer_filter
        client = self._client(account_id)
        hits = client.search(collection_name=model, data=[vector], limit=top_k,
                             filter=customer_filter(account_id), output_fields=["*"])
        out = []
        for hit in (hits[0] if hits else []):
            entity = dict(hit.get("entity") or {})
            entity.pop("vector", None)
            score = float(hit.get("distance", 0.0))
            if min_score is not None and score < min_score:
                continue
            out.append({**entity, "score": score})
        return out

    def delete(self, model, *, account_id, item_ids=None):
        raise NotImplementedError("cloud deletes go through routes/notes.py until UA-637")

    def count(self, model, *, account_id):
        raise NotImplementedError("not needed in the cloud")
