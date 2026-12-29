#!/usr/bin/env python3
"""One Python version across the repository: the series in the root .python-version.

    check-python-version.py [--staged] [repo root]

--staged reads the index (a commit hook); otherwise the tracked files under the root
(every file under it when the root is not a git checkout).

Every place a tracked file pins a Python version must name that series: a workflow's
`python-version:` (which should be `python-version-file: .python-version`), a
`python:<tag>` image, a CDK `Runtime.PYTHON_3_x`, `requires-python`, `--python-version`
and `--python` on a command line or in a lock's header, a `python3.x` interpreter or
library path, a `cpython-3.x` build and a `cp3xx` wheel ABI, and the interpreter the
Mac engine build pins. Exit 1 with one `file:line: ...` per offender, 2 when
.python-version is missing or is not `major.minor`.

Text that names another version without pinning one goes in ALLOWED, with the reason. A pin that has
yet to move goes in PENDING, with what moves it; an entry that hides nothing any more fails the tests,
so the list only gets shorter.
"""

import os
import re
import subprocess
import sys

VERSION_FILE = ".python-version"
SERIES = re.compile(r"^(\d+)\.(\d+)$")

# Folders that hold other people's code or build output: never ours to pin. Only the walk
# of a root that is not a git checkout needs them; git lists none of them as tracked.
SKIPPED_DIRS = {".git", "node_modules", ".venv", ".venv-mac", "venv", "__pycache__", "cdk.out", "dist", "out",
                "build", "Pods", "DerivedData"}

# Lock data of other ecosystems: package names and URLs there are third-party text.
SKIPPED_NAMES = {"package-lock.json", "Package.resolved", "yarn.lock", "pnpm-lock.yaml"}

# (path pattern, line pattern or None for the whole file, why it is not a pin).
ALLOWED = [
    # This check and its tests spell out the versions they refuse.
    (re.compile(r"^tools/ci/check-python-version\.py$"), None, "the check's own patterns"),
    (re.compile(r"^tools/ci/tests/"), None, "the check's fixtures"),
    # Semgrep rule fixtures: Dockerfiles that are scanned, never built.
    (re.compile(r"^\.semgrep/"), None, "semgrep rule fixtures"),
    # run-tool.sh looks for any arm64 interpreter Homebrew has, to host the pinned tools.
    (re.compile(r"^tools/security/run-tool\.sh$"), re.compile(r"for candidate in .*/opt/homebrew/bin/python3"),
     "a search list of interpreters, not a pin"),
]


# (path pattern, pattern of the offence's text, what ends it): pins that name another version yet.
PENDING = [
    (re.compile(r"^genai-engine/(Dockerfile|requirements(\.lock)?\.txt)$|^\.github/workflows/((dev|prod)-proxy-server|engine-contract-tests)\.yml$"),
     re.compile(r" names 3\.11;"), "the engine's image moves to the repository's Python"),
    (re.compile(r"^genai-engine/hosts/mac/|^desktop-app/|^\.github/workflows/mac-engine-tests\.yml$"),
     re.compile(r" names 3\.11;"), "a Mac release carries the repository's Python"),
    (re.compile(r"^\.github/workflows/publish-encoding-library\.yml$"), re.compile(r"^workflow python-version: "),
     "the library isn't published any more: what is published is tested on every Python it admits"),
    (re.compile(r"^encoding-library/pyproject\.toml$"), re.compile(r"^requires-python: "),
     "no host runs another Python"),
]


def series_of(text):
    """(major, minor) of a .python-version's content, or None."""
    match = SERIES.match(text.strip())
    return (int(match.group(1)), int(match.group(2))) if match else None


def _versions(text):
    return [(int(a), int(b)) for a, b in re.findall(r"(?<![\d.])(\d+)\.(\d+)", text)]


def _setup_python(match, expected):
    value = match.group(1).split("#")[0].strip()
    if "${{" in value:
        return [f"python-version {value} hides the version: use python-version-file: {VERSION_FILE}"]
    if not value:  # A block list: _spelled_out puts the key on each item's line.
        return []
    named = _versions(value)
    if not named:
        return [f"python-version {value} is not the repository's series"]
    return [f"python-version names {a}.{b}" for a, b in named if (a, b) != expected]


_LIST_KEY = re.compile(r"^\s*(?:-\s*)?python-version:\s*(?:#.*)?$")
_LIST_ITEM = re.compile(r"^\s*-\s+(.*)$")


