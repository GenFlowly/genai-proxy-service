"""The vendors, each held to the same suite: the in-memory reference, the
hosted ones over a fake of their server, and the local one over a tiny graph."""
import sys
import unittest
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_onnx_vendor as onnx_files  # noqa: E402
import test_vendor_adapters as hosted  # noqa: E402
from conformance.vendor import VendorConformance  # noqa: E402
from encoding_library.adapters.memory import HashBatch, HashVendor  # noqa: E402
from encoding_library.adapters.onnx_vendor import OnnxVendor  # noqa: E402
from encoding_library.adapters.openai import OpenAIVendor  # noqa: E402
from encoding_library.adapters.voyage import VoyageVendor  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402


class HashVendorConformance(VendorConformance, unittest.TestCase):
    adapter = HashVendor
    contextual = True
    model = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=512)

    def make(self):
        return HashVendor(batch=HashBatch()), self.model, None

    def make_unavailable(self):
        return HashVendor(online=False), self.model, None


def _served(sent):
    """The answer of either of Voyage's endpoints."""
    return (hosted.VoyageContextualTest.answer if "inputs" in sent.json else hosted.embeddings_answer)(sent)


class _Hosted(VendorConformance):
    stand_in = "a fake of the vendor's server"
    model: ModelSpec

    def vendor_over(self, transport):
        return self.adapter(transport, backoff=0)

    def make(self):
        return self.vendor_over(hosted.FakeTransport(*[_served] * 50)), self.model, hosted.KEY

    def make_unavailable(self):
        return self.vendor_over(hosted.FakeTransport()), self.model, None


class VoyageVendorConformance(_Hosted, unittest.TestCase):
    adapter = VoyageVendor
    contextual = True
    model = hosted.VOYAGE_SPEC


class OpenAIVendorConformance(_Hosted, unittest.TestCase):
    adapter = OpenAIVendor
    model = hosted.OPENAI_SPEC


@unittest.skipUnless(onnx_files.HAS_RUNTIME and onnx_files.HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class OnnxVendorConformance(VendorConformance, onnx_files._Folder):
    adapter = OnnxVendor

    def make(self):
        return OnnxVendor(), self.model(pooling="mean"), None

    def make_unavailable(self):
        spec = self.model(pooling="mean")
        return OnnxVendor(), replace(spec, extra={**spec.extra, "model_dir": str(self.dir / "absent")}), None


if __name__ == "__main__":
    unittest.main()
