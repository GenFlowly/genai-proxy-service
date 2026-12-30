"""The unified index's Lambdas over real stores: Postgres, and DynamoDB Local
with the tables the proxy fills. Played here are the rest of AWS (KMS, SQS,
Secrets Manager), each customer's Milvus cluster and the embedding vendors.

Every AWS call of the process passes IndexStack: it is written down in `calls`,
and one that would leave this machine fails the test."""
import base64
import json
import logging
import math
import os
import subprocess
import sys
import time
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tests.index_env import DYNAMODB_ENDPOINT, LIBRARY_TESTS, HostedPostgres, needs_dynamodb, needs_index_packages, needs_postgres

EMBEDDINGS = "/v1/embeddings"
OWNER_SECRET, WRITER_SECRET = "owner-secret", "writer-secret"
QUEUE_URL, DEAD_URL = "https://sqs.test/index-events", "https://sqs.test/index-events-dlq"
_KEYS = {"CustomerPreferences": ("customerId",), "CustomerVendorApiKeys": ("customerId", "aiVendor"),
         "CustomerVectorDBConfig": ("customerId",), "EmbeddingModelRegistry": ("modelType", "modelName"),
         "CustomerAIUsage": ("customerId", "usageDate"), "AIModelCatalog": ("aiVendor", "model"),
         "SystemApiKeys": ("keyId",), "SystemApiKeyUsage": ("keyId", "usageDate")}
_KIND_INDEX = {"IndexName": "kindIndex", "Projection": {"ProjectionType": "ALL"}, "KeySchema": [
    {"AttributeName": "kind", "KeyType": "HASH"}, {"AttributeName": "kindSort", "KeyType": "RANGE"}]}
# What each Lambda may ask of AWS; encoding-server-cdk's tests hold its role to the same file.
AWS_CALLS = json.loads((Path(__file__).parent / "fixtures" / "index_aws_calls.json").read_text())["lambdas"]
PLATFORM_CLUSTER, PLATFORM_HOST = "platform-cluster-1", "platform.example.com"


class Context:
    """A Lambda's context with this many seconds left."""

    def __init__(self, seconds: float = 840.0):
        self._end = time.time() + seconds

    def get_remaining_time_in_millis(self) -> int:
        return int((self._end - time.time()) * 1000)


def sealed(plain: str, **context) -> str:
    """A stored secret that only the KMS below opens, and only for its own row."""
    return base64.b64encode(json.dumps({"plain": plain, "context": context, "salt": uuid.uuid4().hex}).encode()).decode()


class Clock:
    """The process's clocks, moved `on` by what a test has take time."""

    def __init__(self):
        self.on = 0.0

    def moves(self, read):
        return lambda: read() + self.on


class Slow:
    """A cluster's client on which every request takes `seconds` of the clock, and only the first `answers` have an
    answer. One without it, or that would take longer than it may, takes its whole time limit."""

    def __init__(self, client, clock, seconds, answers=math.inf):
        self._client, self._clock, self._seconds, self._answers = client, clock, seconds, answers

    def __getattr__(self, name):
        method = getattr(self._client, name)

        def request(*args, timeout, **kwargs):
            self._answers -= 1
            if self._answers < 0 or self._seconds > timeout:
                from pymilvus.exceptions import MilvusException

                self._clock.on += timeout
                raise MilvusException(message="deadline exceeded")
            self._clock.on += self._seconds
            return method(*args, **kwargs)

        return method if name in ("create_schema", "prepare_index_params") else request


