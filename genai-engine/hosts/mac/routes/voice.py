"""Voice on the Mac (UA-621): the proxy's Realtime routes for a page-held
WebRTC call, with every vendor call through Electron's gateway, which adds the
partition's OpenAI key; the page's CSP stays connect-src 'self' because the
page's SDP offer comes here too, instead of going to the vendor.

  POST /api/v1/voice/client-secret   {model, instructions, voice?, inputTranscriptionModel?}
       -> {value, expiresAt, model}  (the proxy's CreateVoiceClientSecretResponse)
  POST /api/v1/voice/calls           {sdp, model, instructions, voice?}
       -> {sdp, callId}              the vendor's answer and the call's id (Location)
  POST /api/v1/voice/calls/attach    {callId, sessionUpdate?}: the sideband, a WebSocket
       to the same session through the gateway; usage counted from response.done
  POST /api/v1/voice/calls/events    {callId, events}
  POST /api/v1/voice/calls/status    {callId}
  POST /api/v1/voice/calls/detach    {callId}

The Mac has no tool webhook: a function call the model makes is answered as
the cloud answers one with no webhook configured.
"""
import json
import logging
import re
from typing import Optional
from urllib.parse import quote

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac import at_work
from hosts.mac.identity import identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

CLIENT_SECRETS = "/vendor/openai/v1/realtime/client_secrets"
CALLS = "/vendor/openai/v1/realtime/calls"
SIDEBAND = "/vendor/openai/v1/realtime"
TIMEOUT_SEC = 30.0
_CALL_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": {k: str(v) for k, v in params.items()}} if params else {})},
                        status_code=status)


def _host():
    from hosts.mac import hostclient

    return hostclient.host()


def _session(model: str, instructions: str, voice: Optional[str], transcription: Optional[str]) -> dict:
    session: dict = {"type": "realtime", "model": model, "instructions": instructions}
    audio: dict = {}
    if voice:
        audio["output"] = {"voice": voice}
    if transcription:
        audio["input"] = {"transcription": {"model": transcription}}
    if audio:
        session["audio"] = audio
    return session


