"""A durable LLM step that exhausts its retries surfaces the vendor's error, not
DBOS's "Step llm_invoke has exceeded its maximum of 3 retries"."""
import unittest

import httpx
import openai
from dbos._error import DBOSMaxStepRetriesExceeded

from graph.for_each import ForEachError
from graph.nodes.llm_node import StepConfigError
from streaming import user_facing_llm_error

_OPENAI_TPM = (
    "Rate limit reached for gpt-6.2-astra in project proj_r5xN6CYsCQlVbUUvvw6onf3a "
    "organization org-JG2Qoik3eDdHpygP6XwktKJL on tokens per min (TPM): Limit 50000, "
    "Used 36465, Requested 18522. Please try again in 5.985s. "
    "Visit https://platform.openai.com/account/rate-limits to learn more."
)


def _openai_error(message: str) -> openai.APIError:
    request = httpx.Request("POST", "https://api.openai.com/v1/responses")
    return openai.APIError(message, request, body=None)


class LlmErrorMessageTests(unittest.TestCase):
    def test_exhausted_retries_report_the_last_vendor_error(self):
        errors = [_openai_error(_OPENAI_TPM.replace("36465", "1")), _openai_error(_OPENAI_TPM)]
        kind, error = user_facing_llm_error(
            DBOSMaxStepRetriesExceeded("llm_invoke", 3, errors), "openai"
        )
        vendor_words = (
            "Rate limit reached for gpt-6.2-astra on tokens per min (TPM): Limit 50000, "
            "Used 36465, Requested 18522. Please try again in 5.985s."
        )
        self.assertEqual(kind, "rate_limit")
        self.assertEqual(error, {
            "error": f"Rate limit or quota exceeded (openai): {vendor_words}",
            "code": "TURN_RATE_LIMIT",
            "params": {"provider": "openai"},
            "detail": vendor_words,
        })

    def test_exhausted_retries_without_errors_keep_the_dbos_message(self):
        kind, error = user_facing_llm_error(
            DBOSMaxStepRetriesExceeded("llm_invoke", 3, []), "openai"
        )
        self.assertEqual(kind, "provider_error")
        self.assertEqual(error["code"], "TURN_PROVIDER_ERROR")
        self.assertIn("exceeded its maximum of 3 retries", error["detail"])

    def test_unwrapped_vendor_error_is_classified_directly(self):
        kind, error = user_facing_llm_error(_openai_error(_OPENAI_TPM), "openai")
        message = error["error"]
        self.assertEqual(kind, "rate_limit")
        self.assertNotIn("proj_", message)
        self.assertNotIn("org-", message)
        self.assertNotIn("platform.openai.com", message)


class AgentErrorTests(unittest.TestCase):
    def test_a_flow_step_that_cant_run_fails_the_turn_with_its_code(self):
        kind, error = user_facing_llm_error(
            ForEachError("FOR_EACH_ITEMS_NOT_A_LIST", step="Check each claim", key="claims"), "openai"
        )
        self.assertEqual(kind, "agent_error")
        self.assertEqual(error, {
            "error": "Step 'Check each claim' runs once per item of 'claims', which isn't a list.",
            "code": "FOR_EACH_ITEMS_NOT_A_LIST",
            "params": {"step": "Check each claim", "key": "claims"},
        })

    def test_a_step_on_a_vendor_without_a_model_fails_the_turn_with_its_code(self):
        kind, error = user_facing_llm_error(StepConfigError("STEP_VENDOR_NO_MODEL", step="Reviewer", vendor="xAI"), "openai")
        self.assertEqual(kind, "agent_error")
        self.assertEqual(error["error"], "Step 'Reviewer' runs on xAI but names no model.")
        self.assertEqual((error["code"], error["params"]), ("STEP_VENDOR_NO_MODEL", {"step": "Reviewer", "vendor": "xAI"}))


if __name__ == "__main__":
    unittest.main()
