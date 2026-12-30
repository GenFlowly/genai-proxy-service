"""What the deletions of hosts/cloud/routes/vector_deletions.py rely on a vector store for, held by the stand-in their
tests use (tests/fake_zilliz.py) and by a real Milvus alike: every test here runs on both. A difference between
the two is a failure here, not a fault that the other tests can't see. For the real one see tests/real_milvus.py."""
import contextlib
import functools
import io
import itertools
import time
import unittest
import uuid
from types import SimpleNamespace
from unittest import mock

from encoding_library.utils.vector_db import TenantGuardedClient, TenantIsolationError, customer_filter
from ports.cloud import vectors as cloud_vectors
from routes import vector_deletions as deletions
from tests import real_milvus
from tests.fake_zilliz import FakeMilvus, MilvusError, partition_of
from tests.service_auth_support import signed_call

MEMORIES, INSTRUCTIONS = "memory_voyage_4_large", "instructions_voyage_4_large"
ME = "CU1"
NEIGHBOUR = next(c for c in (f"CU{n}" for n in range(2, 1000)) if partition_of(c) == partition_of(ME))
STRANGER = next(c for c in (f"CU{n}" for n in range(2, 1000)) if partition_of(c) != partition_of(ME))
EVERYONE = (ME, NEIGHBOUR, STRANGER)


def memory(row_id: str, customer: str = ME, item: str = "") -> dict:
    return {"id": row_id, "customer_id": customer, "vector": [1.0, 0.0], "memory_key": item or row_id}


def instruction(row_id: str, customer: str = ME, instruction_key: str = "", **more) -> dict:
    return {"id": row_id, "customer_id": customer, "vector": [1.0, 0.0], "instruction_key": instruction_key, **more}


