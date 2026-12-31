"""Attachments both ways (UA-638): the sync carries a message's attachments as
references (s3Key); the bytes move through presigned S3 URLs the proxy's
`POST /api/v1/sync/blobs` hands out, and this module moves them from the
sidecar, so the page's CSP stays 'self'.

Up: a message written here with attachments this Mac holds (the storage
listener), and one a pull brings back that this Mac holds, is a blob to
upload once; a run's pull page ends with a pass that asks for PUT URLs in
batches and uploads under a per-file cap and a per-pass byte budget, so a
large history never stalls the sync. Down: a pulled message naming a key
this Mac lacks marks it wanted; the view route and a turn fetch a wanted
key on demand (one call, then the bytes), and the same pass drains wanted
keys in the background within what is left of the budget. A key the cloud
lacks stays wanted and goes to the back; a blob over the cap is skipped
once, with a log, and never asked again. The marks live in `blob_sync`
(db.py migration 3), one row per account and key, and are written in a
thread, never on the event loop.
"""
import asyncio
import json
import logging
import time
from typing import AsyncIterator, Iterable, Optional

import httpx

from hosts.mac.blobs import sniff
from hosts.mac.config import env_float, env_int
from hosts.mac.sync import wire
from hosts.mac.sync.engine import UNSYNCED_PARTITIONS
from hosts.mac.sync.gaps import FILES
from hosts.mac.sync.state import iso
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

BLOBS_PATH = "/api/v1/sync/blobs"
# A file's bytes on the host socket; the app's one-use name for it is a parameter, never the address.
FILE_PATH = "/cloud/file"
MAX_KEYS_PER_CALL = env_int("ENGINE_SYNC_BLOB_KEYS_PER_CALL", 100)
PASS_BUDGET_BYTES = env_int("ENGINE_SYNC_BLOB_PASS_BYTES", 25 * 1024 * 1024)
MAX_BLOB_BYTES = env_int("ENGINE_SYNC_BLOB_MAX_BYTES", 20 * 1024 * 1024)
TRANSFER_TIMEOUT_S = env_float("ENGINE_SYNC_BLOB_TIMEOUT_S", 120.0)
CHUNK_BYTES = 256 * 1024
SKIPPED_TOO_LARGE = "too_large"
MESSAGE_TABLE = "Message"

_sync: Optional["BlobSync"] = None


def install(client, **limits) -> Optional["BlobSync"]:
    """The blob sync beside the sync client: it hears every row the storage writes and every
    pull page the client applies. None uninstalls."""
    global _sync
    if client is None:
        _sync = None
        return None
    _sync = BlobSync(client, **limits)
    client.appliers.append(_sync.applier)
    client.again[FILES] = _sync.mark_named
    client.after_kept.append(_sync.schedule)
    client._storage.add_marker(_sync.changed)
    return _sync


def installed() -> Optional["BlobSync"]:
    return _sync


async def fetch(partition: str, key: str) -> bool:
    """On demand: a wanted key the Mac lacks comes down now; True once it is here. Anything
    else (not wanted, signed out, the cloud lacks it, no connection) is False and the caller's
    usual not-found."""
    return _sync is not None and await _sync.fetch(partition, key)


def owned_key(partition: str, key) -> bool:
    return isinstance(key, str) and key.startswith(f"customers/{partition}/") and ".." not in key.split("/")


def attachment_keys(partition: str, message: dict) -> list[str]:
    """The partition's own attachment keys a message row names."""
    return [ref["s3Key"] for ref in message.get("attachments") or []
            if isinstance(ref, dict) and owned_key(partition, ref.get("s3Key"))]


class TooLarge(Exception):
    """A blob in the cloud over the cap."""


async def _chunks(path: str) -> AsyncIterator[bytes]:
    with open(path, "rb") as f:
        while chunk := await in_thread(f.read, CHUNK_BYTES):
            yield chunk


