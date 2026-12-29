"""A partition attached or removed through the sidecar (I-9 rule 20; review
findings 4-6): nothing of a removed account remains, and neither operation
runs while a run is pending."""
import asyncio
import contextlib
import json
import os
import sqlite3
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from hosts.mac.tests.harness import IDENTITY, stream_turn
from hosts.mac.tests.test_durability import HELD, PARK_GRAPH, SPAWN_GRAPH, _Durable, _graphs, _seed

CUST = json.dumps({"mode": "signedIn", "partition": "cust-1", "user": {"id": "u1"}})
_ID_COLUMNS = ("workflow_uuid", "workflow_id", "thread_id", "run_id", "destination_uuid", "parent_workflow_id",
               "child_workflow_id")


EXTRACTION = "Existing memories (JSON array"


class StartingTest(unittest.TestCase):
    def test_no_partition_is_read_or_written_before_the_engine_is_ready(self):
        from hosts.mac import api, use_mac_bindings

        use_mac_bindings()
        import durable_runtime

        client = TestClient(api.create_app(b"token", version="1").app)
        with patch.object(durable_runtime, "is_ready", return_value=False):
            for method, path, body in (("GET", "keys-in-cloud", None), ("GET", "keys-in-cloud?ask=1", None), ("GET", "key-address/zilliz", None),
                                       ("GET", "connector-keys", None), ("POST", "key-set", {"namespace": "llm", "vendor": "openai"})):
                said = client.request(method, f"/engine/partitions/cust-1/{path}", json=body)
                self.assertEqual((said.status_code, said.json()["code"]), (503, "ENGINE_STARTING"), path)

    def test_a_removal_ends_the_accounts_sync_and_learning_first(self):
        from hosts.mac import api, cleanup, memory, sync, use_mac_bindings

        use_mac_bindings()
        import durable_runtime
        import ports

        done = []

        async def left(what, account_id):
            done.append((what, account_id))

        async def pending():
            return 0

        class Learner:
            async def leave(self, account_id):
                await left("learning", account_id)

        @contextlib.asynccontextmanager
        async def leaving(account_id):
            await left("sync", account_id)
            yield
            await left("taken again", account_id)

        class Store:
            def remove_partition(self, account_id):
                done.append(("rows", account_id))
                return {"items": 1}

        async def erase():
            done.append(("file", None))

        with patch.object(durable_runtime, "is_ready", return_value=True), patch.object(durable_runtime, "pending_runs", pending), \
                patch.object(memory, "learner", Learner), patch.object(sync, "leaving", leaving), \
                patch.object(ports, "installed", lambda _name: Store()), patch.object(cleanup, "erase", erase), patch.object(api, "_erasing", None), \
                TestClient(api.create_app(b"token", version="1").app) as client:
            said = client.delete("/engine/partitions/cust-1")
            self.assertEqual((said.status_code, said.json()), (200, {"items": 1}))
            self.assertEqual(client.get("/engine/partitions/erased").json(), {"erased": True})
        self.assertEqual(done, [("sync", "cust-1"), ("learning", "cust-1"), ("rows", "cust-1"), ("taken again", "cust-1"), ("file", None)])

    def test_the_answer_doesnt_wait_for_the_file_which_the_app_asks_for_once_it_is_signed_out(self):
        from hosts.mac import api, cleanup, memory, sync, use_mac_bindings

        use_mac_bindings()
        import durable_runtime
        import ports

        async def pending():
            return 0

        async def erase():
            await asyncio.sleep(60)

        class Learner:
            async def leave(self, account_id):
                pass

        class Store:
            def remove_partition(self, account_id):
                return {"items": 1}

        with patch.object(memory, "learner", Learner), patch.object(durable_runtime, "is_ready", return_value=True), patch.object(durable_runtime, "pending_runs", pending), \
                patch.object(sync, "leaving", lambda account: contextlib.nullcontext()), patch.object(ports, "installed", lambda _name: Store()), \
                patch.object(cleanup, "erase", erase), patch.object(api, "_erasing", None), patch.object(api, "ERASE_WAIT_S", 0.2), \
                TestClient(api.create_app(b"token", version="1").app) as client:
            started = time.monotonic()
            self.assertEqual(client.delete("/engine/partitions/cust-1").status_code, 200)
            self.assertLess(time.monotonic() - started, 10)
            self.assertEqual(client.get("/engine/partitions/erased").json(), {"erased": False})
            client.portal.call(lambda: api._erasing.cancel())


