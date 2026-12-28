"""Keys come down (UA-634): after each pull of the signed-in account, this Mac
asks the proxy for the account's keys set since its last ask
(`GET /api/v1/devices/{runner id}/keys?since=`), each encrypted by the cloud
engine for this Mac's device key. The blobs go to Electron in one call
(`POST /host/keys/wrapped`), which alone holds the device's private key and
the vault; the sidecar never sees a key's value. For every key Electron
accepted, the `VendorKeys` row here takes the cloud's `updatedAt` and `setOn`,
so Settings shows where and when the key in use was set.

The cursor is the proxy's `now` of the last ask, kept in `engine_meta`. Without
it everything is asked for: also after the account left, whenever the vault
holds no key for it (a sign-out deleted them; a fresh Mac), and after "Sync this
Mac" (storage.attach_partition), which may delete one of several and stop there. Whether the cloud
answered since the account signed in is kept in memory alone, since the loop
must not wait for the store. One ask at a time; a pull that ends during one
queues exactly one more.

Keys go up the same way, after each ask: a key set on this Mac (`setOn` is this
Mac's name) that the cloud has no row for, or whose `updatedAt` is newer than
the cloud's (`cloudUpdatedAt`, taken from every key the ask delivered), is
handed to Electron by name (`POST /host/keys/upload`), which reads the vault,
seals the value with the cloud's sealing key under the row's AAD and posts it
to the proxy's save route; the sidecar records when it went, so the next pass
is quiet until the key changes here again. A key the cloud replaced meanwhile
loses: the ask before the upload brought the cloud's copy down. One the cloud
refused waits for a change here (`cloudRefusedAt`).
"""
import asyncio
import logging
import re
import time
from typing import Optional

from hosts.mac import keys as vault_keys
from hosts.mac.sync import wire

logger = logging.getLogger(__name__)

KEYS_PATH = "/api/v1/devices/{device_id}/keys"
HOST_WRAPPED_PATH = "/host/keys/wrapped"
HOST_UPLOAD_PATH = "/host/keys/upload"
META_SINCE = "cloud_keys_since:{partition}"
# The proxy's answer to a Mac the account has no row of: its registration never got through.
DEVICE_NOT_FOUND = "DEVICE_NOT_FOUND"
# On a VendorKeys row: the cloud's `updatedAt` for the key as last seen, and the local `updatedAt` the cloud refused.
CLOUD_UPDATED_AT = "cloudUpdatedAt"
CLOUD_REFUSED_AT = "cloudRefusedAt"
HOST_TIMEOUT_S = 30.0
# Less than the app waits for the call that needs it (desktop-app/src/engine/partitions.ts KEY_SET_MS).
SET_HERE_WAIT_S = 30.0
# Less than the app waits for `keys-in-cloud` (desktop-app/src/engine/partitions.ts).
ASK_WAIT_S = 8.0
# What a VendorKeys row says of itself and of when and where its key was set; the rest is what the key is for.
_OF_THE_ROW = ("customerId", "keyName", "namespace", "vendor", "updatedAt", "setOn", CLOUD_UPDATED_AT, CLOUD_REFUSED_AT)
# Of the rest, what no other key may be used or sent with.
_ONE_KEYS_OWN = ("endpoint", "settings")
_RUNNER_ID = re.compile(r"runner/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")
_EMBEDDING_LABELS = {"VOYAGE": "Voyage", "HUGGINGFACE": "Hugging Face"}
_cloud_keys: Optional["CloudKeys"] = None


def register(client) -> None:
    """Hooks the keys pull on the sync client's pull pages (engine.SyncClient.appliers)."""
    global _cloud_keys
    _cloud_keys = CloudKeys(client)
    client.appliers.append(_cloud_keys.page_applied)
    client.leavers.append(_cloud_keys.account_left)


async def quiet() -> bool:
    """Whether no ask runs any more, its keys down and up with it; False when that takes too long."""
    return _cloud_keys is None or await _cloud_keys.idle(SET_HERE_WAIT_S)


