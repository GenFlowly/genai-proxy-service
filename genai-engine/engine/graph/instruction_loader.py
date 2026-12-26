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
_CREATOR_KEY = "creator"

# Who may run an instruction (the proxy's InstructionService.roleOf, F-13): its
# creator, anyone for a System one, and a customer it is shared with directly or
# through a PUBLIC share, unless either of them blocked the other. A share can be
# revoked at any time, so the share and block reads are never cached.
SYSTEM_OWNER = "System"
PUBLIC_CUSTOMER_ID = "PUBLIC"
_SHARES_TABLE = "SharedInstructions"
_SHARED_WITH_KEY = "sharedWithCustomerId"
_INSTRUCTION_ID_KEY = "instructionId"
_BLOCKS_TABLE = "CustomerBlocks"
_BLOCKER_KEY = "blockerCustomerId"
_BLOCKED_KEY = "blockedCustomerId"
REFUSED_CODE = "INSTRUCTION_NOT_VISIBLE"

_PINNED_CACHE_MAX_SIZE = 512
_LATEST_CACHE_MAX_SIZE = 256

_dynamodb = None

# (instruction_id, version) -> (content, creator).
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


def get_instruction_text(instruction_id: str, version: Optional[int] = None,
                         customer_id: Optional[str] = None, agent_owner: Optional[str] = None) -> Optional[str]:
    """
    Resolve an instruction reference to its prompt text, for a run of
    `customer_id`.

    version=None follows the latest version (its number read on every call);
    an int is a pinned, immutable version (cached forever). Returns None when the
    instruction cannot be resolved, or when `customer_id` may not use it
    (REFUSED_CODE in the log) — callers fall back to the node's inline
    system_prompt or a hardcoded default. Without a customer_id only System
    instructions resolve. A step of a System agent (agent_owner "System") also
    resolves a PUBLIC-shared instruction: System agents name such instructions,
    and that text is everyone's to read. A host's installed storage holds only what its
    partition may read, so it answers on its own.
    """
    if not instruction_id:
        return None
    if (store := ports.installed("storage")) is not None:
        return store.instruction_text(instruction_id, int(version) if version is not None else None)
    try:
        found = _get_pinned(instruction_id, int(version)) if version is not None else _get_latest(instruction_id)
        if found is None:
            return None
        content, creator = found
        if not _may_use(customer_id, instruction_id, creator, agent_owner):
            logger.warning("Instruction %s refused for customer=%s (%s)", instruction_id, customer_id, REFUSED_CODE)
            return None
        return content
    except Exception:
        logger.exception("Failed to resolve instruction %s v%s", instruction_id, version)
        return None


def _may_use(customer_id: Optional[str], instruction_id: str, creator: Optional[str],
             agent_owner: Optional[str] = None) -> bool:
    if not creator:
        return False
    if creator == SYSTEM_OWNER:
        return True
    if agent_owner == SYSTEM_OWNER and _shared_with(PUBLIC_CUSTOMER_ID, instruction_id):
        return True
    if not customer_id or customer_id == PUBLIC_CUSTOMER_ID:
        return False
    if creator == customer_id:
        return True
    shared = _shared_with(customer_id, instruction_id) or _shared_with(PUBLIC_CUSTOMER_ID, instruction_id)
    return shared and not _blocked_either_way(customer_id, creator)


def _shared_with(customer_id: str, instruction_id: str) -> bool:
    item = _get_dynamodb().Table(_SHARES_TABLE).get_item(
        Key={_SHARED_WITH_KEY: customer_id, _INSTRUCTION_ID_KEY: instruction_id},
        ConsistentRead=True,
    ).get("Item")
    return item is not None


def _blocked_either_way(a: str, b: str) -> bool:
    from botocore.exceptions import ClientError

    table = _get_dynamodb().Table(_BLOCKS_TABLE)
    try:
        for blocker, blocked in ((a, b), (b, a)):
            item = table.get_item(Key={_BLOCKER_KEY: blocker, _BLOCKED_KEY: blocked}, ConsistentRead=True).get("Item")
            if item is not None:
                return True
    except ClientError as e:
        # A stage without the blocks table has no blocks (the proxy's whenTableExists(false)).
        if e.response.get("Error", {}).get("Code") == "ResourceNotFoundException":
            return False
        raise
    return False


def _get_pinned(instruction_id: str, version: int) -> Optional[tuple[str, Optional[str]]]:
    cache_key = (instruction_id, version)
    cached = _pinned_cache.get(cache_key)
    if cached is not None:
        return cached
    table = _get_dynamodb().Table(_TABLE_NAME)
    # Consistent: a version just committed must be found by the run right after.
    item = table.get_item(Key={"instructionId": instruction_id, "version": version}, ConsistentRead=True).get("Item")
    content = item.get(_CONTENT_KEY) if item else None
    if content is None:
        logger.warning("Instruction %s v%d not found", instruction_id, version)
        return None
    found = (content, item.get(_CREATOR_KEY))
    _pinned_cache.set(cache_key, found)
    return found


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


def _get_latest(instruction_id: str) -> Optional[tuple[str, Optional[str]]]:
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
