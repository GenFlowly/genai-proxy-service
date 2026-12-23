"""PART through the pipeline: /encode-parts queues the part's keys only,
parse-and-chunk plans from the Parts row, and the store step reloads the
text, creates parts_{model} on its first write, replaces the part's earlier
versions' chunks and stamps the indexed (partId, version) row."""
import json
import os
import re
import unittest
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from botocore.exceptions import ClientError  # noqa: E402
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState  # noqa: E402
from encoding_library.processors.instruction_processor import InstructionProcessor  # noqa: E402
from encoding_library.processors.part_processor import PartProcessor  # noqa: E402
from encoding_library.utils.vector_db import customer_filter  # noqa: E402

from handlers import create_and_store_lambda, ingest_notes_lambda, parse_and_chunk_lambda  # noqa: E402
from handlers import keyed_items, store_embeddings_lambda  # noqa: E402
from services import content_source  # noqa: E402
from tests.test_content_source import FakeTables  # noqa: E402

PART_TEXT = "Cite every claim with a source the reader can open"


def word_chunks(text, encoder, chunking_type=None, chunking_technique=None, chunk_size=None, chunk_overlap=None):
    return text.split()


class FakeMilvus:
    """One collection's rows, with the delete filters the store step sends:
    a batch's own ids, and a keyed item's chunks (of earlier versions)."""

    _IDS = re.compile(r'^customer_id == "(?P<cid>[^"]+)" and \(id in \[(?P<ids>.*)\]\)$')
    _KEYED = re.compile(
        r'^customer_id == "(?P<cid>[^"]+)" and \((?P<field>\w+) == "(?P<key>[^"]+)"(?: and version < (?P<version>\d+))?\)$'
    )

    def __init__(self, rows=()):
        self.rows = list(rows)

    def has_collection(self, name):
        return True

    def insert(self, collection_name, data):
        self.rows.extend(data)
        return {"insert_count": len(data)}

    def delete(self, collection_name, filter):
        ids, keyed = self._IDS.match(filter), self._KEYED.match(filter)
        if ids:
            gone = {i.strip().strip('"') for i in ids["ids"].split(",")}
            keep = lambda r: not (r["customer_id"] == ids["cid"] and r["id"] in gone)  # noqa: E731
        elif keyed:
            below = int(keyed["version"]) if keyed["version"] else None
            keep = lambda r: not (r["customer_id"] == keyed["cid"] and r.get(keyed["field"]) == keyed["key"]  # noqa: E731
                                  and (below is None or r["version"] < below))
        else:
            raise AssertionError(f"unexpected delete filter: {filter}")
        before = len(self.rows)
        self.rows = [r for r in self.rows if keep(r)]
        return {"delete_count": before - len(self.rows)}


class FakeDynamo:
    """update_item on FakeTables, honouring attribute_exists conditions as DynamoDB does."""

    def __init__(self, tables):
        self.tables = tables

    def update_item(self, TableName, Key, UpdateExpression, ExpressionAttributeValues, ConditionExpression=None):
        key = {k: (v["S"] if "S" in v else int(v["N"])) for k, v in Key.items()}
        row = self.tables.get_item(TableName, key)
        if row is None and ConditionExpression and ConditionExpression.startswith("attribute_exists("):
            raise ClientError({"Error": {"Code": "ConditionalCheckFailedException", "Message": "missing"}}, "UpdateItem")
        row = row if row is not None else dict(key)
        row["is_synced_with_milvus"] = ExpressionAttributeValues[":val"]["BOOL"]
        self.tables.put(TableName, row)


def part_pointer(version=3):
    return {
        "data_type": "PART", "customer_id": "CU1", "client": "part",
        "raw_data": {"part_id": "PRT-1", "version": version, "created_at": "2026-12-23T00:00:00Z"},
        "model_type": "voyage", "model_name": "voyage-4-large", "request_id": "rid-1",
    }


