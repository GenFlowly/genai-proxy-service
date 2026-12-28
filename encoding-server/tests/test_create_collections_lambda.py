"""POST /create-collections: on a platform cluster the shared collections are
every tenant's, so only a registry model may define one, at the registry's
dimension; a customer's own cluster keeps the request's choices."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from encoding_library.utils.vector_db import TenantGuardedClient, ensure_collection  # noqa: E402

from handlers import create_collections_lambda  # noqa: E402

CUSTOMER = "CU1A2B3C"


def event(body):
    return {
        "requestContext": {"authorizer": {"jwt": {"claims": {"sub": "auth0|u1"}}}},
        "body": json.dumps(body),
    }


def kind_of(collection_name):
    return collection_name.split("_voyage")[0]


class CreateCollectionsTestCase(unittest.TestCase):

    def setUp(self):
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, CUSTOMER, None)
        self.schema_dims = []

        def schema(processor_self, dim, description=None):
            self.schema_dims.append((dim, json.loads(description)["dim"]))
            return object(), object()

        self.patch(mock.patch.object(create_collections_lambda, "auth_service", auth))
        for name in ("NoteProcessor", "MemoryProcessor", "ConversationProcessor", "InstructionProcessor",
                     "EmailProcessor", "PartProcessor"):
            self.patch(mock.patch(f"encoding_library.processors.processor_factory.{name}.get_collection_schema",
                                  autospec=True, side_effect=schema))

    def patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def call(self, body, client):
        with mock.patch.object(create_collections_lambda, "get_milvus_client", return_value=client):
            response = create_collections_lambda.handler(event(body), None)
        return response, json.loads(response["body"])


class CreateCollectionsTest(CreateCollectionsTestCase):

    def setUp(self):
        super().setUp()
        self.created = []

        def ensure(client, name, schema, index_params):
            self.created.append(name)
            return True

        self.patch(mock.patch.object(create_collections_lambda, "ensure_collection", side_effect=ensure))

    def platform_client(self):
        return TenantGuardedClient(mock.MagicMock(), CUSTOMER, "cluster-1")

    def test_a_platform_cluster_ignores_the_request_dimension(self):
        response, body = self.call(
            {"modelType": "voyage", "modelName": "voyage-4-large", "dimension": 8}, self.platform_client()
        )

        self.assertEqual(response["statusCode"], 200)
        self.assertEqual(body["dimension"], 1024)
        self.assertTrue(self.schema_dims)
        self.assertTrue(all(dims == (1024, 1024) for dims in self.schema_dims), self.schema_dims)

    def test_a_platform_cluster_refuses_a_model_outside_the_registry(self):
        for model_type, model_name in (
            ("voyage", "random-model-1"),
            ("voyage", "voyage-3.5"),
            ("sentence-transformer", "someone/huge-model"),
            ("openai", "voyage-4-large"),
        ):
            with self.subTest(model_type=model_type, model_name=model_name):
                self.created.clear()
                response, body = self.call(
                    {"modelType": model_type, "modelName": model_name, "dimension": 2}, self.platform_client()
                )

                self.assertEqual(response["statusCode"], 400)
                self.assertEqual(body["code"], "EMBEDDING_MODEL_NOT_ALLOWED")
                self.assertEqual(self.created, [])

    def test_no_email_collection_is_created(self):
        self.call({"modelType": "voyage", "modelName": "voyage-4-large"}, self.platform_client())

        self.assertTrue(self.created)
        self.assertEqual([name for name in self.created if name.startswith("email_")], [])

    def test_a_collection_for_each_kind_that_is_indexed_and_none_for_notes(self):
        self.call({"modelType": "voyage", "modelName": "voyage-4-large"}, mock.MagicMock())

        self.assertEqual([kind_of(name) for name in self.created],
                         ["memory", "conversation", "instructions", "parts"])

    def test_a_customers_own_cluster_keeps_the_request_dimension(self):
        response, body = self.call(
            {"modelType": "voyage", "modelName": "voyage-3.5", "dimension": 2048}, mock.MagicMock()
        )

        self.assertEqual(response["statusCode"], 200)
        self.assertEqual(body["dimension"], 2048)

    def test_an_internal_error_does_not_echo_its_text(self):
        with mock.patch.object(create_collections_lambda, "get_milvus_client",
                               side_effect=RuntimeError("cluster in03-abc.zillizcloud.com refused")):
            response = create_collections_lambda.handler(
                event({"modelType": "voyage", "modelName": "voyage-4-large"}), None
            )

        self.assertEqual(response["statusCode"], 500)
        self.assertNotIn("zillizcloud", response["body"])


class MilvusError(Exception):
    """As pymilvus's MilvusException, which the tests' environment doesn't have."""

    def __init__(self, code):
        super().__init__("exceeded the limit number of collections[limit=5]")
        self.code = code


