"""Electron's handle on the sync client, on the api socket (HMAC like every route):

  POST /engine/sync/account {mode, partition, user, runnerId, deviceName, accounts, leaving?}
      on every identity change: signedIn starts the account's loop, cached waits
      offline and probes, local or none stops it (phase signedOut). 409 for an account whose
      data is being removed from this Mac; `leaving`: the app removed it and is still signing out.
      `accounts`: those the app has a line for (hosts/mac/removals.py).
  POST /engine/sync/now     a forced run (a halted client tries too); the status after it.
  POST /engine/sync/changed something of this Mac's the sidecar doesn't see changed (a server's
      secret kept or removed, its registration): a run follows as after a local write.
  GET  /engine/sync/status  the last SyncStatus.
"""
import re

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac import removals, sync
from hosts.mac.identity import MODES, NOT_SIGNED_IN

router = APIRouter(prefix="/engine/sync")
_PARTITION = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def _client():
    client = sync.client()
    if client is None:
        return None, JSONResponse({"code": "ENGINE_STARTING"}, status_code=503)
    return client, None


@router.post("/account")
async def account(request: Request):
    client, refused = _client()
    if refused is not None:
        return refused
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
    mode = body.get("mode")
    partition = body.get("partition")
    if mode not in (*MODES, "none") or (mode in ("signedIn", "cached") and (
            not isinstance(partition, str) or not _PARTITION.match(partition))):
        return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
    if isinstance(body.get("accounts"), list):
        removals.list_accounts([a for a in body["accounts"] if isinstance(a, str)])
    if not client.account(mode=mode, partition=partition if isinstance(partition, str) else None,
                          user=body.get("user") if isinstance(body.get("user"), dict) else None,
                          runner_id=str(body.get("runnerId") or ""), device_name=str(body.get("deviceName") or ""),
                          leaving=body.get("leaving") is True):
        return JSONResponse({"code": NOT_SIGNED_IN}, status_code=409)
    return client.status()


@router.post("/now")
async def sync_now():
    client, refused = _client()
    if refused is not None:
        return refused
    return await client.sync_now()


@router.post("/changed")
async def changed():
    client, refused = _client()
    if refused is not None:
        return refused
    client.local_changed()
    return client.status()


@router.get("/status")
async def status():
    client, refused = _client()
    if refused is not None:
        return refused
    return client.status()