class BlobMarks:
    """The blob_sync table."""

    def __init__(self, db):
        self.db = db

    def offer(self, account_id: str, keys: Iterable[str]) -> None:
        """Blobs this Mac holds: each goes up once (a key already marked keeps its row)."""
        self._insert(account_id, keys, wanted=0)

    def want(self, account_id: str, keys: Iterable[str]) -> None:
        """Blobs a pulled message names and this Mac lacks."""
        self._insert(account_id, keys, wanted=1)

    def _insert(self, account_id: str, keys: Iterable[str], wanted: int) -> None:
        rows = [(account_id, key, wanted, int(time.time() * 1000)) for key in dict.fromkeys(keys)]
        if not rows:
            return
        self.db.write(lambda conn: conn.executemany(
            "INSERT OR IGNORE INTO blob_sync (account_id, key, wanted, marked_at) VALUES (?, ?, ?, ?)", rows))

    def to_upload(self, account_id: str, limit: int) -> list[str]:
        rows = self.db.conn().execute(
            "SELECT key FROM blob_sync WHERE account_id = ? AND wanted = 0 AND uploaded_at IS NULL AND skipped IS NULL"
            " ORDER BY marked_at, key LIMIT ?", (account_id, limit)).fetchall()
        return [r[0] for r in rows]

    def wanted(self, account_id: str, limit: int) -> list[str]:
        rows = self.db.conn().execute(
            "SELECT key FROM blob_sync WHERE account_id = ? AND wanted = 1 AND fetched_at IS NULL AND skipped IS NULL"
            " ORDER BY marked_at, key LIMIT ?", (account_id, limit)).fetchall()
        return [r[0] for r in rows]

    def only_here(self, account_id: str) -> list[str]:
        """The files this Mac was to send that aren't in the cloud, the ones too large to go included."""
        rows = self.db.conn().execute("SELECT key FROM blob_sync WHERE account_id = ? AND wanted = 0 AND uploaded_at IS NULL", (account_id,))
        return [r[0] for r in rows]

    def is_wanted(self, account_id: str, key: str) -> bool:
        return self.db.conn().execute(
            "SELECT 1 FROM blob_sync WHERE account_id = ? AND key = ? AND wanted = 1 AND fetched_at IS NULL AND skipped IS NULL",
            (account_id, key)).fetchone() is not None

    def uploaded(self, account_id: str, keys: Iterable[str], at: str) -> None:
        self._stamp(account_id, keys, "uploaded_at", at)

    def fetched(self, account_id: str, keys: Iterable[str], at: str) -> None:
        self._stamp(account_id, keys, "fetched_at", at)

    def _stamp(self, account_id: str, keys: Iterable[str], column: str, at: str) -> None:
        keys = list(keys)
        if not keys:
            return
        self.db.write(lambda conn: conn.executemany(
            f"UPDATE blob_sync SET {column} = ? WHERE account_id = ? AND key = ?", [(at, account_id, key) for key in keys]))

    def skip(self, account_id: str, key: str, reason: str) -> None:
        self.db.conn().execute("UPDATE blob_sync SET skipped = ? WHERE account_id = ? AND key = ?", (reason, account_id, key))

    def forget(self, account_id: str, keys: Iterable[str]) -> None:
        """A blob gone from this Mac before it went up: nothing to send."""
        keys = list(keys)
        if keys:
            self.db.write(lambda conn: conn.executemany(
                "DELETE FROM blob_sync WHERE account_id = ? AND key = ?", [(account_id, key) for key in keys]))

    def defer(self, account_id: str, keys: Iterable[str]) -> None:
        """Keys the cloud lacks right now go to the back of the wanted line."""
        keys = list(keys)
        if keys:
            now = int(time.time() * 1000)
            self.db.write(lambda conn: conn.executemany(
                "UPDATE blob_sync SET marked_at = ? WHERE account_id = ? AND key = ?", [(now, account_id, key) for key in keys]))

    def row(self, account_id: str, key: str) -> Optional[dict]:
        found = self.db.conn().execute("SELECT * FROM blob_sync WHERE account_id = ? AND key = ?", (account_id, key)).fetchone()
        return dict(found) if found is not None else None

    @staticmethod
    def move(conn, from_account: str, to_account: str) -> int:
        """Inside an attach (storage.attach_partition): the marks follow the blobs, whose keys
        change prefix with them; the account's own row for the same key gives way."""
        source, target = f"customers/{from_account}/", f"customers/{to_account}/"
        conn.execute("DELETE FROM blob_sync WHERE account_id = ? AND key IN (SELECT replace(key, ?, ?) FROM blob_sync WHERE account_id = ?)",
                     (to_account, source, target, from_account))
        cur = conn.execute("UPDATE blob_sync SET account_id = ?, key = replace(key, ?, ?) WHERE account_id = ?",
                           (to_account, source, target, from_account))
        return cur.rowcount


