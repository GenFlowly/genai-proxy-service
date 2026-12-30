"""The core and the adapters import without any driver installed, and only
core.config reads the environment."""
import pathlib
import re
import subprocess
import sys
import textwrap
import unittest

SRC = pathlib.Path(__file__).resolve().parents[1] / "src" / "encoding_library"

DRIVERS = ("boto3", "botocore", "pymilvus", "psycopg", "onnxruntime", "tokenizers", "numpy", "voyageai", "openai",
           "requests", "pydantic", "cryptography", "prometheus_client", "langchain_core", "sentence_transformers")
CORE_ONLY_DRIVERS = ("httpx", "tiktoken")

_PROBE = textwrap.dedent("""
    import importlib, pkgutil, sys

    blocked = tuple(sys.argv[2].split(","))

    class Block:
        def find_spec(self, name, path=None, target=None):
            if name.split(".")[0] in blocked:
                raise ImportError(f"blocked driver: {name}")
            return None

    sys.meta_path.insert(0, Block())
    package = importlib.import_module(sys.argv[1])
    names = [package.__name__] + [m.name for m in pkgutil.walk_packages(package.__path__, package.__name__ + ".")]
    for name in names:
        importlib.import_module(name)
    print(len(names))
""")


def _import_all(package: str, blocked) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-c", _PROBE, package, ",".join(blocked)], capture_output=True, text=True,
                          cwd=str(SRC.parent))


class CoreImportsTest(unittest.TestCase):
    def test_core_imports_with_every_driver_absent(self):
        done = _import_all("encoding_library.core", DRIVERS)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        self.assertGreater(int(done.stdout.strip()), 10)

    def test_importing_the_core_package_loads_only_the_standard_library(self):
        probe = ("import sys, encoding_library.core; "
                 "print(','.join(sorted({m.split('.')[0] for m in sys.modules})))")
        done = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, cwd=str(SRC.parent))
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        loaded = set(done.stdout.strip().split(","))
        self.assertEqual(loaded & set(DRIVERS + CORE_ONLY_DRIVERS), set())

    def test_the_package_itself_loads_nothing_else(self):
        probe = "import sys, encoding_library; print([m for m in sys.modules if m.startswith('encoding_library.')])"
        done = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, cwd=str(SRC.parent))
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "[]"), done.stderr[-2000:])

    def test_what_the_hosts_share_needs_the_aws_drivers_alone(self):
        absent = [name for name in DRIVERS if name not in ("boto3", "botocore", "cryptography")]
        done = _import_all("encoding_library.utils", absent)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])

    def test_adapters_import_with_every_driver_absent(self):
        done = _import_all("encoding_library.adapters", DRIVERS)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])

    def test_the_probe_does_block(self):
        done = _import_all("encoding_library.utils", DRIVERS)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("blocked driver", done.stderr)


class EnvironmentTest(unittest.TestCase):
    def test_only_core_config_reads_the_environment(self):
        reads = re.compile(r"os\.environ|os\.getenv|\bgetenv\(|\benviron\b")
        offenders = []
        for folder in ("core", "adapters"):
            for path in sorted((SRC / folder).rglob("*.py")):
                if path.relative_to(SRC).as_posix() == "core/config.py":
                    continue
                if reads.search(path.read_text(encoding="utf-8")):
                    offenders.append(path.relative_to(SRC).as_posix())
        self.assertEqual(offenders, [])


if __name__ == "__main__":
    unittest.main()