async def set_here(partition: str, namespace: str, vendor: str) -> bool:
    """The app is about to put This Mac's key in the vault as the account's ("Sync this Mac"), and has
    deleted the one there: the account's row says what This Mac's says the key is for, its address
    among it, and none of the key before; it is set on this Mac now, so it goes up. This Mac's row
    stays for as long as its key may. Not while an ask runs, which may write the row too: False, and
    nothing is written, when that takes too long."""
    if not await quiet():
        return False
    await asyncio.to_thread(_take_over, partition, namespace, vendor)
    return True


def _take_over(partition: str, namespace: str, vendor: str) -> None:
    from hosts.mac.sync.engine import LOCAL_PARTITION

    its = vault_keys.meta(LOCAL_PARTITION, namespace, vendor)
    theirs = vault_keys.meta(partition, namespace, vendor)
    vault_keys._storage().put_item(partition, vault_keys.TABLE, {
        **{field: value for field, value in theirs.items() if field not in _ONE_KEYS_OWN},
        **{field: value for field, value in its.items() if field not in _OF_THE_ROW},
        "keyName": vault_keys._key_name(namespace, vendor), "namespace": namespace, "vendor": vendor,
        "updatedAt": vault_keys.now_iso(), "setOn": vault_keys.device_name()})


def runner_id_of(user_agent: Optional[str]) -> Optional[str]:
    """This Mac's runner id, as the desktop marker in a user agent carries it (wire.user_agent_for)."""
    match = _RUNNER_ID.search(user_agent or "")
    return match.group(1) if match else None


def vault_name(kind: str, vendor: str) -> Optional[tuple[str, str]]:
    """The vault's (namespace, vendor) for a key as the cloud names it, or None for one this Mac has no place for."""
    if kind == "llm":
        name = vault_keys.gateway_vendor(vendor)
        return ("llm", name) if name else None
    if kind == "embedding":
        where = vault_keys._embedding_vault(vendor)
        return where if where and where[0] == "embedding" else None
    if kind == "vectordb":
        name = vendor.lower()
        return ("vectordb", name) if name.isidentifier() else None
    if kind == "search" and vendor == vault_keys.WEB_SEARCH_TOOL_TYPE:
        return ("search", vault_keys.WEB_SEARCH_VENDOR)
    return None


def upload_item(row: dict) -> Optional[dict]:
    """A VendorKeys row as Electron needs it to seal and post the key: the cloud's kind and vendor
    name, the vault's namespace and name, and what the cloud's route wants besides the value."""
    namespace, name = row.get("namespace"), row.get("vendor")
    if not isinstance(namespace, str) or not isinstance(name, str):
        return None
    where = {"namespace": namespace, "name": name}
    if namespace == "llm":
        vendor = row.get("aiVendor") or vault_keys.web_name(name)
        return {"kind": "llm", "vendor": vendor, "aiVendor": vendor, **where}
    if namespace == "embedding":
        return {"kind": "embedding", "vendor": name.upper(), **where}
    if namespace == "vectordb":
        endpoint = row.get("endpoint")
        if not isinstance(endpoint, str) or not endpoint:
            return None
        return {"kind": "vectordb", "vendor": row.get("webVendor") or name, "endpoint": endpoint, **where}
    if namespace == "search" and name == vault_keys.WEB_SEARCH_VENDOR:
        settings = row.get("settings")
        return {"kind": "search", "vendor": vault_keys.WEB_SEARCH_TOOL_TYPE, **where,
                **({"settings": settings} if isinstance(settings, dict) else {})}
    return None


def label(kind: str, vendor: str) -> str:
    """How the key's vendor is named to the person in the replaced-key notice."""
    if kind == "llm":
        from graph.credentials import provider_for_vendor, provider_label

        return provider_label(provider_for_vendor(vendor))
    if kind == "embedding":
        return _EMBEDDING_LABELS.get(vendor, vendor)
    if kind == "search":
        return vault_keys.WEB_SEARCH_VENDOR.capitalize()
    return vendor


