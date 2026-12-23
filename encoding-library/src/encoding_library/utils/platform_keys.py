"""
Platform keys (the proxy's SystemApiKeys) held in this process, so picking
one costs no DynamoDB and no KMS call: the Python side of the proxy's
PlatformKeyPool, with the same selection rules.

Storage: PK keyId; GSI kindIndex PK kind, SK kindSort
"<vendor>#<status>#<keyId>" (projection ALL). aiVendor is the lowercase
provider id (openai, anthropic, voyage, ...); encryptedKey the base64 KMS
ciphertext; tier FREE | PAID | ANY; status ACTIVE | STANDBY | RETIRING |
RETIRED | INVALID; lockedModel optional.

  * Loading: one kindIndex Query per kind, the first time a kind is asked
    for and again every 60 s (in a Lambda on the next call after that; in a
    long-running server in a background thread, while the last load keeps
    serving). ACTIVE and RETIRING keys are decrypted as they load, through
    secrets_cache.kms_decrypt, once per ciphertext: a reload reuses the
    plaintext of a row whose ciphertext didn't change.
  * select(kind, vendor, tier, model): keys of that kind and vendor whose
    tier the caller's tier may use (FREE: FREE or ANY; PAID: PAID or ANY;
    ANY: every key), usable (ACTIVE, or RETIRING before its retireAt), not
    cooling down, and with a model to run (a locked model, else the one
    asked for). ACTIVE before RETIRING, then the key this process picked
    least recently. A locked key runs its locked model. `exact_model`
    (embeddings) only takes keys without a lock or locked to the model asked
    for: vectors must match their collection's model.
  * A vendor's 429 puts the key in a 30 s cool-down in this process; a 401
    marks it INVALID with a conditional UpdateItem (only from ACTIVE or
    RETIRING, so an admin's change in between wins), bumps the SYSTEM_KEYS
    cache version the admin list is keyed on, and stops it being picked here
    at once.
  * lastUsedAt is written at most once a minute per key per process.
  * VECTOR_DB rows are platform clusters (utils.platform_vector_db): the
    token is encryptedKey, the endpoint encryptedEndpoint, and both are
    decrypted for every status but RETIRED, since a STANDBY, RETIRING or
    INVALID cluster keeps serving the customers already assigned to it.
    They are never picked with select(); entry() reads one by id.

The plaintext never leaves the selection object: PoolSelection's repr hides
it, and nothing here logs it.
"""
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Dict, Iterable, List, Optional, Tuple

from encoding_library.observability import count
from encoding_library.utils.paygo import TIER_ANY

logger = logging.getLogger(__name__)

KIND_LLM = "LLM"
KIND_EMBEDDING = "EMBEDDING"
KIND_VECTOR_DB = "VECTOR_DB"
KIND_CONNECTOR = "CONNECTOR"

STATUS_ACTIVE = "ACTIVE"
STATUS_RETIRING = "RETIRING"
STATUS_INVALID = "INVALID"
STATUS_RETIRED = "RETIRED"
_SELECTABLE = frozenset({STATUS_ACTIVE, STATUS_RETIRING})

REFRESH_SECONDS = 60.0
COOL_DOWN_SECONDS = 30.0
LAST_USED_WRITE_SECONDS = 60.0
# How long a 401 this process saw outranks a load that still reads the key
# as ACTIVE (kindIndex is eventually consistent).
_REJECTED_WINDOW_SECONDS = 2 * REFRESH_SECONDS
MAX_REASON_LENGTH = 300
SYSTEM_ACTOR = "system"

_SYSTEM_VERSIONS_ITEM_ID = "SYSTEM#CACHE_VERSIONS"
_SYSTEM_KEYS_VERSION_ATTRIBUTE = "cacheVersionSystemKeys"

_ROW_ATTRIBUTES = (
    "keyId", "kind", "aiVendor", "tier", "status", "retireAt", "lockedModel", "encryptedKey",
    "encryptedEndpoint", "assignedCustomers", "rowCount",
)
# A cluster looked up by id and not in the last load forces a reload, at
# most this often per process (a cluster added or rotated a moment ago).
_MISSING_RELOAD_SECONDS = 5.0

_IN_LAMBDA = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))


def _table_name() -> str:
    return os.environ.get("SYSTEM_API_KEYS_TABLE", "SystemApiKeys")


def _index_name() -> str:
    return os.environ.get("SYSTEM_API_KEYS_KIND_INDEX", "kindIndex")