class Vendors:
    """Voyage and OpenAI, with an account for each key. A key nobody has is refused."""

    def __init__(self):
        self.accounts = {}
        # A Clock on which every request takes all the time it is given, and has no answer then.
        self.hangs = None

    def open(self, vendor: str, key: str, *, dims: int):
        from conformance.fake_batch_vendor import FakeOpenAIBatches, FakeVoyageBatches

        self.accounts[key] = {"voyage": FakeVoyageBatches, "openai": FakeOpenAIBatches}[vendor](dims=dims, key=key)
        return self.accounts[key]

    def request(self, vendor, method, path, *, headers=None, json=None, **rest):
        from encoding_library.adapters.memory import hash_vector
        from encoding_library.core.embed.protocol import EmbeddingError
        from encoding_library.core.net.transport import HttpResponse

        if self.hangs is not None:
            self.hangs.on += rest["timeout"]
            raise EmbeddingError("unavailable", "no answer", retriable=True)
        account = self.accounts.get((headers or {}).get("Authorization", "").removeprefix("Bearer "))
        if account is None:
            return HttpResponse(401, b'{"error": {"message": "no such key"}}', {})
        if path != EMBEDDINGS or account._script:
            return account.request(vendor, method, path, headers=headers, json=json, **rest)
        account.requests.append({"path": path, "json": json})
        texts = [json["input"]] if isinstance(json["input"], str) else json["input"]
        body = {"data": [{"index": n, "embedding": hash_vector(text, account._dims)} for n, text in enumerate(texts)],
                "usage": {"total_tokens": 3 * len(texts)}}
        return HttpResponse(200, _json(body), {"content-type": "application/json"})

    def saw(self, key: str) -> str:
        """All an account was ever sent."""
        account = self.accounts[key]
        files = " ".join(str(request.get("files")) for request in account.requests)
        return files + " ".join(json.dumps(request.get("json")) for request in account.requests)


class Log(logging.Handler):
    """Every line a Lambda would write."""

    def __init__(self):
        super().__init__()
        self.lines, self.names = [], set()

    def emit(self, record):
        self.lines.append(self.format(record))
        self.names.add(record.name)


class Metrics:
    """Takes the place of what writes them to CloudWatch."""

    def __init__(self):
        self.written = []

    def emit(self, name, value, dims, kind):
        self.written.append((name, value, dims))

    def register_gauge(self, name, read):
        pass


def _json(body) -> bytes:
    return json.dumps(body).encode()


