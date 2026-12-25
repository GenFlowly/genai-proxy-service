"""/encode-memory and /encode-conversation refuse a PAYGO FREE customer at a
FREE cap with 429, the proxy's error body (code LIMIT_REACHED, params cap
and resetsAt) and Retry-After until the reset, so the proxy keeps the memory
or exchange queued and retries it after the reset instead of giving up as on
a 409. Nothing is embedded or stored."""
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import routes.notes as notes_module
from encoding_library.utils.embedding_utils import EmbeddingLimitReached, EmbeddingNoPlatformKey
from fastapi import HTTPException
from routes.notes import EncodeConversationRequest, EncodeMemoryRequest, encode_conversation, encode_memory
from tests.service_auth_support import signed_call


def _memory() -> EncodeMemoryRequest:
    return EncodeMemoryRequest(customer_id="cust-1", memory_key="MEM#a", memory_value="Lives in Seattle.",
                               model_type="voyage", model_name="voyage-3.5")


def _exchange() -> EncodeConversationRequest:
    return EncodeConversationRequest(customer_id="cust-1", conversation_key="conv-1", message_key="msg-2",
                                     text="User: hi\nAssistant: hello", model_type="voyage", model_name="voyage-3.5")


class EncodeLimitReachedTests(unittest.TestCase):
    def setUp(self):
        self.resets_at = (datetime.now(timezone.utc) + timedelta(hours=3)).replace(microsecond=0)
        self.client = MagicMock()
        for patcher in (
            patch.object(notes_module, "get_milvus_client", return_value=self.client),
            patch.object(notes_module, "_encode_model", side_effect=lambda c, t, n: (t, n)),
            patch("encoding_library.utils.model_registry.get_chunking_params", return_value=(1000, 200)),
            patch("encoding_library.utils.embedding_utils.create_chunks", return_value=["chunk"]),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.embed = patch("encoding_library.utils.embedding_utils.create_embeddings").start()
        self.addCleanup(patch.stopall)

    def refuse(self, error):
        return patch("graph.nodes.retrieval.customer_embedding_model", side_effect=error)

    def assert_limit_reached(self, response):
        self.assertEqual(response.status_code, 429)
        body = json.loads(response.body)
        self.assertEqual(body["code"], "LIMIT_REACHED")
        self.assertEqual(body["params"], {"cap": "daily_usd", "resetsAt": self.resets_at.isoformat().replace("+00:00", "Z")})
        self.assertIn("free plan", body["error"])
        wait = int(response.headers["Retry-After"])
        self.assertTrue(10_790 <= wait <= 10_800, wait)
        self.embed.assert_not_called()
        self.client.insert.assert_not_called()

    def test_a_memory_at_a_cap_is_a_429_until_the_reset(self):
        with self.refuse(EmbeddingLimitReached("voyage", "daily_usd", self.resets_at)):
            self.assert_limit_reached(signed_call(encode_memory, _memory()))

    def test_an_exchange_at_a_cap_is_a_429_until_the_reset(self):
        with self.refuse(EmbeddingLimitReached("voyage", "daily_usd", self.resets_at)):
            self.assert_limit_reached(signed_call(encode_conversation, _exchange()))

    def test_a_reset_already_due_waits_one_second(self):
        self.resets_at = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(seconds=5)
        with self.refuse(EmbeddingLimitReached("voyage", "daily_usd", self.resets_at)):
            response = signed_call(encode_memory, _memory())
        self.assertEqual(response.headers["Retry-After"], "1")

    def test_no_platform_key_is_still_a_409(self):
        with self.refuse(EmbeddingNoPlatformKey("voyage")), self.assertRaises(HTTPException) as raised:
            signed_call(encode_memory, _memory())
        self.assertEqual(raised.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
