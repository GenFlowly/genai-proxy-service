"""A request body never carries a vendor key: retrieval resolves every key
itself, by platform key id or customer id (UA-506). A body that brings one is
refused with 400 BODY_KEY_NOT_ACCEPTED, so a caller that regresses fails
loudly instead of its key being dropped in silence (UA-509)."""
from fastapi import HTTPException

from graph.credentials import BODY_KEY_NOT_ACCEPTED, body_key_refused


def refuse_body_key(sent, *, source: str, vendor: str) -> None:
    if body_key_refused(sent, source=source, vendor=vendor):
        raise HTTPException(status_code=400, detail={"code": BODY_KEY_NOT_ACCEPTED})
