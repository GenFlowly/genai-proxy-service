"""The first connection to a customer's cluster, while DynamoDB, or KMS after
it, takes the request and never answers. Each case is a process of its own:
the clients are made when the module is imported."""
import json
import os
import socket
import subprocess
import sys
import threading
import unittest
from unittest import mock

from botocore.awsrequest import AWSResponse

from encoding_library.core.config import RagConfig
from encoding_library.utils import vector_db

HERE = os.path.dirname(os.path.abspath(__file__))
SECONDS = 0.4
DEADLINE = 1.0
TRIES = 4
# The tries, the waits between them, of 1, 2 and 4 seconds at most, and what else a call does: far from the driver's
# 60 seconds for each of its own.
MOST = 20.0
CALL = """
import base64, json, sys, time
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.net.time_limit import time_limit
from encoding_library.utils import sealed_keys, vector_db

if sys.argv[1] == "KMS":
    value = base64.b64encode(b"encrypted").decode()
    vector_db._config_item = lambda customer: {"customerId": customer, "vendor": "ZILLIZ", "endpoint": value, "token": value}
if sys.argv[1] == "KMS, sealed":
    from test_sealed_keys import seal
    value = seal("{}", sealed_keys.vector_db_aad("CU1", "ZILLIZ"))
    vector_db._config_item = lambda customer: {"customerId": customer, "vendor": "ZILLIZ", "endpoint": value}
began, error = time.monotonic(), ""
try:
    with time_limit(lambda: began + float(sys.argv[2]) - time.monotonic()):
        ZillizVectors(vector_db.get_milvus_client).keys("CU1", "memory")
except Exception as e:
    error = type(e).__name__
print(json.dumps({"seconds": time.monotonic() - began, "error": error}))
"""


class Silent:
    """A server that takes connections and says nothing."""

    def __init__(self):
        self.held: list = []
        self.socket = socket.create_server(("127.0.0.1", 0))
        self.url = "http://127.0.0.1:%d" % self.socket.getsockname()[1]
        threading.Thread(target=self._take, daemon=True).start()

    def _take(self):
        while True:
            try:
                self.held.append(self.socket.accept()[0])
            except OSError:
                return

    def close(self):
        self.socket.close()
        for connection in self.held:
            connection.close()


class FirstConnectionTest(unittest.TestCase):
    def test_a_call_with_a_deadline_ends_soon_after_it(self):
        for service in ("DYNAMODB", "KMS", "KMS, sealed"):
            with self.subTest(service=service):
                server = Silent()
                self.addCleanup(server.close)
                env = {**os.environ, "RAG_AWS_TIMEOUT_SECONDS": str(SECONDS), "AWS_ACCESS_KEY_ID": "test",
                       "AWS_SECRET_ACCESS_KEY": "test", "AWS_EC2_METADATA_DISABLED": "true",
                       "SEALING_KMS_KEY_ID": "arn:aws:kms:us-east-1:000000000000:key/test-sealing",
                       "PYTHONPATH": os.pathsep.join([HERE, *filter(None, sys.path)]),
                       f"AWS_ENDPOINT_URL_{service.partition(',')[0]}": server.url}
                done = subprocess.run([sys.executable, "-c", CALL, service, str(DEADLINE)], env=env, capture_output=True,
                                      text=True, timeout=3 * MOST)
                self.assertEqual(done.returncode, 0, done.stderr)
                said = json.loads(done.stdout.splitlines()[-1])
                self.assertEqual((said["error"], len(server.held)), ("ReadTimeoutError", TRIES), said)
                self.assertLess(said["seconds"], MOST)

    def test_both_clients_have_the_configured_limits(self):
        for name, client in (("dynamodb", vector_db.vector_db_table.meta.client), ("kms", vector_db.kms_client)):
            with self.subTest(client=name):
                config = client.meta.config
                self.assertEqual((config.connect_timeout, config.read_timeout), (RagConfig.aws_timeout_from_env(),) * 2)
                self.assertEqual((config.retries["mode"], config.retries["total_max_attempts"]), ("standard", TRIES))

    def test_a_short_throttle_is_survived(self):
        """The service refuses three requests, for want of capacity, and answers the fourth."""
        key = {"Key": {"customerId": "CU1"}}
        sent = {"Plaintext": "a2V5", "KeyId": "k"}
        for service, code, call, body, answer in (
                ("dynamodb", "ProvisionedThroughputExceededException", lambda: vector_db.vector_db_table.get_item(**key),
                 {"Item": {"vendor": {"S": "ZILLIZ"}}}, lambda got: got["Item"] == {"vendor": "ZILLIZ"}),
                ("kms", "ThrottlingException", lambda: vector_db.kms_client.decrypt(CiphertextBlob=b"sealed"),
                 sent, lambda got: got["Plaintext"] == b"key")):
            with self.subTest(service=service):
                client = {"dynamodb": vector_db.vector_db_table.meta.client, "kms": vector_db.kms_client}[service]
                asked = []

                def sender(request, **kwargs):
                    asked.append(request.url)
                    status, said = (400, {"__type": code}) if len(asked) < TRIES else (200, body)
                    response = AWSResponse(request.url, status, {"content-type": "application/x-amz-json-1.0"}, None)
                    response._content = json.dumps(said).encode()
                    return response

                client.meta.events.register("before-send", sender, unique_id="played")
                self.addCleanup(client.meta.events.unregister, "before-send", unique_id="played")
                with mock.patch.dict(os.environ, {"AWS_ACCESS_KEY_ID": "test", "AWS_SECRET_ACCESS_KEY": "test"}):
                    self.assertTrue(answer(call()))
                self.assertEqual(len(asked), TRIES)


if __name__ == "__main__":
    unittest.main()