@needs_index_packages
@needs_postgres
@needs_dynamodb
class IndexCase(unittest.TestCase):
    """A stage of its own for each class, and customers of its own for each test."""

    @classmethod
    def setUpClass(cls):
        import boto3

        cls.postgres = HostedPostgres()
        cls.addClassCleanup(cls.postgres.drop)
        # The default session keeps the first credentials it finds.
        session = mock.patch.object(boto3, "DEFAULT_SESSION", None)
        session.start()
        cls.addClassCleanup(session.stop)
        # DynamoDB Local keeps the tables of each access key apart.
        cls.environment = {
            "APP_ENV": "development",
            "AWS_ACCESS_KEY_ID": f"test{uuid.uuid4().hex[:12]}", "AWS_SECRET_ACCESS_KEY": "none",
            "AWS_SESSION_TOKEN": "", "AWS_REGION": "us-east-1", "AWS_DEFAULT_REGION": "us-east-1",
            "AWS_ENDPOINT_URL": "http://127.0.0.1:9", "AWS_ENDPOINT_URL_DYNAMODB": DYNAMODB_ENDPOINT,
            "RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo", "RAG_METRICS_HOST": "lambda",
            "RAG_POSTGRES_MAX_CONNECTIONS": "1", "RAG_TYPE_MODES": "instruction:sync,part:sync",
            "RAG_TIKTOKEN_CACHE_DIR": str(LIBRARY_TESTS.parent / "tiktoken_cache"),
            "INDEX_POSTGRES_SECRET_ID": WRITER_SECRET, "INDEX_EVENTS_QUEUE_URL": QUEUE_URL, "INDEX_EVENTS_DLQ_URL": DEAD_URL,
            "EMBEDDING_QUEUE_TABLE": "embedding-queue", "CUSTOMER_PREFERENCES_TABLE": "CustomerPreferences",
            "CUSTOMER_API_KEY_TABLE": "CustomerVendorApiKeys", "CUSTOMER_VECTOR_DB_CONFIG_TABLE": "CustomerVectorDBConfig",
            "EMBEDDING_MODEL_REGISTRY_TABLE": "EmbeddingModelRegistry", "CUSTOMER_API_USAGE_TABLE": "CustomerAIUsage",
            "AI_MODEL_CATALOG_TABLE": "AIModelCatalog", "SYSTEM_API_KEYS_TABLE": "SystemApiKeys",
            "SYSTEM_API_KEY_USAGE_TABLE": "SystemApiKeyUsage",
            # The key of encoding-library's test_sealed_keys.
            "SEALING_KMS_KEY_ID": "arn:aws:kms:us-east-1:000000000000:key/test-sealing"}
        for name in ("AWS_PROFILE", "EMBEDDING_DEFAULT_MODELS", "PAYGO_ENABLED"):
            cls.environment[name] = ""
        with mock.patch.dict(os.environ, cls.environment):
            os.environ.pop("AWS_PROFILE")
            cls._make_tables()
        cls._make_schema()

    @classmethod
    def _make_tables(cls):
        import boto3
        import dynamo_queue_table
        import records_fixtures

        cls.dynamodb = boto3.client("dynamodb")
        cls.tables = boto3.resource("dynamodb")
        with mock.patch.object(records_fixtures, "dynamo_client", return_value=cls.dynamodb), \
                mock.patch.object(records_fixtures.uuid, "uuid4", return_value=SimpleNamespace(hex="stage")):
            cls.source = records_fixtures.DynamoSandbox()
        cls.addClassCleanup(cls.source.close)
        names = cls.source.tables
        cls.environment.update({
            "CONVERSATION_TABLE": names.conversations, "MESSAGE_TABLE": names.messages, "PARTS_TABLE": names.parts,
            "CUSTOMER_MEMORY_TABLE": names.memories,
            "INSTRUCTIONS_TABLE": names.instructions})
        cls.dynamodb.create_table(**dynamo_queue_table.table_request("embedding-queue"))
        cls.addClassCleanup(cls.dynamodb.delete_table, TableName="embedding-queue")
        for table, keys in _KEYS.items():
            indexes = {"GlobalSecondaryIndexes": [_KIND_INDEX]} if table == "SystemApiKeys" else {}
            cls.dynamodb.create_table(
                TableName=table, BillingMode="PAY_PER_REQUEST", **indexes,
                KeySchema=[{"AttributeName": key, "KeyType": kind} for key, kind in zip(keys, ("HASH", "RANGE"))],
                AttributeDefinitions=[{"AttributeName": key, "AttributeType": "S"}
                                      for key in (*keys, *(("kind", "kindSort") if indexes else ()))])
            cls.addClassCleanup(cls.dynamodb.delete_table, TableName=table)
        for vendor, model in (("VOYAGE", "voyage-4-large"), ("OPENAI", "text-embedding-3-small")):
            cls.dynamodb.put_item(TableName="AIModelCatalog", Item={
                "aiVendor": {"S": vendor}, "model": {"S": model}, "inputCostPerMTok": {"N": "0.12"}})

    @classmethod
    def _make_schema(cls):
        from handlers import index_schema_lambda

        cls.postgres.run(cls.postgres.ADMIN, index_schema_lambda.GRANTS.with_name("setup.sql").read_text())
        index_schema_lambda.ensure_schema(cls.postgres.dsn("rag_owner"))

    # --- one test ------------------------------------------------------------
    def setUp(self):
        self.secrets = {WRITER_SECRET: json.dumps({"dsn": self.postgres.dsn("rag_writer")})}
        # What the indexer sent itself: (message, delay), and the message group of each.
        self.sent, self.groups, self.waits = [], [], []
        # The dead letter queue, by receipt.
        self.dead = {}
        # Which Lambda runs, and what each asked of AWS.
        self.running, self.asked = None, []
        self.addCleanup(self.check_the_calls)
        # (service, operation, table) -> what the call raises instead of going out.
        self.broken = {}
        # `slow`: makes a Slow of a cluster's client.
        self.slow = None
        # `away`: the hosts that take no connection. `behind`: those that are a server's of this machine.
        self.vendors, self.clusters, self.away, self.behind = Vendors(), {}, set(), {}
        self._patch(mock.patch.dict(os.environ, self.environment))
        os.environ.pop("AWS_PROFILE")
        self.new_process()

        import botocore.client
        from encoding_library.observability import metrics
        from encoding_library.utils import embedding_pricing, usage_tracking, vector_db
        from handlers import index_events_lambda, index_status_lambda, index_workers_lambda  # noqa: F401  (each configures the metrics)
        from services import index_rag

        self.metrics, self.log = Metrics(), Log()
        # pymilvus keeps its lines from the other logs.
        for logger in map(logging.getLogger, ("", "pymilvus", "pymilvus.milvus_client")):
            logger.addHandler(self.log)
            self.addCleanup(logger.removeHandler, self.log)
        self._patch(mock.patch.object(metrics, "_emitter", self.metrics))
        # A process names a bounded number of values for each label, and the tests together have more.
        self._patch(mock.patch.object(metrics, "_label_values_seen", {}))
        self._aws = botocore.client.BaseClient._make_api_call
        stack = self
        self._patch(mock.patch.object(botocore.client.BaseClient, "_make_api_call",
                                      lambda client, operation, given: stack._call(client, operation, given)))
        # These were made when their module was imported, for whatever the environment said then.
        self._patch(mock.patch.object(vector_db, "vector_db_table", self.tables.Table("CustomerVectorDBConfig")))
        self._patch(mock.patch.object(vector_db, "kms_client", None))
        self._patch(mock.patch.object(usage_tracking, "customer_api_usage_table", self.tables.Table("CustomerAIUsage")))
        self._patch(mock.patch.object(usage_tracking, "system_api_key_usage_table", self.tables.Table("SystemApiKeyUsage")))
        self._patch(mock.patch.object(embedding_pricing, "ai_model_catalog_table", self.tables.Table("AIModelCatalog")))
        self._connect = vector_db._cached_milvus_client
        self._patch(mock.patch.object(vector_db, "_cached_milvus_client", self._cluster))
        self._patch(mock.patch.object(index_rag, "_transport", lambda: stack.vendors))
        self.addCleanup(self.new_process)

    def _cluster(self, endpoint, token):
        from conformance.fake_milvus import FakeMilvus

        if any(host in endpoint for host in self.away):
            from pymilvus.exceptions import MilvusException

            raise MilvusException(message="down")
        for host, address in self.behind.items():
            if host in endpoint:
                return self._connect(address, token)
        client = self.clusters.setdefault((endpoint, token), FakeMilvus())
        return client if self.slow is None else self.slow(client)

    def server(self, *hosts):
        """A real Milvus server's connection, for a test to stop: what the hosts' clients then wait for."""
        from encoding_library.utils import vector_db

        process = subprocess.Popen([sys.executable, str(LIBRARY_TESTS / "frozen_cluster_server.py")],
                                   stdout=subprocess.PIPE, text=True)
        for cleanup in (process.stdout.close, process.wait, process.kill):
            self.addCleanup(cleanup)
        address = f"http://127.0.0.1:{int(process.stdout.readline())}"
        self.behind.update({host: address for host in hosts})
        self.addCleanup(vector_db._milvus_cache.clear)
        return process

    def clock(self) -> Clock:
        """Moves the clocks of everything below the handlers."""
        from encoding_library.core.pipeline import batch

        clock = Clock()
        for module, name in ((time, "time"), (time, "monotonic"), (batch, "_timer")):
            self._patch(mock.patch.object(module, name, clock.moves(getattr(module, name))))
        return clock

    def _patch(self, patch):
        patch.start()
        self.addCleanup(patch.stop)

    def new_process(self):
        """Forgets what a process keeps between invocations, as after a crash or a new version."""
        from encoding_library.utils import platform_keys, secrets_cache, usage_tracking, vendor_keys
        from handlers import index_events_lambda
        from services import index_customers, index_rag, index_status

        if index_rag._rag is not None:
            index_rag._rag.text.close()
        index_rag._rag, index_customers._dynamodb, index_status._dynamodb = None, None, None
        index_events_lambda._sqs = None
        vendor_keys._dynamodb = vendor_keys._kms = secrets_cache._kms_client = None
        platform_keys.set_default_pool(None)
        usage_tracking.flush_vector_db_ops()

    # --- AWS -------------------------------------------------------------------
    def _call(self, client, operation, given):
        service = client.meta.service_model.service_name
        table = given.get("TableName") or next(iter(given.get("RequestItems", ())), None)
        if self.running:
            self.asked.append((self.running, service, operation, table, given.get("IndexName")))
        failure = self.broken.get((service, operation, table))
        if failure is not None:
            raise failure
        if service == "dynamodb":
            assert client.meta.endpoint_url == DYNAMODB_ENDPOINT, client.meta.endpoint_url
            return self._aws(client, operation, given)
        return getattr(self, f"_{service}_{operation}")(client, given)

    def _kms_Decrypt(self, client, given):
        if "EncryptionAlgorithm" in given:
            from test_sealed_keys import KEY_ID, OAEP, PRIVATE_KEY

            assert given["KeyId"] == KEY_ID
            return {"Plaintext": PRIVATE_KEY.decrypt(given["CiphertextBlob"], OAEP)}
        secret = json.loads(given["CiphertextBlob"])
        if secret["context"] != given.get("EncryptionContext", {}):
            raise client.exceptions.InvalidCiphertextException(
                {"Error": {"Code": "InvalidCiphertextException"}}, "Decrypt")
        return {"Plaintext": secret["plain"].encode()}

    def _secretsmanager_GetSecretValue(self, client, given):
        if given["SecretId"] not in self.secrets:
            raise client.exceptions.ResourceNotFoundException(
                {"Error": {"Code": "ResourceNotFoundException"}}, "GetSecretValue")
        return {"SecretString": self.secrets[given["SecretId"]]}

    def _sqs_SendMessage(self, client, given):
        assert given["QueueUrl"] == QUEUE_URL
        self.sent.append((json.loads(given["MessageBody"]), given.get("DelaySeconds", 0)))
        self.groups.append(given["MessageGroupId"])
        return {"MessageId": str(uuid.uuid4())}

    def _sqs_ReceiveMessage(self, client, given):
        assert given["QueueUrl"] == DEAD_URL and given["MessageSystemAttributeNames"] == ["SentTimestamp"]
        now, given_out = time.time(), []
        for receipt, letter in self.dead.items():
            if letter["hidden_until"] <= now and len(given_out) < given["MaxNumberOfMessages"]:
                letter["hidden_until"] = now + given["VisibilityTimeout"]
                given_out.append({"MessageId": receipt, "ReceiptHandle": receipt, "Body": letter["body"],
                                  "Attributes": {"SentTimestamp": str(int(letter["sent"] * 1000))}})
        return {"Messages": given_out} if given_out else {}

    def _sqs_DeleteMessage(self, client, given):
        assert given["QueueUrl"] == DEAD_URL
        del self.dead[given["ReceiptHandle"]]
        return {}

    def dies(self, body, *, sent):
        """A message in the dead letter queue that was sent at this time."""
        self.dead[f"dead-{uuid.uuid4().hex[:8]}"] = {
            "body": body if isinstance(body, str) else json.dumps(body), "sent": sent, "hidden_until": 0.0}

    def _sqs_ChangeMessageVisibility(self, client, given):
        self.waits.append((given["ReceiptHandle"], given["VisibilityTimeout"]))
        return {}

    def check_the_calls(self):
        names = {value: name for name, value in self.environment.items() if name.endswith("_TABLE")}
        for name, service, operation, table, index in set(self.asked):
            what = "/".join(filter(None, (names.get(table, table), index))) or "-"
            self.assertIn(operation, AWS_CALLS[name].get(service, {}).get(what, ()),
                          f"{name}: {service} {what}")
        for name, _, labels in self.metrics.written:
            self.assertFalse([value for value in labels.values() if "CU-" in value], name)
        self.assertFalse([line for line in self.log.lines if "CU-" in line])
        # Its errors quote the filter they are about, with the customer and the items in it.
        self.assertFalse([name for name in self.log.names if name.startswith("pymilvus")])

    def counted(self, name, **labels) -> float:
        """What a metric's points with these labels add up to."""
        return sum(value for written, value, dims in self.metrics.written
                   if written == name and labels.items() <= dims.items())

    def breaks(self, operation, table=None, *, service="dynamodb", code="InternalServerError"):
        """The call fails, as in an outage, until it is taken out of `broken`."""
        import botocore.exceptions

        where = (service, operation, table)
        self.broken[where] = botocore.exceptions.ClientError({"Error": {"Code": code}}, operation)
        return where

    # --- customers -------------------------------------------------------------
    def customer(self, *, vendor="voyage", key=True, cluster=True, index_chats=True, model=None) -> str:
        """A new customer, with a key at the vendor and a cluster of their own unless said otherwise."""
        customer = f"CU-{uuid.uuid4().hex[:12]}"
        self.preferences(customer, indexChats=index_chats, embeddingModel=model)
        if key:
            self.give_key(customer, vendor)
        endpoint, token = f"https://{self.host_of(customer)}", f"token-{customer}"
        if cluster == "sealed":
            # Sealed on the customer's device: one document, and no token beside it.
            from encoding_library.utils.sealed_keys import vector_db_aad
            from test_sealed_keys import seal

            self.put("CustomerVectorDBConfig", customerId=customer, vendor="ZILLIZ", endpoint=seal(
                json.dumps({"endpoint": endpoint, "token": token}), vector_db_aad(customer, "ZILLIZ")))
        elif cluster == "platform":
            # Assigned while they were on PAYGO.
            self.put("CustomerVectorDBConfig", customerId=customer, platformClusterId=PLATFORM_CLUSTER)
        elif cluster:
            self.put("CustomerVectorDBConfig", customerId=customer, vendor="ZILLIZ", endpoint=sealed(endpoint),
                     token=sealed(token))
        return customer

    @staticmethod
    def host_of(customer) -> str:
        """Of the customer's own cluster. It has the form of a public address, which the guard asks for."""
        return "93.184.{}.{}".format(*(int(part, 16) for part in (customer[3:5], customer[5:7])))

    def platform_cluster(self, *customers):
        """Makes the platform's cluster, and assigns it to customers who have one of their own by now."""
        self.put("SystemApiKeys", keyId=PLATFORM_CLUSTER, kind="VECTOR_DB", kindSort=f"ZILLIZ#ACTIVE#{PLATFORM_CLUSTER}",
                 aiVendor="ZILLIZ", tier="FREE", status="ACTIVE", encryptedKey=sealed("token", keyId=PLATFORM_CLUSTER),
                 encryptedEndpoint=sealed(f"https://{PLATFORM_HOST}", keyId=PLATFORM_CLUSTER))
        for customer in customers:
            self.dynamodb.update_item(TableName="CustomerVectorDBConfig", Key={"customerId": {"S": customer}},
                                      UpdateExpression="SET platformClusterId = :c",
                                      ExpressionAttributeValues={":c": {"S": PLATFORM_CLUSTER}})

    def preferences(self, customer, **settings):
        self.put("CustomerPreferences", customerId=customer, **{k: v for k, v in settings.items() if v is not None})

    def give_key(self, customer, vendor="voyage") -> str:
        name, key = {"voyage": "VOYAGE", "openai": "OPENAI"}[vendor], f"{vendor}-key-of-{customer}"
        self.put("CustomerVendorApiKeys", customerId=customer, aiVendor=name,
                 apiKey=sealed(key, customerId=customer, vendor=name))
        self.vendors.open(vendor, key, dims={"voyage": 1024, "openai": 1536}[vendor])
        return key

    def store(self, *entries):
        """The rows of conformance.library's items, as the proxy writes them."""
        for entry in entries:
            for what, row in entry.rows:
                self.source.put(what, row)

    def forget(self, *entries, only=lambda entry, what: True):
        """The proxy deletes its rows before it sends an event."""
        keys = {"conversation": ("customerId", "conversationId"), "message": ("conversationId", "messageId"),
                "memory": ("customerId", "memoryId"),
                "instruction": ("instructionId", "version"), "part": ("partId", "version")}
        for entry in entries:
            for what, row in entry.rows:
                if only(entry, what):
                    self.source.delete(what, {key: row[key] for key in keys[what]})

    def upsert(self, entry, **more) -> dict:
        return self.event("upsert", entry.partition, entry.kind, entry.key, entry.parent, **more)

    def save(self, *entries):
        """What the proxy does with items: their rows, then an event for each, which the indexer takes."""
        self.store(*entries)
        self.assertEqual([], self.deliver(*(self.upsert(entry) for entry in entries)))

    def put(self, table, **row):
        import records_fixtures

        self.dynamodb.put_item(TableName=table, Item={k: records_fixtures.attribute(v) for k, v in row.items()})

    def key_of(self, customer, vendor="voyage") -> str:
        return f"{vendor}-key-of-{customer}"

    # --- the Lambdas -------------------------------------------------------------
    def event(self, name, customer, kind=None, key=None, parent=None, **more) -> dict:
        message = {"v": 1, "event": name, "customerId": customer, "kind": kind, "itemKey": key, "parentKey": parent,
                   "occurredAt": "2026-12-27T17:00:00Z", **more}
        return {name: value for name, value in message.items() if value is not None}

    def deliver(self, *messages, seconds=175.0, tries=1) -> list[str]:
        """Has the indexer take the messages; which of them (m0, m1, ...) it gave back."""
        from handlers import index_events_lambda

        records = [{"messageId": f"m{n}", "receiptHandle": f"r{n}", "body": json.dumps(message),
                    "attributes": {"ApproximateReceiveCount": str(tries)}} for n, message in enumerate(messages)]
        with self.runs("indexer"):
            answer = index_events_lambda.handler({"Records": records}, Context(seconds))
        return [failure["itemIdentifier"] for failure in answer["batchItemFailures"]]

    def work(self, name, seconds=840.0) -> dict:
        from handlers import index_workers_lambda

        with self.runs(name):
            return getattr(index_workers_lambda, name)({}, Context(seconds))

    def status(self, customer) -> dict:
        """What the proxy is told of the customer's index, as it comes over the wire."""
        from handlers import index_status_lambda

        with self.runs("status"):
            return json.loads(json.dumps(index_status_lambda.handler({"customerId": customer}, Context(30))))

    @contextmanager
    def runs(self, name):
        self.running = name
        try:
            yield
        finally:
            self.running = None

    # --- what is stored ------------------------------------------------------------
    def words(self, customer, *terms, kind=None) -> list[str]:
        """The items the customer's words find, as the engine's search asks for them."""
        rows = self.postgres.run("rag_reader", """SELECT DISTINCT "key" FROM rag.rag_chunks WHERE "partition" = %s
            AND (%s::text IS NULL OR kind = %s) AND text ILIKE ALL(%s) ORDER BY 1""",
                                 (customer, kind, kind, [f"%{term}%" for term in terms]))
        return [key for key, in rows]

    def vectors(self, customer) -> list[tuple]:
        """(what it is labelled with, item key) of every vector of the customer, in every cluster: the kind and the
        model's family, or the collection of one from before there were labels."""
        out = []
        for cluster in self.clusters.values():
            for name in cluster.list_collections():
                for row in cluster._collection(name).rows:
                    if row["customer_id"] == customer:
                        key = next(row[f] for f in ("item_key", "message_key", "memory_key", "instruction_key", "part_key")
                                   if row.get(f))
                        out.append((f"{row['kind']} of {row['family']}" if "family" in row else name, key))
        return sorted(out)

    def queue(self, customer) -> list[dict]:
        rows = self.dynamodb.query(TableName="embedding-queue", KeyConditionExpression="pk = :p",
                                   ExpressionAttributeValues={":p": {"S": customer}}, ConsistentRead=True)["Items"]
        return [{name: next(iter(value.values())) for name, value in row.items()} for row in rows]

    def progress(self, customer) -> dict:
        """The row of the customer's deletion, {} without one."""
        row = self.dynamodb.get_item(TableName="embedding-queue", ConsistentRead=True, Key={
            "pk": {"S": f"deletion#{customer}"}, "sk": {"S": "deletion"}}).get("Item", {})
        return {name: next(iter(value.values())) for name, value in row.items()}

    def queued(self, customer) -> list[tuple]:
        return sorted((row["kind"], row["itemKey"], row["state"]) for row in self.queue(customer) if "itemKey" in row)
