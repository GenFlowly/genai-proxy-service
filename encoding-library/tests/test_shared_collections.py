"""
Unit tests for the shared multi-tenant collection primitives
(encoding_library.utils.vector_db) and the processors' shared schemas.

Every collection is shared across tenants ('{type}_{model}'), with tenancy in
the customer_id partition-key field — these tests pin the naming, the filter
scoping, the creation race tolerance, and that every processor stamps and
declares customer_id.

Run (needs pymilvus for the schema tests):
    pytest tests -q
"""
import json
import sys
import unittest
from pathlib import Path
from typing import Optional
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.processors.processor_factory import ProcessorFactory
from encoding_library.utils.vector_db import (
    KNOWN_TYPE_TOKENS,
    collection_data_type,
    customer_filter,
    earlier_row_ids,
    ensure_collection,
    escape_filter_value,
    fit,
    renumbered_row_id,
    row_id,
    shared_collection_name,
)


class SharedCollectionNameTests(unittest.TestCase):
    def test_model_suffix_with_dashes_replaced(self):
        self.assertEqual(
            shared_collection_name("notes", "voyage-4-large"), "notes_voyage_4_large"
        )

    def test_platform_default_model_when_none(self):
        self.assertEqual(
            shared_collection_name("memory"), "memory_all_MiniLM_L6_v2"
        )


class CollectionDataTypeTests(unittest.TestCase):
    def test_shared_names_resolve_to_their_type(self):
        for token in KNOWN_TYPE_TOKENS:
            self.assertEqual(collection_data_type(f"{token}_voyage_4_large"), token)

    def test_legacy_and_unknown_names_resolve_to_none(self):
        self.assertIsNone(collection_data_type("CU92726CAF17F6_notes_voyage_4_large"))
        self.assertIsNone(collection_data_type("CU92726CAF17F6"))
        self.assertIsNone(collection_data_type("memorybank_x"))


class CustomerFilterTests(unittest.TestCase):
    def test_bare_filter(self):
        self.assertEqual(customer_filter("cust-1"), 'customer_id == "cust-1"')

    def test_extra_expression_is_anded_in_parens(self):
        self.assertEqual(
            customer_filter("cust-1", 'note_key == "k"'),
            'customer_id == "cust-1" and (note_key == "k")',
        )

    def test_customer_id_is_escaped(self):
        self.assertEqual(
            customer_filter('c"1\\x'), 'customer_id == "c\\"1\\\\x"'
        )

    def test_escape_filter_value(self):
        self.assertEqual(escape_filter_value('a"b\\c'), 'a\\"b\\\\c')