class _Contract:
    """The tests, for a class that has `connect`: a client on a server without collections."""

    # What the client raises for a request the server refuses.
    refusal: type

    def setUp(self):
        self.client = self.connect()

    def collection(self, name: str = MEMORIES, key: str = "memory_key") -> None:
        """The fields the deletions name, as the shared collections have them."""
        try:
            from pymilvus import DataType
        except ImportError:
            DataType = SimpleNamespace(VARCHAR="VARCHAR", FLOAT_VECTOR="FLOAT_VECTOR")
        schema = self.client.create_schema(auto_id=False, enable_dynamic_field=True, description="")
        schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=256, is_primary=True)
        schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=2)
        schema.add_field(field_name=key, datatype=DataType.VARCHAR, max_length=256)
        schema.add_field(field_name="customer_id", datatype=DataType.VARCHAR, max_length=100, is_partition_key=True)
        index = self.client.prepare_index_params()
        index.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
        self.client.create_collection(collection_name=name, schema=schema, index_params=index)

    def put(self, *rows: dict, into: str = MEMORIES) -> None:
        self.client.insert(collection_name=into, data=list(rows))

    def ids(self, customer: str = ME, name: str = MEMORIES, condition: str = None) -> list[str]:
        found = self.client.query(collection_name=name, filter=customer_filter(customer, condition), output_fields=["id"],
                                  consistency_level="Strong")
        return sorted(row["id"] for row in found)

    def delete(self, route, body, client=None) -> dict:
        with mock.patch.object(deletions, "get_milvus_clients_for_delete", return_value=[client or self.client]):
            return signed_call(route, body)["deleted"]

    def delete_memory(self, key: str, customer: str = ME, client=None) -> dict:
        return self.delete(deletions.delete_memory_vectors, deletions.DeleteMemoryVectorsRequest(customer_id=customer, memory_key=key), client)

    def test_a_missing_collection_is_told_as_missing(self):
        self.assertEqual(self.client.list_collections(), [])
        with self.assertRaises(self.refusal):
            self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME))
        self.assertEqual(self.delete_memory("a"), {})

    def test_an_item_goes_with_all_its_rows_and_nobody_elses(self):
        self.collection()
        for customer in EVERYONE:
            self.put(*(memory(f"{customer}:{item}_{n}", customer, item) for item in ("a", "b") for n in (0, 1)))
        self.assertEqual(self.delete_memory("a"), {MEMORIES: 2})
        self.assertEqual(self.ids(), [f"{ME}:b_0", f"{ME}:b_1"])
        self.assertEqual([len(self.ids(customer)) for customer in EVERYONE], [2, 4, 4])
        self.assertEqual(self.delete_memory("none"), {MEMORIES: 0})

    def test_a_delete_sees_the_write_before_it(self):
        self.collection()
        for _ in range(5):
            self.put(memory("a"))
            self.assertEqual(self.delete_memory("a"), {MEMORIES: 1})
            self.assertEqual(self.ids(), [])

    def test_a_key_is_found_as_it_is_whatever_it_holds(self):
        self.collection()
        keys = ['quo"te', "back\\slash", "back\\\\slash", 'both\\"', "per%cent", "under_score", "it's", "(paren)] and", "naïve 日本", "end\\"]
        self.put(*(memory(str(n), item=key) for n, key in enumerate(keys)))
        for n, key in enumerate(keys):
            with self.subTest(key=key):
                self.assertEqual(self.delete_memory(key), {MEMORIES: 1})
                self.assertNotIn(str(n), self.ids())
        self.assertEqual(self.ids(), [])

    def test_instructions_and_parts_in_one_collection_are_told_apart(self):
        """A condition on a field the row does not have is never met, not even a negated one."""
        self.collection(INSTRUCTIONS, "instruction_key")

        def fill():
            self.client.delete(collection_name=INSTRUCTIONS, filter=customer_filter(ME))
            self.put(instruction("an instruction", instruction_key="X"), instruction("a part", part_key="X"), into=INSTRUCTIONS)

        fill()
        for condition, found in (('part_key == "X"', ["a part"]), ('part_key != "Y"', ["a part"]), ('no_such_field != "x"', []),
                                 (cloud_vectors.rows_of("instructions", "parts"), ["a part"]),
                                 (cloud_vectors.rows_of("instructions", "instructions"), ["an instruction"])):
            with self.subTest(condition=condition):
                self.assertEqual(self.ids(name=INSTRUCTIONS, condition=condition), found)
        self.delete(deletions.delete_part_vectors, deletions.DeletePartVectorsRequest(customer_id=ME, part_key="X"))
        self.assertEqual(self.ids(name=INSTRUCTIONS), ["an instruction"])
        for data_type, left in (("parts", ["an instruction"]), ("instructions", ["a part"]), (None, [])):
            with self.subTest(data_type=data_type):
                fill()
                self.delete(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME, data_type=data_type))
                self.assertEqual(self.ids(name=INSTRUCTIONS), left)

    # What a route is asked to delete, and the item of `by_size` it deletes with that.
    ROUTES = {
        "conversation": (deletions.delete_conversation_vectors, deletions.DeleteConversationVectorsRequest, "conversation_key", "talk"),
        "memory": (deletions.delete_memory_vectors, deletions.DeleteMemoryVectorsRequest, "memory_key", "X"),
        "instruction": (deletions.delete_instruction_vectors, deletions.DeleteInstructionVectorsRequest, "instruction_key", "X"),
        "part": (deletions.delete_part_vectors, deletions.DeletePartVectorsRequest, "part_key", "X"),
    }
    DATA_TYPES = {"conversation": "conversation", "memory": "memory", "instruction": "instructions", "part": "parts"}

    def by_size(self):
        """An item of each kind under one key, of two models of one size and one of another, for two customers."""
        from encoding_library.adapters.zilliz import ZillizVectors
        from encoding_library.core.registry import ModelSpec
        from encoding_library.core.types import VectorRow

        vectors = ZillizVectors(lambda _: self.client, consistency_level="Strong")
        for name, dims in (("one", 4), ("two", 4), ("wide", 6)):
            spec = ModelSpec(id=f"test/{name}", vendor="test", name=name, dims=dims, max_tokens=512)
            for customer, kind in itertools.product((ME, NEIGHBOUR), self.ROUTES):
                vectors.upsert(customer, kind, spec, [VectorRow("X", 0, [1.0] * dims, 1, "t", parent="talk" if kind == "conversation" else None)])

    def kinds(self, customer: str = ME) -> list[str]:
        """The kind of each entry the customer has in the collections by size."""
        return sorted(row["kind"] for name in ("rag_vectors_4", "rag_vectors_6") for row in self.client.query(
            collection_name=name, filter=customer_filter(customer), output_fields=["kind"], consistency_level="Strong"))

    def test_a_deletion_reaches_the_collections_by_size_and_there_what_it_names_only(self):
        self.by_size()
        everything = self.kinds()
        self.assertEqual(everything, sorted(3 * list(self.ROUTES)))
        for kind, (route, body, field, key) in self.ROUTES.items():
            others = [one for one in everything if one != kind]
            with self.subTest(kind=kind):
                self.by_size()
                self.assertEqual(self.delete(route, body(customer_id=ME, **{field: "none"})), {"rag_vectors_4": 0, "rag_vectors_6": 0})
                self.assertEqual(self.delete(route, body(customer_id=ME, **{field: key})), {"rag_vectors_4": 2, "rag_vectors_6": 1})
                self.assertEqual(self.kinds(), others)
                self.by_size()
                self.delete(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME, data_type=self.DATA_TYPES[kind]))
                self.assertEqual(self.kinds(), others)
        self.by_size()
        for data_type, left in (("notes", everything), (None, [])):
            self.delete(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME, data_type=data_type))
            self.assertEqual(self.kinds(), left)
        self.assertEqual(self.kinds(NEIGHBOUR), everything)

    def test_rows_that_are_copied_from_go_before_the_ones_they_are_copied_to(self):
        self.collection()
        self.by_size()
        asked = []
        client = mock.Mock(wraps=self.client)
        client.delete.side_effect = lambda **how: asked.append(how["collection_name"]) or self.client.delete(**how)
        client.list_collections.side_effect = lambda: sorted(self.client.list_collections(), reverse=True)
        self.delete_memory("X", client=client)
        self.delete(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME), client)
        self.assertEqual(asked, 2 * [MEMORIES, "rag_vectors_6", "rag_vectors_4"])

    def test_a_collection_of_the_customers_own_with_such_a_name_is_left_alone(self):
        self.collection("rag_vectors_2")
        self.put(memory("a"), into="rag_vectors_2")
        self.assertEqual(self.delete_memory("a"), {})
        self.assertEqual(self.delete(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME)), {})
        self.assertEqual(self.ids(name="rag_vectors_2"), ["a"])

    def test_a_platform_cluster_takes_the_filters_with_their_scope_only(self):
        self.collection()
        self.put(memory("a"), memory("b", STRANGER))
        guarded = TenantGuardedClient(self.client, ME, "SAKcluster000001")
        for unscoped in ('memory_key == "b"', customer_filter(STRANGER)):
            with self.assertRaises(TenantIsolationError):
                guarded.delete(collection_name=MEMORIES, filter=unscoped)
        self.assertEqual(self.delete_memory("a", client=guarded), {MEMORIES: 1})
        self.assertEqual((self.ids(), self.ids(STRANGER)), ([], ["b"]))

    def test_a_filter_that_cannot_be_read_is_refused(self):
        self.collection()
        self.put(memory("a"))
        for broken in ('customer_id == "CU1" and (', 'customer_id == "CU1', "customer_id CU1"):
            with self.subTest(broken=broken), self.assertRaises((self.refusal, AssertionError)):
                self.client.delete(collection_name=MEMORIES, filter=broken)
        self.assertEqual(self.ids(), ["a"])


