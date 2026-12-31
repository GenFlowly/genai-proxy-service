#!/usr/bin/env python3
"""Write the "Unified RAG write path" and "Unified RAG search" dashboards, one of each per environment.

The first charts what the index Lambdas count themselves (encoding-server/development.md
has the metrics), their queue and the Lambdas. What they count are log lines, which CloudWatch
Logs Insights adds up: it costs by what it reads, so a query names only the logs of the
Lambdas that write its metric, and nothing refreshes by itself. The second charts the
engine's searches.
encoding-server's tests hold every charted metric and label against the code that counts it.

Usage: python3 generate_index_dashboards.py
"""
import json
from pathlib import Path

import apply_color_scheme

HERE = Path(__file__).parent
DATASOURCES = {"development": "afxh14dyp3ldsd", "production": "bfxh1tvnrnu9sf"}
LAMBDAS = ("index-events", "index-sweep", "index-poll", "index-embed", "index-status", "index-schema", "index-heartbeat")
QUEUES = ("index-events", "index-events-dlq")
PERIOD = 300
PANEL_W, PANEL_H = 12, 8

# Who writes a metric, by how its name begins; the first that fits. The rest is the library's, which these four run.
WRITERS = {
    "index_events_return": ("index-sweep",),
    "index_events_": ("index-events",),
    "index_worker_": ("index-sweep", "index-poll", "index-embed"),
    "index_deletions_": ("index-sweep",),
    "": ("index-events", "index-sweep", "index-poll", "index-embed"),
}


def log_groups(env, names):
    source = json.loads((HERE / "datasources" / f"lambdas-{env}.json").read_text())["jsonData"]
    account = source["assumeRoleArn"].split(":")[4]
    groups = [f"/aws/lambda/encoding-service-{env}-{name}-lambda" for name in names]
    return [{"arn": f"arn:aws:logs:{source['defaultRegion']}:{account}:log-group:{group}:*", "name": group, "accountId": account}
            for group in groups]


def logged(env, metric, *by, stats=("sum",), where=None, label="total"):
    """One of the Lambdas' own metrics, a series for each combination of the labels in `by` and each of `stats`.

    `label` names the one series of a sum without `by`."""
    condition = f' and `{where[0]}` = "{where[1]}"' if where else ""
    shown = ", ".join(f"{stat}(value) as {label if stats == ('sum',) else stat}" for stat in stats)
    groups = "".join(f", `{name}`" for name in by)
    return {
        "queryMode": "Logs", "queryLanguage": "CWLI", "region": "default",
        "logGroups": log_groups(env, next(names for start, names in WRITERS.items() if metric.startswith(start))),
        "expression": f'filter metric = "{metric}"{condition} | stats {shown} by bin({PERIOD // 60}m) as time{groups} | sort time asc',
        "statsGroups": list(by),
    }


def aws(namespace, metric, dimension, names, stat, label=""):
    """A metric that AWS writes about each of `names`."""
    return {
        "queryMode": "Metrics", "metricQueryType": 0, "metricEditorMode": 0, "namespace": namespace,
        "metricName": metric, "statistic": stat, "dimensions": {dimension: list(names)}, "matchExact": True,
        "region": "default", "period": str(PERIOD), "expression": "",
        "label": f"{label} ${{PROP('Dim.{dimension}')}}".strip(), "alias": "",
    }


