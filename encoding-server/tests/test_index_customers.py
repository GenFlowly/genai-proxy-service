import os
import unittest
from unittest import mock

from tests.index_env import needs_index_packages

CUSTOMER = "CU-1"


@needs_index_packages
class CustomerCase(unittest.TestCase):
    def setUp(self):
        from services import index_customers

        self.module = index_customers
        self.stored, self.keys, self.reads = {}, {"voyage": "v-key", "openai": "o-key"}, []
        self.held = False
        client = mock.Mock()
        client.get_item.side_effect = self.read
        for name, value in (("dynamodb", lambda: client), ("get_customer_embedding_key", self.key),
                            ("get_zilliz_credentials", lambda _: ("https://cluster.example.com", "token"))):
            patch = mock.patch.object(index_customers, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.dict(os.environ)
        patch.start()
        self.addCleanup(patch.stop)
        os.environ.pop("EMBEDDING_DEFAULT_MODELS", None)

    def read(self, **given):
        self.reads.append(given)
        if isinstance(self.stored, Exception):
            raise self.stored
        return {"Item": self.stored} if self.stored else {}

    def key(self, customer_id, vendor, *, for_deletion=False):
        self.assertEqual(CUSTOMER, customer_id)
        if isinstance(self.keys, Exception):
            raise self.keys
        return self.keys.get(vendor) if for_deletion or not self.held else None

    def chosen(self, **models):
        self.stored = {name: {"S": model} for name, model in models.items()}


class ConsentTest(CustomerCase):
    def test_only_a_stored_yes_is_a_yes(self):
        for stored, answer in (({"indexChats": {"BOOL": True}}, True), ({"indexChats": {"BOOL": False}}, False),
                               ({"indexChats": {"NULL": True}}, False), ({"theme": {"S": "dark"}}, False), ({}, False)):
            with self.subTest(stored=stored):
                self.stored = stored
                self.assertIs(answer, self.module.may_embed(CUSTOMER, "conversation"))
        self.assertTrue(all(read["ConsistentRead"] and read["Key"] == {"customerId": {"S": CUSTOMER}} for read in self.reads))

    def test_what_cannot_be_read_raises(self):
        for stored in ({"indexChats": {"S": "true"}}, {"indexChats": {"N": "1"}}, OSError("down")):
            with self.subTest(stored=stored), self.assertRaises((self.module.SettingUnreadable, OSError)):
                self.stored = stored
                self.module.may_embed(CUSTOMER, "conversation")

    def test_the_setting_is_about_chats_only(self):
        self.stored = {"indexChats": {"BOOL": False}}
        for kind in ("memory", "instruction", "part"):
            self.assertTrue(self.module.may_embed(CUSTOMER, kind))


class TargetTest(CustomerCase):
    """The proxy's rule (AccountEmbeddingModelService, EmbeddingConstants)."""

    def target(self):
        target = self.module.target(CUSTOMER)
        return target and (target.model_id, target.key)

    def test_the_chosen_model_with_its_vendors_key(self):
        self.chosen(embeddingModel="text-embedding-3-large")
        self.assertEqual(("openai/text-embedding-3-large", "o-key"), self.target())
        self.chosen(embeddingModel="voyage-4", embeddingModelConversations="text-embedding-3-small")
        self.assertEqual(("openai/text-embedding-3-small", "o-key"), self.target())
        self.chosen(embeddingModelNotes="voyage-4", embeddingModel=" ")
        self.assertEqual(("voyage/voyage-4", "v-key"), self.target())

    def test_without_its_key_the_default_of_a_vendor_there_is_a_key_for(self):
        self.keys = {"openai": "o-key"}
        self.chosen(embeddingModel="voyage-4")
        self.assertEqual(("openai/text-embedding-3-small", "o-key"), self.target())

    def test_without_a_choice_voyage_goes_first(self):
        self.assertEqual(("voyage/voyage-4-large", "v-key"), self.target())
        self.chosen(embeddingModel="gemini-embedding")
        self.assertEqual(("voyage/voyage-4-large", "v-key"), self.target())

    def test_the_defaults_are_configuration(self):
        os.environ["EMBEDDING_DEFAULT_MODELS"] = "voyage=voyage-4, openai = text-embedding-3-large"
        self.assertEqual(("voyage/voyage-4", "v-key"), self.target())
        self.keys = {"openai": "o-key"}
        self.assertEqual(("openai/text-embedding-3-large", "o-key"), self.target())

    def test_no_key_or_no_cluster_is_no_target(self):
        self.keys = {}
        self.assertIsNone(self.target())
        self.keys = {"voyage": "v-key"}
        missing = self.module.VectorDBNotConfigured(CUSTOMER)
        with mock.patch.object(self.module, "get_zilliz_credentials", side_effect=missing):
            self.assertIsNone(self.target())

    def test_a_save_goes_on_without_a_key_that_cannot_be_read(self):
        self.assertEqual("v-key", self.module.target_to_save(CUSTOMER).key)
        self.keys = OSError("down")
        target = self.module.target_to_save(CUSTOMER)
        self.assertEqual(("voyage/voyage-4-large", None), (target.model_id, target.key))

    def stored_targets(self):
        targets, failure = self.module.stored_targets(CUSTOMER)
        return [(target.model_id, target.key) for target in targets], failure

    def test_there_is_a_target_for_every_stored_key_whatever_is_used_now(self):
        voyage, openai = ("voyage/voyage-4-large", "v-key"), ("openai/text-embedding-3-small", "o-key")
        self.assertEqual(([voyage, openai], None), self.stored_targets())
        self.chosen(embeddingModel="text-embedding-3-large")
        self.assertEqual(([voyage, openai], None), self.stored_targets())
        self.keys = {"openai": "o-key"}
        self.assertEqual(([openai], None), self.stored_targets())
        self.keys = {}
        self.assertEqual(([], None), self.stored_targets())

    def test_the_keys_of_a_deleted_account_are_for_its_deletion_alone(self):
        self.held = True
        self.assertIsNone(self.target())
        self.assertIsNone(self.module.target_to_save(CUSTOMER))
        targets, failure = self.stored_targets()
        self.assertEqual(["v-key", "o-key"], [key for _, key in targets])
        self.assertIsNone(failure)

    def test_a_stored_key_that_cannot_be_read_is_told_and_keeps_no_other_back(self):
        def key(customer_id, vendor, **_):
            if vendor == "voyage":
                raise OSError("down")
            return "o-key"

        with mock.patch.object(self.module, "get_customer_embedding_key", key):
            targets, failure = self.stored_targets()
        self.assertEqual([("openai/text-embedding-3-small", "o-key")], targets)
        self.assertIsInstance(failure, OSError)

    def test_a_failure_is_no_answer_and_is_named_by_its_class(self):
        for failing in ("stored", "keys"):
            with self.subTest(failing=failing):
                setattr(self, failing, OSError("the key of CU-1"))
                with self.assertRaises(self.module.TargetUnreadable) as raised:
                    self.target()
                self.assertEqual(("OSError", "voyage/voyage-4-large"), (str(raised.exception), raised.exception.model_id))
                self.assertIsNone(raised.exception.__cause__)
                self.assertFalse(raised.exception.for_good)


class VectorsTest(CustomerCase):
    """Customers have a cluster of their own, one of the platform's from before, both or none."""
    BOTH = {"endpoint": {"S": "sealed"}, "platformClusterId": {"S": "platform-1"}}

    def setUp(self):
        super().setUp()
        from encoding_library.adapters.zilliz import ZillizVectors

        self.reached, self.away = [], {}
        for target, name, value in (
                (self.module.vector_db, "_own_client",
                 lambda customer_id, endpoint, token, record_usage: self.connect("own", customer_id)),
                (self.module.platform_vector_db, "deletable_cluster", lambda customer_id, cluster: cluster),
                (self.module.vector_db, "_platform_client",
                 lambda customer_id, cluster, record_usage: self.connect(cluster, customer_id)),
                (ZillizVectors, "delete", lambda vectors, partition, kind=None, **which: self.ask(vectors, which, 2)),
                (ZillizVectors, "keys", lambda vectors, partition, kind, **which: self.ask(vectors, which, {
                    f"{vectors._requests.client_for(partition)}-item": None}))):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def connect(self, cluster, customer_id):
        self.assertEqual(CUSTOMER, customer_id)
        if (cluster, "connect") in self.away:
            raise self.away[cluster, "connect"]
        return cluster

    def ask(self, vectors, which, answer):
        cluster = vectors._requests.client_for(CUSTOMER)
        self.reached.append((cluster, which))
        if (cluster, "ask") in self.away:
            raise self.away[cluster, "ask"]
        return answer

    def delete(self):
        return self.module.CustomerVectors(10.0).delete(CUSTOMER, "memory", keys=["n"])

    def test_every_cluster_on_the_row_is_cleared_the_platforms_first(self):
        which = {"keys": ["n"]}
        for stored, reached in ((self.BOTH, ["platform-1", "own"]), ({"endpoint": {"S": "e"}}, ["own"]),
                                ({"platformClusterId": {"S": "platform-1"}}, ["platform-1"]), ({"vendor": {"S": "ZILLIZ"}}, []), ({}, [])):
            with self.subTest(stored=stored):
                self.stored, self.reached = stored, []
                self.assertEqual(2 * len(reached), self.delete())
                self.assertEqual([(cluster, which) for cluster in reached], self.reached)
                self.assertEqual({f"{cluster}-item" for cluster in reached},
                                 set(self.module.CustomerVectors(10.0).keys(CUSTOMER, "memory")))
        self.assertTrue(all(read["ConsistentRead"] and read["Key"] == {"customerId": {"S": CUSTOMER}} for read in self.reads))

    def test_rows_of_an_earlier_text_go_from_the_customers_own_cluster_and_from_no_shared_one(self):
        from conformance.fake_milvus import FakeMilvus
        from encoding_library.adapters.dynamo_registry import hosted_spec
        from encoding_library.core.index.vectors import CurrentText
        from encoding_library.core.types import VectorRow

        cluster, now, before = FakeMilvus(), hosted_spec("voyage/voyage-4"), hosted_spec("openai/text-embedding-3-small")
        self.stored = self.BOTH
        platform = mock.Mock(side_effect=AssertionError("the platform's cluster"))
        with mock.patch.object(self.module.vector_db, "_own_client", lambda *_, **__: cluster), \
                mock.patch.object(self.module.vector_db, "_platform_client", platform):
            vectors = self.module.CustomerVectors(10.0)
            for spec in (now, before):
                vectors.upsert(CUSTOMER, "memory", spec, [VectorRow("n", 0, [1.0] * spec.dims, 1, "before")])
            self.assertEqual(1, vectors.delete_outdated(
                CUSTOMER, "memory", {"n": CurrentText(2, ["now"])}, besides=now, sure=lambda: True))
            self.assertEqual((1, 0), (vectors.count(CUSTOMER, now), vectors.count(CUSTOMER, before)))

    def test_one_that_is_away_keeps_no_other_from_being_cleared_and_then_raises(self):
        for away, other in (("own", "platform-1"), ("platform-1", "own")):
            for step in ("connect", "ask"):
                with self.subTest(away=away, step=step):
                    self.stored, self.reached, self.away = self.BOTH, [], {(away, step): OSError(away)}
                    failure = {"own": self.module.ClusterFailed,
                               "platform-1": self.module.platform_vector_db.PlatformClusterUnavailable}[away]
                    with self.assertRaisesRegex(failure, "^OSError$"):
                        self.delete()
                    self.assertIn((other, {"keys": ["n"]}), self.reached)
                    with self.assertRaisesRegex(failure, "^OSError$"):
                        self.module.CustomerVectors(10.0).keys(CUSTOMER, "memory")

    def test_a_connection_that_is_not_whole_is_not_an_empty_cluster(self):
        missing = self.module.VectorDBNotConfigured(CUSTOMER)
        for stored, reached in ((self.BOTH, ["platform-1"]), ({"endpoint": {"S": "e"}}, [])):
            with self.subTest(stored=stored), \
                    mock.patch.object(self.module, "get_zilliz_credentials", side_effect=missing):
                self.stored, self.reached = stored, []
                with self.assertRaises(self.module.ClusterFailed) as raised:
                    self.delete()
                self.assertEqual("vector_db_unusable", str(raised.exception))
                self.assertEqual(reached, [cluster for cluster, _ in self.reached])

    def test_a_row_that_cannot_be_read_raises(self):
        self.stored = OSError("down")
        self.assertRaises(OSError, self.delete)


class OwnClusterTest(CustomerCase):
    """With pay-as-you-go on, and a platform cluster that the customer is or was assigned to."""
    PLATFORM = "SAKfree00000001"

    def setUp(self):
        super().setUp()
        from encoding_library.utils import paygo

        platform, vector_db = self.module.platform_vector_db, self.module.vector_db
        self.connected, self.row = [], {"customerId": CUSTOMER, "endpoint": "e", "token": "t", "platformClusterId": self.PLATFORM}
        table = mock.Mock()
        table.get_item.side_effect = self.config
        for target, name, value in (
                (self.module, "get_zilliz_credentials", vector_db.get_zilliz_credentials),
                (paygo, "PAYGO_ENABLED", True), (paygo, "account_of", lambda _: mock.Mock(platform_tier="free")),
                (platform, "cluster_target", lambda cluster, customer_id="": mock.Mock(endpoint="https://platform", token="p")),
                (vector_db, "vector_db_table", table), (vector_db, "kms_decrypt", lambda cipher, client=None: f"https://own-{cipher}"),
                (self.module.vector_db_endpoints, "check_endpoint", self.checked), (vector_db, "_cached_milvus_client", self.open)):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        platform.clear_cache()
        self.addCleanup(platform.clear_cache)
        self.checks = []

    def checked(self, endpoint):
        self.checks.append(endpoint)

    def config(self, Key, **_):
        self.assertEqual({"customerId": CUSTOMER}, Key)
        row, self.row = self.row, self.after(self.row)
        return {"Item": row}

    after = staticmethod(lambda row: row)

    def open(self, endpoint, token):
        self.connected.append(endpoint)
        return mock.Mock()

    def client(self):
        return self.module.CustomerVectors(10.0)._requests.client_for(CUSTOMER)

    def test_a_cached_assignment_is_not_the_customers_own_cluster(self):
        self.module.platform_vector_db._assignments.put(CUSTOMER, self.PLATFORM)
        self.assertFalse(self.module.vector_db.is_platform_client(self.client()))
        self.assertEqual((["https://own-e:443"], ["https://own-e"]), (self.connected, self.checks))

    def test_nor_is_the_platforms_when_the_connection_goes_after_it_was_read(self):
        self.after = lambda row: {name: value for name, value in row.items() if name not in ("endpoint", "token")}
        self.assertFalse(self.module.vector_db.is_platform_client(self.client()))
        self.assertEqual(["https://own-e:443"], self.connected)

    def test_without_a_connection_there_is_none_whatever_is_assigned_or_cached(self):
        del self.row["endpoint"], self.row["token"]
        for cached in (False, True):
            with self.subTest(cached=cached):
                if cached:
                    self.module.platform_vector_db._assignments.put(CUSTOMER, self.PLATFORM)
                self.assertRaises(self.module.VectorDBNotConfigured, self.client)
        self.assertEqual([], self.connected)


class UsageTest(CustomerCase):
    def record(self, tokens, rate, vendor="voyage", mode="sync"):
        spec = mock.Mock(vendor=vendor)
        spec.name = "voyage-4-large"
        with mock.patch.object(self.module, "get_embedding_cost_per_mtok", return_value=rate), \
                mock.patch.object(self.module, "record_embedding_usage") as recorded:
            self.module.record_usage(CUSTOMER, spec, tokens, 3, "document", mode)
        return recorded.call_args

    def test_tokens_have_the_models_price(self):
        self.assertEqual(mock.call(CUSTOMER, "VOYAGE", "voyage-4-large", 500_000, 0.06, request_count=3),
                         self.record(500_000, 0.12))

    def test_a_batch_job_has_the_vendors_batch_price(self):
        for vendor, share in (("voyage", 0.67), ("openai", 0.5), ("another", 1.0)):
            with self.subTest(vendor):
                self.assertAlmostEqual(0.12 * share, self.record(1_000_000, 0.12, vendor, "batch").args[4])
        self.assertIsNone(self.record(1_000_000, None, mode="batch").args[4])

    def test_without_a_count_or_a_price_there_is_no_cost(self):
        for tokens, rate in ((None, 0.12), (10, None)):
            self.assertEqual((CUSTOMER, "VOYAGE", "voyage-4-large", tokens, None), self.record(tokens, rate).args)
