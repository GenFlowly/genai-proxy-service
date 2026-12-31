"""The sync client (UA-630): the sidecar's storage mirrored to the signed-in
account over the proxy's `/api/v1/sync/build`, as the TypeScript SyncEngine
did from Electron. One run at a time: push what is pending in the server's
order and under its caps, then pull from the stored cursor; a trigger during
a run queues one more. Runs on sign-in, 10 s after a local write (each write
starts the wait over), every 5 minutes while signed in, when the origin
answers again, on Sync now (which is what the app asks for after an attach too),
and before a turn on a conversation the cloud wrote. Server errors and no connection back off
(1 m, 5 m, 30 m, 2 h) and keep the marks; a 426 halts until Sync now.

Electron drives it through routes.py (identity changes, Sync now, status) and
hears every status change on `POST /host/sync-status`. The clock and the
timers are injected so the tests run in seconds.

Every write to the file is made in a thread, never on the event loop, which would answer nothing while it waits
for the file. A cancelled run ends once the write it is in has (threads.in_thread), so an account's rows can go
when its tasks have ended.
"""
import asyncio
import contextlib
import inspect
import json
import logging
import os
import time
import traceback
from dataclasses import dataclass
from typing import AsyncIterator, Awaitable, Callable, Optional, Protocol

from hosts.mac.config import env_int
from hosts.mac import memory
from hosts.mac.threads import in_thread
from ports import clock
from hosts.mac.sync import gaps, items, memory_ops, rows, settings, usage, wire
from hosts.mac.sync.state import (HELPERS_TABLE, JOB_TABLES, NAMED_TABLES, PUSHED_TABLES, TOMBSTONES_TABLE, VERSIONED_TABLES,
                                  WITH_ITS_AGENT, SyncState, is_applying, iso, key_of, mark_pk, tombstone_table)

logger = logging.getLogger(__name__)

DEBOUNCE_MS = env_int("ENGINE_SYNC_DEBOUNCE_MS", 10_000)
PERIODIC_MS = env_int("ENGINE_SYNC_PERIODIC_MS", 5 * 60_000)
PROBE_MS = env_int("ENGINE_SYNC_PROBE_MS", 30_000)
BACKOFF_MS = tuple(int(v) for v in os.environ.get("ENGINE_SYNC_BACKOFF_MS", "60000,300000,1800000,7200000").split(","))
MAX_PUSHES_PER_RUN = env_int("ENGINE_SYNC_MAX_PUSHES_PER_RUN", 200)

PHASES = ("signedOut", "idle", "syncing", "offline", "backoff", "halted")
CODES = {"UNREACHABLE": "SYNC_UNREACHABLE", "SERVER_ERROR": "SYNC_SERVER_ERROR", "UNAUTHORIZED": "SYNC_UNAUTHORIZED",
         "REFUSED": "SYNC_REFUSED", "UPDATE_REQUIRED": "DESKTOP_UPDATE_REQUIRED", "CURSOR_INVALID": "SYNC_CURSOR_INVALID",
         "BAD_ID": "SYNC_BAD_ID", "TOO_LARGE": "SYNC_TOO_LARGE"}
LOCAL_PARTITION = "local"
UNSYNCED_PARTITIONS = (LOCAL_PARTITION, "System")


class SyncError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class UpdateRequired(Exception):
    def __init__(self, minimum_version: Optional[str]):
        super().__init__(CODES["UPDATE_REQUIRED"])
        self.minimum_version = minimum_version


class Scheduler(Protocol):
    def later(self, delay_s: float, fn: Callable[[], None]):
        """Runs fn on the loop after delay_s; returns a handle."""

    def cancel(self, handle) -> None: ...

    def soon(self, fn: Callable[[], None]) -> None:
        """Runs fn on the loop; safe from any thread."""


class LoopScheduler:
    """The running loop's timers; bound to the loop the first call comes from."""

    def __init__(self):
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    def _bind(self) -> asyncio.AbstractEventLoop:
        if self._loop is None:
            self._loop = asyncio.get_running_loop()
        return self._loop

    def later(self, delay_s, fn):
        return self._bind().call_later(delay_s, fn)

    def cancel(self, handle) -> None:
        handle.cancel()

    def soon(self, fn) -> None:
        if self._loop is not None:
            self._loop.call_soon_threadsafe(fn)