class AttachTest(unittest.TestCase):
    def attach(self, pending: list[int], saving=lambda: []) -> tuple:
        """The answer, and what was done for it. `pending` is what counts as pending, one look after the other."""
        from hosts.mac import api, memory, turns, use_mac_bindings

        use_mac_bindings()
        import durable_runtime
        import ports

        done = []

        async def looked():
            return pending.pop(0)

        class Learner:
            async def leave(self, account_id):
                done.append(("learning", account_id))

        class Store:
            def attach_partition(self, source, target):
                done.append(("rows", source, target))
                return {"items": 1}

        with patch.object(durable_runtime, "is_ready", return_value=True), patch.object(durable_runtime, "pending_runs", looked), \
                patch.object(memory, "learner", Learner), patch.object(turns, "savers", saving), \
                patch.object(api, "SAVED_WAIT_S", 0.05), patch.object(ports, "installed", lambda _name: Store()):
            said = TestClient(api.create_app(b"token", version="1").app).post(
                "/engine/partitions/attach", json={"from": "local", "to": "cust-1"})
        return said.status_code, said.json(), done

    def test_learning_ends_before_the_rows_move(self):
        self.assertEqual(self.attach([0, 0]), (200, {"items": 1}, [("learning", "local"), ("rows", "local", "cust-1")]))

    def test_nothing_moves_while_a_reply_cant_be_saved(self):
        answer = self.attach([0, 0], saving=lambda: [asyncio.ensure_future(asyncio.sleep(60))])
        self.assertEqual(answer, (409, {"code": "PARTITION_BUSY"}, []))

    def test_nothing_moves_when_a_run_began_during_the_wait(self):
        code, said, done = self.attach([0, 1])
        self.assertEqual((code, said), (409, {"code": "PARTITION_BUSY"}))
        self.assertNotIn(("rows", "local", "cust-1"), done)


def _items(sidecar, account: str, table: str) -> list[dict]:
    conn = sidecar.db()
    try:
        return [json.loads(body) for (body,) in
                conn.execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? ORDER BY pk", (account, table))]
    finally:
        conn.close()


def _seen(what: str, test, timeout: float = 30.0):
    deadline = time.time() + timeout
    while not (found := test()):
        if time.time() > deadline:
            raise AssertionError(f"not in time: {what}")
        time.sleep(0.05)
    return found


class AttachDuringAReplysEndTest(_Durable):
    """What still writes for This Mac when its rows become an account's (UA-903)."""
    env = {"MEMORY_FLUSH_DELAY_SEC": "0.1"}

    def attach(self, target: str) -> None:
        """Attaches This Mac to the account the moment the engine lets it."""
        def attached():
            said = self.sidecar.post("/engine/partitions/attach", json={"from": "local", "to": target})
            self.assertIn(said.status_code, (200, 409), said.text)
            return said.status_code == 200

        deadline = time.time() + 60
        while not attached():
            self.assertLess(time.time(), deadline)
            time.sleep(0.005)

    def test_the_reply_goes_along(self):
        for n in range(3):
            with self.subTest(n):
                self.script.answers["FINAL"] = f"the reply {n}"
                run = self.turn(f"question {n}")
                self.parked(run)
                self.resume(run)
                self.attach(f"cust-{n}")
                replies = [m["text"] for m in _items(self.sidecar, f"cust-{n}", "Message") if m["role"] == "assistant"]
                self.assertEqual(replies, [f"the reply {n}"], self.sidecar.logs()[-3000:])
                self.assertEqual([c.get("pendingRuns") for c in _items(self.sidecar, f"cust-{n}", "Conversation")], [[]])
                self.assertEqual(_items(self.sidecar, "local", "Message"), [])
                _seed(self.sidecar)

    def test_the_title_goes_along_and_what_is_learned_is_the_accounts(self):
        self.script.answers.update({"I moved": "Welcome.", "Title for": "Moving to Porto", "And now": "Now you eat.",
                                    EXTRACTION: json.dumps({"operations": [
                                        {"op": "ADD", "text": "Lives in Porto.", "kind": "CORE", "messageIndex": 1}]})})
        self.script.hold.update({"Title for": 1.0, EXTRACTION: HELD})
        self.done(self.turn("I moved to Porto.", graph=None))
        _seen("the learning", lambda: self.calls(EXTRACTION))
        self.attach("cust-1")
        [chat] = _items(self.sidecar, "cust-1", "Conversation")
        self.assertEqual(chat["title"], "Moving to Porto")

        def memories(account: str) -> list[str]:
            return [m["text"] for m in _items(self.sidecar, account, "CustomerMemory") if m["memoryId"].startswith("MEM#")]

        self.script.hold[EXTRACTION] = 0.0
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "prompt": {"prompt": "And now?"},
                "conversationId": chat["conversationId"], "client": "mac"}
        _, frames = stream_turn(self.sidecar, body, identity=CUST)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        _seen("the memory in the account", lambda: memories("cust-1"))
        self.assertEqual((memories("cust-1"), memories("local")), (["Lives in Porto."], []))
        learned = next(c for c in reversed(self.script.calls) if c["prompt"].startswith(EXTRACTION))
        self.assertIn("I moved to Porto.", learned["prompt"], "the exchange whose learning the attach ended is in it")


