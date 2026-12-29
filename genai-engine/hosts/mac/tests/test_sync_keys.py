"""Keys come down and go up (UA-634): after a pull, the sidecar asks the proxy
for the account's keys since its last ask, hands the blobs to Electron in one
call and records where and when each accepted key was set; then the keys set on
this Mac that the cloud lacks or has an older copy of are handed to Electron by
name to seal and upload, once. Against the fake sync server with a fake keys
route and the harness's fake host. Run with
`python -m unittest hosts.mac.tests.test_sync_keys`."""
import ast
import asyncio
import contextlib
import datetime
import itertools
import re
import sqlite3
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.responses import JSONResponse
from items import common

import ports
from hosts.mac import keys as vault_keys
from hosts.mac.clock import CloudClock
from hosts.mac.sync import keys as cloud_keys
from hosts.mac.sync.rows import after
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.test_sync import NOW, P, Harness
from ports import clock

load_tests = sandbox.whole_module(__name__)

MAC = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
_KEYS = re.compile(r"^/api/v1/devices/([^/]+)/keys$")


def write_row(partition: str, namespace: str, vendor: str, **fields) -> None:
    vault_keys.change_row(partition, namespace, vendor, lambda _row: fields)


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
        self.asks.append({"deviceId": match.group(1), "since": query.get("since"), "again": query.get("again"), "auth": headers.get("authorization"),
                          "userAgent": headers.get("user-agent")})
        self.while_asked()
        status, body = self.keys_reply() if callable(self.keys_reply) else self.keys_reply
        since = query.get("since")
        if status == 200 and since:
            again = query.get("again", "").split(",")
            body = {**body, **{name: [k for k in body.get(name, []) if after(k["updatedAt"], since) or f"{k['kind']}/{k['vendor']}" in again]
                               for name in ("keys", "undelivered")}}
        return status, body


class _KeysTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self, server=FakeKeysServer, runner_id=MAC)
        self.server, self.script = self.h.server, self.h.script
        self.script.default_keys = set()
        # The cloud's clock, a second later with everything it does.
        self.seconds = 0
        vault_keys._cache.clear()
        cloud_keys.register(self.h.client)

    async def asyncTearDown(self):
        await self.h.client.stop()

    def cloud_time(self) -> str:
        self.seconds += 1
        return self.at(self.seconds)

    def at(self, seconds: int) -> str:
        return (datetime.datetime(2026, 12, 24, 12) + datetime.timedelta(seconds=seconds)).isoformat(timespec="milliseconds") + "Z"

    def clock(self, seconds_off: int):
        """This Mac's clock, that far from the cloud's, for as long as this is held."""
        return patch.object(common, "now_iso", lambda: self.at(self.seconds + seconds_off))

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
        write_row(P, namespace, vendor, updatedAt=updated_at, setOn=vault_keys.device_name(), **fields)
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

    async def test_a_key_that_cant_be_handed_over_is_asked_for_by_its_name_without_the_ones_set_after_it(self):
        self.script.wrapped_answer = self.accept_into_vault
        stuck, later = key("llm", "OPENAI", "2026-12-20T00:00:00Z"), key("llm", "xai", "2026-12-21T00:00:00Z")
        held_back = {"kind": stuck["kind"], "vendor": stuck["vendor"], "updatedAt": stuck["updatedAt"]}
        for minute, answer in enumerate(({"keys": [later], "undelivered": [held_back]}, {"keys": [later], "undelivered": [held_back]},
                                         {"keys": [stuck, later], "undelivered": []}, {"keys": [stuck, later], "undelivered": []})):
            self.server.keys_reply = (200, {**answer, "now": f"2026-12-24T12:0{minute}:00Z"})
            await self.h.client.sync_now() if minute else self.sign_in()
            await self.settled()
        self.assertEqual([(ask["since"], ask["again"]) for ask in self.server.asks],
                         [(None, None), ("2026-12-24T12:00:00Z", "llm/OPENAI"), ("2026-12-24T12:01:00Z", "llm/OPENAI"), ("2026-12-24T12:02:00Z", None)])
        self.assertEqual([[k["vendor"] for k in call["keys"]] for call in self.script.wrapped_keys], [["xai"], ["OPENAI"]])

    async def test_a_kept_key_keeps_its_row_and_the_mac_says_which_keys_it_set_itself(self):
        write_row(P, "llm", "openai", updatedAt="2026-12-23T00:00:00Z", setOn=vault_keys.device_name(), aiVendor="OPENAI")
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
        self.assertEqual((row["updatedAt"], row["setOn"], row[cloud_keys.CLOUD_UPDATED_AT]),
                         ("2026-12-24T12:00:00Z", vault_keys.device_name(), "2026-12-24T12:00:00Z"), "the cloud's older copy was replaced by this Mac's")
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

    async def test_a_hugging_face_and_a_web_search_key_removed_in_settings_stay_removed(self):
        self.server.keys_reply = (200, {"keys": [key("embedding", "HUGGINGFACE"), key("search", "WEB_SEARCH")], "now": "2026-12-20T00:00:30Z"})
        self.script.wrapped_answer = self.accept_into_vault
        self.sign_in()
        await self.settled()
        self.assertEqual(set(self.script.vault), {(P, "embedding", "huggingface"), (P, "search", "tavily")})
        with patch.object(vault_keys, "identity_of", lambda _request: SimpleNamespace(partition=P)):
            await vault_keys.delete_embedding_key("HUGGINGFACE", None)
        await vault_keys.delete_web_search(P)
        for _ in range(2):
            await self.h.client.sync_now()
            await self.settled()
        self.assertEqual(self.server.asks[-1]["since"], None, "no key in the vault: the cloud tells of both again")
        self.assertEqual(self.script.vault, {})

    async def test_a_refused_ask_changes_nothing_and_an_empty_vault_asks_for_everything_again(self):
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), "2026-12-22T00:00:00Z")
        self.server.keys_reply = (403, {"code": "DEVICE_REVOKED"})

        self.sign_in()
        await self.settled()

        self.assertEqual(self.server.asks[0]["since"], None, "no key in the vault: the cursor is dropped")
        self.assertEqual(self.script.wrapped_keys, [])
        self.assertEqual(self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P)), "2026-12-22T00:00:00Z")
        self.assertEqual(self.h.status()["phase"], "idle", "the keys pull is no part of the sync's health")


