"""SecretsCache: one KMS Decrypt per ciphertext per TTL per process, shared by
concurrent callers, with the plaintext buffer zeroed on expiry and eviction
and failures never cached. Plain unittest so it runs under pytest (this
library's CI) and `python -m unittest` alike."""
import base64
import hashlib
import threading
import unittest
from concurrent.futures import Future
from unittest.mock import MagicMock, patch

from encoding_library.utils import secrets_cache, vector_db, vendor_keys
from encoding_library.utils.secrets_cache import SecretsCache


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class CountingDecrypt:
    def __init__(self, plaintext: bytes):
        self.plaintext = plaintext
        self.calls = 0

    def __call__(self) -> bytes:
        self.calls += 1
        return self.plaintext


class SecretsCacheTest(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.cache = SecretsCache(ttl_seconds=900, max_entries=5000, clock=self.clock)
        patcher = patch.object(secrets_cache, "count")
        self.count = patcher.start()
        self.addCleanup(patcher.stop)

    def results(self, result):
        return sum(
            1 for c in self.count.call_args_list
            if c.args == (secrets_cache.METRIC_DECRYPT_TOTAL,) and c.kwargs == {"result": result}
        )

    def test_miss_decrypts_once_then_hits(self):
        decrypt = CountingDecrypt(b"sk-one")

        self.assertEqual(self.cache.get_or_decrypt("ct-1", decrypt), "sk-one")
        self.assertEqual(self.cache.get_or_decrypt("ct-1", decrypt), "sk-one")

        self.assertEqual(decrypt.calls, 1)
        self.assertEqual(self.results("miss"), 1)
        self.assertEqual(self.results("hit"), 1)

    def test_a_new_ciphertext_misses(self):
        old, new = CountingDecrypt(b"sk-old"), CountingDecrypt(b"sk-new")

        self.assertEqual(self.cache.get_or_decrypt("ct-old", old), "sk-old")
        self.assertEqual(self.cache.get_or_decrypt("ct-new", new), "sk-new")

        self.assertEqual((old.calls, new.calls), (1, 1))
        self.assertEqual(self.cache.entry_count(), 2)

    def test_entry_expires_after_ttl_and_its_buffer_is_zeroed(self):
        decrypt = CountingDecrypt(b"sk-one")
        self.cache.get_or_decrypt("ct-1", decrypt)
        buffer = self.cache._buffer_for_test("ct-1")

        self.clock.now += 899
        self.cache.get_or_decrypt("ct-1", decrypt)
        self.assertEqual(decrypt.calls, 1)

        self.clock.now += 1
        self.assertEqual(self.cache.purge_expired(), 1)
        self.assertEqual(bytes(buffer), bytes(len(buffer)))
        self.assertIsNone(self.cache._buffer_for_test("ct-1"))

        self.assertEqual(self.cache.get_or_decrypt("ct-1", decrypt), "sk-one")
        self.assertEqual(decrypt.calls, 2)

    def test_expired_entry_is_dropped_on_the_next_read(self):
        self.cache.get_or_decrypt("ct-1", CountingDecrypt(b"sk-one"))
        buffer = self.cache._buffer_for_test("ct-1")

        self.clock.now += 900
        self.cache.get_or_decrypt("ct-2", CountingDecrypt(b"sk-two"))

        self.assertEqual(bytes(buffer), bytes(len(buffer)))
        self.assertEqual(self.cache.entry_count(), 1)

    def test_over_capacity_the_oldest_entry_is_evicted_and_zeroed(self):
        cache = SecretsCache(ttl_seconds=900, max_entries=2, clock=self.clock)
        first = CountingDecrypt(b"sk-one")
        cache.get_or_decrypt("ct-1", first)
        oldest = cache._buffer_for_test("ct-1")
        cache.get_or_decrypt("ct-2", CountingDecrypt(b"sk-two"))
        cache.get_or_decrypt("ct-3", CountingDecrypt(b"sk-three"))

        self.assertEqual(cache.entry_count(), 2)
        self.assertIsNone(cache._buffer_for_test("ct-1"))
        self.assertEqual(bytes(oldest), bytes(len(oldest)))
        self.assertIsNotNone(cache._buffer_for_test("ct-2"))

        cache.get_or_decrypt("ct-1", first)
        self.assertEqual(first.calls, 2)

    def test_clear_zeroes_every_buffer(self):
        self.cache.get_or_decrypt("ct-1", CountingDecrypt(b"sk-one"))
        buffer = self.cache._buffer_for_test("ct-1")

        self.cache.clear()

        self.assertEqual(bytes(buffer), bytes(len(buffer)))
        self.assertEqual(self.cache.entry_count(), 0)

    def test_concurrent_misses_share_one_decrypt(self):
        release = threading.Event()
        calls = []

        def slow_decrypt():
            calls.append(1)
            release.wait(5)
            return b"sk-one"

        results = []
        threads = [
            threading.Thread(target=lambda: results.append(self.cache.get_or_decrypt("ct-1", slow_decrypt)))
            for _ in range(20)
        ]
        for t in threads:
            t.start()
        while not calls:
            threading.Event().wait(0.001)
        release.set()
        for t in threads:
            t.join(5)

        self.assertEqual(results, ["sk-one"] * 20)
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.results("miss"), 1)
        self.assertEqual(self.results("hit"), 19)

    def test_failed_decrypt_reaches_every_waiter_and_is_not_cached(self):
        started, release = threading.Event(), threading.Event()
        calls = []
        joined = []

        class JoinTrackingFuture(Future):
            def result(self, timeout=None):
                joined.append(1)
                return super().result(timeout)

        def failing_decrypt():
            calls.append(1)
            started.set()
            release.wait(5)
            raise RuntimeError("kms unavailable")

        errors = []

        def read():
            try:
                self.cache.get_or_decrypt("ct-1", failing_decrypt)
            except RuntimeError as e:
                errors.append(e)

        with patch.object(secrets_cache, "Future", JoinTrackingFuture):
            owner = threading.Thread(target=read)
            owner.start()
            started.wait(5)
            waiters = [threading.Thread(target=read) for _ in range(5)]
            for t in waiters:
                t.start()
            while len(joined) < 5:
                threading.Event().wait(0.001)
            release.set()
            for t in [owner, *waiters]:
                t.join(5)

        self.assertEqual(len(errors), 6)
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.results("error"), 1)
        self.assertEqual(self.results("hit"), 0)
        self.assertEqual(self.cache.entry_count(), 0)

        recovered = CountingDecrypt(b"sk-one")
        self.assertEqual(self.cache.get_or_decrypt("ct-1", recovered), "sk-one")
        self.assertEqual(recovered.calls, 1)

    def test_entries_are_keyed_by_sha256_never_the_ciphertext(self):
        self.cache.get_or_decrypt("ct-secret-blob", CountingDecrypt(b"sk-one"))

        keys = list(self.cache._entries.keys())

        self.assertEqual(keys, [hashlib.sha256(b"ct-secret-blob").digest()])
        self.assertNotIn(b"ct-secret-blob", keys[0])