def rows(env):
    prefix = f"encoding-service-{env}-"
    lambdas = [f"{prefix}{name}-lambda" for name in LAMBDAS]
    queues = [f"{prefix}{name}" for name in QUEUES]
    return {
        "Events": [
            ("Events by result", "Events the indexer took from its queue. A failed one is tried again.", None,
             [logged(env, "index_events_total", "operation", "result")]),
            ("Failed events by code", "Every try that failed.", None,
             [logged(env, "index_events_total", "operation", "code", where=("result", "failed"))]),
            ("Events that failed for good", "They are in the dead letter queue. The source says whether the cause is ours or the customer's.", None,
             [logged(env, "index_events_dead_total", "operation", "code", "source")]),
            ("Events that returned", "Dead letters the sweep sent to the queue again. After two weeks one stays where it is.", None,
             [logged(env, "index_events_returned_total", label="returned"),
              logged(env, "index_events_return_failed_total", label="could_not_look")]),
            ("Messages waiting", "In the queue, and in the dead letter queue.", None,
             [aws("AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", queues, "Maximum")]),
            ("Age of the oldest message", "Second passes of a deletion wait 15 minutes, and the pages of a reindex up to an hour.", "s",
             [aws("AWS/SQS", "ApproximateAgeOfOldestMessage", "QueueName", queues[:1], "Maximum")]),
            ("Duration of a delivery (avg / max)", "One run of the indexer.", "ms",
             [aws("AWS/Lambda", "Duration", "FunctionName", lambdas[:1], "Average", "avg"),
              aws("AWS/Lambda", "Duration", "FunctionName", lambdas[:1], "Maximum", "max")]),
        ],
        "Lambdas": [
            ("Runs of the workers by result", "Done: got through all there was. Stopped: at its deadline, the next run goes on. not_configured: there is no Postgres yet.", None,
             [logged(env, "index_worker_runs_total", "operation", "result")]),
            ("Failed runs by code", "Runs that ended before their work.", None,
             [logged(env, "index_worker_runs_total", "operation", "code", where=("result", "failed"))]),
            ("Errors and throttles", "As Lambda counts them, a run that is killed at its time limit too.", None,
             [aws("AWS/Lambda", "Errors", "FunctionName", lambdas, "Sum", "errors"),
              aws("AWS/Lambda", "Throttles", "FunctionName", lambdas, "Sum", "throttles")]),
            ("Duration (max)", "The longest run.", "ms",
             [aws("AWS/Lambda", "Duration", "FunctionName", lambdas, "Maximum")]),
        ],
        "Items that wait": [
            ("Items waiting", "Items without their vectors, by how they get them and how far they are, as the last worker saw them.", None,
             [logged(env, "rag_pending_items", "mode", "state", stats=("max",))]),
            ("Items given up", "Tried too often. A new save or a reindex tries them again.", None,
             [logged(env, "rag_items_parked_total", "kind", "code")]),
            ("Items sent back to wait", "A vendor's answer did not have them.", None,
             [logged(env, "rag_items_released_total", "vendor", "code")]),
            ("Customers on hold for long", "What the customer has to repair, such as a key that is refused. Counted when a wait has become long, and now and then while it goes on.", None,
             [logged(env, "index_long_holds_total", "code")]),
            ("Settings or keys that cannot be read", "By each run, for each customer it was about to serve. Their items wait. Source `customer`: what is stored for one customer can never be read.", None,
             [logged(env, "index_settings_unreadable_total", "source", "code")]),
            ("Items that may not be embedded", "The customer's settings or our own say no. Their words are written all the same.", None,
             [logged(env, "rag_embed_not_allowed_total", "kind")]),
        ],
        "Embeddings": [
            ("Requests to vendors", "Without batch jobs.", None,
             [logged(env, "rag_embed_requests_total", "vendor", "model")]),
            ("Time of a request (avg / max)", "Without batch jobs.", "s",
             [logged(env, "rag_embed_latency_seconds", "vendor", stats=("avg", "max"))]),
            ("Tokens", "With those of batch jobs.", None,
             [logged(env, "rag_embed_tokens_total", "vendor", "model")]),
            ("Embeddings without a price", "Their usage is recorded without a cost: the model has no price in the table.", None,
             [logged(env, "index_usage_unpriced_total", "vendor", "model")]),
            ("Batch jobs", "How they began and ended.", None,
             [logged(env, "rag_batch_jobs_total", "vendor", "state")]),
            ("Age of a batch job when its results came (avg / max)", "From sending it.", "s",
             [logged(env, "rag_batch_job_age_seconds", "vendor", stats=("avg", "max"))]),
        ],
        "Index": [
            ("Chunks written", "Words go to Postgres, vectors to the customer's vector database or ours.", None,
             [logged(env, "rag_chunks_written_total", "store", "kind")]),
            ("Chunks deleted", "With those of a customer's deletion.", None,
             [logged(env, "rag_chunks_deleted_total", "store")]),
            ("From the save to the words (avg / max)", "How long an item cannot be found by its words.", "s",
             [logged(env, "rag_text_index_lag_seconds", "kind", stats=("avg", "max"))]),
            ("From the words to the vectors (max)", "How long an item cannot be found by its meaning. By batch job that is hours.", "s",
             [logged(env, "rag_vector_index_lag_seconds", "mode", "kind", stats=("max",))]),
            ("Errors by adapter and operation", "What a store, a vendor or the pipeline refused. Most are tried again.", None,
             [logged(env, "rag_adapter_errors_total", "adapter", "operation")]),
            ("Errors by code", "The same errors.", None,
             [logged(env, "rag_adapter_errors_total", "adapter", "code")]),
            ("Collections that do not fit", "A collection in the vector database was made with other settings than the index needs.", None,
             [logged(env, "rag_collection_param_mismatch_total", "kind", "code")]),
            ("Batch jobs left after a deletion", "No stored key can delete them at the vendor.", None,
             [logged(env, "index_vendor_jobs_left_total", "code")]),
            ("Deletions that nobody sends again", "Open deletions of customers that the proxy has not sent for two days, as each sweep counts them.", None,
             [logged(env, "index_deletions_unattended_total", stats=("max",))]),
        ],
    }


