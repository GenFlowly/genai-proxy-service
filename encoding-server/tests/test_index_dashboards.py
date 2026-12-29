"""The dashboards of the write path (observability/grafana) chart what the code counts."""
import ast
import importlib
import json
import re
import sys
import unittest
from pathlib import Path
from unittest import mock

SERVER = Path(__file__).resolve().parent.parent
LIBRARY = SERVER.parent / "encoding-library" / "src" / "encoding_library"
GRAFANA = SERVER.parent / "observability" / "grafana"
SOURCES = [*SERVER.glob("handlers/index_*.py"), *SERVER.glob("services/index_*.py"),
           *(LIBRARY / "core").rglob("*.py"), *(LIBRARY / "adapters").rglob("*.py")]
QUERY = re.compile(r"""SELECT (?:SUM|MAX|AVG)\("(\w+)"\) FROM "GenFlowly"(?: WHERE "(\w+)" = '\w+')?(?: GROUP BY (.+))?""")


def counted() -> dict[str, set]:
    """What the code counts or observes, with the labels of the calls that name them."""
    from encoding_library.core import metrics

    found: dict[str, set] = {}
    for source in SOURCES:
        for call in ast.walk(ast.parse(source.read_text())):
            if not isinstance(call, ast.Call) or not call.args:
                continue
            does, first = getattr(call.func, "attr", getattr(call.func, "id", None)), call.args[0]
            name = first.value if isinstance(first, ast.Constant) else getattr(metrics, getattr(first, "attr", ""), None)
            if does == "track":
                found[f"{name}_total"] = found[f"{name}_duration_seconds"] = {"status"}
            elif does in ("count", "observe", "timed") and isinstance(name, str):
                labels = found.setdefault(name, set())
                for keyword in call.keywords:
                    if keyword.arg:
                        labels.add(keyword.arg)
                    elif isinstance(keyword.value, ast.IfExp):
                        labels.update(key.value for key in keyword.value.body.keys)
                    else:
                        labels.update(VENDOR_LABELS)
    return found


# `labels` of adapters/_hosted.py and adapters/onnx_vendor.py.
VENDOR_LABELS = ("vendor", "model")


class IndexDashboardsTest(unittest.TestCase):
    def dashboards(self):
        for stage in ("development", "production"):
            yield stage, json.loads((GRAFANA / f"index-write-path-{stage}.json").read_text())

    def test_every_chart_asks_for_what_is_counted(self):
        known, asked = counted(), set()
        for _, dashboard in self.dashboards():
            for target in (target for row in dashboard["panels"] for panel in row["panels"] for target in panel["targets"]):
                if target["namespace"] != "GenFlowly":
                    continue
                with self.subTest(target["sqlExpression"]):
                    metric, where, by = QUERY.fullmatch(target["sqlExpression"]).groups()
                    self.assertIn(metric, known)
                    self.assertLessEqual({*re.findall(r"\w+", by or ""), *([where] if where else [])}, known[metric])
                    asked.add(metric)
        self.assertGreater(len(asked), 15)

    def test_the_files_are_what_their_script_writes(self):
        with mock.patch.object(sys, "path", [str(GRAFANA), *sys.path]), mock.patch.object(sys, "dont_write_bytecode", True):
            script = importlib.import_module("generate_index_dashboards")
        for stage, dashboard in self.dashboards():
            self.assertEqual(script.dashboard(stage), dashboard, "run observability/grafana/generate_index_dashboards.py")


if __name__ == "__main__":
    unittest.main()
