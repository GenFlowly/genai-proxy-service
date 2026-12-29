"""The account's vectors in its own Zilliz, written by the engine (UA-637).
Reachable over Fly's private network like /turns; the proxy relays the Mac
app's sync (`/api/v1/sync/vectors*`) here with the account in X-Customer-Id.

  POST /vectors/upsert   {model, modelRevision, chunkParams, rows: [{id, itemId, chunk, chunks?, dataType, text, metadata, vector}]}
      → {upserted}. The rows go to the model's collection of each dataType
      (created with its metadata when missing). An item's chunks may come in
      several calls, in any order and more than once; its first chunk
      replaces its earlier text. `chunks`, how many the item's text has,
      removes what an earlier text has beyond them. 409
      VECTOR_DB_NOT_CONFIGURED without a vector DB, 409
      VECTORS_COLLECTION_STALE when the collection holds vectors of another
      revision or size. A push never starts a re-embed. 504 when the
      vector DB doesn't answer in time; the caller sends the call again, as
      after any failure.
  POST /vectors/delete   {model, itemIds, dataType?} → {deleted}. The items
      go from the collections of every model, not only the one named.
  POST /vectors/reembed  {model} → 202 with the run's status: the account's
      content in other models' collections re-chunked and re-embedded into
      the model's on the account's own key, in the background, chats only
      while the account indexes them (ports.cloud.reembed); 409
      EMBEDDING_KEY_MISSING without a key.
  GET  /vectors/reembed  → the last run's status, or 204.

The rows' vectors never pass through an embedding call here: the Mac made
them on the account's model. Nothing of a row is logged but its counts.
"""
import asyncio
import logging
import os
import re

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

import service_auth
from graph import off_loop
from ports.cloud import reembed
from ports.cloud import vectors as cloud_vectors

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/vectors")

MAX_ROWS_PER_CALL = int(os.environ.get("VECTORS_MAX_ROWS_PER_CALL", 200))
MAX_ITEMS_PER_DELETE = int(os.environ.get("VECTORS_MAX_ITEMS_PER_DELETE", 500))
_CUSTOMER_ID = re.compile(r"^[A-Za-z0-9_.@:-]{1,128}$")
_ID = re.compile(r"^[^\x00-\x1f]{1,256}$")
CODE_NO_VECTOR_DB = "VECTOR_DB_NOT_CONFIGURED"
CODE_STALE = "VECTORS_COLLECTION_STALE"
CODE_OUT_OF_TIME = "VECTORS_OUT_OF_TIME"
# Less than the 60 s the proxy waits for the answer.
_WRITE_SECONDS = 50.0

_vectors = cloud_vectors.ZillizVectors()


def _refused(status: int, code: str, **params) -> JSONResponse:
    body = {"code": code}
    if params:
        body["params"] = {k: str(v) for k, v in params.items()}
    return JSONResponse(body, status_code=status)


def _customer(request: Request):
    signed = service_auth.identity(request)
    customer_id = signed.customer_id if signed else ""
    return customer_id if _CUSTOMER_ID.match(customer_id) else None


async def _body(request: Request):
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


def _model(body: dict):
    model = body.get("model")
    try:
        cloud_vectors.model_parts(model)
    except ValueError:
        return None
    return model


def _row(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    chunk_id, item_id, data_type = raw.get("id"), raw.get("itemId"), raw.get("dataType")
    vector, text, chunk = raw.get("vector"), raw.get("text"), raw.get("chunk")
    if not isinstance(chunk_id, str) or not _ID.match(chunk_id) or not isinstance(item_id, str) or not _ID.match(item_id):
        return None
    if data_type not in cloud_vectors.GROUP_FIELDS or not isinstance(vector, list) or not vector:
        return None
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in vector):
        return None
    if text is not None and not isinstance(text, str):
        return None
    if not isinstance(chunk, int) or isinstance(chunk, bool) or chunk < 0:
        return None
    metadata, chunks = raw.get("metadata"), raw.get("chunks")
    # A number that can't be the row's text's says nothing.
    chunks = chunks if isinstance(chunks, int) and not isinstance(chunks, bool) and chunks > chunk else None
    return {"id": chunk_id, "item_id": item_id, "chunk": chunk, "chunks": chunks, "data_type": data_type, "text": text or "",
            "metadata": metadata if isinstance(metadata, dict) else {}, "vector": [float(v) for v in vector]}


