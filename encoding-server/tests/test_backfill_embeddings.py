"""scripts/backfill_instruction_embeddings.py: the latest version of each
instruction or part the index lacks, sent as a keys-only pipeline message."""
import unittest

from boto3.dynamodb.types import TypeSerializer

from scripts import backfill_instruction_embeddings as backfill


class FakeDynamo:
    def __init__(self, pages):
        self.pages = pages
        self.scans = []

    def scan(self, **kwargs):
        self.scans.append(kwargs)
        index = len(self.scans) - 1
        page = {"Items": [{k: TypeSerializer().serialize(v) for k, v in row.items()} for row in self.pages[index]]}
        if index + 1 < len(self.pages):
            page["LastEvaluatedKey"] = {"partId": {"S": "next"}}
        return page


class BackfillPartsTest(unittest.TestCase):
    kind = backfill.KINDS["parts"]

    def test_the_latest_version_of_each_part_across_pages(self):
        dynamo = FakeDynamo([
            [{"partId": "PRT-1", "version": 1, "creator": "CU1", "text": "one"}],
            [{"partId": "PRT-1", "version": 2, "creator": "CU1", "text": "two"},
             {"partId": "PRT-2", "version": 1, "creator": "CU2", "text": "other"}],
        ])

        latest = backfill.scan_latest(dynamo, "Parts", self.kind.id_attribute)

        self.assertEqual({k: v["text"] for k, v in latest.items()}, {"PRT-1": "two", "PRT-2": "other"})
        self.assertEqual(dynamo.scans[0]["TableName"], "Parts")
        self.assertIn("ExclusiveStartKey", dynamo.scans[1])

    def test_messages_carry_the_parts_keys_only_and_skip_what_needs_nothing(self):
        latest = {
            "PRT-1": {"partId": "PRT-1", "version": 2, "creator": "CU1", "name": "Citations", "text": "Cite",
                      "createdAt": "t2"},
            "PRT-2": {"partId": "PRT-2", "version": 1, "creator": "CU1", "text": "x", "is_synced_with_milvus": True},
            "PRT-3": {"partId": "PRT-3", "version": 1, "text": "x"},
            "PRT-4": {"partId": "PRT-4", "version": 1, "creator": "CU1", "text": ""},
        }

        messages, skipped = backfill.pending_messages(self.kind, latest)

        self.assertEqual(messages, [("PRT-1", {
            "data_type": "PART", "customer_id": "CU1", "client": "backfill",
            "raw_data": {"part_id": "PRT-1", "version": 2, "created_at": "t2"},
            "model_type": backfill.MODEL_TYPE, "model_name": backfill.MODEL_NAME,
        })])
        self.assertEqual(skipped, {"creator": 1, "synced": 1, "empty": 1})

    def test_instructions_read_their_own_table_and_text(self):
        kind = backfill.KINDS["instructions"]
        messages, _ = backfill.pending_messages(kind, {"INS-1": {
            "instructionId": "INS-1", "version": 3, "creator": "CU1", "instructions": "Be kind"}})
        self.assertEqual((kind.table, messages[0][1]["data_type"], messages[0][1]["raw_data"]["instruction_id"]),
                         ("Instructions", "INSTRUCTION", "INS-1"))


if __name__ == "__main__":
    unittest.main()
