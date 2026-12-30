"""Development and production are deployed by two workflows that are written out separately. A setting that one of
them gives an app and the other doesn't is one that the other environment runs without, and nothing else
says so. So both give the engine and the proxy the same settings, by name.

Run with `python -m unittest tests.test_deploys_agree`."""
import pathlib
import re
import tomllib
import unittest
from unittest.mock import patch

import yaml

from ports.cloud import rag

ROOT = pathlib.Path(__file__).resolve().parents[2]
_NAME = r"([A-Z][A-Z0-9_]+)="


def given(workflow: str) -> dict:
    """What each step of the deploy gives an app: the names of its secrets, and of the release's own settings."""
    steps = yaml.safe_load((ROOT / ".github" / "workflows" / workflow).read_text())["jobs"]["deploy"]["steps"]
    found = {}
    for step in steps:
        commands = [line.strip() for line in re.sub(r"\\\n\s*", " ", step.get("run") or "").splitlines()]
        names = set()
        for command in commands:
            if re.match(r"flyctl secrets set\b", command):
                names |= {f"secret {n}" for n in re.findall(rf"\s{_NAME}", command)}
            elif re.match(r"flyctl deploy\b", command):
                names |= {f"release {n}" for n in re.findall(rf"\s(?:--env|-e)[ =]{_NAME}", command)}
            elif command.startswith("printf '") and "=%s" in command:
                names |= {f"secret {n}" for n in re.findall(rf"{_NAME}%s", command)}
        if names:
            found[step["name"]] = names
    return found


class DeploysAgreeTest(unittest.TestCase):
    def test_both_deploys_give_the_apps_the_same_settings(self):
        development, production = given("dev-proxy-server.yml"), given("prod-proxy-server.yml")
        self.assertEqual(development, production)
        engine = development["Deploy Retrieval Server to Fly.io"]
        self.assertLessEqual({"secret DATABASE_URL", "secret DATABASE_SSL_ROOT_CERT", "release ENGINE_RELEASE"}, engine)
        self.assertIn("secret ENGINE_SERVICE_KEY", development["Set the Fly apps' AWS keys and service key"])

    def test_both_configurations_of_the_engine_name_the_same_settings(self):
        names = [set(tomllib.loads((ROOT / "genai-engine" / file).read_text())["env"]) for file in ("fly.toml", "fly.production.toml")]
        self.assertEqual(*names)

    def test_both_configurations_answer_every_use_from_the_unified_index(self):
        for file in ("fly.toml", "fly.production.toml"):
            env = tomllib.loads((ROOT / "genai-engine" / file).read_text())["env"]
            with self.subTest(file), patch.dict("os.environ", env, clear=True):
                self.assertEqual(sorted(rag._named(rag.ANSWERS)), sorted(rag.USES))
                self.assertEqual([env[name] for name in ("RAG_TEXT_INDEX", "RAG_VECTORS", "RAG_RECORDS")],
                                 ["postgres", "zilliz", "dynamo"])


if __name__ == "__main__":
    unittest.main()
