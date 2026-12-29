"""tiktoken_cache/: the token encoding the images and the Mac app's engine carry,
so the chunker counts with no network. It is what export_encoding() writes."""
import hashlib
import json
import os
import tempfile
import unittest

from encoding_library.core.chunk import recursive
from encoding_library.core.registry import ENCODER

CACHE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tiktoken_cache")
TABLE, MANIFEST = ENCODER + recursive.RANKS_SUFFIX, ENCODER + recursive.MANIFEST_SUFFIX
# The manifest holds the sha256 of the table.
MANIFEST_SHA256 = "cfa64572a654f3088d094a0df2746e31fdf988d362c7674344ae1463fb80098a"
TEXT = "The lease ends on 31 March 2026.\n\n  L'été, 東京 😀 <|endoftext|> don't\tx1024\n"


def _read(folder: str, name: str) -> bytes:
    with open(os.path.join(folder, name), "rb") as f:
        return f.read()


class TiktokenCacheTest(unittest.TestCase):
    def test_the_folder_holds_the_chunkers_encoding_and_nothing_else(self):
        self.assertEqual(sorted(os.listdir(CACHE)), sorted([TABLE, MANIFEST]))
        manifest = _read(CACHE, MANIFEST)
        self.assertEqual(hashlib.sha256(manifest).hexdigest(), MANIFEST_SHA256)
        self.assertEqual(hashlib.sha256(_read(CACHE, TABLE)).hexdigest(), json.loads(manifest)["sha256"])

    def test_it_counts_as_tiktoken_does(self):
        import tiktoken

        ours, theirs = recursive.encoding(cache_dir=CACHE), tiktoken.get_encoding(ENCODER)
        self.assertEqual(ours.encode_ordinary("hello world"), [31373, 995])
        self.assertEqual(ours.encode_ordinary(TEXT), theirs.encode_ordinary(TEXT))
        self.assertEqual(ours.n_vocab, theirs.n_vocab)

    def test_an_export_today_writes_the_same_files(self):
        with tempfile.TemporaryDirectory() as folder:
            recursive.export_encoding(folder)
            for name in (TABLE, MANIFEST):
                self.assertEqual(_read(folder, name), _read(CACHE, name), name)


if __name__ == "__main__":
    unittest.main()
