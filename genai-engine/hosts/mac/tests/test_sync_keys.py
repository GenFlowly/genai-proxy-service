"""Keys come down and go up (UA-634): after a pull, the sidecar asks the proxy
for the account's keys since its last ask, hands the blobs to Electron in one
call and records where and when each accepted key was set; then the keys set on
this Mac that the cloud lacks or has an older copy of are handed to Electron by
name to seal and upload, once. Against the fake sync server with a fake keys
route and the harness's fake host. Run with
`python -m unittest hosts.mac.tests.test_sync_keys`."""
import asyncio
import re
import sqlite3
import threading
import time
import unittest
from unittest.mock import patch

from fastapi.responses import JSONResponse

from hosts.mac import keys as vault_keys
from hosts.mac.sync import keys as cloud_keys
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.test_sync import NOW, P, Harness

load_tests = sandbox.whole_module(__name__)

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
        self.while_asked = lambda: None

    def respond(self, method, path, query, headers, text):
        match = _KEYS.match(path)
        if match is None:
            return super().respond(method, path, query, headers, text)
        self.asks.append({"deviceId": match.group(1), "since": query.get("since"), "auth": headers.get("authorization"),
                          "userAgent": headers.get("user-agent")})
        self.while_asked()
        return self.keys_reply


class _KeysTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self, server=FakeKeysServer, runner_id=MAC)
        self.server, self.script = self.h.server, self.h.script
        self.script.default_keys = set()
        vault_keys._cache.clear()
        cloud_keys.register(self.h.client)

    async def asyncTearDown(self):
        await self.h.client.stop()

    def sign_in(self):
        self.h.sign_in()

    async def settled(self):
        await self.h.settle()
        for _ in range(200):
            await asyncio.sleep(0.01)
            if not self.h.client._tasks and all(t.done() for t in asyncio.all_tasks() if t is not asyncio.current_task()):
                break

    def meta(self, namespace, vendor):
        return vault_keys.meta(P, namespace, vendor)

    def set_here(self, namespace, vendor, updated_at="2026-12-23T00:00:00Z", **fields):
        """A key saved on this Mac: its row and its vault entry."""
        vault_keys._write_meta(P, namespace, vendor, updatedAt=updated_at, setOn=vault_keys.device_name(), **fields)
        self.script.vault[(P, namespace, vendor)] = "mine"

    def accept_into_vault(self, items):
        for item in items:
            self.script.vault[(P, item["namespace"], item["name"])] = "stored"
        return {"accepted": [{"kind": i["kind"], "vendor": i["vendor"], **({"endpoint": "https://z.example"} if i["kind"] == "vectordb" else {})}
                             for i in items], "kept": []}


class KeysComeDownTest(_KeysTest):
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
        self.assertEqual(row[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:30:00Z", "the cloud's older copy was replaced by this Mac's")
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[0]["keys"]], ["openai"])

    async def test_keys_the_app_cant_take_now_are_asked_for_again_and_none_goes_up_over_them(self):
        self.set_here("llm", "openai", aiVendor="OPENAI")
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-22T00:00:00Z")
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI", "2026-12-23T06:00:00Z")], "now": "2026-12-24T12:00:00Z"})
        self.script.wrapped_answer = lambda items: JSONResponse({"code": "KEY_STORE_UNAVAILABLE"}, status_code=503)

        self.sign_in()
        await self.settled()

        self.assertEqual(len(self.script.wrapped_keys), 1)
        self.assertEqual(self.script.uploaded_keys, [], "the cloud's newer one isn't replaced by the older")
        self.assertNotIn(cloud_keys.CLOUD_UPDATED_AT, self.meta("llm", "openai"))
        self.script.wrapped_answer = self.accept_into_vault
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([ask["since"] for ask in self.server.asks], ["2026-12-22T00:00:00Z"] * 2)
        self.assertEqual(self.meta("llm", "openai")["updatedAt"], "2026-12-23T06:00:00Z")

    async def test_keys_the_app_refuses_are_not_handed_to_it_again(self):
        self.set_here("llm", "openai", aiVendor="OPENAI")
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI", "2026-12-23T06:00:00Z")], "now": "2026-12-24T12:00:00Z"})
        self.script.wrapped_answer = lambda items: JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        self.sign_in()
        await self.settled()
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-24T12:00:00Z")

    async def test_a_refused_ask_changes_nothing_and_an_empty_vault_asks_for_everything_again(self):
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-22T00:00:00Z")
        self.server.keys_reply = (403, {"code": "DEVICE_REVOKED"})

        self.sign_in()
        await self.settled()

        self.assertEqual(self.server.asks[0]["since"], None, "no key in the vault: the cursor is dropped")
        self.assertEqual(self.script.wrapped_keys, [])
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-22T00:00:00Z")
        self.assertEqual(self.h.status()["phase"], "idle", "the keys pull is no part of the sync's health")


