"""
PAYGO rules shared by the encoding lambdas and the retrieval server: who a
customer is (class and tier), the FREE caps, and the two refusals a PAYGO
request can get. The Kotlin proxy owns the same rules (CustomerAccountCache,
PaygoCapService); every number and key here mirrors it.

  * Switch: PAYGO_ENABLED (read once per process, on only when "true").
    Off, every customer is unclassified with no DynamoDB read (account_of),
    no one is capped (check_caps, require_within_caps), and no platform
    vector DB cluster is assigned or resolved (platform_vector_db): every
    customer runs on their own keys with no limits. The proxy keeps the
    admin panel's own account on platform keys by naming the key on the
    request, so nothing here needs to know that account while off.

  * Class and tier: `accountClass` (BYOK | PAYGO) and `tier` (FREE | PAID)
    on the customer's CustomerProfile row, read with one Query on
    `customerIdIndex` (PK customerId, Limit 1), projected to those two and
    `client`, cached 60 s per customer. A customer with no row, or a row
    without a class, is unclassified: never capped, never on platform keys.
  * Platform tier: the tier of platform keys a keyless customer may run on:
    ANY for an admin-panel account, FREE or PAID for PAYGO (PAID only when
    the tier says so), None for everyone else.
  * FREE caps: the limits item `#paygo-limits` in CustomerPreferences (one
    GetItem, cached 30 s per process; a missing item or field is the
    default $1.00 a day, $10.00 a month, 200 requests a day) against the
    customer's counters `cap#YYYY-MM-DD` and `cap#YYYY-MM` in
    CustomerAIUsage (one BatchGetItem of the two keys, cached 10 s per
    customer and UTC day). Days and months are UTC. Only PAYGO customers
    on FREE (or on no tier) are checked; a failed read lets the request
    through, as in the proxy: a counters outage must not stop every FREE
    customer.

Refusals carry the proxy's server message codes (PaygoMessage):
LIMIT_REACHED with `cap` and `resetsAt`, NO_PLATFORM_KEY with none.
"""
import logging
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable, Dict, Optional, Tuple

from encoding_library.observability import count

logger = logging.getLogger(__name__)

ACCOUNT_CLASS_BYOK = "BYOK"
ACCOUNT_CLASS_PAYGO = "PAYGO"
TIER_FREE = "FREE"
TIER_PAID = "PAID"
TIER_ANY = "ANY"
CLIENT_ADMIN_PANEL = "ADMIN_PANEL"

CAP_MONTHLY_USD = "monthly_usd"
CAP_DAILY_USD = "daily_usd"
CAP_DAILY_REQUESTS = "daily_requests"

CODE_LIMIT_REACHED = "LIMIT_REACHED"
CODE_NO_PLATFORM_KEY = "NO_PLATFORM_KEY"

CAP_PREFIX = "cap#"
LIMITS_ITEM_ID = "#paygo-limits"


def _env_enabled(environ=os.environ) -> bool:
    """PAYGO_ENABLED as set: on only when "true" (any case, spaces ignored)."""
    return environ.get("PAYGO_ENABLED", "").strip().lower() == "true"


PAYGO_ENABLED = _env_enabled()


def enabled() -> bool:
    """Whether PAYGO is on in this process (PAYGO_ENABLED). Off, every
    customer runs as BYOK: their own keys, no caps, no platform cluster."""
    return PAYGO_ENABLED


_ACCOUNT_TTL_SECONDS = 60.0
_COUNTERS_TTL_SECONDS = 10.0
_LIMITS_TTL_SECONDS = 30.0
_MAX_ENTRIES = 50_000


def _profile_table() -> str:
    return os.environ.get("CUSTOMER_PROFILE_TABLE_NAME", "CustomerProfile")


def _profile_index() -> str:
    return os.environ.get("CUSTOMER_PROFILE_CUSTOMER_ID_INDEX", "customerIdIndex")


def _usage_table() -> str:
    return os.environ.get("CUSTOMER_API_USAGE_TABLE", "CustomerAIUsage")


def _preferences_table() -> str:
    return os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences")


