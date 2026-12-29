import re

_CODE = re.compile(r"[A-Za-z0-9_.-]{1,80}")


def code_of(error: BaseException) -> str:
    """A failure as a word: its own code, AWS's, or its class. Never its message, which may quote what it failed on."""
    response = getattr(error, "response", None)
    aws = (response.get("Error") or {}).get("Code") if isinstance(response, dict) else None
    for code in (getattr(error, "code", None), aws):
        if isinstance(code, str) and _CODE.fullmatch(code):
            return code
    return type(error).__name__
