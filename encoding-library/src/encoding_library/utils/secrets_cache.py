"""
Process-wide cache of KMS-decrypted secrets.

Every KMS Decrypt in this library goes through `kms_decrypt`, and so does
every decrypt in the services built on it (the retrieval server, the encoding
lambdas). A secret then costs one Decrypt per TTL per process instead of one
per call: a warm lambda container and the retrieval server each keep theirs
for the life of the process. The Kotlin proxy's SecretsCache has the same
contract:

  * key   — the SHA-256 of the base64 ciphertext and its EncryptionContext, so a
            dump of the map reveals no ciphertext, and a ciphertext read under
            another row's context never hits an entry KMS checked for its own. A stored or rotated secret has a new ciphertext and
            simply misses; nothing needs invalidating, and a deleted key is
            refused upstream before anything is decrypted.
  * value — the plaintext in a bytearray, zeroed when the entry expires or is
            evicted. Each read hands the caller a fresh str.
  * TTL   — 15 minutes from the Decrypt (not from the last read); at 5,000
            entries the oldest goes first, so insertion order is expiry order.
  * single flight — concurrent misses for one ciphertext share one Decrypt.
  * errors — a failed Decrypt is never cached: every caller waiting on it gets
            the error, and the next call tries again.
  * process-local — lives in memory only; never written anywhere or logged.

Metrics: kms_decrypt_total{result=hit|miss|error}, where miss and error are
the Decrypt calls actually made and hit is a read served from memory
(including a caller that joined an in-flight Decrypt). Long-running hosts
export the live entry count as secrets_cache_entries (`entry_count`) and call
`purge_expired` periodically so an idle process does not keep expired
plaintext until its next read.
"""
import base64
import hashlib
import os
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future
import json
from typing import Callable, Dict, Optional

from encoding_library.observability import count

DEFAULT_TTL_SECONDS = 15 * 60
DEFAULT_MAX_ENTRIES = 5000

METRIC_DECRYPT_TOTAL = "kms_decrypt_total"
METRIC_ENTRIES = "secrets_cache_entries"


def _wipe(buf: bytearray) -> None:
    buf[:] = bytes(len(buf))


class _Entry:
    __slots__ = ("plaintext", "expires_at")

    def __init__(self, plaintext: bytearray, expires_at: float):
        self.plaintext = plaintext
        self.expires_at = expires_at


