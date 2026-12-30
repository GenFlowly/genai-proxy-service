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
ENGINE = SERVER.parent / "genai-engine"
GRAFANA = SERVER.parent / "observability" / "grafana"
SOURCES = [*SERVER.glob("handlers/index_*.py"), *SERVER.glob("services/index_*.py"),
           *(LIBRARY / "core").rglob("*.py"), *(LIBRARY / "adapters").rglob("*.py"),
           ENGINE / "ports" / "cloud" / "rag.py", ENGINE / "engine" / "graph" / "nodes" / "retrieval.py",
           ENGINE / "hosts" / "cloud" / "routes" / "search.py"]
QUERY = re.compile(r'''filter metric = "(\w+)"(?: and `(\w+)` = "\w+")? \| stats (?:sum|avg|max)\(value\) as \w+(?:, max\(value\) as max)? '''
                   r'''by bin\(5m\) as time((?:, `\w+`)*) \| sort time asc''')
# Who runs what of ours counts, besides the library's core and adapters: the events, sweep, poll and embed Lambdas.
WORKERS = {"index-events", "index-sweep", "index-poll", "index-embed"}
PROMETHEUS = "efxh0fxauccg0b"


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
                found[f"{name}_total"] = found[f"{name}_duration_seconds"] = {"status", *(word.arg for word in call.keywords)}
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
        for stage, dashboard in self.dashboards():
            for target in (target for row in dashboard["panels"] for panel in row["panels"] for target in panel["targets"]):
                if target["queryMode"] == "Metrics":
                    # AWS's own, which cost nothing to write.
                    self.assertIn(target["namespace"], ("AWS/SQS", "AWS/Lambda"))
                    continue
                with self.subTest(target["expression"]):
                    metric, where, by = QUERY.fullmatch(target["expression"]).groups()
                    self.assertIn(metric, known)
                    self.assertEqual(target["statsGroups"], re.findall(r"\w+", by))
                    self.assertLessEqual({*target["statsGroups"], *([where] if where else [])}, known[metric])
                    asked.add(metric)
        self.assertGreater(len(asked), 15)

    def test_a_chart_reads_the_logs_of_the_lambdas_that_count_its_metric_and_no_others(self):
        script = self.script("generate_index_dashboards")
        for stage, dashboard in self.dashboards():
            for target in (target for row in dashboard["panels"] for panel in row["panels"] for target in panel["targets"]):
                if target["queryMode"] == "Metrics":
                    continue
                read = {re.fullmatch(f"/aws/lambda/encoding-service-{stage}-(.+)-lambda", group["name"])[1] for group in target["logGroups"]}
                with self.subTest(target["expression"], stage=stage):
                    self.assertLessEqual(read, WORKERS)
                    self.assertEqual({group["accountId"] for group in target["logGroups"]},
                                     {{"development": "571600870493", "production": "189979486945"}[stage]})
        handlers = {"index_events_total": "index_events_lambda", "index_events_dead_total": "index_events_lambda",
                    "index_worker_runs_total": "index_workers_lambda", "index_deletions_unattended_total": "index_workers_lambda",
                    "index_events_returned_total": "index_returns", "index_events_return_failed_total": "index_returns"}
        for metric, module in handlers.items():
            with self.subTest(metric):
                self.assertEqual({source.stem for source in SOURCES if f'"{metric}"' in source.read_text()}, {module})
                names = next(names for start, names in script.WRITERS.items() if metric.startswith(start))
                self.assertEqual("index-events" in names, module == "index_events_lambda")

    def test_nothing_reads_the_logs_by_itself(self):
        for _, dashboard in self.dashboards():
            self.assertEqual(dashboard["refresh"], "")
            self.assertTrue(all(row["collapsed"] for row in dashboard["panels"]))

    def test_no_dashboard_or_datasource_asks_for_a_paid_metric_of_ours(self):
        for path in GRAFANA.rglob("*.json"):
            with self.subTest(path.name):
                text = path.read_text()
                self.assertNotIn('\\"GenFlowly\\"', text)
                self.assertNotIn('"namespace": "GenFlowly', text)
                self.assertNotIn("customMetricsNamespaces", text)

    def test_every_dashboard_opens_on_the_prometheus_that_has_our_metrics(self):
        found = 0
        for path in GRAFANA.glob("*-*.json"):
            for variable in (json.loads(path.read_text()).get("templating") or {}).get("list", ()):
                if variable["name"] == "DS_PROM":
                    found += 1
                    self.assertEqual(variable["current"].get("value"), PROMETHEUS, path.name)
        self.assertEqual(found, 10)

    def test_every_chart_of_the_searches_asks_for_what_is_counted(self):
        known, asked = counted(), set()
        for stage in ("development", "production"):
            dashboard = json.loads((GRAFANA / f"index-search-{stage}.json").read_text())
            for query in (target["expr"] for panel in dashboard["panels"] for target in panel.get("targets", ())):
                with self.subTest(query):
                    self.assertIn(f'app="genai-retrieval-server-{stage}"', query)
                    labels = {*re.findall(r"(\w+)!?=", query), *re.findall(r"\w+", " ".join(re.findall(r"sum by \(([^)]*)\)", query)))}
                    for name in re.findall(r"(\w+)\{", query):
                        metric = name if name in known else re.sub("_(bucket|sum|count)$", "", name)
                        self.assertIn(metric, known)
                        self.assertLessEqual(labels - {"app", "le"}, known[metric])
                        asked.add(metric)
        self.assertGreater(len(asked), 9)

    def rules(self):
        return json.loads((GRAFANA / "alerts" / "alerts-production.json").read_text())

    def test_every_alert_rule_names_the_datasource_that_has_its_metrics(self):
        """Grafana's default Prometheus is empty: a rule on it never fires, and nothing says so."""
        cloudwatch = json.loads((GRAFANA / "datasources" / "lambdas-production.json").read_text())["uid"]
        for rule in self.rules():
            for query in rule["data"]:
                with self.subTest(rule["uid"], query=query["refId"]):
                    kind = "__expr__" if "type" in query["model"] else PROMETHEUS if "expr" in query["model"] else cloudwatch
                    self.assertEqual(query["datasourceUid"], kind)

    def test_the_deploy_takes_a_rules_datasource_as_it_is_written_and_ends_without_it(self):
        workflow = (SERVER.parent / ".github" / "workflows" / "prod-grafana-dashboards.yml").read_text()
        self.assertNotIn("isDefault", workflow)
        self.assertNotIn("DS_UID", workflow)
        check = workflow.index('if [[ "$code" != "200" ]]; then\n              echo "Datasource $uid of the alert rules')
        self.assertIn("exit 1", workflow[check:workflow.index("fi", check + 40)])
        self.assertLess(check, workflow.index("/api/v1/provisioning/alert-rules/"))

    def test_a_rule_that_reads_cloudwatch_is_evaluated_seldom(self):
        groups = json.loads((GRAFANA / "alerts" / "groups-production.json").read_text())
        rules = self.rules()
        self.assertEqual({rule["ruleGroup"] for rule in rules}, set(groups))
        for rule in rules:
            if any("queryMode" in query["model"] for query in rule["data"]):
                with self.subTest(rule["uid"]):
                    self.assertGreaterEqual(groups[rule["ruleGroup"]]["intervalSeconds"], 900)

    def test_the_rules_on_waiting_and_failed_items_are_quiet_while_there_is_no_database(self):
        rules = {rule["uid"]: {query["refId"]: query["model"] for query in rule["data"]} for rule in self.rules()}
        workers = (SERVER / "handlers" / "index_workers_lambda.py").read_text()
        self.assertIn('_ended(operation, "not_configured")', workers)
        for uid in ("index-events-stuck-prod", "index-events-failed-prod"):
            with self.subTest(uid):
                self.assertIn("&& $IDLE == 0", rules[uid]["C"]["expression"])
                self.assertIn("""strcontains(@message, '"not_configured"')""", rules[uid]["IDLE"]["expression"])
        engine = (ENGINE / "ports" / "cloud" / "rag.py").read_text()
        name = re.search(r"max\((\w+)\{", rules["search-database-unreachable-prod"]["A"]["expr"])[1]
        self.assertIn(f'DATABASE_UNREACHABLE = "{name}"', engine)

    def test_no_rule_asks_the_proxy_for_buckets_it_does_not_write(self):
        for rule in self.rules():
            for query in rule["data"]:
                self.assertNotIn("ktor_http_server_requests_seconds_bucket", query["model"].get("expr", ""), rule["uid"])

    def script(self, name):
        with mock.patch.object(sys, "path", [str(GRAFANA), *sys.path]), mock.patch.object(sys, "dont_write_bytecode", True):
            return importlib.import_module(name)

    def test_the_script_of_the_api_dashboards_finds_both_servers_and_never_empties_a_file(self):
        script = self.script("generate_api_dashboards")
        found = script.discovered()
        self.assertIn("/api/v1/search", found["proxy"])
        self.assertLessEqual({"/search", "/turns/generate-text", "/delete-customer-vectors"}, set(found["retrieval"]))
        gone = {"retrieval": {**script.SERVICES["retrieval"], "discover": lambda: []}}
        with mock.patch.dict(script.SERVICES, gone), mock.patch.object(Path, "write_text") as written:
            self.assertRaises(SystemExit, script.main)
        written.assert_not_called()

    def test_the_files_are_what_their_script_writes(self):
        script = self.script("generate_index_dashboards")
        for name in script.DASHBOARDS:
            for stage in script.DATASOURCES:
                with self.subTest(name, stage=stage):
                    self.assertEqual(script.dashboard(name, stage), json.loads((GRAFANA / f"{name}-{stage}.json").read_text()),
                                     "run observability/grafana/generate_index_dashboards.py")


if __name__ == "__main__":
    unittest.main()
