import logging

from fastapi import APIRouter, WebSocket

import service_auth
from voice.session import handle_voice_session

logger = logging.getLogger(__name__)

router = APIRouter()


@router.websocket("/voice")
async def voice_websocket(websocket: WebSocket):
    signed = service_auth.identity(websocket)
    customer = None if service_auth.unsigned_without_customer(websocket) else (signed.customer_id if signed else "")
    await handle_voice_session(websocket, signed_customer=customer,
                               platform_keys=service_auth.has_admin_scope(websocket))
