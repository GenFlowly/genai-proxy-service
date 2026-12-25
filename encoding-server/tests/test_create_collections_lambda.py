"""POST /create-collections: on a platform cluster the shared collections are
every tenant's, so only a registry model may define one, at the registry's
dimension; a customer's own cluster keeps the request's choices."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from encoding_library.utils.vector_db import TenantGuardedClient  # noqa: E402

from handlers import create_collections_lambda  # noqa: E402

CUSTOMER = "CU1A2B3C"


def event(body):
    return {
        "requestContext": {"authorizer": {"jwt": {"claims": {"sub": "auth0|u1"}}}},
        "body": json.dumps(body),
    }


class CreateCollectionsTest(unittest.TestCase):

    def setUp(self):
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, CUSTOMER, None)
        self.created = []
        self.schema_dims = []

        def ensure(client, name, schema, index_params):
            self.created.append(name)
            return True

        def schema(processor_self, dim, description=None):
            self.schema_dims.append((dim, json.loads(description)["dim"]))
            return object(), object()

        for patcher in (
            mock.patch.object(create_collections_lambda, "auth_service", auth),
            mock.patch.object(create_collections_lambda, "ensure_collection", side_effect=ensure),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("NoteProcessor", "MemoryProcessor", "ConversationProcessor", "InstructionProcessor",
                     "EmailProcessor", "PartProcessor"):
            patcher = mock.patch(f"encoding_library.processors.processor_factory.{name}.get_collection_schema",
                                 autospec=True, side_effect=schema)
            patcher.start()
            self.addCleanup(patcher.stop)

    def call(self, body, client):
        with mock.patch.object(create_collections_lambda, "get_milvus_client", return_value=client):
            response = create_collections_lambda.handler(event(body), None)
        return response, json.loads(response["body"])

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


if __name__ == "__main__":
    unittest.main()
