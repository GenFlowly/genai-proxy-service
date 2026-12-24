"""Test package marker so `python -m unittest discover -s tests -t .` works."""
import os

# The suite prices from litellm's bundled map, like the server (price_map.py).
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
