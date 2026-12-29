"""
Every model the product ships by name (the request agents' defaults, each
vendor's default and low-cost model, the agent templates) is one its vendor
still serves by the catalog of the pinned litellm: listed there, and before
its retirement date. A retired one fails every run that isn't told another.
"""
import datetime
import json
import re
import unittest
from pathlib import Path

import price_map  # noqa: F401  (the bundled catalog, before litellm is imported)
import litellm

CONFIG = Path(__file__).resolve().parents[2] / "genai-proxy-server" / "src" / "main" / "resources" / "config"
CATALOG_VENDORS = {"claude": "anthropic"}


def shipped_models() -> set[tuple[str, str]]:
    """(vendor, model) of every model the proxy's config names."""
    defaults = json.loads((CONFIG / "request-agent-defaults.json").read_text())
    named = {*defaults["vendorDefaultModels"].items(), *defaults["vendorLowCostModels"].items()}
    named |= {(p["aiVendor"], p["model"]) for p in (d.get("modelPreference") for d in defaults["defaults"]) if p}
    for template in sorted((CONFIG / "agent-templates").glob("*.yaml")):
        text = template.read_text()
        named |= set(re.findall(r"vendor:\s*([\w-]+),?\s+model(?:_override)?:\s*([\w.:/-]+)", text))
    return {(CATALOG_VENDORS.get(vendor.lower(), vendor.lower()), model) for vendor, model in named}


def problem(vendor: str, model: str, today: datetime.date) -> str | None:
    """Why `model` can't be shipped on `today`; None when it can."""
    entry = next((e for e in (litellm.model_cost.get(f"{vendor}/{model}"), litellm.model_cost.get(model)) if e), None)
    if entry is None:
        return f"{vendor}/{model} isn't in the catalog"
    retired = entry.get("deprecation_date")
    if retired and datetime.date.fromisoformat(retired) <= today:
        return f"{vendor}/{model} was retired on {retired}"
    return None


class ShippedModelsTest(unittest.TestCase):
    def test_every_shipped_model_is_still_served(self):
        today = datetime.datetime.now(datetime.timezone.utc).date()
        self.assertEqual([p for p in (problem(v, m, today) for v, m in sorted(shipped_models())) if p], [],
                         f"name a current model in {CONFIG}")

    def test_the_names_are_read_from_the_defaults_and_the_templates(self):
        models = shipped_models()
        self.assertTrue({"openai", "anthropic", "gemini", "xai"} <= {vendor for vendor, _ in models}, models)

    def test_a_retired_and_an_unknown_model_are_found(self):
        self.assertIn("was retired", problem("openai", "gpt-4", datetime.date(2026, 12, 29)))
        self.assertIsNone(problem("openai", "gpt-4", datetime.date(2026, 10, 22)))
        self.assertIn("isn't in the catalog", problem("openai", "gpt-0", datetime.date(2026, 12, 29)))


if __name__ == "__main__":
    unittest.main()
