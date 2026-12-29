"""No log line of a Lambda has an exception's text: a vendor and the vector database quote in it what
they were sent, and the model of an item the person's own words."""
import re
import unittest
from pathlib import Path
from unittest import mock

from handlers import create_and_store_lambda, ingest_notes_lambda, parse_and_chunk_lambda, store_embeddings_lambda
from services.content_logging import StepFailed

WORD = "zebra"


class ErrorTextsTest(unittest.TestCase):
    def test_a_step_that_fails_raises_and_logs_the_class_alone(self):
        """Lambda writes what a handler raises to its log."""
        for step in (parse_and_chunk_lambda, create_and_store_lambda, store_embeddings_lambda):
            with self.subTest(step.__name__), mock.patch.object(step, "set_request_id", side_effect=ValueError(f"about {WORD}")), \
                    mock.patch.object(step.MemoryRequestInternalState, "from_dict", side_effect=ValueError(f"about {WORD}")), \
                    self.assertLogs(step.logger) as logs, self.assertRaises(StepFailed) as failed:
                step.handler({"data_type": "memory", "raw_data": {}, "request_id": "r"}, mock.Mock())
            self.assertEqual(str(failed.exception), "ValueError")
            self.assertTrue(failed.exception.__suppress_context__)
            self.assertNotIn(WORD, "".join(record.getMessage() for record in logs.records))

    def test_no_line_builds_its_text_from_an_exceptions(self):
        """The library's formatter leaves out an exception's text, but not a string made of it."""
        line = re.compile(r"logger\.\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)")
        folder = Path(ingest_notes_lambda.__file__).parents[1]
        found = [f"{path.name}: {call}" for part in ("handlers", "services") for path in sorted((folder / part).glob("*.py"))
                 for call in line.findall(path.read_text()) if re.search(r"\{(str\()?(e|re|ve|exc|err|error)\)?\}|str\((e|re|ve|exc)\)|error_msg", call)]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main()
