"""The engine's one chunker cuts every text exactly as the Mac app's
TypeScript chunker does (UA-598). tests/fixtures/chunker/chunker_ts.json is
desktop-app/src/search/chunker.ts's output for the cases in it; to record it
again, bundle a script that maps chunkTurn / chunkNote over the cases with
esbuild and run it with node."""
import json
import pathlib
import unittest

from graph import chunker

FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "chunker" / "chunker_ts.json"


class ChunkerParityTest(unittest.TestCase):
    def test_every_case_matches_the_typescript_chunker(self):
        cases = json.loads(FIXTURE.read_text())
        self.assertGreaterEqual(len(cases), 10)
        for i, case in enumerate(cases):
            cut = chunker.chunk_note if case["kind"] == "note" else chunker.chunk_turn
            got = [{"text": c.text, "tokens": c.tokens} for c in cut(case["text"])]
            self.assertEqual(got, case["chunks"], f"case {i}")

    def test_chunk_ids_are_the_item_and_the_chunk_number(self):
        text = "\n\n".join("p" * 900 for _ in range(5))
        chunks = chunker.chunk_item("conv-1:msg-2", text)
        self.assertEqual([c["id"] for c in chunks], ["conv-1:msg-2#0", "conv-1:msg-2#1", "conv-1:msg-2#2"])
        self.assertEqual(chunks, chunker.chunk_item("conv-1:msg-2", text))
        self.assertTrue(all(len(c["text"]) <= chunker.CHUNK_CHARS for c in chunks))

    def test_an_emoji_counts_as_javascript_counts_it(self):
        self.assertEqual(chunker.estimate_tokens("😀😀"), 1)
        self.assertEqual(len(chunker.chunk_turn("😀" * 1001)), 2)

    def test_the_parameters_stored_with_an_index(self):
        self.assertEqual(chunker.PARAMS, {"chunker": "paragraph-pack/v1", "chunk_chars": 2000,
                                          "note_whole_chars": 2000, "overlap": 0})


if __name__ == "__main__":
    unittest.main()
