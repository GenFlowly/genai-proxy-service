"""Keys come down (UA-634): after a pull, the sidecar asks the proxy for the
account's keys since its last ask, hands the blobs to Electron in one call and
records where and when each accepted key was set. Against the fake sync server
with a fake keys route and the harness's fake host. Run with
`python -m unittest hosts.mac.tests.test_sync_keys`."""
import asyncio
import os
import re
import secrets
import tempfile
import unittest

from hosts.mac import hostclient
from hosts.mac import keys as vault_keys
from hosts.mac.sync import keys as cloud_keys
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.harness import FakeHost, Script
from hosts.mac.tests.test_sync import NOW, P, USER, Harness

MAC = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
_KEYS = re.compile(r"^/api/v1/devices/([^/]+)/keys$")


def blob(kind: str, vendor: str, device_id: str = MAC) -> dict:
    return {"v": 1, "deviceKeyId": "dk-1", "ephemeralPublicKey": "ZXBo", "iv": "aXY=", "ciphertext": "Y3Q=",
            "aad": f"gfy-device-key:v1\n{P}\n{device_id}\n{kind}\n{vendor}"}


def key(kind: str, vendor: str, updated_at: str = "2026-12-20T00:00:00Z", set_on: str = "website") -> dict:
    return {"kind": kind, "vendor": vendor, "updatedAt": updated_at, "setOn": set_on, "blob": blob(kind, vendor)}


class FakeKeysServer(FakeSyncServer):
    """The sync route as before, plus the proxy's device keys route."""

    def __init__(self, clock):
        super().__init__(clock)
        self.asks: list[dict] = []
        self.keys_reply = (200, {"keys": [], "now": "2026-12-24T12:00:00Z"})

    def respond(self, method, path, query, headers, text):
        match = _KEYS.match(path)
        if match is None:
            return super().respond(method, path, query, headers, text)
        self.asks.append({"deviceId": match.group(1), "since": query.get("since"), "auth": headers.get("authorization"),
                          "userAgent": headers.get("user-agent")})
        return self.keys_reply


class KeysComeDownTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self)
        self.server = FakeKeysServer(clock=self.h.clock).start()
        self.addCleanup(self.server.stop)
        self.script = Script()
        self.script.default_keys = set()
        socket_dir = tempfile.mkdtemp(prefix="engk", dir="/tmp")
        token = secrets.token_bytes(16)
        self.host = FakeHost(os.path.join(socket_dir, "h.sock"), token, self.script).start()
        self.addCleanup(self.host.stop)
        hostclient.install(hostclient.HostSocket(self.host.socket_path, token))
        cloud_keys.register(self.h.client)

    async def asyncTearDown(self):
        await self.h.client.stop()

    def sign_in(self):
        self.h.client.account(mode="signedIn", partition=P, user=USER, app_version="1.0.0", runner_id=MAC,
                              api_origin=self.server.url)

    async def settled(self):
        await self.h.settle()
        for _ in range(200):
            await asyncio.sleep(0.01)
            if not self.h.client._tasks and all(t.done() for t in asyncio.all_tasks() if t is not asyncio.current_task()):
                break

    def meta(self, namespace, vendor):
        return vault_keys.meta(P, namespace, vendor)

    def accept_into_vault(self, items):
        for item in items:
            self.script.vault[(P, item["namespace"], item["name"])] = "stored"
        return {"accepted": [{"kind": i["kind"], "vendor": i["vendor"], **({"endpoint": "https://z.example"} if i["kind"] == "vectordb" else {})}
                             for i in items], "kept": []}

    async def test_asks_for_everything_first_hands_the_blobs_over_once_and_records_where_each_key_was_set(self):
        self.script.wrapped_answer = self.accept_into_vault
        self.server.keys_reply = (200, {"keys": [
            key("llm", "CLAUDE", "2026-12-20T00:00:00Z", "website"),
            key("embedding", "VOYAGE", "2026-12-19T00:00:00Z", "Other Mac"),
            key("vectordb", "Zilliz", "2026-12-18T00:00:00Z", "website"),
            key("search", "WEB_SEARCH", "2026-12-17T00:00:00Z", "website"),
            key("tool", "GITHUB"),
        ], "now": "2026-12-24T12:00:00Z"})

        self.sign_in()
        await self.settled()

        self.assertEqual(len(self.server.asks), 1)
        ask = self.server.asks[0]
        self.assertEqual((ask["deviceId"], ask["since"], ask["auth"]), (MAC, None, "Bearer token-1"))
        self.assertIn(f"runner/{MAC}", ask["userAgent"])
        self.assertEqual(len(self.script.wrapped_keys), 1, "one call to the app for every key")
        handed = self.script.wrapped_keys[0]
        self.assertEqual(handed["partition"], P)
        self.assertEqual([(k["namespace"], k["name"], k["kind"], k["vendor"]) for k in handed["keys"]],
                         [("llm", "anthropic", "llm", "CLAUDE"), ("embedding", "voyage", "embedding", "VOYAGE"),
                          ("vectordb", "zilliz", "vectordb", "Zilliz"), ("search", "tavily", "search", "WEB_SEARCH")])
        self.assertEqual(handed["keys"][0]["blob"], blob("llm", "CLAUDE"))
        self.assertEqual((handed["keys"][0]["label"], handed["keys"][0]["setHere"], handed["keys"][0]["localUpdatedAt"]),
                         ("Anthropic", False, None))
        self.assertEqual(handed["keys"][1]["label"], "Voyage")
        llm = self.meta("llm", "anthropic")
        self.assertEqual((llm["updatedAt"], llm["setOn"], llm["aiVendor"]), ("2026-12-20T00:00:00Z", "website", "CLAUDE"))
        self.assertEqual(self.meta("embedding", "voyage")["setOn"], "Other Mac")
        vector = self.meta("vectordb", "zilliz")
        self.assertEqual((vector["webVendor"], vector["endpoint"]), ("Zilliz", "https://z.example"))
        self.assertEqual(self.meta("search", "tavily")["authType"], "API_KEY")
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-24T12:00:00Z")

        self.server.keys_reply = (200, {"keys": [], "now": "2026-12-24T12:05:00Z"})
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(self.server.asks[-1]["since"], "2026-12-24T12:00:00Z", "the next ask is from the last now")
        self.assertEqual(len(self.script.wrapped_keys), 1, "nothing to hand over, no call")
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-24T12:05:00Z")

    async def test_a_kept_key_keeps_its_row_and_the_mac_says_which_keys_it_set_itself(self):
        vault_keys._write_meta(P, "llm", "openai", updatedAt="2026-12-23T00:00:00Z", setOn=vault_keys.device_name(), aiVendor="OPENAI")
        self.script.vault[(P, "llm", "openai")] = "mine"
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-22T00:00:00Z")
        self.script.wrapped_answer = lambda items: {"accepted": [], "kept": [{"kind": "llm", "vendor": "OPENAI"}]}
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI", "2026-12-22T12:00:00Z")], "now": "2026-12-24T12:00:00Z"})

        self.sign_in()
        await self.settled()

        self.assertEqual(self.server.asks[0]["since"], "2026-12-22T00:00:00Z", "the vault has a key, so the ask is from the cursor")
        handed = self.script.wrapped_keys[0]["keys"][0]
        self.assertEqual((handed["localUpdatedAt"], handed["setHere"]), ("2026-12-23T00:00:00Z", True))
        row = self.meta("llm", "openai")
        self.assertEqual((row["updatedAt"], row["setOn"]), ("2026-12-23T00:00:00Z", vault_keys.device_name()))

    async def test_a_refused_ask_changes_nothing_and_an_empty_vault_asks_for_everything_again(self):
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-22T00:00:00Z")
        self.server.keys_reply = (403, {"code": "DEVICE_REVOKED"})

        self.sign_in()
        await self.settled()

        self.assertEqual(self.server.asks[0]["since"], None, "no key in the vault: the cursor is dropped")
        self.assertEqual(self.script.wrapped_keys, [])
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-22T00:00:00Z")
        self.assertEqual(self.h.status()["phase"], "idle", "the keys pull is no part of the sync's health")


if __name__ == "__main__":
    unittest.main()
