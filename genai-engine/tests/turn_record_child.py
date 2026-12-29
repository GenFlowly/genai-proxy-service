"""
The cloud engine's turn route over DBOS on SQLite, in a process of its own, for tests/test_turn_record.py.
Not a test module.

    python tests/turn_record_child.py <directory> <machine> <release> <mode>

What outlives the process stands in <directory>: DBOS's rows (dbos.sqlite), and in world.sqlite the runs'
events, the database's rows and a log of what was done. The model is a script: it says "Hello", waits for a file "go"
in the directory when the prompt says so, says " Ada" and ends. The database takes no reply while there is a file "away",
and what became of a reply can't be noted while there is a file "unnoted".

Modes; each prints a JSON object at its end:
  claims    who gets a turn when starts and withdrawals meet, through the route
  start     starts a turn whose model waits, prints its marks and goes on until it is killed
  take-up   the engine after a restart; looks at the replies that are due, waits for what it took up and prints what
            the chat has
  take      takes the reply of the first run up and dies
  nameless  ends the runs that name no machine, as the cleanup does
  odd-rows  looks at replies that are due of which some have a row of another release
  no-rows   starts turns while the runs' database is away, and after that
"""
import asyncio
import json
import os
import pathlib
import sqlite3
import sys
import time

DIR, MACHINE, RELEASE, MODE = sys.argv[1:5]
DIR = pathlib.Path(DIR)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.update({"DATABASE_URL": f"sqlite:///{DIR / 'dbos.sqlite'}", "FLY_MACHINE_ID": MACHINE,
                   "DBOS_INTERNAL_QUEUE_POLL_SEC": "0.2", "RUN_START_WAIT_SEC": "1" if MODE == "no-rows" else "60", "LITELLM_LOCAL_MODEL_COST_MAP": "True"})
if RELEASE != "-":
    os.environ["ENGINE_RELEASE"] = RELEASE

import hosts.cloud  # noqa: E402,F401  puts the engine and cloud roots on sys.path
import durable_runtime  # noqa: E402  constructs DBOS on the SQLite file
import run_events  # noqa: E402
import runs  # noqa: E402
import replies_due  # noqa: E402
import sqlalchemy.exc  # noqa: E402
from dbos import DBOS  # noqa: E402
from dbos._dbos import _get_dbos_instance  # noqa: E402
from routes import runs as runs_route  # noqa: E402
from routes import turns as route  # noqa: E402
from tests.service_auth_support import Signer, guarded_app, httpx  # noqa: E402
from turn_semantics import turn as turns  # noqa: E402

world = sqlite3.connect(DIR / "world.sqlite", timeout=30, isolation_level=None, check_same_thread=False)
world.execute("PRAGMA journal_mode=WAL")
world.execute("CREATE TABLE IF NOT EXISTS events (run_id, seq, event, terminal, at, PRIMARY KEY (run_id, seq))")
world.execute("CREATE TABLE IF NOT EXISTS items (account, tab, pk, item, PRIMARY KEY (account, tab, pk))")
world.execute("CREATE TABLE IF NOT EXISTS log (what, id)")


def note(what: str, about: str) -> None:
    world.execute("INSERT INTO log VALUES (?, ?)", (what, about))


def noted(what: str) -> list[str]:
    return [i for (i,) in world.execute("SELECT id FROM log WHERE what = ? ORDER BY rowid", (what,))]


