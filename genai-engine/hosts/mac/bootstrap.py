"""Wires the Mac host together: the engine and the Mac bindings on sys.path,
the ports installed, DBOS constructed, the app built. Separate from
__main__ so tests start the same host in a subprocess with a test launch."""
import asyncio
import logging

logger = logging.getLogger(__name__)


def prepare(launch, version: str):
    from hosts.mac import use_mac_bindings

    use_mac_bindings()

    import price_map  # before anything imports litellm: the bundled price map, no fetch

    import ports
    from hosts.mac import crash_reports, db, hostclient, storage
    from hosts.mac.blobs import FolderBlobs
    from hosts.mac.clock import CloudClock
    from hosts.mac.connector_net import MacConnectorNet
    from hosts.mac.credentials import GatewayCredentials
    from hosts.mac.gateway import MacGateway
    from hosts.mac.mcp import HostMcp

    host = hostclient.HostSocket(launch.host_socket, launch.token)
    hostclient.install(host)
    crash_reports.start(launch, host, version)
    db.migrate(launch.db_path)
    database = storage.open_database(launch.db_path)
    blobs = FolderBlobs(launch.blobs_dir)
    store = storage.SqliteStorage(database, blobs=blobs)
    ports.install("clock", CloudClock(database))
    ports.install("storage", store)
    _finish_files(store)
    from hosts.mac import sync
    from hosts.mac.sync import blobs as blob_sync
    from hosts.mac.sync.engine import SyncClient
    from hosts.mac.sync.host import HostLink
    from hosts.mac.sync.state import SyncState

    sync.install(SyncClient(storage=store, state=SyncState(database), app=HostLink()))
    store.add_marker(sync.client().changed)
    from hosts.mac.sync import keys as cloud_keys

    cloud_keys.register(sync.client())
    blob_sync.install(sync.client())
    from hosts.mac import counters, rag, removals, search

    counters.install()
    library = rag.open_rag(database, launch.models_dir, launch.downloaded_models_dir)
    index = search.install(database, library, store)
    # Before the runs are recovered and anything syncs, and once the index lets go of what is removed.
    removed = removals.run(store, launch.data_dir)
    if removed:
        _finish_files(store)
        sync.client().removed(removed)
    ports.install("search", search.LocalSearchPort(index, store))
    from hosts.mac.sync import embedding as account_embedding

    account_embedding.register(sync.client(), index.models, search.models_changed)
    from hosts.mac import memory

    memory.install(store)
    ports.install("blobs", blobs)
    ports.install("credentials", GatewayCredentials())
    ports.install("gateway", MacGateway(host))
    ports.install("mcp", HostMcp(host))
    ports.install("connector_net", MacConnectorNet(host))

    import durable_runtime
    import runs  # noqa: F401  (registers the workflows before launch)
    from turn_semantics import turn as engine_turn

    engine_turn.memory_gate = memory.turn_memory
    from items import agents as agent_items

    engine_turn.test_run_snapshot = lambda account, graph_id: agent_items.draft_to_run(store, account, graph_id)
    engine_turn.turn_finished.append(lambda turn, outcome: memory.learner().after_turn(
        turn.account_id, turn.conversation_id, turn.response_message_id, turn.ai_config, turn.project_id))

    price_map.assert_local()
    _import_build_store(database, store, launch.data_dir)
    _seed_reference(store)

    from hosts.mac import api

    async def boot(state):
        await durable_runtime.startup()
        from hosts.mac import turns

        await turns.resume_finalizers()
        await search.start()

    async def shutdown():
        from hosts.mac import awake, turns

        finalizers = turns.savers()
        for task in finalizers:
            task.cancel()
        await asyncio.gather(*finalizers, return_exceptions=True)
        await search.stop()
        await sync.stop()
        # Before DBOS goes: its shutdown takes the loop's thread executor with it, so a to_thread after it is refused.
        await asyncio.to_thread(crash_reports.flush)
        await durable_runtime.shutdown()
        await awake.drain()
        await host.aclose()
        database.close()

    return api.create_app(launch.token, boot=boot, shutdown=shutdown, version=version), boot, shutdown


def _import_build_store(database, store, data_dir: str) -> None:
    """The app's Build store copy, once (build_import.py). A failed import is retried
    at the next launch and never keeps the engine from starting."""
    from hosts.mac import build_import

    try:
        build_import.run(database, store, build_import.snapshot_path(data_dir))
    except Exception:
        logger.exception("The Build store could not be imported; the next launch tries again")


def _finish_files(store) -> None:
    """Before anything reads or syncs them; what fails is tried again at the next launch."""
    try:
        store.finish_files()
    except Exception as e:
        logger.warning("Files of an attach or a removal are still to be finished: %s", type(e).__name__)


def _seed_reference(store) -> None:
    """The System agents and helpers of this engine's reference data, before any route reads them."""
    import reference

    try:
        reference.seed(store)
    except Exception:
        logger.exception("The reference data could not be seeded; the item routes seed it when first asked")
