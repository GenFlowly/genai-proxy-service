"""The engine prices from litellm's bundled map and never fetches it at import (UA-591)."""
import ast
import os
import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
ENGINE = ROOT / "engine"
APP = ROOT / "hosts" / "cloud" / "app.py"

_IMPORT_WITH_NETWORK_BLOCKED = """
import json, socket
attempts = []
def refuse(self, address):
    attempts.append(repr(address))
    raise OSError("network blocked by the test")
socket.socket.connect = refuse
import price_map
import litellm
info = None
error = None
try:
    info = price_map.assert_local()
except RuntimeError as e:
    error = str(e)
print(json.dumps({"attempts": attempts, "info": info, "error": error, "models": len(litellm.model_cost)}))
"""


def _run(env_flag):
    env = {k: v for k, v in os.environ.items() if k != "LITELLM_LOCAL_MODEL_COST_MAP"}
    if env_flag is not None:
        env["LITELLM_LOCAL_MODEL_COST_MAP"] = env_flag
    out = subprocess.run(
        [sys.executable, "-c", _IMPORT_WITH_NETWORK_BLOCKED],
        cwd=ENGINE, env=env, capture_output=True, text=True, timeout=120, check=True,
    )
    import json
    return json.loads(out.stdout.strip().splitlines()[-1])


class PriceMapTest(unittest.TestCase):
    def test_unset_flag_defaults_to_the_bundled_map_without_a_network_call(self):
        result = _run(None)
        self.assertEqual(result["attempts"], [])
        self.assertIsNone(result["error"])
        self.assertEqual(result["info"]["source"], "local")
        self.assertTrue(result["info"]["litellm"])
        self.assertTrue(result["info"]["revision"])
        self.assertGreater(result["models"], 100)

    def test_a_flag_turned_off_fails_the_startup_assert(self):
        result = _run("False")
        self.assertIsNotNone(result["error"])
        self.assertIn("LITELLM_LOCAL_MODEL_COST_MAP", result["error"])

    def test_app_imports_price_map_before_any_third_party_or_local_module(self):
        tree = ast.parse(APP.read_text())
        stdlib = {"asyncio", "logging", "os", "sys", "threading", "contextlib", "socket"}
        for node in tree.body:
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [(node.module or "").split(".")[0]]
            else:
                continue
            if "price_map" in names:
                return
            self.assertTrue(set(names) <= stdlib, f"app.py imports {names} before price_map")
        self.fail("app.py never imports price_map")

    def test_the_image_sets_the_flag(self):
        self.assertIn("ENV LITELLM_LOCAL_MODEL_COST_MAP=True", (ROOT / "Dockerfile").read_text())


if __name__ == "__main__":
    unittest.main()
