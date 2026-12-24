"""The Mac host's /api/v1 route modules beyond the turn, one per line,
alphabetical. api.create_app includes each module's `router`; an /api path
none of them answers is 404 ENGINE_ROUTE_UNKNOWN."""
from hosts.mac import keys
from hosts.mac import models
from hosts.mac import onboard

MODULES = [
    keys,
    models,
    onboard,
]
