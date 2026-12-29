"""How the earlier API loads: `encoding_library` itself loads nothing, and a host that chunks or embeds
loads all it needs for that when it starts, not in its first request."""
import os
import pathlib
import subprocess
import sys
import textwrap
import unittest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")


def _run(code: str) -> str:
    done = subprocess.run([sys.executable, "-c", textwrap.dedent(code)], capture_output=True, text=True, timeout=120,
                          env={**os.environ, "PYTHONPATH": SRC})
    if done.returncode:
        raise AssertionError(done.stderr[-2000:])
    return done.stdout.strip()


class EarlierApiLoadingTest(unittest.TestCase):
    def test_the_first_chunking_imports_nothing_of_ours_nor_the_splitters(self):
        late = _run("""
            import sys
            from encoding_library.utils.embedding_utils import create_chunks
            before = set(sys.modules)
            create_chunks("some words to cut", None, chunking_technique="character", chunk_size=9, chunk_overlap=0)
            print(",".join(sorted(m for m in set(sys.modules) - before
                                  if m.split(".")[0] in ("encoding_library", "langchain_core", "langchain_text_splitters"))))
        """)
        self.assertEqual(late, "")

    def test_the_package_loads_none_of_it(self):
        loaded = _run("""
            import sys, encoding_library
            print(",".join(sorted(m for m in sys.modules if m.startswith(("encoding_library.", "langchain")))))
        """)
        self.assertEqual(loaded, "")

    def test_threads_that_ask_for_the_names_at_once_get_the_same_objects(self):
        out = _run("""
            import threading, encoding_library
            gate, got = threading.Barrier(16), []
            def ask():
                gate.wait()
                got.append(tuple(id(getattr(encoding_library, name)) for name in encoding_library.__all__))
            threads = [threading.Thread(target=ask) for _ in range(16)]
            [t.start() for t in threads]
            [t.join() for t in threads]
            print(len(got), len(set(got)))
        """)
        self.assertEqual(out, "16 1")


if __name__ == "__main__":
    unittest.main()
