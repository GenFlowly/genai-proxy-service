"""PAYGO on the retrieval server when the proxy named no key: the last
resort of the credential order (request credentials, the platform key the
proxy named, then resolve_credentials) runs a PAYGO customer without a key
of their own on a platform key of their tier from this process's pool. A
locked key runs its model; a FREE customer at a cap and a call no key serves
are refused with the proxy's codes. A call on a key the pool picked goes on
that key's usage, and its 401 / 429 mark it INVALID / cool it down; a key the
proxy named is the proxy's to record and to react to."""
import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, patch

from langchain_core.messages import AIMessage

import graph.credentials as credentials
import graph.nodes.llm_node as llm_node_module
from encoding_library.utils import paygo, platform_keys
from encoding_library.utils.paygo import CapReached, CustomerAccount, LimitReached, NoPlatformKey
from encoding_library.utils.platform_keys import KIND_LLM, PlatformKeyPool
from graph.nodes.llm_node import _is_transient_llm_error, make_llm_node
from streaming import user_facing_llm_error

FREE = CustomerAccount("PAYGO", "FREE")
PAID = CustomerAccount("PAYGO", "PAID")
BYOK = CustomerAccount("BYOK")


def key_row(key_id, vendor="openai", tier="FREE", locked=None):
    item = {
        "keyId": {"S": key_id}, "kind": {"S": KIND_LLM}, "aiVendor": {"S": vendor}, "tier": {"S": tier},
        "status": {"S": "ACTIVE"}, "encryptedKey": {"S": f"cipher-{key_id}"},
    }
    if locked:
        item["lockedModel"] = {"S": locked}
    return item


class _Dynamo:
    def __init__(self, rows):
        self.rows = rows

    def query(self, **kwargs):
        return {"Items": self.rows}

    def update_item(self, **kwargs):
        return {}


class Base(unittest.TestCase):
    def setUp(self):
        self.account = BYOK
        self.reached = None
        self.own = {}
        self.rows = []
        self.pool = PlatformKeyPool(dynamodb_client=_Dynamo(self.rows), decrypt=lambda c: f"plain-{c}",
                                    background=False)
        platform_keys.set_default_pool(self.pool)
        self.addCleanup(platform_keys.set_default_pool, None)
        for patcher in (
            patch.object(paygo, "PAYGO_ENABLED", True),
            patch.object(paygo, "account_of", lambda customer_id: self.account),
            patch.object(paygo, "check_caps", lambda customer_id, account=None, now=None: self.reached),
            patch.object(credentials, "_shared_clients", lambda: (None, None)),
            patch.object(credentials.CredentialResolver, "credentials",
                         lambda resolver, customer_id, provider: dict(self.own.get(provider) or {})),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)