class Storage:
    """The generic storage port over world.sqlite."""

    @staticmethod
    def _pk(table, key):
        from ports.storage import TABLE_KEYS
        return key[TABLE_KEYS[table]]

    def get_item(self, account, table, key):
        row = world.execute("SELECT item FROM items WHERE account = ? AND tab = ? AND pk = ?", (account, table, self._pk(table, key))).fetchone()
        return json.loads(row[0]) if row else None

    def put_item(self, account, table, item):
        if table == "CustomerAIUsage":
            note("usage", str(item["requestCount"]))
        if table == "Message" and item["role"] == "assistant":
            note("reply", item["messageId"])
        world.execute("INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?)",
                      (account, table, self._pk(table, item), json.dumps({**item, "customerId": account})))

    def update_item(self, account, table, key, changes):
        row = self.get_item(account, table, key)
        if row is not None:
            self.put_item(account, table, {**row, **changes})

    def delete_item(self, account, table, key):
        world.execute("DELETE FROM items WHERE account = ? AND tab = ? AND pk = ?", (account, table, self._pk(table, key)))

    def conversation_messages(self, account, conversation_id):
        return [item for (raw,) in world.execute("SELECT item FROM items WHERE account = ? AND tab = 'Message'", (account,))
                if (item := json.loads(raw))["conversationId"] == conversation_id]


class Store(turns.PortTurnStore):
    def put_message(self, account_id, item, at=None):
        if item["role"] == "assistant" and (DIR / "away").exists():
            raise turns.StoreAway("no answer")
        super().put_message(account_id, item, at)

    def catalog_rates(self, vendor, model):
        return None


async def publish(run_id, event, terminal=False):
    seq, = world.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?", (run_id,)).fetchone()
    world.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?)", (run_id, seq, json.dumps(event), terminal, time.time()))
    return seq


async def read_since(run_id, from_seq=0, limit=500):
    return [{"seq": seq, "event": json.loads(event), "terminal": bool(terminal), "at": at} for seq, event, terminal, at in world.execute(
        "SELECT seq, event, terminal, at FROM events WHERE run_id = ? AND seq > ? ORDER BY seq", (run_id, from_seq))]


async def latest_seq(run_id):
    return world.execute("SELECT COALESCE(MAX(seq), 0) FROM events WHERE run_id = ?", (run_id,)).fetchone()[0]


noting = runs.note_reply


async def note_reply(run_id, reply):
    if (DIR / "unnoted").exists():
        raise ConnectionError("no database")
    await noting(run_id, reply)


async def nothing(*_args):
    return None


async def model(run_id, run_input):
    note("model", run_id)
    if noted("model").count(run_id) > 1:
        await publish(run_id, {"run_restarted": True})
    await publish(run_id, {"content": "Hello"})
    while "wait" in run_input["raw_data"]["query_data"] and not (DIR / "go").exists():
        await asyncio.sleep(0.05)
    await publish(run_id, {"content": " Ada"})
    await publish(run_id, {"usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5}})
    await publish(run_id, {"status": "completed", "run_id": run_id, "generated_response": "Hello Ada"}, terminal=True)
    return {}


run_events.publish, run_events.read_since, run_events.latest_seq = publish, read_since, latest_seq
run_events.elapsed_ms = run_events.awaiting_input = nothing
runs._run_agent_graph, runs.note_reply = model, note_reply
storage = Storage()
route._store = Store(storage)


def body(prompt, conversation_id=""):
    return {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-5.4-nano"}, "prompt": {"prompt": prompt},
            "conversationId": conversation_id, "client": "REACT_APP"}


def run_id_of(number: int, customer: str = "cust-1") -> str:
    return f"eng_{customer}_{number:032x}"


def client(customer: str = "cust-1"):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=guarded_app(route.router, runs_route.router), raise_app_exceptions=False),
                             base_url="http://engine", auth=Signer(), headers={"X-Customer-Id": customer}, timeout=60)


async def ask(proxy, run_id, prompt="hi"):
    answer = await proxy.post(f"/turns/generate-text-stream?runId={run_id}", json=body(prompt))
    return {"status": answer.status_code, "ids": {k: v for k, v in answer.headers.items() if k.startswith("x-")}, "text": answer.text}


async def take_back(proxy, run_id):
    answer = await proxy.post(f"/turns/runs/{run_id}/withdraw")
    return {"status": answer.status_code, "ids": {k: v for k, v in answer.headers.items() if k.startswith("x-")}, "text": answer.text}


