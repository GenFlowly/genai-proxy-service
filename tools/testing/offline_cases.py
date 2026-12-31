"""The tests of offline.py. Every test package runs them on itself, by importing them: the setting is gone there when
its import is."""
import os
import socket
import subprocess
import sys
import unittest

# Of the package's own import: one made here would come after its other modules, and their clients.
offline = sys.modules["offline"]
AWS_URL = "http://127.0.0.1:2"


class OfflineCase(unittest.TestCase):
    def setUp(self):
        self.addCleanup(offline.asked.__delitem__, slice(len(offline.asked), None))


class StaysHereTest(OfflineCase):
    def test_a_test_that_asks_for_another_machine_fails_even_where_errors_are_caught(self):
        stream, datagrams = (socket.socket(socket.AF_INET, kind) for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM))
        stream.settimeout(1)
        self.addCleanup(stream.close)
        self.addCleanup(datagrams.close)
        for ask in (lambda: socket.create_connection(("api.example.com", 443)),
                    lambda: stream.connect(("192.0.2.1", 443)),
                    lambda: datagrams.sendto(b"", ("192.0.2.1", 53))):
            with self.assertRaises(offline.ReachedOut):
                try:
                    ask()
                except Exception:
                    pass

    def test_a_call_that_no_test_waits_for_ends_the_run_with_an_error(self):
        run = "import offline, threading, unittest\n" \
              "class Quiet(unittest.TestCase):\n" \
              "    def test_it(self):\n" \
              "        asks = threading.Thread(target=__import__('socket').create_connection, args=(('192.0.2.1', 443),))\n" \
              "        asks.start(), asks.join()\n" \
              "unittest.main()"
        said = subprocess.run([sys.executable, "-c", run], capture_output=True, text=True, env={**os.environ, "PYTHONPATH": os.path.dirname(offline.__file__)})
        self.assertIn("\nOK\n", said.stderr)
        self.assertIn("\n  __main__.Quiet.test_it asked for 192.0.2.1\n", said.stderr)
        self.assertEqual(said.returncode, 1)

    def test_this_machine_is_reached(self):
        with socket.create_server(("127.0.0.1", 0)) as server:
            socket.create_connection(("localhost", server.getsockname()[1])).close()

    def test_a_process_that_a_test_starts_has_no_aws_login_either(self):
        said = subprocess.run([sys.executable, "-c", "import os; print(os.environ['AWS_ENDPOINT_URL'], os.environ.get('AWS_PROFILE'))"],
                              capture_output=True, text=True, check=True)
        self.assertEqual(said.stdout.split(), [AWS_URL, "None"])

    def test_no_login_of_the_shell_is_left(self):
        self.assertEqual({name for name in os.environ if name.startswith("AWS_")} & {"AWS_PROFILE", "AWS_SESSION_TOKEN", "AWS_ROLE_ARN"}, set())


class AwsStaysHereTest(OfflineCase):
    """For the packages that have boto3."""

    def test_a_client_of_aws_has_nobodys_login_and_an_address_that_answers_nothing(self):
        import boto3

        for client in (boto3.client("dynamodb", region_name="us-east-1"), boto3.resource("dynamodb").meta.client, boto3.client("s3"), boto3.client("kms")):
            self.assertEqual(client.meta.endpoint_url, AWS_URL)
            self.assertEqual(client._request_signer._credentials.access_key, "test")

    def test_a_call_to_aws_fails_the_test_even_where_errors_are_caught(self):
        import boto3

        with self.assertRaises(offline.ReachedOut):
            try:
                boto3.client("dynamodb").list_tables()
            except Exception:
                pass


class GrpcStaysHereTest(unittest.TestCase):
    def test_a_grpc_channel_to_another_machine_ends_here(self):
        import grpc

        with grpc.insecure_channel("192.0.2.1:443") as channel:
            with self.assertRaises(grpc.RpcError) as failed:
                channel.unary_unary("/none/none")(b"", timeout=10)
        self.assertIn("127.0.0.1:1", failed.exception.details())
