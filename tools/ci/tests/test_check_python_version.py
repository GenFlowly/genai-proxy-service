"""tools/ci/check-python-version.py: every pin names the series in .python-version.

    python3 -m unittest discover -s tools/ci/tests -t .
"""

import contextlib
import importlib.util
import io
import os
import tempfile
import unittest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, "tools", "ci", "check-python-version.py")

spec = importlib.util.spec_from_file_location("check_python_version", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

EXPECTED = (3, 12)


def found(path, text, expected=EXPECTED):
    return check.offences({path: text}, expected)


def refused(path, text, expected=EXPECTED):
    """What is left of found() once PENDING has covered what it covers."""
    return check.problems({path: text}, expected)


class RulesTest(unittest.TestCase):
    def assert_one(self, problems, start, said):
        self.assertEqual(len(problems), 1, problems)
        self.assertTrue(problems[0].startswith(start), problems[0])
        self.assertIn(said, problems[0])
        self.assertTrue(problems[0].endswith(".python-version says 3.12"), problems[0])

    def test_a_workflow_that_reads_the_file_passes(self):
        text = "    steps:\n      - uses: actions/setup-python@abc # v5\n        with:\n          python-version-file: .python-version\n"
        self.assertEqual(found(".github/workflows/ci.yml", text), [])

    def test_a_workflow_that_names_another_version_fails_with_its_line(self):
        text = "steps:\n  - uses: actions/setup-python@abc\n    with:\n      python-version: '3.11'\n"
        self.assert_one(found(".github/workflows/ci.yml", text), ".github/workflows/ci.yml:4: workflow python-version:", "names 3.11")

    def test_a_workflow_that_names_the_series_passes_and_a_bare_major_fails(self):
        self.assertEqual(found(".github/workflows/ci.yml", "      python-version: '3.12'\n"), [])
        self.assertEqual(found(".github/workflows/ci.yml", '      python-version: "3.12.4"\n'), [])
        self.assert_one(found(".github/workflows/ci.yml", "      python-version: '3.x'\n"), ".github/workflows/ci.yml:1:", "is not the repository's series")

    def test_a_matrix_fails_once_per_other_version(self):
        text = '      matrix:\n        python-version: ["3.11", "3.12", "3.13"]\n      with:\n        python-version: ${{ matrix.python-version }}\n'
        problems = found(".github/workflows/publish.yml", text)
        self.assertEqual(len(problems), 3, problems)
        self.assertTrue(all(p.startswith(".github/workflows/publish.yml:2:") for p in problems[:2]), problems)
        self.assertIn("names 3.11", problems[0])
        self.assertIn("names 3.13", problems[1])
        self.assertTrue(problems[2].startswith(".github/workflows/publish.yml:4:"), problems)

    def test_a_matrix_written_as_a_block_list_fails_on_each_items_line(self):
        text = ("      matrix:\n        python-version:  # tested\n          - \"3.11\"\n          # the series\n"
                "          - '3.12'\n          - 3.13\n        node:\n          - 3.11\n")
        problems = found(".github/workflows/publish.yml", text)
        self.assertEqual(len(problems), 2, problems)
        self.assertTrue(problems[0].startswith(".github/workflows/publish.yml:3: workflow python-version:"), problems)
        self.assertTrue(problems[1].startswith(".github/workflows/publish.yml:6: workflow python-version:"), problems)

    def test_a_version_behind_an_expression_fails_whatever_it_holds(self):
        text = "matrix:\n  py: ['3.11']\nwith:\n  python-version: ${{ matrix.py }}\n"
        self.assert_one(found(".github/workflows/ci.yml", text), ".github/workflows/ci.yml:4: workflow python-version:", "python-version-file")

    def test_a_workflow_env_version_fails(self):
        self.assert_one(found(".github/workflows/checks.yml", "env:\n  PYTHON_VERSION: '3.11'\n"),
                        ".github/workflows/checks.yml:2: workflow PYTHON_VERSION:", "names 3.11")
        self.assertEqual(found(".github/workflows/checks.yml", "env:\n  PYTHON_VERSION: '3.12'\n"), [])

    def test_a_base_image_of_another_series_fails_pinned_by_digest_or_not(self):
        self.assert_one(found("genai-engine/Dockerfile", "# base\nFROM python:3.11-slim@sha256:" + "a" * 64 + " AS builder\n"),
                        "genai-engine/Dockerfile:2: python image:", "names 3.11")
        self.assert_one(found("encoding-server/Dockerfile.ingestion", "FROM public.ecr.aws/lambda/python:3.13 AS builder\n"),
                        "encoding-server/Dockerfile.ingestion:1: python image:", "names 3.13")
        self.assert_one(found("svc/Dockerfile", "FROM python:3-slim\n"), "svc/Dockerfile:1: python image:", "names no minor version")
        self.assertEqual(found("genai-engine/Dockerfile", "FROM python:3.12-slim@sha256:" + "a" * 64 + "\n"), [])
        self.assertEqual(found("encoding-server/Dockerfile.ingestion", "FROM public.ecr.aws/lambda/python:3.12\n"), [])

    def test_text_that_only_looks_like_an_image_passes(self):
        self.assertEqual(found("a.json", '{"python":"3.11.18","language": "python: 3.11"}\n'), [])
        self.assertEqual(found("a.yml", "  - language: python\n    micropython:1.20\n"), [])

    def test_a_cdk_runtime_of_another_series_fails(self):
        self.assert_one(found("genai-proxy-server-cdk/lib/constants.ts", "export const PYTHON_LAMBDA_RUNTIME = Runtime.PYTHON_3_11;\n"),
                        "genai-proxy-server-cdk/lib/constants.ts:1: CDK runtime:", "names 3.11")
        self.assertEqual(found("genai-proxy-server-cdk/lib/constants.ts", "export const PYTHON_LAMBDA_RUNTIME = Runtime.PYTHON_3_12;\n"), [])

    def test_requires_python_must_admit_the_series_and_no_other(self):
        self.assertEqual(found("encoding-library/pyproject.toml", 'requires-python = ">=3.12,<3.13"\n'), [])
        self.assertEqual(found("encoding-library/pyproject.toml", 'requires-python = "==3.12.*"\n'), [])
        self.assertEqual(found("encoding-library/pyproject.toml", 'requires-python = "~=3.12.0"\n'), [])
        self.assert_one(found("encoding-library/pyproject.toml", '[project]\nrequires-python = ">=3.11"\n'),
                        "encoding-library/pyproject.toml:2: requires-python:", "also admits 3.11, 3.13")
        self.assert_one(found("encoding-library/pyproject.toml", 'requires-python = ">=3.12"\n'),
                        "encoding-library/pyproject.toml:1: requires-python:", "also admits 3.13")
        self.assert_one(found("encoding-library/pyproject.toml", 'requires-python = ">=3.11,<3.12"\n'),
                        "encoding-library/pyproject.toml:1: requires-python:", "does not admit the repository's series")
        self.assert_one(found("pkg/setup.py", "    python_requires='>=3.9',\n"), "pkg/setup.py:1: requires-python:", "also admits 3.9")
        self.assert_one(found("pkg/pyproject.toml", 'requires-python = "three"\n'), "pkg/pyproject.toml:1: requires-python:", "can't be read")

    def test_a_lock_header_compiled_for_another_series_fails(self):
        header = ("# This file was autogenerated by uv via the following command:\n"
                  "#    uv pip compile hosts/mac/requirements.txt --python-version 3.11 --python-platform aarch64-apple-darwin\n"
                  "aiohttp==3.14.5\n")
        self.assert_one(found("genai-engine/hosts/mac/requirements.lock.txt", header),
                        "genai-engine/hosts/mac/requirements.lock.txt:2: --python-version:", "names 3.11")
        self.assertEqual(found("genai-engine/hosts/mac/requirements.lock.txt", header.replace("3.11", "3.12")), [])
        self.assert_one(found("tools/x.sh", "uv pip compile --python-version=3.13 a.in\n"), "tools/x.sh:1: --python-version:", "names 3.13")
        self.assert_one(found("scripts/build.js", "  run(pip, ['--python-version', '3.11', '--abi', abi]);\n"),
                        "scripts/build.js:1: --python-version:", "names 3.11")

    def test_a_venv_made_with_another_series_fails_and_a_path_passes(self):
        self.assert_one(found("desktop-app/README.md", "uv venv --python 3.11 .venv-mac\n"), "desktop-app/README.md:1: --python:", "names 3.11")
        self.assertEqual(found("desktop-app/README.md", "uv venv --python 3.12 .venv-mac\nuv pip install --python .venv-mac/bin/python -r lock\n"), [])
        self.assertEqual(found("tools/x.sh", 'uv run --python "$PY" x\nuv pip install --python /opt/py/bin/python3 -r lock\n'), [])

    def test_an_interpreter_or_library_path_of_another_series_fails(self):
        self.assert_one(found("desktop-app/src/engine/contract.ts", "export const HOST_MODULE = 'hosts.mac';\nexport const PYTHON = 'bin/python3.11';\n"),
                        "desktop-app/src/engine/contract.ts:2: interpreter path:", "names 3.11")
        self.assert_one(found("desktop-app/scripts/engine/x.js", "const SITE = 'lib/python3.11/site-packages';\n"),
                        "desktop-app/scripts/engine/x.js:1: interpreter path:", "names 3.11")
        self.assert_one(found("desktop-app/scripts/engine/x.js", "const PRUNED = ['lib/libpython3.13.dylib'];\n"),
                        "desktop-app/scripts/engine/x.js:1: interpreter path:", "names 3.13")
        self.assert_one(found("template.yaml", "      Runtime: python3.9\n"), "template.yaml:1: interpreter path:", "names 3.9")
        self.assertEqual(found("desktop-app/src/engine/contract.ts", "export const PYTHON = 'bin/python3.12';\n"), [])
        self.assertEqual(found("a.sh", "python3 -m venv .venv\npython3.12 -m venv .venv\n/usr/bin/python3 x.py\n"), [])

    def test_a_cpython_build_or_wheel_abi_of_another_series_fails(self):
        url = "  url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.11.18%2B20261215-aarch64-apple-darwin-install_only.tar.gz',\n"
        self.assert_one(found("desktop-app/scripts/x.js", url), "desktop-app/scripts/x.js:1: cpython build:", "names 3.11")
        self.assertEqual(found("desktop-app/scripts/x.js", url.replace("3.11.18", "3.12.16")), [])
        self.assert_one(found("desktop-app/scripts/x.js", "  '--abi', 'cp311', '--target', site,\n"), "desktop-app/scripts/x.js:1: wheel ABI:", "names 3.11")
        self.assertEqual(found("desktop-app/scripts/x.js", "  '--abi', 'cp312', '--target', site,\n"), [])
        self.assertEqual(found("a.lock", "    --hash=sha256:cp3110aa\n    tokenizers-0.23.3-cp310-abi3-macosx_11_0_arm64.whl\n"), [])

    def test_the_engine_build_pin_follows_the_series(self):
        pin = "const PYTHON = {\n  version: '3.11.18',\n  release: '20261215',\n};\n"
        self.assert_one(found("desktop-app/scripts/engine/build.js", pin), "desktop-app/scripts/engine/build.js:2: engine build interpreter:", "names 3.11")
        self.assertEqual(found("desktop-app/scripts/engine/build.js", pin.replace("3.11.18", "3.12.16")), [])
        self.assertEqual(found("desktop-app/package.js", pin), [])

    def test_the_series_comes_from_the_file_not_the_script(self):
        self.assertEqual(found("genai-engine/Dockerfile", "FROM python:3.13-slim\n", expected=(3, 13)), [])
        self.assertEqual(len(found("genai-engine/Dockerfile", "FROM python:3.12-slim\n", expected=(3, 13))), 1)


class AllowlistTest(unittest.TestCase):
    def test_third_party_folders_and_lock_data_are_not_read(self):
        text = "FROM python:3.9\nbin/python3.8\n"
        for path in ("desktop-app/node_modules/pkg/Dockerfile", "genai-engine/.venv-mac/lib/python3.9/site.py",
                     "genai-engine/.venv/x.py", "genai-proxy-server-cdk/cdk.out/a.json", "desktop-app/package-lock.json"):
            self.assertEqual(found(path, text), [], path)

    def test_the_semgrep_fixtures_and_the_check_itself_are_allowed(self):
        self.assertEqual(found(".semgrep/docker/pip-install-without-hashes.dockerfile", "FROM python:3.11-slim AS builder\n"), [])
        self.assertEqual(found("tools/ci/check-python-version.py", "python:3.11\n"), [])
        self.assertEqual(found("tools/ci/tests/test_check_python_version.py", "python3.11\n"), [])

    def test_only_the_search_line_of_run_tool_is_allowed(self):
        search = "  for candidate in /opt/homebrew/bin/python3 /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.11 /usr/bin/python3; do\n"
        self.assertEqual(found("tools/security/run-tool.sh", search), [])
        pinned = '  python_flag=(--python "${arm64_python:-cpython-3.11-macos-aarch64-none}")\n'
        problems = found("tools/security/run-tool.sh", search + pinned)
        self.assertEqual(len(problems), 1, problems)
        self.assertTrue(problems[0].startswith("tools/security/run-tool.sh:2: cpython build:"), problems[0])
        self.assertEqual(len(found("tools/other.sh", search)), 2)

    def test_every_pending_entry_says_what_ends_it_and_still_covers_an_offence(self):
        """An entry whose work is done must go: it would hide the same pin put back."""
        files, version = check.read_tree(REPO)
        used = [check.pending(offence) for offence in check.offences(files, check.series_of(version))]
        for entry in check.PENDING:
            self.assertTrue(entry[-1].strip(), entry[0].pattern)
            self.assertIn(entry, used, f"covers nothing any more, remove it: {entry[0].pattern}")

    def test_a_pending_file_may_name_the_version_it_leaves_and_no_other(self):
        self.assertEqual(refused("desktop-app/README.md", "bin/python3.11\n"), [])
        self.assertEqual(len(refused("desktop-app/README.md", "bin/python3.10\n")), 1)

    def test_every_allowlist_entry_says_why(self):
        for paths, _, reason in check.ALLOWED:
            self.assertTrue(reason.strip(), paths.pattern)


class VersionFileTest(unittest.TestCase):
    def test_the_file_is_one_line_of_major_minor(self):
        self.assertEqual(check.series_of("3.12\n"), (3, 12))
        for bad in ("", "3\n", "3.12.4\n", "python-3.12\n", "3.12\n3.11\n", ">=3.12\n"):
            self.assertIsNone(check.series_of(bad), bad)


def run_main(root):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        status = check.main([root])
    return status, out.getvalue()


class TreeTest(unittest.TestCase):
    """The script on folders of files, as CI runs it."""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="python-version-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.root, ignore_errors=True))

    def write(self, path, text):
        full = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_a_consistent_folder_passes(self):
        self.write(".python-version", "3.12\n")
        self.write("svc/Dockerfile", "FROM python:3.12-slim\n")
        self.write("svc/node_modules/pkg/Dockerfile", "FROM python:3.8\n")
        self.assertEqual(run_main(self.root), (0, ""))

    def test_an_offender_exits_1_with_its_file_and_line(self):
        self.write(".python-version", "3.12\n")
        self.write("svc/Dockerfile", "# base\nFROM python:3.11-slim\n")
        status, out = run_main(self.root)
        self.assertEqual(status, 1)
        self.assertEqual(out.splitlines()[0], "svc/Dockerfile:2: python image: python:3.11 names 3.11; .python-version says 3.12")

    def test_moving_the_file_alone_fails_on_every_pin_left_behind(self):
        self.write(".python-version", "3.13\n")
        self.write("svc/Dockerfile", "FROM python:3.12-slim\n")
        self.write("app/contract.ts", "export const PYTHON = 'bin/python3.12';\n")
        status, out = run_main(self.root)
        self.assertEqual(status, 1)
        self.assertEqual(len([line for line in out.splitlines() if ".python-version says 3.13" in line]), 2, out)

    def test_a_missing_or_malformed_version_file_exits_2(self):
        self.write("svc/Dockerfile", "FROM python:3.12-slim\n")
        self.assertEqual(run_main(self.root)[0], 2)
        self.write(".python-version", "3.12.4\n")
        self.assertEqual(run_main(self.root)[0], 2)

    def test_a_binary_file_is_not_read(self):
        self.write(".python-version", "3.12\n")
        with open(os.path.join(self.root, "model.bin"), "wb") as handle:
            handle.write(b"\0\0python:3.11\n")
        self.assertEqual(run_main(self.root), (0, ""))


# A pin of another series put back into each place this repository pins Python, in memory:
# (file, the text that is there, the text put in its place, the rule that must report it).
REINTRODUCED = [
    (".github/workflows/dev-proxy-server.yml", "python-version-file: .python-version", "python-version: '3.11'", "workflow python-version"),
    ("genai-engine/Dockerfile", "FROM python:3.12-slim@", "FROM python:3.11-slim@", "python image"),
    ("encoding-server/requirements-index.lock.txt", "--python-version 3.12", "--python-version 3.11", "--python-version"),
    ("genai-engine/requirements.lock.txt", "--python-version 3.12", "--python-version 3.11", "--python-version"),
    ("encoding-server/Dockerfile.index", "FROM public.ecr.aws/lambda/python:3.12", "FROM public.ecr.aws/lambda/python:3.11", "python image"),
    ("genai-proxy-server-cdk/lib/constants.ts", "Runtime.PYTHON_3_12", "Runtime.PYTHON_3_11", "CDK runtime"),
    ("tools/security/requirements.lock", "--python-version 3.12", "--python-version 3.11", "--python-version"),
]


class RepositoryTest(unittest.TestCase):
    """This repository as it is, and with a pin of another series put back."""

    @classmethod
    def setUpClass(cls):
        cls.files, version = check.read_tree(REPO)
        cls.expected = check.series_of(version or "")

    def test_the_repository_names_one_series(self):
        self.assertEqual(self.expected, EXPECTED)
        self.assertEqual(check.problems(self.files, self.expected), [])

    def test_the_script_passes_on_the_repository(self):
        self.assertEqual(run_main(REPO), (0, ""))

    def test_a_reintroduced_pin_fails_with_its_file_and_line(self):
        for path, there, put, rule in REINTRODUCED:
            with self.subTest(path=path):
                text = self.files[path]
                self.assertIn(there, text, f"{path} no longer holds {there!r}: update REINTRODUCED")
                line = text[:text.index(there)].count("\n") + 1
                changed = dict(self.files)
                changed[path] = text.replace(there, put, 1)
                problems = check.problems(changed, self.expected)
                self.assertEqual(len(problems), 1, problems)
                self.assertTrue(problems[0].startswith(f"{path}:{line}: {rule}: "), problems[0])
                self.assertIn("names 3.11" if rule != "requires-python" else "also admits 3.11", problems[0])


if __name__ == "__main__":
    unittest.main()