class KeysAfterAnAttachTest(_KeysTest):
    """"Sync this Mac" deletes the account's key of a vendor before This Mac's takes its place, and may stop there."""

    async def asyncSetUp(self):
        self.script.wrapped_answer = self.accept_into_vault
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI"), key("llm", "CLAUDE")], "now": "2026-12-24T12:00:00Z"})
        self.sign_in()
        await self.settled()
        self.assertEqual(self.asked_from(), [None])

    def asked_from(self) -> list:
        return [ask["since"] for ask in self.server.asks]

    async def deleted_and_asked_again(self):
        del self.script.vault[(P, "llm", "openai")]
        vault_keys._cache.clear()
        await self.h.client.sync_now()
        await self.settled()

    async def test_a_key_deleted_on_the_way_comes_down_again_though_the_account_has_another(self):
        self.h.storage.attach_partition("local", P)
        await self.deleted_and_asked_again()
        self.assertEqual(self.asked_from(), [None, None])
        self.assertEqual({vendor for (partition, _, vendor) in self.script.vault if partition == P}, {"openai", "anthropic"})
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(self.asked_from()[2:], ["2026-12-24T12:00:00Z"], "only once")

    async def test_an_ask_that_runs_meanwhile_doesnt_keep_the_cursor(self):
        self.server.keys_reply = (200, {"keys": [], "now": "2026-12-24T13:00:00Z"})
        self.server.while_asked = lambda: self.h.storage.attach_partition("local", P)
        await self.h.client.sync_now()
        await self.settled()
        self.server.while_asked = lambda: None
        await self.deleted_and_asked_again()
        self.assertEqual(self.asked_from(), [None, "2026-12-24T12:00:00Z", None])

    async def test_another_accounts_attach_leaves_the_cursor(self):
        self.h.storage.attach_partition("local", "cust-other")
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(self.asked_from(), [None, "2026-12-24T12:00:00Z"])


class AskedOnceMoreTest(_KeysTest):
    """The question of "Sync this Mac" says which keys it replaces: also one set on the website since the last pull."""

    async def test_a_key_set_on_the_website_a_moment_ago_is_known(self):
        self.script.wrapped_answer = self.accept_into_vault
        self.sign_in()
        self.assertIsNone(await cloud_keys.answered_now(P), "the first ask is on its way: nobody waits for it here")
        await self.settled()
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI")], "now": "2026-12-24T12:05:00Z"})
        self.assertTrue(cloud_keys.answered(P))
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [])
        self.assertIs(await cloud_keys.answered_now(P), True)
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])
        self.assertEqual(len(self.server.asks), 2)

    async def test_an_ask_that_runs_and_had_its_answer_before_doesnt_stand_for_it(self):
        self.script.wrapped_answer = self.accept_into_vault
        self.sign_in()
        await self.settled()
        ask = cloud_keys._cloud_keys
        ask._task = asyncio.ensure_future(asyncio.sleep(0.05))
        ask._task.add_done_callback(ask._done)
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI")], "now": "2026-12-24T12:05:00Z"})
        self.assertIs(await cloud_keys.answered_now(P), True)
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])

    async def test_a_cloud_that_doesnt_say_now_may_have_one(self):
        self.sign_in()
        await self.settled()
        self.server.keys_reply = (503, {"code": "UNAVAILABLE"})
        self.assertIs(await cloud_keys.answered_now(P), False)
        self.assertTrue(cloud_keys.answered(P), "what it said before stands for everything else")
        await self.settled()
        never = cloud_keys._cloud_keys._task = asyncio.ensure_future(asyncio.sleep(60))
        self.addCleanup(never.cancel)
        with patch.object(cloud_keys, "ASK_WAIT_S", 0.05):
            self.assertIs(await asyncio.wait_for(cloud_keys.answered_now(P), 5), False)
        self.assertFalse(never.done(), "the ask goes on")
        never.cancel()
        cloud_keys._cloud_keys._task = None
        asked = len(self.server.asks)
        self.assertIs(await cloud_keys.answered_now("cust-other"), False)
        self.assertEqual(len(self.server.asks), asked, "an account that isn't in use is asked for nothing")
        self.h.sign_in("cached")
        self.assertIs(await cloud_keys.answered_now(P), False, "offline")


