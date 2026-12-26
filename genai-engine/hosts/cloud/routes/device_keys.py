"""The engine's re-wrap route (UA-634): the proxy, which may encrypt but never
decrypt a stored key, relays an account's stored values here with the Mac they
are for; each comes back encrypted for that Mac's device key alone
(graph.device_keys). Reachable only over Fly's private network, like /turns.

  POST /keys/rewrap   X-Customer-Id
    {deviceId, devicePublicKey (P-256 SPKI, base64),
     keys: [{kind: llm|embedding|vectordb|search|tool, vendor, value, context?, endpoint?}]}
  → {keys: [{kind, vendor, blob}], failed: [{kind, vendor, code}]}

A key that doesn't open is listed under `failed` with a code and the rest go
through; a bad device key or body refuses the whole call. No plaintext, stored
value or blob is ever logged: the log names kinds and vendors only.
"""
import asyncio
import logging
import os
import re
from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

import service_auth
from graph import device_keys
from graph.tool_credentials import SealedCredentialError
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/keys")

MAX_KEYS_PER_CALL = 200
_CUSTOMER_ID = re.compile(r"^[A-Za-z0-9_.@:-]{1,128}$")
_RUNNER_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_VENDOR = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_kms = None


def kms_client():
    global _kms
    if _kms is None:
        _kms = boto3.client("kms", region_name=os.getenv("AWS_REGION", "us-east-1"))
    return _kms


def _refused(status: int, code: str) -> JSONResponse:
    return JSONResponse({"code": code}, status_code=status)


def _item(raw) -> Optional[dict]:
    if not isinstance(raw, dict) or raw.get("kind") not in device_keys.KINDS:
        return None
    vendor, value = raw.get("vendor"), raw.get("value")
    if not isinstance(vendor, str) or not _VENDOR.match(vendor) or not isinstance(value, str) or not value:
        return None
    context, endpoint = raw.get("context"), raw.get("endpoint")
    if context is not None and not isinstance(context, dict):
        return None
    if endpoint is not None and not isinstance(endpoint, str):
        return None
    return {"kind": raw["kind"], "vendor": vendor, "value": value, "context": context, "endpoint": endpoint}


def _wrap_all(items: list[dict], customer_id: str, device_id: str, device_public_key: str) -> dict:
    wrapped, failed = [], []
    for item in items:
        try:
            plaintext = device_keys.plaintext_for_device(item, customer_id, kms_client())
            blob = device_keys.wrap_for_device(plaintext, device_public_key, customer_id, device_id, item["kind"], item["vendor"])
        except SealedCredentialError:
            failed.append({"kind": item["kind"], "vendor": item["vendor"], "code": "KEY_SEALED_INVALID"})
            continue
        except device_keys.StoredKeyError:
            failed.append({"kind": item["kind"], "vendor": item["vendor"], "code": "KEY_STORE_UNAVAILABLE"})
            continue
        wrapped.append({"kind": item["kind"], "vendor": item["vendor"], "blob": blob})
    return {"keys": wrapped, "failed": failed}


@router.post("/rewrap")
async def rewrap(request: Request):
    signed = service_auth.identity(request)
    customer_id = signed.customer_id if signed else ""
    if not _CUSTOMER_ID.match(customer_id):
        return _refused(400, "INVALID_REQUEST")
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return _refused(400, "INVALID_REQUEST_BODY")
    device_id, public_key, raw_keys = body.get("deviceId"), body.get("devicePublicKey"), body.get("keys")
    if not isinstance(device_id, str) or not _RUNNER_ID.match(device_id):
        return _refused(400, "DESKTOP_RUNNER_ID_INVALID")
    if not isinstance(public_key, str):
        return _refused(400, "DEVICE_INVALID")
    try:
        device_keys.load_device_public_key(public_key)
    except device_keys.DeviceKeyError:
        return _refused(400, "DEVICE_INVALID")
    if not isinstance(raw_keys, list) or len(raw_keys) > MAX_KEYS_PER_CALL:
        return _refused(400, "INVALID_REQUEST_BODY")
    items = [_item(raw) for raw in raw_keys]
    if any(item is None for item in items):
        return _refused(400, "INVALID_REQUEST_BODY")
    result = await asyncio.to_thread(_wrap_all, items, customer_id, device_id, public_key)
    logger.info("Re-wrapped %s key(s) for device %s (%s failed): %s", len(result["keys"]), device_id, len(result["failed"]),
                ", ".join(f"{k['kind']}/{k['vendor']}" for k in result["keys"]))
    return result
