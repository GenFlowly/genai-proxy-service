"""What DBOS and the run's records may hold of an error (UA-502, UA-504): the
class name and the redacted message, nothing of the SDK exception's request,
and it unpickles anywhere (UA-496)."""
import base64
import pickle
import unittest

import httpx
import openai
from dbos._error import DBOSMaxStepRetriesExceeded, DBOSWorkflowCancelledError

from graph.persisted_errors import PersistedError, ScrubbingSerializer, error_text, persistable
from streaming import user_facing_llm_error

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source
TPM = "Rate limit reached for gpt-6-sol on tokens per min (TPM): Limit 50000, Used 45677, Requested 13304."


def _vendor_error(message=TPM) -> Exception:
    request = httpx.Request("POST", "https://api.openai.com/v1/responses", headers={"authorization": f"Bearer {KEY}"})
    return openai.APIError(message, request, body={"message": message, "code": "rate_limit_exceeded"})


class PersistableTest(unittest.TestCase):
    def test_a_vendor_error_becomes_its_name_and_message(self):
        out = persistable(_vendor_error())
        self.assertIsInstance(out, PersistedError)
        self.assertEqual((out.type_name, out.message), ("APIError", TPM))
        self.assertEqual(str(out), f"APIError: {TPM}")
        self.assertNotIn(KEY.encode(), pickle.dumps(out))

    def test_a_message_quoting_the_key_is_redacted(self):
        out = persistable(RuntimeError(f"Incorrect API key provided: {KEY}"))
        self.assertNotIn(KEY, str(out))
        self.assertIn("Incorrect API key provided:", str(out))

    def test_retries_exceeded_keeps_its_class_and_converts_its_errors(self):
        out = persistable(DBOSMaxStepRetriesExceeded("llm_invoke", 3, [_vendor_error(), _vendor_error()]))
        self.assertIsInstance(out, DBOSMaxStepRetriesExceeded)
        self.assertEqual((out.step_name, out.max_retries), ("llm_invoke", 3))
        self.assertTrue(all(isinstance(e, PersistedError) for e in out.errors))
        self.assertNotIn(KEY.encode(), pickle.dumps(out))
        kind, payload = user_facing_llm_error(out, "openai")
        self.assertEqual((kind, payload["code"]), ("rate_limit", "TURN_RATE_LIMIT"))

    def test_dbos_own_exceptions_pass_through(self):
        cancelled = DBOSWorkflowCancelledError("Workflow run_1 is cancelled.")
        self.assertIs(persistable(cancelled), cancelled)


class ScrubbingSerializerTest(unittest.TestCase):
    def setUp(self):
        self.serializer = ScrubbingSerializer()

    def test_an_exception_is_stored_without_the_key_and_unpickles(self):
        stored = self.serializer.serialize(_vendor_error())
        self.assertNotIn(KEY.encode(), base64.b64decode(stored))
        back = self.serializer.deserialize(stored)
        self.assertIsInstance(back, PersistedError)
        self.assertEqual(back.type_name, "APIError")
        # The default serializer would have kept the request, and could not read it back.
        from dbos._serialization import DefaultSerializer
        raw = DefaultSerializer().serialize(_vendor_error())
        self.assertIn(KEY.encode(), base64.b64decode(raw))
        with self.assertRaises(TypeError):
            DefaultSerializer().deserialize(raw)

    def test_values_are_stored_exactly_as_the_default_does(self):
        from dbos._serialization import DefaultSerializer
        value = {"generated_response": f"my key is {KEY}", "usage": {"input_tokens": 3}, "items": [1, "two", None]}
        self.assertEqual(self.serializer.serialize(value), DefaultSerializer().serialize(value))
        self.assertEqual(self.serializer.deserialize(self.serializer.serialize(value)), value)

    def test_the_format_has_its_own_name_so_dbos_calls_it(self):
        # DBOS's serialize_exception sends a "py_pickle" label to its built-in
        # serializer, bypassing a subclass of that name (seen in the UA-495 harness).
        self.assertEqual(self.serializer.name(), "py_pickle_scrubbed")
        from dbos._serialization import serialize_exception
        stored, label = serialize_exception(_vendor_error(), None, self.serializer)
        self.assertEqual(label, "py_pickle_scrubbed")
        self.assertNotIn(KEY.encode(), base64.b64decode(stored))


class ErrorTextTest(unittest.TestCase):
    def test_a_step_error_string_is_redacted(self):
        self.assertEqual(error_text(RuntimeError(f"Bearer {KEY} refused")), "RuntimeError: Bearer [redacted] refused")
        self.assertEqual(error_text(ValueError()), "ValueError")

    def test_the_vendor_detail_shown_to_the_person_is_redacted(self):
        refused = _vendor_error(f"Error code: 401 - Incorrect API key provided: {KEY}. Check it.")
        kind, payload = user_facing_llm_error(refused, "openai")
        self.assertEqual(kind, "auth")
        self.assertNotIn(KEY, payload["detail"])
        self.assertIn("Incorrect API key provided: [redacted]", payload["detail"])
        kind, payload = user_facing_llm_error(_vendor_error(), "openai")
        self.assertEqual(payload["detail"], TPM)


if __name__ == "__main__":
    unittest.main()
