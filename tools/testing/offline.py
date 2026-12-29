"""Keeps the Python tests on this machine. Every test package imports it before anything of ours.

The tests' AWS identity is nobody's and their AWS address answers nothing, whatever login the shell has. That, and
gRPC's (Milvus), is set in the environment, so it holds for the processes a test starts too. A test that asks Python
for AWS or for another machine's address gets ReachedOut: it needs a stand-in for that call. Where nothing waits for
the call, in a thread of its own say, no test can fail: the process says which test it was, and ends with an error.
"""
import atexit
import ipaddress
import os
import sys
import threading
import unittest

NOWHERE = "http://127.0.0.1:1"
AWS = ("127.0.0.1", 2)  # answers nothing either, and is nobody else's

for _name in [name for name in os.environ if name.startswith("AWS_")]:
    del os.environ[_name]
os.environ.update({
    "AWS_ACCESS_KEY_ID": "test",
    "AWS_SECRET_ACCESS_KEY": "test",
    "AWS_DEFAULT_REGION": "us-east-1",
    "AWS_ENDPOINT_URL": "http://%s:%d" % AWS,
    "AWS_MAX_ATTEMPTS": "1",
    "AWS_CONFIG_FILE": os.devnull,
    "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
    "AWS_EC2_METADATA_DISABLED": "true",
    "grpc_proxy": NOWHERE,
    "no_grpc_proxy": "localhost,127.0.0.1,::1",
})


class ReachedOut(BaseException):
    """Not an Exception: the code under test catches those, and the test would pass."""


asked: list[str] = []


def _test() -> str:
    """The test that runs now, whichever thread asks."""
    frame = sys._current_frames().get(threading.main_thread().ident)
    while frame is not None:
        if isinstance(frame.f_locals.get("self"), unittest.TestCase):
            return frame.f_locals["self"].id()
        frame = frame.f_back
    return "no test"


def _here(host) -> bool:
    if isinstance(host, bytes):
        host = host.decode()
    if not host or host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return address.is_loopback or address.is_unspecified


def _stay_here(event: str, args: tuple) -> None:
    if event in ("socket.getaddrinfo", "socket.gethostbyname"):
        host = args[0]
    elif event in ("socket.connect", "socket.sendto") and isinstance(args[1], tuple):
        host = "AWS" if args[1][:2] == AWS else args[1][0]
    else:
        return
    if not _here(host):
        asked.append(f"{_test()} asked for {host}")
        raise ReachedOut(asked[-1])


def _fail() -> None:
    if asked:
        print("These tests need a stand-in for a call (tools/testing/offline.py):", *sorted(set(asked)), sep="\n  ", file=sys.stderr, flush=True)
        os._exit(1)


atexit.register(_fail)
sys.addaudithook(_stay_here)