def _spelled_out(path, lines):
    """A workflow's lines, each item of a block list under `python-version:` as `python-version: <item>`."""
    if not path.startswith(".github/"):
        return lines
    out, listed = [], False
    for line in lines:
        item = _LIST_ITEM.match(line) if listed else None
        if _LIST_KEY.match(line):
            listed = True
        elif item:
            line = f"python-version: {item.group(1)}"
        elif line.strip() and not line.lstrip().startswith("#"):
            listed = False
        out.append(line)
    return out


def _one(match, expected):
    major, minor = int(match.group(1)), match.group(2)
    if minor is None:
        return [f"{match.group(0).strip()} names no minor version"]
    return [] if (major, int(minor)) == expected else [f"{match.group(0).strip()} names {major}.{int(minor)}"]


def _abi(match, expected):
    major, minor = int(match.group(1)), int(match.group(2))
    return [] if (major, minor) == expected else [f"{match.group(0)} names {major}.{minor}"]


_CLAUSE = re.compile(r"^(~=|==|!=|<=|>=|<|>)\s*(\d+(?:\.\d+)*)(\.\*)?$")


def _admits(specifier, version):
    """Whether a requires-python specifier admits (major, minor, patch); None when it can't be read."""
    for clause in filter(None, (part.strip() for part in specifier.split(","))):
        match = _CLAUSE.match(clause)
        if not match:
            return None
        operator, wildcard = match.group(1), bool(match.group(3))
        given = tuple(int(part) for part in match.group(2).split("."))
        bound = (given + (0, 0, 0))[:3]
        prefix = version[:len(given)] == given
        if operator == "==":
            ok = prefix if wildcard else version == bound
        elif operator == "!=":
            ok = not prefix if wildcard else version != bound
        elif operator == "~=":
            if len(given) < 2:
                return None
            ok = version >= bound and version[:len(given) - 1] == given[:-1]
        elif operator == ">=":
            ok = version >= bound
        elif operator == "<=":
            ok = version <= bound
        elif operator == ">":
            ok = version > bound
        else:
            ok = version < bound
        if not ok:
            return False
    return True


def _requires(match, expected):
    specifier = match.group(1)
    admitted = set()
    for major in (2, 3, 4):
        for minor in range(0, 40):
            for patch in (0, 1, 99):
                verdict = _admits(specifier, (major, minor, patch))
                if verdict is None:
                    return [f"requires-python {specifier!r} can't be read"]
                if verdict:
                    admitted.add((major, minor))
    if admitted == {expected}:
        return []
    others = sorted(admitted - {expected})
    if expected not in admitted:
        return [f"requires-python {specifier!r} does not admit the repository's series"]
    shown = ", ".join(f"{a}.{b}" for a, b in others[:4]) + (", ..." if len(others) > 4 else "")
    return [f"requires-python {specifier!r} also admits {shown}"]


# (name, path pattern or None for every file, line pattern, what the match says is wrong).
RULES = [
    ("workflow python-version", re.compile(r"^\.github/.*\.ya?ml$"),
     re.compile(r"^\s*(?:-\s*)?python-version:\s*(.*)$"), _setup_python),
    ("workflow PYTHON_VERSION", re.compile(r"^\.github/.*\.ya?ml$"),
     re.compile(r"\bPYTHON_VERSION:\s*['\"]?(\d+)(?:\.(\d+))?"), _one),
    ("python image", None, re.compile(r"(?<![\w.-])python:(\d+)(?:\.(\d+))?"), _one),
    ("CDK runtime", None, re.compile(r"\bPYTHON_(\d)_(\d+)\b"), _one),
    ("requires-python", None, re.compile(r"\b(?:requires-python|python_requires)\s*=\s*['\"]([^'\"]+)['\"]"), _requires),
    ("--python-version", None, re.compile(r"--python-version(?:=|\s+|['\"],\s*)['\"]?(\d+)(?:\.(\d+))?"), _one),
    ("--python", None, re.compile(r"--python(?:=|\s+)['\"]?(\d+)(?:\.(\d+))?(?![\w/])"), _one),
    ("interpreter path", None, re.compile(r"(?<![\w-])(?:lib)?python(\d)\.(\d+)(?!\.?\d)"), _one),
    ("cpython build", None, re.compile(r"\bcpython-(\d)\.(\d+)"), _one),
    ("wheel ABI", None, re.compile(r"(?<![\w-])cp(3)(\d{2})(?![\w])"), _abi),
    ("engine build interpreter", re.compile(r"^desktop-app/scripts/engine/build\.js$"),
     re.compile(r"^\s*version:\s*['\"](\d+)\.(\d+)\.\d+['\"]"), _one),
]


