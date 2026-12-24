"""
The built-in tools an agent step may list are one list shared with the proxy,
which rejects a step that lists any other (besides the owner's own tools).

Run with `python -m unittest tests.test_builtin_tools`.
"""
import json
import pathlib
import unittest

from graph.tools_runtime import get_registry

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIST = ROOT / "engine" / "graph" / "builtin_tools.json"
PROXY_COPY = ROOT.parent / "genai-proxy-server" / "src" / "main" / "resources" / "config" / "builtin-tools.json"


class BuiltinToolsTest(unittest.TestCase):
    def test_matches_the_proxy_copy_byte_for_byte(self):
        self.assertEqual(LIST.read_bytes(), PROXY_COPY.read_bytes())

    def test_lists_exactly_the_registered_tools(self):
        listed = json.loads(LIST.read_text())["tools"]
        self.assertEqual(sorted(listed), sorted(get_registry().names()))


if __name__ == "__main__":
    unittest.main()
