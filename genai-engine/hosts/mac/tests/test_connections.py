"""The sidecar opens no connection of its own (UA-829): its sandbox refuses
every one but the host socket's, so code that tries works in a plain process
and fails in every release. Here the source is read: a networking package in a
file that isn't listed fails, and so does a client that isn't the host
socket's. And every test_sync*.py module runs under the profile (sandbox.py),
as every sidecar process of these tests does."""
import ast
import unittest
from pathlib import Path

HOST = Path(__file__).resolve().parents[1]
TESTS = Path(__file__).parent

# Packages that open connections, by the name they are imported as.
NETWORKING = {"aiohttp", "boto3", "botocore", "ftplib", "grpc", "http.client", "httpcore", "httpx", "httpx2", "huggingface_hub", "pycurl",
              "requests", "smtplib", "socket", "socketserver", "ssl", "urllib.request", "urllib3", "websocket", "websockets", "xmlrpc"}
# asyncio's own ways out, whatever the loop is called.
LOOP_CALLS = {"open_connection", "create_connection", "create_datagram_endpoint", "sock_connect", "urlopen"}

MAY_IMPORT = {
    # The one client: every transport it makes is on the host socket's path. httpx2 is the MCP SDK's.
    "hostclient.py": {"httpx", "httpx2"},
    # Its errors and types; the client is the host socket's.
    "models.py": {"httpx"},
    "sync/blobs.py": {"httpx"},
    "sync/wire.py": {"httpx"},
    # This Mac's name.
    "keys.py": {"socket"},
    # The api socket the sidecar listens on.
    "__main__.py": {"socket"},
    # The Realtime sideband, on the host socket's path.
    "routes/voice.py": {"websockets"},
}
# What those files may call of the package besides raising and catching its errors.
MAY_CALL = {("keys.py", "gethostname"), ("__main__.py", "socket"), ("routes/voice.py", "unix_connect")}


def _sources():
    for path in sorted(HOST.rglob("*.py")):
        name = path.relative_to(HOST).as_posix()
        if not name.startswith("tests/"):
            yield name, ast.parse(path.read_text())


def _imports(tree) -> set[str]:
    found = set()
    for node in ast.walk(tree):
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else []
        if isinstance(node, ast.ImportFrom) and node.level == 0:
            names = [node.module, *(f"{node.module}.{a.name}" for a in node.names)]
        found |= {package for name in names for package in NETWORKING if name == package or name.startswith(package + ".")}
    return found


def _calls(tree) -> list[ast.Call]:
    return [node for node in ast.walk(tree) if isinstance(node, ast.Call)]


def _called(call: ast.Call) -> str:
    return call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")


class ConnectionsTest(unittest.TestCase):
    def test_only_the_listed_files_import_a_networking_package(self):
        found = {name: packages for name, tree in _sources() if (packages := _imports(tree))}
        self.assertEqual(found, MAY_IMPORT)

    def test_no_file_but_the_host_sockets_makes_a_client_or_calls_out(self):
        for name, tree in _sources():
            packages = _imports(tree)
            for call in _calls(tree):
                called = _called(call)
                self.assertNotIn(called, LOOP_CALLS, f"{name}:{call.lineno}")
                on_package = isinstance(call.func, ast.Attribute) and getattr(call.func.value, "id", None) in packages
                if name != "hostclient.py" and (on_package or called == "unix_connect"):
                    self.assertIn((name, called), MAY_CALL, f"{name}:{call.lineno}")

    def test_the_host_sockets_clients_all_connect_to_its_path(self):
        tree = dict(_sources())["hostclient.py"]
        made = [call for call in _calls(tree) if _called(call) in ("AsyncClient", "Client")]
        self.assertEqual(len(made), 2)
        for call in made:
            transport = next(k.value for k in call.keywords if k.arg == "transport")
            self.assertEqual([(k.arg, ast.unparse(k.value)) for k in transport.keywords], [("uds", "self.socket_path")])

    def test_every_sync_test_runs_in_the_sidecars_sandbox(self):
        for path in sorted(TESTS.glob("test_sync*.py")):
            self.assertIn("load_tests = sandbox.whole_module(__name__)", path.read_text(), path.name)


if __name__ == "__main__":
    unittest.main()
