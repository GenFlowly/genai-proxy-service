"""Every log line, event and vendor detail goes through secret_redaction. Each
pattern class is masked, ids and ordinary text are left alone, and the JSON
formatter applies it to the message, the extras and the traceback. Plain
unittest so it runs under pytest (this library's CI) and `python -m unittest`."""
import json
import logging
import sys
import unittest

from encoding_library.observability import JsonFormatter, REDACTED, redact, redact_value

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source
# Built at run time so the source holds no key-shaped literal for the secret scan.
GOOGLE = "AIza" + "SyD" + "-9tSrke72PouQMnMX-a7eZSW0jkFMBWY"
JWT = ".".join(("eyJ" + "hbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9", "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlLXNpZ25hdHVyZQ"))
TPM = ("Rate limit reached for gpt-6-sol in project proj_r5xN6CYsCQlVbUUvvw6onf3a organization "
       "org-JG2Qoik3eDdHpygP6XwktKJL on tokens per min (TPM): Limit 50000, Used 45677, Requested 13304. "
       "Please try again in 10.777s.")


class PatternTests(unittest.TestCase):
    def assertHidden(self, text, *needles):
        out = redact(text)
        for needle in needles:
            self.assertNotIn(needle, out, out)
        self.assertIn(REDACTED, out, out)

    def test_the_secret_in_hand_goes_verbatim(self):
        self.assertEqual(redact(f"bad key {KEY} here", KEY), f"bad key {REDACTED} here")

    def test_short_secrets_are_not_replaced_as_words(self):
        self.assertEqual(redact("the key is key", "key"), "the key is key")

    def test_labelled_values(self):
        self.assertHidden("Authorization: Bearer abc.def-ghi", "abc.def-ghi")
        self.assertHidden("x-api-key: anthropic-secret-value", "anthropic-secret-value")
        self.assertHidden(f"x-goog-api-key={GOOGLE}", GOOGLE[:7])
        self.assertHidden("{'api_key': 'plain-value-here'}", "plain-value-here")
        self.assertHidden("password=hunter22", "hunter22")

    def test_query_params(self):
        self.assertHidden(f"GET https://x.test/v1?key={GOOGLE}&x=1", GOOGLE)
        self.assertEqual(redact(f"https://x.test/v1?key={GOOGLE}&x=1"), f"https://x.test/v1?key={REDACTED}&x=1")

    def test_bearer_and_jwt(self):
        self.assertHidden("Illegal header value b'Bearer sk-abc '", "sk-abc")
        self.assertHidden(f"token refresh failed for {JWT}", JWT[:20])

    def test_vendor_prefixes(self):
        for sample in (KEY, "sk-ant-api03-abcdefghijklmnop", "xai-ABCdef0123456789", "gsk_ABCdef0123456789",
                       "pa-ABCdef0123456789", GOOGLE, "hf_ABCdef0123456789",
                       "tvly-ABCdef0123456789", "gfy_ABCdef0123456789", "ek_ABCdef0123456789"):
            with self.subTest(sample):
                self.assertEqual(redact(f"key {sample} refused"), f"key {REDACTED} refused")

    def test_openai_401_wording(self):
        text = "Incorrect API key provided: sk-proj-********************************************************AbCd."
        self.assertHidden(text, "sk-proj", "AbCd")

    def test_masked_forms(self):
        self.assertHidden("key ****abcd rejected", "abcd")
        self.assertHidden("key ab*** rejected", "ab*")
        self.assertHidden("key abcd…wxyz rejected", "abcd")

    def test_long_mixed_runs_are_secrets_but_ids_are_not(self):
        # Built at run time: an unprefixed 40-character mixed-case token like a Mistral key.
        token = "Qm9vay4" + "xMjM0NTY3ODkw" + "YWJjZGVmZ2hpams" + "0NTY3ODkw"
        self.assertEqual(redact(f"mistral said {token} invalid"), f"mistral said {REDACTED} invalid")
        kept = [
            "run_b549ca72bc46d79f590b090f4fc3d8",
            "ra-3f6a2d1e-7b8c-4d5e-9f0a-1b2c3d4e5f6a",
            "3f6a2d1e-7b8c-4d5e-9f0a-1b2c3d4e5f6a",
            "CU92726CAF17F6",
            "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
            "ANTHROPIC_CONTEXT_OVERFLOW_ERROR_CODE_NAME",
            "ktor_http_server_requests_seconds_count",
            "/aws/lambda/encoding-service-production-create-and-store-lambda",
        ]
        for sample in kept:
            with self.subTest(sample):
                self.assertEqual(redact(f"saw {sample} today"), f"saw {sample} today")

    def test_markdown_bold_in_a_logged_prompt_is_kept(self):
        prompt = "Your arguments are data-driven.\n\n**For every pitch, answer in this order:**\n1. Who pays"
        self.assertEqual(redact(prompt), prompt)
        self.assertIn(REDACTED, redact("key xa***yz rejected"))
        self.assertIn(REDACTED, redact("key sk-********abcd rejected"))

    def test_ordinary_vendor_text_is_unchanged(self):
        self.assertEqual(redact(TPM), TPM)
        self.assertEqual(redact("Error code: 429 - {'error': {'message': 'rate limit', 'type': 'tokens'}}"),
                         "Error code: 429 - {'error': {'message': 'rate limit', 'type': 'tokens'}}")

    def test_strict_mode_caps_and_masks_any_long_run(self):
        out = redact("token 9f86d081884c7d659a2feaa0c55ad015 x   y " + "z" * 300, strict=True)
        self.assertIn(REDACTED, out)
        self.assertNotIn("9f86d081884c7d659a2feaa0c55ad015", out)
        self.assertNotIn("   ", out)
        self.assertLessEqual(len(out), 200)
        self.assertEqual(redact("invalid_request_error happened", strict=True), "invalid_request_error happened")

    def test_empty_and_none(self):
        self.assertIsNone(redact(None))
        self.assertIsNone(redact("   "))
        self.assertIsNone(redact(""))

    def test_values_are_walked(self):
        out = redact_value({"headers": {"authorization": f"Bearer {KEY}"}, "list": [KEY, 1, None], "n": 3})
        self.assertEqual(out, {"headers": {"authorization": f"Bearer {REDACTED}"}, "list": [REDACTED, 1, None], "n": 3})