class RowIdTests(unittest.TestCase):
    def test_an_id_names_its_customer_item_and_chunk_as_the_engine_spells_it(self):
        # The same cases are in genai-engine/tests/test_vector_rows.py: both write the same collections.
        for customer, key, number, expected in (
            ("CU1", "MEM#1", 0, "215c283a10b3f2a7:MEM#1_0"),
            ("CU2", "MEM#1", 0, "d042568b67d356c7:MEM#1_0"),
            ("CU1", "part:PRT-1", 12, "215c283a10b3f2a7:part:PRT-1_12"),
            ("CU1", "k" * 237, 0, "215c283a10b3f2a7:" + "k" * 237 + "_0"),
            ("CU1", "k" * 238, 1, "215c283a10b3f2a7:d7dc465296c6a89ee84b91d4bafe65eb_1"),
        ):
            with self.subTest(customer=customer, key=key[:12], number=number):
                self.assertEqual(row_id(customer, key, number), expected)

    def test_no_two_customers_items_or_chunks_share_an_id_and_the_longest_fits(self):
        ids = [row_id(customer, key, n) for customer in ("CU1", "CU2") for n in (0, 1, 10, 9999)
               for key in ("X", "part:X", "X_1", "é" * 128, "x" * 256, "x" * 255 + "y")]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertLessEqual(max(len(i.encode()) for i in ids), 256)

    def test_the_names_a_chunk_had_before_are_known(self):
        self.assertEqual(earlier_row_ids("CU1", row_id("CU1", "MEM#1_2", 3)),
                         ["MEM#1_2_3", "MEM#1_2#3", "message:MEM#1_2#3", "memory:MEM#1_2#3", "instruction:MEM#1_2#3"])
        self.assertEqual(earlier_row_ids("CU1", row_id("CU1", "part:PRT-1", 0)), ["part:PRT-1_0", "part:PRT-1#0"])
        for other in ("CU1:mid@example.com", "MEM#1_0", row_id("CU2", "MEM#1", 0)):
            self.assertEqual(earlier_row_ids("CU1", other), [])

    def test_an_id_can_be_numbered_again_and_stays_the_one_its_item_and_number_give(self):
        for key in ("X", "X_1", "part:X", "k" * 236, "k" * 237, "k" * 256):
            for number in (3, 30, 3000):
                with self.subTest(key=key[:8], length=len(key), number=number):
                    self.assertEqual(renumbered_row_id("CU1", row_id("CU1", key, 3), number), row_id("CU1", key, number))
        self.assertEqual(renumbered_row_id("CU1", "CU1:mid_3", 30), "CU1:mid_3")

    def test_a_text_is_cut_by_its_bytes_and_never_inside_a_character(self):
        self.assertEqual([fit(t, 5) for t in ("abc", "abcdef", "ééé", "", None)], ["abc", "abcde", "éé", "", ""])


class EnsureCollectionTests(unittest.TestCase):
    def test_existing_collection_is_not_recreated(self):
        client = MagicMock()
        client.has_collection.return_value = True
        self.assertFalse(ensure_collection(client, "notes_m", "schema", "index"))
        client.create_collection.assert_not_called()

    def test_missing_collection_is_created(self):
        client = MagicMock()
        client.has_collection.return_value = False
        self.assertTrue(ensure_collection(client, "notes_m", "schema", "index"))
        client.create_collection.assert_called_once_with(
            collection_name="notes_m", schema="schema", index_params="index"
        )

    def test_lost_creation_race_is_tolerated(self):
        client = MagicMock()
        # Missing at the check, created concurrently before our create lands.
        client.has_collection.side_effect = [False, True]
        client.create_collection.side_effect = Exception("already exists")
        self.assertFalse(ensure_collection(client, "notes_m", "schema", "index"))

    def test_real_creation_failure_is_raised(self):
        client = MagicMock()
        client.has_collection.return_value = False
        client.create_collection.side_effect = Exception("quota exceeded")
        with self.assertRaises(Exception):
            ensure_collection(client, "notes_m", "schema", "index")


# requires-python is >=3.9: no PEP 604 unions in this file.
def _state(data_type: str, raw_data: Optional[dict] = None) -> MemoryRequestInternalState:
    return MemoryRequestInternalState(
        data_type=data_type,
        customer_id="cust-1",
        client="test",
        raw_data=raw_data or {},
        model_type="voyage",
        model_name="voyage-4-large",
    )


class ProcessorSharedSchemaTests(unittest.TestCase):
    """Every processor names a shared collection and declares the customer_id
    partition key in its schema."""

    DATA_TYPES = {
        "Email": "email_voyage_4_large",
        "NOTE": "notes_voyage_4_large",
        "MEMORY": "memory_voyage_4_large",
        "CONVERSATION": "conversation_voyage_4_large",
        "INSTRUCTION": "instructions_voyage_4_large",
        # A part's rows live among the instructions'.
        "PART": "instructions_voyage_4_large",
    }

    def test_collection_names_are_shared_not_per_customer(self):
        for data_type, expected in self.DATA_TYPES.items():
            state = _state(data_type)
            processor = ProcessorFactory.get_processor(state)
            self.assertEqual(processor.get_collection_name(state), expected)

    def test_schemas_declare_the_customer_id_partition_key(self):
        for data_type in self.DATA_TYPES:
            processor = ProcessorFactory.get_processor(_state(data_type))
            schema, _index = processor.get_collection_schema(dim=4)
            field = next((f for f in schema.fields if f.name == "customer_id"), None)
            self.assertIsNotNone(field, f"{data_type} schema lacks customer_id")
            self.assertTrue(field.is_partition_key, f"{data_type} customer_id is not the partition key")