def answered(partition: str) -> Optional[bool]:
    """Whether the cloud has said which keys the account has since it signed in here; None while it is being asked for the first time."""
    return _cloud_keys.answered(partition) if _cloud_keys is not None else False


async def answered_now(partition: str) -> Optional[bool]:
    """`answered`, of this moment: the cloud is asked once more, as a key may have been set on the
    website since. One that doesn't answer in time may have such a key, so False."""
    return await _cloud_keys.answered_now(partition, ASK_WAIT_S) if _cloud_keys is not None else False


def unregistered(partition: str) -> bool:
    """Whether the cloud's last answer was that the account has no row of this Mac."""
    return _cloud_keys is not None and _cloud_keys.unregistered and _cloud_keys.answered(partition) is not None


def look_again(partition: str) -> None:
    """The app changed something here that the sidecar doesn't see: a key in the vault, this Mac's registration."""
    vault_keys._forget(partition)
    if _cloud_keys is not None:
        _cloud_keys.ask_anew()


def in_cloud(storage, partition: str) -> list[dict]:
    """The partition's vendor keys the cloud has a copy of as they are here, by their vault names:
    the ones a sign-in brings back after a sign-out deleted them on this Mac. Those that aren't among
    them the cloud may have all the same, unless it `answered`."""
    from hosts.mac.sync.rows import after

    return [{"namespace": row["namespace"], "vendor": row["vendor"]} for row in storage.query(partition, vault_keys.TABLE)
            if row.get("namespace") and row.get("vendor") and row.get(CLOUD_UPDATED_AT)
            and not after(row.get("updatedAt"), row[CLOUD_UPDATED_AT])]


