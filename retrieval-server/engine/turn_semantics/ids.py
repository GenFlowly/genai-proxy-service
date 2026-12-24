"""The ids a turn's messages get, the same the proxy computes
(GenerationOrchestrator): a retried request lands on the same rows, and the
sibling per-vendor streams of one turn share the user message."""
import hashlib
import uuid
from typing import Iterable, Optional


def vendor_name(ai_vendor: str) -> str:
    """The proxy's canonical vendor spelling (AIVendor.of): the legacy three
    upper case, everything else lower case."""
    low = (ai_vendor or "").strip().lower()
    return {"openai": "OPENAI", "claude": "CLAUDE", "anthropic": "CLAUDE", "gemini": "GEMINI"}.get(low, low)


def name_uuid(text: str) -> str:
    """Java's UUID.nameUUIDFromBytes over the UTF-8 bytes: an MD5, version 3."""
    return str(uuid.UUID(bytes=hashlib.md5(text.encode("utf-8")).digest(), version=3))


def user_message_id(conversation_id: str, prompt: str, previous_message_id: Optional[str],
                    attachment_ids: Iterable[str], tool_call_ids: Iterable[str]) -> str:
    unique = (f"{conversation_id}-{prompt}-{previous_message_id or ''}-"
              f"{','.join(attachment_ids)}-{','.join(tool_call_ids)}-user")
    return name_uuid(unique)


def response_message_id(user_message_id: str, ai_vendor: str) -> str:
    return name_uuid(f"{user_message_id}-response-{vendor_name(ai_vendor)}")
