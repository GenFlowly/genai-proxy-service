"""Platform vector DB clusters: the tenant guard every platform client
carries (nothing unscoped reaches Milvus), sticky assignment with one
conditional write, and which cluster a read, a write and a delete reach."""
import unittest
from unittest import mock

import pymilvus
from botocore.exceptions import ClientError

from encoding_library.utils import paygo, platform_keys, platform_vector_db, usage_tracking, vector_db
from encoding_library.utils.paygo import CustomerAccount
from encoding_library.utils.platform_keys import KIND_VECTOR_DB, PlatformKeyPool
from encoding_library.utils.vector_db import (
    NoPlatformVectorDB,
    TenantGuardedClient,
    TenantIsolationError,
    VectorDBNotConfigured,
    customer_filter,
    get_milvus_client,
    get_milvus_clients_for_delete,
    is_platform_client,
)

PAYGO_FREE = CustomerAccount(account_class="PAYGO", tier="FREE")
PAYGO_PAID = CustomerAccount(account_class="PAYGO", tier="PAID")
BYOK = CustomerAccount(account_class="BYOK")


class Inner:
    """Stands in for the retrying Milvus client: records what reaches it."""

    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def call(*args, **kwargs):
            self.calls.append((name, args, kwargs))
            return {"delete_count": 0, "insert_count": 1}
        return call


def guarded(customer_id="CU1"):
    inner = Inner()
    return TenantGuardedClient(inner, customer_id, "SAKcluster000001"), inner


