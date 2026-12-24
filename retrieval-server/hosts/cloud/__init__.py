"""The cloud host: the FastAPI app as deployed, its routes, and the Postgres
durability binding (durable_runtime, run_events, run_cleanup, coding_jobs) plus
the MCP bridge for the HTTP runner.

This folder is a source root like engine/: its modules keep their top-level
names (`app`, `routes`, `durable_runtime`, ...). The Docker image copies both
roots flat into /app, so the deployed layout is the same as before the split.
`import hosts.cloud` puts both roots on sys.path for tests and local runs.
"""
import os
import sys

import engine  # noqa: F401

ROOT = os.path.dirname(os.path.abspath(__file__))
__path__: list = []

if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