def allowed(path, line):
    return any(paths.search(path) and (lines is None or lines.search(line)) for paths, lines, _ in ALLOWED)


def skipped(path):
    parts = path.split("/")
    return parts[-1] in SKIPPED_NAMES or any(part in SKIPPED_DIRS for part in parts[:-1])


def pending(offence):
    """The first PENDING entry that covers a `path:line: text`, or None."""
    path, _, text = offence.split(":", 2)
    return next((entry for entry in PENDING if entry[0].search(path) and entry[1].search(text.strip())), None)


def problems(files, expected):
    """One `path:line: ...` per pin that names another series and that PENDING doesn't cover."""
    return [offence for offence in offences(files, expected) if not pending(offence)]


def offences(files, expected):
    """One `path:line: ...` per pin that names another series. files: {repo-relative path: text}."""
    found = []
    shown = f"{expected[0]}.{expected[1]}"
    for path in sorted(files):
        if skipped(path):
            continue
        for number, line in enumerate(_spelled_out(path, files[path].splitlines()), 1):
            if "ython" not in line and "PYTHON" not in line and "cp3" not in line and "version:" not in line:
                continue
            if allowed(path, line):
                continue
            for name, paths, pattern, verdict in RULES:
                if paths is not None and not paths.search(path):
                    continue
                for match in pattern.finditer(line):
                    found += [f"{path}:{number}: {name}: {said}; {VERSION_FILE} says {shown}"
                              for said in verdict(match, expected)]
    return found


def git(*args, cwd=None):
    return subprocess.run(["git", "-c", "core.fsmonitor=false", *args], cwd=cwd, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True).stdout


def _text(data):
    return None if b"\0" in data[:8192] else data.decode("utf-8", errors="replace")


def read_staged():
    """({path: text}, .python-version's text or None) from the index."""
    listed = subprocess.run(["git", "-c", "core.fsmonitor=false", "grep", "--cached", "-l", "-z", "-I",
                             "-e", "ython", "-e", "PYTHON", "-e", "cp3"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    paths = [p for p in listed.stdout.decode(errors="replace").split("\0") if p] if listed.returncode == 0 else []
    files = {}
    for path in paths:
        if skipped(path):
            continue
        text = _text(git("show", f":{path}"))
        if text is not None:
            files[path] = text
    try:
        version = git("show", f":{VERSION_FILE}").decode()
    except subprocess.CalledProcessError:
        version = None
    return files, version


def tracked(root):
    """The tracked paths under root, or None when root is not a git checkout."""
    try:
        listed = git("ls-files", "-z", cwd=root)
    except (subprocess.CalledProcessError, OSError):
        return None
    return [p for p in listed.decode(errors="replace").split("\0") if p]


def walked(root):
    paths = []
    for directory, folders, names in os.walk(root):
        folders[:] = [name for name in folders if name not in SKIPPED_DIRS]
        paths += [os.path.relpath(os.path.join(directory, name), root).replace(os.sep, "/") for name in names]
    return paths


def read_tree(root):
    """({path: text}, .python-version's text or None) from the files under root."""
    listed = tracked(root)
    files = {}
    for path in listed if listed is not None else walked(root):
        if skipped(path):
            continue
        try:
            with open(os.path.join(root, path), "rb") as handle:
                text = _text(handle.read())
        except OSError:
            continue
        if text is not None:
            files[path] = text
    try:
        with open(os.path.join(root, VERSION_FILE), encoding="utf-8") as handle:
            version = handle.read()
    except OSError:
        version = None
    return files, version


def main(argv):
    staged = "--staged" in argv
    args = [a for a in argv if a != "--staged"]
    if staged:
        os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
        files, version = read_staged()
    else:
        files, version = read_tree(args[0] if args else ".")
    expected = series_of(version) if version is not None else None
    if expected is None:
        print(f"{VERSION_FILE}: missing, or not one line of major.minor (3.12): it is the repository's one "
              "Python version.")
        return 2
    found = problems(files, expected)
    for problem in found:
        print(problem)
    if found:
        print(f"One Python version across the repository: move {VERSION_FILE} and every pin together. Text that "
              "names a version without pinning one goes in ALLOWED (tools/ci/check-python-version.py) with the "
              "reason.")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
