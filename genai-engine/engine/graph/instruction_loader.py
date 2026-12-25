import logging
import os
from typing import Optional

from graph.bounded_cache import BoundedCache
import ports
from ports.cloud.lazy import boto3, Key

logger = logging.getLogger(__name__)

# Instructions table: PK=instructionId, SK=version (Number). Rows are immutable
# once written, and an instruction's Commit adds the next version's row. A
# pinned (id, version) never goes stale, so its text is cached with only an
# LRU bound. "Latest" follows the highest version: every run reads that version
# number with a strongly consistent query (the row's key only), so the run
# right after a Commit sees it, and takes the text from the (id, version) cache.
_TABLE_NAME = "Instructions"
_CONTENT_KEY = "instructions"
_VERSION_KEY = "version"

_PINNED_CACHE_MAX_SIZE = 512
_LATEST_CACHE_MAX_SIZE = 256

_dynamodb = None

# (instruction_id, version) -> content.
_pinned_cache = BoundedCache(_PINNED_CACHE_MAX_SIZE)
# instruction_id -> the latest version last read: what a run uses when the
# version can't be read (served stale rather than losing the instruction).
_latest_cache = BoundedCache(_LATEST_CACHE_MAX_SIZE)


def _get_dynamodb():
    global _dynamodb
    if _dynamodb is None:
        region = os.getenv("AWS_REGION", "us-east-1")
        _dynamodb = boto3.resource("dynamodb", region_name=region)
    return _dynamodb


def get_instruction_text(instruction_id: str, version: Optional[int] = None) -> Optional[str]:
    """
    Resolve an instruction reference to its prompt text.

    version=None follows the latest version (its number read on every call);
    an int is a pinned, immutable version (cached forever). Returns None when the
    instruction cannot be resolved — callers fall back to the node's inline
    system_prompt or a hardcoded default.
    """
    if not instruction_id:
        return None
    if (store := ports.installed("storage")) is not None:
        return store.instruction_text(instruction_id, int(version) if version is not None else None)
    try:
        if version is not None:
            return _get_pinned(instruction_id, int(version))
        return _get_latest(instruction_id)
    except Exception:
        logger.exception("Failed to resolve instruction %s v%s", instruction_id, version)
        return None


def _get_pinned(instruction_id: str, version: int) -> Optional[str]:
    cache_key = (instruction_id, version)
    cached = _pinned_cache.get(cache_key)
    if cached is not None:
        return cached
    table = _get_dynamodb().Table(_TABLE_NAME)
    # Consistent: a version just committed must be found by the run right after.
    item = table.get_item(Key={"instructionId": instruction_id, "version": version}, ConsistentRead=True).get("Item")
    content = item.get(_CONTENT_KEY) if item else None
    if content is not None:
        _pinned_cache.set(cache_key, content)
    else:
        logger.warning("Instruction %s v%d not found", instruction_id, version)
    return content


def _latest_version(instruction_id: str) -> Optional[int]:
    """The instruction's highest version, read strongly consistent; only the
    key comes back, never the text."""
    response = _get_dynamodb().Table(_TABLE_NAME).query(
        KeyConditionExpression=Key("instructionId").eq(instruction_id),
        ScanIndexForward=False,
        Limit=1,
        ConsistentRead=True,
        ProjectionExpression="#v",
        ExpressionAttributeNames={"#v": _VERSION_KEY},
    )
    items = response.get("Items", [])
    return int(items[0][_VERSION_KEY]) if items else None


def _get_latest(instruction_id: str) -> Optional[str]:
    try:
        version = _latest_version(instruction_id)
    except Exception:
        version = _latest_cache.get(instruction_id)
        if version is None:
            raise
        logger.exception("Failed to read the latest version of instruction %s — using v%d", instruction_id, version)
        return _get_pinned(instruction_id, version)
    if version is None:
        logger.warning("Instruction %s has no versions", instruction_id)
        _latest_cache.pop(instruction_id, None)
        return None
    _latest_cache.set(instruction_id, version)
    return _get_pinned(instruction_id, version)


def invalidate_instruction_cache(instruction_id: Optional[str] = None) -> None:
    """Forget the latest version last read (for one instruction, or all)."""
    if instruction_id is None:
        _latest_cache.clear()
    else:
        _latest_cache.pop(instruction_id, None)
