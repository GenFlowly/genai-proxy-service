"""The tests import what they share by name (conformance, text_fixtures, ...),
whether or not pytest takes this folder for a package.

RAG_REQUIRE_SERVICES=1 (CI): a test that skips is a test that fails, so a
service that did not start, or a variable that lost its name, cannot turn the
service-backed tests off unseen.

With `-n <processes> --dist loadgroup` the tests run at the same time, each
alone but those of a class with a setUpClass: what it makes is made once.
Each process has a Milvus database of its own, because a customer's vectors are
deleted from every collection of a database. The tests behind the connection
pooler (`BehindAPooler` in the class's name) take turns: it hands one test's
connection to another.

MAY_SKIP lists the reasons that say something else than "a service or a
package is missing". A skip for any other reason fails, whoever adds it.
"""
import os
import re
import sys
import unittest
from urllib.parse import urlsplit

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

REQUIRED_ENV = "RAG_REQUIRE_SERVICES"
MILVUS_ENV = "RAG_TEST_MILVUS_URI"
MAY_SKIP = tuple(re.compile(reason) for reason in (
    # The Mac app's model files are not in git.
    r"the granite files are not in ",
    # A conformance test that does not apply to the adapter it is run over.
    r"this adapter emits no metrics",
))


def _own_milvus_database() -> None:
    worker, uri = os.environ.get("PYTEST_XDIST_WORKER"), os.environ.get(MILVUS_ENV, "")
    if not worker or not uri or urlsplit(uri).path.strip("/"):
        return
    from pymilvus import MilvusClient

    name = f"tests_{worker}"
    client = MilvusClient(uri=uri, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
    try:
        if name not in client.list_databases():
            client.create_database(name)
    finally:
        client.close()
    os.environ[MILVUS_ENV] = f"{uri.rstrip('/')}/{name}"


def pytest_configure(config):
    """Before a test module is imported: they read the address then."""
    _own_milvus_database()


def pytest_collection_modifyitems(config, items):
    if not config.pluginmanager.hasplugin("xdist"):
        return
    for item in items:
        if "BehindAPooler" in item.nodeid:
            item.add_marker(pytest.mark.xdist_group("pooler"))
            continue
        made = getattr(getattr(item, "cls", None), "setUpClass", None)
        if made is not None and made.__func__ is not unittest.TestCase.setUpClass.__func__:
            item.add_marker(pytest.mark.xdist_group(item.cls.__qualname__))


def _reason(report) -> str:
    longrepr = report.longrepr
    return longrepr[2] if isinstance(longrepr, tuple) else str(longrepr)


def _refuse_skip(report) -> None:
    if os.environ.get(REQUIRED_ENV) != "1" or not report.skipped or hasattr(report, "wasxfail"):
        return
    reason = _reason(report)
    if any(allowed.search(reason) for allowed in MAY_SKIP):
        return
    report.outcome = "failed"
    report.longrepr = f"{REQUIRED_ENV}=1 and this was skipped: {reason}"


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    _refuse_skip(outcome.get_result())


@pytest.hookimpl(hookwrapper=True)
def pytest_make_collect_report(collector):
    """A module that skips as a whole (pytest.importorskip) is skipped here."""
    outcome = yield
    _refuse_skip(outcome.get_result())
