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
    from hosts.mac import db, hostclient, storage
    from hosts.mac.blobs import FolderBlobs
    from hosts.mac.credentials import GatewayCredentials
    from hosts.mac.gateway import MacGateway
    from hosts.mac.mcp import HostMcp
    from hosts.mac.vectors import SqliteVectors

    host = hostclient.HostSocket(launch.host_socket, launch.token)
    hostclient.install(host)
    db.migrate(launch.db_path)
    database = storage.open_database(launch.db_path)
    mcp = HostMcp(host)
    blobs = FolderBlobs(launch.blobs_dir)
    vectors = SqliteVectors(database)
    store = storage.SqliteStorage(database, mcp=mcp, vectors=vectors, blobs=blobs)
    ports.install("storage", store)
    ports.install("blobs", blobs)
    ports.install("vectors", vectors)
    ports.install("credentials", GatewayCredentials())
    ports.install("gateway", MacGateway(host))
    ports.install("mcp", mcp)

    import durable_runtime
    import runs  # noqa: F401  (registers the workflows before launch)

    price_map.assert_local()
    _import_build_store(database, store, launch.data_dir)
    _seed_reference(store)

    from hosts.mac import api

    async def boot(state):
        await durable_runtime.startup()
        from hosts.mac import turns

        await turns.resume_finalizers()
        from graph import embedder

        state.embedder = await asyncio.to_thread(embedder.from_models_dir, launch.models_dir)

    async def shutdown():
        from hosts.mac import awake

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


def _seed_reference(store) -> None:
    """The System agents and helpers of this engine's reference data, before any route reads them."""
    import reference

    try:
        reference.seed(store)
    except Exception:
        logger.exception("The reference data could not be seeded; the item routes seed it when first asked")