class IndexedItemTextTests(unittest.TestCase):
    """The text of an instruction and a part as it is indexed. The proxy tells by it which passage a search found
    (CurrentTextTest reads the same file): another form needs its rule there first."""

    def test_the_text_is_the_one_the_proxy_knows(self):
        cases = json.loads((Path(__file__).parent / "fixtures" / "indexed_item_texts.json").read_text(encoding="utf-8"))["cases"]
        for case in cases:
            instruction = case["kind"] == "INSTRUCTION"
            raw = {"instruction_id": "I1", "instructions": case["text"], "category": case["category"], "tags": case["tags"]} if instruction \
                else {"part_id": "P1", "text": case["text"]}
            state = _state(case["kind"], {**raw, "name": case["name"]})
            with self.subTest(case["name"]):
                self.assertEqual(ProcessorFactory.get_processor(state).get_text_to_encode(state), case["library"])


class PartProcessorTests(unittest.TestCase):
    RAW = {"part_id": "PRT-1", "version": 3, "name": "Citations", "text": "Cite every claim.", "created_at": "t1"}

    def test_records_carry_the_part_key_version_and_customer(self):
        state = _state("PART", self.RAW)
        processor = ProcessorFactory.get_processor(state)
        records = processor.prepare_for_vector_db(
            state, [{"vector": [0.1], "text": "a"}, {"vector": [0.2], "text": "b"}]
        )
        self.assertEqual([r["id"] for r in records], [row_id("cust-1", "part:PRT-1", n) for n in (0, 1)])
        self.assertEqual({(r["part_key"], r["version"], r["customer_id"], r["title"]) for r in records},
                         {("PRT-1", 3, "cust-1", "Citations")})

    def test_the_name_is_encoded_with_the_text(self):
        state = _state("PART", self.RAW)
        self.assertEqual(ProcessorFactory.get_processor(state).get_text_to_encode(state),
                         "Citations\n\nCite every claim.")

    def test_a_part_needs_an_id_and_text(self):
        processor = ProcessorFactory.get_processor(_state("PART"))
        with self.assertRaises(ValueError):
            processor.validate(_state("PART", {"text": "x"}))
        with self.assertRaises(ValueError):
            processor.validate(_state("PART", {"part_id": "PRT-1", "text": ""}))
        self.assertTrue(processor.validate(_state("PART", self.RAW)))

    def test_camel_case_keys_are_read_and_the_text_is_heavy(self):
        processor = ProcessorFactory.get_processor(_state("PART"))
        state = _state("PART", {"partId": "PRT-2", "version": "2", "name": "n", "text": "t", "createdAt": "t2"})
        self.assertEqual(processor.prepare_for_vector_db(state, [{"vector": [0.1], "text": "t"}])[0]["part_key"], "PRT-2")
        self.assertNotIn("text", processor.get_retained_raw_data(_state("PART", self.RAW)))

    def test_a_part_written_first_makes_the_collection_an_instruction_would(self):
        def fields(data_type):
            schema, _index = ProcessorFactory.get_processor(_state(data_type)).get_collection_schema(dim=4, description="d")
            self.assertTrue(schema.enable_dynamic_field)
            return schema.description, [f.to_dict() for f in schema.fields]

        self.assertEqual(fields("PART"), fields("INSTRUCTION"))

    def test_a_row_says_whether_it_is_a_part_or_an_instruction(self):
        # The same id for both: nothing about their rows may be shared.
        part = _state("PART", {**self.RAW, "part_id": "X-1"})
        instruction = _state("INSTRUCTION", {"instruction_id": "X-1", "version": 3, "name": "Coach",
                                             "instructions": "Be brief.", "created_at": "t1"})
        [part_row], [instruction_row] = (
            ProcessorFactory.get_processor(state).prepare_for_vector_db(state, [{"vector": [0.1], "text": "a"}])
            for state in (part, instruction)
        )

        self.assertEqual((part_row["instruction_key"], part_row["part_key"]), ("", "X-1"))
        self.assertEqual(instruction_row["instruction_key"], "X-1")
        self.assertNotIn("part_key", instruction_row)
        self.assertNotEqual(part_row["id"], instruction_row["id"])

    def test_a_part_row_has_every_field_the_collection_requires(self):
        state = _state("PART", self.RAW)
        processor = ProcessorFactory.get_processor(state)
        schema, _index = processor.get_collection_schema(dim=1)
        [row] = processor.prepare_for_vector_db(state, [{"vector": [0.1], "text": "a"}])
        self.assertEqual([f.name for f in schema.fields if f.name not in row], [])


