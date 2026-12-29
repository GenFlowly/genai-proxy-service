"""A real Milvus for the tests that run against one: the server RAG_TEST_MILVUS_URI names, else a container
of this process, which it removes at its end. Without Docker those tests are skipped; in CI on Linux they
have to run, so there a missing Docker fails them."""
import atexit
import functools
import http.client
import os
import shutil
import subprocess
import sys
import time
import unittest

IMAGE = "milvusdb/milvus:v2.6.28@sha256:1c0ca725606660bccb044061eaa8e55ff799e7c89d9283c77ee4b72f17fbc730"
URI_ENV = "RAG_TEST_MILVUS_URI"
START_SECONDS = 180
# A container whose test process was killed ends by itself, and Docker removes it.
LIFETIME_SECONDS = 3600


def required() -> bool:
    return os.environ.get("CI") == "true" and sys.platform.startswith("linux")


def uri() -> str:
    """The server's address, started on the first call; SkipTest where there is none and none is required."""
    named = os.environ.get(URI_ENV)
    if named:
        return named
    missing = _no_docker()
    if missing and not required():
        raise unittest.SkipTest(f"{missing}: nothing here ran against a real Milvus. Start Docker, or name a server in {URI_ENV}")
    if missing:
        raise RuntimeError(f"{missing}, and in CI these tests have to run")
    return _container()


@functools.lru_cache(maxsize=1)
def _no_docker() -> str:
    """Why no container can be started; empty when one can."""
    if shutil.which("docker") is None:
        return "Docker isn't installed"
    try:
        answered = subprocess.run(["docker", "info"], capture_output=True, timeout=30).returncode == 0
    except subprocess.TimeoutExpired:
        answered = False
    return "" if answered else "Docker doesn't answer"


def _docker(*args: str) -> str:
    ran = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=600)
    if ran.returncode != 0:
        raise RuntimeError(f"docker {args[0]} failed: {ran.stderr.strip()[-500:]}")
    return ran.stdout.strip()


@functools.lru_cache(maxsize=1)
def _container() -> str:
    # The image is Milvus's own standalone set-up with its etcd inside. Ports of this machine's own address only.
    container = _docker("run", "-d", "--rm", "--label", "genflowly.tests=milvus", "--security-opt", "seccomp:unconfined",
                        "-e", "ETCD_USE_EMBED=true", "-e", "ETCD_DATA_DIR=/var/lib/milvus/etcd", "-e", "COMMON_STORAGETYPE=local",
                        "-e", "DEPLOY_MODE=STANDALONE", "-p", "127.0.0.1::19530", "-p", "127.0.0.1::9091",
                        IMAGE, "timeout", str(LIFETIME_SECONDS), "milvus", "run", "standalone")
    atexit.register(subprocess.run, ["docker", "rm", "-f", "-v", container], capture_output=True, timeout=60)
    address, health = (_docker("port", container, port).splitlines()[0] for port in ("19530", "9091"))
    until = time.monotonic() + START_SECONDS
    while not _healthy(health):
        if time.monotonic() > until:
            raise RuntimeError(f"Milvus did not start in {START_SECONDS}s")
        time.sleep(1)
    return f"http://{address}"


def _healthy(address: str) -> bool:
    connection = http.client.HTTPConnection(address, timeout=5)
    try:
        connection.request("GET", "/healthz")
        return connection.getresponse().status == 200
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()
