"""DynamoRegistry: the models and chunk sizes the Lambdas use today, from the
same rows, and the one schema a Mac manifest shares with a row."""
import threading
import unittest
import uuid
from unittest import mock

import records_fixtures as fx
from encoding_library.adapters import dynamo_registry
from encoding_library.adapters.dynamo_registry import CODE_ROW_INVALID, HOSTED_MODELS, RETRY_SECONDS, DynamoRegistry, hosted_spec
from encoding_library.core import metrics
from encoding_library.core.registry import (
    ChunkParams, ModelSpec, StaticRegistry, UnknownModel, spec_from_manifest, split_model_id,
)
from encoding_library.utils import model_registry

MODEL = "voyage/voyage-4-large"


def row(**attributes) -> dict:
    return {name: fx.attribute(value) for name, value in attributes.items()}


class Table:
    """get_item over rows by model id; `down` raises, as an unreachable table does."""

    def __init__(self, rows=None):
        self.rows = dict(rows or {})
        self.down = False
        self.requests: list[dict] = []

    def get_item(self, **request):
        self.requests.append(request)
        if self.down:
            raise ConnectionError("no route to vpce-0123 for customer-tuned table")
        key = f"{request['Key']['modelType']['S']}/{request['Key']['modelName']['S']}"
        return {"Item": self.rows[key]} if key in self.rows else {}


class _Counted(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def errors(self, operation, code):
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="dynamo_registry", operation=operation, code=code)


