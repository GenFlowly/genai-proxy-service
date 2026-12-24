"""Test package marker so `python -m unittest discover -s tests -t .` works.

The suite runs against the cloud host: importing it puts engine/ and
hosts/cloud/ on sys.path.
"""
import os

# The suite prices from litellm's bundled map, like the server (price_map.py).
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import hosts.cloud  # noqa: E402,F401
