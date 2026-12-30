"""The level the Lambdas log at: warnings only in production, the full INFO
narrative in development (genai-proxy-server/development.md, "Logging policy").
APP_ENV is set on every Lambda by the CDK stacks; unset, as in a local run,
means development. No line holds text a person wrote.
"""
import logging
import os


def default_log_level() -> int:
    """An explicit LOG_LEVEL overrides the stage's own."""
    stage = (os.getenv("APP_ENV") or os.getenv("STAGE") or "development").strip().lower()
    name = (os.getenv("LOG_LEVEL") or ("WARNING" if stage == "production" else "INFO")).strip().upper()
    return getattr(logging, name, logging.INFO)
