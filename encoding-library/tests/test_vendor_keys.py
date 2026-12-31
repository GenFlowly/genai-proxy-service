import base64
import unittest
from unittest import mock

import pytest

from encoding_library.utils import secrets_cache, vendor_keys


@pytest.fixture(autouse=True)
def empty_secrets_cache():
    secrets_cache.cache.clear()
    yield
    secrets_cache.cache.clear()


class FakeTable:
    def __init__(self, items):
        self.items = items
        self.requested_keys = []

    def get_item(self, Key):
        self.requested_keys.append(Key)
        item = self.items.get((Key["customerId"], Key["aiVendor"]))
        return {"Item": item} if item else {}


class FakeDynamo:
    def __init__(self, table):
        self.table = table

    def Table(self, name):
        return self.table


class FakeKMS:
    contexts = []

    def decrypt(self, CiphertextBlob, EncryptionContext=None):
        # A customer key is read under its row's context (UA-510).
        FakeKMS.contexts.append(EncryptionContext)
        return {"Plaintext": b"decrypted:" + CiphertextBlob}


def _install(monkeypatch, items):
    table = FakeTable(items)
    monkeypatch.setattr(vendor_keys, "_clients", lambda: (FakeDynamo(table), FakeKMS()))
    return table


def _encrypted(value: str) -> str:
    return base64.b64encode(value.encode()).decode()


def test_embedding_key_store_failure_still_propagates(monkeypatch):
    def broken():
        raise RuntimeError("dynamo unreachable")

    monkeypatch.setattr(vendor_keys, "_clients", broken)
    with pytest.raises(RuntimeError):
        vendor_keys.get_customer_embedding_key("CU1", "voyage")


def test_embedding_key_vendor_mapping(monkeypatch):
    table = _install(
        monkeypatch, {("CU1", "VOYAGE"): {"apiKey": _encrypted("pa-raw")}}
    )
    assert vendor_keys.get_customer_embedding_key("CU1", "voyage") == "decrypted:pa-raw"
    assert table.requested_keys == [{"customerId": "CU1", "aiVendor": "VOYAGE"}]
    assert vendor_keys.get_customer_embedding_key("CU1", "sentence-transformer") is None


class HeldKeyTest(unittest.TestCase):
    """The key of an account being deleted (the proxy's AccountDeletionService marks it)."""

    def setUp(self):
        secrets_cache.cache.clear()
        table = FakeTable({
            ("CU1", "VOYAGE"): {"apiKey": _encrypted("raw"), vendor_keys.HELD_FOR_DELETION: True},
            ("CU2", "VOYAGE"): {"apiKey": _encrypted("raw")},
        })
        patch = mock.patch.object(vendor_keys, "_clients", lambda: (FakeDynamo(table), FakeKMS()))
        patch.start()
        self.addCleanup(patch.stop)

    def test_it_is_none_to_whatever_embeds(self):
        self.assertIsNone(vendor_keys.get_customer_embedding_key("CU1", "voyage"))
        self.assertEqual("decrypted:raw", vendor_keys.get_customer_embedding_key("CU2", "voyage"))

    def test_the_deletion_gets_it(self):
        self.assertEqual("decrypted:raw", vendor_keys.get_customer_embedding_key("CU1", "voyage", for_deletion=True))
