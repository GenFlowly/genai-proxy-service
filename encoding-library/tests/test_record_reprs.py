"""The repr of a record holds no text: it ends up in error messages and logs."""
import dataclasses
import inspect
import unittest
from array import array

from encoding_library.adapters import _hosted, _hosted_batch, text_common, voyage_batch
from encoding_library.core import types
from encoding_library.core.embed import protocol
from encoding_library.core.net import transport
from encoding_library.core.pipeline import batch, progress, stores

SECRET = "my diagnosis"
VECTOR = [0.123456, 0.654321]
REF = types.ChunkRef("partition", "memory", "key", 3)
RECORDS = (
    types.Doc("partition", "memory", "key", SECRET, meta={"title": SECRET}),
    types.Chunk(0, SECRET),
    types.StoredChunk(REF, SECRET, meta={"title": SECRET}),
    types.TextHit(types.StoredChunk(REF, SECRET), 1.0, 2),
    types.VectorRow("key", 0, VECTOR, text=SECRET, meta={"title": SECRET}),
    types.VectorHit(REF, 0.5, meta={"title": SECRET}),
    types.Hit(REF, SECRET, meta={"title": SECRET}),
    types.Item("partition", "memory", "key", SECRET, SECRET, meta={"client": SECRET}),
    types.SearchResult([types.Item("partition", "memory", "key", SECRET, SECRET)], [types.Hit(REF, SECRET)], "hybrid"),
    transport.HttpResponse(400, SECRET.encode(), {"x-request": SECRET}),
    protocol.EmbedResult([VECTOR], tokens=4),
    protocol.BatchInput("id", SECRET),
    protocol.BatchResult("id", VECTOR),
    _hosted.EmbedCall("/v1/embeddings", {"input": [SECRET]}, len),
    _hosted_batch.Line("id", {"data": [{"embedding": VECTOR}], "input": SECRET}),
    batch.Embedded([[VECTOR]]),
    progress._Part(1, 0.0, 1, "model", SECRET.encode(), 1, 2, array("f", VECTOR)),
    text_common.Row(0, SECRET, (SECRET,), SECRET),
    text_common.Phrase(SECRET),
    text_common.Plan((SECRET,), True, (text_common.Phrase(SECRET),), (SECRET,)),
)
# Fields of these names hold a customer's words, or numbers made from them, whatever record they are in.
TEXT_FIELDS = {"text", "title", "snippet", "meta", "content", "headers", "body", "vector", "vectors", "idents", "lexeme",
               "terms", "words", "texts", "numbers"}
COUNTS = {int, float}


class RecordReprTest(unittest.TestCase):
    def test_no_record_shows_what_it_holds(self):
        for record in RECORDS:
            with self.subTest(type(record).__name__):
                for shown in (repr(record), str(record), f"{[record]}"):
                    for private in (SECRET, "diagnosis", "0.123456", "0.654321"):
                        self.assertNotIn(private, shown)

    def test_a_record_still_says_which_one_it_is(self):
        self.assertEqual(repr(types.Chunk(3, SECRET)), "Chunk(n=3)")
        self.assertEqual(repr(transport.HttpResponse(429, b"slow down")), "HttpResponse(status=429)")
        self.assertIn("key='key', version=0", repr(types.Doc("partition", "memory", "key", SECRET)))

    def test_no_field_that_holds_text_is_shown(self):
        for module in (types, protocol, transport, text_common, _hosted, _hosted_batch, voyage_batch, batch, progress, stores):
            for name, record in inspect.getmembers(module, dataclasses.is_dataclass):
                if record.__module__ != module.__name__:
                    continue
                for field in dataclasses.fields(record):
                    if field.name in TEXT_FIELDS and field.type not in COUNTS:
                        with self.subTest(record=name, field=field.name):
                            self.assertFalse(field.repr)


if __name__ == "__main__":
    unittest.main()
