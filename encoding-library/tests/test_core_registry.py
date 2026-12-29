import json
import os
import pathlib
import tempfile
import unittest

from encoding_library.core.registry import (
    ChainRegistry, ChunkParams, ManifestRegistry, ModelSpec, StaticRegistry, UnknownModel, spec_from_manifest,
    split_model_id,
)

GRANITE = {
    "id": "granite-embedding-small-english-r2", "dims": 384, "maxTokens": 512, "pooling": "cls",
    "chunkSizeTokens": 450, "chunkOverlapTokens": 50, "floor": 0.5,
    "source": {"repo": "onnx-community/granite", "revision": "1dc7835b"},
    "variants": {"int8": "onnx/model_quantized.onnx"}, "files": [{"path": "tokenizer.json", "size": 1, "sha256": "00"}],
}
QWEN = {
    "id": "qwen3-embedding-0.6b", "dims": 1024, "maxTokens": 32768, "pooling": "last",
    "queryPrefix": "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:",
    "source": {"revision": "c25a394d"}, "variants": {"int8": "onnx/model_quantized.onnx"},
}


class ModelIdTest(unittest.TestCase):
    def test_split(self):
        self.assertEqual(split_model_id("voyage/voyage-4-large"), ("voyage", "voyage-4-large"))
        self.assertEqual(split_model_id("granite-embedding-small-english-r2"), ("onnx", "granite-embedding-small-english-r2"))
        for bad in ("", " ", "/x", "voyage/", None):
            with self.subTest(bad=bad), self.assertRaises(UnknownModel):
                split_model_id(bad)


class ManifestTest(unittest.TestCase):
    def test_a_manifest_becomes_a_spec(self):
        spec = spec_from_manifest(GRANITE, "/models/granite")
        self.assertEqual((spec.vendor, spec.dims, spec.max_tokens, spec.pooling, spec.revision, spec.floor),
                         ("onnx", 384, 512, "cls", "1dc7835b", 0.5))
        self.assertEqual(spec.chunk_params, ChunkParams(450, 50))
        self.assertEqual(spec.extra["model_dir"], "/models/granite")
        self.assertFalse(spec.batch_capable)

    def test_chunk_sizes_default_within_the_model_window(self):
        small = spec_from_manifest({"id": "tiny", "dims": 8, "maxTokens": 256})
        self.assertEqual((small.chunk_size_tokens, small.chunk_overlap_tokens), (256, 51))
        qwen = spec_from_manifest(QWEN)
        self.assertEqual((qwen.chunk_params, qwen.pooling), (ChunkParams(), "last"))
        none = spec_from_manifest({"id": "tiny", "dims": 8, "maxTokens": 256, "chunkOverlapTokens": 0})
        self.assertEqual(none.chunk_overlap_tokens, 0)
        self.assertTrue(qwen.query_prefix.startswith("Instruct:"))
        self.assertIsNone(qwen.document_prefix)

    def test_the_models_the_mac_app_ships_are_cut_as_the_cloud_s_are(self):
        folder = pathlib.Path(__file__).resolve().parents[2] / "desktop-app" / "resources" / "models"
        manifests = sorted(folder.glob("*/manifest.json"))
        self.assertTrue(manifests)
        for path in manifests:
            with self.subTest(model=path.parent.name):
                self.assertEqual(spec_from_manifest(json.loads(path.read_text())).chunk_params, ChunkParams())

    def test_a_manifest_without_the_essentials_is_not_a_model(self):
        for bad in ({}, {"id": "x"}, {"id": "x", "dims": 8}, {"id": "x", "dims": 8, "maxTokens": 0}):
            with self.subTest(bad=bad), self.assertRaises(UnknownModel):
                spec_from_manifest(bad)

    def test_chunk_params_carry_the_splitter_and_encoder(self):
        self.assertEqual(ChunkParams(450, 50).as_dict(),
                         {"splitter": "recursive/v1", "size_tokens": 450, "overlap_tokens": 50, "encoder": "gpt2"})


class RegistriesTest(unittest.TestCase):
    def test_the_models_folder_registry(self):
        with tempfile.TemporaryDirectory() as bundled, tempfile.TemporaryDirectory() as downloaded:
            for root, manifest in ((bundled, GRANITE), (downloaded, QWEN), (downloaded, {**GRANITE, "floor": 0.4})):
                folder = os.path.join(root, manifest["id"])
                os.makedirs(folder, exist_ok=True)
                with open(os.path.join(folder, "manifest.json"), "w") as f:
                    json.dump(manifest, f)
            os.makedirs(os.path.join(bundled, "half-downloaded.partial"))
            with open(os.path.join(bundled, "half-downloaded.partial", "manifest.json"), "w") as f:
                f.write("{not json")
            registry = ManifestRegistry([bundled, downloaded, "/no/such/folder", None])
            self.assertEqual(registry.models(), ["granite-embedding-small-english-r2", "qwen3-embedding-0.6b"])
            self.assertEqual(registry.spec("granite-embedding-small-english-r2").floor, 0.4)
            self.assertEqual(registry.spec("qwen3-embedding-0.6b").extra["model_dir"],
                             os.path.join(downloaded, "qwen3-embedding-0.6b"))
            with self.assertRaises(UnknownModel):
                registry.spec("voyage/voyage-4-large")

    def test_the_same_spec_from_either_registry(self):
        voyage = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=1024,
                           max_tokens=32000, batch_capable=True)
        static = StaticRegistry([voyage])
        chain = ChainRegistry(StaticRegistry(), static)
        self.assertEqual(chain.spec("voyage/voyage-4-large"), static.spec("voyage/voyage-4-large"))
        self.assertEqual(chain.models(), ["voyage/voyage-4-large"])
        with self.assertRaises(UnknownModel):
            chain.spec("openai/none")


if __name__ == "__main__":
    unittest.main()