class SpecTest(_Counted):
    def setUp(self):
        super().setUp()
        self.now = 1000.0
        self.table = Table()

    def registry(self, **options) -> DynamoRegistry:
        return DynamoRegistry("Registry", client=self.table, clock=lambda: self.now, **options)

    def test_a_hosted_model_without_a_row(self):
        self.assertEqual(self.registry().spec(MODEL), ModelSpec(
            id=MODEL, vendor="voyage", name="voyage-4-large", dims=1024, max_tokens=32_000, chunk_size_tokens=1000,
            chunk_overlap_tokens=200, batch_capable=True, family="voyage-4"))
        self.assertEqual(self.table.requests, [{"TableName": "Registry", "Key": {
            "modelType": {"S": "voyage"}, "modelName": {"S": "voyage-4-large"}}}])

    def test_the_models_of_voyages_4_series_share_a_space_and_no_other_model_does(self):
        self.table.rows["voyage/voyage-4-lite"] = row(dims=1024, maxTokens=32_000)
        self.table.rows["voyage/voyage-9"] = row(dims=1024, maxTokens=32_000, family="ninth")
        registry = self.registry()
        four = {registry.spec(f"voyage/{name}").space for name in ("voyage-4-large", "voyage-4", "voyage-4-lite")}
        self.assertEqual(four, {("voyage-4", 1024)})
        others = [registry.spec(name).space for name in ("voyage/voyage-context-4", "openai/text-embedding-3-small",
                                                         "openai/text-embedding-ada-002", "voyage/voyage-9")]
        self.assertEqual(len(four | set(others)), 5)
        self.assertEqual(others[-1], ("ninth", 1024))
        self.table.rows["voyage/voyage-4"] = row(dims=512)
        self.assertNotIn(self.registry().spec("voyage/voyage-4").space, four)

    def test_without_the_table_a_hosted_model_is_what_it_is_without_a_row(self):
        for model_id in HOSTED_MODELS:
            self.assertEqual(hosted_spec(model_id), self.registry().spec(model_id))
        self.assertIsNone(hosted_spec("voyage/voyage-9"))

    def test_the_rows_attributes_stand_over_what_is_built_in(self):
        self.table.rows[MODEL] = row(modelType="voyage", modelName="voyage-4-large", chunkSize=512, chunkOverlap=64)
        spec = self.registry().spec(MODEL)
        self.assertEqual((spec.chunk_params, spec.dims, spec.max_tokens), (ChunkParams(512, 64), 1024, 32_000))
        self.table.rows[MODEL] = row(dims=512, maxTokens=16_000, floor=0.35, batchCapable=False, queryPrefix="query: ",
                                     documentPrefix="passage: ")
        spec = self.registry().spec(MODEL)
        self.assertEqual((spec.dims, spec.max_tokens, spec.floor, spec.batch_capable, spec.query_prefix,
                          spec.document_prefix, spec.chunk_params),
                         (512, 16_000, 0.35, False, "query: ", "passage: ", ChunkParams(1000, 200)))
        self.assertEqual(self.errors("spec", CODE_ROW_INVALID), 0)

    def test_a_contextual_model_is_known_as_one_and_a_row_can_say_so(self):
        known = self.registry().spec("voyage/voyage-context-4")
        self.assertEqual((known.contextual, known.batch_capable, known.max_tokens), (True, True, 32_000))
        self.assertFalse(self.registry().spec(MODEL).contextual)
        self.table.rows["voyage/voyage-context-9"] = row(dims=1024, maxTokens=32_000, contextual=True)
        self.assertTrue(self.registry().spec("voyage/voyage-context-9").contextual)

    def test_a_model_only_a_row_describes(self):
        self.table.rows["voyage/voyage-5"] = row(dims=2048, maxTokens=64_000)
        self.table.rows["voyage/tiny"] = row(dims=8, maxTokens=256)
        registry = self.registry()
        spec = registry.spec("voyage/voyage-5")
        self.assertEqual((spec.id, spec.dims, spec.max_tokens, spec.chunk_params, spec.batch_capable),
                         ("voyage/voyage-5", 2048, 64_000, ChunkParams(1000, 200), False))
        self.assertEqual(registry.spec("voyage/tiny").chunk_params, ChunkParams(256, 51))

    def test_a_model_in_neither_place_is_unknown(self):
        self.table.rows["voyage/half"] = row(dims=2048)
        self.table.rows["voyage/sizes-only"] = row(chunkSize=400, chunkOverlap=0)
        registry = self.registry()
        for model_id in ("voyage/none", "voyage/half", "voyage/sizes-only", "all-MiniLM-L6-v2", "", "voyage/", None):
            with self.subTest(model_id=model_id), self.assertRaises(UnknownModel):
                registry.spec(model_id)

    def test_the_fallback_describes_what_is_not_hosted_and_a_row_still_tunes_it(self):
        local = ModelSpec("granite", "onnx", "granite", 384, 8192, 450, 50, pooling="cls")
        registry = self.registry(fallback=StaticRegistry([local]))
        self.assertEqual(registry.spec("granite"), local)
        self.assertEqual(registry.spec(MODEL).dims, 1024)
        self.assertEqual(self.table.requests[0]["Key"], {"modelType": {"S": "onnx"}, "modelName": {"S": "granite"}})
        self.table.rows["onnx/granite"] = row(chunkSize=300, chunkOverlap=30)
        tuned = self.registry(fallback=StaticRegistry([local])).spec("granite")
        self.assertEqual((tuned.chunk_params, tuned.pooling, tuned.dims), (ChunkParams(300, 30), "cls", 384))

    def test_the_models_are_named_without_listing_the_table(self):
        self.table.rows["voyage/voyage-5"] = row(dims=2048, maxTokens=64_000)
        self.table.rows["onnx/mini"] = row(dims=8, maxTokens=512)
        registry = self.registry(fallback=StaticRegistry([ModelSpec("granite", "onnx", "granite", 384, 8192)]))
        self.assertEqual(registry.models(), sorted([*HOSTED_MODELS, "granite"]))
        registry.spec("voyage/voyage-5")
        registry.spec("mini")
        self.assertEqual(registry.models(), sorted([*HOSTED_MODELS, "granite", "voyage/voyage-5", "mini"]))

    def test_a_row_is_read_once_until_the_ttl_ends(self):
        registry = self.registry(ttl_seconds=60)
        registry.spec(MODEL)
        self.table.rows[MODEL] = row(chunkSize=512, chunkOverlap=64)
        self.now += 59
        self.assertEqual(registry.spec(MODEL).chunk_size_tokens, 1000)
        self.assertEqual(len(self.table.requests), 1)
        self.now += 1
        self.assertEqual(registry.spec(MODEL).chunk_size_tokens, 512)
        self.assertEqual(len(self.table.requests), 2)

    def test_an_unreachable_table_leaves_the_built_in_values_and_is_tried_again_soon(self):
        self.table.down = True
        self.table.rows[MODEL] = row(chunkSize=512, chunkOverlap=64)
        registry = self.registry(ttl_seconds=600)
        with self.assertLogs(dynamo_registry.logger, "WARNING") as logs:
            self.assertEqual(registry.spec(MODEL).chunk_params, ChunkParams(1000, 200))
        self.assertEqual(logs.output, [
            "WARNING:encoding_library.adapters.dynamo_registry:registry.row_unavailable code=ConnectionError"])
        self.assertEqual(self.errors("get_row", "ConnectionError"), 1)
        self.table.down = False
        self.now += RETRY_SECONDS - 1
        self.assertEqual(registry.spec(MODEL).chunk_params, ChunkParams(1000, 200))
        self.now += 1
        self.assertEqual(registry.spec(MODEL).chunk_params, ChunkParams(512, 64))
        self.assertEqual(len(self.table.requests), 2)

    def test_an_outage_does_not_undo_a_row_already_read(self):
        """Chunk sizes that move to the defaults and back would cut one index two ways."""
        self.table.rows[MODEL] = row(chunkSize=512, chunkOverlap=64)
        registry = self.registry(ttl_seconds=60)
        registry.spec(MODEL)
        self.table.down = True
        self.now += 60
        with self.assertLogs(dynamo_registry.logger, "WARNING"):
            self.assertEqual(registry.spec(MODEL).chunk_params, ChunkParams(512, 64))

    def test_an_attribute_that_cannot_be_used_is_ignored_and_counted_once_a_read(self):
        for bad in (row(chunkSize="512"), row(chunkSize=0), row(chunkSize=100.5), row(chunkOverlap=-1),
                    row(chunkSize=100, chunkOverlap=101), row(chunkSize=150), row(dims=0), row(maxTokens=True),
                    row(floor=7), row(floor="high"), row(batchCapable="yes"), row(queryPrefix=3)):
            with self.subTest(bad=bad):
                self.table.rows[MODEL] = bad
                registry = self.registry()
                before = self.errors("spec", CODE_ROW_INVALID)
                with self.assertLogs(dynamo_registry.logger, "WARNING") as logs:
                    spec = registry.spec(MODEL)
                    registry.spec(MODEL)
                self.assertEqual(len(logs.output), 1)
                self.assertIn(f"code={CODE_ROW_INVALID}", logs.output[0])
                self.assertEqual(self.errors("spec", CODE_ROW_INVALID), before + 1)
                self.assertEqual(spec, DynamoRegistry("Registry", client=Table()).spec(MODEL))

    def test_every_call_is_counted(self):
        registry = self.registry()
        registry.spec(MODEL)
        registry.models()
        with self.assertRaises(UnknownModel):
            registry.spec("voyage/none")
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="dynamo_registry", operation="spec"), 1)
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="dynamo_registry", operation="models"), 1)
        self.assertEqual(self.errors("spec", "UnknownModel"), 1)

    def test_threads_share_one_registry(self):
        self.table.rows[MODEL] = row(chunkSize=512, chunkOverlap=64)
        registry = self.registry(ttl_seconds=0)
        found, start = [], threading.Barrier(8)

        def ask():
            start.wait()
            for _ in range(200):
                found.append(registry.spec(MODEL).chunk_params)

        threads = [threading.Thread(target=ask) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual((len(found), set(found)), (1600, {ChunkParams(512, 64)}))

    def test_its_own_client_gives_up_quickly(self):
        with mock.patch("boto3.client", return_value=self.table) as made:
            registry = DynamoRegistry("Registry", timeout_seconds=1.5)
            made.assert_not_called()
            registry.spec(MODEL)
            registry.spec("voyage/voyage-4")
        (call,) = made.call_args_list
        config = call.kwargs["config"]
        self.assertEqual((call.args, config.connect_timeout, config.read_timeout, config.retries),
                         (("dynamodb",), 1.5, 1.5, {"total_max_attempts": 2}))

    def test_the_table_is_named_by_the_host(self):
        with self.assertRaises(ValueError):
            DynamoRegistry("")


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class ParityTest(_Counted):
    """Against the table as encoding-server-cdk/lib/lambda-stack.ts defines it, in DynamoDB Local."""

    @classmethod
    def setUpClass(cls):
        cls.client = fx.dynamo_client()
        cls.table = f"EmbeddingModelRegistry-{uuid.uuid4().hex[:8]}"
        cls.client.create_table(
            TableName=cls.table, BillingMode="PAY_PER_REQUEST",
            KeySchema=[{"AttributeName": "modelType", "KeyType": "HASH"}, {"AttributeName": "modelName", "KeyType": "RANGE"}],
            AttributeDefinitions=[{"AttributeName": "modelType", "AttributeType": "S"},
                                  {"AttributeName": "modelName", "AttributeType": "S"}])
        cls.addClassCleanup(cls.client.delete_table, TableName=cls.table)

    def seed(self, model_id, **attributes):
        vendor, name = split_model_id(model_id)
        key = row(modelType=vendor, modelName=name)
        self.client.put_item(TableName=self.table, Item={**key, **row(**attributes)})
        self.addCleanup(self.client.delete_item, TableName=self.table, Key=key)

    def todays_params(self, model_id) -> tuple[int, int]:
        """utils.model_registry.get_chunking_params over the same table; its client is the local one."""
        with mock.patch.dict("os.environ", {model_registry.MODEL_REGISTRY_TABLE_ENV: self.table}), \
                mock.patch.dict(model_registry._chunking_params_cache, clear=True), \
                mock.patch("boto3.client", return_value=self.client):
            return model_registry.get_chunking_params(*split_model_id(model_id))

    def hosted_today(self) -> dict[str, int]:
        return {f"{vendor}/{name}": dims for (vendor, name), dims in model_registry.EMBEDDING_MODEL_DIMENSIONS.items()
                if vendor != model_registry.DEFAULT_MODEL_TYPE}

    def test_every_hosted_model_has_todays_dims_and_chunk_sizes(self):
        """utils/model_registry.EMBEDDING_MODEL_DIMENSIONS and get_chunking_params, with and without a row."""
        hosted = self.hosted_today()
        self.assertEqual(set(hosted), set(HOSTED_MODELS))
        for n, (model_id, dims) in enumerate(sorted(hosted.items())):
            with self.subTest(model_id=model_id):
                spec = DynamoRegistry(self.table, client=self.client).spec(model_id)
                self.assertEqual(spec.dims, dims)
                self.assertEqual((spec.chunk_size_tokens, spec.chunk_overlap_tokens), (1000, 200))
                self.assertEqual(self.todays_params(model_id), (1000, 200))
                self.seed(model_id, chunkSize=700 + n, chunkOverlap=70 + n)
                spec = DynamoRegistry(self.table, client=self.client).spec(model_id)
                self.assertEqual((spec.dims, spec.chunk_size_tokens, spec.chunk_overlap_tokens), (dims, 700 + n, 70 + n))
                self.assertEqual(self.todays_params(model_id), (700 + n, 70 + n))

    def test_a_row_with_one_of_the_two_sizes(self):
        for attributes, expected in (({"chunkSize": 800}, (800, 200)), ({"chunkOverlap": 120}, (1000, 120))):
            with self.subTest(attributes=attributes):
                self.seed("voyage/voyage-4", **attributes)
                spec = DynamoRegistry(self.table, client=self.client).spec("voyage/voyage-4")
                self.assertEqual((spec.chunk_size_tokens, spec.chunk_overlap_tokens), expected)
                self.assertEqual(self.todays_params("voyage/voyage-4"), expected)

    def test_a_manifest_and_a_row_describe_a_model_alike(self):
        """The one schema: spec_from_manifest over a Mac manifest, and the row with the same facts."""
        manifest = {"id": "granite-embedding-small-english-r2", "dims": 384, "maxTokens": 8192, "chunkSizeTokens": 450,
                    "chunkOverlapTokens": 50, "floor": 0.5, "queryPrefix": "query: ", "documentPrefix": "passage: "}
        self.seed(manifest["id"], dims=384, maxTokens=8192, chunkSize=450, chunkOverlap=50, floor=0.5,
                  queryPrefix="query: ", documentPrefix="passage: ")
        mac = spec_from_manifest(manifest)
        cloud = DynamoRegistry(self.table, client=self.client).spec(manifest["id"])
        self.assertEqual(cloud.chunk_params.as_dict(), mac.chunk_params.as_dict())
        for field in ("id", "vendor", "name", "dims", "max_tokens", "floor", "query_prefix", "document_prefix",
                      "batch_capable"):
            with self.subTest(field=field):
                self.assertEqual(getattr(cloud, field), getattr(mac, field))


if __name__ == "__main__":
    unittest.main()
