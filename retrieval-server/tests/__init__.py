"""Test package marker so `python -m unittest discover -s tests -t .` works.

The suite runs against the cloud host: importing it puts engine/ and
hosts/cloud/ on sys.path.
"""
import hosts.cloud  # noqa: F401
