"""Test package marker so `python -m unittest discover -s tests -t .` works.

The suite runs against the cloud host: importing it puts engine/ and
hosts/cloud/ on sys.path.
"""
import os
import pathlib
import sys

# The suite prices from litellm's bundled map, like the server (price_map.py).
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tools" / "testing"))
import offline  # noqa: E402,F401  first: what is imported after it may make a client
import hosts.cloud  # noqa: E402,F401