def engine(env, expression, legend=""):
    """A PromQL query; `{$` stands for the selector of the stage's engine."""
    return {"expr": expression.replace("{$", "{" + f'app="genai-retrieval-server-{env}"'), "legendFormat": legend}


def share(env, metric, *by, more=""):
    """What the engine counted between two points, a series for each combination of the labels in `by`."""
    return engine(env, f"sum by ({', '.join(by)}) (increase({metric}{{$" + more + "}[$__rate_interval]))",
                  " ".join(f"{{{{{name}}}}}" for name in by))


def percentiles(env, metric, by=None, more=""):
    groups = f"le, {by}" if by else "le"
    return [engine(env, f"histogram_quantile({q}, sum by ({groups}) (rate({metric}_bucket{{$" + more + "}[$__rate_interval])))",
                   f"{{{{{by}}}}} p{round(q * 100)}" if by else f"p{round(q * 100)}") for q in (0.5, 0.95)]


def search_rows(env):
    return {
        "Searches": [
            ("Searches by use and way", "keyword_only: by words alone, since the person has no key or vector database, or theirs gave no answer.", None,
             [share(env, "rag_search_requests_total", "policy", "mode")]),
            ("Searches and lookups by result", "A search that fails is an error to the person, never an empty list.", None,
             [share(env, "vector_retrieval_total", "source", "status")]),
            ("Time of a search", "From the question to the list, with the question's own embedding.", "s",
             percentiles(env, "rag_search_latency_seconds", more=', leg="total"')),
            ("Time of each half", "By words: Postgres. By meaning: the person's vendor and vector database.", "s",
             percentiles(env, "rag_search_latency_seconds", "leg", ', leg!="total"')),
        ],
        "Results": [
            ("Hits of each half (average)", "Before they are put together.", None,
             [engine(env, "sum by (leg) (increase(rag_leg_hits_sum{$}[$__rate_interval])) / sum by (leg) (increase(rag_leg_hits_count{$}[$__rate_interval]))", "{{leg}}")]),
            ("Results of a search (average)", "Put together, before what the reader may not open is left out.", None,
             [engine(env, "sum(increase(rag_fused_results_sum{$}[$__rate_interval])) / sum(increase(rag_fused_results_count{$}[$__rate_interval]))", "results")]),
            ("Models left out", "Vectors of an earlier model that a search could not use.", None,
             [share(env, "rag_search_models_skipped_total", "model", "code")]),
            ("Hits dropped", "Too far from the question, or with too few of its words.", None,
             [engine(env, "sum(increase(rag_vector_floor_dropped_total{$}[$__rate_interval]))", "too far"),
              engine(env, "sum(increase(rag_min_terms_dropped_total{$}[$__rate_interval]))", "too few words")]),
        ],
        "Trouble": [
            ("The index cannot be searched", "Counted while the engine has no index to search, by code (encoding-server/postgres/README.md, \"Is it on?\").", None,
             [share(env, "rag_not_ready_total", "code")]),
            ("Settings or keys that cannot be read", "The search of that person is by words alone, or fails.", None,
             [share(env, "rag_target_unreadable_total", "policy", "code")]),
            ("Errors by adapter and operation", "What Postgres, a vector database or a vendor refused.", None,
             [share(env, "rag_adapter_errors_total", "adapter", "operation")]),
            ("Errors by code", "The same errors.", None,
             [share(env, "rag_adapter_errors_total", "adapter", "code")]),
        ],
    }