class KmsDecryptTest(unittest.TestCase):
    """The module-level entry point every call site uses."""

    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)

    def test_decrypts_base64_ciphertext_once_per_process(self):
        kms = MagicMock()
        kms.decrypt.side_effect = lambda CiphertextBlob: {"Plaintext": b"plain:" + CiphertextBlob}
        ciphertext = base64.b64encode(b"blob-1").decode()

        for _ in range(3):
            self.assertEqual(secrets_cache.kms_decrypt(ciphertext, kms), "plain:blob-1")

        kms.decrypt.assert_called_once_with(CiphertextBlob=b"blob-1")
        self.assertEqual(secrets_cache.entry_count(), 1)

    def test_kms_error_propagates_and_is_not_cached(self):
        kms = MagicMock()
        kms.decrypt.side_effect = [RuntimeError("throttled"), {"Plaintext": b"sk-one"}]
        ciphertext = base64.b64encode(b"blob-1").decode()

        with self.assertRaises(RuntimeError):
            secrets_cache.kms_decrypt(ciphertext, kms)
        self.assertEqual(secrets_cache.kms_decrypt(ciphertext, kms), "sk-one")
        self.assertEqual(secrets_cache.kms_decrypt(ciphertext, kms), "sk-one")

        self.assertEqual(kms.decrypt.call_count, 2)

    def test_default_client_is_used_when_none_is_given(self):
        kms = MagicMock()
        kms.decrypt.return_value = {"Plaintext": b"sk-platform"}
        with patch.object(secrets_cache, "_default_kms_client", return_value=kms):
            self.assertEqual(secrets_cache.kms_decrypt(base64.b64encode(b"blob").decode()), "sk-platform")
        kms.decrypt.assert_called_once()