class AClockOnceWrongTest(_KeysTest):
    """A key's time is the cloud's once the cloud answered about it, whatever this Mac's clock said when it was typed here."""

    AHEAD = "2027-12-24T12:00:00Z"
    BEHIND = "2025-12-24T12:00:00Z"
    OPENAI = (P, "llm", "openai")

    def setUp(self):
        super().setUp()
        # What the account has: the value, the cloud's time of it and where it was set.
        self.cloud: tuple | None = None
        self.uploads: list[str] = []
        # What each upload said it may take the place of.
        self.known: list[str | None] = []
        # The name the cloud has of this Mac, where that isn't the one it goes by now.
        self.registered: str | None = None
        self.server.keys_reply = self.delivered
        self.script.wrapped_answer = self.taken
        self.script.upload_answer = self.stored

    def on_the_website(self, value):
        self.cloud = (value, self.cloud_time(), "website")

    def delivered(self):
        now = self.cloud_time()
        return 200, {"keys": [key("llm", "OPENAI", *self.cloud[1:])] if self.cloud else [], "now": now, "undelivered": []}

    def unreadable(self):
        """The cloud has the key and can't hand it over."""
        return 200, {"keys": [], "now": self.cloud_time(), "undelivered": [{"kind": "llm", "vendor": "OPENAI", "updatedAt": self.cloud[1]}]}

    def taken(self, items):
        return self.decided(items)()

    def decided(self, items):
        """As the app does it (desktop-app/src/engine/deviceKeys.ts): what the vault has decides, and then it writes."""
        (item,), here, theirs = items, self.script.vault.get(self.OPENAI), self.cloud[0]
        its = {"kind": item["kind"], "vendor": item["vendor"]}
        if here == theirs:
            return lambda: {"accepted": [], "kept": [{**its, "same": True}]}
        if here is not None and item["localUpdatedAt"] and after(item["localUpdatedAt"], item["updatedAt"]):
            return lambda: {"accepted": [], "kept": [its]}

        def write():
            self.script.vault[self.OPENAI] = theirs
            return {"accepted": [its], "kept": []}

        return write

    def stored(self, items, read=None):
        (item,) = items
        self.cloud = (read or self.script.vault[self.OPENAI], self.cloud_time(), self.registered or vault_keys.device_name())
        self.uploads.append(self.cloud[0])
        return {"uploaded": [{"kind": item["kind"], "vendor": item["vendor"]}], "failed": []}

    def compared(self, items, read=None):
        """As a cloud that compares (UA-890): another key than the one this Mac knew of stays."""
        (item,) = items
        self.known.append(item.get("knownSavedAt"))
        if self.cloud and item.get("knownSavedAt") not in (None, self.cloud[1]):
            return {"uploaded": [], "failed": [{"kind": item["kind"], "vendor": item["vendor"], "code": "KEY_CHANGED_MEANWHILE", "permanent": False}]}
        return self.stored(items, read)

    def answer(self, code, *, permanent=False, store=False):
        def refused(items):
            its = [{"kind": i["kind"], "vendor": i["vendor"], "code": code, "permanent": permanent} for i in items]
            self.stored(items) if store else self.uploads.append(self.script.vault[self.OPENAI])
            return {"uploaded": [], "failed": its}

        self.script.upload_answer = refused

    async def typed(self, value, clock=None):
        """By `clock`, or by the one that is held."""
        with patch.object(common, "now_iso", lambda: clock) if clock else contextlib.nullcontext():
            await vault_keys.keep(*self.OPENAI, value, check=False, aiVendor="OPENAI")

    async def synced(self, times=1):
        for _ in range(times):
            vault_keys._cache.clear()
            await self.h.client.sync_now()
            await self.settled()

    def assert_the_websites_wins(self):
        self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0]), ("fresh", "fresh"))
        self.assertEqual(self.meta("llm", "openai")["setOn"], "website")

    async def test_the_websites_newer_key_replaces_one_typed_here_a_year_ahead_and_that_one_goes_up_once(self):
        self.sign_in()
        await self.typed("leaked", self.AHEAD)
        await self.synced(3)
        self.assertEqual(self.uploads, ["leaked"], "not with every sync")
        row = self.meta("llm", "openai")
        self.assertEqual((row["updatedAt"], row[cloud_keys.CLOUD_UPDATED_AT], row["setOn"]), (self.cloud[1], self.cloud[1], vault_keys.device_name()))
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])
        self.on_the_website("fresh")
        await self.synced(3)
        self.assert_the_websites_wins()
        self.assertEqual(self.uploads, ["leaked"])

    async def test_a_key_that_went_up_without_its_answer_coming_back_takes_the_clouds_time_as_the_same_key(self):
        self.answer("NETWORK_ERROR", store=True)
        self.sign_in()
        await self.typed("leaked", self.AHEAD)
        await self.synced(3)
        self.assertEqual(self.uploads, ["leaked"])
        self.assertEqual(self.meta("llm", "openai")["updatedAt"], self.cloud[1])
        self.on_the_website("fresh")
        await self.synced(2)
        self.assert_the_websites_wins()
        self.assertEqual(self.uploads, ["leaked"])

    async def test_a_key_that_went_up_just_before_the_cloud_was_gone_has_no_time_of_this_macs_either(self):
        def last_answer(items):
            self.server.keys_reply = (503, {"code": "UNAVAILABLE"})
            return self.stored(items)

        self.script.upload_answer = last_answer
        self.sign_in()
        await self.typed("leaked", self.AHEAD)
        await self.synced()
        self.on_the_website("fresh")
        self.server.keys_reply = self.delivered
        await self.synced(2)
        self.assert_the_websites_wins()
        self.assertEqual(self.uploads, ["leaked"])

    async def test_a_key_typed_by_the_right_clock_isnt_held_ahead_by_the_one_it_replaces(self):
        await self.typed("one", self.AHEAD)
        await self.typed("two", "2026-12-24T11:00:00Z")
        self.on_the_website("fresh")
        self.sign_in()
        await self.synced(2)
        self.assert_the_websites_wins()
        self.assertEqual(self.uploads, [])

    async def test_a_key_typed_here_later_is_the_newer_one_whichever_clock_was_wrong(self):
        self.sign_in()
        for first, then in ((self.AHEAD, "2026-12-24T12:00:59Z"), (self.AHEAD, self.BEHIND), (self.BEHIND, self.BEHIND)):
            with self.subTest(first=first, then=then):
                self.uploads.clear()
                await self.typed("one", first)
                await self.synced()
                await self.typed("two", then)
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out must not delete it as one that comes back")
                await self.synced(2)
                self.assertEqual((self.uploads, self.script.vault[self.OPENAI], self.cloud[0]), (["one", "two"], "two", "two"))

    async def test_a_key_the_cloud_refused_a_year_ahead_holds_back_neither_the_websites_nor_the_next_one_typed_here(self):
        self.answer("API_KEY_INVALID", permanent=True)
        self.sign_in()
        await self.typed("wrong", self.AHEAD)
        await self.synced(3)
        self.assertEqual(self.uploads, ["wrong"], "once, until it changes here")
        self.script.upload_answer = self.stored
        await self.typed("right", self.BEHIND)
        await self.synced(2)
        self.assertEqual((self.uploads, self.cloud[0]), (["wrong", "right"], "right"))

        self.answer("API_KEY_INVALID", permanent=True)
        await self.typed("wrong", self.AHEAD)
        await self.synced()
        self.on_the_website("fresh")
        await self.synced(2)
        self.assert_the_websites_wins()

    async def test_a_key_typed_here_while_the_one_before_goes_up_goes_next(self):
        self.sign_in()
        year = 365 * 24 * 3600
        answers = {"stored": lambda items, stored: stored, "no answer from the cloud": lambda items, stored: {"uploaded": [], "failed": [
            {"kind": i["kind"], "vendor": i["vendor"], "code": "NETWORK_ERROR", "permanent": False} for i in items]},
            "no answer from the app": lambda items, stored: JSONResponse({"code": "KEY_STORE_UNAVAILABLE"}, status_code=503)}
        for off, before_it_is_stored, answered in itertools.product((-year, -30, 0, 30, year), (True, False), answers):
            with self.subTest(off=off, before_it_is_stored=before_it_is_stored, answered=answered), self.clock(off):
                self.uploads.clear()

                async def meanwhile(items):
                    self.script.upload_answer = self.stored
                    read = self.script.vault[self.OPENAI]
                    if before_it_is_stored:
                        await self.typed("two")
                    stored = self.stored(items, read)
                    if not before_it_is_stored:
                        await self.typed("two")
                    return answers[answered](items, stored)

                await self.typed("one")
                self.script.upload_answer = meanwhile
                await self.synced(3)
                self.assertEqual((self.uploads, self.script.vault[self.OPENAI], self.cloud[0]), (["one", "two"], "two", "two"))
                row = self.meta("llm", "openai")
                self.assertEqual((row["updatedAt"], row[cloud_keys.CLOUD_UPDATED_AT], row.get(cloud_keys.CLOUD_SENT_AT)), (self.cloud[1], self.cloud[1], None))

    async def test_a_key_set_on_the_website_after_one_typed_here_while_the_one_before_goes_up_is_the_newest(self):
        async def meanwhile(items):
            self.script.upload_answer = self.stored
            answer = self.stored(items)
            await self.typed("two")
            self.on_the_website("fresh")
            return answer

        self.sign_in()
        with self.clock(0):
            await self.typed("one")
            self.script.upload_answer = meanwhile
            await self.synced(3)
        self.assert_the_websites_wins()
        self.assertEqual(self.uploads, ["one"])

    async def test_a_key_set_on_the_website_between_the_ask_and_the_upload_stays_and_comes_down_with_the_same_sync(self):
        def meanwhile(items):
            self.script.upload_answer = self.compared
            self.on_the_website("fresh")
            return self.compared(items)

        self.sign_in()
        for before in (None, "first"):
            with self.subTest(before=before), self.clock(0):
                self.known.clear()
                known = "none"
                if before:
                    self.on_the_website(before)
                    known = self.cloud[1]
                    await self.synced()
                await self.typed("mine")
                self.script.upload_answer = meanwhile
                await self.synced()
                self.assert_the_websites_wins()
                self.assertEqual((self.known, self.uploads), ([known], []))

    async def test_a_key_typed_here_replaces_one_the_cloud_turns_out_to_have_from_before_with_the_same_sync(self):
        self.script.upload_answer = self.compared
        self.sign_in()
        with self.clock(0):
            await self.synced()
            for read, in_row in itertools.product((True, False), (None, "of another key")):
                with self.subTest(read=read, in_row=in_row):
                    self.known.clear()
                    self.on_the_website("old")
                    old, known = self.cloud[1], in_row and self.at(self.seconds - 1)
                    for kept, value in ((cloud_keys.META_SINCE, self.cloud_time()), (cloud_keys.META_AGAIN, "")):
                        self.h.storage.db.set_meta(kept.format(partition=P), value)
                    self.h.storage.delete_item(P, vault_keys.TABLE, {"keyName": vault_keys._key_name("llm", "openai")})
                    if known:
                        write_row(*self.OPENAI, **{cloud_keys.CLOUD_UPDATED_AT: known})
                    self.server.keys_reply = self.delivered if read else self.unreadable
                    await self.typed("mine")
                    await self.synced()
                    self.assertEqual((self.known, self.cloud[0], self.script.vault[self.OPENAI]), ([known or "none", old], "mine", "mine"))

    async def test_the_websites_newer_key_the_cloud_cant_hand_over_keeps_its_place_and_comes_down_once_it_can(self):
        self.sign_in()
        for typed_again in (True, False):
            with self.subTest(typed_again=typed_again), self.clock(-3600):
                self.script.upload_answer, self.server.keys_reply = self.compared, self.delivered
                await self.typed("mine")
                await self.synced()
                await self.typed("older")
                self.known.clear()
                self.uploads.clear()
                self.on_the_website("fresh")
                fresh, self.server.keys_reply = self.cloud[1], self.unreadable
                await self.synced(2)
                self.assertEqual((self.known, self.script.vault[self.OPENAI], self.cloud[0]), ([], "older", "fresh"), "neither replaces the other")
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out must not delete it as one that comes back")
                if typed_again:
                    await self.typed("newer")
                    await self.synced()
                    self.assertEqual((self.known, self.uploads, self.cloud[0], self.script.vault[self.OPENAI]), ([fresh], ["newer"], "newer", "newer"))
                    continue
                self.server.keys_reply = self.delivered
                await self.synced()
                self.assert_the_websites_wins()
                self.assertEqual(self.known, [])
        self.on_the_website("the next")
        row, self.server.keys_reply = self.meta("llm", "openai"), self.unreadable
        await self.synced()
        self.assertEqual(self.meta("llm", "openai"), row, "the website's before it stays the website's")

    async def test_of_a_key_typed_offline_and_the_websites_the_later_stays_whatever_this_macs_clock_says(self):
        def wall():
            return datetime.datetime.fromisoformat(self.at(self.seconds).replace("Z", "+00:00")).timestamp() + off

        self.sign_in()
        self.script.upload_answer = self.compared
        for off, last in itertools.product((3600, -3600), ("mine", "fresh")):
            with self.subTest(off=off, last=last), patch.object(clock, "time", SimpleNamespace(time=wall)):
                ports.install("clock", CloudClock(self.h.database, wall=wall, steady=lambda: self.seconds))
                self.h.cloud.ahead_s = lambda: -off
                await self.synced()
                self.seconds += 600
                for value in ("fresh", "mine") if last == "mine" else ("mine", "fresh"):
                    await self.typed("mine") if value == "mine" else self.on_the_website("fresh")
                    self.seconds += 600
                await self.synced(2)
                self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0]), (last, last))

    @contextlib.asynccontextmanager
    async def killed_at(self, step):
        """Everything ends as `step` of a key that is set here begins."""
        with patch.object(vault_keys, step, side_effect=ConnectionError("killed")), self.assertRaises(ConnectionError):
            yield

    async def test_a_key_whose_row_wasnt_written_any_more_is_only_here_until_it_went_up(self):
        self.script.upload_answer = self.compared
        self.sign_in()
        for before in (None, "older"):
            with self.subTest(before=before):
                self.uploads.clear()
                async with self.killed_at("_set_here"):
                    await self.typed("mine" if before is None else "newer")
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out has to ask before it deletes it")
                await self.synced(3)
                self.assertEqual((self.uploads, self.cloud[0]), ([self.script.vault[self.OPENAI]], self.script.vault[self.OPENAI]))
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])

    async def test_nobody_knows_which_key_that_is_so_a_newer_one_of_the_websites_takes_its_place(self):
        self.script.upload_answer = self.compared
        self.on_the_website("older")
        self.sign_in()
        await self.settled()
        for step in ("vault_promote", "_set_here"):
            with self.subTest(step):
                await self.synced()
                async with self.killed_at(step):
                    await self.typed("mine")
                self.on_the_website("fresh")
                await self.synced(2)
                self.assert_the_websites_wins()
                self.assertEqual(self.uploads, [])

    async def test_a_vector_db_token_without_its_row_goes_nowhere_until_it_is_saved_again(self):
        where = (P, "vectordb", "zilliz")
        self.script.upload_answer = lambda items: {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "failed": []}

        def save(token, address):
            return vault_keys.keep(*where, token, check=False, endpoint=address, webVendor="Zilliz")

        self.sign_in()
        await save("tok", "https://old.example")
        await self.synced(2)
        async with self.killed_at("_set_here"):
            await save("another", "https://new.example")
        await self.synced(2)
        self.assertEqual((len(self.script.uploaded_keys), await cloud_keys.address_of(P, "zilliz")), (1, None))
        self.assertEqual((vault_keys.vector_db_statuses(P), cloud_keys.in_cloud(self.h.storage, P)), ([], []))
        await save("another", "https://new.example")
        await self.synced(2)
        self.assertEqual((len(self.script.uploaded_keys), await cloud_keys.address_of(P, "zilliz")), (2, "https://new.example"))
        self.assertEqual([s["vendor"] for s in vault_keys.vector_db_statuses(P)], ["Zilliz"])

    def promotes(self, *answers):
        """What the app answers when it is asked to put the staged key in its place: an error, or as it does (`None`).
        An error of the way comes "after" the app did it, or "before"."""
        promote, answers = vault_keys.vault_promote, list(answers)

        async def answered(*where):
            answer = answers.pop(0)
            if answer == "after":
                await promote(*where)
            if answer in ("before", "after"):
                raise httpx.ReadTimeout("no answer")
            if answer is not None:
                request = httpx.Request("POST", "http://engine-host/host/keys/promote")
                raise httpx.HTTPStatusError(str(answer), request=request, response=httpx.Response(answer, request=request))
            return await promote(*where)

        return patch.object(vault_keys, "vault_promote", answered)

    async def older_than_the_websites(self):
        """A key typed here waits, as the cloud has a later one that it can't hand over."""
        self.script.upload_answer, self.server.keys_reply = self.compared, self.delivered
        await self.typed("older")
        await self.synced(2)
        self.on_the_website("fresh")
        self.server.keys_reply = self.unreadable
        await self.typed("mine")
        await self.synced(2)
        self.uploads.clear()

    async def test_a_save_the_app_couldnt_finish_leaves_the_key_before_it_and_what_was_known_of_that_one(self):
        self.sign_in()
        with self.clock(-3600):
            await self.older_than_the_websites()
            before = self.meta("llm", "openai")
            for answers in ((503,), ("before", 503)):
                with self.subTest(answers=answers):
                    with self.promotes(*answers), self.assertRaises(httpx.HTTPStatusError):
                        await self.typed("another")
                    self.assertEqual(self.meta("llm", "openai"), before)
                    await self.synced(2)
                    self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0], self.uploads), ("mine", "fresh", []))

    async def test_a_key_that_isnt_saved_leaves_a_key_of_the_websites_as_the_websites(self):
        self.on_the_website("fresh")
        self.sign_in()
        await self.synced()
        before = self.meta("llm", "openai")
        with self.promotes(503), self.assertRaises(httpx.HTTPStatusError):
            await self.typed("another")
        self.assertEqual(self.meta("llm", "openai"), before)
        await self.synced(2)
        self.assertEqual((self.script.vault[self.OPENAI], self.uploads), ("fresh", []))

    async def test_a_save_the_app_didnt_answer_about_is_asked_about_once_more(self):
        self.sign_in()
        self.script.upload_answer = self.compared
        for answers in (("before", None), ("after", None)):
            with self.subTest(answers=answers):
                self.uploads.clear()
                with self.promotes(*answers):
                    await self.typed(f"the one {answers[0]}")
                await self.synced(2)
                self.assertEqual((self.script.vault[self.OPENAI], self.uploads), (f"the one {answers[0]}", [f"the one {answers[0]}"]))

    async def test_a_key_that_waits_for_the_websites_goes_up_over_it_neither_when_everything_ends_during_a_save(self):
        self.sign_in()
        with self.clock(-3600):
            await self.older_than_the_websites()
            for step in ("vault_promote", "_set_here"):
                with self.subTest(step):
                    async with self.killed_at(step):
                        await self.typed("another")
                    await self.synced(2)
                    self.assertEqual((self.cloud[0], self.uploads), ("fresh", []))
                    self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out has to ask before it deletes it")
            self.server.keys_reply = self.delivered
            await self.synced()
            self.assert_the_websites_wins()

    async def test_the_key_before_doesnt_go_up_as_the_one_that_is_being_saved(self):
        self.sign_in()
        self.script.upload_answer = self.compared
        await self.typed("one")
        await self.synced(2)
        promote, keep_cursor, loop = vault_keys.vault_promote, cloud_keys.CloudKeys._keep_cursor, asyncio.get_running_loop()
        saves, saving = [], threading.Event()

        async def slowly(*where):
            saving.set()
            await asyncio.sleep(0.3)
            return await promote(*where)

        def as_the_ask_ends(*of):
            if not saves:
                saves.append(asyncio.run_coroutine_threadsafe(self.typed("two"), loop))
                self.assertTrue(saving.wait(5))
            return keep_cursor(*of)

        with patch.object(vault_keys, "vault_promote", slowly), patch.object(cloud_keys.CloudKeys, "_keep_cursor", as_the_ask_ends):
            await self.synced()
            await asyncio.wrap_future(saves[0])
        await self.synced(2)
        self.assertEqual((self.uploads, self.script.vault[self.OPENAI]), (["one", "two"], "two"))

    async def test_a_vector_db_token_that_wasnt_saved_leaves_the_one_before_it_with_its_address(self):
        where = (P, "vectordb", "zilliz")
        await vault_keys.keep(*where, "tok", check=False, endpoint="https://old.example", webVendor="Zilliz")
        before = self.meta("vectordb", "zilliz")
        with self.promotes(503), self.assertRaises(httpx.HTTPStatusError):
            await vault_keys.keep(*where, "another", check=False, endpoint="https://new.example", webVendor="Zilliz")
        self.assertEqual((self.meta("vectordb", "zilliz"), self.script.vault[where]), (before, "tok"))
        self.assertEqual([s["vendor"] for s in vault_keys.vector_db_statuses(P)], ["Zilliz"])

    def ask_reaches_back(self):
        """The cloud's ask also brings what was saved up to a minute before the last one."""
        self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), self.at(-60))

    async def test_a_key_removed_here_doesnt_come_back_and_a_later_one_of_the_websites_does(self):
        self.sign_in()
        self.script.upload_answer = self.compared
        for how in ("the website's", "one typed here", "one typed here over the website's", "one of which the cloud hasn't said when it took it"):
            for others in (True, False):
                with self.subTest(how, others=others):
                    # Without another key the vault is empty, and everything is asked for.
                    self.script.vault.pop((P, "llm", "xai"), None)
                    if others:
                        self.script.vault[(P, "llm", "xai")] = "another"
                    self.server.keys_reply = self.delivered
                    if how != "one typed here":
                        self.on_the_website("theirs")
                        await self.synced(2)
                    if how != "the website's":
                        await self.typed("mine")
                    if how == "one typed here":
                        await self.synced(2)
                    if how.startswith("one of which"):
                        def last_answer(items):
                            self.server.keys_reply = (503, {"code": "UNAVAILABLE"})
                            return self.stored(items)

                        self.script.upload_answer = last_answer
                        await self.synced()
                        self.script.upload_answer, self.server.keys_reply = self.compared, self.delivered
                    await vault_keys.remove(*self.OPENAI)
                    for _ in range(3):
                        self.ask_reaches_back()
                        await self.synced()
                        self.assertNotIn(self.OPENAI, self.script.vault)
                    self.on_the_website("fresh")
                    await self.synced()
                    self.assert_the_websites_wins()

    async def test_a_key_the_app_couldnt_remove_stays_one_that_a_sign_in_brings_back(self):
        self.on_the_website("fresh")
        self.sign_in()
        await self.synced()
        request = httpx.Request("DELETE", "http://engine-host/host/keys")
        refused = httpx.HTTPStatusError("503", request=request, response=httpx.Response(503, request=request))
        with patch.object(vault_keys, "vault_delete", side_effect=refused), self.assertRaises(httpx.HTTPStatusError):
            await vault_keys.remove(*self.OPENAI)
        self.assertEqual(self.script.vault[self.OPENAI], "fresh")
        del self.script.vault[self.OPENAI]
        await self.synced()
        self.assert_the_websites_wins()

    def removes(self, *answers):
        """What the app answers when it is asked to remove a key: as `promotes`."""
        remove, answers = vault_keys.vault_delete, list(answers)

        async def answered(*where):
            answer = answers.pop(0)
            if answer in (None, "after"):
                await remove(*where)
            if answer in ("before", "after"):
                raise httpx.ReadTimeout("no answer")
            if answer is not None:
                request = httpx.Request("DELETE", "http://engine-host/host/keys")
                raise httpx.HTTPStatusError(str(answer), request=request, response=httpx.Response(answer, request=request))

        return patch.object(vault_keys, "vault_delete", answered)

    async def test_a_removed_key_stays_removed_when_the_app_refuses_to_remove_it_again(self):
        self.on_the_website("theirs")
        self.sign_in()
        await self.synced()
        await vault_keys.remove(*self.OPENAI)
        for answers in ((503,), ("before", 503)):
            with self.subTest(answers=answers):
                with self.removes(*answers), self.assertRaises(httpx.HTTPStatusError):
                    await vault_keys.remove(*self.OPENAI)
                await self.synced(2)
                self.assertNotIn(self.OPENAI, self.script.vault)

    async def test_a_key_that_waited_for_the_websites_and_is_removed_twice_leaves_its_place_to_that_one(self):
        self.sign_in()
        with self.clock(-3600):
            await self.older_than_the_websites()
            await vault_keys.remove(*self.OPENAI)
            await vault_keys.remove(*self.OPENAI)
            self.server.keys_reply = self.delivered
            await self.synced(2)
            self.assert_the_websites_wins()

    async def test_a_removal_the_app_didnt_answer_about_is_asked_for_once_more(self):
        self.sign_in()
        for answers in (("before", None), ("after", None)):
            with self.subTest(answers=answers):
                self.on_the_website("theirs")
                await self.synced()
                self.assertIn(self.OPENAI, self.script.vault)
                with self.removes(*answers):
                    await vault_keys.remove(*self.OPENAI)
                await self.synced(2)
                self.assertNotIn(self.OPENAI, self.script.vault)

    async def test_a_key_that_is_still_there_after_a_removal_without_an_answer_isnt_a_removed_one(self):
        self.on_the_website("fresh")
        self.sign_in()
        await self.synced()
        with self.removes("before", "before"), self.assertRaises(httpx.ReadTimeout):
            await vault_keys.remove(*self.OPENAI)
        await self.synced()
        self.assertEqual(self.script.vault[self.OPENAI], "fresh")
        del self.script.vault[self.OPENAI]
        await self.synced()
        self.assert_the_websites_wins()

    async def test_a_key_that_went_without_an_answer_doesnt_come_back(self):
        self.on_the_website("theirs")
        self.sign_in()
        await self.synced()
        with self.removes("before", "after"), self.assertRaises(httpx.ReadTimeout):
            await vault_keys.remove(*self.OPENAI)
        await self.synced(2)
        self.assertNotIn(self.OPENAI, self.script.vault)

    async def left_for(self, partition):
        """A sign-out, which deletes the account's keys here, and then the sign-in to `partition`."""
        self.h.client.account(mode="local", partition=None, user=None, runner_id=MAC)
        self.script.vault.pop(self.OPENAI, None)
        self.server.keys_reply = self.delivered if partition == P else lambda: (200, {"keys": [], "now": self.cloud_time(), "undelivered": []})
        self.h.sign_in(partition=partition)
        await self.settled()

    async def test_after_a_sign_out_the_cloud_says_whether_a_key_nobody_saw_removed_is_there(self):
        for way in ((P,), ("cust-2", P)):
            for answers in (("before", "before"), ("before", "after")):
                with self.subTest(way=way, answers=answers):
                    self.on_the_website("fresh")
                    self.sign_in()
                    await self.synced()
                    with self.removes(*answers), self.assertRaises(httpx.ReadTimeout):
                        await vault_keys.remove(*self.OPENAI)
                    for partition in way:
                        await self.left_for(partition)
                    self.assert_the_websites_wins()

    async def test_a_key_that_was_removed_stays_away_after_a_sign_out(self):
        async def without_an_answer():
            with self.removes("before", "after"), self.assertRaises(httpx.ReadTimeout):
                await vault_keys.remove(*self.OPENAI)

        async def and_once_more():
            await vault_keys.remove(*self.OPENAI)
            await without_an_answer()

        for how in (lambda: vault_keys.remove(*self.OPENAI), lambda: without_an_answer(), and_once_more):
            for way in ((P,), ("cust-2", P)):
                with self.subTest(how=how, way=way):
                    self.on_the_website("theirs")
                    self.sign_in()
                    await self.synced()
                    self.assertIn(self.OPENAI, self.script.vault)
                    await how()
                    if how is not and_once_more:
                        await self.synced()
                    for partition in way:
                        await self.left_for(partition)
                    self.assertNotIn(self.OPENAI, self.script.vault)

    async def test_a_key_nobody_saw_removed_before_the_sidecar_ended_comes_down_with_the_next_ask(self):
        self.script.vault[(P, "llm", "xai")] = "another"
        self.on_the_website("fresh")
        self.sign_in()
        await self.synced()
        with self.removes("before", "after"), self.assertRaises(httpx.ReadTimeout):
            await vault_keys.remove(*self.OPENAI)
        cloud_keys._cloud_keys.sign_in = "of another start"
        await self.synced()
        self.assert_the_websites_wins()

    async def test_a_list_of_the_vault_from_before_the_removal_doesnt_bring_the_key_back(self):
        self.on_the_website("theirs")
        self.sign_in()
        await self.synced()
        names = vault_keys.stored(P)
        self.assertIn(self.OPENAI[1:], names)
        await vault_keys.remove(*self.OPENAI)

        def read_before():
            vault_keys._cache[P] = (time.monotonic(), names)
            return self.delivered()

        self.server.keys_reply = read_before
        self.ask_reaches_back()
        await self.synced()
        self.assertNotIn(self.OPENAI, self.script.vault)

    async def test_a_key_typed_by_a_clock_that_is_behind_is_later_than_what_the_cloud_had_when_it_last_answered(self):
        self.sign_in()
        self.script.upload_answer = self.compared
        for removed in (True, False):
            with self.subTest(removed=removed):
                self.cloud = None
                self.script.vault[(P, "llm", "xai")] = "another"
                self.script.vault.pop(self.OPENAI, None)
                self.h.storage.delete_item(P, vault_keys.TABLE, {"keyName": "llm/openai"})
                if removed:
                    self.on_the_website("theirs")
                await self.synced()
                if removed:
                    await vault_keys.remove(*self.OPENAI)
                else:
                    # Saved there just before the cloud answered, which didn't see it yet.
                    asked = self.h.storage.db.meta(cloud_keys.META_SINCE.format(partition=P))
                    self.cloud = ("theirs", common.just_after(self.at(self.seconds - 1)), "website")
                    self.assertTrue(after(asked, self.cloud[1]))
                await self.typed("mine", self.BEHIND)
                self.ask_reaches_back()
                await self.synced(2)
                self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0]), ("mine", "mine"))

    async def test_the_person_is_told_once_that_a_later_key_the_cloud_cant_hand_over_stays_there(self):
        self.sign_in()
        self.script.upload_answer = self.compared
        await self.settled()

        async def typed_before_the_websites(value):
            self.on_the_website("fresh")
            self.server.keys_reply = self.unreadable
            with self.clock(-3600):
                await self.typed(value)
                await self.settled()
                await self.synced(2)

        for value in ("mine", "mine, again"):
            with self.subTest(value):
                await typed_before_the_websites(value)
                self.assertEqual((self.script.not_taken, self.uploads, self.script.vault[self.OPENAI]), ([(P, ["OpenAI"])], [], value))
                self.script.not_taken.clear()
        # Of the later of the two nobody has to hear, though the cloud can't hand over that one either; nor of a key that isn't here any more.
        with self.clock(0):
            await self.typed("mine, the later")
            await self.synced(2)
        self.assertEqual((self.script.not_taken, self.uploads), ([], ["mine, the later"]))
        del self.script.vault[self.OPENAI]
        with patch.object(vault_keys, "vault_promote", AsyncMock()):
            await typed_before_the_websites("gone")
        self.assertEqual(self.script.not_taken, [])

    async def test_an_app_that_didnt_hear_of_the_key_that_waits_is_told_again_until_it_did(self):
        self.sign_in()
        with self.clock(-3600):
            self.script.not_taken_answer = lambda: JSONResponse({"code": "UNAVAILABLE"}, status_code=503)
            await self.older_than_the_websites()
            self.assertEqual(self.script.not_taken[:1], [(P, ["OpenAI"])])
            self.script.not_taken.clear()
            self.script.not_taken_answer = dict
            await self.synced(3)
            self.assertEqual(self.script.not_taken, [(P, ["OpenAI"])])

    async def test_and_when_it_was_saved_there_while_theirs_was_on_its_way(self):
        def meanwhile(items):
            self.on_the_website("fresh")
            self.server.keys_reply = self.unreadable
            return self.compared(items)

        self.sign_in()
        await self.settled()
        self.script.upload_answer = meanwhile
        with self.clock(0):
            await self.typed("mine")
            await self.settled()
            await self.synced(3)
        self.assertEqual((self.script.not_taken, self.uploads, self.known), ([(P, ["OpenAI"])], [], ["none"]))

    async def test_a_cloud_that_always_has_another_key_is_tried_twice_with_a_sync(self):
        def another(items):
            self.cloud = ("theirs", self.at(self.seconds - 3600), "website")
            return self.compared(items)

        self.sign_in()
        await self.settled()
        self.script.upload_answer = another
        with self.clock(0):
            await self.typed("mine")
            await self.settled()
            self.known.clear()
            await self.synced()
        self.assertEqual((len(self.known), self.uploads, self.script.vault[self.OPENAI]), (2, [], "mine"))

    async def test_a_key_typed_while_the_websites_is_handed_to_the_app_stays_the_one_in_use(self):
        """The app compares the vault with the time it was given for the key: the two are of one save."""
        year, promote, loop = 365 * 24 * 3600, vault_keys.vault_promote, asyncio.get_running_loop()
        self.sign_in()
        whens = [*itertools.product((-year, 0, year), ("before the app looks", "before the app writes")),
                 # Before the hand-over a clock that is behind makes it the older one, and the person is told.
                 *itertools.product((0, year), ("between its value and its row",))]
        for off, during in whens:
            with self.subTest(off=off, during=during), self.clock(off):
                self.script.wrapped_answer = self.taken
                await self.typed("old")
                await self.synced(2)
                self.uploads.clear()
                self.on_the_website("fresh")
                handed, saves = threading.Event(), []

                async def beside(items):
                    self.script.wrapped_answer = self.taken
                    handed.set()
                    write = self.decided(items) if during == "before the app writes" else None
                    if during != "between its value and its row":
                        save = asyncio.run_coroutine_threadsafe(self.typed("typed"), loop)
                        saves.append(save)
                        await asyncio.wait({asyncio.wrap_future(save)}, timeout=0.3)
                    return write() if write else self.taken(items)

                async def promoted(*where):
                    done = await promote(*where)
                    await asyncio.to_thread(handed.wait, 0.3)
                    return done

                self.script.wrapped_answer = beside
                if during == "between its value and its row":
                    with patch.object(vault_keys, "vault_promote", promoted):
                        await asyncio.gather(self.typed("typed"), self.synced())
                else:
                    await self.synced()
                    while not all(save.done() for save in saves):
                        await asyncio.sleep(0.01)
                await self.synced(3)
                self.assertTrue(handed.is_set())
                self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0], self.uploads), ("typed", "typed", ["typed"]))

    async def test_two_keys_typed_while_the_one_before_goes_up_by_a_clock_that_stands_still(self):
        async def meanwhile(items):
            self.script.upload_answer = self.stored
            answer = self.stored(items)
            await self.typed("two")
            await self.typed("three")
            return answer

        self.sign_in()
        with patch.object(common, "now_iso", lambda: self.BEHIND):
            await self.typed("one")
            self.script.upload_answer = meanwhile
            await self.synced(3)
        self.assertEqual((self.uploads, self.script.vault[self.OPENAI], self.cloud[0]), (["one", "three"], "three", "three"))

    async def test_a_newer_key_from_another_mac_of_this_ones_name_comes_down(self):
        self.sign_in()
        answers = {"stored": lambda: None, "refused": lambda: self.answer("API_KEY_INVALID", permanent=True),
                   "not taken yet": lambda: self.answer("KEY_VALIDATION_UNAVAILABLE")}
        for how, clock in itertools.product(answers, (self.AHEAD, self.BEHIND)):
            with self.subTest(how, clock=clock):
                self.script.upload_answer = self.stored
                answers[how]()
                await self.typed("mine", clock)
                await self.synced(2)
                self.cloud = ("theirs", self.cloud_time(), vault_keys.device_name())
                await self.synced(2)
                self.assertEqual((self.script.vault[self.OPENAI], self.cloud[0]), ("theirs", "theirs"))

    def called(self, name, registered=None):
        """The system's name of this Mac, which another network changes, for as long as this is held; `registered` is the app's."""
        if registered:
            self.h.device_name = registered
            self.sign_in()
        return patch.object(vault_keys.socket, "gethostname", lambda: name)

    async def test_a_key_typed_before_this_mac_had_another_name_goes_up_and_the_websites_replaces_it_with_a_word(self):
        self.sign_in()
        for registered, earlier_version in itertools.product((False, True), (False, True)):
            with self.subTest(registered=registered, earlier_version=earlier_version):
                self.uploads.clear()
                with self.called("home.local", registered and "Home"):
                    await self.typed("typed", self.at(self.seconds))
                if earlier_version:
                    self.assertEqual(self.meta("llm", "openai")[cloud_keys.SET_ON_ID], MAC)
                    write_row(*self.OPENAI, **{cloud_keys.SET_ON_ID: None})
                with self.called("work.lan", registered and "Work"):
                    await self.synced(2)
                    self.assertEqual((self.uploads, self.cloud[0]), (["typed"], "typed"))
                    self.on_the_website("fresh")
                    await self.synced(2)
                    self.assert_the_websites_wins()
                    if not earlier_version:
                        self.assertIs(self.script.wrapped_keys[-1]["keys"][0]["setHere"], True)
                    self.on_the_website("fresher")
                    await self.synced(2)
                    self.assertIs(self.script.wrapped_keys[-1]["keys"][0]["setHere"], False)
                    self.assertEqual(self.uploads, ["typed"], "one from the website never goes up")

    async def test_a_key_typed_while_the_one_before_goes_up_is_the_later_whatever_this_mac_is_called(self):
        for renamed in (False, True):
            with self.subTest(renamed=renamed), self.called("home.local", "Home"), self.clock(-30):
                self.uploads.clear()

                async def meanwhile(items):
                    self.script.upload_answer = self.stored
                    read = self.script.vault[self.OPENAI]
                    await self.typed("two")
                    if renamed:
                        self.server.keys_reply = (503, {"code": "UNAVAILABLE"})
                    return self.stored(items, read)

                await self.typed("one")
                self.script.upload_answer, self.registered = meanwhile, "Home"
                with self.called("work.lan"):
                    await self.synced()
                    self.server.keys_reply, self.registered = self.delivered, None
                    with self.called("work.lan", "Work") if renamed else contextlib.nullcontext():
                        await self.synced(3)
                self.assertEqual((self.uploads, self.script.vault[self.OPENAI], self.cloud[0]), (["one", "two"], "two", "two"))

    async def test_a_key_typed_a_year_ahead_that_the_cloud_couldnt_check_yet_doesnt_hold_back_the_websites(self):
        self.answer("KEY_VALIDATION_UNAVAILABLE")
        self.sign_in()
        await self.typed("leaked", self.AHEAD)
        await self.synced(2)
        tried = len(self.uploads)
        self.assertGreater(tried, 1, "it is tried again with every sync")
        self.on_the_website("fresh")
        await self.synced(2)
        self.assert_the_websites_wins()
        self.assertEqual(len(self.uploads), tried)


