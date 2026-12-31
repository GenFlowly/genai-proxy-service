"""
The Dockerfile copies the server's modules by name, so a new local module that
nothing COPYs builds fine, passes these tests (they run from the source tree)
and then fails at import in production. That has happened three times
(http_metrics.py, run_cleanup.py, and the activity package, caught here).
The image builds from the repository's root, so the engine's sources start
with genai-engine/ there.

Run with `python -m unittest tests.test_dockerfile_copies`.
"""
import ast
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
_COPY = re.compile(r"^COPY\s+genai-engine/(\S+)\s+\S+\s*$")


def _copied() -> set[str]:
    names = set()
    for line in (ROOT / "Dockerfile").read_text().splitlines():
        match = _COPY.match(line.strip())
        if match:
            names.add(match.group(1).rstrip("/"))
    return names


def _local_top_level() -> set[str]:
    names = {p.stem for p in ROOT.glob("*.py")}
    names |= {p.parent.name for p in ROOT.glob("*/__init__.py")}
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


class DockerfileCopiesTest(unittest.TestCase):
    def test_every_local_module_a_copied_file_imports_is_copied(self):
        copied = _copied()
        local = _local_top_level()
        shipped_files = []
        for name in copied:
            target = ROOT / name
            if target.is_dir():
                shipped_files += list(target.rglob("*.py"))
            elif target.suffix == ".py":
                shipped_files.append(target)
        self.assertTrue(shipped_files, "no COPY lines found")
        missing = {}
        for path in shipped_files:
            for module in _imported_top_level(path) & local:
                if module not in copied and f"{module}.py" not in copied:
                    missing.setdefault(module, []).append(str(path.relative_to(ROOT)))
        self.assertEqual(missing, {}, "imported by shipped code but not copied in the Dockerfile")


class TokenTableTest(unittest.TestCase):
    def test_the_server_is_told_where_the_image_has_the_token_table(self):
        lines = (ROOT / "Dockerfile").read_text().splitlines()
        folder = next(line.split()[2] for line in lines if line.startswith("COPY encoding-library/tiktoken_cache/"))
        self.assertIn(f"ENV RAG_TIKTOKEN_CACHE_DIR={folder.rstrip('/')}", lines)


class BuildContextTest(unittest.TestCase):
    def test_the_context_is_named_folders_without_secrets_or_the_mac_host(self):
        rules = [line for line in (ROOT.parent / ".dockerignore").read_text().splitlines() if line and not line.startswith("#")]
        self.assertEqual(rules[0], "*", "everything is left out unless a line below admits it")
        admitted = [rule[1:] for rule in rules if rule.startswith("!")]
        self.assertEqual([a for a in admitted if a.startswith("genai-engine")],
                         ["genai-engine/engine", "genai-engine/hosts/cloud", "genai-engine/ports", "genai-engine/requirements.lock.txt"])
        after = rules[rules.index("!" + admitted[-1]) + 1:]
        for left_out in ("**/.env", "**/.env.*", "**/tests"):
            self.assertIn(left_out, after)


if __name__ == "__main__":
    unittest.main()
