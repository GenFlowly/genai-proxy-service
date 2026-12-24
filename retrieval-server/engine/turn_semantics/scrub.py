"""What a customer may see of a chunk (the proxy's ChatKeyResolver.scrub): an
error the vendor caused (error type auth or rate_limit, or a TURN_ code)
loses the vendor's own words, which can quote the key's last characters or
an account's limits; an activity event loses its error_detail when its
error_code is a TURN_ one. The apps show the code's text instead."""
import json

_VENDOR_ERROR_TYPES = ("auth", "rate_limit")
_VENDOR_CODE_PREFIX = "TURN_"
_ERROR_DETAIL = "error_detail"


def _vendor_code(code) -> bool:
    return isinstance(code, str) and code.startswith(_VENDOR_CODE_PREFIX)


def scrub(chunk: dict) -> dict:
    kind = chunk.get("kind")
    if kind == "error":
        if chunk.get("error_type") in _VENDOR_ERROR_TYPES or _vendor_code(chunk.get("code")):
            return {k: v for k, v in chunk.items() if k != "detail"}
        return chunk
    if kind == "activity" and _ERROR_DETAIL in chunk.get("json", ""):
        try:
            event = json.loads(chunk["json"])
        except ValueError:
            return chunk
        if not isinstance(event, dict) or not _vendor_code(event.get("error_code")) or _ERROR_DETAIL not in event:
            return chunk
        event.pop(_ERROR_DETAIL)
        return {**chunk, "json": json.dumps(event, ensure_ascii=False, separators=(",", ":"))}
    return chunk