class PaygoRefusal(Exception):
    """A PAYGO request refused before any vendor call: `code` and `params`
    are the proxy's server message (the apps translate it), str(e) its
    English."""

    code: str = ""
    params: Dict[str, str] = {}


class LimitReached(PaygoRefusal):
    """A PAYGO FREE customer is at a FREE cap until `resets_at`."""

    code = CODE_LIMIT_REACHED

    def __init__(self, cap: str, resets_at: datetime):
        self.cap = cap
        self.resets_at = resets_at
        self.params = {"cap": cap, "resetsAt": iso_utc(resets_at)}
        super().__init__(
            f"You've reached the free plan's usage limit. It resets at {self.params['resetsAt']}."
        )


class NoPlatformKey(PaygoRefusal):
    """A PAYGO request no platform key can serve (none of the vendor, tier
    and model, or every one cooling down)."""

    code = CODE_NO_PLATFORM_KEY

    def __init__(self, vendor: str = ""):
        self.vendor = vendor
        self.params = {}
        super().__init__("No AI provider is available for this request right now. Try again later.")


def iso_utc(moment: datetime) -> str:
    """ISO-8601 UTC with a Z, whole seconds: the shape the proxy sends."""
    return moment.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


@dataclass(frozen=True)
class CustomerAccount:
    """A customer's class and tier as their profile stores them, and the app
    the row belongs to."""

    account_class: Optional[str] = None
    tier: Optional[str] = None
    client: Optional[str] = None

    @property
    def is_capped(self) -> bool:
        """PAYGO on FREE, or on no tier: FREE is where PAYGO starts."""
        return self.account_class == ACCOUNT_CLASS_PAYGO and self.tier != TIER_PAID

    @property
    def platform_tier(self) -> Optional[str]:
        """The platform-key tier a keyless customer runs on: ANY for an
        admin-panel account, PAID or FREE for PAYGO, None for anyone else
        (BYOK or unclassified never touch the pool)."""
        if self.client == CLIENT_ADMIN_PANEL:
            return TIER_ANY
        if self.account_class != ACCOUNT_CLASS_PAYGO:
            return None
        return TIER_PAID if self.tier == TIER_PAID else TIER_FREE


UNCLASSIFIED = CustomerAccount()


@dataclass(frozen=True)
class FreeCaps:
    usd_per_day: float
    usd_per_month: float
    requests_per_day: int


DEFAULT_FREE_CAPS = FreeCaps(usd_per_day=1.0, usd_per_month=10.0, requests_per_day=200)


@dataclass(frozen=True)
class CapCounters:
    usd_today: float = 0.0
    usd_month: float = 0.0
    requests_today: int = 0


@dataclass(frozen=True)
class CapReached:
    cap: str
    resets_at: datetime


class TtlCache:
    """Thread-safe map whose entries live `ttl` seconds from their load, at
    most `max_entries` (the oldest load goes first)."""

    def __init__(self, ttl: float, max_entries: int, clock: Callable[[], float] = time.monotonic):
        self._ttl = ttl
        self._max = max_entries
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: "OrderedDict[object, Tuple[float, object]]" = OrderedDict()

    def get(self, key) -> Tuple[bool, object]:
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return False, None
            if self._clock() >= entry[0]:
                del self._entries[key]
                return False, None
            return True, entry[1]

    def put(self, key, value) -> None:
        with self._lock:
            self._entries.pop(key, None)
            self._entries[key] = (self._clock() + self._ttl, value)
            while len(self._entries) > self._max:
                self._entries.popitem(last=False)

    def invalidate(self, key) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


_accounts = TtlCache(_ACCOUNT_TTL_SECONDS, _MAX_ENTRIES)
_counters = TtlCache(_COUNTERS_TTL_SECONDS, _MAX_ENTRIES)
_limits = TtlCache(_LIMITS_TTL_SECONDS, 1)

_dynamodb = None
_dynamodb_lock = threading.Lock()


def _client():
    """The low-level DynamoDB client (shared, created once)."""
    global _dynamodb
    if _dynamodb is None:
        with _dynamodb_lock:
            if _dynamodb is None:
                import boto3
                _dynamodb = boto3.client("dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1"))
    return _dynamodb


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def clear_caches() -> None:
    """Drops every cached account, counter and limit (tests, and a process
    that just changed one)."""
    _accounts.clear()
    _counters.clear()
    _limits.clear()