async def settled():
    while turns._finalizers or turns._dropping:
        await asyncio.gather(*turns._finalizers.values(), *turns._dropping, return_exceptions=True)


def chats() -> list[dict]:
    return [json.loads(raw) for (raw,) in world.execute("SELECT item FROM items WHERE tab = 'Conversation'")]


def replies() -> list[dict]:
    return [m for (raw,) in world.execute("SELECT item FROM items WHERE tab = 'Message'") if (m := json.loads(raw))["role"] == "assistant"]


async def claims() -> dict:
    out = {}
    async with client() as proxy, client("cust-2") as other:
        out["started"] = await ask(proxy, run_id_of(1), "My name is Ada")
        await settled()
        out["row"] = await runs.record_of(run_id_of(1))
        out["asked after"] = await take_back(proxy, run_id_of(1))
        out["asked again to start"] = await ask(proxy, run_id_of(1))

        out["asked before"] = await take_back(proxy, run_id_of(2))
        out["started after"] = await ask(proxy, run_id_of(2))
        out["asked twice"] = await take_back(proxy, run_id_of(2))

        foreign = {"of another": run_id_of(1), "of another, unknown": run_id_of(3), "malformed": "eng_cust-2_x", "a name in it": f"{run_id_of(9, 'cust-2')}_reply",
                   "a run of the server's": "run_1"}
        out["refused"] = {what: await take_back(other, run_id) for what, run_id in foreign.items()}
        out["refused to start"] = {what: (await ask(other, run_id))["status"] for what, run_id in foreign.items()}
        out["not taken by it"] = (await ask(proxy, run_id_of(3)))["status"]

        async def meet(i, pause):
            async def after_a_pause():
                await asyncio.sleep(pause)
                return await take_back(proxy, run_id_of(i))

            started, taken_back = await asyncio.gather(ask(proxy, run_id_of(i)), after_a_pause())
            return [started["status"], taken_back["status"], noted("model").count(run_id_of(i))]

        async def of_the_server(run_id):
            answer = await proxy.post("/runs", json={
                "customer_id": "cust-1", "client": "REACT_APP", "data_type": "text", "raw_data": {"query_data": "hi"},
                "llm_provider": "openai", "llm_model": "gpt-5.4-nano", "run_id": run_id})
            return answer.status_code

        mine, back = (run_id_of(n).replace("eng_cust-1_", "run_") for n in (1, 2))
        out["server's"] = [await of_the_server(mine), await of_the_server(mine), (await take_back(proxy, mine))["status"],
                           (await take_back(proxy, back))["status"], await of_the_server(back)]
        out["another's"] = [await take_back(other, run_id) for run_id in (mine, back)]
        out["server's"].append((await take_back(proxy, mine))["status"])
        await (await DBOS.retrieve_workflow_async(mine)).get_result()
        out["server's models"] = [noted("model").count(run_id) for run_id in (mine, back)]

        # The withdrawal comes earlier or later until both have won, and a while beyond.
        out["meets"], pause = [], 0.03
        for i in range(100, 160):
            out["meets"].append(await meet(i, pause))
            pause = max(0.0, pause + (0.002 if out["meets"][-1][0] == 409 else -0.002))

        begin = DBOS.start_workflow_async

        async def lost(workflow, *args):
            await begin(workflow, *args)
            raise ConnectionError("the row's commit wasn't answered") if workflow is runs.agent_run else None

        DBOS.start_workflow_async = lost
        out["start lost"] = (await ask(proxy, run_id_of(40), "a lost start"))["status"]
        DBOS.start_workflow_async = begin
        out["asked about it"] = await take_back(proxy, run_id_of(40))
        await settled()
        out["its reply"] = [r["text"] for r in replies() if r["messageId"] == out["asked about it"]["ids"]["x-response-message-id"]]

        # The row can't be written, and DBOS tries again and again: the proxy has long asked about the run by then.
        rows, tried = _get_dbos_instance()._sys_db, asyncio.Event()
        write, loop = rows._insert_workflow_status, asyncio.get_running_loop()

        def away(status, *args, **kwargs):
            if status["workflow_uuid"] == run_id_of(42) and status["name"] == "agent_run" and not back:
                loop.call_soon_threadsafe(tried.set)
                raise sqlalchemy.exc.TimeoutError("no connection")
            return write(status, *args, **kwargs)

        rows._insert_workflow_status, back = away, []
        late = asyncio.create_task(ask(proxy, run_id_of(42), "a late start"))
        await tried.wait()
        out["asked during a start"] = (await take_back(proxy, run_id_of(42)))["status"]
        back.append(True)
        out["started late"] = [(await late)["status"], noted("model").count(run_id_of(42))]
        rows._insert_workflow_status = write

        def no_answer(*_args, **_kwargs):
            raise ValueError("no answer can be made")

        respond, route.StreamingResponse = route.StreamingResponse, no_answer
        out["started, not answered"] = (await ask(proxy, run_id_of(43), "no answer"))["status"]
        route.StreamingResponse = respond
        found = await take_back(proxy, run_id_of(43))
        await settled()
        out["asked about its answer"] = [found["status"], [r["text"] for r in replies() if r["messageId"] == found["ids"]["x-response-message-id"]]]

        async def never(*_args):
            raise ConnectionError("no database")

        DBOS.start_workflow_async = never
        turns.PENDING_RETRY_SEC = (0.2,)
        out["not started"] = (await ask(proxy, run_id_of(41), "never started"))["status"]
        await asyncio.sleep(0.1)
        DBOS.start_workflow_async = begin
        await settled()
        out["asked about that"] = (await take_back(proxy, run_id_of(41)))["status"]
        await settled()
        out["marks"] = [entry for chat in chats() for entry in chat.get("pendingRuns") or []]
        out["rows"] = sorted({(await runs.record_of(run_id_of(i))).get("reply", "-") for i in (1, 2, 3, 40, 41, 42, 43)})
    return out


