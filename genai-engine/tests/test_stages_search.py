"""What a search says on the deployed stages before their database is set up: the engine is started with each stage's
own settings (fly.toml, fly.production.toml) and answers at once, with the error the proxy knows.

Run with `python -m unittest tests.test_stages_search`."""
import json
import os
import pathlib
import subprocess
import sys
import tomllib
import unittest

ENGINE = pathlib.Path(__file__).resolve().parents[1]
# Where the index is, for the engine to read. No server answers there.
ADDRESS = {"RAG_POSTGRES_DSN": "postgresql://rag_reader@127.0.0.1:1/rag", "RAG_POSTGRES_SSL_ROOT_CERT": "a CA's PEM"}

_STARTED = """
import asyncio, json, sys, threading, time
from unittest.mock import AsyncMock, patch
from fastapi import HTTPException
sys.path.insert(0, "hosts/cloud")
import app
from ports.cloud import rag
from routes.search import SearchRequest, search
from tests.service_auth_support import signed_call

checked = threading.Event()
check = rag.check
async def served():
    async with app.lifespan(app.app):
        await asyncio.to_thread(checked.wait, 60)
        started = time.monotonic()
        try:
            await signed_call(search, SearchRequest(customer_id="CU1", query="tram"))
        except HTTPException as failed:
            return [failed.status_code, failed.detail, time.monotonic() - started]

with patch.object(app, "durable_runtime", AsyncMock()), patch.object(app, "_warm_platform_keys"), \\
        patch.object(rag, "check", lambda: (check(), checked.set())):
    print(json.dumps(asyncio.run(served())))
"""


class StagesSearchTest(unittest.TestCase):
    def started(self, config: str, secrets: dict[str, str]) -> tuple[list, str]:
        """The engine as the stage starts it: its secrets are there by name, and none that this machine has is."""
        env = {name: value for name, value in os.environ.items() if not name.startswith(("RAG_", "DATABASE_", "ENGINE_SERVICE_"))}
        env.update(tomllib.loads((ENGINE / config).read_text())["env"])
        env.update(secrets)
        done = subprocess.run([sys.executable, "-B", "-c", _STARTED], cwd=ENGINE, env=env, capture_output=True, text=True, timeout=900)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        return json.loads(done.stdout.strip().splitlines()[-1]), done.stdout + done.stderr

    def test_a_stage_without_its_database_starts_and_says_that_search_is_unavailable(self):
        for config in ("fly.toml", "fly.production.toml"):
            for secrets, says in (({}, "rag_not_ready code=ConfigError"), (ADDRESS, "rag_not_ready code=postgres_unavailable")):
                with self.subTest(config, secrets=sorted(secrets)):
                    (status, detail, seconds), output = self.started(config, secrets)
                    self.assertEqual((status, detail), (503, {"code": "SEARCH_UNAVAILABLE"}))
                    self.assertLess(seconds, 1)
                    self.assertIn(says, output)


if __name__ == "__main__":
    unittest.main()