class WhatGoesWithAKeyTest(_KeysTest):
    """A key the cloud has already, with another address or other settings here: the later ones win, though the
    cloud's copy comes down again before this Mac's goes up."""

    def setUp(self):
        super().setUp()
        # What the account has: the value, what goes with it, the cloud's time of it and where it was set.
        self.cloud = {"vectordb": ("tok", "https://old.example", self.cloud_time(), "website"),
                      "search": ("tvly", {"maxResults": "5"}, self.cloud_time(), "website")}
        self.uploads: list[tuple] = []
        # What the app would tell the person was replaced by the cloud's.
        self.replaced: list[str] = []
        self.one_time = False
        self.server.keys_reply = self.delivered
        self.script.wrapped_answer = self.taken
        self.script.upload_answer = self.stored

    def delivered(self):
        now, vendor = self.cloud_time(), {"vectordb": "Zilliz", "search": "WEB_SEARCH"}
        return 200, {"keys": [key(kind, vendor[kind], *its[2:]) for kind, its in self.cloud.items()], "now": now}

    def taken(self, items):
        """As the app does it (desktop-app/src/engine/deviceKeys.ts): the cloud says a vector DB's address, not a search key's settings."""
        answer = {"accepted": [], "kept": []}
        for item in items:
            its, where = {"kind": item["kind"], "vendor": item["vendor"]}, (P, item["namespace"], item["name"])
            value, address = self.cloud[item["kind"]][:2]
            here = self.script.vault.get(where)
            if here == value and (item["kind"] != "vectordb" or item["localEndpoint"] == address):
                answer["kept"].append({**its, "same": True})
            elif here is not None and item["localUpdatedAt"] and after(item["localUpdatedAt"], item["updatedAt"]):
                answer["kept"].append(its)
            else:
                self.replaced += [item["kind"]] if here is not None and item["setHere"] else []
                self.script.vault[where] = value
                answer["accepted"].append({**its, **({"endpoint": address} if item["kind"] == "vectordb" else {})})
        return answer

    def stored(self, items):
        for item in items:
            if item.get("settingsOnly"):
                value, _, at, where = self.cloud["search"]
                # A cloud before UA-878 has one time for the key and its settings.
                self.cloud["search"] = (value, item["settings"], self.cloud_time() if self.one_time else at, where)
                self.uploads.append(("settings", item["settings"]))
                continue
            with_it = self.meta(item["namespace"], item["name"])["endpoint"] if item["kind"] == "vectordb" else item.get("settings") or self.cloud[item["kind"]][1]
            self.cloud[item["kind"]] = (self.script.vault[(P, item["namespace"], item["name"])], with_it, self.cloud_time(), vault_keys.device_name())
            self.uploads.append((item["kind"], with_it))
        return {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "failed": []}

    async def synced(self, times=1, anew=False):
        for _ in range(times):
            if anew:
                self.h.storage.db.set_meta(cloud_keys.META_SINCE.format(partition=P), self.at(0))
            vault_keys._cache.clear()
            await self.h.client.sync_now()
            await self.settled()

    async def typed(self, namespace, vendor, value, **with_it):
        await vault_keys.keep(P, namespace, vendor, value, check=False, **with_it)

    def assert_settled(self):
        self.assertEqual(sorted(k["namespace"] for k in cloud_keys.in_cloud(self.h.storage, P)), ["search", "vectordb"])
        for namespace, vendor in (("vectordb", "zilliz"), ("search", "tavily")):
            self.assertEqual(self.meta(namespace, vendor)["updatedAt"], self.cloud[namespace][2])

    async def test_sync_this_mac_brings_this_macs_address_and_settings_though_the_keys_are_the_same(self):
        for off in (-30, 0, 30):
            with self.subTest(off=off), self.clock(off):
                address, settings = f"https://this-mac-{off}.example", {"maxResults": str(60 + off)}
                self.sign_in()
                await self.synced()
                self.uploads.clear()
                write_row("local", "vectordb", "zilliz", endpoint=address, webVendor="Zilliz", updatedAt="2026-12-19T00:00:00Z", setOn="Here")
                write_row("local", "search", "tavily", settings=settings, updatedAt="2026-12-19T00:00:00Z", setOn="Here")
                self.h.storage.attach_partition("local", P)
                for namespace, vendor in (("vectordb", "zilliz"), ("search", "tavily")):
                    self.assertTrue(await cloud_keys.set_here(P, namespace, vendor))
                await self.synced()
                self.assertEqual((self.cloud["vectordb"][:2], self.cloud["search"][:2]), (("tok", address), ("tvly", settings)))
                await self.synced(2, anew=True)
                self.assertEqual((sorted(self.uploads, key=str), self.replaced), ([("search", settings), ("vectordb", address)], []), "once each")
                self.assertEqual((self.meta("vectordb", "zilliz")["endpoint"], self.meta("search", "tavily")["settings"]), (address, settings))
                self.assert_settled()

    async def test_an_address_or_settings_typed_here_with_the_same_key_go_up(self):
        self.sign_in()
        await self.synced()
        with self.clock(0):
            await self.typed("vectordb", "zilliz", "tok", endpoint="https://new.example", webVendor="Zilliz")
            await self.typed("search", "tavily", "tvly", settings={"maxResults": "9"})
            await self.synced(3, anew=True)
        self.assertEqual((sorted(self.uploads, key=str), self.replaced), ([("search", {"maxResults": "9"}), ("vectordb", "https://new.example")], []))
        self.assertEqual(self.cloud["vectordb"][:2], ("tok", "https://new.example"))
        self.assert_settled()

    async def limited(self, limit):
        said = await vault_keys.store_web_search(P, {"settings": {"maxResults": limit}})
        self.assertEqual(said["toolCredentialStatus"]["settings"], {"maxResults": limit})

    async def test_a_search_limit_changed_alone_goes_up_without_the_key_which_stays_as_old_as_it_was(self):
        self.sign_in()
        await self.synced()
        for self.one_time in (False, True):
            with self.subTest(one_time=self.one_time):
                self.uploads.clear()
                key_set_at = self.meta("search", "tavily")["updatedAt"]
                await self.limited("7")
                self.assertEqual(self.meta("search", "tavily")["updatedAt"], key_set_at)
                # The website's key is newer than the one here, which must not go up in its place with the limit.
                value = f"tvly-{self.one_time}"
                self.cloud["search"] = (value, {"maxResults": "5"}, self.cloud_time(), "website")
                await self.synced(3)
                self.assertEqual((self.uploads, self.cloud["search"][:2]), ([("settings", {"maxResults": "7"})], (value, {"maxResults": "7"})), "once")
                self.assertEqual(self.script.vault[(P, "search", "tavily")], value)
                self.assertEqual(self.meta("search", "tavily")["setOn"], "website")
                self.assert_settled()
        for sent in (k for up in self.script.uploaded_keys for k in up["keys"]):
            self.assertIs(sent["settingsOnly"], True)

    async def test_a_search_limit_goes_with_a_key_that_goes_up_anyway(self):
        self.sign_in()
        await self.synced()
        with self.clock(0):
            await self.limited("7")
            await self.typed("search", "tavily", "mine")
            await self.limited("8")
            await self.synced(3)
        self.assertEqual((self.uploads, self.cloud["search"][:2]), ([("search", {"maxResults": "8"})], ("mine", {"maxResults": "8"})))

    async def test_a_search_limit_is_tried_until_the_cloud_took_or_refused_it_and_one_set_meanwhile_goes_next(self):
        self.sign_in()
        await self.synced()

        def answer(**refusal):
            return lambda items: {"uploaded": [], "failed": [{"kind": i["kind"], "vendor": i["vendor"], "code": "X", **refusal} for i in items]}

        await self.limited("7")
        self.script.upload_answer = answer(permanent=False)
        await self.synced(2)
        self.assertEqual(len(self.script.uploaded_keys), 2, "tried again")
        self.script.upload_answer = answer(permanent=True)
        await self.synced(2)
        self.assertEqual(len(self.script.uploaded_keys), 3, "once more, and no more")

        async def meanwhile(items):
            self.script.upload_answer = self.stored
            await self.limited("9")
            return self.stored(items)

        await self.limited("8")
        self.script.upload_answer = meanwhile
        await self.synced(3)
        self.assertEqual(self.uploads, [("settings", {"maxResults": "8"}), ("settings", {"maxResults": "9"})])

    async def test_the_app_is_told_the_address_its_token_was_saved_with_also_while_one_is_saved(self):
        await self.typed("vectordb", "zilliz", "old", endpoint="https://old.example", webVendor="Zilliz")
        self.assertEqual(await cloud_keys.address_of(P, "zilliz"), "https://old.example")
        promote, asked = vault_keys.vault_promote, []

        async def promoted(*where):
            done = await promote(*where)
            asked.append(asyncio.ensure_future(cloud_keys.address_of(P, "zilliz")))
            await asyncio.sleep(0.05)
            return done

        with patch.object(vault_keys, "vault_promote", promoted):
            await self.typed("vectordb", "zilliz", "new", endpoint="https://new.example", webVendor="Zilliz")
        self.assertEqual(await asked[0], "https://new.example", "the new token is in the vault already")
        self.assertIsNone(await cloud_keys.address_of(P, "other"))

    async def test_an_address_set_on_the_website_later_with_the_same_token_comes_down(self):
        self.sign_in()
        await self.synced()
        with self.clock(0):
            await self.typed("vectordb", "zilliz", "tok", endpoint="https://mine.example", webVendor="Zilliz")
            await self.synced(2)
        self.assertEqual(self.uploads, [("vectordb", "https://mine.example")])
        self.cloud["vectordb"] = ("tok", "https://newest.example", self.cloud_time(), "website")
        await self.synced(2)
        row = self.meta("vectordb", "zilliz")
        self.assertEqual((row["endpoint"], row["setOn"], len(self.uploads), self.replaced), ("https://newest.example", "website", 1, ["vectordb"]))
        self.assert_settled()