def panel(env, title, description, unit, targets, x, y):
    prometheus = "expr" in targets[0]
    datasource = {"type": "prometheus", "uid": "${DS_PROM}"} if prometheus else {"type": "cloudwatch", "uid": DATASOURCES[env]}
    defaults = {"custom": {"drawStyle": "line", "lineWidth": 1, "pointSize": 5, "showPoints": "always"}}
    if unit:
        defaults = {"custom": {"lineWidth": 2, "fillOpacity": 8, "showPoints": "auto"}, "unit": unit}
    return {
        "type": "timeseries", "title": title, "description": description if prometheus else f"{description} {PERIOD // 60}-minute buckets.",
        "datasource": datasource,
        "gridPos": {"x": x, "y": y, "w": PANEL_W, "h": PANEL_H},
        "fieldConfig": {"defaults": defaults, "overrides": []},
        "options": {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}},
        "targets": [{"refId": chr(ord("A") + i), **({} if prometheus else {"id": f"q{i}"}), "datasource": datasource, **target}
                    for i, target in enumerate(targets)],
    }


def dashboard(name, env):
    name_of, charted, variables = DASHBOARDS[name]
    panels, y = [], 0
    for title, charts in charted(env).items():
        row = {"type": "row", "title": title, "collapsed": name == "index-write-path", "gridPos": {"x": 0, "y": y, "w": 24, "h": 1}, "panels": []}
        for i, chart in enumerate(charts):
            row["panels"].append(panel(env, *chart, x=i % 2 * PANEL_W, y=y + 1 + i // 2 * PANEL_H))
        panels += [row] if row["collapsed"] else [row, *row.pop("panels")]
        y += 1 + (len(charts) + 1) // 2 * PANEL_H
    dash = {
        "uid": f"{name}-{env}",
        "title": f"{name_of} ({env.capitalize()})",
        "tags": ["genflowly", "observability", env],
        "timezone": "browser",
        "schemaVersion": 39,
        "refresh": "" if name == "index-write-path" else "1m",
        "time": {"from": "now-24h", "to": "now"},
        "panels": panels,
        "templating": {"list": variables},
    }
    apply_color_scheme.apply_to_dashboard(dash, json.loads((HERE / "color-scheme.json").read_text()))
    return dash


PROMETHEUS = {"name": "DS_PROM", "label": "Prometheus datasource", "type": "datasource", "query": "prometheus", "current": {"text": "BackendServices", "value": "efxh0fxauccg0b"}, "hide": 0}
DASHBOARDS = {
    "index-write-path": ("Unified RAG write path", rows, []),
    "index-search": ("Unified RAG search", search_rows, [PROMETHEUS]),
}


def main():
    for name in DASHBOARDS:
        for env in DATASOURCES:
            path = HERE / f"{name}-{env}.json"
            path.write_text(json.dumps(dashboard(name, env), indent=2) + "\n")
            print(f"{path.name}: written")


if __name__ == "__main__":
    main()
