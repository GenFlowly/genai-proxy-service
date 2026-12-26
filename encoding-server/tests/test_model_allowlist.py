"""Every handler that takes an embedding model from a request accepts only a
registry model, or a hosted model named by its vendor's convention. A
sentence-transformer model downloads and loads inside the Lambda, so one is
accepted only when ENCODING_LOCAL_MODELS_ENABLED is true, and only from the
registry."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from handlers import create_collections_lambda, ingest_notes_lambda, parse_and_chunk_lambda  # noqa: E402

ACCEPTED = [
    ("voyage", "voyage-4-large"),
    ("voyage", "voyage-context-4"),
    ("voyage", "voyage-3.5"),  # a probed hosted model outside the registry
    ("openai", "text-embedding-3-small"),
    ("openai", "text-embedding-3-large"),
]
LOCAL_REGISTRY_MODELS = [
    (None, None),  # the registry default, a sentence-transformer model
    ("sentence-transformer", "all-MiniLM-L6-v2"),
    ("sentence-transformer", "BAAI/bge-large-en-v1.5"),
]
REFUSED = [
    ("sentence-transformer", "someone/a-huge-model"),
    ("sentence-transformer", "voyage-4-large"),
    (None, "someone/a-huge-model"),
    ("voyage", "text-embedding-3-small"),
    ("openai", "voyage-4-large"),
    ("voyage", "voyage-../../etc"),
    ("voyage", "voyage-4/large"),
    ("voyage", "Voyage-4-large"),
    ("voyage", "voyage-" + "a" * 80),
    ("huggingface", "all-MiniLM-L6-v2"),
    ("voyage", 42),
]


def note_envelope(model_type, model_name):
    envelope = {"dataType": "NOTE", "client": "REACT_APP",
                "data": {"note_key": "nk-1", "note_value": "text", "created_at": "t"}}
    if model_type is not None:
        envelope["modelType"] = model_type
    if model_name is not None:
        envelope["modelName"] = model_name
    return envelope


class AcceptedModelTest(unittest.TestCase):

    def test_registry_and_vendor_named_hosted_models_are_accepted(self):
        from services.embedding_models import require_accepted_model
        for model_type, model_name in ACCEPTED:
            with self.subTest(model_type=model_type, model_name=model_name):
                require_accepted_model(model_type, model_name)

    def test_local_models_are_refused_unless_enabled_and_then_only_from_the_registry(self):
        from services.embedding_models import require_accepted_model
        from services.server_messages import Refused
        for model_type, model_name in LOCAL_REGISTRY_MODELS:
            with self.subTest(model_type=model_type, model_name=model_name, enabled=False):
                with mock.patch.dict(os.environ, {"ENCODING_LOCAL_MODELS_ENABLED": ""}):
                    with self.assertRaises(Refused):
                        require_accepted_model(model_type, model_name)
            with self.subTest(model_type=model_type, model_name=model_name, enabled=True):
                with mock.patch.dict(os.environ, {"ENCODING_LOCAL_MODELS_ENABLED": "true"}):
                    require_accepted_model(model_type, model_name)
        with mock.patch.dict(os.environ, {"ENCODING_LOCAL_MODELS_ENABLED": "true"}):
            with self.assertRaises(Refused):
                require_accepted_model("sentence-transformer", "someone/a-huge-model")

    def test_other_models_are_refused(self):
        from services.embedding_models import require_accepted_model
        from services.server_messages import Refused
        for model_type, model_name in REFUSED:
            with self.subTest(model_type=model_type, model_name=model_name):
                with self.assertRaises(Refused) as raised:
                    require_accepted_model(model_type, model_name)
                self.assertEqual(raised.exception.code, "EMBEDDING_MODEL_NOT_ALLOWED")


class IngestRefusesModelsTest(unittest.TestCase):

    def ingest(self, envelope):
        sqs = mock.MagicMock()
        sqs.send_message.return_value = {"MessageId": "m-1"}
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, "CU1", None)
        with mock.patch.object(ingest_notes_lambda, "sqs", sqs), \
                mock.patch.object(ingest_notes_lambda, "auth_service", auth):
            response = ingest_notes_lambda.handler({"body": json.dumps(envelope)}, None)
        return response, sqs

    def test_an_unknown_model_is_refused_with_a_code_and_never_queued(self):
        for model_type, model_name in REFUSED[:4]:
            with self.subTest(model_type=model_type, model_name=model_name):
                response, sqs = self.ingest(note_envelope(model_type, model_name))
                self.assertEqual(response["statusCode"], 400)
                self.assertEqual(json.loads(response["body"])["code"], "EMBEDDING_MODEL_NOT_ALLOWED")
                sqs.send_message.assert_not_called()

    def test_a_platform_model_is_queued(self):
        response, sqs = self.ingest(note_envelope("voyage", "voyage-4-large"))
        self.assertEqual(response["statusCode"], 202)
        sqs.send_message.assert_called_once()
        self.assertNotIn("Access-Control-Allow-Origin", response["headers"])


class PipelineRefusesModelsTest(unittest.TestCase):
    """A message queued before ingest checked the model loads nothing either."""

    def test_parse_and_chunk_plans_nothing_for_an_unknown_model(self):
        pointer = {"data_type": "NOTE", "customer_id": "CU1", "client": "REACT_APP",
                   "raw_data": {"note_key": "nk-1"}, "model_type": "sentence-transformer",
                   "model_name": "someone/a-huge-model", "chunking_type": "semantic", "request_id": "r"}
        with mock.patch.object(parse_and_chunk_lambda, "require_within_caps") as caps, \
                mock.patch.object(parse_and_chunk_lambda, "get_embedding_model_for_customer") as model, \
                mock.patch.object(parse_and_chunk_lambda, "load_raw_data") as load:
            result = parse_and_chunk_lambda.handler(pointer, None)

        self.assertEqual(result, {"batches": [], "code": "EMBEDDING_MODEL_NOT_ALLOWED"})
        model.assert_not_called()
        load.assert_not_called()
        caps.assert_not_called()


class CreateCollectionsRefusesModelsTest(unittest.TestCase):

    def test_a_customers_own_cluster_never_loads_an_unknown_local_model(self):
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, "CU1", None)
        with mock.patch.object(create_collections_lambda, "auth_service", auth), \
                mock.patch.object(create_collections_lambda, "get_milvus_client", return_value=mock.MagicMock()), \
                mock.patch.object(create_collections_lambda, "get_embedding_dimension") as probe, \
                mock.patch.object(create_collections_lambda, "ensure_collection") as ensure:
            response = create_collections_lambda.handler({
                "requestContext": {"authorizer": {"jwt": {"claims": {"sub": "auth0|u1"}}}},
                "body": json.dumps({"modelType": "sentence-transformer", "modelName": "someone/a-huge-model"}),
            }, None)

        self.assertEqual(response["statusCode"], 400)
        self.assertEqual(json.loads(response["body"])["code"], "EMBEDDING_MODEL_NOT_ALLOWED")
        probe.assert_not_called()
        ensure.assert_not_called()
        self.assertNotIn("Access-Control-Allow-Origin", response["headers"])


if __name__ == "__main__":
    unittest.main()
