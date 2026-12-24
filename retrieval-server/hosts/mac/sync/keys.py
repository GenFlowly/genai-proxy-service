"""Keys come down (UA-634): after each pull of the signed-in account, this Mac
asks the proxy for the account's keys set since its last ask
(`GET /api/v1/devices/{runner id}/keys?since=`), each encrypted by the cloud
engine for this Mac's device key. The blobs go to Electron in one call
(`POST /host/keys/wrapped`), which alone holds the device's private key and
the vault; the sidecar never sees a key's value. For every key Electron
accepted, the `VendorKeys` row here takes the cloud's `updatedAt` and `setOn`,
so Settings shows where and when the key in use was set.

The cursor is the proxy's `now` of the last ask, kept in `engine_meta`. It is
dropped whenever the vault holds no key for the account (a sign-out deleted
them; a fresh Mac): then everything is asked for again. One ask at a time; a
pull that ends during one queues exactly one more.
"""
import asyncio
import logging
import re
from typing import Optional

from hosts.mac import keys as vault_keys
from hosts.mac.sync import wire

logger = logging.getLogger(__name__)

KEYS_PATH = "/api/v1/devices/{device_id}/keys"
HOST_WRAPPED_PATH = "/host/keys/wrapped"
META_SINCE = "cloud_keys_since:{partition}"
HOST_TIMEOUT_S = 30.0
_RUNNER_ID = re.compile(r"runner/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")
_EMBEDDING_LABELS = {"VOYAGE": "Voyage", "HUGGINGFACE": "Hugging Face"}


def register(client) -> None:
    """Hooks the keys pull on the sync client's pull pages (engine.SyncClient.appliers)."""
    client.appliers.append(CloudKeys(client).page_applied)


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


class CloudKeys:
    def __init__(self, client):
        self._client = client
        self._task: Optional[asyncio.Task] = None
        self._again = False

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
        # The sync client's wire and session are the account's bearer and our API origin; the
        # applier hook hands over pages only, so they are read off the client here.
        client_wire: Optional[wire.Wire] = getattr(self._client, "_wire", None)
        if client_wire is None or self._client.partition() != partition:
            return
        try:
            session = await client_wire._session.session(partition)
        except wire.NoSession:
            return
        device_id = runner_id_of(session.user_agent) or runner_id_of(client_wire._user_agent)
        if not device_id:
            logger.warning("The keys pull has no runner id to ask for")
            return
        since = await asyncio.to_thread(self._since, partition)
        reply = await client_wire._call("GET", KEYS_PATH.format(device_id=device_id),
                                        params={"since": since} if since else None)
        if reply.status != 200 or not isinstance(reply.body, dict):
            logger.info("The keys pull was refused status=%s code=%s", reply.status, reply.code)
            return
        raws = reply.body.get("keys") or []
        items = await asyncio.to_thread(lambda: [item for item in (self._item(partition, raw) for raw in raws) if item])
        if items:
            await self._hand_over(partition, items)
        now = reply.body.get("now")
        if isinstance(now, str) and now:
            await asyncio.to_thread(self._storage().db.set_meta, META_SINCE.format(partition=partition), now)

    def _storage(self):
        return self._client._storage

    def _since(self, partition: str) -> Optional[str]:
        if not vault_keys.stored(partition):
            return None
        return self._storage().db.meta(META_SINCE.format(partition=partition))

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

    async def _hand_over(self, partition: str, items: list[dict]) -> None:
        from hosts.mac import hostclient

        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(HOST_WRAPPED_PATH, json={"keys": items})
        vault_keys._forget(partition)
        if response.status_code != 200:
            logger.warning("The app did not take the pulled keys status=%s", response.status_code)
            return
        answer = response.json()
        accepted = {(a.get("kind"), a.get("vendor")): a for a in answer.get("accepted") or [] if isinstance(a, dict)}
        for item in items:
            taken = accepted.get((item["kind"], item["vendor"]))
            if taken is None:
                continue
            await asyncio.to_thread(self._record, partition, item, taken)
        logger.info("Pulled keys accepted=%s kept=%s", len(accepted), len(items) - len(accepted))

    def _record(self, partition: str, item: dict, taken: dict) -> None:
        fields = {"updatedAt": item["updatedAt"], "setOn": item["setOn"]}
        if item["kind"] == "llm":
            fields["aiVendor"] = vault_keys.web_name(item["vendor"])
        elif item["kind"] == "vectordb":
            fields["webVendor"] = item["vendor"]
            if isinstance(taken.get("endpoint"), str):
                fields["endpoint"] = taken["endpoint"]
        elif item["kind"] == "search":
            fields.setdefault("authType", "API_KEY")
        vault_keys._write_meta(partition, item["namespace"], item["name"], **fields)