class ProcessorRecordStampingTests(unittest.TestCase):
    def test_memory_records_carry_customer_id(self):
        state = _state("MEMORY", {"memory_key": "MEM#1", "memory_value": "v"})
        processor = ProcessorFactory.get_processor(state)
        records = processor.prepare_for_vector_db(state, [{"vector": [0.1], "text": "v"}])
        self.assertEqual(records[0]["customer_id"], "cust-1")
        self.assertEqual(records[0]["id"], row_id("cust-1", "MEM#1", 0))

    def test_a_row_names_its_customer_and_fits_the_schema_whatever_the_title(self):
        raw = {
            "NOTE": {"note_key": "K", "note_value": "v"},
            "MEMORY": {"memory_key": "K", "memory_value": "v"},
            "CONVERSATION": {"conversation_key": "C", "message_key": "K", "text": "v"},
            "INSTRUCTION": {"instruction_id": "K", "instructions": "v", "version": 1, "category": "é" * 300},
            "PART": {"part_id": "K", "text": "v", "version": 1},
        }
        for data_type, item in raw.items():
            with self.subTest(data_type=data_type):
                state = _state(data_type, {**item, "title": "é" * 400, "name": "é" * 400, "created_at": "t"})
                processor = ProcessorFactory.get_processor(state)
                schema, _index = processor.get_collection_schema(dim=1)
                rows = processor.prepare_for_vector_db(state, [{"vector": [0.1], "text": "a"}, {"vector": [0.1], "text": "b"}])
                key = "part:K" if data_type == "PART" else "K"
                self.assertEqual([r["id"] for r in rows], [row_id("cust-1", key, n) for n in (0, 1)])
                self.assertEqual(rows[0]["title"], "é" * 256)
                for field in schema.fields:
                    size = (field.params or {}).get("max_length")
                    self.assertFalse(size and len(rows[0][field.name].encode()) > size, field.name)

    def test_email_ids_are_customer_prefixed_against_cross_tenant_collisions(self):
        raw = {
            "message_id": "mid@example.com",
            "subject": "s",
            "body": "b",
            "from": "a@example.com",
            "to": ["b@example.com"],
            "date": "2026-01-01T00:00:00",
            "folder": "inbox",
        }
        state = _state("Email", raw)
        processor = ProcessorFactory.get_processor(state)
        records = processor.prepare_for_vector_db(state, [{"vector": [0.1], "text": "b"}])
        self.assertEqual(records[0]["id"], "cust-1:mid@example.com")
        self.assertEqual(records[0]["customer_id"], "cust-1")


if __name__ == "__main__":
    unittest.main()
