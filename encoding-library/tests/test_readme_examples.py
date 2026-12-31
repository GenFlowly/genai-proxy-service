"""README.md against the code: its Python blocks run, in order, as one program,
and its configuration table holds every variable core/config.py reads, with
that variable's default."""
import pathlib
import re
import socket
import sys
import unittest
from unittest import mock

LIBRARY = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LIBRARY / "tests"))

from encoding_library.core import RagConfig, metrics  # noqa: E402
from encoding_library.core.chunk import recursive  # noqa: E402

README = (LIBRARY / "README.md").read_text(encoding="utf-8")
CONFIG = (LIBRARY / "src" / "encoding_library" / "core" / "config.py").read_text(encoding="utf-8")

_BLOCK = re.compile(r"^```python\n(.*?)^```$", re.MULTILINE | re.DOTALL)
_VARIABLE = re.compile(r"RAG_[A-Z]+(?:_[A-Z]+)*")
_ROW = re.compile(r"^\| `(RAG_(?!TEST_)[A-Z_]+)` \| (?:`([^`]*)`|(none)) \|", re.MULTILINE)
NO_DEFAULT = "none"


def blocks():
    """(first line in README.md, source) of every Python block."""
    return [(README.count("\n", 0, match.start(1)) + 1, match[1]) for match in _BLOCK.finditer(README)]


def table() -> dict[str, str]:
    return {row[1]: row[2] or row[3] for row in _ROW.finditer(README)}


class ExamplesTest(unittest.TestCase):
    def test_the_page_on_the_package_index_runs_as_it_is(self):
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        recursive.encoding()  # tiktoken may download it the first time
        block, = _BLOCK.findall((LIBRARY / "PYPI.md").read_text(encoding="utf-8"))
        with mock.patch.object(socket.socket, "connect", side_effect=AssertionError("the network")):
            exec(compile(block, "PYPI.md", "exec"), {"__name__": "pypi"})

    def test_every_python_block_runs_and_none_uses_the_network(self):
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        recursive.encoding()  # tiktoken may download it the first time
        namespace = {"__name__": "readme"}
        found = blocks()
        self.assertGreater(len(found), 5)
        with mock.patch.object(socket.socket, "connect", side_effect=AssertionError("an example used the network")):
            for line, source in found:
                exec(compile("\n" * (line - 1) + source, str(LIBRARY / "README.md"), "exec"), namespace)
        cases = [value for value in namespace.values() if isinstance(value, type) and issubclass(value, unittest.TestCase)]
        self.assertTrue(cases)
        for case in cases:
            result = unittest.TestResult()
            unittest.defaultTestLoader.loadTestsFromTestCase(case).run(result)
            self.assertGreater(result.testsRun, 0)
            self.assertTrue(result.wasSuccessful(), result.failures + result.errors)


class ConfigurationTableTest(unittest.TestCase):
    def test_the_table_holds_the_variables_config_reads_and_no_other(self):
        self.assertEqual(set(table()), set(_VARIABLE.findall(CONFIG)))

    def test_every_default_is_the_one_the_code_has(self):
        for variable, default in table().items():
            with self.subTest(variable=variable):
                if default != NO_DEFAULT:
                    self.assertEqual(RagConfig.from_env({variable: default}), RagConfig())

    def test_a_variable_without_a_default_has_none_in_the_code(self):
        without = {variable for variable, default in table().items() if default == NO_DEFAULT}
        defaults = RagConfig()
        fields = {variable: variable.removeprefix("RAG_").lower() for variable in without}
        self.assertEqual({variable: getattr(defaults, field) or None for variable, field in fields.items()},
                         dict.fromkeys(without))


if __name__ == "__main__":
    unittest.main()