class PartsPipelineTest(unittest.TestCase):

    def setUp(self):
        self.tables = FakeTables()
        self.tables.put("Parts", {"partId": "PRT-1", "version": 3, "creator": "CU1", "name": "Citations",
                                  "text": PART_TEXT, "createdAt": "2026-12-23T00:00:00Z"})
        for patcher in (
            mock.patch.object(content_source, "_get_item", side_effect=self.tables.get_item),
            mock.patch.object(parse_and_chunk_lambda, "create_chunks", side_effect=word_chunks),
            mock.patch.object(parse_and_chunk_lambda, "get_chunking_params", return_value=(1, 0)),
            mock.patch.object(create_and_store_lambda, "create_chunks", side_effect=word_chunks),
            mock.patch.object(create_and_store_lambda, "get_chunking_params", return_value=(1, 0)),
            mock.patch.object(parse_and_chunk_lambda, "require_within_caps"),
            mock.patch.object(parse_and_chunk_lambda, "effective_embedding_model",
                              side_effect=lambda customer_id, model_type, model_name: (model_type, model_name)),
            mock.patch.object(PartProcessor, "get_collection_schema", return_value=("parts-schema", "parts-index")),
            mock.patch.object(InstructionProcessor, "get_collection_schema", return_value=(None, None)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _milvus(self, exists=True):
        milvus = mock.MagicMock()
        milvus.has_collection.return_value = exists
        milvus.insert.side_effect = lambda collection_name, data: {"insert_count": len(data)}
        return milvus

    def _store(self, batch, milvus, ddb=None):
        def fake_embeddings(chunks, encoder, customer_id=None):
            return [{"text": c, "vector": [0.0, 1.0], "index": i} for i, c in enumerate(chunks)]

        with mock.patch.object(create_and_store_lambda, "get_embedding_model_for_customer"), \
                mock.patch.object(create_and_store_lambda, "create_embeddings", side_effect=fake_embeddings), \
                mock.patch.object(create_and_store_lambda, "get_milvus_client", return_value=milvus), \
                mock.patch("boto3.client", return_value=ddb or mock.MagicMock()):
            return create_and_store_lambda.handler(dict(batch), None)

    def _plan(self, pointer=None):
        return parse_and_chunk_lambda.handler(pointer or part_pointer(), None)["batches"]

    def test_encode_parts_queues_the_parts_keys_only(self):
        sqs = mock.MagicMock()
        sqs.send_message.return_value = {"MessageId": "m-1"}
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, "CU1", None)
        with mock.patch.object(ingest_notes_lambda, "sqs", sqs), \
                mock.patch.object(ingest_notes_lambda, "auth_service", auth):
            response = ingest_notes_lambda.handler({"body": json.dumps({
                "dataType": "PART", "client": "part", "modelType": "voyage", "modelName": "voyage-4-large",
                "data": {"part_id": "PRT-1", "partId": "PRT-1", "version": 3, "name": "Citations",
                         "text": PART_TEXT, "created_at": "t", "createdAt": "t"},
            })}, None)

        self.assertEqual(response["statusCode"], 202)
        body = json.loads(sqs.send_message.call_args.kwargs["MessageBody"])
        self.assertEqual(body["data_type"], "PART")
        self.assertEqual(body["raw_data"], {"part_id": "PRT-1", "version": 3, "created_at": "t"})
        self.assertNotIn("Citations", json.dumps(body))

    def test_a_part_without_text_is_refused_at_the_door(self):
        sqs = mock.MagicMock()
        auth = mock.MagicMock()
        auth.verify_user.return_value = (True, "CU1", None)
        with mock.patch.object(ingest_notes_lambda, "sqs", sqs), \
                mock.patch.object(ingest_notes_lambda, "auth_service", auth):
            response = ingest_notes_lambda.handler({"body": json.dumps({
                "dataType": "PART", "client": "part", "data": {"part_id": "PRT-1", "version": 3, "name": "n"},
            })}, None)
        self.assertEqual(response["statusCode"], 400)
        sqs.send_message.assert_not_called()

    def test_the_plan_is_made_from_the_parts_row_and_carries_no_text(self):
        batches = self._plan()

        self.assertEqual([b["chunk_total"] for b in batches], [11])
        self.assertNotIn("Cite", json.dumps(batches))
        self.assertEqual(batches[0]["raw_data"], {"part_id": "PRT-1", "version": 3,
                                                  "created_at": "2026-12-23T00:00:00Z"})

    def test_a_part_someone_else_made_plans_nothing(self):
        self.assertEqual(self._plan({**part_pointer(), "customer_id": "CU2"}), [])

    def test_the_store_creates_the_parts_collection_on_its_first_write(self):
        milvus = self._milvus(exists=False)

        summary = self._store(self._plan()[0], milvus)

        milvus.create_collection.assert_called_once_with(
            collection_name="parts_voyage_4_large", schema="parts-schema", index_params="parts-index"
        )
        self.assertEqual(summary["collection"], "parts_voyage_4_large")
        self.assertEqual(summary["inserted"], 11)

    def test_concurrent_batches_of_one_encode_keep_each_others_chunks(self):
        # The race the version-scoped delete closes: the Map state runs up to
        # three batches of one encode at once, and a batch that deleted every
        # chunk of the part would delete the sibling batches' fresh chunks.
        long_text = " ".join(f"word{i}" for i in range(40))
        self.tables.put("Parts", {"partId": "PRT-1", "version": 4, "creator": "CU1", "name": "Citations",
                                  "text": long_text, "createdAt": "t4"})
        stale = {"id": "PRT-1_0", "customer_id": "CU1", "part_key": "PRT-1", "version": 3, "note_value": "old"}
        theirs = {"id": "PRT-1_0x", "customer_id": "CU2", "part_key": "PRT-1", "version": 1, "note_value": "x"}
        milvus = FakeMilvus([stale, theirs])
        first, second = self._plan(part_pointer(version=4))

        self._store(first, milvus)
        self._store(second, milvus)

        mine = [r for r in milvus.rows if r["customer_id"] == "CU1"]
        self.assertEqual(sorted(r["id"] for r in mine), sorted(f"PRT-1_{i}" for i in range(41)))
        self.assertEqual({r["version"] for r in mine}, {4})
        self.assertIn(theirs, milvus.rows)

    def test_earlier_versions_chunks_go_before_this_versions_are_inserted(self):
        milvus = self._milvus()

        self._store(self._plan()[0], milvus)

        calls = [(c[0], c.kwargs.get("filter")) for c in milvus.mock_calls if c[0] in ("delete", "insert")]
        self.assertEqual(calls[0], ("delete", customer_filter("CU1", 'part_key == "PRT-1" and version < 3')))
        self.assertEqual(calls[-1][0], "insert")
        inserted = milvus.insert.call_args.kwargs["data"]
        self.assertEqual({(r["part_key"], r["version"], r["customer_id"]) for r in inserted}, {("PRT-1", 3, "CU1")})
        self.assertEqual(inserted[0]["note_value"], "Citations")
        self.assertEqual([r["id"] for r in inserted][:2], ["PRT-1_0", "PRT-1_1"])

    def test_the_indexed_row_is_stamped_and_must_still_exist(self):
        ddb = mock.MagicMock()

        self._store(self._plan()[0], self._milvus(), ddb=ddb)

        [call] = [c for c in ddb.update_item.call_args_list if c.kwargs.get("TableName") == "Parts"]
        self.assertEqual(call.kwargs["Key"], {"partId": {"S": "PRT-1"}, "version": {"N": "3"}})
        self.assertEqual(call.kwargs["ConditionExpression"], "attribute_exists(partId)")
        self.assertIn("is_synced_with_milvus", call.kwargs["UpdateExpression"])
        self.assertEqual(len(call.kwargs["ExpressionAttributeValues"][":ids"]["L"]), 11)

    def test_the_stamp_goes_to_the_configured_parts_table(self):
        ddb = mock.MagicMock()
        state = MemoryRequestInternalState(data_type="PART", customer_id="CU1", client="part",
                                           raw_data={"part_id": "PRT-1", "version": 3})
        with mock.patch.dict(os.environ, {"PARTS_TABLE": "Parts-dev"}):
            keyed_items.mark_synced(state, ["PRT-1_0"], dynamodb=ddb)
        self.assertEqual([c.kwargs["TableName"] for c in ddb.update_item.call_args_list], ["Parts-dev"])

    def test_a_part_deleted_while_its_chunks_were_stored_is_not_recreated_as_a_bare_row(self):
        # The race the conditional stamp closes: the part is deleted after
        # its text was read and before its row is stamped; an unconditioned
        # update would put back a row with only its keys and the sync flag,
        # and the proxy would take it for the part's latest version.
        read_text = create_and_store_lambda._reload_batch_chunks

        def read_then_delete(*args):
            chunks = read_text(*args)
            del self.tables.rows["Parts"][("PRT-1", 3)]
            return chunks

        with mock.patch.object(create_and_store_lambda, "_reload_batch_chunks", side_effect=read_then_delete), \
                mock.patch("handlers.keyed_items.count") as counted:
            summary = self._store(self._plan()[0], FakeMilvus(), ddb=FakeDynamo(self.tables))

        self.assertEqual(summary["inserted"], 11)
        self.assertEqual(self.tables.rows["Parts"], {})
        counted.assert_not_called()

    def test_a_part_deleted_while_it_was_stored_is_not_brought_back_or_counted_as_a_failure(self):
        ddb = mock.MagicMock()
        ddb.update_item.side_effect = ClientError(
            {"Error": {"Code": "ConditionalCheckFailedException", "Message": "missing"}}, "UpdateItem"
        )
        with mock.patch("handlers.keyed_items.count") as counted:
            summary = self._store(self._plan()[0], self._milvus(), ddb=ddb)
        self.assertEqual(summary["inserted"], 11)
        counted.assert_not_called()

    def test_a_failed_stamp_is_counted(self):
        ddb = mock.MagicMock()
        ddb.update_item.side_effect = RuntimeError("throttled")
        with mock.patch("handlers.keyed_items.count") as counted:
            self._store(self._plan()[0], self._milvus(), ddb=ddb)
        counted.assert_called_once_with("vector_store_ddb_writeback_failure_total", data_type="PART")

    def test_instructions_get_the_same_version_scoped_delete_and_conditional_stamp(self):
        self.tables.put("Instructions", {"instructionId": "INS-1", "version": 2, "creator": "CU1", "name": "Coach",
                                         "instructions": "Be kind and brief"})
        pointer = {**part_pointer(), "data_type": "INSTRUCTION",
                   "raw_data": {"instruction_id": "INS-1", "version": 2, "created_at": "t"}}
        milvus, ddb = self._milvus(), mock.MagicMock()

        self._store(self._plan(pointer)[0], milvus, ddb=ddb)

        deletes = [c.kwargs["filter"] for c in milvus.delete.call_args_list]
        self.assertEqual(deletes[0], customer_filter("CU1", 'instruction_key == "INS-1" and version < 2'))
        [call] = ddb.update_item.call_args_list
        self.assertEqual((call.kwargs["TableName"], call.kwargs["Key"]),
                         ("Instructions", {"instructionId": {"S": "INS-1"}, "version": {"N": "2"}}))
        self.assertEqual(call.kwargs["ConditionExpression"], "attribute_exists(instructionId)")


class StoreEmbeddingsPartTest(unittest.TestCase):
    """The Voyage batch store path keeps the same rules for a part."""

    def test_earlier_versions_go_first_and_the_row_is_stamped(self):
        milvus = mock.MagicMock()
        milvus.insert.return_value = {"insert_count": 1}
        ddb = mock.MagicMock()
        event = {**part_pointer(version=4),
                 "raw_data": {"part_id": "PRT-1", "version": 4, "name": "Citations", "text": "x"},
                 "vectors": [{"text": "Citations", "vector": [0.0, 1.0]}]}
        with mock.patch.object(store_embeddings_lambda, "get_milvus_client", return_value=milvus), \
                mock.patch.object(store_embeddings_lambda, "ensure_collection", return_value=False), \
                mock.patch.object(PartProcessor, "get_collection_schema", return_value=(None, None)), \
                mock.patch("boto3.client", return_value=ddb):
            store_embeddings_lambda.handler(event, None)

        self.assertEqual([c[0] for c in milvus.mock_calls if c[0] in ("delete", "insert")], ["delete", "insert"])
        self.assertEqual(milvus.delete.call_args.kwargs["filter"],
                         customer_filter("CU1", 'part_key == "PRT-1" and version < 4'))
        self.assertEqual(milvus.insert.call_args.kwargs["collection_name"], "parts_voyage_4_large")
        self.assertEqual(ddb.update_item.call_args.kwargs["Key"], {"partId": {"S": "PRT-1"}, "version": {"N": "4"}})


if __name__ == "__main__":
    unittest.main()