class StandInTest(_Contract, unittest.TestCase):
    refusal = MilvusError

    def connect(self):
        return FakeMilvus(doubles=True)


class RealMilvusTest(_Contract, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from pymilvus.exceptions import MilvusException

        cls.refusal = MilvusException
        cls.uri = real_milvus.uri()
        cls.gone, cls.until = None, time.monotonic() + real_milvus.TESTS_SECONDS

    def connect(self):
        """In a database of the test's own, so that a server someone else uses keeps what it has."""
        from pymilvus import MilvusClient

        if self.gone:
            self.fail(f"Milvus doesn't answer any more: {self.gone}")
        if time.monotonic() > self.until:
            self.fail(f"The tests before this one took more than {real_milvus.TESTS_SECONDS}s")
        database = f"contract_{uuid.uuid4().hex}"
        try:
            server = MilvusClient(uri=self.uri, timeout=real_milvus.CALL_SECONDS)
            self.addCleanup(server.close)
            server.create_database(database, timeout=real_milvus.CALL_SECONDS)
        except self.refusal as error:
            type(self).gone = error
            raise
        self.addCleanup(server.drop_database, database, timeout=real_milvus.CALL_SECONDS)
        client = MilvusClient(uri=self.uri, db_name=database, timeout=real_milvus.CALL_SECONDS)
        self.addCleanup(client.close)
        # A call without a limit of its own is repeated for minutes when the server is gone.
        for call in ("list_collections", "has_collection", "describe_collection", "create_collection", "drop_collection",
                     "insert", "delete", "query", "search"):
            setattr(client, call, functools.partial(getattr(client, call), timeout=real_milvus.CALL_SECONDS))
        self.addCleanup(lambda: [client.drop_collection(name) for name in client.list_collections()])
        return client


class ServerTest(unittest.TestCase):
    """Whether the real one is asked for, skipped or required."""

    def setUp(self):
        environment = mock.patch.dict("os.environ")
        environment.start()
        self.addCleanup(environment.stop)
        for name in ("CI", real_milvus.REQUIRED_ENV, real_milvus.URI_ENV):
            real_milvus.os.environ.pop(name, None)

    def test_without_docker_the_real_tests_are_skipped_with_the_reason_and_where_they_are_required_they_fail(self):
        with mock.patch.object(real_milvus, "_missing", return_value="Docker doesn't answer"):
            with self.assertRaisesRegex(unittest.SkipTest, "Docker doesn't answer.*" + real_milvus.URI_ENV):
                real_milvus.uri()
            real_milvus.os.environ[real_milvus.REQUIRED_ENV] = "true"
            for ci in ("true", "false"):
                real_milvus.os.environ["CI"] = ci
                with self.assertRaisesRegex(RuntimeError, "Docker doesn't answer.*have to run"):
                    real_milvus.uri()

    def test_a_ci_job_that_does_not_require_the_real_tests_never_asks_docker_or_a_registry(self):
        real_milvus.os.environ["CI"] = "true"
        with mock.patch.object(real_milvus.subprocess, "run") as run, \
                self.assertRaisesRegex(unittest.SkipTest, real_milvus.REQUIRED_ENV):
            real_milvus.uri()
        run.assert_not_called()

    def test_what_is_missing_is_told_and_no_wait_for_it_is_without_an_end(self):
        def docker(**answers):
            def run(command, timeout, **_):
                answer = answers.get(command[1], "")
                if answer is None:
                    raise real_milvus.subprocess.TimeoutExpired(command, timeout)
                return mock.Mock(returncode=1 if answer else 0, stderr=answer, stdout="")
            return mock.patch.object(real_milvus.subprocess, "run", side_effect=run)

        missing = real_milvus._missing.__wrapped__
        with mock.patch.object(real_milvus.shutil, "which", return_value=None):
            self.assertEqual(missing(), "Docker isn't installed")
        with mock.patch.object(real_milvus.shutil, "which", return_value="docker"):
            for answers, told in (({"info": "no daemon"}, "Docker doesn't answer (docker info failed: no daemon)"),
                                  ({"info": None}, "Docker doesn't answer (docker info took more than 30s)"),
                                  ({"image": "none", "pull": "toomanyrequests"}, f"The image {real_milvus.IMAGE} can't be had (docker pull failed: toomanyrequests)"),
                                  ({"image": "none", "pull": None}, f"The image {real_milvus.IMAGE} can't be had (docker pull took more than {real_milvus.PULL_SECONDS}s)"),
                                  ({"image": "none"}, ""), ({"pull": "not asked for an image that is there"}, "")):
                with self.subTest(answers=answers), docker(**answers):
                    self.assertEqual(missing(), told)

    def test_a_server_that_ended_too_early_is_told_with_its_log_and_is_removed(self):
        for running, told in (("true", ""), ("false", "Milvus ended before the tests did.*lease lost")):
            calls = []

            def run(command, **_):
                calls.append(command[1])
                return mock.Mock(returncode=0, stdout=running if command[1] == "inspect" else "lease lost", stderr="")
            with self.subTest(running=running), mock.patch.object(real_milvus.subprocess, "run", side_effect=run), \
                    contextlib.redirect_stderr(io.StringIO()) as printed:
                real_milvus._remove("c1")
                self.assertRegex(printed.getvalue().replace("\n", " "), f"^{told}")
                self.assertEqual(bool(printed.getvalue()), bool(told))
                self.assertEqual(calls[-1], "rm")

    def test_a_server_that_is_named_is_the_one_used(self):
        real_milvus.os.environ[real_milvus.URI_ENV] = "http://127.0.0.1:1"
        with mock.patch.object(real_milvus, "_container", side_effect=AssertionError("started one")):
            self.assertEqual(real_milvus.uri(), "http://127.0.0.1:1")


if __name__ == "__main__":
    unittest.main()
