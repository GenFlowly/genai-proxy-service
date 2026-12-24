"""The Mac host's routers: one module per line, alphabetical. Each module has
`router`, an APIRouter; api.create_app includes them in this order, and a
path no router knows answers 404 ENGINE_ROUTE_UNKNOWN."""
import importlib

MODULES = (
    "hosts.mac.routes.memory",
    "hosts.mac.routes.search",
)


def routers() -> list:
    return [importlib.import_module(name).router for name in MODULES]
