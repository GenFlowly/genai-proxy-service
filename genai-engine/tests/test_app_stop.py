"""How the cloud engine stops (hosts/cloud/app.py, UA-886): the open streams are closed, then the replies that
the database hasn't taken yet are waited for, and Fly leaves the process the time for both.

Run with `python -m unittest tests.test_app_stop`."""
import json
import os
import pathlib
import subprocess
import sys
import tomllib
import unittest

from turn_semantics import turn as turns

ENGINE = pathlib.Path(__file__).resolve().parents[1]
FLY_CONFIGS = [ENGINE / name for name in ("fly.toml", "fly.production.toml")]

_PROBE = """
import asyncio, json, sys
from unittest.mock import AsyncMock, patch
sys.path.insert(0, "hosts/cloud")
import app
from turn_semantics import turn as turns

steps = []

async def replies_stored(within):
    steps.append(["replies stored", within])

async def stopped():
    async with app.lifespan(app.app):
        steps.append(["serves"])

runtime = AsyncMock()
runtime.shutdown.side_effect = lambda: steps.append(["runtime stops"])
with patch.object(app, "durable_runtime", runtime), patch.object(turns, "replies_stored", replies_stored), patch.object(app, "_warm_platform_keys"):
    asyncio.run(stopped())
with patch("uvicorn.run") as run:
    app.serve()
print(json.dumps({"steps": steps, "streams": run.call_args.kwargs["timeout_graceful_shutdown"]}))
"""


class AppStopTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        env = {k: v for k, v in os.environ.items() if k not in ("ENGINE_SERVICE_KEY", "ENGINE_SERVICE_AUTH", "DATABASE_URL")}
        out = subprocess.run([sys.executable, "-B", "-c", _PROBE], cwd=ENGINE, capture_output=True, text=True, timeout=900,
                             env={**env, "APP_ENV": "development", "PORT": "0"})
        if out.returncode != 0:
            raise AssertionError(out.stderr[-2000:])
        cls.stop = json.loads(out.stdout.strip().splitlines()[-1])

    def test_the_replies_are_waited_for_as_long_as_they_are_tried_for_and_before_the_runtime_stops(self):
        serves, stored, runtime = self.stop["steps"]
        self.assertEqual((serves, stored[0], runtime), (["serves"], "replies stored", ["runtime stops"]))
        self.assertGreaterEqual(stored[1], turns.REPLY_SAVE_SEC)

    def test_an_open_stream_holds_the_stop_up_for_seconds_only(self):
        self.assertTrue(0 < self.stop["streams"] <= 10)

    @unittest.skipUnless(all(path.is_file() for path in FLY_CONFIGS), "the Fly configs aren't packaged with the engine")
    def test_fly_ends_the_process_only_after_that(self):
        for path in FLY_CONFIGS:
            with self.subTest(path.name):
                kill_timeout = tomllib.loads(path.read_text())["kill_timeout"]
                self.assertGreaterEqual(kill_timeout, self.stop["streams"] + self.stop["steps"][1][1] + 10)
                self.assertLessEqual(kill_timeout, 300, "Fly's own limit")


if __name__ == "__main__":
    unittest.main()