async def start() -> None:
    turn = await route._start(route._identity(None), body("please wait"), body("")["aiConfig"], run_id=run_id_of(1))
    while not noted("model"):
        await asyncio.sleep(0.01)
    print(json.dumps({"reply": turn.response_message_id, "marks": chats()[0]["pendingRuns"]}), flush=True)
    await asyncio.sleep(3600)


async def take_up() -> dict:
    taken = await replies_due.take_up()
    again = await replies_due.take_up()
    async with asyncio.timeout(60):
        await settled()
    return {"taken": taken, "again": again, "left": replies_due._left_behind, "replies": replies(), "stored": noted("reply"),
            "usage": noted("usage"), "models": noted("model"), "marks": [m for chat in chats() for m in chat.get("pendingRuns") or []],
            "row": (await runs.record_of(run_id_of(1))).get("reply")}


async def nameless() -> dict:
    await durable_runtime._end_shared_runs()
    await asyncio.sleep(1)
    row, = await DBOS.list_workflows_async(name="agent_run")
    return {"models": noted("model"), "status": row.status, "machine": row.executor_id}


async def odd_rows() -> dict:
    """Five replies are due whose runs have ended: of the first all is known, of the others something isn't."""
    route._identity = lambda _request: turns.Identity("cust-1")
    (DIR / "away").touch()
    for n in range(1, 6):
        await route._start(route._identity(None), body(f"hi {n}"), body("")["aiConfig"], run_id=run_id_of(n))
        await (await DBOS.retrieve_workflow_async(run_id_of(n))).get_result()
    waiting = [*turns._finalizers.values()]
    for task in waiting:
        task.cancel()
    await asyncio.gather(*waiting, return_exceptions=True)
    (DIR / "away").unlink()
    for n, name in ((2, "project_id"), (3, "client"), (4, "response_message_id")):
        turn = (await runs.record_of(run_id_of(n)))["turn"]
        del turn[name]
        await DBOS.update_workflow_attributes_async(run_id_of(n), {"turn": turn}, merge=True)
    of_record = turns.Turn.of_record
    turns.Turn.of_record = lambda run_id, record: 1 / 0 if run_id == run_id_of(5) else of_record(run_id, record)
    taken = await replies_due.take_up()
    await settled()
    return {"taken": taken, "replies": len(replies()), "rows": [(await runs.record_of(run_id_of(n)))["reply"] for n in range(1, 6)]}


