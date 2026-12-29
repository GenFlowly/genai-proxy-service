"""Granite on the Mac through encoding_library: the vectors recorded from the
pinned files (ENGINE_TEST_MODELS_DIR names the folder that has them); and the
engine's vendor embedder through a gateway."""
import json
import pathlib
import unittest

import httpx
import numpy as np

from encoding_library.adapters.onnx_vendor import OnnxVendor
from graph import chunker, embedder
from hosts.mac import rag
from hosts.mac.tests.harness import MODELS_DIR

FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "granite_vectors.json"


@unittest.skipUnless(MODELS_DIR, "ENGINE_TEST_MODELS_DIR names no model folder")
class GraniteTest(unittest.TestCase):
    def test_the_same_vectors_as_recorded(self):
        fixture = json.loads(FIXTURE.read_text())
        spec = rag.InstalledModels([MODELS_DIR]).spec(rag.GRANITE)
        self.assertEqual((fixture["model"], fixture["revision"]), (spec.id, spec.revision))
        got = np.array(OnnxVendor().embed(fixture["texts"], spec=spec, key=None).vectors)
        want = np.array(fixture["vectors"])
        self.assertEqual(got.shape, (len(fixture["texts"]), spec.dims))
        np.testing.assert_allclose(np.linalg.norm(got, axis=1), 1.0, atol=1e-5)
        self.assertTrue(((got * want).sum(axis=1) >= 0.999).all(), (got * want).sum(axis=1))


class _Gateway:
    """A gateway whose transport answers like Voyage, recording each request."""

    def __init__(self, base_url):
        self._base = base_url
        self.requests = []

    def base_url(self, vendor):
        return self._base and f"{self._base}/vendor/{vendor}"

    def http_client(self, vendor, timeout=None, module=None):
        def answer(request: httpx.Request):
            body = json.loads(request.content)
            self.requests.append((str(request.url), request.headers.get("authorization"), body))
            vectors = [[float(len(t)), 1.0, float(i)] for i, t in enumerate(body["input"])]
            return httpx.Response(200, json={"data": [{"index": i, "embedding": v} for i, v in enumerate(vectors)]})

        return httpx.Client(transport=httpx.MockTransport(answer))


class VendorEmbedderTest(unittest.TestCase):
    def test_both_hosts_send_the_same_chunks_and_get_the_same_vectors(self):
        text = "\n\n".join(f"Paragraph {i}. " + "words " * 300 for i in range(6))
        mac_gateway = _Gateway("http://engine-host")
        cloud_gateway = _Gateway(None)
        mac = embedder.embed_item(embedder.VendorEmbedder("voyage", "voyage-4", gateway=mac_gateway), "conv#m1", text)
        cloud = embedder.embed_item(embedder.VendorEmbedder("voyage", "voyage-4", gateway=cloud_gateway,
                                                            api_key="vk-test"), "conv#m1", text)
        self.assertEqual([r["id"] for r in mac], [r["id"] for r in cloud])
        self.assertEqual([r["id"] for r in mac], [c["id"] for c in chunker.chunk_item("conv#m1", text)])
        for a, b in zip(mac, cloud):
            self.assertGreaterEqual(float(np.dot(a["vector"], b["vector"])), 0.999)
        self.assertEqual(mac_gateway.requests[0][0], "http://engine-host/vendor/voyage/v1/embeddings")
        self.assertIsNone(mac_gateway.requests[0][1])
        self.assertEqual(cloud_gateway.requests[0][0], "https://api.voyageai.com/v1/embeddings")
        self.assertEqual(cloud_gateway.requests[0][1], "Bearer vk-test")
        self.assertEqual(mac_gateway.requests[0][2], cloud_gateway.requests[0][2])
        self.assertEqual(mac_gateway.requests[0][2]["input_type"], "document")

    def test_a_query_is_embedded_as_a_query(self):
        gateway = _Gateway("http://engine-host")
        vector = embedder.VendorEmbedder("voyage", "voyage-4", gateway=gateway).embed_query("find it")
        self.assertAlmostEqual(float(np.linalg.norm(vector)), 1.0, places=5)
        self.assertEqual(gateway.requests[0][2]["input_type"], "query")


if __name__ == "__main__":
    unittest.main()
