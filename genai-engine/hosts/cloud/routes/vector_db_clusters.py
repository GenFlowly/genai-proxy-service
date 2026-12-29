"""Platform vector DB cluster checks for the admin panel (UA-508).

A VECTOR_DB row of SystemApiKeys is a platform Zilliz cluster: its token in
encryptedKey (a rotation's candidate in stagedEncryptedKey) and its endpoint
in encryptedEndpoint, both KMS-encrypted by the proxy, which never decrypts
them. This route reads the row by id, decrypts both and makes the admin
side's few REST v2 calls: list the collections (to validate a cluster or a
new token), count the rows (before a cluster is retired), and find another
live cluster on the same endpoint (before one is added).

The endpoint and token are secrets: neither is logged, and nothing this
returns carries them or the cluster's response text, only an outcome and a
short reason ("HTTP 401", "code 1800"). Only the signed admin scope may ask
(service_auth.require_admin). Calls never follow a redirect, so the
token never goes to another host, and only https endpoints under the allowed
host suffixes are called (PLATFORM_VECTOR_DB_HOST_SUFFIXES, else Zilliz
Cloud's domains), the same rule the proxy applies when an admin types one.
"""
import asyncio
import ipaddress
import logging
import os
from typing import Optional
from urllib.parse import urlsplit

import httpx
from boto3.dynamodb.conditions import Key
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

import service_auth

from encoding_library.utils.secrets_cache import kms_decrypt, platform_key_context
from graph.credentials import PLATFORM_KEYS_TABLE_NAME, _shared_clients

logger = logging.getLogger(__name__)

router = APIRouter()

KIND_VECTOR_DB = "VECTOR_DB"
STATUS_RETIRED = "RETIRED"
DEFAULT_HOST_SUFFIXES = ("zillizcloud.com", "zilliz.com")
ALLOWED_PORTS = (443, 19530)
MAX_ENDPOINT_LENGTH = 512
TIMEOUT_SEC = 5.0

OK = "ok"
REJECTED = "rejected"
UNAVAILABLE = "unavailable"
DUPLICATE = "duplicate"


class ClusterCheckRequest(BaseModel):
    platform_key_id: str
    # Check the token a rotation staged (stagedEncryptedKey) instead of the one in use.
    staged: bool = False
    # Also count the rows of every collection (a retirement needs an empty cluster).
    count_rows: bool = False
    # Answer "duplicate" when another live cluster row has the same endpoint (an add).
    unique_endpoint: bool = False


class ClusterCheckResponse(BaseModel):
    outcome: str
    collections: list[str] = []
    rows: Optional[int] = None
    reason: Optional[str] = None
    duplicate_of: Optional[str] = None


def _host_suffixes() -> list[str]:
    raw = os.environ.get("PLATFORM_VECTOR_DB_HOST_SUFFIXES", "")
    suffixes = [s.strip().lower().lstrip(".") for s in raw.split(",") if s.strip()]
    return suffixes or list(DEFAULT_HOST_SUFFIXES)


def normalize_endpoint(endpoint: Optional[str]) -> Optional[str]:
    """`endpoint` as "https://host[:port]" (lowercase host, no trailing slash),
    or None when it is not one this platform connects to: https only, no user
    info, path, query or fragment, a host name (never an IP address or
    localhost) under an allowed suffix, port 443 or 19530 when named. The
    proxy's ZillizRestClient.normalizeEndpoint, which an admin's input passes
    before it is stored."""
    raw = (endpoint or "").strip()
    if not raw or len(raw) > MAX_ENDPOINT_LENGTH or any(c.isspace() or not c.isprintable() for c in raw):
        return None
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() != "https" or parts.username is not None or parts.password is not None:
        return None
    if parts.query or parts.fragment or parts.path not in ("", "/"):
        return None
    host = (parts.hostname or "").rstrip(".")
    if not host or host == "localhost" or ":" in host:
        return None
    try:
        ipaddress.ip_address(host)
        return None
    except ValueError:
        pass
    if not any(host == s or host.endswith("." + s) for s in _host_suffixes()):
        return None
    if port is not None and port not in ALLOWED_PORTS:
        return None
    return f"https://{host}" if port is None else f"https://{host}:{port}"


def _row(key_id: str) -> Optional[dict]:
    """The cluster's row as it is now: a rotation's staged token or a
    retirement's count must not read a cached copy."""
    ddb, _ = _shared_clients()
    return ddb.Table(PLATFORM_KEYS_TABLE_NAME).get_item(Key={"keyId": key_id}, ConsistentRead=True).get("Item")


