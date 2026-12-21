"""PAYGO refusals answered the way the proxy answers them, so the proxy can
relay them to the apps by their code (the apps show a banner for both)."""
import logging
from datetime import datetime, timezone

from fastapi.responses import JSONResponse

from encoding_library.utils.paygo import LimitReached, PaygoRefusal

logger = logging.getLogger(__name__)


def refusal_response(e: PaygoRefusal, customer_id: str, what: str) -> JSONResponse:
    """The proxy's error body {"error", "code", "params"} for a PAYGO refusal:
    a FREE cap (LimitReached) is 429 with Retry-After in whole seconds until
    the reset (at least 1), no platform key 503."""
    body = {"error": str(e), "code": e.code}
    if e.params:
        body["params"] = dict(e.params)
    if isinstance(e, LimitReached):
        wait = max(int((e.resets_at - datetime.now(timezone.utc)).total_seconds()), 1)
        logger.info("%s for customer=%s refused at the FREE cap %s until %s", what, customer_id, e.cap, e.params["resetsAt"])
        return JSONResponse(status_code=429, content=body, headers={"Retry-After": str(wait)})
    logger.info("%s for customer=%s refused: %s", what, customer_id, e.code)
    return JSONResponse(status_code=503, content=body)
