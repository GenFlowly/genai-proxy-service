"""Who a request is for: the X-Identity header Electron adds to every API call.

{"mode": "local" | "cached" | "signedIn", "partition": "local" | "<customerId>",
 "user": {"id", "name", "email"} | null}. The partition is the account_id of
every row the request reads or writes.
"""
import json
import re
from dataclasses import dataclass
from typing import Optional

from fastapi import HTTPException, Request

MODES = ("local", "cached", "signedIn")
# The answer to a call of an account whose data is being removed from this Mac.
NOT_SIGNED_IN = "ACCOUNT_NOT_SIGNED_IN"
_PARTITION = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


@dataclass(frozen=True)
class Identity:
    mode: str
    partition: str
    user: Optional[dict]


def parse(header: Optional[str]) -> Identity:
    try:
        raw = json.loads(header or "")
    except ValueError:
        raise ValueError("X-Identity is not JSON")
    if not isinstance(raw, dict) or raw.get("mode") not in MODES:
        raise ValueError("X-Identity has no valid mode")
    partition = raw.get("partition")
    if not isinstance(partition, str) or not _PARTITION.match(partition):
        raise ValueError("X-Identity has no valid partition")
    if raw["mode"] == "local" and partition != "local":
        raise ValueError("This Mac's identity is partition local")
    user = raw.get("user")
    if user is not None and not isinstance(user, dict):
        raise ValueError("X-Identity user is not an object")
    return Identity(raw["mode"], partition, user)


def identity_of(request: Request) -> Identity:
    from hosts.mac import sync

    try:
        identity = parse(request.headers.get("x-identity"))
    except ValueError:
        raise HTTPException(status_code=400, detail={"code": "ENGINE_IDENTITY_MISSING"})
    if sync.is_leaving(identity.partition):
        raise HTTPException(status_code=409, detail={"code": NOT_SIGNED_IN})
    return identity