class PartitionTest(_Durable):
    def _ids_of(self, runs: list[str]) -> set[str]:
        conn = self.sidecar.db()
        try:
            found = set(runs)
            frontier = list(runs)
            while frontier:
                marks = ",".join("?" * len(frontier))
                children = [r[0] for r in conn.execute(
                    f"SELECT workflow_uuid FROM workflow_status WHERE parent_workflow_id IN ({marks})", frontier)]
                frontier = [c for c in children if c not in found]
                found.update(frontier)
            return found
        finally:
            conn.close()

    def _leftovers(self, account: str, ids: set[str]) -> dict:
        conn = self.sidecar.db()
        try:
            out = {}
            for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'"):
                columns = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
                n = 0
                if "account_id" in columns:
                    n += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE account_id = ?", (account,)).fetchone()[0]
                for column in [c for c in columns if c in _ID_COLUMNS]:
                    marks = ",".join("?" * len(ids))
                    n += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {column} IN ({marks})",
                                      list(ids)).fetchone()[0]
                if n:
                    out[table] = n
            return out
        finally:
            conn.close()

    def test_nothing_of_a_removed_account_remains_and_a_pending_run_blocks_it(self):
        _seed(self.sidecar, "cust-1")
        self.script.tool_calls["SPAWN"] = [{"id": "call_1", "type": "function", "function": {
            "name": "spawn_agent", "arguments": json.dumps({"purpose": "p", "prompt": "CHILD task"})}}]
        self.script.answers["SPAWN"] = "parent"
        spawned = self.turn("SPAWN a child", graph=SPAWN_GRAPH, identity=CUST)
        self.done(spawned)
        parked = self.turn("park for cust-1", graph=PARK_GRAPH, identity=CUST)
        self.parked(parked)
        folder = os.path.join(self.sidecar.data_dir, "blobs", "cust-1", "C1")
        os.makedirs(folder)
        with open(os.path.join(folder, "a.png"), "wb") as f:
            f.write(b"png")
        local = self.turn("a local turn", graph=PARK_GRAPH)
        self.parked(local)

        with self.sidecar.client() as c:
            busy = c.delete("/engine/partitions/cust-1")
            self.assertEqual((busy.status_code, busy.json()), (409, {"code": "PARTITION_BUSY"}))
            busy = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-2"})
            self.assertEqual(busy.status_code, 409)
        self.resume(parked, identity=CUST)
        self.done(parked)
        self.resume(local)
        self.done(local)
        ids = self._ids_of([spawned, parked])
        for run in (*ids, local):
            self.wait_status(run, "SUCCESS")

        self.assertGreater(len(ids), 2)
        with self.sidecar.client() as c:
            removed = c.delete("/engine/partitions/cust-1")
        self.assertEqual(removed.status_code, 200, removed.text)
        self.assertEqual(removed.json()["blobs"], 1)
        self.assertEqual(self._leftovers("cust-1", ids), {})
        self.assertFalse(os.path.exists(os.path.join(self.sidecar.data_dir, "blobs", "cust-1")))
        self.assertTrue(self._leftovers("local", {local}))

        with self.sidecar.client() as c:
            attached = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-2"})
        self.assertEqual(attached.status_code, 200, attached.text)
        self.assertEqual(self._leftovers("local", {"-"}), {})
        conn = self.sidecar.db()
        try:
            owner = conn.execute("SELECT account_id FROM runs WHERE run_id = ?", (local,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(owner, "cust-2")

    def _on_disk(self, word: str) -> list[str]:
        """The engine's files that hold the word, a deleted row's leftovers included."""
        found = []
        for folder, _, names in os.walk(self.sidecar.data_dir):
            for name in names:
                try:
                    with open(os.path.join(folder, name), "rb") as f:
                        if word in f.read().lower().decode("latin-1"):
                            found.append(name)
                except FileNotFoundError:
                    pass
        return sorted(found)

    def test_files_that_a_crash_kept_from_following_their_rows_do_at_the_next_start(self):
        self.sidecar.kill9()
        folder = os.path.join(self.sidecar.data_dir, "blobs", "customers")
        for partition in ("cust-1", "local"):
            os.makedirs(os.path.join(folder, partition, "attachments"))
            with open(os.path.join(folder, partition, "attachments", "a.png"), "wb") as f:
                f.write(b"png")
        conn = sqlite3.connect(os.path.join(self.sidecar.data_dir, "engine.sqlite"))
        try:
            for name, source, target in (("1", "customers/cust-1/", None), ("2", "customers/local/", "customers/cust-2/")):
                conn.execute("INSERT INTO engine_meta (key, value) VALUES (?, ?)", (
                    f"files_due:{name}", json.dumps({"keys": [f"{source}attachments/a.png"], "sources": [source], "target": target})))
            conn.commit()
        finally:
            conn.close()
        self.sidecar.start()
        self.assertEqual([os.path.relpath(os.path.join(at, name), folder) for at, _, names in os.walk(folder) for name in names], ["cust-2/attachments/a.png"])
        self.assertEqual(os.listdir(folder), ["cust-2"])
        conn = self.sidecar.db()
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM engine_meta WHERE key LIKE 'files_due:%'").fetchone()[0], 0)
        finally:
            conn.close()

    def test_no_word_of_a_removed_account_can_be_read_in_a_file_and_this_macs_own_stay(self):
        theirs, mine = "quittenmus", "zwetschgen"
        _seed(self.sidecar, "cust-1")
        for word, identity in ((theirs, CUST), (mine, IDENTITY)):
            self.script.answers[word] = f"the recipe for {word}"
            run = self.turn(f"park {word}", graph=PARK_GRAPH, identity=identity)
            self.parked(run)
            self.resume(run, identity=identity)
            self.done(run)
            with self.sidecar.client() as c:
                made = c.post("/api/v1/memories", json={"text": f"Likes {word}.", "kind": "CORE"}, headers={"X-Identity": identity})
                self.assertLess(made.status_code, 300, made.text)
        conn = self.sidecar.db()
        try:
            deadline = time.time() + 30
            while conn.execute("SELECT COUNT(*) FROM search_fts WHERE search_fts MATCH ?", (theirs,)).fetchone()[0] < 2:
                self.assertLess(time.time(), deadline, "the search index never had it")
                time.sleep(0.1)
        finally:
            conn.close()
        self.assertTrue(self._on_disk(theirs))
        with self.sidecar.client(timeout=60) as c:
            removed = c.delete("/engine/partitions/cust-1")
            self.assertEqual(removed.status_code, 200, removed.text)
            self.assertEqual(c.get("/engine/partitions/erased").json(), {"erased": True})
        self.assertEqual(self._on_disk(theirs), [])
        self.assertTrue(self._on_disk(mine))
        self.assertNotIn(theirs, self.sidecar.logs().lower())
        conn = self.sidecar.db()
        try:
            left = [r[0] for r in conn.execute("SELECT key FROM engine_meta WHERE key = 'erase_due' OR key LIKE '%cust-1%'")]
            self.assertEqual(left, [])
            self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertTrue(conn.execute("SELECT COUNT(*) FROM search_fts WHERE search_fts MATCH ?", (mine,)).fetchone()[0])
        finally:
            conn.close()

    def test_counts_say_what_a_partition_holds_here(self):
        _seed(self.sidecar, "cust-1")
        with self.sidecar.client() as c:
            counted = c.get("/engine/partitions/cust-1/counts")
            self.assertEqual(counted.status_code, 200, counted.text)
            self.assertEqual(counted.json(), {"conversations": 0, "projects": 0, "agents": len(_graphs()), "instructions": 0,
                                              "parts": 0, "connectors": 0, "jobs": 0, "onlyHere": 0})
            self.assertEqual(c.get("/engine/partitions/cust-2/counts").json()["agents"], 0)
            self.assertEqual(c.get("/engine/partitions/bad%20id/counts").status_code, 400)

    def test_the_counts_of_an_account_say_how_much_is_only_on_this_mac(self):
        with self.sidecar.client() as c:
            for identity in (CUST, IDENTITY):
                made = c.post("/api/v1/project", json={"name": "Garden", "space": "build"}, headers={"X-Identity": identity})
                self.assertLess(made.status_code, 300, made.text)
            counts = {account: c.get(f"/engine/partitions/{account}/counts").json() for account in ("cust-1", "cust-2", "local")}
        self.assertEqual([(n["projects"], n["onlyHere"]) for n in (counts["cust-1"], counts["cust-2"])], [(1, 1), (0, 0)])
        # This Mac's own rows never sync, so there is nothing to compare them with.
        self.assertEqual((counts["local"]["projects"], "onlyHere" in counts["local"]), (1, False))

    def _write(self, statement: str, *rows: tuple) -> None:
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        try:
            conn.executemany(statement, rows)
            conn.commit()
        finally:
            conn.close()

    def _vendor_key(self, partition: str, name: str, **fields) -> None:
        namespace, vendor = name.split("/")
        row = {"keyName": name, "namespace": namespace, "vendor": vendor, "setOn": "website", "updatedAt": "2026-12-20T00:00:00Z",
               "customerId": partition, **fields}
        self._write("INSERT INTO items (account_id, tbl, pk, body) VALUES (?, 'VendorKeys', ?, ?)", (partition, name, json.dumps(row)))

    def _vendor_rows(self, partition: str) -> dict:
        conn = self.sidecar.db()
        try:
            return {pk: json.loads(body) for pk, body in
                    conn.execute("SELECT pk, body FROM items WHERE account_id = ? AND tbl = 'VendorKeys'", (partition,))}
        finally:
            conn.close()

    def test_says_which_connector_keys_the_cloud_has_of_the_account_alone(self):
        for partition, said in (("cust-1", '{"GITHUB": "2026-12-28T09:15:02.123400Z"}'), ("cust-3", "null")):
            self._write("INSERT INTO engine_meta (key, value) VALUES (?, ?)", (f"cloud_connector_keys:{partition}", said))
        with self.sidecar.client() as c:
            said = [c.get(f"/engine/partitions/{partition}/connector-keys").json()["connectorKeys"] for partition in ("cust-1", "cust-2", "cust-3")]
            self.assertEqual(said, [{"GITHUB": "2026-12-28T09:15:02.123400Z"}, None, None])
            self.assertEqual(c.get("/engine/partitions/bad%20id/connector-keys").status_code, 400)

    def test_says_which_of_a_partitions_keys_the_cloud_has_and_whether_it_was_asked(self):
        self._vendor_key("cust-1", "llm/openai", cloudUpdatedAt="2026-12-20T00:00:00Z")
        self._vendor_key("cust-1", "llm/xai")
        with self.sidecar.client() as c:
            self.assertEqual(c.get("/engine/partitions/cust-1/keys-in-cloud").json(),
                             {"answered": False, "keys": [{"namespace": "llm", "vendor": "openai"}]}, "no account is in use, so none is asked for")
            self.assertEqual(c.get("/engine/partitions/cust-2/keys-in-cloud").json(), {"answered": False, "keys": []})
            self.assertEqual(c.get("/engine/partitions/bad%20id/keys-in-cloud").status_code, 400)
            self.assertEqual(c.get("/engine/partitions/cust-1/keys-in-cloud?ask=1").json(),
                             {"answered": False, "keys": [{"namespace": "llm", "vendor": "openai"}]})
            quiet = c.post("/engine/partitions/cust-1/keys-quiet")
            self.assertEqual((quiet.status_code, quiet.json()), (200, {"quiet": True}))
            self.assertEqual(c.post("/engine/partitions/bad%20id/keys-quiet").status_code, 400)

    def test_an_attach_leaves_every_vendor_keys_row_where_its_key_is_until_the_app_moved_both(self):
        theirs = {"endpoint": "https://account.example", "webVendor": "Zilliz", "cloudUpdatedAt": "2026-12-20T00:00:00Z"}
        its = {"endpoint": "https://this-mac.example", "webVendor": "Zilliz", "updatedAt": "2026-12-22T00:00:00Z", "setOn": "Here"}
        self._vendor_key("cust-1", "vectordb/zilliz", **theirs)
        self._vendor_key("local", "vectordb/zilliz", **its)
        self._vendor_key("local", "llm/openai", selectedModel="its")
        before = self._vendor_rows("cust-1"), self._vendor_rows("local")
        with self.sidecar.client() as c:
            attached = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-1"})
            self.assertEqual(attached.status_code, 200, attached.text)
            self.assertEqual((self._vendor_rows("cust-1"), self._vendor_rows("local")), before)

            for vendor in ("vectordb/zilliz", "llm/openai"):
                namespace, name = vendor.split("/")
                self.assertEqual(c.post("/engine/partitions/cust-1/key-set", json={"namespace": namespace, "vendor": name}).status_code, 200)
            self.assertEqual([c.get(f"/engine/partitions/{path}").json() for path in ("cust-1/key-address/zilliz", "cust-2/key-address/zilliz")],
                             [{"address": "https://this-mac.example"}, {"address": None}], "the account's own alone")
            for path in ("bad%20id/key-address/zilliz", "cust-1/key-address/zil-liz"):
                self.assertEqual(c.get(f"/engine/partitions/{path}").status_code, 400, path)
        rows = self._vendor_rows("cust-1")
        row = rows["vectordb/zilliz"]
        self.assertEqual((row["endpoint"], row["cloudUpdatedAt"], row["customerId"]), ("https://this-mac.example", "2026-12-20T00:00:00Z", "cust-1"))
        self.assertGreater(row["updatedAt"], its["updatedAt"], "set now, not when This Mac's was")
        self.assertNotIn(row["setOn"], ("website", "Here"))
        self.assertEqual((rows["llm/openai"]["selectedModel"], rows["llm/openai"]["customerId"]), ("its", "cust-1"))
        self.assertEqual(self._vendor_rows("local"), before[1], "for as long as the app may still have its key")

    def test_a_key_the_app_sets_itself_is_written_in_the_partitions_own_row(self):
        def rows():
            with self.sidecar.client() as c:
                return {partition: [(k["namespace"], k["vendor"]) for k in
                                    c.get(f"/engine/partitions/{partition}/keys-in-cloud").json()["keys"]]
                        for partition in ("cust-1", "cust-2")}

        for partition in ("cust-1", "cust-2"):
            self._vendor_key(partition, "llm/openai", cloudUpdatedAt="2026-12-20T00:00:00Z")
        self.assertEqual(rows(), {"cust-1": [("llm", "openai")], "cust-2": [("llm", "openai")]})
        with self.sidecar.client() as c:
            said = c.post("/engine/partitions/cust-1/key-set", json={"namespace": "llm", "vendor": "openai"})
            self.assertEqual((said.status_code, said.json()), (200, {"set": True}))
            self.assertEqual(rows(), {"cust-1": [], "cust-2": [("llm", "openai")]}, "the cloud has the one before it")
            self.assertNotEqual(self._vendor_rows("cust-1")["llm/openai"]["setOn"], "website", "it was set on this Mac, so the cloud's doesn't replace it")
            for where, body in (("bad%20id", {"namespace": "llm", "vendor": "openai"}), ("cust-1", {"namespace": "tool", "vendor": "openai"}),
                                ("cust-1", {"namespace": "llm", "vendor": "../x"}), ("cust-1", {"namespace": "llm"}), ("cust-1", [])):
                self.assertEqual(c.post(f"/engine/partitions/{where}/key-set", json=body).status_code, 400, (where, body))