class OneWriterOfARowTest(_KeysTest):
    """The page, the cloud's answers and "Sync this Mac" write a key's row: none puts back what another wrote meanwhile."""

    async def test_a_key_typed_while_its_model_is_saved_keeps_its_row_and_the_model(self):
        for save in (lambda: vault_keys.select_on_first_key(P, "openai", "OPENAI"), self.save_config):
            with self.subTest(save):
                self.h.storage.delete_item(P, vault_keys.TABLE, {"keyName": "llm/openai"})
                self.set_here("llm", "openai", aiVendor="OPENAI")
                read, typed = vault_keys.meta, []

                def slow(*where):
                    row = read(*where)
                    if not typed:
                        typed.append(threading.Thread(target=vault_keys._set_here, args=(P, "llm", "openai"), kwargs={"updatedAt": self.at(1)}))
                        typed[0].start()
                        typed[0].join(0.3)
                    return row

                with patch.object(vault_keys, "meta", slow):
                    await asyncio.to_thread(save)
                    await asyncio.to_thread(typed[0].join)
                row = self.meta("llm", "openai")
                self.assertEqual((row["updatedAt"], bool(row["selectedModel"])), (self.at(1), True))

    def save_config(self):
        async def body():
            return {"aiVendor": "OPENAI", "model": "gpt-5.4-nano", "priority": 1}

        with patch.object(vault_keys, "identity_of", lambda _request: SimpleNamespace(partition=P)):
            saved = asyncio.run(vault_keys.store_vendor_config(SimpleNamespace(json=body)))
        self.assertEqual(saved, {"status": "success"})

    def test_nothing_writes_one_past_the_one_way(self):
        """A new writer takes `change_row`, or two of them lose each other's word again."""
        root, found = Path(vault_keys.__file__).parents[2], set()
        for folder in ("hosts/mac", "engine", "ports"):
            for file in (root / folder).rglob("*.py"):
                if "tests" in file.parts:
                    continue
                for outer in ast.walk(ast.parse(file.read_text())):
                    if not isinstance(outer, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        continue
                    for call in ast.walk(outer):
                        if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr in ("put_item", "update_item"):
                            tables = {ast.unparse(arg) for arg in call.args}
                            if tables & {"vault_keys.TABLE", "keys.TABLE", repr(vault_keys.TABLE), *(["TABLE"] if file.name == "keys.py" else [])}:
                                found.add((file.relative_to(root).as_posix(), outer.name))
        self.assertEqual(found, {("hosts/mac/keys.py", "change_row"), ("hosts/mac/keys.py", "write")})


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
        write_row(P, "llm", "anthropic", updatedAt="2026-12-23T00:00:00Z", setOn="Other Mac", aiVendor="CLAUDE",
                               **{cloud_keys.CLOUD_UPDATED_AT: "2026-12-23T00:00:00Z"})
        theirs = self.meta("llm", "anthropic")
        self.script.vault[(P, "llm", "anthropic")] = "theirs"
        write_row(P, "llm", "google", updatedAt="2026-12-23T00:00:00Z", setOn=vault_keys.device_name(), aiVendor="GEMINI")

        self.sign_in()
        await self.settled()

        self.assertEqual(len(self.script.uploaded_keys), 1, "one call to the app for every key due")
        handed = self.script.uploaded_keys[0]
        self.assertEqual(handed["partition"], P)
        self.assertEqual(handed["keys"], [
            {"kind": "embedding", "vendor": "VOYAGE", "namespace": "embedding", "name": "voyage", "knownSavedAt": "none"},
            {"kind": "llm", "vendor": "OPENAI", "aiVendor": "OPENAI", "namespace": "llm", "name": "openai", "knownSavedAt": "none"},
            {"kind": "llm", "vendor": "xai", "aiVendor": "xai", "namespace": "llm", "name": "xai", "knownSavedAt": "none"},
            {"kind": "search", "vendor": "WEB_SEARCH", "namespace": "search", "name": "tavily", "settings": {"maxResults": "5"}, "knownSavedAt": "none"},
            {"kind": "vectordb", "vendor": "Zilliz", "namespace": "vectordb", "name": "zilliz", "knownSavedAt": "none"},
        ], "a key set elsewhere and one the vault no longer holds never go; no value travels")
        self.assertNotIn("mine", str(handed))
        for namespace, vendor in (("llm", "openai"), ("llm", "xai"), ("embedding", "voyage"), ("vectordb", "zilliz"), ("search", "tavily")):
            self.assertEqual(self.meta(namespace, vendor)[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:00:00Z", (namespace, vendor))
        self.assertEqual(self.meta("llm", "anthropic"), theirs)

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
        self.assertEqual(self.meta("llm", "xai")[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:00:00Z")

    async def test_a_key_the_app_sets_itself_waits_for_the_ask_that_runs_and_goes_up_over_what_it_brought(self):
        order = []
        self.set_here("llm", "openai", aiVendor="OPENAI")

        def upload(items):
            order.append(self.script.vault[(P, "llm", "openai")])
            return {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "failed": []}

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

    async def test_a_key_set_here_by_a_clock_behind_the_clouds_is_the_later_one_and_goes_up(self):
        async def saved():
            self.script.vault[(P, "llm", "openai")] = "newer"
            await vault_keys.keep(P, "llm", "openai", "newer", check=False)

        for how, setting in (("saved in the engine", saved), ("set by the app", lambda: cloud_keys.set_here(P, "llm", "openai"))):
            with self.subTest(how):
                self.script.uploaded_keys.clear()
                self.script.wrapped_answer = self.accept_into_vault
                self.script.upload_answer = lambda items: {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "failed": []}
                self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI", "2100-01-01T00:00:00Z")], "now": "2100-01-01T00:00:01Z"})
                self.sign_in()
                await self.settled()
                await self.h.client.sync_now()
                await self.settled()
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])
                self.server.keys_reply = (200, {"keys": [], "now": "2100-01-01T00:00:02Z"})
                await setting()
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out must not delete it as one that comes back")
                await self.h.client.sync_now()
                await self.settled()
                self.assertEqual([k["name"] for up in self.script.uploaded_keys for k in up["keys"]], ["openai"])
                self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [{"namespace": "llm", "vendor": "openai"}])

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
            write_row(P, "vectordb", "zilliz", updatedAt="2026-12-20T00:00:00Z", setOn="website", **theirs)
            write_row("local", "vectordb", "zilliz", updatedAt="2026-12-19T00:00:00Z", setOn="Here", **its)
            before = vault_keys.meta("local", "vectordb", "zilliz")
            self.assertTrue(await cloud_keys.set_here(P, "vectordb", "zilliz"))
            row = self.meta("vectordb", "zilliz")
            self.assertEqual((row.get("endpoint"), row["setOn"], row[cloud_keys.CLOUD_UPDATED_AT]),
                             (address, vault_keys.device_name(), "2026-12-20T00:00:00Z"))
            self.assertGreater(row["updatedAt"], "2026-12-24", "set now, so it goes up")
            self.assertEqual(cloud_keys.upload_item(row) is None, address is None, "without an address it goes nowhere")
            self.assertEqual(vault_keys.meta("local", "vectordb", "zilliz"), before)
            self.h.storage.delete_item("local", vault_keys.TABLE, {"keyName": "vectordb/zilliz"})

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
        write = vault_keys.change_row

        def slow(*args):
            writing.set()
            go_on.wait(10)
            return write(*args)

        self.script.wrapped_answer = self.accept_into_vault
        self.server.keys_reply = (200, {"keys": [key("llm", "OPENAI"), key("llm", "CLAUDE")], "now": "2026-12-24T12:00:00Z"})
        with patch.object(vault_keys, "change_row", slow):
            self.sign_in()
            await asyncio.to_thread(writing.wait, 10)
            # Signed out first or not, the ask is still the account's.
            self.leave()

            async def removal():
                async with self.h.client.leaving(P):
                    self.h.storage.remove_partition(P, delete_workflows=lambda ids: None)

            leaving = asyncio.ensure_future(removal())
            await asyncio.sleep(0.05)
            self.assertFalse(leaving.done(), "the row being written is waited for")
            go_on.set()
            await leaving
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
        self.assertEqual({ask["since"] for ask in self.server.asks}, {None})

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
        refused = self.meta("llm", "openai")
        self.assertEqual((refused[cloud_keys.CLOUD_REFUSED_AT], refused["updatedAt"]), ("2026-12-24T12:00:00Z",) * 2)
        self.assertEqual(cloud_keys.in_cloud(self.h.storage, P), [], "a sign-out must not delete it as one that comes back")
        self.assertNotIn(cloud_keys.CLOUD_REFUSED_AT, self.meta("llm", "xai"))
        self.assertEqual(self.meta("llm", "xai")["updatedAt"], "2026-12-23T00:00:00Z", "no later than it was set")

        self.script.upload_answer = lambda items: {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "failed": []}
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[1]["keys"]], ["xai"], "the refused key waits, the other goes again")

        write_row(P, "llm", "openai", updatedAt="2026-12-23T09:00:00Z", setOn=vault_keys.device_name())
        await self.h.client.sync_now()
        await self.settled()
        self.assertEqual([k["name"] for k in self.script.uploaded_keys[2]["keys"]], ["openai"], "changed here: it goes again")
        self.assertEqual(self.meta("llm", "openai")[cloud_keys.CLOUD_UPDATED_AT], "2026-12-24T12:00:00Z")


if __name__ == "__main__":
    unittest.main()
