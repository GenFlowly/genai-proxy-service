"""What the unified index asks about a customer: whether their chats may be
embedded, what they embed with, and where their vectors are.

Everything is read when it is needed, by the customer's id: a setting, a key
or a cluster that changed while an item waited counts from the next call. A
read that fails raises. It is never an answer: not "no", not "none".

Customers embed on their own keys, into their own cluster. Nothing here takes a
platform key or assigns a platform cluster.
"""
import logging
import os
from typing import Any, Callable, Iterator, Mapping, Optional

from encoding_library.adapters.dynamo_registry import FAMILIES
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.account_model import MODEL_SETTINGS, VENDORS, account_models, default_model
from encoding_library.core.config import MODE_BATCH
from encoding_library.core.types import EmbedTarget
from encoding_library.observability import count
from encoding_library.utils import platform_vector_db, vector_db
from encoding_library.utils.embedding_pricing import get_embedding_cost_per_mtok
from encoding_library.utils.sealed_keys import SealedValueError
from encoding_library.utils.usage_tracking import record_embedding_usage
from encoding_library.utils.vector_db import VectorDBNotConfigured, get_zilliz_credentials
from encoding_library.utils.vendor_keys import get_customer_embedding_key

from services import vector_db_endpoints
from services.index_codes import code_of
from services.index_events import CONVERSATION

logger = logging.getLogger(__name__)
# Before any connection to a customer's own cluster.
vector_db_endpoints.install()

INDEX_CHATS = "indexChats"
# The family whose vectors all of the customer's items have. The proxy notes it before their model changes, and moves it on
# when they ask for their older items to be embedded again (OlderItems.kt).
EMBEDDED_FAMILY = "embeddedFamily"
# What a vendor asks for tokens embedded in a batch job, of its normal price: "33% discount"
# (docs.voyageai.com/docs/batch-inference), "50% cost discount" (developers.openai.com/api/docs/guides/batch).
BATCH_PRICE = {"voyage": 0.67, "openai": 0.5}

_dynamodb = None


class SettingUnreadable(RuntimeError):
    """The stored setting is none a customer can have made; the message is a code."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class CustomersOwnFailure(RuntimeError):
    """Something of the customer's own failed, their cluster or their vendor:
    it says nothing about anybody else. `code` names it, and so does the message."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class ClusterFailed(CustomersOwnFailure):
    """The customer's own cluster could not be reached, or refused a call."""


class TargetUnreadable(RuntimeError):
    """What the customer embeds with could not be read now. `model_id` is the
    model it would most likely be; the message is the failure's class.
    `for_good`: what is stored is broken, and no later try reads it."""

    def __init__(self, model_id: str, failure: Exception):
        super().__init__(type(failure).__name__)
        self.model_id = model_id
        self.for_good = _is_broken(failure)


# What says of a stored value, and not of KMS or the tables, that it cannot be read: no later try would end differently.
# The first is KMS's word for a ciphertext that is not one, or not of this row; the second is the cipher's.
_NEVER_READABLE = frozenset({"InvalidCiphertextException", "InvalidTag"})


def _is_broken(error: Exception) -> bool:
    """Whether the failure is of the one customer's stored value, and not of ours."""
    if isinstance(error, SealedValueError) and not os.environ.get("SEALING_KMS_KEY_ID", "").strip():
        return False
    return isinstance(error, (SettingUnreadable, ValueError)) or code_of(error) in _NEVER_READABLE


def _count_unreadable(error: Exception) -> None:
    """One customer's broken value, or a failure of ours: the count of the one must not hide the other's."""
    count("index_settings_unreadable_total", source="customer" if _is_broken(error) else "service", code=code_of(error))


def dynamodb():
    global _dynamodb
    if _dynamodb is None:
        import boto3

        _dynamodb = boto3.client("dynamodb")
    return _dynamodb


def _row(table: str, customer_id: str, *names: str) -> Mapping[str, dict]:
    """The named attributes of the customer's row, empty when they have none."""
    answer = dynamodb().get_item(
        TableName=table, Key={"customerId": {"S": customer_id}}, ConsistentRead=True,
        ProjectionExpression=", ".join(f"#{name}" for name in names),
        ExpressionAttributeNames={f"#{name}": name for name in names})
    return answer.get("Item") or {}