class ResolveTest(Base):
    def test_byok_runs_on_its_own_key_and_never_on_the_pool(self):
        self.rows.append(key_row("k1", tier="ANY"))
        self.assertEqual(credentials.resolve_credentials("c", "openai"), {})
        self.own["openai"] = {"openai_api_key": "own"}
        self.assertEqual(credentials.resolve_credentials("c", "openai"), {"openai_api_key": "own"})

    def test_paygo_own_key_wins(self):
        self.account = FREE
        self.rows.append(key_row("k1"))
        self.own["openai"] = {"openai_api_key": "own"}
        creds = credentials.resolve_credentials("c", "openai")
        self.assertEqual(creds, {"openai_api_key": "own"})
        self.assertIsNone(getattr(creds, "platform_key_id", None))

    def test_paygo_without_a_key_runs_on_a_key_of_its_tier(self):
        self.rows.extend([key_row("paid", tier="PAID"), key_row("free", tier="FREE")])
        self.account = FREE
        creds = credentials.resolve_credentials("c", "openai")
        self.assertEqual(dict(creds), {"openai_api_key": "plain-cipher-free"})
        self.assertEqual((creds.platform_key_id, creds.model), ("free", None))
        self.account = PAID
        self.assertEqual(credentials.resolve_credentials("c", "openai").platform_key_id, "paid")

    def test_a_locked_key_names_its_model(self):
        self.rows.append(key_row("lock", locked="gpt-4o-mini"))
        self.account = FREE
        self.assertEqual(credentials.resolve_credentials("c", "openai").model, "gpt-4o-mini")

    def test_no_key_and_the_cap_are_refused_with_the_proxy_codes(self):
        self.account = FREE
        with self.assertRaises(NoPlatformKey) as raised:
            credentials.resolve_credentials("c", "openai")
        self.assertEqual(raised.exception.code, "NO_PLATFORM_KEY")

        self.rows.append(key_row("k1"))
        self.own["openai"] = {"openai_api_key": "own"}
        self.reached = CapReached("daily_usd", datetime(2026, 12, 17, tzinfo=timezone.utc))
        with self.assertRaises(LimitReached):
            credentials.resolve_credentials("c", "openai")

    def test_the_credentials_never_show_the_key(self):
        self.rows.append(key_row("k1"))
        self.account = FREE
        creds = credentials.resolve_credentials("c", "openai")
        self.assertNotIn("plain-", repr(creds))
        self.assertNotIn("plain-", str(creds))

    def test_the_named_key_comes_first_and_the_pool_only_after_it(self):
        self.account = FREE
        self.rows.append(key_row("pooled"))
        state = {"customer_id": "c", "llm_provider": "openai", "llm_credentials": {}, "platform_key_id": "named"}
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-named"}):
            self.assertEqual(credentials.credentials_for(state), {"openai_api_key": "sk-named"})
        with patch.object(credentials, "platform_key_credentials", return_value={}):
            self.assertEqual(credentials.credentials_for(state).platform_key_id, "pooled")