class SecretsCache:
    """Thread-safe, bounded, TTL cache of decrypted secrets keyed by a hash of
    the ciphertext, with one in-flight decrypt per ciphertext."""

    def __init__(
        self,
        ttl_seconds: float = DEFAULT_TTL_SECONDS,
        max_entries: int = DEFAULT_MAX_ENTRIES,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: "OrderedDict[bytes, _Entry]" = OrderedDict()
        self._in_flight: dict[bytes, Future] = {}

    @staticmethod
    def _key(ciphertext: str, context: Optional[Dict[str, str]] = None) -> bytes:
        if not context:
            return hashlib.sha256(ciphertext.encode("utf-8")).digest()
        scope = json.dumps(context, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(f"{ciphertext}\0{scope}".encode("utf-8")).digest()

    def get_or_decrypt(self, ciphertext: str, decrypt: Callable[[], bytes],
                       context: Optional[Dict[str, str]] = None) -> str:
        """The plaintext for `ciphertext`: from memory when an entry younger
        than the TTL exists, otherwise from `decrypt()` (the raw UTF-8
        plaintext bytes), shared with every concurrent caller asking for the
        same ciphertext. `decrypt`'s exception propagates and is not cached."""
        key = self._key(ciphertext, context)
        with self._lock:
            self._purge_expired(self._clock())
            entry = self._entries.get(key)
            if entry is not None:
                value = entry.plaintext.decode("utf-8")
                flight, owner = None, False
            else:
                flight = self._in_flight.get(key)
                owner = flight is None
                if owner:
                    flight = Future()
                    self._in_flight[key] = flight

        if flight is None:
            count(METRIC_DECRYPT_TOTAL, result="hit")
            return value
        if not owner:
            value = flight.result()
            count(METRIC_DECRYPT_TOTAL, result="hit")
            return value

        plaintext = None
        try:
            plaintext = bytearray(decrypt())
            value = plaintext.decode("utf-8")
        except BaseException as exc:
            if plaintext is not None:
                _wipe(plaintext)
            with self._lock:
                self._in_flight.pop(key, None)
            flight.set_exception(exc)
            count(METRIC_DECRYPT_TOTAL, result="error")
            raise
        with self._lock:
            self._in_flight.pop(key, None)
            self._store(key, plaintext)
        flight.set_result(value)
        count(METRIC_DECRYPT_TOTAL, result="miss")
        return value

    def entry_count(self) -> int:
        """Live entries after dropping the expired ones."""
        with self._lock:
            self._purge_expired(self._clock())
            return len(self._entries)

    def purge_expired(self) -> int:
        """Drop and zero every expired entry; returns how many."""
        with self._lock:
            return self._purge_expired(self._clock())

    def clear(self) -> None:
        """Drop and zero every entry."""
        with self._lock:
            for entry in self._entries.values():
                _wipe(entry.plaintext)
            self._entries.clear()

    def _store(self, key: bytes, plaintext: bytearray) -> None:
        old = self._entries.pop(key, None)
        if old is not None:
            _wipe(old.plaintext)
        self._entries[key] = _Entry(plaintext, self._clock() + self._ttl)
        while len(self._entries) > self._max_entries:
            _, evicted = self._entries.popitem(last=False)
            _wipe(evicted.plaintext)

    def _purge_expired(self, now: float) -> int:
        purged = 0
        while self._entries:
            key, entry = next(iter(self._entries.items()))
            if now < entry.expires_at:
                break
            del self._entries[key]
            _wipe(entry.plaintext)
            purged += 1
        return purged

    def _buffer_for_test(self, ciphertext: str, context: Optional[Dict[str, str]] = None) -> Optional[bytearray]:
        with self._lock:
            entry = self._entries.get(self._key(ciphertext, context))
            return entry.plaintext if entry is not None else None


# The process-wide instance every decrypt site shares.
cache = SecretsCache()

_kms_client = None
_kms_client_lock = threading.Lock()


def _default_kms_client():
    global _kms_client
    if _kms_client is None:
        with _kms_client_lock:
            if _kms_client is None:
                import boto3
                _kms_client = boto3.client("kms", region_name=os.environ.get("AWS_REGION", "us-east-1"))
    return _kms_client


STAGED_SUFFIX = "#PENDING"
METRIC_DECRYPT_LEGACY_TOTAL = "kms_decrypt_legacy_total"


def customer_key_context(customer_id: str, vendor: str) -> Dict[str, str]:
    """The EncryptionContext of a customer's stored key in CustomerVendorApiKeys
    (UA-510): the customer and the vendor the item is stored under, without a
    staging suffix, so a key promoted from its staging item reads the same.
    The proxy encrypts with the same context."""
    return {"customerId": customer_id, "vendor": vendor[: -len(STAGED_SUFFIX)] if vendor.endswith(STAGED_SUFFIX) else vendor}


def platform_key_context(key_id: str) -> Dict[str, str]:
    """The EncryptionContext of a SystemApiKeys row's secrets (UA-510): its key
    id, for the token and, on a VECTOR_DB row, the endpoint."""
    return {"keyId": key_id}


def _error_code(error: BaseException) -> Optional[str]:
    return (getattr(error, "response", None) or {}).get("Error", {}).get("Code")


def kms_decrypt(ciphertext_b64: str, kms_client=None, context: Optional[Dict[str, str]] = None) -> str:
    """The plaintext of a base64 KMS ciphertext, read through the process-wide
    cache. `kms_client` is used only on a miss and defaults to a shared boto3
    client; the CMK id is embedded in the ciphertext, so no key id is passed.
    KMS failures propagate and are not cached.

    `context` is the row's EncryptionContext (customer_key_context,
    platform_key_context), so a ciphertext copied from another row fails to
    decrypt (UA-510). A ciphertext written before rows were bound to their
    context is read without one, until the re-encrypt migration has run;
    each such read counts kms_decrypt_legacy_total, so its end is visible."""
    def decrypt() -> bytes:
        client = kms_client if kms_client is not None else _default_kms_client()
        blob = base64.b64decode(ciphertext_b64)
        if not context:
            return client.decrypt(CiphertextBlob=blob)["Plaintext"]
        try:
            return client.decrypt(CiphertextBlob=blob, EncryptionContext=context)["Plaintext"]
        except Exception as e:
            if _error_code(e) != "InvalidCiphertextException":
                raise
        plaintext = client.decrypt(CiphertextBlob=blob)["Plaintext"]
        count(METRIC_DECRYPT_LEGACY_TOTAL)
        return plaintext

    return cache.get_or_decrypt(ciphertext_b64, decrypt, context)


def entry_count() -> int:
    """Live entries in the process-wide cache; backs secrets_cache_entries."""
    return cache.entry_count()


def purge_expired() -> int:
    """Drop and zero expired entries in the process-wide cache; returns how many."""
    return cache.purge_expired()