class EncryptionContextTest(unittest.TestCase):
    """A row's ciphertext is read under its EncryptionContext (UA-510): one
    copied from another row fails, a context-less one written before the
    migration is still read and counted, and the cache keeps them apart."""

    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)

    @staticmethod
    def _invalid():
        from botocore.exceptions import ClientError
        return ClientError({"Error": {"Code": "InvalidCiphertextException", "Message": "x"}}, "Decrypt")

    def test_the_context_goes_to_kms_and_scopes_the_cache(self):
        kms = MagicMock()
        kms.decrypt.side_effect = lambda CiphertextBlob, EncryptionContext=None: {"Plaintext": b"sk-" + CiphertextBlob}
        ciphertext = base64.b64encode(b"blob").decode()
        a, b = {"keyId": "SAK1"}, {"keyId": "SAK2"}

        for _ in range(2):
            secrets_cache.kms_decrypt(ciphertext, kms, context=a)
        secrets_cache.kms_decrypt(ciphertext, kms, context=b)

        self.assertEqual([c.kwargs.get("EncryptionContext") for c in kms.decrypt.call_args_list], [a, b])

    def test_a_ciphertext_written_before_the_migration_is_read_without_one_and_counted(self):
        kms = MagicMock()
        kms.decrypt.side_effect = [self._invalid(), {"Plaintext": b"sk-legacy"}]
        with patch.object(secrets_cache, "count") as counted:
            plain = secrets_cache.kms_decrypt(base64.b64encode(b"old").decode(), kms, context={"keyId": "SAK1"})
        self.assertEqual(plain, "sk-legacy")
        self.assertEqual(kms.decrypt.call_args_list[1].kwargs, {"CiphertextBlob": b"old"})
        counted.assert_any_call(secrets_cache.METRIC_DECRYPT_LEGACY_TOTAL)

    def test_a_ciphertext_bound_to_another_row_fails(self):
        kms = MagicMock()
        kms.decrypt.side_effect = [self._invalid(), self._invalid()]
        with self.assertRaises(Exception):
            secrets_cache.kms_decrypt(base64.b64encode(b"theirs").decode(), kms, context={"keyId": "SAK2"})

    def test_another_kms_error_is_not_retried_without_the_context(self):
        kms = MagicMock()
        kms.decrypt.side_effect = RuntimeError("throttled")
        with self.assertRaises(RuntimeError):
            secrets_cache.kms_decrypt(base64.b64encode(b"x").decode(), kms, context={"keyId": "SAK1"})
        self.assertEqual(kms.decrypt.call_count, 1)

    def test_the_contexts_name_the_row(self):
        self.assertEqual(secrets_cache.customer_key_context("CU1", "OPENAI#PENDING"), {"customerId": "CU1", "vendor": "OPENAI"})
        self.assertEqual(secrets_cache.customer_key_context("CU1", "VOYAGE"), {"customerId": "CU1", "vendor": "VOYAGE"})
        self.assertEqual(secrets_cache.platform_key_context("SAK1"), {"keyId": "SAK1"})


class CallSitesReadThroughTheCacheTest(unittest.TestCase):
    """vendor_keys and vector_db decrypt each stored ciphertext once per
    process, however many times a key is read."""

    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        self.kms = MagicMock()
        self.kms.decrypt.side_effect = lambda CiphertextBlob, EncryptionContext=None: {"Plaintext": b"plain:" + CiphertextBlob}

    def test_vendor_key_reads_decrypt_once(self):
        table = MagicMock()
        table.get_item.return_value = {"Item": {"apiKey": base64.b64encode(b"pa-raw").decode()}}
        dynamodb = MagicMock()
        dynamodb.Table.return_value = table
        with patch.object(vendor_keys, "_clients", return_value=(dynamodb, self.kms)):
            for _ in range(3):
                self.assertEqual(vendor_keys.get_customer_embedding_key("CU1", "voyage"), "plain:pa-raw")

        self.assertEqual(table.get_item.call_count, 3)
        self.assertEqual(self.kms.decrypt.call_count, 1)

    def test_zilliz_credentials_decrypt_endpoint_and_token_once(self):
        table = MagicMock()
        table.get_item.return_value = {"Item": {
            "endpoint": base64.b64encode(b"https://cluster").decode(),
            "token": base64.b64encode(b"tok").decode(),
        }}
        with patch.object(vector_db, "vector_db_table", table), \
                patch.object(vector_db, "kms_client", self.kms):
            for _ in range(3):
                self.assertEqual(
                    vector_db.get_zilliz_credentials("CU1"), ("plain:https://cluster", "plain:tok")
                )

        self.assertEqual(self.kms.decrypt.call_count, 2)


try:
    import prometheus_client
except ImportError:  # pragma: no cover - the [prometheus] extra is optional
    prometheus_client = None


@unittest.skipIf(prometheus_client is None, "prometheus_client not installed")
class EntriesGaugeTest(unittest.TestCase):
    def test_gauge_samples_the_entry_count_at_scrape_time(self):
        from encoding_library.observability import metrics

        registry = prometheus_client.CollectorRegistry()
        real_gauge = prometheus_client.Gauge
        with patch.object(prometheus_client, "Gauge",
                          lambda name, doc: real_gauge(name, doc, registry=registry)):
            emitter = metrics._PrometheusEmitter()
            cache = SecretsCache()
            emitter.register_gauge(secrets_cache.METRIC_ENTRIES, cache.entry_count)
            cache.get_or_decrypt("ct-1", lambda: b"sk-one")
            cache.get_or_decrypt("ct-2", lambda: b"sk-two")

            scraped = prometheus_client.generate_latest(registry).decode()

        self.assertIn("secrets_cache_entries 2.0", scraped)
        self.assertNotIn("sk-one", scraped)
        self.assertNotIn("ct-1", scraped)


if __name__ == "__main__":
    unittest.main()
