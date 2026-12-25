"""
A failed request's body carries a message code and its English, never the
exception's or the vendor's raw text (F-36, UA-715): that text can quote a
key, a URL with its query string, or a prompt.

Run with `python -m unittest tests.test_safe_detail`.
"""
import json
import unittest

from graph import messages
from graph.image_normalize import ImageNormalizationError

_KEY = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0" * 3
_LEAKY = RuntimeError(
    f"Error code: 401 - Incorrect API key provided: {_KEY}. "
    "Request: https://api.example.com/v1/x?api_key=abcdefghijklmnopqrstuvwxyz0123 "
    "prompt='Patient Jane Doe, DOB 1980-02-03, HIV positive'"
)


class SafeDetailTests(unittest.TestCase):
    def test_the_exception_text_never_reaches_the_body(self):
        detail = messages.safe_detail(_LEAKY, "ENGINE_GRAPH_FAILED")
        body = json.dumps(detail)
        for leaked in (_KEY, "api_key=", "Jane Doe", "HIV", "401"):
            self.assertNotIn(leaked, body)
        self.assertEqual(detail, {"error": "The agent couldn't finish this request. Try again.",
                                  "code": "ENGINE_GRAPH_FAILED"})

    def test_without_a_fallback_it_is_the_generic_code(self):
        self.assertEqual(messages.safe_detail(_LEAKY)["code"], "ENGINE_REQUEST_FAILED")
        self.assertEqual(messages.safe_detail()["code"], "ENGINE_REQUEST_FAILED")

    def test_an_engine_coded_message_keeps_its_code_and_params(self):
        error = ImageNormalizationError("ATTACHMENT_IMAGE_UNAVAILABLE")
        detail = messages.safe_detail(error, "ENGINE_GRAPH_FAILED")
        self.assertEqual(detail["code"], "ATTACHMENT_IMAGE_UNAVAILABLE")
        self.assertEqual(detail["error"], messages.text("ATTACHMENT_IMAGE_UNAVAILABLE"))

    def test_a_vendor_reason_goes_out_redacted_and_capped(self):
        detail = messages.safe_detail(None, "ENGINE_REQUEST_FAILED",
                                      vendor_text=f"Incorrect API key provided: {_KEY}" + " x" * 5000)
        self.assertNotIn(_KEY, json.dumps(detail))
        self.assertIn("[redacted]", detail["detail"])
        self.assertLess(len(detail["detail"]), 1000)

    def test_every_code_it_uses_is_in_the_catalog(self):
        for code in ("ENGINE_REQUEST_FAILED", "ENGINE_GRAPH_FAILED", "SEARCH_EMBEDDING_KEY_MISSING",
                     "SEARCH_VECTOR_DB_NOT_CONFIGURED", "VOICE_WEBHOOK_UNSUPPORTED"):
            self.assertIn(code, messages.ENGLISH)


class VendorFailureTextTests(unittest.TestCase):
    def test_a_vendor_body_quoting_the_key_is_redacted(self):
        body = json.dumps({"error": {"message": f"Incorrect API key provided: {_KEY}", "type": "invalid_request_error"}})
        text = messages.vendor_failure_text(401, body)
        self.assertTrue(text.startswith("401: "))
        self.assertNotIn(_KEY, text)

    def test_the_key_the_caller_holds_is_redacted_whatever_its_shape(self):
        own_key = "".join(["plain", "vendor", "key", "with", "no", "prefix", "123"])  # built at run time
        text = messages.vendor_failure_text(403, f"key {own_key} is not allowed", own_key)
        self.assertNotIn(own_key, text)

    def test_no_reason_is_just_the_status(self):
        self.assertEqual(messages.vendor_failure_text(500, ""), "500")
        self.assertEqual(messages.vendor_failure_text(None, None), "error")

    def test_vendor_reason_masks_a_bearer_token_and_query_secret(self):
        reason = messages.vendor_reason("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 "
                                        "url https://x.example/?key=abcdefghijklmnopqrstuvwxyz")
        self.assertNotIn("abcdefghijklmnopqrstuvwxyz0123456789", reason)
        self.assertNotIn("key=abcdefghijklmnopqrstuvwxyz", reason)


if __name__ == "__main__":
    unittest.main()
