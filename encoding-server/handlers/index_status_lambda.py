"""How a customer's part of the unified index stands, for the admin panel.

It has one caller, the proxy, which AWS knows by its identity (the permission
in encoding-server-cdk/lib/index-lambda-stack.ts); there is no address to call
it at. The proxy decides who may ask about whom. It writes nothing and reads
the queue table only (services/index_status.py).
"""
import time

# Before the library: some of its AWS clients are made when it is imported.
from services import index_aws  # noqa: F401
from encoding_library.observability import configure_observability, setup_logging, track

from services import index_status
from services.content_logging import default_log_level
from services.index_codes import code_of

setup_logging("encoding-server", level=default_log_level())
configure_observability("encoding-server")


class StatusFailed(RuntimeError):
    """No answer; the message is a code."""


@track("index_status")
def handler(event, context):
    try:
        return index_status.of_customer(event, time.time())
    except index_status.BadRequest as e:
        # The caller's mistake is no failed run, and raises no alarm.
        return {"v": index_status.VERSION, "refused": e.code}
    except Exception as e:
        # AWS gives the message to the caller and to the log.
        raise StatusFailed(code_of(e)) from None