def read_account(customer_id: str) -> CustomerAccount:
    """The customer's class, tier and client, read now: one Query on
    `customerIdIndex` (PK customerId), Limit 1, projected to customerId,
    accountClass, tier and client, eventually consistent. UNCLASSIFIED
    when no row holds the id."""
    response = _client().query(
        TableName=_profile_table(),
        IndexName=_profile_index(),
        KeyConditionExpression="#cid = :cid",
        ProjectionExpression="#cid, #class, #tier, #client",
        ExpressionAttributeNames={
            "#cid": "customerId", "#class": "accountClass", "#tier": "tier", "#client": "client",
        },
        ExpressionAttributeValues={":cid": {"S": customer_id}},
        Limit=1,
    )
    items = response.get("Items") or []
    if not items:
        return UNCLASSIFIED
    item = items[0]

    def s(name: str) -> Optional[str]:
        return (item.get(name) or {}).get("S") or None

    account_class = s("accountClass")
    tier = s("tier")
    return CustomerAccount(
        account_class=account_class if account_class in (ACCOUNT_CLASS_BYOK, ACCOUNT_CLASS_PAYGO) else None,
        tier=tier if tier in (TIER_FREE, TIER_PAID) else None,
        client=s("client"),
    )


def account_of(customer_id: str) -> CustomerAccount:
    """The customer's class and tier, from memory for 60 s after a read
    (read_account). A failed read propagates: whether the customer may use
    platform keys is not guessed. UNCLASSIFIED, with no read, while PAYGO
    is off."""
    if not customer_id or not enabled():
        return UNCLASSIFIED
    hit, value = _accounts.get(customer_id)
    if hit:
        return value
    account = read_account(customer_id)
    _accounts.put(customer_id, account)
    return account


def utc_day(now: datetime) -> str:
    """The UTC day of `now`, YYYY-MM-DD: the key of its day counter."""
    return now.astimezone(timezone.utc).date().isoformat()


def day_resets_at(now: datetime) -> datetime:
    """The next UTC midnight after `now`."""
    day = now.astimezone(timezone.utc).date() + timedelta(days=1)
    return datetime(day.year, day.month, day.day, tzinfo=timezone.utc)


def month_resets_at(now: datetime) -> datetime:
    """Midnight UTC on the first of the month after `now`'s."""
    day = now.astimezone(timezone.utc).date()
    year, month = (day.year + 1, 1) if day.month == 12 else (day.year, day.month + 1)
    return datetime(year, month, 1, tzinfo=timezone.utc)


def reached_cap(used: CapCounters, caps: FreeCaps, now: datetime) -> Optional[CapReached]:
    """The cap `used` reached under `caps` at `now`, or None. At the cap
    counts as reached, so a cap of 0 stops every request; when several are
    reached, the one that resets last is named."""
    if used.usd_month >= caps.usd_per_month:
        return CapReached(CAP_MONTHLY_USD, month_resets_at(now))
    if used.usd_today >= caps.usd_per_day:
        return CapReached(CAP_DAILY_USD, day_resets_at(now))
    if used.requests_today >= caps.requests_per_day:
        return CapReached(CAP_DAILY_REQUESTS, day_resets_at(now))
    return None


def _number(item: Optional[dict], name: str) -> Optional[float]:
    raw = ((item or {}).get(name) or {}).get("N")
    try:
        return float(raw) if raw is not None else None
    except ValueError:
        return None


def read_limits() -> FreeCaps:
    """The FREE caps in force: one GetItem of `#paygo-limits` (PK
    customerId) in CustomerPreferences, projected to `free`, eventually
    consistent; each missing field is its default."""
    item = _client().get_item(
        TableName=_preferences_table(),
        Key={"customerId": {"S": LIMITS_ITEM_ID}},
        ProjectionExpression="#free",
        ExpressionAttributeNames={"#free": "free"},
    ).get("Item")
    free = ((item or {}).get("free") or {}).get("M") or {}
    usd_day = _number(free, "usdPerDay")
    usd_month = _number(free, "usdPerMonth")
    requests_day = _number(free, "requestsPerDay")
    return FreeCaps(
        usd_per_day=DEFAULT_FREE_CAPS.usd_per_day if usd_day is None else usd_day,
        usd_per_month=DEFAULT_FREE_CAPS.usd_per_month if usd_month is None else usd_month,
        requests_per_day=DEFAULT_FREE_CAPS.requests_per_day if requests_day is None else int(requests_day),
    )


