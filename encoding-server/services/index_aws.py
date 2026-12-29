"""The time limits of every AWS client of the index's Lambdas.

boto3's own let one call to a service that does not answer wait for minutes,
longer than a run keeps back after its deadline. The clients cannot be given
others one by one: some of encoding_library's are made when their module is
imported. So a handler imports this first.
"""
import boto3
import botocore.session
from botocore.config import Config

# Three tries of a call end within some 20 seconds. No call of these Lambdas has much to say.
CLIENT_CONFIG = Config(connect_timeout=2, read_timeout=5, retries={"mode": "standard", "total_max_attempts": 3})

_session = botocore.session.get_session()
_session.set_default_client_config(CLIENT_CONFIG)
boto3.setup_default_session(botocore_session=_session)