class FullDatabaseTest(CreateCollectionsTestCase):
    """A database that allows no more collections (Milvus error 102)."""

    def database(self, held, room, code=102):
        """A cluster that holds the [held] kinds and takes [room] collections more."""
        names = []
        client = mock.MagicMock()
        client.has_collection.side_effect = lambda name: name in names or kind_of(name) in held

        def create(collection_name, schema, index_params):
            if len(names) == room:
                raise MilvusError(code)
            names.append(collection_name)

        client.create_collection.side_effect = create
        return client, names

    def connect(self, client):
        with self.assertLogs(level="INFO") as logs:
            response, body = self.call({"modelType": "voyage", "modelName": "voyage-4-large"}, client)
        warnings = [record.getMessage() for record in logs.records if record.levelname == "WARNING"]
        return response["statusCode"], body, warnings

    def test_it_says_so_with_a_code_and_names_the_kinds_without_room(self):
        client, _ = self.database(held=("memory", "conversation", "instructions"), room=0)
        status, body, warnings = self.connect(client)

        self.assertEqual((status, body["code"], body["no_room"]), (409, "VECTOR_DB_FULL", ["PART"]))
        self.assertEqual(len(body["already_existed"]), 3)
        self.assertEqual(warnings, ["No room in the vector database for the PART collection"])

    def test_the_kinds_that_fit_are_made(self):
        client, names = self.database(held=(), room=2)
        status, body, warnings = self.connect(client)

        self.assertEqual((status, body["no_room"]), (409, ["INSTRUCTION", "PART"]))
        self.assertEqual(body["created"], names)
        self.assertEqual([kind_of(name) for name in names], ["memory", "conversation"])
        self.assertEqual(len(warnings), 2)

    def test_a_kind_after_one_without_room_is_still_looked_for(self):
        client, _ = self.database(held=("instructions", "parts"), room=0)
        status, body, _ = self.connect(client)

        self.assertEqual((status, body["no_room"]), (409, ["MEMORY", "CONVERSATION"]))
        self.assertEqual([kind_of(name) for name in body["already_existed"]], ["instructions", "parts"])

    def test_a_full_database_that_has_every_kind_is_fine(self):
        client, _ = self.database(held=("memory", "conversation", "instructions", "parts"), room=0)
        status, body, warnings = self.connect(client)

        self.assertEqual((status, len(body["already_existed"]), warnings), (200, 4, []))
        client.create_collection.assert_not_called()

    def test_another_error_of_the_database_stays_an_error(self):
        client, _ = self.database(held=(), room=0, code=65535)
        status, body, _ = self.connect(client)

        self.assertEqual((status, body), (500, {"error": "Internal server error"}))

    def test_a_full_platform_cluster_stays_an_error(self):
        self.patch(mock.patch.object(create_collections_lambda, "ensure_collection", side_effect=MilvusError(102)))
        status, body, _ = self.connect(TenantGuardedClient(mock.MagicMock(), CUSTOMER, "cluster-1"))

        self.assertEqual((status, body), (500, {"error": "Internal server error"}))


if __name__ == "__main__":
    unittest.main()
