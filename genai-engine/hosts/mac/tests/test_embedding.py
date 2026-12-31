"""Granite on the Mac through encoding_library: the vectors recorded from the
pinned files (ENGINE_TEST_MODELS_DIR names the folder that has them)."""
import json
import pathlib
import unittest

import numpy as np

from encoding_library.adapters.onnx_vendor import OnnxVendor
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


if __name__ == "__main__":
    unittest.main()