class AppLink(Protocol):
    """What the client tells Electron and asks it (host.HostLink over the host socket; tests use a fake)."""

    async def post(self, status: dict) -> None: ...

    async def post_keys(self, body: dict) -> None:
        """What a run leaves for Electron's vault: `{account, removedKeys, removedServers}`; Electron
        then uploads the connector keys the cloud lacks, sealed, and forgets what was removed."""

    async def held_servers(self, partition: str, servers: list[dict]) -> list[str]:
        """Of `servers` ([{id, secretNames}]), the ids this Mac's vault holds every secret of."""


@dataclass
class _Removal:
    """An account's rows going from this Mac (SyncClient.leaving)."""
    done: bool = False  # they are gone
    left: bool = False  # the app was somebody else since it began
    noted: bool = False  # made at the start (hosts/mac/removals.py): only the app knows whether it was somebody else


class SyncClient:
    def __init__(self, *, storage, state: SyncState, app: AppLink,
                 wire_factory: Callable[..., wire.Wire] = wire.Wire, clock: Callable[[], float] = time.time,
                 scheduler: Optional[Scheduler] = None, push_bytes: int = wire.MAX_PUSH_BYTES,
                 periodic_ms: int = PERIODIC_MS):
        self._storage = storage
        self._state = state
        self._app = app
        self._wire_factory = wire_factory
        self._clock = state.gaps.clock = clock
        self._timers: Scheduler = scheduler or LoopScheduler()
        self._push_bytes = push_bytes
        self._periodic_ms = periodic_ms
        self._mode = "none"
        self._account: Optional[str] = None
        self._wire: Optional[wire.Wire] = None
        self._phase = "signedOut"
        self._last_error: Optional[str] = None
        # The version the proxy's 426 named, so the Account page can say which one to update to.
        self._minimum_version: Optional[str] = None
        self._next_retry_at: Optional[str] = None
        self._attempt = 0
        self._running: Optional[asyncio.Task] = None
        self._again = False
        self._debounce = self._periodic = self._probe_timer = self._retry = None
        self._posted: Optional[dict] = None
        self._statuses = 0
        # Every task in flight, with the account it works for.
        self._tasks: dict[asyncio.Task, Optional[str]] = {}
        self._device: Optional[dict] = None
        self.runner_id: Optional[str] = None
        # Per account, the macKeys row the server last took from this Mac in this session.
        self._mac_keys_said: dict[str, str] = {}
        # What the run in flight leaves for Electron's vault; posted once the run succeeds.
        self._keys_due: Optional[dict] = None
        # Hooks for a pull page's other tables: fn(account, page), on the event loop. One that writes is awaited.
        self.appliers: list[Callable[[str, dict], Optional[Awaitable[None]]]] = []
        # What applies one kept row of such a table (gaps.py), by its kind: fn(account, row), in a thread.
        self.again: dict[str, Callable[[str, dict], int]] = {}
        # Told which account's kept rows were tried again, on the event loop.
        self.after_kept: list[Callable[[str], None]] = []
        # Told which account isn't the app's any more.
        self.leavers: list[Callable[[str], None]] = []
        # Who the app last said it is, and the accounts whose rows go from this Mac.
        self._said: Optional[dict] = None
        self._removals: dict[str, _Removal] = {}

    # --- Electron's calls --------------------------------------------------------
    def account(self, *, mode: str, partition: Optional[str], user: Optional[dict], runner_id: str,
                device_name: str = "", leaving: bool = False) -> bool:
        """Who the app is now. False: an account whose rows are going from this Mac (leaving), so nothing is
        done for it. `leaving` is the app's word that it removed the account and isn't signed out of it yet."""
        noted = self._removals.get(partition) if partition else None
        if leaving and partition and noted is None:
            self._removals[partition] = _Removal(done=True, noted=True)
        elif not leaving and noted is not None and noted.noted:
            del self._removals[partition]
        who = {"mode": mode, "partition": partition, "user": user, "runner_id": runner_id, "device_name": device_name}
        self._said = {**who, "leaving": leaving}
        for account_id, removal in self._removals.items():
            removal.left = removal.left or account_id != partition
        self._removals = {account_id: r for account_id, r in self._removals.items() if not (r.done and r.left)}
        if self.is_leaving(partition):
            self._take(mode="none", partition=None, user=None, runner_id=runner_id, device_name=device_name)
            return False
        self._take(**who)
        return True

    def _take(self, *, mode: str, partition: Optional[str], user: Optional[dict], runner_id: str,
              device_name: str = "") -> None:
        """signedIn starts (or continues) the account's loop; cached waits offline,
        probing; local or none stops everything. The runner id and the device name are this Mac's
        in `macKeys`, and the runner id names it to the account's keys route (keys.py). What still works
        for an account the app isn't signed in to any more ends here."""
        before, was_signed_in = self._account, self.partition() is not None
        left = bool(before) and (mode not in ("signedIn", "cached") or partition != before)
        if left:
            for leaver in self.leavers:
                leaver(before)
        self._mode = mode
        if left or (was_signed_in and mode != "signedIn"):
            self._end(before)
        self.runner_id = runner_id or None
        self._device = {"id": runner_id, "name": device_name} if runner_id and device_name else None
        if mode in ("signedIn", "cached") and partition:
            if partition != self._account:
                self._account = partition
                # What the account before it came to says nothing of this one.
                self._cancel_run_timers()
                self._phase = "signedOut"
                self._attempt = 0
                self._last_error = None
                self._minimum_version = None
                self._next_retry_at = None
            self._wire = self._wire_factory(partition)
            self._ensure_periodic()
        if mode == "signedIn" and partition:
            self._clear("_probe_timer")
            if self._phase in ("signedOut", "offline"):
                self._set_phase("idle")
            self._attempt = 0
            self.run("sign-in")
            return
        if mode == "cached" and partition:
            self._cancel_run_timers()
            self._set_phase("offline")
            self._schedule_probe()
            return
        self._cancel_run_timers()
        self._clear("_probe_timer")
        self._account = None
        self._wire = None
        self._set_phase("signedOut")

    async def sync_now(self) -> dict:
        """Sync now: a halted client tries once more too."""
        self._look_again()
        await self._ran("sync-now", force=True)
        return self.status()

    async def _ran(self, reason: str, force: bool = False) -> None:
        """Until a run of the account in use has ended, whichever way: whoever waits doesn't end with it. One
        of an account the app left ends first."""
        waiting = self._running is not None and self._tasks.get(self._running) != self.partition()
        if waiting:
            await asyncio.wait({self._running})
        # The one that was queued behind it has only just begun.
        await asyncio.wait({self._running if waiting and self._running is not None else self.run(reason, force)})

    @contextlib.asynccontextmanager
    async def leaving(self, account_id: str) -> AsyncIterator[None]:
        """The account's rows go from this Mac inside this (api.py). Its sync ends before that, an ask for its
        keys too (keys.py), with the write it is in. The app says it is signed in to the account with every new
        token, and a sync would bring everything back: so it isn't taken as the app's account until the rows are
        gone and the app was somebody else. One that couldn't be removed is the app's again."""
        said = self._said
        removal = self._removals[account_id] = _Removal(left=said is None or said["partition"] != account_id)
        try:
            if self._account == account_id:
                self._take(mode="none", partition=None, user=None, runner_id=self.runner_id or "")
            ending = self._end(account_id)
            if ending:
                await asyncio.wait(ending)
            yield
            removal.done = True
        except BaseException:
            self._removals.pop(account_id, None)
            raise
        finally:
            if removal.done and removal.left:
                self._removals.pop(account_id, None)
            if self._said and self._said["partition"] == account_id and not self.is_leaving(account_id):
                self.account(**self._said)

    def removed(self, account_ids: list[str]) -> None:
        """Their rows went at this start: none is the app's account until it says so, which it doesn't while it
        still signs out of one."""
        for account_id in account_ids:
            self._removals[account_id] = _Removal(done=True, noted=True)

    def is_leaving(self, account_id: Optional[str]) -> bool:
        return account_id in self._removals

    def _end(self, account_id: str) -> list[asyncio.Task]:
        """Ends every task that works for the account, each with the storage call it is in, and says which."""
        ending = [task for task, account in self._tasks.items() if account == account_id]
        for task in ending:
            task.cancel()
        return ending

    def _look_again(self) -> None:
        from hosts.mac.sync import keys

        partition = self.partition()
        if partition:
            keys.look_again(partition)

    def stalled(self) -> bool:
        """Whether the last run didn't get through."""
        return self._phase in ("offline", "backoff", "halted")

    async def pull_before_turn(self, partition: str, conversation_id: str) -> None:
        """Before a turn on a conversation the cloud wrote (`syncOrigin: cloud`), while online: one run
        so the conversation is current here. Anything else returns at once."""
        if self.partition() != partition or self._phase in ("offline", "halted"):
            return
        row = await in_thread(self._storage.get_item, partition, "Conversation", {"conversationId": conversation_id})
        if not row or row.get("syncOrigin") != "cloud" or self.partition() != partition:
            return
        await self._ran("turn")

    def partition(self) -> Optional[str]:
        return self._account if self._mode == "signedIn" else None

    def in_use(self) -> Optional[str]:
        """The account the app is signed in to, or remembers while it can't be (cached)."""
        return self._account if self._mode in ("signedIn", "cached") else None

    def status(self) -> dict:
        account = self.in_use()
        state = self._state.get(account) if account else None
        from hosts.mac.sync import keys

        self._statuses += 1
        return {
            # Posts and answers reach the app on connections of their own: this says which one is the later.
            "seq": self._statuses,
            "account": account,
            "phase": self._phase if account else "signedOut",
            "online": self._mode == "signedIn" and self._phase != "offline",
            "lastSyncAt": _latest(state["last_push_at"], state["last_pull_at"]) if state else None,
            "pendingCount": self._state.pending_count(account) if account else 0,
            "notApplied": self._state.gaps.count(account) if account else 0,
            "lastError": self._last_error,
            "minimumVersion": self._minimum_version,
            "nextRetryAt": self._next_retry_at,
            "local": self._local_counts(),
            "offer": None,
            "detached": False,
            "keysAsked": bool(account and keys.answered(account) is not None),
            "unregistered": bool(account and keys.unregistered(account)),
        }

    async def stop(self) -> None:
        self._cancel_run_timers()
        self._clear("_probe_timer")
        self._clear("_periodic")
        tasks = dict(self._tasks)
        for task, account in tasks.items():
            if account or task is self._running:
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    # --- the storage listener -------------------------------------------------
    def changed(self, account_id: str, table: str, pk: str, fields: Optional[set] = None) -> None:
        """A row written or deleted through the storage port (storage.add_marker), inside that write, or a
        coding job's row (hosts/mac/coding.py), on the writer's thread. An account's row of a synced table
        is marked whatever the account (it goes up when that account syncs, as rows written before
        Electron said who the app is must); This Mac's rows never are. A versioned row's mark names
        its item. Only the signed-in account's write makes a sync due, 10 s later. A memory
        operation or a usage row carries no mark (memory_ops.py and usage.py read what is due off
        the rows) and makes a sync due the same way. A helper's mark never waits to go up: the
        agent that lists it takes it along. A connector or preference deleted before the account's
        first pull only ever was here, and the account may have its own by that name: that deletion
        isn't one of the account's. A write of `fields` that no one edited (rows.NOT_EDITED), and an
        instruction that only renders a changed part again, goes up with the row and holds nothing
        against the cloud's copy."""
        if account_id in UNSYNCED_PARTITIONS or is_applying():
            return
        if table == memory_ops.TABLE or table == usage.TABLE:
            if table == usage.TABLE or pk.startswith(memory.OP):
                self._due(account_id)
            return
        if table not in PUSHED_TABLES and table not in JOB_TABLES and table != HELPERS_TABLE:
            return
        if table == TOMBSTONES_TABLE:
            deleted = tombstone_table(pk)
            if deleted is None or (deleted in NAMED_TABLES and not self._state.was_pulled(account_id)):
                return
        pk = mark_pk(table, pk)
        if table in VERSIONED_TABLES:
            gone = not self._storage.query(account_id, table, prefix=f"{pk}#", limit=1)
        elif table in JOB_TABLES:
            gone = False
        else:
            gone = self._storage.get_item(account_id, table, key_of(table, pk)) is None
        if gone:
            self._state.unmark(account_id, [(table, pk)])
            return
        unedited = fields is not None and fields <= rows.NOT_EDITED.get(table, set()) \
            or table == items.TABLE[items.INSTRUCTION] and items.rendered_again(self._storage, account_id, pk)
        self._state.mark(account_id, table, pk, edit=not unedited)
        if table == HELPERS_TABLE:
            self._state.refuse(account_id, [(table, pk)], WITH_ITS_AGENT)
            return
        self._due(account_id)

    def _due(self, account_id: str) -> None:
        if account_id == self._account and self._mode == "signedIn" and self._phase != "halted":
            self._timers.soon(self._debounce_run)

    def local_changed(self) -> None:
        """Something this Mac holds that the sidecar doesn't see changed (a Mac-run server's secret, its registration): a run as after a write."""
        self._look_again()
        if self.partition() and self._phase != "halted":
            self._timers.soon(self._debounce_run)

    def _debounce_run(self) -> None:
        self._clear("_debounce")
        self._debounce = self._timers.later(DEBOUNCE_MS / 1000, lambda: self.run("change"))

    # --- timers ------------------------------------------------------------------
    def _ensure_periodic(self) -> None:
        if self._periodic is None:
            self._periodic = self._timers.later(self._periodic_ms / 1000, self._periodic_fired)

    def _periodic_fired(self) -> None:
        self._periodic = None
        if self.partition() and self._phase != "halted":
            self.run("periodic")
        self._ensure_periodic()

    def _schedule_probe(self) -> None:
        self._clear("_probe_timer")
        self._probe_timer = self._timers.later(PROBE_MS / 1000, lambda: self.spawn(self._probe(), self._account))

    async def _probe(self) -> None:
        """While the account is cached or our API can't be reached: does it answer? An offline account
        syncs then. A cached one keeps asking: Electron, which made the call, signs in again on the
        answer, and the sign-in follows as a new identity."""
        if (self._mode != "cached" and self._phase != "offline") or self._wire is None:
            return
        if not await self._wire.probe():
            self._schedule_probe()
            return
        logger.info("sync: api reachable again")
        if self._mode == "cached":
            self._schedule_probe()
            return
        self._attempt = 0
        self.run("network")

    def _cancel_run_timers(self) -> None:
        self._clear("_debounce")
        self._clear("_retry")
        self._next_retry_at = None

    def _clear(self, name: str) -> None:
        handle = getattr(self, name)
        if handle is not None:
            self._timers.cancel(handle)
            setattr(self, name, None)

    def spawn(self, coro: Awaitable, account: Optional[str] = None) -> asyncio.Task:
        task = asyncio.ensure_future(coro)
        self._tasks[task] = account
        task.add_done_callback(lambda done: self._tasks.pop(done, None))
        return task

    # --- runs --------------------------------------------------------------------
    def run(self, reason: str, force: bool = False) -> Awaitable[None]:
        """One run at a time; a trigger during a run queues exactly one more after it. A run is one
        account's and keeps the line it began with: `account` may give the client another at any moment."""
        if self._running is not None:
            self._again = True
            return self._running
        partition, line = self.partition(), self._wire
        if not partition or line is None or (self._phase == "halted" and not force):
            done = asyncio.get_running_loop().create_future()
            done.set_result(None)
            return done
        self._running = self.spawn(self._run_once(partition, line, reason, force), partition)
        self._running.add_done_callback(self._run_done)
        return self._running

    def _run_done(self, _task) -> None:
        self._running = None
        if self._again:
            self._again = False
            self.run("queued")

    async def _run_once(self, partition: str, line: wire.Wire, reason: str, force: bool) -> None:
        self._clear("_retry")
        self._clear("_debounce")
        if force:
            self._attempt = 0
        self._next_retry_at = None
        self._set_phase("syncing")
        logger.info("sync started reason=%s", reason)
        try:
            self._keys_due = None
            began = await in_thread(self._state.begin)
            # What this run sends was written before it began, so before it hears our API's clock for the first time.
            cloud_times = clock.is_the_clouds()
            requeued = await self._push(partition, line, pulled=False, cloud_times=cloud_times)
            due = await self._pull(partition, line, began, force)
            released = await in_thread(self._state.release, partition)
            # What waited for the pull: a row for want of one it names, the memory operations the first history pull gated,
            # what was written again while the push carried it, and a change to a chat the cloud has.
            if requeued or due or released:
                await self._push(partition, line, pulled=True, cloud_times=cloud_times)
            self._attempt = 0
            self._last_error = None
            self._minimum_version = None
            await in_thread(self._state.set, partition, last_error=None, halted=0)
            self._set_phase("idle")
            logger.info("sync finished pending=%s", self._state.pending_count(partition))
            if self._keys_due is not None:
                await self._post_keys(partition, self._keys_due)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            await self._failed(partition, error)

    async def _failed(self, partition: str, error: Exception) -> None:
        """The next try is set before the error is kept: the file may be what failed."""
        if self.partition() != partition:
            return
        if isinstance(error, UpdateRequired):
            self._last_error = CODES["UPDATE_REQUIRED"]
            self._minimum_version = error.minimum_version
            logger.warning("sync halted: update required (minimum %s)", error.minimum_version)
            self._set_phase("halted")
            await in_thread(self._state.set, partition, last_error=CODES["UPDATE_REQUIRED"], halted=1)
            return
        unreachable = isinstance(error, wire.Unreachable)
        if unreachable:
            code = CODES["UNREACHABLE"]
        elif isinstance(error, SyncError):
            code = error.code
        else:
            code = CODES["SERVER_ERROR"]
            # Not the error's words, which may be a row's.
            logger.warning("sync error: %s\n%s", type(error).__name__, "".join(traceback.format_tb(error.__traceback__)))
        self._last_error = code
        wait_ms = BACKOFF_MS[min(self._attempt, len(BACKOFF_MS) - 1)]
        self._attempt += 1
        self._next_retry_at = iso(self._clock() + wait_ms / 1000)
        logger.info("sync failed code=%s retryInMs=%s", code, wait_ms)
        self._set_phase("offline" if unreachable else "backoff")
        self._clear("_retry")
        self._retry = self._timers.later(wait_ms / 1000, lambda: self.run("retry"))
        if unreachable:
            self._schedule_probe()
        await in_thread(self._state.set, partition, last_error=code)

    def _check(self, reply: wire.Reply) -> None:
        """The answers that end the run: 401 (Electron, which added the token, drops it), 426 and a server error."""
        if reply.status == 401:
            raise SyncError(CODES["UNAUTHORIZED"])
        if reply.status == 426:
            raise UpdateRequired(str(reply.params.get("minimumVersion") or "") or None)
        if reply.status >= 500:
            raise SyncError(CODES["SERVER_ERROR"])

    # --- push ----------------------------------------------------------------------
    async def _push(self, partition: str, line: wire.Wire, *, pulled: bool, cloud_times: bool) -> bool:
        """Everything pending, batch by batch, before the run's pull and once it has `pulled`, said to be stamped in the
        cloud's time when it is (`cloud_times`); True when a row waits for the pull (a parent the server lacks)."""
        requeued: set = set()
        mac_keys = await self._mac_keys(partition)
        for _ in range(MAX_PUSHES_PER_RUN):
            due = mac_keys if mac_keys and self._mac_keys_said.get(partition) != json.dumps(mac_keys, sort_keys=True) else None
            batch = await in_thread(rows.build_batch, self._storage, self._state, partition, requeued,
                                            self._push_bytes, wire.MAX_ROWS_PER_TABLE, iso(self._clock() + clock.ahead_s()), pulled, due)
            if batch is None:
                break
            reply = None
            try:
                reply = await line.push({**batch.body, "cloudTimes": True} if cloud_times else batch.body)
            finally:
                if reply is None or reply.status >= 500:
                    # The server may have taken it all the same. For a run that is cancelled too, before it ends.
                    await in_thread(rows.unanswered, self._state, partition, batch)
            if reply.status == 200:
                # Only our API's own answer settles a push: anything else that says 200 took nothing.
                if not isinstance(reply.body, dict) or not isinstance(reply.body.get("rejected"), list):
                    raise SyncError(CODES["SERVER_ERROR"])
                await in_thread(rows.accept, self._storage, self._state, partition, batch, reply.body, requeued, iso(self._clock()))
                if batch.mac_keys:
                    self._mac_keys_said[partition] = batch.mac_keys
                if batch.connectors:
                    self._keys_due = self._keys_due or {"removedKeys": [], "removedServers": []}
                self._emit()
                continue
            if reply.status == 413:
                if len(batch.pushed) <= 1:
                    await self._refuse(partition, batch, batch.pushed, reply.code or CODES["TOO_LARGE"])
                    if batch.mac_keys:
                        self._mac_keys_said[partition] = batch.mac_keys
                    continue
                self._push_bytes = max(wire.MIN_PUSH_BYTES, self._push_bytes // 2)
                logger.info("sync push too large: smaller batches bytes=%s", self._push_bytes)
                continue
            if reply.status == 400 and reply.code == CODES["BAD_ID"]:
                bad = rows.bad_ids(batch, reply.params)
                if not bad:
                    raise SyncError(reply.code)
                await self._refuse(partition, batch, bad, reply.code)
                continue
            self._check(reply)
            raise SyncError(reply.code or CODES["REFUSED"])
        return bool(requeued)

    async def _refuse(self, partition: str, batch: rows.Batch, keys: list, code: str) -> None:
        logger.info("sync rows refused code=%s rows=%s", code, len(keys))
        await in_thread(rows.refuse, self._storage, self._state, partition, batch, dict.fromkeys(keys, code))

    async def _mac_keys(self, partition: str) -> Optional[dict]:
        """This Mac's macKeys row: Electron's vault says which Mac-run servers it holds every secret of."""
        if self._device is None:
            return None
        servers = await in_thread(settings.servers_with_secret_names, self._storage, partition)
        try:
            held = await self._app.held_servers(partition, servers)
        except Exception as e:
            logger.warning("Could not ask the app which servers' secrets it holds (%s)", type(e).__name__)
            return None
        return settings.mac_keys_row(self._device, held)

    async def _post_keys(self, partition: str, due: dict) -> None:
        try:
            await self._app.post_keys({"account": partition, **due})
        except Exception as e:
            logger.warning("Could not tell the app about the connector keys (%s)", type(e).__name__)

    # --- pull ----------------------------------------------------------------------
    async def _pull(self, partition: str, line: wire.Wire, began: int, force: bool) -> bool:
        """The server's changes from the stored cursor (the whole history on the first pull), page by
        page, each applied as it comes, but for what was written here after the run `began`; a refused
        cursor starts from the beginning once. True when it lets something go up: the account's memory
        history came for the first time, or a row that one here was refused for want of. What couldn't be
        applied goes again after the last page, all of it with `force`: the pages have what came later."""
        since = self._state.get(partition)["cursor"]
        # A pull from the start brings no deletions and no changes to a memory: with a cursor, those are pulled after it.
        # Where that pull stands ('' at its beginning), None when there is none.
        again = None
        if since is not None:
            if await in_thread(self._state.gaps.need_all, partition, force):
                await in_thread(self._state.pull_from_the_start, partition, True)
            again = await in_thread(self._state.gaps.started, partition)
        restarted = False
        had_history = self._state.get(partition)["memory_history_pulled"]
        brought = 0
        while True:
            reply = await line.pull(since if again is None else again or None, wire.MAX_PULL_LIMIT,
                                    settings.known_hash(self._storage, self._state, partition))
            if reply.status == 200 and isinstance(reply.body, dict):
                page = reply.body
                applied = await in_thread(rows.apply_page, self._storage, self._state, partition, page, began)
                written = sum(applied.values())
                written += sum((await in_thread(items.apply_page, self._storage, self._state, partition, page, began)).values())
                written += await in_thread(memory_ops.apply_page, self._storage, self._state, partition, page)
                for applier in self.appliers:
                    try:
                        writing = applier(partition, page)
                    except Exception as e:
                        logger.warning("A sync page applier failed error=%s", gaps.where(e))
                        continue
                    # What writes the page's rows keeps the one it can't apply; any other error of it means the page isn't written.
                    if inspect.isawaitable(writing):
                        await writing
                snapshot = page["settings"] if isinstance(page.get("settings"), dict) and isinstance(page["settings"].get("hash"), str) else None
                if snapshot is not None:
                    written += await self._apply_settings(partition, snapshot, began)
                brought += await in_thread(self._storage.db.write, lambda _conn: rows.page_brought(self._storage, self._state, partition, page))
                cursor = page["cursor"] if isinstance(page.get("cursor"), str) else None
                more = bool(page.get("hasMore"))
                # What says that the page needn't come again is kept last, and all of it at once: a run may end anywhere before.
                if again is None:
                    since = cursor or since
                await in_thread(self._state.set, partition, cursor=since, last_pull_at=iso(self._clock()),
                                **({"settings_hash": snapshot["hash"]} if snapshot is not None else {}),
                                **({} if more or had_history else {"memory_history_pulled": 1}))
                if written:
                    self._emit()
                if again is not None:
                    if more:
                        again = cursor or again
                        await in_thread(self._state.gaps.start, partition, again)
                    else:
                        again = None
                        await in_thread(self._state.gaps.drop, partition, (gaps.START,))
                    await asyncio.sleep(0)
                    continue
                if not more:
                    if await in_thread(self._apply_kept, partition, began, force):
                        self._emit()
                        for hook in self.after_kept:
                            hook(partition)
                    return not had_history or brought > 0
                await asyncio.sleep(0)
                continue
            if reply.status == 400 and reply.code == CODES["CURSOR_INVALID"] and not restarted:
                logger.info("sync cursor refused: pulling from the start")
                restarted = True
                if again:
                    again = ""
                    continue
                again = since = None
                await in_thread(self._state.pull_from_the_start, partition)
                continue
            self._check(reply)
            raise SyncError(reply.code or CODES["REFUSED"])

    def _apply_kept(self, partition: str, began: int, everything: bool) -> int:
        of_rows, of_items = rows.appliers(self._storage, self._state, partition, began), items.appliers(self._storage, self._state, partition, began)

        def tombstone(row: dict) -> int:
            return (of_items if str(row.get("table")) in items.KIND_OF_BODY else of_rows)[gaps.TOMBSTONES](row)

        def of_a_chat(apply: Callable[[dict], int]) -> Callable[[dict], int]:
            return lambda row: 0 if rows.of_a_deleted_chat(self._storage, partition, row) else apply(row)

        appliers = {**of_rows, **of_items, **settings.appliers(self._storage, self._state, partition, began), gaps.TOMBSTONES: tombstone,
                    memory_ops.WIRE: memory_ops.applier(self._storage, partition),
                    **{kind: lambda row, fn=fn: fn(partition, row) for kind, fn in self.again.items()}}
        for kind in ("messages", gaps.FILES):
            if kind in appliers:
                appliers[kind] = of_a_chat(appliers[kind])
        return self._state.gaps.apply_due(partition, appliers, everything)

    async def _apply_settings(self, partition: str, snapshot: dict, began: int) -> int:
        """The settings snapshot, whose hash the caller keeps so the next pull carries the settings only
        when they change; what its removals leave behind on this Mac goes to Electron's vault after the run."""
        applied = await in_thread(settings.apply_snapshot, self._storage, self._state, partition, snapshot, began)
        due = self._keys_due or {"removedKeys": [], "removedServers": []}
        due["removedKeys"] = sorted(set(due["removedKeys"]) | set(applied["removedKeys"]))
        due["removedServers"] += applied["removedServers"]
        self._keys_due = due
        if applied["written"] or applied["removed"]:
            logger.info("sync settings pulled written=%s removed=%s", applied["written"], applied["removed"])
        return applied["written"] + applied["removed"]

    # --- status ----------------------------------------------------------------------
    def _set_phase(self, phase: str) -> None:
        self._phase = phase
        self._emit()

    def _emit(self) -> None:
        """Electron hears the status whenever it changed."""
        status = self.status()
        said = {**status, "seq": None}
        if said == self._posted:
            return
        self._posted = said
        self.spawn(self._post(status))

    async def _post(self, status: dict) -> None:
        try:
            await self._app.post(status)
        except Exception as e:
            logger.warning("Could not post the sync status to the app (%s)", type(e).__name__)

    def _local_counts(self) -> dict:
        """What This Mac holds apart from any account, by the attach offer's rules (partitions.counts)."""
        from hosts.mac import partitions

        counts = {"conversations": 0, "projects": 0, "agents": 0, "jobs": 0, "instructions": 0, "parts": 0, "connectors": 0}
        try:
            counts.update(partitions.counts(self._storage, LOCAL_PARTITION))
        except Exception:
            logger.debug("The local counts could not be read", exc_info=True)
        return counts


def _latest(a: Optional[str], b: Optional[str]) -> Optional[str]:
    if not a:
        return b
    if not b:
        return a
    return a if rows.after(a, b) or a == b else b