class BlobSync:
    def __init__(self, client, *, pass_budget: int = PASS_BUDGET_BYTES, max_blob_bytes: int = MAX_BLOB_BYTES,
                 keys_per_call: int = MAX_KEYS_PER_CALL, clock=time.time):
        self._client = client
        self.marks = BlobMarks(client._state.db)
        self._pass_budget = pass_budget
        self._max_blob_bytes = max_blob_bytes
        self._keys_per_call = keys_per_call
        self._clock = clock
        self._pass: Optional[asyncio.Task] = None
        self._again: set[str] = set()

    @staticmethod
    def _blobs():
        import ports

        return ports.installed("blobs")

    # --- what the sync tells us ---------------------------------------------------------
    def changed(self, account_id: str, table: str, pk: str, fields: Optional[set] = None) -> None:
        """A message row written through the storage port, inside that write (storage.add_marker): the
        attachments it names that this Mac holds go up when the account next syncs."""
        if table != MESSAGE_TABLE or account_id in UNSYNCED_PARTITIONS:
            return
        blobs = self._blobs()
        row = self._client._storage.get_item(account_id, table, {"messageId": pk})
        if row is None or blobs is None:
            return
        held = [key for key in attachment_keys(account_id, row) if blobs.size(key) is not None]
        if held:
            self.marks.offer(account_id, held)

    async def applier(self, account_id: str, page: dict) -> None:
        """A pull page applied: a pulled message's attachment is either here (to go up) or
        wanted; then the pass that moves them, once the run's pages are in."""
        blobs = self._blobs()
        naming = [{name: message.get(name) for name in ("id", "conversationId", "attachments")}
                  for message in page.get("messages") or [] if isinstance(message, dict) and message.get("attachments")]
        if blobs is not None and naming:
            await in_thread(self._mark, account_id, naming)
        self.schedule(account_id)

    def _mark(self, account_id: str, messages: list[dict]) -> None:
        self.marks.db.write(lambda _conn: [self._client._state.gaps.apply(account_id, FILES, message, lambda: self.mark_named(account_id, message))
                                           for message in messages])

    def mark_named(self, account_id: str, message: dict) -> int:
        """The files one pulled message names."""
        blobs, keys = self._blobs(), attachment_keys(account_id, message)
        held = {key for key in keys if blobs.size(key) is not None}

        def write(_conn):
            self.marks.offer(account_id, [key for key in keys if key in held])
            self.marks.want(account_id, [key for key in keys if key not in held])

        self.marks.db.write(write)
        return 0

    # --- the pass ------------------------------------------------------------------------
    def schedule(self, account_id: str) -> None:
        """One pass at a time; a page landing during one queues one more after it. Only the account in use has one."""
        if self._client.partition() != account_id:
            return
        if self._pass is not None and not self._pass.done():
            self._again.add(account_id)
            return
        self._pass = self._client.spawn(self._run_pass(account_id), account_id)
        self._pass.add_done_callback(self._pass_done)

    def _pass_done(self, _task) -> None:
        self._pass = None
        if self._again:
            self.schedule(self._again.pop())

    async def _run_pass(self, account_id: str) -> None:
        try:
            budget = await self._upload(account_id, self._pass_budget)
            await self._download(account_id, budget)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("blob sync pass failed", exc_info=True)

    def _wire(self, account_id: str) -> Optional[wire.Wire]:
        """The sync client's wire while this account is the signed-in one; None otherwise."""
        if self._client.partition() != account_id:
            return None
        return self._client._wire

    @staticmethod
    def _transfers(account_id: str) -> httpx.AsyncClient:
        return wire.Wire(account_id).client(TRANSFER_TIMEOUT_S)

    async def _urls(self, account_id: str, put: list[str], get: list[str]) -> Optional[dict]:
        """One `POST /api/v1/sync/blobs`; None when the account can't ask right now."""
        line = self._wire(account_id)
        if line is None:
            return None
        try:
            reply = await line._call("POST", BLOBS_PATH, json.dumps({"put": put, "get": get}, separators=(",", ":")))
        except wire.Unreachable:
            logger.info("blob sync: api unreachable")
            return None
        if reply.status != 200 or not isinstance(reply.body, dict):
            logger.info("blob sync refused status=%s code=%s", reply.status, reply.code)
            return None
        return reply.body

    def _to_send(self, account_id: str, blobs, budget: int) -> list[tuple[str, int]]:
        """The next blobs to go up and their sizes; one that is too large is skipped, one that is gone forgotten."""
        chosen: list[tuple[str, int]] = []
        gone: list[str] = []
        used = 0
        for key in self.marks.to_upload(account_id, self._keys_per_call):
            size = blobs.size(key)
            if size is None:
                gone.append(key)
                continue
            if size > self._max_blob_bytes:
                logger.warning("blob sync: %s is %s bytes, over the %s byte cap; it stays on this Mac", key, size, self._max_blob_bytes)
                self.marks.skip(account_id, key, SKIPPED_TOO_LARGE)
                continue
            if chosen and used + size > budget:
                break
            chosen.append((key, size))
            used += size
        if gone and not self._client._storage.files_due():
            self.marks.forget(account_id, gone)
        return chosen

    async def _upload(self, account_id: str, budget: int) -> int:
        """The blobs to go up, under the per-file cap and the pass budget; the budget left."""
        blobs = self._blobs()
        chosen = await in_thread(self._to_send, account_id, blobs, budget) if blobs is not None else []
        if not chosen:
            return budget
        answer = await self._urls(account_id, [key for key, _ in chosen], [])
        if answer is None:
            return 0
        urls = answer.get("put") if isinstance(answer.get("put"), dict) else {}
        done: list[str] = []
        sent = 0
        async with self._transfers(account_id) as client:
            for key, size in chosen:
                name = urls.get(key)
                if name is None:
                    done.append(key)
                    continue
                head = await in_thread(blobs.read, key, 0, 15)
                try:
                    response = await client.put(FILE_PATH, params={"name": name}, content=_chunks(blobs.path(key)),
                                                headers={"content-type": sniff(head), "content-length": str(size)})
                except httpx.HTTPError as e:
                    logger.info("blob sync upload failed for %s (%s)", key, type(e).__name__)
                    break
                if response.status_code >= 300:
                    logger.info("blob sync upload refused for %s status=%s", key, response.status_code)
                    break
                done.append(key)
                sent += size
        await in_thread(self.marks.uploaded, account_id, done, iso(self._clock()))
        if done:
            logger.info("blob sync uploaded %s blobs (%s bytes)", len(done), sent)
        return max(0, budget - sent)

    async def _download(self, account_id: str, budget: int) -> None:
        """The wanted blobs, within what the pass has left."""
        blobs = self._blobs()
        keys = self.marks.wanted(account_id, self._keys_per_call) if budget > 0 and blobs is not None else []
        if not keys:
            return
        answer = await self._urls(account_id, [], keys)
        if answer is None:
            return
        urls = answer.get("get") if isinstance(answer.get("get"), dict) else {}
        missing = [key for key in answer.get("missing") or [] if isinstance(key, str)]
        fetched: list[str] = []
        async with self._transfers(account_id) as client:
            for key in keys:
                name = urls.get(key)
                if name is None or budget <= 0:
                    continue
                size = await self._get(client, account_id, key, name)
                if size is None:
                    continue
                fetched.append(key)
                budget -= size
        await in_thread(self.marks.fetched, account_id, fetched, iso(self._clock()))
        await in_thread(self.marks.defer, account_id, missing)
        if fetched or missing:
            logger.info("blob sync fetched %s blobs, %s not in the cloud yet", len(fetched), len(missing))

    async def fetch(self, partition: str, key: str) -> bool:
        """The file on demand; one the account left, or was removed, in the middle of isn't had."""
        if not self.marks.is_wanted(partition, key):
            return False
        fetching = self._client.spawn(self._fetch(partition, key), partition)
        try:
            await asyncio.wait({fetching})
        finally:
            fetching.cancel()
        return not fetching.cancelled() and fetching.result()

    async def _fetch(self, partition: str, key: str) -> bool:
        answer = await self._urls(partition, [], [key])
        name = (answer or {}).get("get", {}).get(key) if isinstance((answer or {}).get("get"), dict) else None
        if not isinstance(name, str):
            if answer is not None:
                await in_thread(self.marks.defer, partition, [key])
            return False
        async with self._transfers(partition) as client:
            if await self._get(client, partition, key, name) is None:
                return False
        await in_thread(self.marks.fetched, partition, [key], iso(self._clock()))
        return True

    async def _get(self, client: httpx.AsyncClient, account_id: str, key: str, name: str) -> Optional[int]:
        """The blob's bytes into the folder, and how many; None: over the cap (skipped, logged) or not had."""
        size = 0
        try:
            async with client.stream("GET", FILE_PATH, params={"name": name}) as response:
                if response.status_code == 413:
                    raise TooLarge
                if response.status_code >= 300:
                    logger.info("blob sync download refused for %s status=%s", key, response.status_code)
                    return None
                declared = response.headers.get("content-length")
                if declared and declared.isdigit() and int(declared) > self._max_blob_bytes:
                    raise TooLarge
                with self._blobs().writing(key) as f:
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > self._max_blob_bytes:
                            raise TooLarge
                        await in_thread(f.write, chunk)
        except TooLarge:
            logger.warning("blob sync: %s is over the %s byte cap; it stays in the cloud", key, self._max_blob_bytes)
            await in_thread(self.marks.skip, account_id, key, SKIPPED_TOO_LARGE)
            return None
        except httpx.HTTPError as e:
            logger.info("blob sync download failed for %s (%s)", key, type(e).__name__)
            return None
        return size
