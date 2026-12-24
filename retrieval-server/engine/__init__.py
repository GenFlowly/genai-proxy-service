"""The engine: graph runtime, nodes, LLM factory, tools, streaming, activity.

This folder is a source root. Its modules keep their own top-level names
(`graph`, `graph_tools`, `activity`, `voice`, `streaming`, `runs`, `models`,
`content_logging`), so log lines, pickled step outputs, checkpoints and every
import stay what they were before the split. `import engine` puts the folder on
sys.path; `engine.<module>` names are refused so one module never loads twice.

The engine reaches the world only through `ports` and through the durability
binding modules a host puts on the path by name (`durable_runtime`,
`run_events`, `run_cleanup`, `coding_jobs`): hosts/cloud for Postgres and the
HTTP runner, hosts/mac/bind for SQLite and Electron.
"""
import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
__path__: list = []

if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
