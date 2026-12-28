"""A call to Electron's host socket is signed for a partition, or never leaves."""
import base64
import secrets
import unittest

from hosts.mac import hostclient
from hosts.mac.tests.harness import FakeCloud, FakeHost, Script, cleanup, short_dir


class HostSocketTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.token = base64.b64encode(secrets.token_bytes(32))
        cls.script = Script()
        cls.host = FakeHost(str(cls.base / "host.sock"), cls.token, cls.script).start()
        cls.socket = hostclient.HostSocket(cls.host.socket_path, cls.token)

    @classmethod
    def tearDownClass(cls):
        cls.host.stop()
        cleanup(cls.base)

    def test_a_call_arrives_signed_for_its_partition(self):
        self.script.cloud = FakeCloud(None, "99999999-9999-4999-8999-999999999999")
        with self.socket.client(partition="cust-1") as client:
            self.assertEqual(client.get("/cloud/anything").json(), {"code": "CLOUD_NOT_ALLOWED"})
        self.assertEqual(self.script.cloud.refused, ["GET /anything"])

    def test_a_call_without_a_partition_never_leaves(self):
        with self.socket.client(partition="") as client, self.assertRaises(hostclient.NoPartition):
            client.get("/cloud/health")


if __name__ == "__main__":
    unittest.main()
