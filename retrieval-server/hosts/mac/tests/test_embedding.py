"""The engine's one embedder (UA-598): granite int8 through onnxruntime from
the app's models folder, and the account's vendor model through a gateway.

Granite needs the pinned model files: ENGINE_TEST_MODELS_DIR names a folder
holding granite-embedding-small-english-r2/ with its manifest.json (the Mac
app's downloaded layout)."""
import json
import os
import pathlib
import shutil
import tempfile
import unittest

import httpx
import numpy as np

from graph import chunker, embedder

FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "granite_vectors.json"
MODELS_DIR = os.environ.get("ENGINE_TEST_MODELS_DIR", "")
HAVE_GRANITE = bool(MODELS_DIR) and os.path.exists(os.path.join(embedder.granite_dir(MODELS_DIR), "manifest.json"))


@unittest.skipUnless(HAVE_GRANITE, "ENGINE_TEST_MODELS_DIR has no granite model")
class GraniteTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = embedder.from_models_dir(MODELS_DIR)

    def test_the_same_vectors_as_recorded(self):
        fixture = json.loads(FIXTURE.read_text())
        self.assertEqual((fixture["model"], fixture["revision"]), (embedder.GRANITE_ID, embedder.GRANITE_REVISION))
        got = np.array(self.model.embed(fixture["texts"]))
        want = np.array(fixture["vectors"])
        self.assertEqual(got.shape, (len(fixture["texts"]), embedder.GRANITE_DIMS))
        np.testing.assert_allclose(np.linalg.norm(got, axis=1), 1.0, atol=1e-5)
        self.assertTrue(((got * want).sum(axis=1) >= 0.999).all(), (got * want).sum(axis=1))

    def test_a_text_gets_the_same_vector_whatever_it_is_embedded_with(self):
        texts = json.loads(FIXTURE.read_text())["texts"]
        alone = np.array([self.model.embed([t])[0] for t in texts])
        together = np.array(self.model.embed(list(reversed(texts))))[::-1]
        self.assertTrue(((alone * together).sum(axis=1) >= 0.999999).all())

    def test_a_long_text_is_cut_at_512_tokens(self):
        long = " ".join(["token"] * 3000)
        self.assertGreater(float(np.dot(self.model.embed_query(long), self.model.embed_query(long + " more"))), 0.9999)

    def test_another_revision_is_refused(self):
        folder = tempfile.mkdtemp(prefix="engm")
        self.addCleanup(shutil.rmtree, folder, True)
        target = embedder.granite_dir(folder)
        os.makedirs(target)
        manifest = json.loads(open(os.path.join(embedder.granite_dir(MODELS_DIR), "manifest.json")).read())
        manifest["source"]["revision"] = "0" * 40
        with open(os.path.join(target, "manifest.json"), "w") as f:
            json.dump(manifest, f)
        self.assertIsNone(embedder.from_models_dir(folder))
        with self.assertRaises(embedder.ModelUnavailable):
            embedder.GraniteEmbedder(target)

    def test_an_item_is_chunked_and_embedded_with_its_ids(self):
        rows = embedder.embed_item(self.model, "note-7", "\n\n".join("w " * 450 for _ in range(4)), "note")
        self.assertEqual([r["id"] for r in rows], [f"note-7#{n}" for n in range(len(rows))])
        self.assertEqual(len(rows[0]["vector"]), embedder.GRANITE_DIMS)
        self.assertEqual(embedder.index_params(self.model)["model_revision"], embedder.GRANITE_REVISION)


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