class CloudKeys:
    def __init__(self, client):
        self._client = client
        self._task: Optional[asyncio.Task] = None
        self._again = False
        # What the asks came to since the account signed in: None before the first one ended.
        self._answered: Optional[bool] = None
        # Whether the last ask got through.
        self._came = False
        self.unregistered = False
        # The accounts that left since the sidecar started: the cursor of one says nothing of what the vault has now.
        self._left: set[str] = set()

    # --- the applier ------------------------------------------------------------------
    def page_applied(self, partition: str, page: dict) -> None:
        """Called with every pull page; the ask starts once the pull's last page is in."""
        if page.get("hasMore"):
            return
        if self._task is not None:
            self._again = True
            return
        self._task = asyncio.ensure_future(self._ask(partition))
        self._task.add_done_callback(self._done)

    async def idle(self, limit_s: float) -> bool:
        """Whether the ask that runs now has ended within the limit, its keys down and up with it."""
        if self._task is None:
            return True
        return bool((await asyncio.wait({self._task}, timeout=limit_s))[0])

    def account_left(self, partition: str) -> None:
        """What the cloud has may be another by the time the account signs in again."""
        self._answered = None
        self.unregistered = False
        self._left.add(partition)

    def answered(self, partition: str) -> Optional[bool]:
        # Without a run that gets through nothing is asked.
        if self._answered is None and (partition != self._client.partition() or self._client.stalled()):
            return False
        return self._answered

    async def answered_now(self, partition: str, limit_s: float) -> Optional[bool]:
        answered = self.answered(partition)
        if not answered:
            return answered
        until = time.monotonic() + limit_s
        # One that runs may have heard from the cloud before the key was set.
        if not await self.idle(limit_s):
            return False
        if self._task is None:
            self.page_applied(partition, {})
        return await self.idle(until - time.monotonic()) and self._came

    def ask_anew(self) -> None:
        if self._answered is False:
            self._answered = None
            self.unregistered = False

    def _done(self, task: asyncio.Task) -> None:
        self._task = None
        if not task.cancelled() and task.exception() is not None:
            logger.warning("The keys pull failed", exc_info=task.exception())
        if self._again:
            self._again = False
            partition = self._client.partition()
            if partition:
                self.page_applied(partition, {})

    # --- one ask ------------------------------------------------------------------------
    async def _ask(self, partition: str) -> None:
        came = False
        try:
            came = await self._down(partition)
        finally:
            self._came = came
            if self._client.partition() == partition:
                self._answered = came or bool(self._answered)
                self._client._emit()
        if came:
            await self._push_up(partition)

    async def _down(self, partition: str) -> bool:
        """The account's keys set since the last ask, handed to the app; whether the cloud said which there are."""
        self.unregistered = False
        # The sync client's wire and session are the account's bearer and our API origin; the
        # applier hook hands over pages only, so they are read off the client here.
        client_wire: Optional[wire.Wire] = getattr(self._client, "_wire", None)
        if client_wire is None or self._client.partition() != partition:
            return False
        try:
            session = await client_wire._session.session(partition)
        except wire.NoSession:
            return False
        device_id = runner_id_of(session.user_agent) or runner_id_of(client_wire._user_agent)
        if not device_id:
            logger.warning("The keys pull has no runner id to ask for")
            return False
        cursor, since = await asyncio.to_thread(self._since, partition)
        reply = await client_wire._call("GET", KEYS_PATH.format(device_id=device_id),
                                        params={"since": since} if since else None)
        if reply.status != 200 or not isinstance(reply.body, dict):
            logger.info("The keys pull was refused status=%s code=%s", reply.status, reply.code)
            self.unregistered = reply.code == DEVICE_NOT_FOUND
            return False
        raws = reply.body.get("keys") or []
        items = await asyncio.to_thread(lambda: [item for item in (self._item(partition, raw) for raw in raws) if item])
        if items and not await self._hand_over(partition, items):
            return False
        now = reply.body.get("now")
        if isinstance(now, str) and now and self._client.partition() == partition:
            self._left.discard(partition)
            await asyncio.to_thread(self._keep_cursor, partition, cursor, now)
        return True

    def _keep_cursor(self, partition: str, cursor: Optional[str], now: str) -> None:
        """Not over one an attach cleared since `cursor` was read. Off the loop: a run that saves its state
        may hold the store for as long as a write waits. One that isn't kept is only asked from again."""
        try:
            self._storage().db.swap_meta(META_SINCE.format(partition=partition), cursor, now)
        except Exception as e:
            logger.warning("The keys cursor was not kept (%s)", type(e).__name__)

    def _storage(self):
        return self._client._storage

    def _since(self, partition: str) -> tuple[Optional[str], Optional[str]]:
        """The cursor that is kept, and the time to ask from: None for everything."""
        cursor = self._storage().db.meta(META_SINCE.format(partition=partition))
        return cursor, None if partition in self._left or not vault_keys.stored(partition) else cursor

    def _item(self, partition: str, raw) -> Optional[dict]:
        if not isinstance(raw, dict) or not isinstance(raw.get("kind"), str) or not isinstance(raw.get("vendor"), str):
            return None
        if not isinstance(raw.get("blob"), dict) or not isinstance(raw.get("updatedAt"), str):
            return None
        where = vault_name(raw["kind"], raw["vendor"])
        if where is None:
            logger.info("A %s key for %s has no place on this Mac", raw["kind"], raw["vendor"])
            return None
        namespace, name = where
        local = vault_keys.meta(partition, namespace, name)
        return {
            "kind": raw["kind"], "vendor": raw["vendor"], "namespace": namespace, "name": name, "blob": raw["blob"],
            "updatedAt": raw["updatedAt"], "setOn": raw.get("setOn") if isinstance(raw.get("setOn"), str) else "website",
            "label": label(raw["kind"], raw["vendor"]),
            "localUpdatedAt": local.get("updatedAt"), "setHere": local.get("setOn") == vault_keys.device_name(),
        }

    async def _hand_over(self, partition: str, items: list[dict]) -> bool:
        """Whether the app looked at them; one that can't now (503) is handed them again after the next pull."""
        from hosts.mac import hostclient

        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(HOST_WRAPPED_PATH, json={"keys": items})
        vault_keys._forget(partition)
        if response.status_code != 200:
            logger.warning("The app did not take the pulled keys status=%s", response.status_code)
            return response.status_code != 503
        answer = response.json()
        accepted = {(a.get("kind"), a.get("vendor")): a for a in answer.get("accepted") or [] if isinstance(a, dict)}
        for item in items:
            await asyncio.to_thread(self._record, partition, item, accepted.get((item["kind"], item["vendor"])))
        logger.info("Pulled keys accepted=%s kept=%s", len(accepted), len(items) - len(accepted))
        return True

    def _record(self, partition: str, item: dict, taken: Optional[dict]) -> None:
        """What the cloud said of the key: its time there always; the row's time and origin when Electron took it."""
        fields = {CLOUD_UPDATED_AT: item["updatedAt"]}
        if taken is None:
            vault_keys._write_meta(partition, item["namespace"], item["name"], **fields)
            return
        fields.update({"updatedAt": item["updatedAt"], "setOn": item["setOn"]})
        if item["kind"] == "llm":
            fields["aiVendor"] = vault_keys.web_name(item["vendor"])
        elif item["kind"] == "vectordb":
            fields["webVendor"] = item["vendor"]
            if isinstance(taken.get("endpoint"), str):
                fields["endpoint"] = taken["endpoint"]
        elif item["kind"] == "search":
            fields.setdefault("authType", "API_KEY")
        vault_keys._write_meta(partition, item["namespace"], item["name"], **fields)

    # --- keys up -------------------------------------------------------------------------
    def _due_up(self, partition: str) -> list[dict]:
        """The keys set on this Mac the cloud lacks or has an older copy of, as Electron uploads them."""
        from hosts.mac.sync.rows import after

        names = vault_keys.stored(partition)
        here = vault_keys.device_name()
        due = []
        for row in self._storage().query(partition, vault_keys.TABLE):
            updated_at = row.get("updatedAt")
            if row.get("setOn") != here or not isinstance(updated_at, str) or (row.get("namespace"), row.get("vendor")) not in names:
                continue
            cloud, refused = row.get(CLOUD_UPDATED_AT), row.get(CLOUD_REFUSED_AT)
            if (cloud and not after(updated_at, cloud)) or (refused and not after(updated_at, refused)):
                continue
            item = upload_item(row)
            if item is not None:
                due.append(item)
        return due

    async def _push_up(self, partition: str) -> None:
        from hosts.mac import hostclient

        items = await asyncio.to_thread(self._due_up, partition)
        if not items:
            return
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(HOST_UPLOAD_PATH, json={"keys": items})
        if response.status_code != 200:
            logger.warning("The app did not upload this Mac's keys status=%s", response.status_code)
            return
        answer = response.json()
        by_name = {(i["kind"], i["vendor"]): i for i in items}
        uploaded = failed = 0
        for taken in answer.get("uploaded") or []:
            item = by_name.get((taken.get("kind"), taken.get("vendor"))) if isinstance(taken, dict) else None
            if item is None or not isinstance(taken.get("uploadedAt"), str):
                continue
            await asyncio.to_thread(vault_keys._write_meta, partition, item["namespace"], item["name"], **{CLOUD_UPDATED_AT: taken["uploadedAt"]})
            uploaded += 1
        for refusal in answer.get("failed") or []:
            item = by_name.get((refusal.get("kind"), refusal.get("vendor"))) if isinstance(refusal, dict) else None
            if item is None:
                continue
            failed += 1
            logger.info("The cloud did not take the %s key for %s code=%s", item["kind"], item["vendor"], refusal.get("code"))
            if refusal.get("permanent") is True:
                row = await asyncio.to_thread(vault_keys.meta, partition, item["namespace"], item["name"])
                await asyncio.to_thread(vault_keys._write_meta, partition, item["namespace"], item["name"], **{CLOUD_REFUSED_AT: row.get("updatedAt")})
        logger.info("Pushed keys uploaded=%s failed=%s", uploaded, failed)
