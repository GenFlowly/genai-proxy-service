"""
A chat turn of a PAYGO customer without a key of their own runs on the
platform key the proxy picked. The proxy sends the key in llm_credentials on
the stateless /retrieve path and only its id (platform_key_id) on durable
/runs, whose input is checkpointed: every LLM call resolves the id here, so
no secret is persisted. Boto3 and KMS are mocked; no AWS is reached.
"""
import asyncio
import base64
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

from encoding_library.utils import secrets_cache

import graph.credentials as credentials
import graph.nodes.llm_node as llm_node_module
from graph.credentials import credentials_for, platform_key_credentials
from models import RawData, RetrieveRequest, RunRequest
from routes.retrieve import _build_state


def _row(vendor="openai", status="ACTIVE", kind="LLM", secret="sk-platform", retire_at=None) -> dict:
    row = {
        "kind": kind,
        "aiVendor": vendor,
        "status": status,
        "encryptedKey": base64.b64encode(secret.encode()).decode(),
    }
    if retire_at:
        row["retireAt"] = retire_at
    return row


class PlatformKeyCredentialsTest(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        credentials._platform_key_rows.clear()
        self.rows = {"K1": _row()}
        self.table = MagicMock()
        self.table.get_item.side_effect = lambda **kw: (
            {"Item": self.rows[kw["Key"]["keyId"]]} if kw["Key"]["keyId"] in self.rows else {}
        )
        ddb = MagicMock()
        ddb.Table.return_value = self.table
        self.kms = MagicMock()
        self.kms.decrypt.side_effect = lambda CiphertextBlob, EncryptionContext=None: {"Plaintext": CiphertextBlob}
        patcher = patch.object(credentials, "_shared_clients", return_value=(ddb, self.kms))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(credentials._platform_key_rows.clear)

    def test_an_active_key_of_the_vendor_resolves_by_its_id(self):
        self.assertEqual(platform_key_credentials("K1", "openai"), {"openai_api_key": "sk-platform"})
        kwargs = self.table.get_item.call_args.kwargs
        self.assertEqual(kwargs["Key"], {"keyId": "K1"})
        self.assertIn("ProjectionExpression", kwargs)
        # read under its row's EncryptionContext (UA-510)
        self.assertEqual(self.kms.decrypt.call_args.kwargs["EncryptionContext"], {"keyId": "K1"})

    def test_the_row_and_the_decrypt_are_reused_across_calls(self):
        for _ in range(3):
            platform_key_credentials("K1", "openai")

        self.assertEqual(self.table.get_item.call_count, 1)
        self.assertEqual(self.kms.decrypt.call_count, 1)

    def test_no_id_reads_nothing(self):
        self.assertEqual(platform_key_credentials(None, "openai"), {})
        self.assertEqual(platform_key_credentials("", "openai"), {})
        self.table.get_item.assert_not_called()

    def test_a_key_of_another_vendor_or_kind_is_not_used(self):
        self.rows["K2"] = _row(kind="EMBEDDING")
        self.assertEqual(platform_key_credentials("K1", "anthropic"), {})
        self.assertEqual(platform_key_credentials("K2", "openai"), {})
        self.kms.decrypt.assert_not_called()

    def test_a_key_that_no_longer_serves_is_not_used(self):
        past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat().replace("+00:00", "Z")
        future = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat().replace("+00:00", "Z")
        self.rows.update({
            "INV": _row(status="INVALID"),
            "STB": _row(status="STANDBY"),
            "OLD": _row(status="RETIRING", retire_at=past),
            "RET": _row(status="RETIRING", retire_at=future, secret="sk-retiring"),
        })

        for key_id in ("INV", "STB", "OLD", "MISSING"):
            self.assertEqual(platform_key_credentials(key_id, "openai"), {}, key_id)
        self.assertEqual(platform_key_credentials("RET", "openai"), {"openai_api_key": "sk-retiring"})

    def test_a_failed_read_falls_back_to_nothing(self):
        self.table.get_item.side_effect = RuntimeError("throttled")
        with self.assertLogs(credentials.logger, level="ERROR") as logs:
            self.assertEqual(platform_key_credentials("K1", "openai"), {})
        self.assertNotIn("sk-platform", "\n".join(logs.output))


class CredentialsForPlatformKeyTest(unittest.TestCase):
    def test_a_durable_turn_resolves_its_platform_key_before_the_customer(self):
        state = {"customer_id": "cust-1", "llm_provider": "openai", "llm_credentials": {}, "platform_key_id": "K1"}
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-p"}) as platform, \
                patch.object(credentials, "resolve_credentials") as customer:
            self.assertEqual(credentials_for(state), {"openai_api_key": "sk-p"})
        platform.assert_called_once_with("K1", "openai")
        customer.assert_not_called()

    def test_the_platform_key_wins_over_the_request_credentials(self):
        state = {"customer_id": "c", "llm_provider": "openai", "llm_credentials": {"openai_api_key": "sk-req"},
                 "platform_key_id": "K1"}
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-p"}) as platform, \
                patch.object(credentials, "count"):
            self.assertEqual(credentials_for(state), {"openai_api_key": "sk-p"})
        platform.assert_called_once_with("K1", "openai")

    def test_a_step_on_another_vendor_resolves_the_customer_key(self):
        state = {"customer_id": "c", "llm_provider": "xai", "llm_credentials": {}, "platform_key_id": "K1"}
        with patch.object(credentials, "platform_key_credentials", return_value={}), \
                patch.object(credentials, "resolve_credentials", return_value={"xai_api_key": "k"}) as customer:
            self.assertEqual(credentials_for(state), {"xai_api_key": "k"})
        customer.assert_called_once_with("c", "xai")


class DurableStepPlatformKeyTest(unittest.TestCase):
    def test_the_durable_llm_step_runs_on_the_platform_key(self):
        built = {}

        def build(provider, creds, *args, **kwargs):
            built["creds"] = creds
            return MagicMock(), None

        async def invoke(llm, structured, messages):
            return "response", None, None

        with patch.object(llm_node_module, "platform_key_credentials", return_value={"openai_api_key": "sk-p"}) as platform, \
                patch.object(llm_node_module, "resolve_credentials") as customer, \
                patch.object(llm_node_module, "_build_llm_and_structured", side_effect=build), \
                patch.object(llm_node_module, "_invoke_llm", side_effect=invoke):
            out = asyncio.run(llm_node_module._llm_invoke_step(
                "openai", "cust-1", "gpt-5", 100, [], False, [], None, None, [], platform_key_id="K1",
            ))

        self.assertEqual(out["response"], "response")
        self.assertEqual(built["creds"], {"openai_api_key": "sk-p"})
        platform.assert_called_once_with("K1", "openai")
        customer.assert_not_called()

    def test_without_a_platform_key_the_step_resolves_the_customer_key(self):
        with patch.object(llm_node_module, "platform_key_credentials", return_value={}), \
                patch.object(llm_node_module, "resolve_credentials", return_value={"openai_api_key": "sk-c"}) as customer, \
                patch.object(llm_node_module, "_build_llm_and_structured", return_value=(MagicMock(), None)), \
                patch.object(llm_node_module, "_invoke_llm", return_value=("r", None, None)):
            asyncio.run(llm_node_module._llm_invoke_step("openai", "cust-1", "gpt-5", 100, [], False, [], None, None, []))

        customer.assert_called_once_with("cust-1", "openai")


class PlatformKeyIdTravelsTest(unittest.TestCase):
    """The id rides from the request into the state; a durable run checkpoints only the id."""

    _RUN_INPUT = {
        "customer_id": "cust-1", "client": "test", "data_type": "text",
        "raw_data": {"query_data": "hi"}, "llm_provider": "openai", "platform_key_id": "K1",
    }

    def test_a_durable_run_input_carries_the_id_and_no_key(self):
        run_input = RunRequest.model_validate(self._RUN_INPUT).model_dump(exclude={"run_id"})

        self.assertEqual(run_input["platform_key_id"], "K1")
        self.assertNotIn("llm_credentials", run_input)
        rebuilt = RetrieveRequest.model_validate({**run_input, "llm_credentials": {}, "stream": True})
        self.assertEqual(rebuilt.platform_key_id, "K1")

    def test_the_state_carries_the_id(self):
        req = RetrieveRequest(
            customer_id="cust-1", client="test", data_type="text", raw_data=RawData(query_data="hi"),
            llm_credentials={"openai_api_key": "sk-p"}, platform_key_id="K1",
        )
        self.assertEqual(_build_state(req, {}, [])["platform_key_id"], "K1")

    def test_a_request_without_one_has_none(self):
        req = RetrieveRequest(customer_id="c", client="t", data_type="text", raw_data=RawData(query_data="hi"),
                              llm_credentials={})
        self.assertIsNone(_build_state(req, {}, [])["platform_key_id"])


if __name__ == "__main__":
    unittest.main()
