"""Each lambda image copies the handlers and services modules its code
imports: the images COPY files by name, and a module left out builds and
passes these tests (they run from source) but fails in the lambda. The code
an image runs is its CMD handler and each handler file it copies by name
(the CDK points other lambdas of the image at those). The images build from
the repository's root, so a source here starts with encoding-server/."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_COPY = re.compile(r"^COPY\s+encoding-server/(\S+)\s+\S+", re.MULTILINE)
_CMD = re.compile(r'^CMD\s*\[\s*"([\w.]+)\.handler"', re.MULTILINE)
_IMPORT = re.compile(r"^\s*(?:from|import)\s+((?:handlers|services)\.\w+)", re.MULTILINE)
_FROM_PACKAGE = re.compile(r"^\s*from\s+(handlers|services)\s+import\s+(\([^)]*\)|[^\n]*)", re.MULTILINE)


def _imports(source: str) -> list[str]:
    names = _IMPORT.findall(source)
    for package, modules in _FROM_PACKAGE.findall(source):
        names += [f"{package}.{module.split()[0]}" for module in modules.strip("()").split(",") if module.strip()]
    return names


def _module_file(name: str) -> str:
    return name.replace(".", "/") + ".py"


class ImagesCopyTheirImportsTest(unittest.TestCase):
    def test_every_module_an_image_runs_imports_is_in_it(self):
        dockerfiles = sorted(ROOT.glob("Dockerfile.*"))
        self.assertTrue(dockerfiles)
        for dockerfile in dockerfiles:
            text = dockerfile.read_text()
            copied, entries = set(), set(_module_file(m) for m in _CMD.findall(text))
            self.assertTrue(_COPY.findall(text), f"{dockerfile.name} copies nothing from encoding-server/")
            for source in _COPY.findall(text):
                path = ROOT / source
                if path.is_dir():
                    copied.update(p.relative_to(ROOT).as_posix() for p in path.rglob("*.py"))
                elif path.suffix == ".py":
                    copied.add(source)
                    entries.add(source)
            seen, pending = set(), [e for e in entries if e in copied]
            while pending:
                module = pending.pop()
                if module in seen:
                    continue
                seen.add(module)
                for name in _imports((ROOT / module).read_text()):
                    needed = _module_file(name)
                    with self.subTest(image=dockerfile.name, module=module, imports=name):
                        self.assertIn(needed, copied)
                    if needed in copied:
                        pending.append(needed)


if __name__ == "__main__":
    unittest.main()
