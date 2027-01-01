"""Every address of the engine that the proxy calls is a route of the engine (UA-992). The proxy's tests stand in for the
engine, so a route that goes while the proxy still calls it shows only here.

Run with `python -m unittest tests.test_proxy_calls_are_served`."""
import json
import os
import pathlib
import re
import subprocess
import sys
import unittest

ENGINE = pathlib.Path(__file__).resolve().parents[1]
PROXY = ENGINE.parent / "genai-proxy-server" / "src" / "main" / "kotlin"
BASE = "retrievalServerUrl"
WEBSOCKET = "WEBSOCKET"

# httpClient.preparePost("$retrievalServerUrl/runs/$runId...
_CALL = re.compile(r'\.(?:prepare)?(get|post|put|patch|delete)\(\s*"\$\{?' + BASE + r'\}?([^"]*)"', re.IGNORECASE)
# retrievalServerUrl.replaceFirst("http", "ws") + "/voice"
_SOCKET = re.compile(BASE + r'\.replaceFirst\("http", "ws"\) \+ "([^"]*)"')
# An address in a string of its own, for a helper that adds it to the base.
_PATH = re.compile(r'"(/[a-z][^"\s]*)"')
_USE = re.compile(r'\$\{?' + BASE + r'\b|' + BASE + r'\.replaceFirst')
_COMMENT = re.compile(r'/\*.*?\*/|(?<![:"])//[^\n]*', re.DOTALL)

_UNSERVED = """
import json, sys
from starlette.routing import Match
sys.path.insert(0, "hosts/cloud")
import app

def is_served(method, path):
    kind = {"type": "websocket"} if method == "WEBSOCKET" else {"type": "http", "method": method}
    scope = {**kind, "path": path, "root_path": "", "headers": [], "query_string": b"", "app": app.app}
    return any(route.matches(dict(scope))[0] == Match.FULL for route in app.app.routes)

print(json.dumps([call for call in json.load(sys.stdin) if not is_served(*call)]))
"""


def calls_in(source: str) -> tuple[set[tuple[str, str]], int]:
    """The (method, address) pairs of a Kotlin file, and how many uses of the base address none of them explains."""
    source = _COMMENT.sub("", source)
    calls, helpers = set(), set()
    direct = _CALL.findall(source)
    for method, path in direct:
        if path.startswith("/"):
            calls.add((method.upper(), path.split("?")[0]))
        else:
            helpers.add(method.upper())
    sockets = _SOCKET.findall(source)
    calls.update((WEBSOCKET, path) for path in sockets)
    if helpers:
        known = {path for _, path in calls}
        calls.update((method, path) for method in helpers for path in _PATH.findall(source) if path not in known)
    return calls, len(_USE.findall(source)) - len(direct) - len(sockets)


def unserved(calls: set[tuple[str, str]]) -> list[list[str]]:
    """Those of the calls that no route of the cloud engine takes."""
    concrete = sorted([method, re.sub(r"\$\{[^}]*\}|\$\w+", "x", path)] for method, path in calls)
    env = {k: v for k, v in os.environ.items() if k not in ("ENGINE_SERVICE_KEY", "ENGINE_SERVICE_AUTH", "DATABASE_URL")}
    out = subprocess.run([sys.executable, "-B", "-c", _UNSERVED], cwd=ENGINE, capture_output=True, text=True, timeout=900,
                         input=json.dumps(concrete), env={**env, "APP_ENV": "development"})
    if out.returncode != 0:
        raise AssertionError(out.stderr[-2000:])
    return json.loads(out.stdout.strip().splitlines()[-1])


class ProxyCallsAreServedTest(unittest.TestCase):
    def test_every_address_the_proxy_calls_is_a_route(self):
        every = set()
        for path in sorted(PROXY.rglob("*.kt")):
            calls, unread = calls_in(path.read_text())
            with self.subTest(file=path.name):
                self.assertEqual(unread, 0, "an address is built in a way this test can't read")
            every |= calls
        self.assertGreater(len(every), 30)
        self.assertEqual(unserved(every), [])

    def test_a_removed_route_and_a_wrong_method_are_noticed(self):
        calls, unread = calls_in('''
            client.post("$retrievalServerUrl/delete-memory-vectors") { }
            client.prepareGet("${retrievalServerUrl}/runs/$runId?from=$x") { }
            client.get("$retrievalServerUrl/search") { }
            fun gone() = forward("/coding/gone")
            suspend fun forward(path: String) = client.post("$retrievalServerUrl$path")
        ''')
        self.assertEqual(unread, 0)
        self.assertEqual(unserved(calls), [["GET", "/search"], ["POST", "/coding/gone"], ["POST", "/delete-memory-vectors"]])

    def test_an_address_it_cannot_read_is_noticed(self):
        self.assertEqual(calls_in('val url = "$retrievalServerUrl/" + name'), (set(), 1))


if __name__ == "__main__":
    unittest.main()
