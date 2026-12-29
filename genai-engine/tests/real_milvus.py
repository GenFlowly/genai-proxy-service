"""A real Milvus for the tests that run against one: the server RAG_TEST_MILVUS_URI names, else a container
of this process, which it removes at its end. Without Docker or the image those tests are skipped, and in CI they
are too: no deploy waits for a registry, the stand-in is what it tests with. Where RAG_TEST_MILVUS_REQUIRED is
"true" they have to run, so there they fail with the reason."""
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
REQUIRED_ENV = "RAG_TEST_MILVUS_REQUIRED"
# A small machine's share, also on a large one: what is too much for a CI runner fails everywhere.
CPUS, MEMORY = "2", "3g"
# Every wait has an end, far beyond what a small machine needs: these stop a server that is gone, not a slow one.
PULL_SECONDS = 300
START_SECONDS = 180
CALL_SECONDS = 60
TESTS_SECONDS = 900
# A container whose test process was killed ends by itself; the next start removes what is left of it.
LIFETIME_SECONDS = 3600
LABEL = "genflowly.tests=milvus"


def required() -> bool:
    return os.environ.get(REQUIRED_ENV) == "true"


def uri() -> str:
    """The server's address, started on the first call; SkipTest where there is none and none is required."""
    named = os.environ.get(URI_ENV)
    if named:
        return named
    if os.environ.get("CI") == "true" and not required():
        raise unittest.SkipTest(f"nothing here ran against a real Milvus: a CI job asks for that with {REQUIRED_ENV}=true")
    missing = _missing()
    if missing and not required():
        raise unittest.SkipTest(f"{missing}: nothing here ran against a real Milvus. Start Docker, or name a server in {URI_ENV}")
    if missing:
        raise RuntimeError(f"{missing}, and with {REQUIRED_ENV}=true these tests have to run")
    return _container()


@functools.lru_cache(maxsize=1)
def _missing() -> str:
    """Why no container can be started; empty when one can."""
    if shutil.which("docker") is None:
        return "Docker isn't installed"
    try:
        _docker("info", seconds=30)
    except RuntimeError as error:
        return f"Docker doesn't answer ({error})"
    try:
        _docker("image", "inspect", IMAGE, seconds=30)
        return ""
    except RuntimeError:
        pass
    try:
        _docker("pull", "--quiet", IMAGE, seconds=PULL_SECONDS)
        return ""
    except RuntimeError as error:
        return f"The image {IMAGE} can't be had ({error})"


def _docker(*args: str, seconds: int) -> str:
    try:
        ran = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=seconds)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"docker {args[0]} took more than {seconds}s") from None
    if ran.returncode != 0:
        raise RuntimeError(f"docker {args[0]} failed: {ran.stderr.strip()[-500:]}")
    return ran.stdout.strip()


@functools.lru_cache(maxsize=1)
def _container() -> str:
    # The image is Milvus's own standalone set-up with its etcd inside. Ports of this machine's own address only.
    _docker("container", "prune", "--force", "--filter", f"label={LABEL}", seconds=60)
    container = _docker("run", "-d", "--pull", "never", "--label", LABEL, "--security-opt", "seccomp:unconfined",
                        "--cpus", CPUS, "--memory", MEMORY,
                        "-e", "ETCD_USE_EMBED=true", "-e", "ETCD_DATA_DIR=/var/lib/milvus/etcd", "-e", "COMMON_STORAGETYPE=local",
                        "-e", "DEPLOY_MODE=STANDALONE", "-p", "127.0.0.1::19530", "-p", "127.0.0.1::9091",
                        IMAGE, "timeout", str(LIFETIME_SECONDS), "milvus", "run", "standalone", seconds=60)
    atexit.register(_remove, container)
    address, health = (_docker("port", container, port, seconds=30).splitlines()[0] for port in ("19530", "9091"))
    until = time.monotonic() + START_SECONDS
    while not _healthy(health):
        if time.monotonic() > until:
            raise RuntimeError(f"Milvus did not start in {START_SECONDS}s with {CPUS} processors and {MEMORY} of memory")
        time.sleep(1)
    return f"http://{address}"


def _remove(container: str) -> None:
    """Removes the container. Of a server that is gone already it tells the end first: only its log knows why."""
    try:
        if _docker("inspect", "--format", "{{.State.Running}}", container, seconds=30) != "true":
            log = subprocess.run(["docker", "logs", "--tail", "20", container], capture_output=True, text=True, timeout=30)
            print(f"Milvus ended before the tests did. The end of its log:\n{log.stdout}{log.stderr}", file=sys.stderr)
    finally:
        subprocess.run(["docker", "rm", "-f", "-v", container], capture_output=True, timeout=60)


def _healthy(address: str) -> bool:
    connection = http.client.HTTPConnection(address, timeout=5)
    try:
        connection.request("GET", "/healthz")
        return connection.getresponse().status == 200
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()
