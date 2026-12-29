"""
Every model the product ships by name (the request agents' defaults, each
vendor's default and low-cost model, the agent templates, the engine's own
defaults) is one its vendor still serves by the catalog of the pinned
litellm. A retired one fails every run that isn't told another.

The deploys run this suite, so no date alone may fail it: the check is
against the day written beside the pin in requirements.txt, which moves when
litellm does. What retires within WARN_DAYS of today is only warned about.
"""
import datetime
import json
import os
import re
import unittest
import warnings
from pathlib import Path

import price_map  # noqa: F401  (the bundled catalog, before litellm is imported)
import litellm

import reference
from graph.llm_factory import _DEFAULTS

ENGINE = Path(__file__).resolve().parents[1]
CONFIG = ENGINE.parent / "genai-proxy-server" / "src" / "main" / "resources" / "config"
CATALOG_VENDORS = {"claude": "anthropic"}
WARN_DAYS = 60
# Shutdown dates on the vendors' own deprecation pages that the pinned catalog doesn't have.
ANNOUNCED = {("gemini", "gemini-2.5-flash"): "2026-12-01", ("gemini", "gemini-2.5-pro"): "2026-12-01", ("openai", "gpt-4o"): "2027-01-14"}


def checked() -> tuple[str, datetime.date]:
    """(litellm version, day) of the note beside the pin."""
    note = re.search(r"^# With litellm (\S+), no model we ship was retired on (\S+) ", (ENGINE / "requirements.txt").read_text(), re.MULTILINE)
    return note.group(1), datetime.date.fromisoformat(note.group(2))


def shipped_models() -> set[tuple[str, str]]:
    """(vendor, model) of every model named in the proxy's config and the engine."""
    defaults = json.loads((CONFIG / "request-agent-defaults.json").read_text())
    named = {*defaults["vendorDefaultModels"].items(), *defaults["vendorLowCostModels"].items(), *_DEFAULTS.items()}
    named |= {(p["aiVendor"], p["model"]) for p in (d.get("modelPreference") for d in defaults["defaults"]) if p}
    for template in sorted((CONFIG / "agent-templates").glob("*.yaml")):
        named |= set(re.findall(r"vendor:\s*([\w-]+),?\s+model(?:_override)?:\s*([\w.:/-]+)", template.read_text()))
    return {(CATALOG_VENDORS.get(vendor.lower(), vendor.lower()), model) for vendor, model in named}


def problem(vendor: str, model: str, day: datetime.date) -> str | None:
    """Why `model` can't be shipped on `day`; None when it can."""
    entry = next((e for e in (litellm.model_cost.get(f"{vendor}/{model}"), litellm.model_cost.get(model)) if e), None)
    if entry is None:
        return f"{vendor}/{model} isn't in the catalog"
    retired = ANNOUNCED.get((vendor, model)) or entry.get("deprecation_date")
    if retired and datetime.date.fromisoformat(retired) <= day:
        return f"{vendor}/{model} is retired on {retired}"
    return None


def problems(models: set[tuple[str, str]], day: datetime.date) -> list[str]:
    return [found for vendor, model in sorted(models) if (found := problem(vendor, model, day))]


class ShippedModelsTest(unittest.TestCase):
    def test_every_shipped_model_was_served_on_the_day_beside_the_pin(self):
        self.assertEqual(problems(shipped_models(), checked()[1]), [], "name a current model instead")

    def test_the_day_beside_the_pin_belongs_to_the_pinned_litellm(self):
        pinned = re.search(r"^litellm==([^\s\\]+)", (ENGINE / "requirements.lock.txt").read_text(), re.MULTILINE).group(1)
        self.assertEqual(checked()[0], pinned, "litellm moved: put its version and today's date in the note in requirements.txt, "
                                               "and replace the models this test then names")

    def test_what_retires_soon_is_warned_about_and_fails_nothing(self):
        soon = datetime.datetime.now(datetime.timezone.utc).date() + datetime.timedelta(days=WARN_DAYS)
        for found in problems(shipped_models(), soon):
            if os.environ.get("GITHUB_ACTIONS"):
                print(f"::warning title=A shipped model retires::{found}")
            warnings.warn(found, stacklevel=1)

    def test_the_names_are_read_from_every_place(self):
        models = shipped_models()
        self.assertTrue({"openai", "anthropic", "gemini", "xai"} <= {vendor for vendor, _ in models}, models)
        self.assertTrue(set(_DEFAULTS.items()) <= models)

    def test_the_engines_copy_of_the_defaults_is_the_proxys(self):
        self.assertEqual(reference.request_agent_defaults(), json.loads((CONFIG / "request-agent-defaults.json").read_text()))

    def test_a_retired_and_an_unknown_model_are_found(self):
        day = datetime.date(2026, 12, 29)
        self.assertIn("is retired on", problem("openai", "gpt-4", day))
        self.assertIsNone(problem("openai", "gpt-4", datetime.date(2026, 10, 22)))
        self.assertIn("is retired on 2026-12-01", problem("gemini", "gemini-2.5-flash", day))
        self.assertIn("isn't in the catalog", problem("gemini", "gemini-1.5-pro", day))


if __name__ == "__main__":
    unittest.main()