def _preferences(customer_id: str, *names: str) -> Mapping[str, dict]:
    return _row(os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences"), customer_id, *names)


# --- consent -----------------------------------------------------------------
def may_embed(customer_id: str, kind: str) -> bool:
    """Whether the customer's items of a kind may go to an embedding vendor
    and into a vector store. "Search my chats by meaning" decides for conversations: only
    a stored yes is a yes. The other kinds have no such setting."""
    if kind != CONVERSATION:
        return True
    try:
        stored = _preferences(customer_id, INDEX_CHATS).get(INDEX_CHATS)
        if stored is None or "NULL" in stored:
            return False
        if not isinstance(stored.get("BOOL"), bool):
            raise SettingUnreadable("index_chats_unreadable")
        return stored["BOOL"]
    except Exception as e:
        logger.warning("index_consent_unreadable code=%s", code_of(e))
        _count_unreadable(e)
        raise


# --- model and key -----------------------------------------------------------
def _default_model(vendor: str) -> str:
    return default_model(vendor, os.environ.get("EMBEDDING_DEFAULT_MODELS"))


def _models(customer_id: str) -> tuple[list[tuple[str, str]], Optional[str]]:
    """(vendor, model) the customer may embed with, the first one they have a
    key for being theirs; and the family their older items are embedded with,
    None when their model never changed."""
    stored = {name: value.get("S") for name, value in
              _preferences(customer_id, *MODEL_SETTINGS, EMBEDDED_FAMILY).items()}
    family = stored.pop(EMBEDDED_FAMILY, None)
    return account_models(stored, os.environ.get("EMBEDDING_DEFAULT_MODELS")), family


def target(customer_id: str) -> Optional[EmbedTarget]:
    """The model and the key the customer embeds with, by the rule the search
    asks by too (core.account_model). None without a key, or without a cluster
    to keep the vectors in. After a move to another family the older items stay
    as they are until the customer asks."""
    model_id = f"{VENDORS[0]}/{_default_model(VENDORS[0])}"
    try:
        models, family = _models(customer_id)
        for vendor, model in models:
            model_id = f"{vendor}/{model}"
            key = get_customer_embedding_key(customer_id, vendor)
            if key:
                get_zilliz_credentials(customer_id)
                undecided = family is not None and family != FAMILIES.get(model_id, model_id)
                return EmbedTarget(model_id, key, older_stay=undecided)
        return None
    except VectorDBNotConfigured:
        return None
    except Exception as e:
        logger.warning("index_target_unreadable code=%s", code_of(e))
        _count_unreadable(e)
        raise TargetUnreadable(model_id, e) from None


def target_to_save(customer_id: str) -> Optional[EmbedTarget]:
    """target() for a save. When the key cannot be read now, a target without
    one: the words are written and the item waits for its vectors."""
    try:
        return target(customer_id)
    except TargetUnreadable as unreadable:
        return without_key(unreadable)


def without_key(unreadable: TargetUnreadable) -> EmbedTarget:
    """Whether the older items stay is not known without the key, so nothing queues them."""
    return EmbedTarget(unreadable.model_id, older_stay=True)


def stored_targets(customer_id: str) -> tuple[list[EmbedTarget], Optional[Exception]]:
    """A target for each key the customer has stored, whatever they embed with
    now, and why a key is missing here that could not be read. For what is
    left at a vendor: nothing is embedded with these, so the model is any of
    the vendor's."""
    targets, failure = [], None
    for vendor in VENDORS:
        try:
            key = get_customer_embedding_key(customer_id, vendor, for_deletion=True)
            if key:
                targets.append(EmbedTarget(f"{vendor}/{_default_model(vendor)}", key))
        except Exception as e:
            logger.warning("index_stored_key_unusable vendor=%s code=%s", vendor, code_of(e))
            failure = e
    return targets, failure


# --- vectors -----------------------------------------------------------------
def _cluster_code(error: Exception) -> str:
    # A connection that is not whole is no missing one: what is in the cluster is still there.
    return "vector_db_unusable" if isinstance(error, VectorDBNotConfigured) else type(error).__name__


class CustomerVectors(ZillizVectors):
    """The vectors in the customer's own cluster. What looks for deleted ones,
    and what deletes, reaches every cluster that may hold some: also the
    platform cluster they were assigned to before they connected their own."""

    def __init__(self, timeout_seconds: float):
        super().__init__(self._own_client, timeout_seconds=timeout_seconds)
        self._seconds = timeout_seconds

    @staticmethod
    def _own_client(customer_id: str):
        # Connected with what one read said. get_milvus_client() reads again and may answer with a platform cluster:
        # the one still cached for them, or theirs when their connection was removed in between.
        endpoint, token = get_zilliz_credentials(customer_id)
        return vector_db._own_client(customer_id, endpoint, token, record_usage=True)

    @classmethod
    def _clusters(cls, customer_id: str) -> list[tuple[Callable[[], Any], type]]:
        """What connects to each cluster on the customer's row, and the class of its failures; the platform's first."""
        row = _row(os.environ.get("CUSTOMER_VECTOR_DB_CONFIG_TABLE", "CustomerVectorDBConfig"), customer_id,
                   "endpoint", vector_db.PLATFORM_CLUSTER_ATTRIBUTE)
        endpoint, platform_cluster = ((row.get(name) or {}).get("S")
                                      for name in ("endpoint", vector_db.PLATFORM_CLUSTER_ATTRIBUTE))

        def platform():
            cluster = platform_vector_db.deletable_cluster(customer_id, platform_cluster)
            return vector_db._platform_client(customer_id, cluster, record_usage=True)

        def own():
            return cls._own_client(customer_id)

        return [(connect, failure) for connect, failure, stored in (
            (platform, platform_vector_db.PlatformClusterUnavailable, platform_cluster), (own, ClusterFailed, endpoint)) if stored]

    def _in_each(self, customer_id: str, ask: Callable[[ZillizVectors], Any]) -> list:
        """What `ask` gets from every cluster of the customer. One that fails
        keeps no other from being asked, and then raises: what was not reached
        is not deleted."""
        answers, failures = [], []
        for connect, failure in self._clusters(customer_id):
            try:
                # Connected by the adapter, which has a time limit for that too.
                answers.append(ask(ZillizVectors(lambda _, connect=connect: connect(), timeout_seconds=self._seconds)))
            except Exception as e:
                failures.append(failure(_cluster_code(e)))
        if failures:
            raise failures[0]
        return answers

    def delete(self, partition: str, kind: Optional[str] = None, **which) -> int:
        return sum(self._in_each(partition, lambda vectors: vectors.delete(partition, kind, **which)))

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        found: dict[str, Optional[str]] = {}
        for keys in self._in_each(partition, lambda vectors: vectors.keys(partition, kind, parent=parent)):
            found.update(keys)
        return found


def with_own_cluster() -> Iterator[tuple[str, str]]:
    """(customer, the stored address, which is sealed) of each who has a cluster of their own."""
    request: dict[str, Any] = {
        "TableName": os.environ.get("CUSTOMER_VECTOR_DB_CONFIG_TABLE", "CustomerVectorDBConfig"),
        "ProjectionExpression": "#customer, #endpoint", "FilterExpression": "attribute_exists(#endpoint)",
        "ExpressionAttributeNames": {"#customer": "customerId", "#endpoint": "endpoint"}}
    while True:
        page = dynamodb().scan(**request)
        for row in page["Items"]:
            yield row["customerId"]["S"], row["endpoint"].get("S", "")
        if not page.get("LastEvaluatedKey"):
            return
        request["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def own_vectors(customer_id: str, timeout_seconds: float) -> ZillizVectors:
    """The customer's own cluster alone, for work that is none of their usage."""
    def connect(_):
        endpoint, token = get_zilliz_credentials(customer_id)
        return vector_db._own_client(customer_id, endpoint, token, record_usage=False)

    return ZillizVectors(connect, timeout_seconds=timeout_seconds)


# --- usage -------------------------------------------------------------------
def record_usage(customer_id: str, spec, tokens: Optional[int], calls: int, input_type: str, mode: str) -> None:
    """Adds what a vendor answered to the customer's usage, at the model's
    list price, or a batch job's share of it. Tokens the vendor gave no count
    of have no cost."""
    vendor = spec.vendor.upper()
    rate = get_embedding_cost_per_mtok(vendor, spec.name)
    if rate is None:
        count("index_usage_unpriced_total", vendor=spec.vendor, model=spec.name)
    elif mode == MODE_BATCH:
        rate *= BATCH_PRICE.get(spec.vendor, 1.0)
    cost = rate * tokens / 1_000_000 if rate is not None and tokens is not None else None
    record_embedding_usage(customer_id, vendor, spec.name, tokens, cost, request_count=calls)
