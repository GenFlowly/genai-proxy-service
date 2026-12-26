"""POST /purge-vectors answered 200 "deleted" while deleting nothing from the
shared collections or a platform cluster. Nothing called it (account and
conversation erasure go through the retrieval server's
/delete-customer-vectors), so the handler is gone rather than kept as a
false erasure signal."""
import importlib
import os
import unittest

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")


class PurgeRouteRemovedTest(unittest.TestCase):

    def test_the_purge_handler_is_gone(self):
        with self.assertRaises(ModuleNotFoundError):
            importlib.import_module("handlers.purge_vectors_lambda")


if __name__ == "__main__":
    unittest.main()