def free_caps() -> FreeCaps:
    """read_limits from memory for 30 s; a failed read serves the defaults."""
    hit, value = _limits.get("free")
    if hit:
        return value
    try:
        caps = read_limits()
    except Exception as e:
        logger.warning("FREE caps read failed (%s); the defaults apply for now", type(e).__name__)
        return DEFAULT_FREE_CAPS
    _limits.put("free", caps)
    return caps


def read_counters(customer_id: str, day: str) -> CapCounters:
    """The customer's counters for the UTC day `day` and its month: one
    BatchGetItem on the table key (PK customerId, SK `cap#YYYY-MM-DD` and
    `cap#YYYY-MM`) of CustomerAIUsage, projected to the key and the two
    counters, eventually consistent; unprocessed keys are asked again (a
    few times). Zero where an item doesn't exist yet."""
    day_key = f"{CAP_PREFIX}{day}"
    month_key = f"{CAP_PREFIX}{day[:7]}"
    table = _usage_table()
    request = {
        table: {
            "Keys": [
                {"customerId": {"S": customer_id}, "usageDate": {"S": day_key}},
                {"customerId": {"S": customer_id}, "usageDate": {"S": month_key}},
            ],
            "ProjectionExpression": "#cid, #ud, #cost, #count",
            "ExpressionAttributeNames": {
                "#cid": "customerId", "#ud": "usageDate", "#cost": "costUsd", "#count": "requestCount",
            },
        }
    }
    items = []
    for _ in range(4):
        response = _client().batch_get_item(RequestItems=request)
        items.extend((response.get("Responses") or {}).get(table) or [])
        unprocessed = response.get("UnprocessedKeys") or {}
        if not unprocessed.get(table):
            break
        request = unprocessed
    by_key = {(item.get("usageDate") or {}).get("S"): item for item in items}
    return CapCounters(
        usd_today=_number(by_key.get(day_key), "costUsd") or 0.0,
        usd_month=_number(by_key.get(month_key), "costUsd") or 0.0,
        requests_today=int(_number(by_key.get(day_key), "requestCount") or 0),
    )


def check_caps(
    customer_id: str,
    account: Optional[CustomerAccount] = None,
    now: Optional[datetime] = None,
) -> Optional[CapReached]:
    """The FREE cap the customer reached, or None when they may run: always
    None, with no read, while PAYGO is off or unless the customer is PAYGO
    FREE. Counters come from memory for 10 s per customer and UTC day, the
    caps for 30 s. A failed read lets the request through (counted as
    result="error")."""
    if not enabled():
        return None
    if account is None:
        account = account_of(customer_id)
    if not account.is_capped:
        return None
    now = now or _utcnow()
    day = utc_day(now)
    source = "cached"
    try:
        hit, used = _counters.get((customer_id, day))
        if not hit:
            source = "read"
            used = read_counters(customer_id, day)
            _counters.put((customer_id, day), used)
        reached = reached_cap(used, free_caps(), now)
    except Exception as e:
        count("paygo_cap_check_total", result="error", source="read")
        logger.warning(
            "FREE cap check failed for customer %s (%s); the request goes ahead", customer_id, type(e).__name__
        )
        return None
    count("paygo_cap_check_total", result="allowed" if reached is None else "limit_reached", source=source)
    return reached


def require_within_caps(customer_id: str, account: Optional[CustomerAccount] = None) -> None:
    """Raises LimitReached when the customer is PAYGO FREE and at a cap; a
    no-op while PAYGO is off."""
    reached = check_caps(customer_id, account)
    if reached is not None:
        raise LimitReached(reached.cap, reached.resets_at)
