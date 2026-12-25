"""/validate-key checks a key it reads itself (UA-507): the platform row by id
whatever its status, or the customer's stored or staged item; a body that
carries a key of its own is refused (UA-509). The vendor's words come back redacted.
No AWS or vendor is reached."""
import unittest
from unittest.mock import AsyncMock, MagicMock, patch


import graph.credentials as credentials
import routes.validate_key as validate_key_module
from tests.service_auth_support import guarded_app, signed_client

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source


def _app():
    return guarded_app(validate_key_module.router)


class StoredKeyReadsTest(unittest.TestCase):
    def setUp(self):
        self.table = MagicMock()
        ddb = MagicMock()
        ddb.Table.return_value = self.table
        for patcher in (
            patch.object(credentials, "_shared_clients", return_value=(ddb, MagicMock())),
            patch.object(credentials, "kms_decrypt", side_effect=lambda c, kms, context=None: f"plain-{c}"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_the_staged_item_is_read_under_the_pending_sort_key(self):
        self.table.get_item.return_value = {"Item": {"apiKey": "cipher-1"}}
        self.assertEqual(credentials.stored_customer_key("CU1", "VOYAGE", staged=True), "plain-cipher-1")
        self.assertEqual(self.table.get_item.call_args.kwargs["Key"], {"customerId": "CU1", "aiVendor": "VOYAGE#PENDING"})

    def test_the_promoted_item_is_read_under_the_vendor(self):
        self.table.get_item.return_value = {"Item": {"apiKey": "cipher-2"}}
        self.assertEqual(credentials.stored_customer_key("CU1", "CLAUDE"), "plain-cipher-2")
        self.assertEqual(self.table.get_item.call_args.kwargs["Key"], {"customerId": "CU1", "aiVendor": "CLAUDE"})

    def test_a_missing_item_is_none(self):
        self.table.get_item.return_value = {}
        self.assertIsNone(credentials.stored_customer_key("CU1", "OPENAI", staged=True))

    def test_a_platform_row_is_read_whatever_its_status(self):
        for status in ("STANDBY", "INVALID", "ACTIVE"):
            with patch.object(credentials, "_platform_key_row",
                              return_value={"kind": "LLM", "aiVendor": "openai", "status": status, "encryptedKey": "c9"}):
                self.assertEqual(credentials.platform_key_plaintext("SAK-9", "openai"), "plain-c9", status)

    def test_a_platform_row_of_another_vendor_or_kind_is_none(self):
        with patch.object(credentials, "_platform_key_row",
                          return_value={"kind": "LLM", "aiVendor": "anthropic", "status": "ACTIVE", "encryptedKey": "c"}):
            self.assertIsNone(credentials.platform_key_plaintext("SAK-1", "openai"))
        with patch.object(credentials, "_platform_key_row",
                          return_value={"kind": "VECTOR_DB", "aiVendor": "openai", "status": "ACTIVE", "encryptedKey": "c"}):
            self.assertIsNone(credentials.platform_key_plaintext("SAK-1", "openai"))


class ValidateKeyRouteTest(unittest.TestCase):
    def setUp(self):
        self.checked = []

        async def check(api_key):
            self.checked.append(api_key)
            if api_key.endswith("bad"):
                raise RuntimeError(f"Error code: 401 - Incorrect API key provided: {api_key}")

        for patcher in (
            patch.dict(validate_key_module._CHECKERS, {"openai": check, "voyage": check}),
            patch.object(credentials, "count"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = signed_client(_app())

    def test_a_staged_customer_key_is_checked_by_id(self):
        with patch.object(validate_key_module, "stored_customer_key", return_value="pa-staged") as read:
            response = self.client.post("/validate-key", json={
                "provider": "voyage", "customer_id": "CU1", "stored_vendor": "VOYAGE", "staged": True,
            })
        self.assertEqual(response.json(), {"provider": "voyage", "valid": True, "error": None})
        read.assert_called_once_with("CU1", "VOYAGE", staged=True)
        self.assertEqual(self.checked, ["pa-staged"])

    def test_a_platform_key_is_checked_by_id_and_a_refusal_comes_back_redacted(self):
        with patch.object(validate_key_module, "platform_key_plaintext", return_value=f"{KEY}-bad") as read:
            response = self.client.post("/validate-key", json={"provider": "openai", "platform_key_id": "SAK-1"},
                                        headers={"X-Service-Scope": "admin"})
        read.assert_called_once_with("SAK-1", "openai")
        body = response.json()
        self.assertFalse(body["valid"])
        self.assertNotIn(KEY, body["error"])
        self.assertIn("Incorrect API key provided: [redacted]", body["error"])

    def test_a_body_that_carries_a_key_is_refused_before_anything_is_read(self):
        with patch.object(validate_key_module, "stored_customer_key", return_value="pa-stored") as read:
            response = self.client.post("/validate-key", json={
                "provider": "openai", "customer_id": "CU1", "stored_vendor": "OPENAI", "api_key": KEY,
            })
        self.assertEqual((response.status_code, response.json()), (400, {"detail": {"code": "BODY_KEY_NOT_ACCEPTED"}}))
        read.assert_not_called()
        self.assertEqual(self.checked, [])
        counted = [c.args[0] for c in credentials.count.call_args_list]
        self.assertEqual(counted, ["body_key_refused_total"])

    def test_nothing_to_check_is_a_refusal_not_a_vendor_call(self):
        with patch.object(validate_key_module, "stored_customer_key", return_value=None):
            response = self.client.post(
                "/validate-key", json={"provider": "openai", "customer_id": "CU1", "stored_vendor": "OPENAI"}
            )
        self.assertEqual(response.json(), {"provider": "openai", "valid": False, "error": "no key to check"})
        self.assertEqual(self.checked, [])


class ListModelsProbeTest(unittest.IsolatedAsyncioTestCase):
    """The OpenAI-compatible probe goes through safe_client: the base comes from
    the provider the request names, and the key rides in its header."""

    async def test_a_base_on_our_network_or_plain_http_is_never_called(self):
        import litellm

        from graph_tools.providers import safe_client

        for base in ("http://localhost:11434", "https://127.0.0.1:8000/v1",
                     "https://genai-retrieval-server-production.flycast/v1"):
            with patch.object(validate_key_module, "_openai_compat_base", return_value=base), \
                    patch.object(litellm, "models_by_provider", {"probe": ["probe/m"]}), \
                    patch.object(litellm, "acompletion", side_effect=AssertionError("completion called")) as done:
                with self.assertRaises(safe_client.UnsafeRequestError, msg=base):
                    await validate_key_module._check_via_litellm("probe", "key-value-123456")
            done.assert_not_called()

    async def test_a_redirect_is_not_followed_and_the_probe_falls_through(self):
        import litellm

        from graph_tools.providers import safe_client

        calls = []

        async def request(method, url, **kwargs):
            calls.append((method, url, kwargs.get("headers")))
            return safe_client.HttpResponse(302, {"location": "http://169.254.169.254/"}, "")

        completion = AsyncMock()
        with patch.object(validate_key_module, "_openai_compat_base", return_value="https://api.example.com/v1"), \
                patch.object(validate_key_module.safe_client, "request", side_effect=request), \
                patch.object(litellm, "models_by_provider", {"probe": ["probe/m"]}), \
                patch.object(litellm, "model_cost", {}), \
                patch.object(litellm, "acompletion", completion):
            await validate_key_module._check_via_litellm("probe", "key-value-123456")
        self.assertEqual([c[1] for c in calls], ["https://api.example.com/v1/models"])
        completion.assert_awaited_once()

    async def test_a_rejected_key_is_invalid(self):
        import litellm

        from graph_tools.providers import safe_client

        async def request(method, url, **kwargs):
            return safe_client.HttpResponse(401, {}, '{"error": "bad key key-value-123456"}')

        with patch.object(validate_key_module, "_openai_compat_base", return_value="https://api.example.com/v1"), \
                patch.object(validate_key_module.safe_client, "request", side_effect=request), \
                patch.object(litellm, "models_by_provider", {"probe": ["probe/m"]}):
            with self.assertRaises(PermissionError) as refused:
                await validate_key_module._check_via_litellm("probe", "key-value-123456")
        self.assertNotIn("key-value-123456", str(refused.exception))


if __name__ == "__main__":
    unittest.main()