class FormatterTests(unittest.TestCase):
    def setUp(self):
        self.formatter = JsonFormatter("test-service")

    def record(self, msg, *args, exc_info=None, **extra):
        record = logging.LogRecord("t", logging.ERROR, __file__, 1, msg, args, exc_info)
        for key, value in extra.items():
            setattr(record, key, value)
        return json.loads(self.formatter.format(record))

    def test_message_extras_and_traceback_are_redacted(self):
        try:
            raise RuntimeError(f"Error code: 401 - Incorrect API key provided: {KEY}")
        except RuntimeError:
            entry = self.record("vendor said %s", f"Authorization: Bearer {KEY}", exc_info=sys.exc_info(),
                                request={"headers": {"x-api-key": KEY}}, customer="CU92726CAF17F6")
        self.assertNotIn(KEY, json.dumps(entry))
        self.assertEqual(entry["message"], f"vendor said Authorization: {REDACTED}")
        self.assertEqual(entry["request"], {"headers": {"x-api-key": REDACTED}})
        self.assertEqual(entry["customer"], "CU92726CAF17F6")
        self.assertIn("RuntimeError", entry["exc_info"])
        self.assertEqual(entry["service"], "test-service")

    def test_with_its_text_an_exception_is_still_redacted(self):
        self.formatter = JsonFormatter("test-service", error_text=True)
        try:
            raise RuntimeError(f"no zebra for {KEY}")
        except RuntimeError as e:
            entry = self.record("failed: %s", e, exc_info=sys.exc_info())
        self.assertNotIn(KEY, json.dumps(entry))
        for told in (entry["message"], entry["exc_info"]):
            self.assertIn("no zebra", told)
            self.assertIn(REDACTED, told)

    def test_a_plain_line_is_unchanged(self):
        entry = self.record("agent_run END run_id=%s status=%s", "run_b549ca72bc46d79f590b090f4fc3d8", "completed")
        self.assertEqual(entry["message"], "agent_run END run_id=run_b549ca72bc46d79f590b090f4fc3d8 status=completed")


if __name__ == "__main__":
    unittest.main()
