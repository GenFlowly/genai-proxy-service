"""What the item route modules share: the partition of a request, its JSON
body, and an engine call run off the event loop with its refusal answered as
`{"code", "params"?}`."""
import asyncio
import json
from typing import Optional

from fastapi import Request
from fastapi.responses import JSONResponse, Response

from hosts.mac.identity import Identity, identity_of

PREFIX = "/api/v1"


def storage():
    import ports

    return ports.installed("storage")


def blobs():
    import ports

    return ports.installed("blobs")


def identity(request: Request) -> Identity:
    return identity_of(request)


def sender(ident: Identity) -> dict:
    """A prompt's sender as the proxy's MessageSender: this partition and its person."""
    user = ident.user or {}
    return {"customerId": ident.partition, "name": user.get("name"),
            "picture": None if ident.mode == "local" else user.get("picture")}


async def body(request: Request):
    """The JSON body, or None when there is none or it isn't JSON."""
    raw = await request.body()
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return None


def query(request: Request, name: str) -> Optional[str]:
    value = request.query_params.get(name)
    return value if value and value.strip() else None


async def answer(fn, *args, status: int = 200, **kwargs):
    """`fn(*args, **kwargs)` in a worker thread: its value as JSON (no body for 204), a refusal as its code."""
    from items.common import Refused

    try:
        value = await asyncio.to_thread(fn, *args, **kwargs)
    except Refused as refused:
        return JSONResponse(refused.body(), status_code=refused.status)
    if status == 204:
        return Response(status_code=204)
    return JSONResponse(value, status_code=status)


def device(request: Request) -> Optional[dict]:
    """This Mac as the app names it (`X-Device: {"id", "name"}`), for "Connected on <mac>"; None when not sent."""
    try:
        value = json.loads(request.headers.get("x-device") or "")
    except ValueError:
        return None
    if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not value["id"]:
        return None
    return {"id": value["id"], "name": value.get("name") if isinstance(value.get("name"), str) else ""}