def _not_configured(error: Exception) -> bool:
    """encoding_library.utils.vector_db.VectorDBNotConfigured (or its platform
    subclass), told by name so this module never imports the cloud libraries."""
    return any(cls.__name__ in ("VectorDBNotConfigured", "NoPlatformVectorDB") for cls in type(error).__mro__)


@router.post("/upsert")
async def upsert(request: Request):
    customer_id = _customer(request)
    if customer_id is None:
        return _refused(400, "INVALID_REQUEST")
    body = await _body(request)
    if body is None:
        return _refused(400, "INVALID_REQUEST_BODY")
    model = _model(body)
    raw_rows = body.get("rows")
    if model is None or not isinstance(raw_rows, list) or not raw_rows:
        return _refused(400, "INVALID_REQUEST_BODY")
    if len(raw_rows) > MAX_ROWS_PER_CALL:
        return _refused(413, "VECTORS_TOO_MANY_ROWS", max=MAX_ROWS_PER_CALL)
    rows = [_row(raw) for raw in raw_rows]
    if any(row is None for row in rows):
        return _refused(400, "INVALID_REQUEST_BODY")
    dims = {len(r["vector"]) for r in rows}
    if len(dims) != 1:
        return _refused(400, "INVALID_REQUEST_BODY")
    revision = body.get("modelRevision") if isinstance(body.get("modelRevision"), str) else None
    chunk_params = body.get("chunkParams") if isinstance(body.get("chunkParams"), dict) else {}
    try:
        written = await off_loop.search(customer_id, _WRITE_SECONDS, _vectors.upsert, model, rows,
                                        model_revision=revision, chunk_params=chunk_params, account_id=customer_id)
    except off_loop.SearchOutOfTime:
        return _refused(504, CODE_OUT_OF_TIME)
    except cloud_vectors.CollectionStale as stale:
        logger.info("Vectors for %s refused: %s holds another revision or size", customer_id, stale.collection)
        return _refused(409, CODE_STALE, collection=stale.collection)
    except Exception as error:
        if _not_configured(error):
            return _refused(409, CODE_NO_VECTOR_DB)
        raise
    logger.info("Vectors for %s: %d row(s) of %d item(s) upserted into %s", customer_id, written,
                len({r["item_id"] for r in rows}), model)
    return {"upserted": written}


@router.post("/delete")
async def delete(request: Request):
    customer_id = _customer(request)
    if customer_id is None:
        return _refused(400, "INVALID_REQUEST")
    body = await _body(request)
    if body is None:
        return _refused(400, "INVALID_REQUEST_BODY")
    model = _model(body)
    items = body.get("itemIds")
    data_type = body.get("dataType")
    if (model is None or not isinstance(items, list) or not items
            or not all(isinstance(i, str) and _ID.match(i) for i in items)
            or (data_type is not None and data_type not in cloud_vectors.GROUP_FIELDS)):
        return _refused(400, "INVALID_REQUEST_BODY")
    if len(items) > MAX_ITEMS_PER_DELETE:
        return _refused(413, "VECTORS_TOO_MANY_ROWS", max=MAX_ITEMS_PER_DELETE)
    try:
        removed = await off_loop.search(customer_id, _WRITE_SECONDS, _vectors.delete, model, account_id=customer_id,
                                        item_ids=items, data_type=data_type)
    except off_loop.SearchOutOfTime:
        return _refused(504, CODE_OUT_OF_TIME)
    except Exception as error:
        if _not_configured(error):
            return _refused(409, CODE_NO_VECTOR_DB)
        raise
    return {"deleted": removed}


@router.post("/reembed", status_code=202)
async def start_reembed(request: Request):
    customer_id = _customer(request)
    if customer_id is None:
        return _refused(400, "INVALID_REQUEST")
    body = await _body(request)
    model = _model(body or {})
    if model is None:
        return _refused(400, "INVALID_REQUEST_BODY")
    try:
        await asyncio.to_thread(reembed.account_embedder, customer_id, model)
    except reembed.NoEmbeddingKey:
        return _refused(409, reembed.NoEmbeddingKey.code)
    except Exception as error:
        if _not_configured(error):
            return _refused(409, CODE_NO_VECTOR_DB)
        raise
    return await asyncio.to_thread(reembed.start, customer_id, model, vectors=_vectors)


@router.get("/reembed")
async def reembed_status(request: Request):
    customer_id = _customer(request)
    if customer_id is None:
        return _refused(400, "INVALID_REQUEST")
    found = reembed.status(customer_id)
    return found if found is not None else Response(status_code=204)
