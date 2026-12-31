"""An instruction and a part under one id in the shared instructions collections: the row alone tells them apart,
and a deletion of the one leaves the other."""
import unittest
from unittest.mock import patch

from encoding_library.utils.vector_db import TenantGuardedClient
from ports.cloud import vectors as cloud_vectors
from routes import vector_deletions as deletions
from tests.fake_zilliz import FakeMilvus
from tests.service_auth_support import signed_call

ME, THEM = "CU1", "CU2"
SHARED, EARLIER = "instructions_voyage_4_large", "parts_voyage_4_large"
ITEM = "X-1"


def _row(row_id, customer, **more):
    return {"id": row_id, "customer_id": customer, "vector": [1.0, 0.0], **more}


class DeleteTest(unittest.TestCase):
    def setUp(self):
        rows = {customer: [_row("i", customer, instruction_key=ITEM), _row("p", customer, instruction_key="", part_key=ITEM)]
                for customer in (ME, THEM)}
        self.client = FakeMilvus()
        for name, held in ((SHARED, rows[ME] + rows[THEM]), (EARLIER, [_row("e", ME, part_key=ITEM), _row("e", THEM, part_key=ITEM)])):
            self.client.collections[name] = {"description": "", "rows": {(row["customer_id"], row["id"]): row for row in held}, "fields": []}

    def left(self) -> list[tuple]:
        return sorted(key for held in self.client.collections.values() for key in held["rows"])

    def run_route(self, route, body, client=None):
        with patch.object(deletions, "get_milvus_clients_for_delete", return_value=[client or self.client]):
            return signed_call(route, body)

    THEIRS = [(THEM, "e"), (THEM, "i"), (THEM, "p")]

    def test_a_deleted_part_goes_wherever_it_is_and_nothing_else_does(self):
        guarded = TenantGuardedClient(self.client, ME, "SAKcluster000001")
        result = self.run_route(deletions.delete_part_vectors, deletions.DeletePartVectorsRequest(customer_id=ME, part_key=ITEM), guarded)
        self.assertEqual(result["deleted"], {SHARED: 1, EARLIER: 1})
        self.assertEqual(self.left(), [(ME, "i"), *self.THEIRS])

    def test_a_deleted_instruction_leaves_every_part(self):
        result = self.run_route(deletions.delete_instruction_vectors, deletions.DeleteInstructionVectorsRequest(customer_id=ME, instruction_key=ITEM))
        self.assertEqual(result["deleted"], {SHARED: 1})
        self.assertEqual(self.left(), [(ME, "e"), (ME, "p"), *self.THEIRS])

    def test_one_kind_of_an_account_goes_without_the_other(self):
        for data_type, left in (("instructions", [(ME, "e"), (ME, "p")]), ("parts", [(ME, "i")]), (None, [])):
            with self.subTest(data_type=data_type):
                self.setUp()
                self.run_route(deletions.delete_customer_vectors, deletions.DeleteCustomerVectorsRequest(customer_id=ME, data_type=data_type))
                self.assertEqual(self.left(), [*left, *self.THEIRS])

    def test_which_collections_can_hold_a_type(self):
        self.assertEqual(cloud_vectors.data_types_in("instructions"), ("instructions", "parts"))
        self.assertEqual((cloud_vectors.data_types_in("memory"), cloud_vectors.data_types_in(None)), (("memory",), ()))


if __name__ == "__main__":
    unittest.main()
