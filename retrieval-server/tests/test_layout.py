"""
The split layout (engine/, ports/, hosts/cloud/, hosts/mac/) and the image.

The Dockerfile copies the two source roots flat into /app, so a module the
shipped code imports must be copied under its own top-level name. A new module
in engine/ or hosts/cloud/ that nothing COPYs would import in these tests and
fail in production (tests.test_dockerfile_copies has the history).
"""
import ast
import os
import pathlib
import re
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE_ROOTS = (ROOT / "engine", ROOT / "hosts" / "cloud")
_COPY = re.compile(r"^COPY\s+(?!--from)(\S+)\s+(\S+)\s*$")


def _copies() -> dict[str, pathlib.Path]:
    """Top-level name in /app -> source path."""
    out = {}
    for line in (ROOT / "Dockerfile").read_text().splitlines():
        match = _COPY.match(line.strip())
        if not match:
            continue
        source, dest = ROOT / match.group(1).rstrip("/"), match.group(2).rstrip("/")
        name = source.name if dest in (".", "./") else pathlib.PurePosixPath(dest).name
        out[pathlib.Path(name).stem] = source
    return out


def _local_names() -> dict[str, pathlib.Path]:
    names = {}
    for root in SOURCE_ROOTS:
        for path in root.glob("*.py"):
            if path.name != "__init__.py":
                names[path.stem] = path
        for path in root.glob("*/__init__.py"):
            names[path.parent.name] = path.parent
    names["ports"] = ROOT / "ports"
    return names


def _imported_top_level(path: pathlib.Path) -> set[str]:
    tree = ast.parse(path.read_text(), filename=str(path))
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            out.add(node.module.split(".")[0])
    return out


class ImageLayoutTest(unittest.TestCase):
    def test_every_module_the_image_imports_is_copied_under_its_own_name(self):
        copies = _copies()
        local = _local_names()
        for name, source in copies.items():
            if name in local and source.suffix != ".txt":
                self.assertEqual(source.resolve(), local[name].resolve(), f"/app/{name} comes from the wrong file")
        shipped = []
        for source in copies.values():
            if source.is_dir():
                shipped += list(source.rglob("*.py"))
            elif source.suffix == ".py":
                shipped.append(source)
        missing = {}
        for path in shipped:
            for module in _imported_top_level(path) & set(local):
                if module not in copies:
                    missing.setdefault(module, []).append(str(path.relative_to(ROOT)))
        self.assertEqual(missing, {}, "imported by shipped code but not copied into /app")

    def test_no_module_name_is_in_two_source_roots(self):
        seen = {}
        for root in SOURCE_ROOTS:
            for path in list(root.glob("*.py")) + [p.parent for p in root.glob("*/__init__.py")]:
                if path.name == "__init__.py":
                    continue
                self.assertNotIn(path.stem, seen, f"{path.stem} is in {seen.get(path.stem)} and {root}")
                seen[path.stem] = root


_BLOCKER = """
import importlib, importlib.abc, os, sys
BLOCKED = ("boto3", "botocore", "s3transfer", "pymilvus", "psycopg_pool", "langgraph.checkpoint.postgres")
class Blocker(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if any(name == b or name.startswith(b + ".") for b in BLOCKED):
            raise ImportError("not in this tree: " + name)
sys.meta_path.insert(0, Blocker())
sys.path.insert(0, sys.argv[1])
import engine
names = []
for root, dirs, files in os.walk(engine.ROOT):
    dirs[:] = [d for d in dirs if d != "__pycache__"]
    for f in files:
        if not f.endswith(".py") or (f == "__init__.py" and root == engine.ROOT):
            continue
        rel = os.path.relpath(os.path.join(root, f), engine.ROOT)[:-3].replace(os.sep, ".")
        names.append(rel[:-len(".__init__")] if rel.endswith(".__init__") else rel)
failed = []
for name in sorted(names):
    if name == "runs":
        continue
    try:
        importlib.import_module(name)
    except Exception as e:
        failed.append(f"{name}: {type(e).__name__}: {e}")
print("\\n".join(failed))
print(len(names))
"""


class EngineImportsWithoutCloudLibrariesTest(unittest.TestCase):
    """UA-595: the Mac tree leaves out boto3, pymilvus and the Postgres pool."""

    def test_every_engine_module_imports_without_them(self):
        out = subprocess.run(
            [sys.executable, "-I", "-c", _BLOCKER, str(ROOT)],
            capture_output=True, text=True, timeout=300,
            env={**os.environ, "LITELLM_LOCAL_MODEL_COST_MAP": "True"},
        )
        self.assertEqual(out.returncode, 0, out.stderr[-3000:])
        *failed, count = out.stdout.strip().splitlines()
        self.assertEqual([line for line in failed if line], [])
        self.assertGreater(int(count), 50)

    def test_an_engine_dot_name_is_refused(self):
        import engine

        self.assertEqual(engine.__path__, [])
        with self.assertRaises(ModuleNotFoundError):
            __import__("engine.graph")


if __name__ == "__main__":
    unittest.main()
