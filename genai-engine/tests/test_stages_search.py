"""What answers a search on the deployed stages: the engine is started with each stage's own settings (fly.toml,
fly.production.toml, and what the deploy workflows give it), and says what it answers from.

Run with `python -m unittest tests.test_stages_search`."""
import json
import os
import pathlib
import subprocess
import sys
import tomllib
import unittest

from tests import search_fixture
from tests.test_deploys_agree import given

ENGINE = pathlib.Path(__file__).resolve().parents[1]
STAGES = {"fly.toml": "dev-proxy-server.yml", "fly.production.toml": "prod-proxy-server.yml"}

_STARTED = """
import asyncio, json, sys, threading
from unittest.mock import AsyncMock, patch
sys.path.insert(0, "hosts/cloud")
import app
from ports.cloud import rag
from tests import search_fixture

checked = threading.Event()
check = rag.check
async def served():
    async with app.lifespan(app.app):
        await asyncio.to_thread(checked.wait, 60)
        return await asyncio.to_thread(search_fixture.answers_today)

with patch.object(app, "durable_runtime", AsyncMock()), patch.object(app, "_warm_platform_keys"), \\
        patch.object(rag, "check", lambda: (check(), checked.set())), patch.object(rag, "_build", side_effect=AssertionError("built")):
    answers = asyncio.run(served())
print(json.dumps({"checked": checked.is_set(), "uses": [use for use in rag.USES if rag.answers(use) or rag.compares(use)],
                  "driver": "psycopg_pool" in sys.modules, "answers": answers}))
"""


class StagesSearchTest(unittest.TestCase):
    def started(self, config: str) -> tuple[dict, str]:
        """The engine as the stage starts it: its secrets are there by name, and none that this machine has is."""
        env = {name: value for name, value in os.environ.items() if not name.startswith(("RAG_", "DATABASE_", "ENGINE_SERVICE_"))}
        env.update(tomllib.loads((ENGINE / config).read_text())["env"])
        done = subprocess.run([sys.executable, "-B", "-c", _STARTED], cwd=ENGINE, env=env, capture_output=True, text=True, timeout=900)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        return json.loads(done.stdout.strip().splitlines()[-1]), done.stdout + done.stderr

    def test_no_stage_has_a_setting_of_the_unified_index_and_its_search_answers_as_before(self):
        today = json.loads(search_fixture.TODAY.read_text())
        for config, workflow in STAGES.items():
            with self.subTest(config):
                names = {name.split()[1] for name in set().union(*given(workflow).values())}
                self.assertEqual([name for name in names if name.startswith("RAG_")], [])
                started, output = self.started(config)
                self.assertEqual((started["checked"], started["uses"], started["driver"]), (True, [], False))
                self.assertEqual(started["answers"], today)
                self.assertNotIn("rag_not_ready", output)


if __name__ == "__main__":
    unittest.main()