class TenantGuardTests(unittest.TestCase):

    def assert_refused(self, call, inner):
        with self.assertRaises(TenantIsolationError):
            call()
        self.assertEqual(inner.calls, [])

    def test_search_query_and_delete_without_a_filter_are_refused(self):
        client, inner = guarded()
        self.assert_refused(lambda: client.search(collection_name="notes_m", data=[[0.1]]), inner)
        self.assert_refused(lambda: client.query(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.delete(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.delete(collection_name="notes_m", filter=""), inner)

    def test_another_customers_filter_is_refused(self):
        client, inner = guarded("CU1")
        other = customer_filter("CU2")
        self.assert_refused(lambda: client.search(collection_name="notes_m", data=[[0.1]], filter=other), inner)
        self.assert_refused(lambda: client.query(collection_name="notes_m", filter=other), inner)
        self.assert_refused(lambda: client.delete(collection_name="notes_m", filter=other), inner)
        self.assert_refused(
            lambda: client.delete(collection_name="notes_m", filter=customer_filter("CU1x")), inner)

    def test_filters_that_widen_past_the_customer_are_refused(self):
        client, inner = guarded("CU1")
        base = customer_filter("CU1")
        for widened in (
            f"{base} or true",
            f"{base} and (note_key == \"a\") or (true)",
            f"{base} and (note_key == \"a\")) or ((true)",
            f"{base} and (note_key == \"a\"",
            f"true or {base}",
            f"{base} and (note_key == \"a\nb\")",
            f"({base}) or true",
        ):
            with self.subTest(widened=widened):
                self.assert_refused(lambda: client.delete(collection_name="notes_m", filter=widened), inner)

    def test_scoped_filters_reach_milvus(self):
        client, inner = guarded("CU1")
        client.search(collection_name="notes_m", data=[[0.1]], filter=customer_filter("CU1"), limit=3)
        client.query(collection_name="notes_m", filter=customer_filter("CU1"), limit=1)
        client.delete(collection_name="notes_m", filter=customer_filter("CU1", 'note_key == "a) or (b"'))
        client.delete(collection_name="notes_m", filter=customer_filter("CU1", 'id in ["x_0", "x_1"]'))
        self.assertEqual([c[0] for c in inner.calls], ["search", "query", "delete", "delete"])
        self.assertEqual(inner.calls[0][2]["filter"], 'customer_id == "CU1"')
        self.assertEqual(inner.calls[0][2]["limit"], 3)

    def test_ids_and_alternative_filter_arguments_are_refused(self):
        client, inner = guarded()
        scoped = customer_filter("CU1")
        self.assert_refused(lambda: client.delete(collection_name="notes_m", filter=scoped, ids=["x"]), inner)
        self.assert_refused(lambda: client.query(collection_name="notes_m", filter=scoped, ids=["x"]), inner)
        self.assert_refused(lambda: client.query(collection_name="notes_m", filter=scoped, expr="true"), inner)
        self.assert_refused(
            lambda: client.search(collection_name="notes_m", data=[[0.1]], filter=scoped, partition_names=["p"]),
            inner)

    def test_operations_outside_the_allow_list_are_refused(self):
        client, inner = guarded()
        self.assert_refused(lambda: client.get(collection_name="notes_m", ids=["x"]), inner)
        self.assert_refused(lambda: client.drop_collection(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.flush(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.hybrid_search(collection_name="notes_m", reqs=[]), inner)
        self.assert_refused(lambda: client.query_iterator(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.rename_collection("notes_m", "x"), inner)

    def test_metadata_calls_pass(self):
        client, inner = guarded()
        client.list_collections()
        client.has_collection("notes_m")
        client.describe_collection("notes_m")
        self.assertEqual([c[0] for c in inner.calls], ["list_collections", "has_collection", "describe_collection"])

    def test_rows_must_belong_to_the_customer(self):
        client, inner = guarded("CU1")
        self.assert_refused(lambda: client.insert(collection_name="notes_m", data=[{"id": "a"}]), inner)
        self.assert_refused(
            lambda: client.insert(collection_name="notes_m", data=[{"id": "a", "customer_id": "CU2"}]), inner)
        self.assert_refused(
            lambda: client.upsert(collection_name="notes_m", data=[
                {"id": "a", "customer_id": "CU1"}, {"id": "b", "customer_id": "CU2"},
            ]), inner)
        self.assert_refused(lambda: client.insert(collection_name="notes_m", data=[]), inner)
        client.insert(collection_name="notes_m", data=[{"id": "a", "customer_id": "CU1"}])
        with self.assertRaises(TenantIsolationError):
            client.upsert(collection_name="notes_m", data={"id": "a", "customer_id": "CU1"})
        self.assertEqual([c[0] for c in inner.calls], ["insert"])

    def test_only_shared_collections_with_the_partition_key_are_created(self):
        from encoding_library.processors.note_processor import NoteProcessor

        schema, index_params = NoteProcessor().get_collection_schema(dim=4)
        bare = pymilvus.MilvusClient.create_schema(auto_id=False)
        bare.add_field(field_name="id", datatype=pymilvus.DataType.VARCHAR, max_length=8, is_primary=True)
        client, inner = guarded()
        self.assert_refused(
            lambda: client.create_collection(collection_name="CU1_notes_m", schema=schema), inner)
        self.assert_refused(lambda: client.create_collection(collection_name="notes_m", schema=bare), inner)
        self.assert_refused(lambda: client.create_collection(collection_name="notes_m"), inner)
        self.assert_refused(lambda: client.create_collection("notes_m", 8), inner)
        client.create_collection(collection_name="notes_m", schema=schema, index_params=index_params)
        self.assertEqual(inner.calls[0][0], "create_collection")

    def test_instruction_key_allow_list_only_on_instruction_searches(self):
        client, inner = guarded()
        keyed = 'instruction_key in ["INS-1", "INS-\\"2"]'
        self.assert_refused(lambda: client.search(collection_name="notes_m", data=[[0.1]], filter=keyed), inner)
        self.assert_refused(lambda: client.delete(collection_name="instructions_m", filter=keyed), inner)
        self.assert_refused(
            lambda: client.search(collection_name="instructions_m", data=[[0.1]],
                                  filter='instruction_key in ["INS-1"] or true'), inner)
        client.search(collection_name="instructions_m", data=[[0.1]], filter=keyed)
        self.assertEqual(len(inner.calls), 1)

    def test_part_key_allow_list_only_on_searches_of_collections_that_hold_parts(self):
        client, inner = guarded()
        keyed = 'part_key in ["PRT-1", "PRT-\\"2"]'
        self.assert_refused(lambda: client.search(collection_name="memory_m", data=[[0.1]], filter=keyed), inner)
        self.assert_refused(
            lambda: client.search(collection_name="parts_m", data=[[0.1]],
                                  filter='instruction_key in ["INS-1"]'), inner)
        for name in ("instructions_m", "parts_m"):
            with self.subTest(collection=name):
                self.assert_refused(lambda: client.query(collection_name=name, filter=keyed), inner)
                self.assert_refused(lambda: client.delete(collection_name=name, filter=keyed), inner)
                self.assert_refused(
                    lambda: client.search(collection_name=name, data=[[0.1]],
                                          filter='part_key in ["PRT-1"] or true'), inner)
                client.search(collection_name=name, data=[[0.1]], filter=keyed)
                self.assertEqual(len(inner.calls), 1)
                inner.calls.clear()

    def test_an_allow_list_of_any_other_field_or_shape_is_refused(self):
        client, inner = guarded()
        for name, keyed in (
            ("instructions_m", 'customer_id in ["CU2"]'),
            ("instructions_m", 'category in ["work"]'),
            ("instructions_m", 'part_key == "PRT-1"'),
            ("instructions_m", 'part_key not in ["PRT-1"]'),
            ("instructions_m", 'part_key in ["PRT-1"] or instruction_key == ""'),
            ("instructions_m", 'instruction_key == ""'),
            ("parts_m", 'instruction_key in ["INS-1"]'),
        ):
            with self.subTest(collection=name, filter=keyed):
                self.assert_refused(lambda: client.search(collection_name=name, data=[[0.1]], filter=keyed), inner)

    def test_an_allow_list_with_an_empty_key_is_refused(self):
        # An empty instruction_key is what every customer's parts have.
        client, inner = guarded()
        for name, keyed in (
            ("instructions_m", 'instruction_key in [""]'),
            ("instructions_m", 'instruction_key in ["INS-1", ""]'),
            ("instructions_m", 'instruction_key in ["", "INS-1"]'),
            ("instructions_m", 'part_key in [""]'),
            ("parts_m", 'part_key in ["PRT-1", ""]'),
        ):
            with self.subTest(collection=name, filter=keyed):
                self.assert_refused(lambda: client.search(collection_name=name, data=[[0.1]], filter=keyed), inner)

    def test_another_customers_parts_are_out_of_reach_by_their_mark(self):
        client, inner = guarded("CU1")
        for scope in ('instruction_key == ""', 'instruction_key == "" and (part_key == "PRT-1")'):
            for call in (client.query, client.delete):
                self.assert_refused(lambda: call(collection_name="instructions_m", filter=scope), inner)
            self.assert_refused(lambda: client.search(collection_name="instructions_m", data=[[0.1]], filter=scope), inner)

    def test_the_guard_needs_a_generated_customer_id(self):
        for bad in ("", "CU1\" or \"", "a" * 65):
            with self.subTest(bad=bad), self.assertRaises(TenantIsolationError):
                TenantGuardedClient(Inner(), bad, "SAKcluster000001")


def cluster_row(key_id, tier="FREE", status="ACTIVE", assigned=0, rows=0):
    return {
        "keyId": {"S": key_id}, "kind": {"S": KIND_VECTOR_DB}, "aiVendor": {"S": "zilliz"},
        "tier": {"S": tier}, "status": {"S": status}, "encryptedKey": {"S": f"tok-{key_id}"},
        "encryptedEndpoint": {"S": f"ep-{key_id}"}, "assignedCustomers": {"N": str(assigned)},
        "rowCount": {"N": str(rows)},
    }


class FakeDynamo:
    """The low-level client: kindIndex queries from `rows`, the assignment
    transaction (failing as `cancel` says), consistent reads of the winner."""

    def __init__(self, rows, cancel=None, winner=None):
        self.rows = rows
        self.cancel = list(cancel or [])
        self.winner = winner
        self.transactions = []
        self.gets = []

    def query(self, **kwargs):
        kind = kwargs["ExpressionAttributeValues"][":kind"]["S"]
        return {"Items": [r for r in self.rows if r["kind"]["S"] == kind]}

    def transact_write_items(self, TransactItems):
        self.transactions.append(TransactItems)
        if self.cancel:
            reasons = self.cancel.pop(0)
            raise ClientError(
                {"Error": {"Code": "TransactionCanceledException"},
                 "CancellationReasons": [{"Code": code} for code in reasons]},
                "TransactWriteItems",
            )
        return {}

    def get_item(self, **kwargs):
        self.gets.append(kwargs)
        return {"Item": {"platformClusterId": {"S": self.winner}}} if self.winner else {}

    def update_item(self, **kwargs):
        return {}


class FakeMilvusClient:
    def __init__(self, uri, token, timeout, secure):
        self.uri = uri
        self.token = token

    def __getattr__(self, name):
        return lambda *args, **kwargs: {"delete_count": 0}

    def close(self):
        pass


class ResolutionTestBase(unittest.TestCase):
    rows = [cluster_row("SAKfree00000001")]

    def setUp(self):
        self.dynamo = FakeDynamo(self.rows)
        pool = PlatformKeyPool(dynamodb_client=self.dynamo, decrypt=lambda c: f"plain-{c}", background=False)
        self.config = {}
        self.account = PAYGO_FREE
        self.recorded = []
        self.cluster_ops = []
        vector_db._milvus_cache.clear()
        platform_vector_db.clear_cache()
        table = mock.MagicMock()
        table.get_item.side_effect = lambda Key: {"Item": self.config.get(Key["customerId"])} \
            if Key["customerId"] in self.config else {}
        self.table = table
        patches = [
            mock.patch.object(paygo, "PAYGO_ENABLED", True),
            mock.patch.object(platform_keys, "_pool", pool),
            mock.patch.object(paygo, "_client", lambda: self.dynamo),
            mock.patch.object(paygo, "account_of", lambda customer_id: self.account),
            mock.patch.object(vector_db, "vector_db_table", table),
            mock.patch.object(vector_db, "kms_decrypt", lambda cipher, client=None: f"own-{cipher}"),
            mock.patch.object(pymilvus, "MilvusClient", FakeMilvusClient),
            mock.patch.object(vector_db, "_record_vector_db_op", lambda *args: self.recorded.append(args)),
            mock.patch.object(usage_tracking, "record_vector_db_cluster_op",
                              lambda *args: self.cluster_ops.append(args)),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(vector_db._milvus_cache.clear)
        self.addCleanup(platform_vector_db.clear_cache)


class SwitchOffTests(ResolutionTestBase):
    """PAYGO_ENABLED off: no customer is assigned or served a platform
    cluster, with no account read; their own cluster still serves, and an
    assignment made while PAYGO was on still serves deletes."""

    def setUp(self):
        super().setUp()
        self.account_of = mock.Mock(return_value=PAYGO_FREE)
        for patch in (
            mock.patch.object(paygo, "PAYGO_ENABLED", False),
            mock.patch.object(paygo, "account_of", self.account_of),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def test_no_row_is_never_assigned(self):
        with self.assertRaises(VectorDBNotConfigured) as raised:
            get_milvus_client("CU1")
        self.assertNotIsInstance(raised.exception, NoPlatformVectorDB)
        self.assertEqual(self.dynamo.transactions, [])
        self.account_of.assert_not_called()

    def test_an_assignment_or_a_cached_one_never_serves(self):
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKfree00000001"}
        platform_vector_db._assignments.put("CU1", "SAKfree00000001")
        with self.assertRaises(VectorDBNotConfigured):
            get_milvus_client("CU1")
        self.assertIsNone(platform_vector_db.cached_cluster("CU1"))
        self.assertEqual(self.dynamo.transactions, [])
        self.account_of.assert_not_called()

    def test_an_own_cluster_still_serves(self):
        self.config["CU1"] = {"customerId": "CU1", "endpoint": "e", "token": "t"}
        self.assertFalse(is_platform_client(get_milvus_client("CU1")))

    def test_deletes_still_reach_an_assignment(self):
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKfree00000001"}
        clients = get_milvus_clients_for_delete("CU1")
        self.assertEqual([c.platform_cluster_id for c in clients], ["SAKfree00000001"])
        self.assertEqual(self.dynamo.transactions, [])


class ResolutionTests(ResolutionTestBase):

    def test_own_cluster_wins_and_reads_nothing_more(self):
        self.config["CU1"] = {"customerId": "CU1", "endpoint": "e", "token": "t", "platformClusterId": "SAKfree00000001"}
        client = get_milvus_client("CU1")
        self.assertFalse(is_platform_client(client))
        self.assertEqual(client._target.uri, "own-e")
        self.assertEqual(self.dynamo.transactions, [])

    def test_paygo_without_a_row_is_assigned_once_with_a_conditional_write(self):
        client = get_milvus_client("CU1")
        self.assertTrue(is_platform_client(client))
        self.assertEqual(client.platform_cluster_id, "SAKfree00000001")
        self.assertEqual(len(self.dynamo.transactions), 1)
        row_update, cluster_update = (item["Update"] for item in self.dynamo.transactions[0])
        self.assertEqual(row_update["Key"], {"customerId": {"S": "CU1"}})
        self.assertEqual(row_update["ConditionExpression"], "attribute_not_exists(#cluster)")
        self.assertEqual(row_update["ExpressionAttributeNames"]["#cluster"], "platformClusterId")
        self.assertNotIn("endpoint", str(row_update))
        self.assertEqual(cluster_update["Key"], {"keyId": {"S": "SAKfree00000001"}})
        self.assertEqual(cluster_update["UpdateExpression"], "ADD #assigned :one")
        self.assertIn("#status = :active", cluster_update["ConditionExpression"])

        self.table.get_item.reset_mock()
        again = get_milvus_client("CU1")
        self.assertEqual(again.platform_cluster_id, "SAKfree00000001")
        self.table.get_item.assert_not_called()
        self.assertEqual(len(self.dynamo.transactions), 1)

    def test_a_racing_assignment_reads_the_winner_back(self):
        self.dynamo.rows = [cluster_row("SAKfree00000001"), cluster_row("SAKfree00000002", assigned=5)]
        self.dynamo.cancel = [["ConditionalCheckFailed", "None"]]
        self.dynamo.winner = "SAKfree00000002"
        client = get_milvus_client("CU1")
        self.assertEqual(client.platform_cluster_id, "SAKfree00000002")
        self.assertTrue(self.dynamo.gets[0]["ConsistentRead"])

    def test_a_cluster_that_left_active_meanwhile_is_skipped(self):
        self.dynamo.rows = [cluster_row("SAKfree00000001"), cluster_row("SAKfree00000002", assigned=5)]
        self.dynamo.cancel = [["None", "ConditionalCheckFailed"]]
        client = get_milvus_client("CU1")
        self.assertEqual(client.platform_cluster_id, "SAKfree00000002")
        self.assertEqual(len(self.dynamo.transactions), 2)

    def test_a_transaction_conflict_is_tried_again(self):
        self.dynamo.cancel = [["TransactionConflict", "None"], ["None", "TransactionConflict"]]
        with mock.patch.object(platform_vector_db, "_CONFLICT_BACKOFF_SECONDS", 0):
            client = get_milvus_client("CU1")
        self.assertEqual(client.platform_cluster_id, "SAKfree00000001")
        self.assertEqual(len(self.dynamo.transactions), 3)

    def test_fewest_customers_then_fewest_rows_of_the_tier(self):
        self.dynamo.rows = [
            cluster_row("SAKbusy00000001", assigned=9),
            cluster_row("SAKfull00000002", assigned=2, rows=900),
            cluster_row("SAKroom00000003", assigned=2, rows=10),
            cluster_row("SAKpaid00000004", tier="PAID"),
            cluster_row("SAKstby00000005", status="STANDBY"),
        ]
        self.assertEqual(get_milvus_client("CU1").platform_cluster_id, "SAKroom00000003")
        self.account = PAYGO_PAID
        self.assertEqual(get_milvus_client("CU2").platform_cluster_id, "SAKpaid00000004")

    def test_no_cluster_of_the_tier_is_no_platform_vector_db(self):
        self.dynamo.rows = [cluster_row("SAKpaid00000004", tier="PAID")]
        with self.assertRaises(NoPlatformVectorDB) as raised:
            get_milvus_client("CU1")
        self.assertIsInstance(raised.exception, VectorDBNotConfigured)
        self.assertEqual(raised.exception.code, "NO_PLATFORM_KEY")
        self.assertEqual(self.dynamo.transactions, [])

    def test_byok_and_unclassified_customers_are_never_assigned(self):
        for account in (BYOK, CustomerAccount()):
            self.account = account
            with self.subTest(account=account), self.assertRaises(VectorDBNotConfigured):
                get_milvus_client("CU1")
        self.assertEqual(self.dynamo.transactions, [])

    def test_assign_false_never_assigns(self):
        with self.assertRaises(VectorDBNotConfigured):
            get_milvus_client("CU1", assign=False)
        self.assertEqual(self.dynamo.transactions, [])

    def test_an_assigned_standby_cluster_keeps_serving(self):
        self.dynamo.rows = [cluster_row("SAKstby00000005", status="STANDBY")]
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKstby00000005"}
        self.assertEqual(get_milvus_client("CU1").platform_cluster_id, "SAKstby00000005")
        self.assertEqual(self.dynamo.transactions, [])

    def test_a_retired_cluster_is_never_reached(self):
        self.dynamo.rows = [cluster_row("SAKgone00000006", status="RETIRED")]
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKgone00000006"}
        with self.assertRaises(NoPlatformVectorDB):
            get_milvus_client("CU1")

    def test_a_customer_moved_to_byok_keeps_the_assignment_for_deletes_only(self):
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKfree00000001"}
        self.account = BYOK
        with self.assertRaises(VectorDBNotConfigured):
            get_milvus_client("CU1")
        clients = get_milvus_clients_for_delete("CU1")
        self.assertEqual([c.platform_cluster_id for c in clients], ["SAKfree00000001"])

    def test_deletes_reach_both_the_own_and_the_platform_cluster(self):
        self.config["CU1"] = {"customerId": "CU1", "endpoint": "e", "token": "t", "platformClusterId": "SAKfree00000001"}
        platform, own = get_milvus_clients_for_delete("CU1")
        self.assertFalse(is_platform_client(own))
        self.assertTrue(is_platform_client(platform))
        self.assertEqual(self.dynamo.transactions, [])

    def test_a_delete_with_nothing_anywhere_is_not_configured(self):
        with self.assertRaises(VectorDBNotConfigured):
            get_milvus_clients_for_delete("CU1")
        self.assertEqual(self.dynamo.transactions, [])

    def test_a_delete_on_an_unavailable_cluster_fails_instead_of_passing(self):
        self.config["CU1"] = {"customerId": "CU1", "platformClusterId": "SAKmissing0000009"}
        with self.assertRaises(platform_vector_db.PlatformClusterUnavailable) as raised:
            get_milvus_clients_for_delete("CU1")
        self.assertNotIsInstance(raised.exception, VectorDBNotConfigured)

    def test_operations_count_for_the_customer_and_the_cluster(self):
        client = get_milvus_client("CU1")
        client.search(collection_name="notes_m", data=[[0.1]], filter=customer_filter("CU1"))
        self.assertEqual(self.recorded, [("CU1", "search", True)])
        self.assertEqual(self.cluster_ops, [("SAKfree00000001", "search")])

    def test_a_refused_call_reaches_nothing_and_counts_nothing(self):
        client = get_milvus_client("CU1")
        with self.assertRaises(TenantIsolationError):
            client.search(collection_name="notes_m", data=[[0.1]], filter=customer_filter("CU2"))
        self.assertEqual(self.recorded, [])
        self.assertEqual(self.cluster_ops, [])

    def test_the_cluster_credentials_come_from_the_pool_and_never_show(self):
        client = get_milvus_client("CU1")
        self.assertNotIn("plain-", repr(client))
        target = platform_vector_db.cluster_target("SAKfree00000001")
        self.assertEqual(target.endpoint, "plain-ep-SAKfree00000001")
        self.assertNotIn("plain-", repr(target))


class PoolLoadTests(unittest.TestCase):

    def test_vector_db_clusters_decrypt_for_every_status_but_retired(self):
        rows = [cluster_row(f"SAK{status.lower():0<12}", status=status)
                for status in ("ACTIVE", "STANDBY", "RETIRING", "INVALID", "RETIRED")]
        decrypted = []

        def decrypt(cipher):
            decrypted.append(cipher)
            return f"plain-{cipher}"

        pool = PlatformKeyPool(dynamodb_client=FakeDynamo(rows), decrypt=decrypt, background=False)
        entries = pool.entries(KIND_VECTOR_DB)
        retired = next(e for e in entries.values() if e.status == "RETIRED")
        self.assertIsNone(retired.plaintext)
        self.assertIsNone(retired.endpoint)
        served = [e for e in entries.values() if e.status != "RETIRED"]
        self.assertEqual(len(served), 4)
        self.assertTrue(all(e.endpoint and e.plaintext for e in served))
        self.assertEqual(len(decrypted), 8)


if __name__ == "__main__":
    unittest.main()