def _preferences_table() -> str:
    return os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences")


def tier_may_use(tier: Optional[str], key_tier: Optional[str]) -> bool:
    """Whether a caller on `tier` may use a key of `key_tier`."""
    if not tier or not key_tier:
        return False
    return tier == TIER_ANY or key_tier == TIER_ANY or key_tier == tier


REJECTED = "rejected"
RATE_LIMITED = "rate_limited"
OTHER = "other"

_RATE_LIMIT_MARKERS = (
    "ratelimit", "rate limit", "rate_limit", "too many requests", "resource_exhausted", "insufficient_quota", "quota",
)
_REJECTED_MARKERS = (
    "invalid api key", "invalid_api_key", "incorrect api key", "invalid x-api-key", "api key not valid",
    "authentication", "unauthorized", "unauthenticated",
)
_STATUS_429 = re.compile(r"\b429\b")
_STATUS_401 = re.compile(r"\b401\b")


def classify_failure(text: Optional[str]) -> str:
    """What a vendor's error says about the key the call ran on, read from
    its text the way the proxy's KeyFailure.classify reads it: rate limits
    first (RATE_LIMITED), then refused keys (REJECTED), else OTHER."""
    lower = (text or "").lower()
    if not lower:
        return OTHER
    if any(m in lower for m in _RATE_LIMIT_MARKERS) or _STATUS_429.search(lower):
        return RATE_LIMITED
    if any(m in lower for m in _REJECTED_MARKERS) or _STATUS_401.search(lower):
        return REJECTED
    return OTHER


def classify_exception(e: BaseException) -> str:
    """classify_failure of an exception's type, message and HTTP status."""
    status = getattr(getattr(e, "response", None), "status_code", None) or getattr(e, "status_code", None)
    return classify_failure(f"{type(e).__name__}: {e} {status or ''}")


class PoolSelection:
    """A platform key picked for one call. `api_key` is the plaintext: never
    log, store or return it."""

    __slots__ = ("key_id", "vendor", "api_key", "model", "tier", "locked_model")

    def __init__(self, key_id: str, vendor: str, api_key: str, model: Optional[str], tier: str,
                 locked_model: Optional[str]):
        self.key_id = key_id
        self.vendor = vendor
        self.api_key = api_key
        self.model = model
        self.tier = tier
        self.locked_model = locked_model

    def __repr__(self) -> str:
        return f"PoolSelection(key_id={self.key_id}, vendor={self.vendor}, model={self.model}, tier={self.tier})"

    __str__ = __repr__


class _Entry:
    __slots__ = ("key_id", "kind", "vendor", "tier", "status", "retire_at", "locked_model",
                 "encrypted_key", "plaintext", "encrypted_endpoint", "endpoint", "assigned", "row_count")

    def __init__(self, key_id, kind, vendor, tier, status, retire_at, locked_model, encrypted_key,
                 encrypted_endpoint=None, assigned=0, row_count=0):
        self.key_id = key_id
        self.kind = kind
        self.vendor = vendor
        self.tier = tier
        self.status = status
        self.retire_at = retire_at
        self.locked_model = locked_model
        self.encrypted_key = encrypted_key
        self.plaintext: Optional[str] = None
        self.encrypted_endpoint = encrypted_endpoint
        self.endpoint: Optional[str] = None
        self.assigned = assigned
        self.row_count = row_count

    def __repr__(self) -> str:
        return f"_Entry({self.key_id}, {self.status})"


