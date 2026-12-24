"""Cloud-only libraries, imported on first use.

`boto3` behaves like the module; `Key` and `Attr` like the condition builders
in boto3.dynamodb.conditions; `s3_errors()` is the tuple of exceptions an S3
read raises. Nothing here imports boto3, botocore or pymilvus until it is used.
"""
import importlib


class _LazyModule:
    def __init__(self, name: str):
        self._name = name

    def __getattr__(self, attr):
        return getattr(importlib.import_module(self._name), attr)

    def __repr__(self) -> str:
        return f"<lazy module {self._name}>"


boto3 = _LazyModule("boto3")


def Key(name: str):
    from boto3.dynamodb.conditions import Key as key
    return key(name)


def Attr(name: str):
    from boto3.dynamodb.conditions import Attr as attr
    return attr(name)


_CLOUD_ONLY = frozenset({"boto3", "botocore", "s3transfer", "pymilvus", "psycopg_pool"})


def cloud_module(name: str, feature: str):
    """A module of the cloud path, or ports.NotWired when this tree leaves out
    the libraries it needs, instead of a bare ModuleNotFoundError."""
    try:
        return importlib.import_module(name)
    except ModuleNotFoundError as e:
        if (e.name or "").split(".")[0] in _CLOUD_ONLY:
            from ports import NotWired

            raise NotWired(feature) from None
        raise


def s3_errors() -> tuple:
    import urllib3
    from botocore.exceptions import BotoCoreError, ClientError
    return ClientError, BotoCoreError, urllib3.exceptions.HTTPError
