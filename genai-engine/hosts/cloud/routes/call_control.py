"""REST surface for the WebRTC call-control channel (see voice/call_control.py).

Called by genai-proxy-server, which resolves the customer's vendor key and
identity; this layer owns the actual vendor WebSocket.
"""
import asyncio
import logging

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from graph.credentials import resolve_api_key
import service_auth
from routes.body_keys import refuse_body_key
from voice import call_control

logger = logging.getLogger(__name__)

router = APIRouter()


class AttachCallRequest(BaseModel):
    # The OpenAI key is resolved here by customer_id, or by platform_key_id
    # with the signed admin scope; a body that carries `api_key` is refused
    # (UA-509).
    api_key: str = ""
    platform_key_id: str | None = None
    call_id: str
    customer_id: str
    # Optional initial session.update payload (e.g. tool declarations).
    session_update: dict | None = None
    # Refused when set (voice.call_control.WebhookRefused): the engine posts a
    # call's function calls to no URL a caller names. Declared so a caller that
    # sends one is told, rather than silently ignored.
    webhook_url: str | None = None
    webhook_secret: str | None = None


class SendCallEventsRequest(BaseModel):
    call_id: str
    customer_id: str
    events: list[dict]


class CallRef(BaseModel):
    call_id: str
    customer_id: str


@router.post("/voice/calls/attach")
async def attach_call(req: AttachCallRequest, request: Request) -> dict:
    if req.platform_key_id:
        service_auth.require_admin(request)
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    refuse_body_key(req.api_key, source="voice_call", vendor="openai")
    api_key = await asyncio.to_thread(resolve_api_key, "openai", req.customer_id, req.platform_key_id)
    if not api_key:
        raise HTTPException(status_code=409, detail="no OpenAI key for this customer")
    try:
        control = await call_control.attach(
            call_id=req.call_id,
            api_key=api_key,
            customer_id=req.customer_id,
            session_update=req.session_update,
            webhook_url=req.webhook_url,
            webhook_secret=req.webhook_secret,
        )
        return {"attached": True, **control.summary()}
    except PermissionError as e:
        return {"attached": False, "error": str(e)}
    except Exception as e:
        logger.warning("Attach failed for call %s: %s", req.call_id, e)
        return {"attached": False, "error": "Could not attach to call"}


@router.post("/voice/calls/events")
async def send_call_events(req: SendCallEventsRequest, request: Request) -> dict:
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    control = call_control.get_control(req.call_id, req.customer_id)
    if control is None or control.closed:
        return {"sent": 0, "error": "No live control channel for this call"}
    try:
        sent = await call_control.send_events(control, req.events)
        return {"sent": sent}
    except ValueError as e:
        return {"sent": 0, "error": str(e)}
    except Exception as e:
        logger.warning("Event send failed for call %s: %s", req.call_id, e)
        return {"sent": 0, "error": "Send failed"}


@router.post("/voice/calls/status")
async def call_status(req: CallRef, request: Request) -> dict:
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    control = call_control.get_control(req.call_id, req.customer_id)
    if control is None:
        return {"attached": False, "error": "Unknown call"}
    return control.summary()


@router.post("/voice/calls/detach")
async def detach_call(req: CallRef, request: Request) -> dict:
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    control = call_control.get_control(req.call_id, req.customer_id)
    if control is None:
        return {"attached": False, "error": "Unknown call"}
    summary = await call_control.detach(control)
    return summary