def _parse_time(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _entry_of(item: dict) -> Optional[_Entry]:
    def s(name: str) -> Optional[str]:
        return (item.get(name) or {}).get("S") or None

    def n(name: str) -> int:
        try:
            return int(float((item.get(name) or {}).get("N") or 0))
        except ValueError:
            return 0

    key_id, kind, vendor, tier, status, encrypted = (
        s("keyId"), s("kind"), s("aiVendor"), s("tier"), s("status"), s("encryptedKey"),
    )
    if not (key_id and kind and vendor and tier and status and encrypted):
        logger.warning("Skipping SystemApiKeys row %s: kind, status, tier, vendor or key missing", key_id)
        return None
    return _Entry(key_id, kind, vendor, tier, status, _parse_time(s("retireAt")), s("lockedModel"), encrypted,
                  s("encryptedEndpoint"), n("assignedCustomers"), n("rowCount"))


def _decrypted_on_load(entry: _Entry) -> bool:
    """Whether a load decrypts the row: a key that serves traffic, or a
    vector DB cluster that still serves its assigned customers."""
    if entry.kind == KIND_VECTOR_DB:
        return entry.status != STATUS_RETIRED
    return entry.status in _SELECTABLE


class PlatformKeyPool:
    """Every row of SystemApiKeys of the kinds asked for, in memory; see the
    module docstring for the rules."""

    def __init__(
        self,
        dynamodb_client=None,
        decrypt: Optional[Callable[[str], str]] = None,
        clock: Callable[[], float] = time.monotonic,
        now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        refresh_seconds: float = REFRESH_SECONDS,
        cool_down_seconds: float = COOL_DOWN_SECONDS,
        background: Optional[bool] = None,
    ):
        self._dynamodb = dynamodb_client
        self._decrypt = decrypt
        self._clock = clock
        self._now = now
        self._refresh = refresh_seconds
        self._cool_down = cool_down_seconds
        self._background = (not _IN_LAMBDA) if background is None else background
        self._kinds: Dict[str, Tuple[float, Dict[str, _Entry]]] = {}
        self._load_lock = threading.Lock()
        self._refreshing: set = set()
        self._state_lock = threading.Lock()
        self._pick_seq = 0
        self._last_picked: Dict[str, int] = {}
        self._cooling_until: Dict[str, float] = {}
        self._rejected_at: Dict[str, float] = {}
        self._last_used_written: Dict[str, float] = {}

    def _client(self):
        if self._dynamodb is None:
            import boto3
            self._dynamodb = boto3.client("dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1"))
        return self._dynamodb

    def _plaintext_of(self, ciphertext: str, key_id: str) -> str:
        if self._decrypt is not None:
            return self._decrypt(ciphertext)
        from encoding_library.utils.secrets_cache import kms_decrypt, platform_key_context
        return kms_decrypt(ciphertext, context=platform_key_context(key_id))

    def query_kind(self, kind: str) -> List[dict]:
        """Every row of `kind`: one Query on kindIndex (PK kind), paged until
        done, projected to the row attributes the pool uses. Eventually
        consistent, as GSI reads are."""
        names = {f"#p{i}": name for i, name in enumerate(_ROW_ATTRIBUTES)}
        kwargs = {
            "TableName": _table_name(),
            "IndexName": _index_name(),
            "KeyConditionExpression": "#kind = :kind",
            "ProjectionExpression": ", ".join(names),
            "ExpressionAttributeNames": {**names, "#kind": "kind"},
            "ExpressionAttributeValues": {":kind": {"S": kind}},
        }
        items: List[dict] = []
        while True:
            response = self._client().query(**kwargs)
            items.extend(response.get("Items") or [])
            last = response.get("LastEvaluatedKey")
            if not last:
                return items
            kwargs["ExclusiveStartKey"] = last

    def _load(self, kind: str, force: bool = False) -> Dict[str, _Entry]:
        with self._load_lock:
            state = self._kinds.get(kind)
            if state is not None and not force and self._clock() - state[0] < self._refresh:
                return state[1]
            previous = state[1] if state else {}
            loaded: Dict[str, _Entry] = {}
            for item in self.query_kind(kind):
                entry = _entry_of(item)
                if entry is None or entry.kind != kind:
                    continue
                if _decrypted_on_load(entry):
                    before = previous.get(entry.key_id)
                    try:
                        entry.plaintext = self._reuse_or_decrypt(
                            entry.encrypted_key, before.encrypted_key if before else None,
                            before.plaintext if before else None, entry.key_id,
                        )
                        if entry.kind == KIND_VECTOR_DB and entry.encrypted_endpoint:
                            entry.endpoint = self._reuse_or_decrypt(
                                entry.encrypted_endpoint, before.encrypted_endpoint if before else None,
                                before.endpoint if before else None, entry.key_id,
                            )
                    except Exception as e:
                        entry.plaintext = None
                        entry.endpoint = None
                        logger.warning(
                            "Platform key %s could not be decrypted (%s); it is not used",
                            entry.key_id, type(e).__name__,
                        )
                loaded[entry.key_id] = entry
            self._kinds[kind] = (self._clock(), loaded)
            count("platform_key_pool_refresh_total", status="ok")
            return loaded

    def _reuse_or_decrypt(self, ciphertext: str, previous_ciphertext: Optional[str],
                          previous_plaintext: Optional[str], key_id: str) -> Optional[str]:
        if previous_plaintext and previous_ciphertext == ciphertext:
            return previous_plaintext
        return self._plaintext_of(ciphertext, key_id) or None

    def _refresh_in_background(self, kind: str) -> None:
        with self._state_lock:
            if kind in self._refreshing:
                return
            self._refreshing.add(kind)

        def run():
            try:
                self._load(kind, force=True)
            except Exception as e:
                self._note_failed_refresh(kind, e)
            finally:
                with self._state_lock:
                    self._refreshing.discard(kind)

        threading.Thread(target=run, name="platform-key-pool", daemon=True).start()

    def _note_failed_refresh(self, kind: str, e: Exception) -> None:
        count("platform_key_pool_refresh_total", status="error")
        logger.warning("Platform key pool refresh of %s failed (%s); keeping the last load", kind, type(e).__name__)
        with self._load_lock:
            state = self._kinds.get(kind)
            if state is not None:
                self._kinds[kind] = (self._clock(), state[1])

    def entries(self, kind: str) -> Dict[str, _Entry]:
        """The rows of `kind`: loaded on first use (a failure propagates),
        then kept fresh every refresh interval."""
        state = self._kinds.get(kind)
        if state is None:
            return self._load(kind)
        if self._clock() - state[0] >= self._refresh:
            if self._background:
                self._refresh_in_background(kind)
            else:
                try:
                    return self._load(kind)
                except Exception as e:
                    self._note_failed_refresh(kind, e)
        return self._kinds[kind][1]

    def entry(self, kind: str, key_id: str) -> Optional[_Entry]:
        """The row `key_id` of `kind` from memory. A row the last load
        doesn't hold forces a reload first (at most every
        _MISSING_RELOAD_SECONDS), so a row another process wrote a moment
        ago is found."""
        entries = self.entries(kind)
        found = entries.get(key_id)
        if found is not None:
            return found
        state = self._kinds.get(kind)
        if state is not None and self._clock() - state[0] < _MISSING_RELOAD_SECONDS:
            return None
        try:
            return self._load(kind, force=True).get(key_id)
        except Exception as e:
            self._note_failed_refresh(kind, e)
            return None

    def _usable(self, entry: _Entry, wall: datetime, mono: float) -> bool:
        if not entry.plaintext or entry.status not in _SELECTABLE:
            return False
        if entry.status == STATUS_RETIRING and entry.retire_at is not None and entry.retire_at <= wall:
            return False
        rejected = self._rejected_at.get(entry.key_id)
        return rejected is None or mono - rejected >= _REJECTED_WINDOW_SECONDS

    def _cooling(self, key_id: str, mono: float) -> bool:
        until = self._cooling_until.get(key_id)
        if until is None:
            return False
        if mono < until:
            return True
        self._cooling_until.pop(key_id, None)
        return False

    def _candidates(self, kind: str, vendor: str, tier: str, model: Optional[str],
                    exclude: Iterable[str], exact_model: bool, any_model: bool = False) -> List[_Entry]:
        wall, mono = self._now(), self._clock()
        excluded = set(exclude or ())
        out = []
        for entry in self.entries(kind).values():
            if entry.vendor != vendor or entry.key_id in excluded or not tier_may_use(tier, entry.tier):
                continue
            if not (entry.locked_model or model or any_model):
                continue
            if exact_model and entry.locked_model not in (None, model):
                continue
            if self._usable(entry, wall, mono) and not self._cooling(entry.key_id, mono):
                out.append(entry)
        return out

    def select(
        self,
        kind: str,
        vendor: str,
        tier: Optional[str],
        model: Optional[str],
        exclude: Iterable[str] = (),
        exact_model: bool = False,
        any_model: bool = False,
    ) -> Optional[PoolSelection]:
        """Picks a key of `kind` and `vendor` for a caller on `tier` (see the
        module docstring), or None when no key fits. `any_model`: the caller
        runs a model of its own choosing, so a key without a lock fits with
        no `model` given (a locked key still names its model). In memory;
        lastUsedAt is written at most once a minute per key."""
        if not tier:
            return None
        candidates = self._candidates(kind, vendor, tier, model, exclude, exact_model, any_model)
        if not candidates:
            return None
        with self._state_lock:
            picked = min(candidates, key=lambda e: (
                0 if e.status == STATUS_ACTIVE else 1, self._last_picked.get(e.key_id, 0), e.key_id,
            ))
            self._pick_seq += 1
            self._last_picked[picked.key_id] = self._pick_seq
        self._note_use(picked)
        return PoolSelection(picked.key_id, picked.vendor, picked.plaintext, picked.locked_model or model,
                             picked.tier, picked.locked_model)

    def locked_model_for(self, kind: str, vendor: str, tier: Optional[str], model: Optional[str]) -> Optional[str]:
        """The model a pick of `kind` and `vendor` for `model` would run when
        no usable key serves `model` itself (unlocked, or locked to it) and a
        locked one does: that key's lock. None otherwise. Counts as no pick."""
        if not tier:
            return None
        candidates = self._candidates(kind, vendor, tier, model, (), exact_model=False)
        if not candidates or any(e.locked_model in (None, model) for e in candidates):
            return None
        best = min(candidates, key=lambda e: (0 if e.status == STATUS_ACTIVE else 1, e.key_id))
        return best.locked_model

    def has_key(self, kind: str, vendor: str, tier: Optional[str], model: Optional[str] = None,
                exact_model: bool = False) -> bool:
        """Whether select would find a key now, without counting as a pick."""
        return bool(tier) and bool(self._candidates(kind, vendor, tier, model, (), exact_model))

    def pinned(self, key_id: str, kind: str, vendor: str, tier: Optional[str],
               model: Optional[str] = None) -> Optional[PoolSelection]:
        """The key `key_id` for a call someone else picked it for (the proxy
        naming it in a run request): only when it is of `kind` and `vendor`,
        `tier` may use it and it is usable. A cool-down doesn't apply (the
        picker already decided) and the call counts as no pick here."""
        if not key_id or not tier:
            return None
        entry = self.entries(kind).get(key_id)
        if entry is None or entry.vendor != vendor or not tier_may_use(tier, entry.tier):
            return None
        if not self._usable(entry, self._now(), self._clock()):
            return None
        self._note_use(entry)
        return PoolSelection(entry.key_id, entry.vendor, entry.plaintext, entry.locked_model or model,
                             entry.tier, entry.locked_model)

    def secret_of(self, key_id: str, kind: str) -> Optional[str]:
        """The plaintext of `key_id` whatever its status (to poll a batch job
        a key started before an admin parked or retired it): the pool's copy,
        else one decrypt through the secrets cache. None for an unknown key."""
        entry = self.entries(kind).get(key_id)
        if entry is None:
            return None
        if entry.plaintext:
            return entry.plaintext
        return self._plaintext_of(entry.encrypted_key, key_id) or None

    def cool_down(self, key_id: str) -> None:
        """The vendor rate-limited `key_id` (429): no pick in this process
        hands it out for the cool-down."""
        with self._state_lock:
            self._cooling_until[key_id] = self._clock() + self._cool_down
        count("platform_key_rate_limited_total")

    def report_rejected(self, key_id: str, reason: str) -> None:
        """The vendor refused `key_id` (401): it stops being picked here at
        once, and mark_invalid runs (in a Lambda now, elsewhere in the
        background). Never raises."""
        with self._state_lock:
            self._rejected_at[key_id] = self._clock()

        def run():
            try:
                self.mark_invalid(key_id, reason)
            except Exception as e:
                logger.warning(
                    "Platform key %s not marked INVALID (%s); the pool skips it until the next load",
                    key_id, type(e).__name__,
                )

        if self._background:
            threading.Thread(target=run, name="platform-key-invalid", daemon=True).start()
        else:
            run()

    def _find(self, key_id: str) -> Optional[_Entry]:
        for _, entries in list(self._kinds.values()):
            if key_id in entries:
                return entries[key_id]
        return None

    def mark_invalid(self, key_id: str, reason: str) -> bool:
        """One UpdateItem on the table key (keyId) moving the row to INVALID
        with `reason`, conditional on it existing and being ACTIVE or
        RETIRING, with kindSort rewritten for the new status; then one
        UpdateItem ADDing 1 to the SYSTEM_KEYS cache version
        (CustomerPreferences, PK customerId = SYSTEM#CACHE_VERSIONS). False
        when the row wasn't in one of those states, or is unknown here."""
        entry = self._find(key_id)
        if entry is None:
            return False
        from botocore.exceptions import ClientError
        at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        try:
            self._client().update_item(
                TableName=_table_name(),
                Key={"keyId": {"S": key_id}},
                UpdateExpression=(
                    "SET #status = :invalid, #kindSort = :kindSort, #invalidAt = :at, "
                    "#invalidReason = :reason, #updatedAt = :at, #updatedBy = :by"
                ),
                ConditionExpression="attribute_exists(#keyId) AND #status IN (:active, :retiring)",
                ExpressionAttributeNames={
                    "#status": "status", "#kindSort": "kindSort", "#invalidAt": "invalidAt",
                    "#invalidReason": "invalidReason", "#updatedAt": "updatedAt", "#updatedBy": "updatedBy",
                    "#keyId": "keyId",
                },
                ExpressionAttributeValues={
                    ":invalid": {"S": STATUS_INVALID},
                    ":kindSort": {"S": f"{entry.vendor}#{STATUS_INVALID}#{key_id}"},
                    ":at": {"S": at},
                    ":reason": {"S": reason[:MAX_REASON_LENGTH]},
                    ":by": {"S": SYSTEM_ACTOR},
                    ":active": {"S": STATUS_ACTIVE},
                    ":retiring": {"S": STATUS_RETIRING},
                },
            )
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                return False
            raise
        entry.status = STATUS_INVALID
        entry.plaintext = None
        logger.warning("Platform key %s (%s) marked INVALID: %s", key_id, entry.vendor, reason[:MAX_REASON_LENGTH])
        count("platform_key_invalidated_total")
        try:
            self._client().update_item(
                TableName=_preferences_table(),
                Key={"customerId": {"S": _SYSTEM_VERSIONS_ITEM_ID}},
                UpdateExpression="ADD #attr :one",
                ExpressionAttributeNames={"#attr": _SYSTEM_KEYS_VERSION_ATTRIBUTE},
                ExpressionAttributeValues={":one": {"N": "1"}},
            )
        except Exception as e:
            logger.warning("SYSTEM_KEYS cache version not bumped (%s)", type(e).__name__)
        return True

    def _note_use(self, entry: _Entry) -> None:
        """Writes the key's lastUsedAt at most once per minute per process:
        one UpdateItem on the table key (keyId), conditional on the row
        existing. Best-effort; in a server off the caller's thread."""
        mono = self._clock()
        with self._state_lock:
            last = self._last_used_written.get(entry.key_id)
            if last is not None and mono - last < LAST_USED_WRITE_SECONDS:
                return
            self._last_used_written[entry.key_id] = mono

        def run():
            try:
                self._client().update_item(
                    TableName=_table_name(),
                    Key={"keyId": {"S": entry.key_id}},
                    UpdateExpression="SET #lastUsedAt = :at",
                    ConditionExpression="attribute_exists(#keyId)",
                    ExpressionAttributeNames={"#lastUsedAt": "lastUsedAt", "#keyId": "keyId"},
                    ExpressionAttributeValues={
                        ":at": {"S": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")},
                    },
                )
            except Exception as e:
                logger.debug("lastUsedAt of platform key %s not written (%s)", entry.key_id, type(e).__name__)

        if self._background:
            threading.Thread(target=run, name="platform-key-last-used", daemon=True).start()
        else:
            run()


def report_failure(platform_key_id: str, error: BaseException, during: str) -> None:
    """A vendor call on a platform key failed: a refused key (401) is
    marked INVALID and a rate-limited one (429) cools down, as the proxy
    does, so the next pick moves on; anything else leaves the key alone.
    `during` ends the INVALID reason ("an embedding", "a generation"), so
    the reason never quotes the vendor's text. Never raises."""
    try:
        failure = classify_exception(error)
        if failure == REJECTED:
            default_pool().report_rejected(platform_key_id, f"Rejected by the vendor during {during}")
        elif failure == RATE_LIMITED:
            default_pool().cool_down(platform_key_id)
    except Exception:
        logger.warning("Failure of platform key %s not reported", platform_key_id, exc_info=True)


_pool: Optional[PlatformKeyPool] = None
_pool_lock = threading.Lock()


def default_pool() -> PlatformKeyPool:
    """The process-wide pool every caller shares."""
    global _pool
    if _pool is None:
        with _pool_lock:
            if _pool is None:
                _pool = PlatformKeyPool()
    return _pool


def set_default_pool(pool: Optional[PlatformKeyPool]) -> None:
    """Replaces the process-wide pool (tests)."""
    global _pool
    with _pool_lock:
        _pool = pool
