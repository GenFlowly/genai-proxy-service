"""What answers a search on the deployed stages: the engine is started with each stage's own settings (fly.toml,
fly.production.toml, and the secrets the deploy workflows give it), and says what it answers from.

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
# Where the index is, for the engine to read. No server answers there.
ADDRESS = {"RAG_POSTGRES_DSN": "postgresql://rag_reader@127.0.0.1:1/rag", "RAG_POSTGRES_SSL_ROOT_CERT": "a CA's PEM"}
# What the deploy gives the engine once the live proxy feeds the index (deploy/index_switch.py).
FED = {"RAG_INDEX_FED": "on"}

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
        patch.object(rag, "check", lambda: (check(), checked.set())):
    answers = asyncio.run(served())
print(json.dumps({"checked": checked.is_set(), "uses": [use for use in rag.USES if rag.answers(use) or rag.compares(use)],
                  "answers": answers}))
"""


class StagesSearchTest(unittest.TestCase):
    def started(self, config: str, secrets: dict[str, str]) -> tuple[dict, str]:
        """The engine as the stage starts it: its secrets are there by name, and none that this machine has is."""
        env = {name: value for name, value in os.environ.items() if not name.startswith(("RAG_", "DATABASE_", "ENGINE_SERVICE_"))}
        env.update(tomllib.loads((ENGINE / config).read_text())["env"])
        env.update(secrets)
        done = subprocess.run([sys.executable, "-B", "-c", _STARTED], cwd=ENGINE, env=env, capture_output=True, text=True, timeout=900)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        return json.loads(done.stdout.strip().splitlines()[-1]), done.stdout + done.stderr

    def test_a_stage_whose_index_has_no_address_or_does_not_answer_starts_and_answers_as_before(self):
        """The settings are live before the owner has made the index: nothing waits for it, and the log says what is missing."""
        today = json.loads(search_fixture.TODAY.read_text())
        for config, workflow in STAGES.items():
            names = {name.split()[1] for name in set().union(*given(workflow).values())}
            self.assertEqual({name for name in names if name.startswith("RAG_")}, set(ADDRESS))
            for secrets, says in (({}, "rag_not_fed variable=RAG_SEARCH_USES"), (ADDRESS, "rag_not_fed variable=RAG_SEARCH_USES"),
                                  (FED, "rag_not_ready variable=RAG_SEARCH_USES code=ConfigError"),
                                  ({**ADDRESS, **FED}, "rag_not_ready variable=RAG_SEARCH_USES code=")):
                with self.subTest(config, secrets=sorted(secrets)):
                    started, output = self.started(config, secrets)
                    self.assertEqual((started["checked"], started["uses"]), (True, []))
                    self.assertEqual(started["answers"], today)
                    self.assertIn(says, output)


if __name__ == "__main__":
    unittest.main()