async def no_rows() -> dict:
    out, there = {}, True
    rows = _get_dbos_instance()._sys_db
    write, note_reply, looked = rows._insert_workflow_status, runs.note_reply, asyncio.Event()

    async def after_a_look(*args):
        await looked.wait()
        await note_reply(*args)

    def insert(*args, **kwargs):
        if not there:
            raise sqlalchemy.exc.TimeoutError("no connection")
        return write(*args, **kwargs)

    async def answers(_within):
        return there

    async def told(asked):
        answer = await asked
        return {"status": answer.status_code, "code": answer.json().get("code") or answer.json()["detail"]["code"],
                "no second ask": "x-engine-runs-away" in answer.headers, "database": there}

    def turn(n):
        return proxy.post(f"/turns/generate-text-stream?runId={run_id_of(n)}", json=body(f"hi {n}"))

    def the_servers(n):
        return proxy.post("/runs", json={
            "customer_id": "cust-1", "client": "REACT_APP", "data_type": "text", "raw_data": {"query_data": "hi"},
            "llm_provider": "openai", "llm_model": "gpt-5.4-nano", "run_id": f"run_{n:032x}"})

    rows._insert_workflow_status, durable_runtime.answers, runs.note_reply = insert, answers, after_a_look
    async with client() as proxy:
        there = False
        out["started"] = await asyncio.gather(told(turn(1)), told(the_servers(2)))
        out["given up in time"] = sorted(runs._given_up)
        chats_before = len(chats())
        out["at once"] = [await told(turn(1)), await told(turn(3)), await told(the_servers(4))]
        out["waited for again"] = len(runs._given_up) - len(out["given up in time"])
        out["chats made"] = len(chats()) - chats_before
        there = True
        async with asyncio.timeout(60):
            given_up = (run_id_of(1), f"run_{2:032x}")
            while (await runs.record_of(given_up[0])).get("reply") != "due":
                await asyncio.sleep(0.05)
            out["taken up while they start"] = await replies_due.take_up()
            looked.set()
            while (seen := [(await runs.record_of(run_id)).get("reply") for run_id in given_up]) != ["never_ran"] * 2:
                await asyncio.sleep(0.05)
        out["their rows"] = seen
        # From here on as another machine, which knows of them what their rows say.
        runs._given_up.clear()
        out["started again"] = [answer.status_code for answer in (await turn(1), await the_servers(2))]
        out["asked"] = [(await take_back(proxy, run_id))["status"] for run_id in given_up]
        out["taken up"] = await replies_due.take_up()
        await settled()
        out["models"], out["replies"] = noted("model"), len(replies())
        out["marks"] = [m for chat in chats() for m in chat.get("pendingRuns") or []]
        out["back"] = [answer.status_code for answer in (await turn(5), await the_servers(6))]
        await settled()
        out["replies then"] = [r["text"] for r in replies()]
    return out


async def main():
    DBOS.launch()
    durable_runtime._ready = True
    if durable_runtime.ENGINE_RELEASE:
        durable_runtime.adopt_earlier_releases(durable_runtime.ENGINE_RELEASE, durable_runtime._own_executor_ids())
    if MODE == "start":
        route._identity = lambda _request: turns.Identity("cust-1")
        await start()
    if MODE == "take":
        print(json.dumps(await runs.take(f"{run_id_of(1)}_reply")), flush=True)
        os._exit(0)
    does = {"claims": claims, "take-up": take_up, "nameless": nameless, "odd-rows": odd_rows, "no-rows": no_rows}[MODE]
    print(json.dumps(await does()), flush=True)
    os._exit(0)


asyncio.run(main())