def _live_cluster_rows() -> list[dict]:
    """Every VECTOR_DB row but the RETIRED ones, by the kind index."""
    ddb, _ = _shared_clients()
    table = ddb.Table(PLATFORM_KEYS_TABLE_NAME)
    index = os.environ.get("SYSTEM_API_KEYS_KIND_INDEX", "kindIndex")
    rows, start = [], None
    while True:
        args = {"IndexName": index, "KeyConditionExpression": Key("kind").eq(KIND_VECTOR_DB)}
        if start:
            args["ExclusiveStartKey"] = start
        page = table.query(**args)
        rows += [r for r in page.get("Items", []) if r.get("status") != STATUS_RETIRED]
        start = page.get("LastEvaluatedKey")
        if not start:
            return rows


def _decrypt(ciphertext: str, key_id: str) -> str:
    """A secret of the cluster row `key_id`, read under that row's EncryptionContext (UA-510)."""
    _, kms = _shared_clients()
    return kms_decrypt(ciphertext, kms, context=platform_key_context(key_id))


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(follow_redirects=False, timeout=TIMEOUT_SEC)


async def _call(client: httpx.AsyncClient, base: str, token: str, path: str, body: dict):
    """One REST v2 call: (outcome, data, reason)."""
    try:
        response = await client.post(base + path, json=body, headers={"Authorization": f"Bearer {token}"})
    except Exception as e:
        # The exception's text can name the endpoint: only its type goes anywhere.
        logger.warning("Zilliz call %s failed (%s)", path, type(e).__name__)
        return UNAVAILABLE, None, type(e).__name__
    status = response.status_code
    if status in (401, 403):
        return REJECTED, None, f"HTTP {status}"
    if status >= 500:
        return UNAVAILABLE, None, f"HTTP {status}"
    if status >= 300:
        return REJECTED, None, f"HTTP {status}"
    try:
        parsed = response.json()
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict):
        return UNAVAILABLE, None, "not a cluster response"
    code = parsed.get("code")
    if code != 0:
        return REJECTED, None, f"code {code if code is not None else 'missing'}"
    return OK, parsed.get("data"), None


async def _collections(client, base: str, token: str):
    outcome, data, reason = await _call(client, base, token, "/v2/vectordb/collections/list", {})
    if outcome == OK and not (isinstance(data, list) and all(isinstance(c, str) for c in data)):
        return UNAVAILABLE, None, "not a cluster response"
    return outcome, data, reason


async def _row_count(client, base: str, token: str, collections: list[str]) -> Optional[int]:
    total = 0
    for name in collections:
        outcome, data, _ = await _call(client, base, token, "/v2/vectordb/collections/get_stats", {"collectionName": name})
        rows = data.get("rowCount") if outcome == OK and isinstance(data, dict) else None
        if not isinstance(rows, int):
            return None
        total += rows
    return total


def _same_endpoint_as(key_id: str, endpoint: str) -> Optional[str]:
    for other in _live_cluster_rows():
        if other.get("keyId") == key_id or not other.get("encryptedEndpoint"):
            continue
        try:
            if normalize_endpoint(_decrypt(other["encryptedEndpoint"], other["keyId"])) == endpoint:
                return other["keyId"]
        except Exception as e:
            logger.warning("Cluster %s endpoint not compared (%s)", other.get("keyId"), type(e).__name__)
    return None


@router.post("/vector-db/clusters/check", response_model=ClusterCheckResponse)
async def check_cluster(req: ClusterCheckRequest, request: Request) -> ClusterCheckResponse:
    service_auth.require_admin(request)
    row = await asyncio.to_thread(_row, req.platform_key_id)
    if not row or row.get("kind") != KIND_VECTOR_DB:
        raise HTTPException(status_code=404, detail="no such cluster")
    ciphertext = row.get("stagedEncryptedKey") if req.staged else row.get("encryptedKey")
    if not ciphertext or not row.get("encryptedEndpoint"):
        raise HTTPException(status_code=409, detail="no staged token" if req.staged else "the cluster has no token or endpoint")
    endpoint = normalize_endpoint(await asyncio.to_thread(_decrypt, row["encryptedEndpoint"], req.platform_key_id))
    if endpoint is None:
        return ClusterCheckResponse(outcome=REJECTED, reason="endpoint not allowed")
    if req.unique_endpoint:
        duplicate = await asyncio.to_thread(_same_endpoint_as, req.platform_key_id, endpoint)
        if duplicate:
            return ClusterCheckResponse(outcome=DUPLICATE, duplicate_of=duplicate)
    token = await asyncio.to_thread(_decrypt, ciphertext, req.platform_key_id)
    async with _client() as client:
        outcome, collections, reason = await _collections(client, endpoint, token)
        if outcome != OK:
            logger.info("Cluster %s check: %s (%s)", req.platform_key_id, outcome, reason)
            return ClusterCheckResponse(outcome=outcome, reason=reason)
        rows = await _row_count(client, endpoint, token, collections) if req.count_rows else None
    return ClusterCheckResponse(outcome=OK, collections=collections, rows=rows)
