"""The account's session from Electron (UA-630): the sidecar asks the host
socket for the partition's bearer and gets it fresh, or a coded refusal; it
never holds a refresh token and never prints the token."""
import base64
import secrets
import unittest

from hosts.mac import hostclient
from hosts.mac.tests.harness import FakeHost, Script, cleanup, short_dir

SESSION = {"token": "at-" + "x" * 40, "expiresAt": 1_900_000_000_000,
           "userAgent": "GenflowlyDesktop/0.4.3 runner/00000000-0000-4000-8000-000000000000"}


class AccountSessionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.token = base64.b64encode(secrets.token_bytes(32))
        cls.script = Script()
        cls.script.account_sessions["cust-1"] = SESSION
        cls.host = FakeHost(str(cls.base / "host.sock"), cls.token, cls.script).start()
        hostclient.install(hostclient.HostSocket(cls.host.socket_path, cls.token))

    @classmethod
    def tearDownClass(cls):
        hostclient.install(None)
        cls.host.stop()
        cleanup(cls.base)

    def test_a_signed_in_account_gets_its_token_expiry_and_user_agent(self):
        session = hostclient.account_session("cust-1")
        self.assertEqual(session, hostclient.AccountSession(SESSION["token"], SESSION["expiresAt"], SESSION["userAgent"]))
        self.assertEqual(self.script.account_asks[-1], "cust-1")
        self.assertNotIn(SESSION["token"], repr(session))
        self.assertNotIn(SESSION["token"], str(session))

    def test_the_async_helper_answers_the_same(self):
        import asyncio

        session = asyncio.run(hostclient.account_session_async("cust-1"))
        self.assertEqual(session.token, SESSION["token"])

    def test_this_mac_and_an_account_not_signed_in_are_refused_with_the_code(self):
        for partition in ("local", "cust-2"):
            with self.assertRaises(hostclient.AccountRefused) as refused:
                hostclient.account_session(partition)
            self.assertEqual((refused.exception.code, refused.exception.status), ("ACCOUNT_NOT_SIGNED_IN", 401))

    def test_a_call_without_a_partition_never_leaves(self):
        with self.assertRaises(hostclient.NoPartition):
            hostclient.account_session("")