class SwitchOffTest(unittest.TestCase):
    """PAYGO_ENABLED off: a customer whose profile says PAYGO FREE runs on
    their own key or none, never on the pool, with no account or cap read."""

    def setUp(self):
        self.own = {}
        self.rows = [key_row("any", tier="ANY"), key_row("free", tier="FREE")]
        self.pool = PlatformKeyPool(dynamodb_client=_Dynamo(self.rows), decrypt=lambda c: f"plain-{c}",
                                    background=False)
        platform_keys.set_default_pool(self.pool)
        self.addCleanup(platform_keys.set_default_pool, None)
        self.addCleanup(paygo.clear_caches)
        self.profiles = Mock(side_effect=AssertionError("no DynamoDB call while PAYGO is off"))
        for patcher in (
            patch.object(paygo, "PAYGO_ENABLED", False),
            patch.object(paygo, "_client", self.profiles),
            patch.object(credentials, "_shared_clients", lambda: (None, None)),
            patch.object(credentials.CredentialResolver, "credentials",
                         lambda resolver, customer_id, provider: dict(self.own.get(provider) or {})),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_no_own_key_is_no_key_not_the_pool(self):
        with patch.object(self.pool, "select") as select:
            self.assertEqual(credentials.resolve_credentials("CU1", "openai"), {})
        select.assert_not_called()
        self.profiles.assert_not_called()

    def test_an_own_key_runs_as_ever(self):
        self.own["openai"] = {"openai_api_key": "own"}
        creds = credentials.resolve_credentials("CU1", "openai")
        self.assertEqual(creds, {"openai_api_key": "own"})
        self.assertIsNone(getattr(creds, "platform_key_id", None))
        self.profiles.assert_not_called()


class _Reply:
    def __init__(self, error=None):
        self.error = error

    async def ainvoke(self, messages):
        if self.error:
            raise self.error
        message = AIMessage(content="ok")
        message.usage_metadata = {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
        return message


class NodeTest(Base, unittest.IsolatedAsyncioTestCase):
    def state(self, **extra):
        return {
            "customer_id": "c", "llm_provider": "openai", "llm_model": "gpt-5", "llm_credentials": {},
            "original_query": "q", "conversation_history": [], "node_configs": {"N": {"output_key": "summary"}},
            **extra,
        }

    async def run_node(self, state, reply=None):
        with patch.object(llm_node_module, "_build_llm_and_structured",
                          return_value=(reply or _Reply(), None)) as build, \
                patch.object(llm_node_module, "record_platform_key_llm_usage") as recorded:
            try:
                await make_llm_node("GENERATION", "N")(state)
            finally:
                self.build, self.recorded = build, recorded

    async def test_a_key_the_pool_picked_runs_its_lock_and_its_usage_lands_on_it(self):
        self.account = FREE
        self.rows.append(key_row("lock", locked="gpt-4o-mini"))

        await self.run_node(self.state())

        self.assertEqual(self.build.call_args.args[2], "gpt-4o-mini")
        self.assertEqual(dict(self.build.call_args.args[1]), {"openai_api_key": "plain-cipher-lock"})
        self.recorded.assert_called_once_with("lock", "OPENAI", "gpt-4o-mini", 10, 5, 0, 0)

    async def test_a_key_the_proxy_named_is_neither_recorded_nor_reacted_to(self):
        self.account = FREE
        state = self.state(platform_key_id="named")
        with patch.object(llm_node_module, "credentials_for", return_value={"openai_api_key": "sk-named"}), \
                patch.object(self.pool, "report_rejected") as rejected:
            await self.run_node(state)
            self.recorded.assert_not_called()
            with self.assertRaises(RuntimeError):
                await self.run_node(state, _Reply(RuntimeError("Error code: 401 - invalid_api_key")))
        rejected.assert_not_called()

    async def test_a_refused_pooled_key_is_reported_and_a_rate_limited_one_cools_down(self):
        self.account = FREE
        self.rows.append(key_row("k1"))
        with patch.object(self.pool, "report_rejected") as rejected, patch.object(self.pool, "cool_down") as cooled:
            with self.assertRaises(RuntimeError):
                await self.run_node(self.state(), _Reply(RuntimeError("Error code: 401 - invalid_api_key")))
            with self.assertRaises(RuntimeError):
                await self.run_node(self.state(), _Reply(RuntimeError("Error code: 429 - rate limit")))
        rejected.assert_called_once_with("k1", "Rejected by the vendor during a generation")
        cooled.assert_called_once_with("k1")

    async def test_the_durable_step_runs_the_lock_and_records_a_pooled_key(self):
        self.account = FREE
        self.rows.append(key_row("lock", locked="gpt-4o-mini"))
        with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_Reply(), None)) as build, \
                patch.object(llm_node_module, "record_platform_key_llm_usage") as recorded:
            out = await llm_node_module._llm_invoke_step(
                "openai", "c", "gpt-5", 100, [], False, [], None, None, [])
        self.assertEqual(build.call_args.args[2], "gpt-4o-mini")
        self.assertEqual(out["model"], "gpt-4o-mini")
        recorded.assert_called_once_with("lock", "OPENAI", "gpt-4o-mini", 10, 5, 0, 0)

    async def test_the_durable_step_on_the_proxys_key_records_nothing(self):
        with patch.object(llm_node_module, "platform_key_credentials", return_value={"openai_api_key": "sk-named"}), \
                patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_Reply(), None)), \
                patch.object(llm_node_module, "record_platform_key_llm_usage") as recorded:
            out = await llm_node_module._llm_invoke_step(
                "openai", "c", "gpt-5", 100, [], False, [], None, None, [], platform_key_id="named")
        recorded.assert_not_called()
        self.assertNotIn("model", out)


class ContractTest(unittest.TestCase):
    def test_refusals_reach_the_stream_as_the_proxy_codes(self):
        kind, payload = user_facing_llm_error(
            LimitReached("daily_requests", datetime(2026, 12, 17, tzinfo=timezone.utc)), "openai")
        self.assertEqual(kind, "paygo")
        self.assertEqual(payload["code"], "LIMIT_REACHED")
        self.assertEqual(payload["params"], {"cap": "daily_requests", "resetsAt": "2026-12-17T00:00:00Z"})
        self.assertEqual(user_facing_llm_error(NoPlatformKey("openai"), "openai")[1]["code"], "NO_PLATFORM_KEY")

    def test_refusals_are_never_retried(self):
        self.assertFalse(_is_transient_llm_error(NoPlatformKey("openai")))
        self.assertFalse(_is_transient_llm_error(LimitReached("daily_usd", datetime.now(timezone.utc))))


if __name__ == "__main__":
    unittest.main()