async def _body(request: Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        body = None
    return body if isinstance(body, dict) else {}


def _text(body: dict, name: str) -> str:
    value = body.get(name)
    return value.strip() if isinstance(value, str) else ""


def _key_missing(response) -> bool:
    """The gateway's own refusal: the partition holds no OpenAI key."""
    try:
        return response.status_code in (400, 401) and response.json().get("code") == "VENDOR_KEY_MISSING"
    except ValueError:
        return False


@router.post("/voice/client-secret")
async def client_secret(request: Request):
    """realtime_secret.py's exchange, through the gateway: transcription is
    best effort, retried once without it unless the vendor refused the key."""
    ident = identity_of(request)
    body = await _body(request)
    model, instructions = _text(body, "model"), _text(body, "instructions")
    if not model or not instructions:
        return message(400, "VOICE_MODEL_AND_INSTRUCTIONS_REQUIRED")
    transcription = _text(body, "inputTranscriptionModel") or None
    async with _host().async_client(timeout=TIMEOUT_SEC, partition=ident.partition) as client:
        for with_transcription in ([True, False] if transcription else [True]):
            with at_work.current().waiting():
                response = await client.post(CLIENT_SECRETS, headers={"Authorization": "Bearer gateway"}, json={
                    "session": _session(model, instructions, _text(body, "voice") or None,
                                        transcription if with_transcription else None)})
            if response.is_success:
                data = response.json()
                nested = data.get("client_secret") or {}
                value = data.get("value") or nested.get("value")
                if not value:
                    break
                return {"value": value, "expiresAt": data.get("expires_at") or nested.get("expires_at"), "model": model}
            if _key_missing(response):
                return message(422, "VOICE_NO_OPENAI_KEY")
            logger.info("The client secret mint failed (%s, transcription=%s)", response.status_code, with_transcription)
            if response.status_code in (401, 403):
                break
    return message(422, "VOICE_CLIENT_SECRET_FAILED")


@router.post("/voice/calls")
async def call(request: Request):
    """The page's SDP offer for a WebRTC call, sent on to the vendor with the
    session's settings: its answer and the call's id."""
    ident = identity_of(request)
    body = await _body(request)
    sdp, model, instructions = _text(body, "sdp"), _text(body, "model"), _text(body, "instructions")
    if not sdp:
        return message(400, "MISSING_PARAMETER", name="sdp")
    if not model or not instructions:
        return message(400, "VOICE_MODEL_AND_INSTRUCTIONS_REQUIRED")
    session = _session(model, instructions, _text(body, "voice") or None, None)
    async with _host().async_client(timeout=TIMEOUT_SEC, partition=ident.partition) as client:
        with at_work.current().waiting():
            response = await client.post(CALLS, headers={"Authorization": "Bearer gateway"},
                                         files={"sdp": (None, body["sdp"]), "session": (None, json.dumps(session))})
    if _key_missing(response):
        return message(422, "VOICE_NO_OPENAI_KEY")
    if not response.is_success:
        logger.info("The vendor refused the call's offer (%s)", response.status_code)
        return message(502, "VOICE_CALL_FAILED")
    location = response.headers.get("location") or ""
    call_id = location.rstrip("/").rsplit("/", 1)[-1]
    if not _CALL_ID.match(call_id):
        return message(502, "VOICE_CALL_FAILED")
    return {"sdp": response.text, "callId": call_id}


def _sideband(partition: str):
    """Opens the call's control WebSocket on the host socket, signed for the
    partition, for the gateway to upgrade to the vendor with the key."""
    async def connect(call_id: str):
        from websockets.asyncio.client import unix_connect

        host = _host()
        target = f"{SIDEBAND}?call_id={quote(call_id, safe='')}"
        headers = {**host.signed("GET", target, partition), "Authorization": "Bearer gateway"}
        return await unix_connect(host.socket_path, uri=f"ws://engine-host{target}", additional_headers=headers,
                                  max_size=None)

    return connect


def _call_id(body: dict) -> Optional[str]:
    value = _text(body, "callId")
    return value if _CALL_ID.match(value) else None


@router.post("/voice/calls/attach")
async def attach(request: Request):
    from voice import call_control

    ident = identity_of(request)
    body = await _body(request)
    call_id = _call_id(body)
    if not call_id:
        return message(400, "MISSING_PARAMETER", name="callId")
    update = body.get("sessionUpdate") if isinstance(body.get("sessionUpdate"), dict) else None
    try:
        control = await call_control.attach(call_id=call_id, api_key="", customer_id=ident.partition,
                                            session_update=update, webhook_url=None, webhook_secret=None,
                                            connect=_sideband(ident.partition))
    except PermissionError as e:
        return {"attached": False, "error": str(e)}
    except Exception as e:
        logger.warning("The sideband of call %s could not attach (%s)", call_id, e)
        return {"attached": False, "error": "Could not attach to call"}
    return {"attached": True, **control.summary()}


@router.post("/voice/calls/events")
async def events(request: Request):
    from voice import call_control

    ident = identity_of(request)
    body = await _body(request)
    control = call_control.get_control(_call_id(body) or "", ident.partition)
    if control is None or control.closed:
        return {"sent": 0, "error": "No live control channel for this call"}
    given = body.get("events") if isinstance(body.get("events"), list) else []
    try:
        return {"sent": await call_control.send_events(control, [e for e in given if isinstance(e, dict)])}
    except ValueError as e:
        return {"sent": 0, "error": str(e)}


@router.post("/voice/calls/status")
async def status(request: Request):
    from voice import call_control

    ident = identity_of(request)
    control = call_control.get_control(_call_id(await _body(request)) or "", ident.partition)
    return control.summary() if control is not None else {"attached": False, "error": "Unknown call"}


@router.post("/voice/calls/detach")
async def detach(request: Request):
    from voice import call_control

    ident = identity_of(request)
    control = call_control.get_control(_call_id(await _body(request)) or "", ident.partition)
    if control is None:
        return {"attached": False, "error": "Unknown call"}
    return await call_control.detach(control)
