"""tests/published_version.py: source that changed under a published number is refused."""
import contextlib
import hashlib
import io
import json
import pathlib
import sys
import tempfile
import unittest
import urllib.error
import zipfile
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import published_version  # noqa: E402


class PublishedVersionTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.library = pathlib.Path(folder.name)
        (self.library / "pyproject.toml").write_text('[project]\nname = "lib"\nversion = "1.2.3"\n')
        (self.library / "src" / "lib").mkdir(parents=True)
        (self.library / "src" / "lib" / "a.py").write_text("one = 1\n")

    def run_with(self, files, digest=None):
        packed = io.BytesIO()
        with zipfile.ZipFile(packed, "w") as wheel:
            for path, text in files.items():
                wheel.writestr(path, text)
        content = packed.getvalue()
        release = json.dumps({"urls": [{"packagetype": "bdist_wheel", "url": "https://files/x.whl", "filename": "x.whl",
                                        "digests": {"sha256": digest or hashlib.sha256(content).hexdigest()}}]}).encode()
        with mock.patch.object(published_version, "fetch", side_effect=[release, content]), \
                contextlib.redirect_stdout(io.StringIO()) as said:
            return published_version.main(self.library), said.getvalue()

    def test_the_same_source_passes(self):
        self.assertEqual(self.run_with({"lib/a.py": "one = 1\n", "lib.dist-info/METADATA": "x"})[0], 0)

    def test_changed_new_and_removed_modules_need_a_new_version(self):
        for name, files in (("changed", {"lib/a.py": "one = 2\n"}), ("new", {}),
                            ("removed", {"lib/a.py": "one = 1\n", "lib/b.py": ""})):
            with self.subTest(name):
                code, said = self.run_with(files)
                self.assertEqual(code, 1)
                self.assertIn("Raise the version", said)

    def test_another_file_than_the_index_names_is_an_error(self):
        with self.assertRaises(ValueError):
            self.run_with({"lib/a.py": "one = 1\n"}, digest="0" * 64)

    def test_a_version_the_index_does_not_have_passes_and_no_other_failure_does(self):
        for code, passes in ((404, True), (503, False)):
            error = urllib.error.HTTPError("https://index", code, "x", {}, None)
            with self.subTest(code), mock.patch.object(published_version, "fetch", side_effect=error), \
                    contextlib.redirect_stdout(io.StringIO()):
                if passes:
                    self.assertEqual(published_version.main(self.library), 0)
                else:
                    self.assertRaises(urllib.error.HTTPError, published_version.main, self.library)


if __name__ == "__main__":
    unittest.main()