class KeysGoUpTest(_KeysTest):
    async def test_a_key_set_on_this_mac_the_cloud_lacks_goes_up_once_and_the_time_it_went_is_kept(self):
        self.set_here("llm", "openai", aiVendor="OPENAI")
        self.set_here("llm", "xai", aiVendor="xai")
        self.set_here("embedding", "voyage")
        self.set_here("vectordb", "zilliz", endpoint="https://z.example", webVendor="Zilliz")
        self.set_here("search", "tavily", authType="API_KEY", settings={"maxResults": "5"})
        vault_keys._write_meta(P, "llm", "anthropic", updatedAt="2026-12-23T00:00:00Z", setOn="Other Mac", aiVendor="CLAUDE")
        self.script.vault[(P, "llm", "anthropic")] = "theirs"
        vault_keys._write_meta(P, "llm", "google", updatedAt="2026-12-23T00:00:00Z", setOn=vault_keys.device_name(), aiVendor="GEMINI")

        self.sign_in()
        await self.settled()

        self.assertEqual(len(self.script.uploaded_keys), 1, "one call to the app for every key due")
        handed = self.script.uploaded_keys[0]
        self.assertEqual(handed["partition"], P)
        self.assertEqual(handed["keys"], [
            {"kind": "embedding", "vendor": "VOYAGE", "namespace": "embedding", "name": "voyage"},
            {"kind": "llm", "vendor": "OPENAI", "aiVendor": "OPENAI", "namespace": "llm", "name": "openai"},
            {"kind": "llm", "vendor": "xai", "aiVendor": "xai", "namespace": "llm", "name": "xai"},
            {"kind": "search", "vendor": "WEB_SEARCH", "namespace": "search", "name": "tavily", "settings": {"maxResults": "5"}},
            {"kind": "vectordb", "vendor": "Zilliz", "endpoint": "https://z.example", "namespace": "vectordb", "name": "zilliz"},
        ], "a key set elsewhere and one the vault no longer holds never go; no value travels")
        self.assertNotIn("mine", str(handed))
        for namespace, vendor in (("llm", "openai"), ("llm", "xai"), ("embedding", "voyage"), ("vectordb", "zilliz"), ("search", "tavily")):
            self.assertEqual(self.meta(namespace, vendor)[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:30:00Z", (namespace, vendor))
        self.assertNotIn(cloud_keys.CLOUD_UPDATED_AT, self.meta("llm", "anthropic"))

        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(len(self.script.uploaded_keys), 1, "the cloud has them now: nothing goes")

    async def test_a_key_the_app_put_in_the_vault_goes_up_with_the_run_it_asks_for_though_the_vault_was_listed_just_before(self):
        self.sign_in()
        await self.settled()
        with patch.object(vault_keys, "_CACHE_SEC", 3600):
            self.assertEqual(await vault_keys.stored_async(P), frozenset())
            self.set_here("llm", "openai", aiVendor="OPENAI")
            await self.h.client.sync_now()
            await self.settled()
        self.assertEqual([[key["vendor"] for key in call["keys"]] for call in self.script.uploaded_keys], [["OPENAI"]])

    async def test_a_key_the_cloud_has_a_newer_copy_of_comes_down_instead_and_an_older_cloud_copy_is_replaced(self):
        self.set_here("llm", "openai", "2026-12-23T00:00:00Z", aiVendor="OPENAI")
        self.set_here("llm", "xai", "2026-12-23T00:00:00Z", aiVendor="xai")
        self.script.wrapped_answer = lambda items: {
            "accepted": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items if i["vendor"] == "OPENAI"],
            "kept": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items if i["vendor"] != "OPENAI"]}
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI", "2026-12-23T06:00:00Z", "website"),
                                                 key("llm", "xai", "2026-12-22T00:00:00Z", "Other Mac")],
                                        "now": "2026-12-24T12:00:00Z"})

        self.sign_in()
        await self.settled()

        openai = self.meta("llm", "openai")
        self.assertEqual((openai["updatedAt"], openai["setOn"], openai[cloud_keys.CLOUD_UPDATED_AT]),
                         ("2026-12-23T06:00:00Z", "website", "2026-12-23T06:00:00Z"), "the cloud's newer key won here")
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[0]["keys"]], ["xai"], "only the key this Mac set later goes up")
        self.assertEqual(self.meta("llm", "xai")[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:30:00Z")

    async def test_a_key_the_app_sets_itself_waits_for_the_ask_that_runs_and_goes_up_over_what_it_brought(self):
        order = []
        self.set_here("llm", "openai", aiVendor="OPENAI")

        def upload(items):
            order.append(self.script.vault[(P, "llm", "openai")])
            return {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"], "uploadedAt": vault_keys.now_iso()} for i in items], "failed": []}

        async def confirmed():
            await cloud_keys.set_here(P, "llm", "openai")
            order.append("set here")
            self.script.vault[(P, "llm", "openai")] = "newer"

        self.script.upload_answer = upload
        self.sign_in()
        for _ in range(500):
            if cloud_keys._cloud_keys._task is not None:
                break
            await asyncio.sleep(0.001)
        await confirmed()
        self.assertEqual(order, ["mine", "set here"])
        self.assertEqual(self.meta("llm", "openai")["aiVendor"], "OPENAI", "the rest of the row stays")
        vault_keys._cache.clear()
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(order, ["mine", "set here", "newer"])

    async def test_a_key_the_app_sets_itself_waits_no_longer_than_the_app_does_and_then_writes_nothing(self):
        self.set_here("llm", "openai", aiVendor="OPENAI")
        before = self.meta("llm", "openai")
        never = cloud_keys._cloud_keys._task = asyncio.ensure_future(asyncio.sleep(60))
        self.addCleanup(never.cancel)
        with patch.object(cloud_keys, "SET_HERE_WAIT_S", 0.05):
            self.assertFalse(await asyncio.wait_for(cloud_keys.quiet(), 5), "the app hears so before it deletes the account's key")
            self.assertFalse(await asyncio.wait_for(cloud_keys.set_here(P, "llm", "openai"), 5))
        self.assertEqual(self.meta("llm", "openai"), before)
        self.assertFalse(never.done(), "the ask goes on")
        never.cancel()
        await asyncio.gather(never, return_exceptions=True)
        self.assertTrue(await cloud_keys.set_here(P, "llm", "openai"))

    async def test_this_macs_key_brings_its_own_address_and_this_macs_row_stays(self):
        theirs = {"endpoint": "https://website.example", "webVendor": "Zilliz", cloud_keys.CLOUD_UPDATED_AT: "2026-12-20T00:00:00Z"}
        for its, address in (({"endpoint": "https://this-mac.example", "webVendor": "Zilliz"}, "https://this-mac.example"), ({}, None)):
            vault_keys._write_meta(P, "vectordb", "zilliz", updatedAt="2026-12-20T00:00:00Z", setOn="website", **theirs)
            vault_keys._write_meta("local", "vectordb", "zilliz", updatedAt="2026-12-19T00:00:00Z", setOn="Here", **its)
            before = vault_keys.meta("local", "vectordb", "zilliz")
            self.assertTrue(await cloud_keys.set_here(P, "vectordb", "zilliz"))
            row = self.meta("vectordb", "zilliz")
            self.assertEqual((row.get("endpoint"), row["setOn"], row[cloud_keys.CLOUD_UPDATED_AT]),
                             (address, vault_keys.device_name(), "2026-12-20T00:00:00Z"))
            self.assertGreater(row["updatedAt"], "2026-12-24", "set now, so it goes up")
            self.assertEqual(cloud_keys.upload_item(row) is None, address is None, "without an address it goes nowhere")
            self.assertEqual(vault_keys.meta("local", "vectordb", "zilliz"), before)
            vault_keys._drop_meta("local", "vectordb", "zilliz")

    def told(self):
        status = self.h.client.status()
        return status["keysAsked"], cloud_keys.answered(P), status["unregistered"]

    def leave(self):
        self.h.client.account(mode="local", partition=None, user=None, runner_id=MAC)

    async def test_what_the_cloud_has_is_known_from_the_first_ask_after_each_sign_in_and_the_app_hears_of_it(self):
        asking, known = (False, None, False), (True, True, False)

        def server(vendor):
            self.server.keys_reply = (200, {"keys": [key("llm", vendor)], "now": "2026-12-24T12:00:00Z"})

        # An earlier version kept its cursor over a sign-out: it says nothing of this one.
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-01T00:00:00Z")
        self.script.wrapped_answer = self.accept_into_vault
        server("OPENAI")
        self.sign_in()
        self.assertEqual(self.told(), asking)
        await self.settled()
        self.assertEqual(self.told(), known)
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])
        self.assertTrue(self.h.sink.statuses[-1]["keysAsked"], "the last status the app got says so")

        self.sign_in()
        self.assertEqual(self.told(), known, "still the same account")
        await self.settled()
        self.leave()
        server("CLAUDE")
        self.sign_in()
        self.assertEqual(self.told(), asking, "set on the website while it was signed out")
        await self.settled()
        self.assertEqual([ask["since"] for ask in self.server.asks], [None, "2026-12-24T12:00:00Z", None],
                         "a key typed here before the first ask doesn't stand for those a sign-out deleted")
        self.assertIn({"namespace": "llm", "vendor": "anthropic"}, cloud_keys.in_cloud(self.h.storage, P))

    async def test_a_cloud_that_refuses_or_cant_be_reached_leaves_it_unknown_and_nobody_waits_for_it(self):
        self.server.keys_reply = (404, {"code": "DEVICE_NOT_FOUND"})
        self.sign_in()
        await self.settled()
        self.assertEqual(self.told(), (True, False, True))
        self.assertTrue(self.h.sink.statuses[-1]["unregistered"], "the app hears that this Mac isn't registered")

        # The app registered it: asked anew, and not taken for refused meanwhile.
        self.server.keys_reply = (200, {"keys": [], "now": "2026-12-24T12:00:00Z"})
        self.h.client.local_changed()
        self.assertEqual(self.told(), (False, None, False))
        await self.h.client.run("change")
        await self.settled()
        self.assertEqual(self.told(), (True, True, False))
        self.server.keys_reply = (503, {"code": "UNAVAILABLE"})
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual(self.told(), (True, True, False), "what the cloud said stands")

        self.leave()
        self.server.drops = 1_000
        self.sign_in()
        self.assertEqual(self.told(), (False, None, False))
        await self.h.settle()
        self.assertEqual(self.told(), (True, False, False), "no run got through")
        self.h.sign_in("cached")
        self.assertEqual(self.told(), (True, False, False))
        self.assertIs(cloud_keys.answered("cust-other"), False, "an account that isn't in use")

    async def test_an_ask_that_ends_after_the_account_left_says_nothing_of_what_the_cloud_has(self):
        def leave(items):
            self.h.client._mode = "local"
            return self.accept_into_vault(items)

        self.script.wrapped_answer = leave
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI")], "now": "2026-12-24T12:00:00Z"})
        self.sign_in()
        await self.settled()
        self.assertEqual(len(self.script.wrapped_keys), 1)
        self.h.client._mode = "signedIn"
        self.assertIsNone(cloud_keys.answered(P))

    async def test_a_store_that_another_write_holds_neither_stops_the_loop_nor_hides_the_answer_nor_a_sign_out(self):
        self.sign_in()
        await self.settled()
        self.leave()
        self.sign_in()
        await self.h.settle()
        ask = cloud_keys._cloud_keys
        await asyncio.gather(*([ask._task] if ask._task else []))
        ask._answered = None
        held = sqlite3.connect(self.h.storage.db.path, isolation_level=None, check_same_thread=False)
        self.addCleanup(held.close)
        held.execute("BEGIN IMMEDIATE")
        try:
            running = asyncio.ensure_future(ask._ask(P))
            longest, last = 0.0, time.monotonic()
            for _ in range(40):
                await asyncio.sleep(0.01)
                longest, last = max(longest, time.monotonic() - last), time.monotonic()
            self.assertFalse(running.done(), "its cursor waits for the store")
            self.leave()
            self.assertEqual(self.h.client.status()["phase"], "signedOut")
            self.assertLess(max(longest, time.monotonic() - last), 2.0)
        finally:
            held.execute("ROLLBACK")
        await running

    async def test_a_removal_of_the_account_ends_the_ask_that_runs_and_nothing_of_it_is_written_afterwards(self):
        writing, go_on = threading.Event(), threading.Event()
        write = vault_keys._write_meta

        def slow(*args, **fields):
            writing.set()
            go_on.wait(10)
            write(*args, **fields)

        self.script.wrapped_answer = self.accept_into_vault
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI"), key("llm", "CLAUDE")], "now": "2026-12-24T12:00:00Z"})
        with patch.object(vault_keys, "_write_meta", slow):
            self.sign_in()
            await asyncio.to_thread(writing.wait, 10)
            # Signed out first or not, the ask is still the account's.
            self.leave()
            leaving = asyncio.ensure_future(self.h.client.leave(P))
            await asyncio.sleep(0.05)
            self.assertFalse(leaving.done(), "the row being written is waited for")
            go_on.set()
            await leaving
        self.h.storage.remove_partition(P, delete_workflows=lambda ids: None)
        await self.settled()
        self.assertEqual(self.h.storage.query(P, vault_keys.TABLE), [])
        self.assertIsNone(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)))
        self.assertEqual(len(self.server.asks), 1)

    async def test_a_cursor_that_cant_be_kept_is_asked_from_again_and_the_keys_go_up_all_the_same(self):
        self.set_here("llm", "openai", aiVendor="OPENAI")
        with patch.object(self.h.storage.db, "swap_meta", side_effect=sqlite3.OperationalError("database is locked")):
            self.sign_in()
            await self.settled()
        self.assertEqual((self.told(), len(self.script.uploaded_keys)), ((True, True, False), 1))
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([ask["since"] for ask in self.server.asks], [None, None])

    async def test_the_keys_a_sign_out_would_lose_are_the_ones_the_cloud_has_no_copy_of_or_an_older_one(self):
        def named(partition=P):
            return sorted((k["namespace"], k["vendor"]) for k in cloud_keys.in_cloud(self.h.storage, partition))

        cloud = {cloud_keys.CLOUD_UPDATED_AT: "2026-12-20T00:00:00Z"}
        self.set_here("llm", "openai")
        self.assertEqual(named(), [], "set here, never sent")
        self.set_here("llm", "openai", **cloud)
        self.assertEqual(named(), [], "changed here since the cloud's copy")
        self.set_here("llm", "openai", "2026-12-20T00:00:00Z", **cloud)
        self.set_here("embedding", "voyage", "2026-12-19T00:00:00Z", **cloud)
        self.set_here("vectordb", "zilliz")
        self.assertEqual(named(), [("embedding", "voyage"), ("llm", "openai")])
        self.assertEqual(named("cust-other"), [], "another account's keys are none of its own")

    async def test_a_key_the_cloud_refuses_waits_for_a_change_here_and_a_passing_failure_is_tried_again(self):
        self.set_here("llm", "openai", "2026-12-23T00:00:00Z", aiVendor="OPENAI")
        self.set_here("llm", "xai", "2026-12-23T00:00:00Z", aiVendor="xai")
        self.script.upload_answer = lambda items: {"uploaded": [], "failed": [
            {"kind": "llm", "vendor": "OPENAI", "code": "KEY_REJECTED", "permanent": True},
            {"kind": "llm", "vendor": "xai", "code": "KEY_VALIDATION_UNAVAILABLE", "permanent": False}]}

        self.sign_in()
        await self.settled()
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[0]["keys"]], ["openai", "xai"])
        self.assertEqual(self.meta("llm", "openai")[cloud_keys.CLOUD_REFUSED_AT], "2026-12-23T00:00:00Z")
        self.assertNotIn(cloud_keys.CLOUD_REFUSED_AT, self.meta("llm", "xai"))

        self.script.upload_answer = lambda items: {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"], "uploadedAt": "2026-12-24T12:40:00Z"} for i in items], "failed": []}
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[1]["keys"]], ["xai"], "the refused key waits, the other goes again")

        vault_keys._write_meta(P, "llm", "openai", updatedAt="2026-12-23T09:00:00Z", setOn=vault_keys.device_name())
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[2]["keys"]], ["openai"], "changed here: it goes again")
        self.assertEqual(self.meta("llm", "openai")[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:40:00Z")


if __name__ == "__main__":
    unittest.main()
