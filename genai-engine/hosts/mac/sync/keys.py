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

Keys go up the same way, after each ask: a key set on this Mac (`setOnId` is this
Mac's runner id; `setOn` is the name it had then) that the cloud has no row for, or whose `updatedAt` is newer than
the cloud's (`cloudUpdatedAt`, taken from every key the ask delivered), is
handed to Electron by name (`POST /host/keys/upload`), which reads the vault,
seals the value with the cloud's sealing key under the row's AAD and posts it
to the proxy's save route. A key the cloud replaced meanwhile loses: the ask
before the upload brought the cloud's copy down. One the cloud refused waits for
a change here (`cloudRefusedAt`).

This Mac's clock says when a key was set only until the cloud has answered about
it: nothing corrects a key's time there, and one that is ahead would beat every
newer key and send this one up with every sync. Not every save route says when
it stored one, so a key goes up with no later time than that of the ask before
(the proxy's `now`), takes that one when it went or was refused, and a second ask
right after an upload brings the cloud's own, with the key this Mac has already.
A key set here while the one before goes up is the later of the two, whatever the
times say: the cloud stores that one after this was typed, or by another clock.
The row knows which one went (`cloudSentAt`) until the cloud's copy is back.

With a key goes which of the cloud's it may take the place of (`knownSavedAt`: that one's
time, or "none"). A cloud that has another one by then says so and keeps it
(`KEY_CHANGED_MEANWHILE`, UA-890): everything is asked for, the later of the two stays, and
this Mac's goes up once more if that is the one. A key the cloud has but can't hand over
it names with its time (`undelivered`): one set here before it waits as a refused one does,
and the next asks name that key (`again`), as the cursor is past it.

The search limit goes up with the web-search key, or alone where only it was changed
here (`settingsSetAt`): the key beside it may be older than the cloud's, and stays here.
"""
import asyncio
import contextlib
import logging
import time
import uuid
from typing import Optional

from hosts.mac import keys as vault_keys
from hosts.mac.sync import wire
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

KEYS_PATH = "/api/v1/devices/{device_id}/keys"
HOST_WRAPPED_PATH = "/host/keys/wrapped"
HOST_UPLOAD_PATH = "/host/keys/upload"
HOST_NOT_TAKEN_PATH = "/host/keys/not-taken"
META_SINCE = "cloud_keys_since:{partition}"
# The keys the last ask was told of and didn't bring.
META_AGAIN = "cloud_keys_again:{partition}"
# The proxy's answer to a Mac the account has no row of: its registration never got through.
DEVICE_NOT_FOUND = "DEVICE_NOT_FOUND"
# The cloud's refusal of a key over one that was stored since the one this Mac knew of.
KEY_CHANGED_MEANWHILE = "KEY_CHANGED_MEANWHILE"
# What stands for the time of the cloud's key where the cloud has none.
NO_KEY = "none"
# On a VendorKeys row: the cloud's `updatedAt` for the key as last seen; the row's `updatedAt` when the cloud refused the key;
# and the row's `updatedAt` when its key was sent, until the cloud's copy is back or it said that it has another.
CLOUD_UPDATED_AT = "cloudUpdatedAt"
CLOUD_REFUSED_AT = "cloudRefusedAt"
CLOUD_SENT_AT = "cloudSentAt"
# On the row of a key that waits for the cloud's: its `updatedAt`, until the app was told to say so to the person.
UNTOLD_AT = "untoldAt"
# On the row of a key that was removed here: the cloud's `updatedAt` for it, which doesn't come down any more; a later one does.
# "" where the cloud had none that this Mac knew of, None on the row of a key that wasn't removed.
REMOVED_AT = "removedAt"
# Beside it until the app has said that the key is gone: the sign-in (`CloudKeys.sign_in`) the removal was asked for in.
REMOVAL_UNSURE = "removalUnsure"
NOT_REMOVED = {REMOVED_AT: None, REMOVAL_UNSURE: None}
# On the row of a key that was set here: this Mac's runner id, which stays whatever the Mac is called.
SET_ON_ID = "setOnId"
# On the web-search key's row: when its settings were set here without a key, until the cloud took or refused them.
SETTINGS_SET_AT = "settingsSetAt"
HOST_TIMEOUT_S = 30.0
# Less than the app waits for the call that needs it (desktop-app/src/engine/partitions.ts KEY_SET_MS).
SET_HERE_WAIT_S = 30.0
# Less than the app waits for `keys-in-cloud` (desktop-app/src/engine/partitions.ts).
ASK_WAIT_S = 8.0
# What a VendorKeys row says of itself and of when and where its key was set; the rest is what the key is for.
_OF_THE_ROW = ("customerId", "keyName", "namespace", "vendor", "updatedAt", "setOn", SET_ON_ID, CLOUD_UPDATED_AT, CLOUD_REFUSED_AT, CLOUD_SENT_AT, UNTOLD_AT, REMOVED_AT, REMOVAL_UNSURE, SETTINGS_SET_AT)
# What the row still says of a key that was removed here.
OF_A_REMOVED_KEY = ("customerId", "keyName", "namespace", "vendor", "setOn", SET_ON_ID, CLOUD_UPDATED_AT, CLOUD_SENT_AT, REMOVED_AT)
# What no other key may be used or sent with.
_ONE_KEYS_OWN = ("endpoint", "settings", SETTINGS_SET_AT, REMOVED_AT, REMOVAL_UNSURE)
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

    def change(theirs: dict) -> dict:
        its = vault_keys.meta(LOCAL_PARTITION, namespace, vendor)
        return {**{field: None for field in _ONE_KEYS_OWN if field in theirs}, **{field: value for field, value in its.items() if field not in _OF_THE_ROW},
                "updatedAt": vault_keys.set_at(partition, theirs), **set_on_this_mac()}

    vault_keys.change_row(partition, namespace, vendor, change)


def registered_name() -> Optional[str]:
    """What the app registered this Mac as: the name the cloud gives the keys that went up from here."""
    return ((_cloud_keys._client._device if _cloud_keys is not None else None) or {}).get("name")


def set_on_this_mac() -> dict:
    """What the row of a key says that is set here now."""
    return {"setOn": vault_keys.device_name(), SET_ON_ID: _cloud_keys._client.runner_id if _cloud_keys is not None else None}


def _was_set_here(row: dict) -> bool:
    """Whether the row's key was set on this Mac, whatever it was called then. The rows of an earlier version say only
    that name: a key the cloud doesn't have as it is here can't have come from there."""
    if not isinstance(row.get("updatedAt"), str):
        return False
    here = set_on_this_mac()
    return (row.get(SET_ON_ID) or "") == here[SET_ON_ID] or row.get("setOn") == here["setOn"] or not _has_as_it_is(row)


def _has_as_it_is(row: dict) -> bool:
    """Whether the cloud has the row's key as it is here: it wasn't set here since."""
    from hosts.mac.sync.rows import after

    return bool(row.get(CLOUD_UPDATED_AT)) and row.get(CLOUD_REFUSED_AT) != row.get("updatedAt") and not after(row.get("updatedAt"), row[CLOUD_UPDATED_AT])


def waits_for_the_clouds(row: dict) -> bool:
    """Whether the row's key was set here before one the cloud has but couldn't hand over yet: it stays off the cloud until then."""
    from hosts.mac.sync.rows import after

    set_at, cloud_at = row.get("updatedAt"), row.get(CLOUD_UPDATED_AT)
    return bool(set_at) and set_at == row.get(CLOUD_REFUSED_AT) and bool(cloud_at) and not after(set_at, cloud_at)


def _sign_in() -> str:
    return _cloud_keys.sign_in if _cloud_keys is not None else ""


def being_removed(row: dict) -> dict:
    """What a row says from when its key is to be removed here: which of the cloud's went with it, the one it was or took the
    place of. Not one it waited for: that one never was here. A key that is removed already is still the same one."""
    if row.get(REMOVED_AT) is None:
        return {REMOVED_AT: "" if waits_for_the_clouds(row) else row.get(CLOUD_UPDATED_AT) or "", REMOVAL_UNSURE: _sign_in()}
    return {REMOVAL_UNSURE: _sign_in()} if row.get(REMOVAL_UNSURE) is not None else {}


def gone(row: dict) -> dict:
    """What changes in the row of a key that is being removed once the vault doesn't have it."""
    return {field: None for field in row if field not in OF_A_REMOVED_KEY}


def _drop_unsure_removals(partition: str) -> bool:
    """A removal the app gave no answer about counts for nothing once the account has left: a sign-out deletes every
    key, so nobody can tell any more. Whether there was one: the cloud's copy may be older than the last ask."""
    unsure = [row for row in _rows(partition) if row.get(REMOVAL_UNSURE) not in (None, _sign_in())]
    for row in unsure:
        vault_keys.change_row(partition, row["namespace"], row["vendor"],
                              lambda now, asked_in=row[REMOVAL_UNSURE]: NOT_REMOVED if now.get(REMOVAL_UNSURE) == asked_in else None)
    return bool(unsure)


def _settle_removals(partition: str) -> None:
    """Has the vault say what became of the keys that were to be removed: one it still has wasn't, and one it lacks was,
    also where the app gave no answer."""
    marked = [row for row in _rows(partition) if row.get(REMOVED_AT) is not None]
    names = vault_keys.stored_now(partition) if marked else None
    for row in marked if names is not None else ():
        where = row["namespace"], row["vendor"]
        if where in names:
            vault_keys.change_row(partition, *where, lambda _row: NOT_REMOVED)
        elif row.get(REMOVAL_UNSURE) is not None:
            vault_keys.change_row(partition, *where, gone)


def _was_removed(partition: str, namespace: str, vendor: str, raw: dict) -> bool:
    """Whether the cloud's copy `raw` is the key that was removed here. One that was sent just before is known by
    being this Mac's: the cloud's time for it comes with it. The cloud tells Macs apart by their names alone: a key
    that another Mac of this one's name saved then counts as the removed one, and comes once it is saved again."""
    from hosts.mac.sync.rows import after

    row = vault_keys.meta(partition, namespace, vendor)
    if row.get(REMOVED_AT) is None:
        return False
    if row.get(CLOUD_SENT_AT) and raw.get("setOn") in (vault_keys.device_name(), row.get("setOn")):
        vault_keys.change_row(partition, namespace, vendor, lambda _row: {REMOVED_AT: raw["updatedAt"], CLOUD_UPDATED_AT: raw["updatedAt"], CLOUD_SENT_AT: None})
        return True
    return bool(row[REMOVED_AT]) and not after(raw["updatedAt"], row[REMOVED_AT])


def _settle(partition: str, item: dict, as_of: Optional[str], cloud_at: Optional[str], **fields) -> None:
    """What the cloud's answer means for the key's row, which was as of `as_of` when it was asked about: the
    cloud's time for the key there, if it said one, and `fields`. Not `fields` for a key set here since: that
    one is the later, by whatever clock."""
    from hosts.mac.sync.rows import after

    def change(now: dict) -> Optional[dict]:
        changes = {} if cloud_at is None else {CLOUD_UPDATED_AT: cloud_at}
        if now.get("updatedAt") in (as_of, None):
            changes.update(fields)
        elif cloud_at is not None and not after(now["updatedAt"], cloud_at):
            changes["updatedAt"] = vault_keys.set_at(partition, changes)
        return changes or None

    vault_keys.change_row(partition, item["namespace"], item["name"], change)


def _undelivered(partition: str, raw) -> Optional[str]:
    """Notes the time of a key the cloud has but can't hand over on the row of the one set here: the later of the two
    goes up, the earlier waits for the cloud's, and the person is to hear so. By which name to ask again for it; None
    for one this Mac has no place for."""
    from hosts.mac.sync.rows import after

    if not isinstance(raw, dict) or not all(isinstance(raw.get(field), str) for field in ("kind", "vendor", "updatedAt")):
        return None
    where, cloud_at = vault_name(raw["kind"], raw["vendor"]), raw["updatedAt"]
    if where is None:
        return None

    def change(row: dict) -> Optional[dict]:
        set_at = row.get("updatedAt")
        if not set_at or not _was_set_here(row):
            return None
        earlier = not after(set_at, cloud_at)
        # One that was sent may be the very key the cloud has.
        theirs_waits = earlier and set_at not in (row.get(CLOUD_REFUSED_AT), row.get(CLOUD_SENT_AT))
        return {CLOUD_UPDATED_AT: cloud_at, **({CLOUD_REFUSED_AT: set_at} if earlier else {}), **({UNTOLD_AT: set_at} if theirs_waits else {})}

    vault_keys.change_row(partition, *where, change)
    logger.info("The cloud can't hand over its %s key for %s", raw["kind"], raw["vendor"])
    return f"{raw['kind']}/{raw['vendor']}"


def _untold(partition: str) -> list[tuple[dict, str]]:
    """The keys here that wait for the cloud's and that the app didn't hear of yet, each with its vendor as the person knows it."""
    names = vault_keys.stored(partition)
    waiting = [(row, upload_item(row)) for row in _rows(partition) if row.get(UNTOLD_AT) and row[UNTOLD_AT] == row.get("updatedAt")
               and waits_for_the_clouds(row) and (row.get("namespace"), row.get("vendor")) in names]
    return [(row, label(item["kind"], item["vendor"])) for row, item in waiting if item]


def _told(partition: str, rows: list[dict]) -> None:
    for told in rows:
        vault_keys.change_row(partition, told["namespace"], told["vendor"],
                              lambda row, at=told[UNTOLD_AT]: {UNTOLD_AT: None} if row.get(UNTOLD_AT) == at else None)


def _rows(partition: str) -> list[dict]:
    return vault_keys._storage().query(partition, vault_keys.TABLE)


def _settings_answered(partition: str, item: dict, set_at: str) -> None:
    """The settings that were set at `set_at` need not go up any more; others set since still do."""
    vault_keys.change_row(partition, item["namespace"], item["name"],
                          lambda row: {SETTINGS_SET_AT: None} if row.get(SETTINGS_SET_AT) == set_at else None)


def _as_it_is_here(partition: str, namespace: str, vendor: str, raw: dict) -> dict:
    """The key's row as the cloud's copy `raw` finds it. That copy is the key that was sent from here, or one
    before it: one set here since is the later, by whatever clock, and has a later time from now on."""
    from hosts.mac.sync.rows import after
    from items import common

    def change(row: dict) -> Optional[dict]:
        set_since = row.get(CLOUD_SENT_AT) not in (None, row.get("updatedAt"))
        from_here = raw.get("setOn") in (vault_keys.device_name(), row.get("setOn"))
        if not set_since or not from_here or after(row["updatedAt"], raw["updatedAt"]):
            return None
        return {"updatedAt": common.just_after(raw["updatedAt"])}

    return vault_keys.change_row(partition, namespace, vendor, change)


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
    name, the vault's namespace and name, and what the cloud's route wants besides the value; a vector DB's
    address it asks for with the token (`address_of`), as another may be saved by then."""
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
        if not isinstance(row.get("endpoint"), str) or not row["endpoint"]:
            return None
        return {"kind": "vectordb", "vendor": row.get("webVendor") or name, **where}
    if namespace == "search" and name == vault_keys.WEB_SEARCH_VENDOR:
        settings = row.get("settings")
        return {"kind": "search", "vendor": vault_keys.WEB_SEARCH_TOOL_TYPE, **where,
                **({"settings": settings} if isinstance(settings, dict) else {})}
    return None


def value_and_row():
    """Held while a key set here takes its place in the vault and in its row, and while the app looks at the vault
    beside what it is given of the rows: of the two, one ends before the other starts. Else the app would hold the
    key that was typed against the time of the one before, and put the cloud's in its place."""
    return _cloud_keys.value_and_row if _cloud_keys is not None else contextlib.nullcontext()


async def address_of(partition: str, vendor: str) -> Optional[str]:
    """The address the vector DB token in the vault was saved with."""
    async with value_and_row():
        return (await asyncio.to_thread(vault_keys.meta, partition, "vectordb", vendor)).get("endpoint")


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
    return [{"namespace": row["namespace"], "vendor": row["vendor"]} for row in storage.query(partition, vault_keys.TABLE)
            if row.get("namespace") and row.get("vendor") and _has_as_it_is(row)]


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
        # The accounts everything is asked for: one that left since the sidecar started, as its cursor says nothing of what the
        # vault has now, and one the cloud turned out to have a key of that no ask had told of.
        self._ask_all: set[str] = set()
        self.value_and_row = asyncio.Lock()
        # Another one once an account left, and with every start: what the vault lacks may have gone with a sign-out.
        self.sign_in = uuid.uuid4().hex

    # --- the applier ------------------------------------------------------------------
    def page_applied(self, partition: str, page: dict) -> None:
        """Called with every pull page; the ask starts once the pull's last page is in."""
        if page.get("hasMore"):
            return
        if self._task is not None:
            self._again = True
            return
        self._task = self._client.spawn(self._ask(partition), partition)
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
        self.sign_in = uuid.uuid4().hex
        self._ask_all.add(partition)

    def answered(self, partition: str) -> Optional[bool]:
        # What was asked is of the account in use.
        if partition != self._client.in_use():
            return False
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
        return await self.idle(until - time.monotonic()) and self._came and self.answered(partition) is True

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
        now = None
        try:
            now = await self._down(partition)
        finally:
            if self._client.partition() == partition:
                self._came = now is not None
                self._answered = self._came or bool(self._answered)
                self._client._emit()
        for _ in range(2):
            if now is None:
                return
            went, another_there = await self._push_up(partition, now)
            if another_there:
                self._ask_all.add(partition)
            if went or another_there:
                now = await self._down(partition)
            if not another_there:
                return

    async def _down(self, partition: str) -> Optional[str]:
        """The account's keys set since the last ask, handed to the app; the cloud's time of its answer, or
        None when it didn't say which there are."""
        # The applier hook hands over pages only, so the account's wire and this Mac's id are read off the client here.
        client_wire: Optional[wire.Wire] = getattr(self._client, "_wire", None)
        if client_wire is None or self._client.partition() != partition:
            return None
        self.unregistered = False
        device_id = self._client.runner_id
        if not device_id:
            logger.warning("The keys pull has no runner id to ask for")
            return None
        if await in_thread(_drop_unsure_removals, partition):
            self._ask_all.add(partition)
        cursor, since = await in_thread(self._since, partition)
        again = await in_thread(self._storage().db.meta, META_AGAIN.format(partition=partition)) if since else None
        reply = await client_wire._call("GET", KEYS_PATH.format(device_id=device_id),
                                        params={"since": since, **({"again": again} if again else {})} if since else None)
        now = reply.body.get("now") if isinstance(reply.body, dict) else None
        if reply.status != 200 or not isinstance(now, str) or not now:
            logger.info("The keys pull was refused status=%s code=%s", reply.status, reply.code)
            if self._client.partition() == partition:
                self.unregistered = reply.code == DEVICE_NOT_FOUND
            return None
        raws = reply.body.get("keys") or []
        async with self.value_and_row:
            await in_thread(_settle_removals, partition)
            items = await in_thread(lambda: [item for item in (self._item(partition, raw) for raw in raws) if item])
            if items and not await self._hand_over(partition, items):
                return None
            to_ask = [name for raw in reply.body.get("undelivered") or [] if (name := await in_thread(_undelivered, partition, raw))]
        if self._client.partition() == partition:
            self._ask_all.discard(partition)
            await in_thread(self._keep_cursor, partition, cursor, now, ",".join(to_ask))
        await self._say_not_taken(partition)
        return now

    async def _say_not_taken(self, partition: str) -> None:
        """Has the app tell the person of which vendors the cloud keeps another key than theirs: again after the
        next ask, where it didn't take that."""
        from hosts.mac import hostclient

        untold = await in_thread(_untold, partition)
        if not untold:
            return
        try:
            async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
                (await client.post(HOST_NOT_TAKEN_PATH, json={"names": [name for _, name in untold]})).raise_for_status()
            await in_thread(_told, partition, [row for row, _ in untold])
        except Exception as e:
            logger.warning("The app did not hear of the keys that wait (%s)", type(e).__name__)

    def _keep_cursor(self, partition: str, cursor: Optional[str], now: str, again: str) -> None:
        """Not over one an attach cleared since `cursor` was read. Off the loop: a run that saves its state
        may hold the store for as long as a write waits. One that isn't kept is only asked from again."""
        db, kept = self._storage().db, META_AGAIN.format(partition=partition)
        try:
            # Before the cursor: past it, only their names bring them.
            if again != (db.meta(kept) or ""):
                db.set_meta(kept, again)
            db.swap_meta(META_SINCE.format(partition=partition), cursor, now)
        except Exception as e:
            logger.warning("The keys cursor was not kept (%s)", type(e).__name__)

    def _storage(self):
        return self._client._storage

    def _since(self, partition: str) -> tuple[Optional[str], Optional[str]]:
        """The cursor that is kept, and the time to ask from: None for everything."""
        cursor = self._storage().db.meta(META_SINCE.format(partition=partition))
        return cursor, None if partition in self._ask_all or not vault_keys.stored(partition) else cursor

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
        if _was_removed(partition, namespace, name, raw):
            return None
        local = _as_it_is_here(partition, namespace, name, raw)
        return {
            "kind": raw["kind"], "vendor": raw["vendor"], "namespace": namespace, "name": name, "blob": raw["blob"],
            "updatedAt": raw["updatedAt"], "setOn": raw.get("setOn") if isinstance(raw.get("setOn"), str) else "website",
            "label": label(raw["kind"], raw["vendor"]),
            "localUpdatedAt": local.get("updatedAt"), "setHere": _was_set_here(local),
            **({"localEndpoint": local.get("endpoint")} if namespace == "vectordb" else {}),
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
        accepted, kept = ({(a.get("kind"), a.get("vendor")): a for a in answer.get(name) or [] if isinstance(a, dict)}
                          for name in ("accepted", "kept"))
        for item in items:
            key = (item["kind"], item["vendor"])
            await in_thread(self._record, partition, item, accepted.get(key), kept.get(key, {}).get("same") is True)
        logger.info("Pulled keys accepted=%s kept=%s", len(accepted), len(items) - len(accepted))
        return True

    def _record(self, partition: str, item: dict, taken: Optional[dict], same: bool) -> None:
        """What the cloud said of the key: its time there always; the row's time when it is the key this Mac
        has, or Electron took it, and then its origin too. The cloud doesn't say with what settings it has a
        web-search key: the ones here are the later when the key was set here later, and go up with it."""
        from hosts.mac.sync.rows import after

        as_of, back = item["localUpdatedAt"], {CLOUD_SENT_AT: None}
        if taken is None:
            settled = same and not (item["kind"] == "search" and after(as_of, item["updatedAt"]))
            _settle(partition, item, as_of, item["updatedAt"], **back, **({"updatedAt": item["updatedAt"]} if settled else {}))
            return
        fields = {**back, "updatedAt": item["updatedAt"], "setOn": item["setOn"], SET_ON_ID: None, **NOT_REMOVED}
        if item["kind"] == "llm":
            fields["aiVendor"] = vault_keys.web_name(item["vendor"])
        elif item["kind"] == "vectordb":
            fields["webVendor"] = item["vendor"]
            if isinstance(taken.get("endpoint"), str):
                fields["endpoint"] = taken["endpoint"]
        elif item["kind"] == "search":
            fields["authType"] = "API_KEY"
        _settle(partition, item, as_of, item["updatedAt"], **fields)

    # --- keys up -------------------------------------------------------------------------
    def _due_up(self, partition: str, now: str) -> list[tuple[dict, Optional[str], Optional[str]]]:
        """The keys set on this Mac the cloud lacks or has an older copy of, as Electron uploads them, each with
        its row's time, which is the one its key is sent with: not after `now`, the cloud's own. None for
        settings that go without their key. Last, when the settings were set, if without a key."""
        from hosts.mac.sync.rows import after

        names = vault_keys.stored(partition)

        def write(_conn) -> list[tuple[dict, Optional[str], Optional[str]]]:
            due = []
            for row in self._storage().query(partition, vault_keys.TABLE):
                updated_at = row.get("updatedAt")
                item = upload_item(row) if (row.get("namespace"), row.get("vendor")) in names else None
                if item is None:
                    continue
                settings_set_at = row.get(SETTINGS_SET_AT) if "settings" in item else None
                if not _was_set_here(row) or _has_as_it_is(row) or row.get(CLOUD_REFUSED_AT) == updated_at:
                    if settings_set_at:
                        due.append(({**item, "settingsOnly": True}, None, settings_set_at))
                    continue
                sent_at = now if after(updated_at, now) else updated_at
                sent = {"updatedAt": sent_at, CLOUD_SENT_AT: sent_at}
                vault_keys.change_row(partition, item["namespace"], item["name"], lambda _row, sent=sent: sent)
                due.append(({**item, "knownSavedAt": row.get(CLOUD_UPDATED_AT) or NO_KEY}, sent_at, settings_set_at))
            return due

        return self._storage().db.write(write)

    async def _push_up(self, partition: str, now: str) -> tuple[int, bool]:
        """How many went up, and whether the cloud had another key than this Mac knew of for one of them. `now` is
        the cloud's time before that."""
        from hosts.mac import hostclient

        async with self.value_and_row:
            items = await in_thread(self._due_up, partition, now)
        if not items:
            return 0, False
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(HOST_UPLOAD_PATH, json={"keys": [item for item, *_ in items]})
        if response.status_code != 200:
            logger.warning("The app did not upload this Mac's keys status=%s", response.status_code)
            return 0, False
        answer = response.json()
        by_name = {(item["kind"], item["vendor"]): (item, *of) for item, *of in items}
        unknown = (None, None, None)
        uploaded = failed = 0
        another_there = False
        for taken in answer.get("uploaded") or []:
            item, as_of, settings_set_at = by_name.get((taken.get("kind"), taken.get("vendor")), unknown) if isinstance(taken, dict) else unknown
            if item is None:
                continue
            if as_of is not None:
                await in_thread(_settle, partition, item, as_of, now, **{"updatedAt": now, CLOUD_SENT_AT: now})
            if settings_set_at is not None:
                await in_thread(_settings_answered, partition, item, settings_set_at)
            uploaded += 1
        for refusal in answer.get("failed") or []:
            item, as_of, settings_set_at = by_name.get((refusal.get("kind"), refusal.get("vendor")), unknown) if isinstance(refusal, dict) else unknown
            if item is None:
                continue
            failed += 1
            logger.info("The cloud did not take the %s key for %s code=%s", item["kind"], item["vendor"], refusal.get("code"))
            if refusal.get("code") == KEY_CHANGED_MEANWHILE:
                another_there = True
                await in_thread(_settle, partition, item, as_of, None, **{CLOUD_SENT_AT: None})
            if refusal.get("permanent") is not True:
                continue
            if as_of is None:
                await in_thread(_settings_answered, partition, item, settings_set_at)
            else:
                await in_thread(_settle, partition, item, as_of, None, **{"updatedAt": now, CLOUD_REFUSED_AT: now, CLOUD_SENT_AT: None})
        logger.info("Pushed keys uploaded=%s failed=%s", uploaded, failed)
        return uploaded, another_there
