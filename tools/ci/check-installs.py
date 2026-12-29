#!/usr/bin/env python3
"""A build installs what this repository pins, by content, and encoding-library from this checkout.

    check-installs.py [repo root]

Reads the tracked files under the root (every file under it when the root is not a git
checkout) and prints one `file:line: ...` per offender, exit 1.

What an index serves is checked against a hash the repository holds. In a Dockerfile, a
workflow, an action or a script:

* pip installs a lock with --require-hashes and --only-binary=:all: (a source distribution's
  build would fetch its backend unchecked), or asks no index at all (--no-index);
* npm packages come from `npm ci` and run from node_modules/.bin. npx, a global or a plain
  npm install, uvx, pipx, brew, gem and cargo check nothing the repository holds;
* a released file is fetched with its checksum tested in one of the next commands, and no
  download goes into a shell or an interpreter;
* an image is named by digest, and an action that downloads a tool is told which version;

and in the locks themselves every Python pin has a sha256, every npm package an integrity,
and the Gradle wrapper its distribution's sha256.

encoding-library has two rules of its own:

* the distribution's name (genflowly-encoding-library, in any spelling an index takes for
  it) stands in no file outside a comment. A requirement, a lock's pin, a `pip install` or a
  wait for a release would take whatever the index serves under a name this repository no
  longer publishes. A requirement names the folder instead: ../encoding-library[legacy].
* `pip install <path>/encoding-library` carries --no-index, --no-build-isolation and
  --no-deps, and a bare `encoding-library` (pip reads that as a name, and the name is
  somebody else's to register) is refused everywhere.

What is right as it stands goes in ALLOWED (the name) or UNHASHED (an install), with the reason. What
is still to change goes in PENDING, with what ends it; an entry that hides nothing any more fails the
tests, so the list only gets shorter.
"""

import json
import os
import re
import subprocess
import sys

NAME = re.compile(r"(?<![\w.-])genflowly[-_.]+encoding[-_.]+library(?!\w|[-_.]+[a-z])", re.IGNORECASE)

# Folders that hold other people's code or build output, for a root git does not list.
SKIPPED_DIRS = {".git", "node_modules", ".venv", ".venv-mac", "venv", "__pycache__", "cdk.out", "dist", "out",
                "build", "Pods", "DerivedData"}

# (path pattern, line pattern or None for the whole file, why it installs nothing).
ALLOWED = [
    (re.compile(r"^tools/ci/check-installs\.py$"), None, "the check's own patterns"),
    (re.compile(r"^tools/ci/tests/"), None, "the check's fixtures"),
    (re.compile(r"^encoding-library/pyproject\.toml$"),
     re.compile(r'^name = "genflowly-encoding-library"$|^\s*"genflowly-encoding-library\[[\w,-]+\]",$'),
     "the library's own name, and its dev extra naming its other extras"),
    (re.compile(r"^\.github/dependabot\.yml$"), re.compile(r"^\s*- dependency-name: genflowly-encoding-library$"),
     "an update Dependabot must not propose"),
]

# The same for an install that no hash of the repository's covers.
UNHASHED = [
    (re.compile(r"^tools/ci/(check-installs\.py$|tests/)"), None, "the check's own patterns and fixtures"),
    (re.compile(r"^tools/security/(run-tool|pre-commit)\.sh$"), None,
     "a person's machine: uvx at the pinned versions, and how to get uv; CI installs tools/security/requirements.lock"),
    (re.compile(r"^tools/security/oneoff/"), None, "a script a person runs once, from an environment of their own"),
    (re.compile(r"^encoding-library/src/encoding_library/test\.py$"), None, "its text tells a person what to install"),
    (re.compile(r"^genai-engine/tests/fixtures/make_\w+\.py$"), None, "how a person made the committed fixtures"),
    (re.compile(r"^\.github/workflows/component-library-bump\.yml$"),
     re.compile(r'\bnpm install "\$PACKAGE@\$latest" --ignore-scripts\b'),
     "the bump that writes the lock; the workflow policy holds it to @genflowly/ names"),
    (re.compile(r"^encoding-server/Dockerfile\.\w+$"), re.compile(r"^FROM milvus-base:latest$"),
     "the image the step before built from Dockerfile.milvus_base"),
]

# (path pattern, pattern of the offence's text, pattern of its line or None, what ends it): installs that
# don't meet the rules yet.
_NAMED_YET = re.compile(r"^names genflowly[-_]encoding[-_]library,")
_NO_REQUIRE_HASHES = re.compile(r"^pip installs without --require-hashes")
_NO_HASH = re.compile(r" has no --hash:")
_WAITS_FOR_A_RELEASE = re.compile(r'^\s*if pip download -q --no-deps --no-cache-dir --only-binary :all: -d "\$RUNNER_TEMP/encoding-library-probe" \\$')
_PROBE = r'pip install --no-deps "\$RUNNER_TEMP"/encoding-library-probe/genflowly_encoding_library-\*\.whl$'
PENDING = [
    (re.compile(r"^\.github/workflows/(dev|prod)-encoding-server\.yml$|^encoding-server/requirements[^/]*\.txt$"),
     _NAMED_YET, None, "the Lambdas install the library from this checkout"),
    (re.compile(r"^\.github/workflows/(dev|prod)-(encoding|proxy)-server\.yml$|^\.github/workflows/(mac-engine|engine-contract)-tests\.yml$"),
     _NO_REQUIRE_HASHES, _WAITS_FOR_A_RELEASE, "no job waits for a release of the library: each installs it from the checkout"),
    (re.compile(r"^\.github/workflows/(dev|prod)-encoding-server\.yml$"),
     _NO_REQUIRE_HASHES, re.compile(rf"^\s*(?:{_PROBE}|pip install -r requirements\.lock\.txt$)"), "the Lambdas' locks get hashes"),
    (re.compile(r"^encoding-server/Dockerfile\.\w+$"),
     _NO_REQUIRE_HASHES, re.compile(r"^RUN pip install .*-r /tmp/requirements[\w-]*\.lock\.txt\b"), "the Lambdas' locks get hashes"),
    (re.compile(r"^encoding-server/requirements[^/]*\.lock\.txt$"), _NO_HASH, None, "the Lambdas' locks get hashes"),
    (re.compile(r"^encoding-server/Dockerfile\.\w+$"),
     re.compile(r"^public\.ecr\.aws/lambda/python:[\d.]+ has no digest"), None, "the Lambdas' images name their base by digest"),
    (re.compile(r"^\.github/workflows/((dev|prod)-proxy-server|engine-contract-tests)\.yml$|^genai-engine/requirements(\.lock)?\.txt$"),
     _NAMED_YET, None, "the engine installs the library from this checkout"),
    (re.compile(r"^genai-engine/Dockerfile$|^\.github/workflows/engine-contract-tests\.yml$"), re.compile(r"^pip installs without --only-binary"),
     re.compile(r"-r requirements\.lock\.txt\b"), "the engine installs wheels only"),
    (re.compile(r"^\.github/workflows/mac-engine-tests\.yml$|^genai-engine/hosts/mac/requirements(\.lock)?\.txt$"),
     _NAMED_YET, None, "the Mac's engine is built with the library from this checkout"),
    (re.compile(r"^\.github/workflows/mac-engine-tests\.yml$"), _NO_REQUIRE_HASHES,
     re.compile(rf"^\s*(?:{_PROBE}|python -m pip install --upgrade pip$|pip install --no-deps -r hosts/mac/requirements\.lock\.txt$)"),
     "the Mac lock gets hashes"),
    (re.compile(r"^desktop-app/scripts/engine/build\.js$"), _NO_REQUIRE_HASHES, re.compile(r"\['-m', 'pip', 'install', '--no-deps', '--only-binary=:all:', "), "the Mac lock gets hashes"),
    (re.compile(r"^genai-engine/hosts/mac/requirements\.lock\.txt$"), _NO_HASH, None, "the Mac lock gets hashes"),
    (re.compile(r"^\.github/workflows/publish-encoding-library\.yml$"), _NO_REQUIRE_HASHES, None,
     "no host installs the library from an index, so none is published"),
]

# A lock's compile command leaves the library out of the lock by naming it.
_LEFT_OUT = re.compile(r"--no-emit-package[= ]genflowly-encoding-library(?![\w\[=<>~!-])")

# Prose may say the name; a command in it that installs it may not.
_PROSE = re.compile(r"\.mdx?$", re.IGNORECASE)
_COMMENT = re.compile(r"^\s*(#|//|/\*|\*)")
_FETCH = re.compile(r"\b(?:pip3?|uv|pipx|poetry|twine)\b.*\b(?:install|download|wheel|compile|add|sync|run|upload)\b")

_PIP_INSTALL = re.compile(r"\bpip3?['\"]?,?\s+['\"]?install\b")
_FOLDER = re.compile(r"(?<![\w./-])(?:[\w.$~{}-]*/)+encoding-library/?(?:\[[\w,-]*\])?(?=$|[\s'\"`;&|)])")
_BARE = re.compile(r"(?<![\w./-])encoding-library(?:\[[\w,-]*\])?(?=$|[\s'\"`;&|)<>=~!])")
_REQUIREMENTS = re.compile(r"(^|/)(requirements|constraints)[^/]*\.(txt|in)$")
_BUILDS = re.compile(r"(^|/)Dockerfile[^/]*$|^\.github/.*\.ya?ml$|\.(?:sh|bash|js|mjs|cjs|ts|py)$|(^|/)Makefile$")
_OFFLINE = ("--no-index", "--no-build-isolation", "--no-deps")

# Files whose lines a shell runs, against programs that run commands.
_SHELL = re.compile(r"(^|/)Dockerfile[^/]*$|^\.github/.*\.ya?ml$|\.(?:sh|bash)$|(^|/)Makefile$")
_DOCKERFILE = re.compile(r"(^|/)Dockerfile[^/]*$")
_TRAILING_COMMENT = re.compile(r"\s#.*$")

_PIP_FETCH = re.compile(r"""\bpip(?:3(?:\.\d+)?)?['"]?,?(?:\s+['"]?--?[\w=:./-]+['"]?,?)*\s+\[?['"]?(?:install|download|wheel)\b""")
_REQUIRE_HASHES = re.compile(r"--require-hashes\b")
_ONLY_WHEELS = re.compile(r"""--only-binary[=\s'",]+:all:""")
_NO_INDEX = re.compile(r"--no-index\b")
_UNCHECKED_TOOL = re.compile(
    r"(?<![\w./@-])(?:(?:npx|pnpx|bunx|uvx)(?=\s)|(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|exec|x|dlx|create|init)\b"
    r"|uv\s+tool\s+(?:run|install)\b|pipx\s+(?:run|install)\b|(?:brew|gem|cargo)\s+install\b"
    r"|go\s+(?:install|run|get)\s[^\n]*@(?:latest|main|master)\b)")
_INTO_A_SHELL = re.compile(
    r"\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:(?:ba|z|da)?sh\b|python3?\s*(?:-(?:\s|$)|$))"
    r"""|\b(?:ba|z|da)?sh\s+(?:-c\s+)?["']?(?:<\(|\$\()\s*(?:curl|wget)\b""")
_RELEASED_FILE = re.compile(
    r"\b(?:curl|wget)\b.*https?://\S*(?:/releases/download/|\.(?:tar\.\w+|tgz|zip|gz|deb|rpm|pkg|dmg|whl|jar|sh|exe)\b)")
_CHECKSUM = re.compile(r"\b(?:sha(?:256|512)sum|shasum)\b.*(?:\s-c\b|\s--check\b)")
_CHECKSUM_WITHIN = 3
_FROM = re.compile(r"^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?", re.IGNORECASE)
_DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")
_ADD_URL = re.compile(r"^ADD\s+(?!.*--checksum=).*https?://", re.IGNORECASE)

# Actions that download a tool, and the input that says which (None: they check nothing they download).
_USES = re.compile(r"^(\s*)(?:-\s+)?uses:\s*([\w.-]+/[\w.-]+)")
_TOOL_ACTIONS = {"superfly/flyctl-actions": None, "aquasecurity/trivy-action": "version"}

_PYTHON_LOCK = re.compile(r"(^|/)requirements[^/]*\.lock(\.txt)?$")
_PIN = re.compile(r"^[A-Za-z0-9][\w.-]*(?:\[[^\]]*\])?\s*(?:==|@)")
_NPM_LOCK = re.compile(r"(^|/)(package-lock|npm-shrinkwrap)\.json$")
_GRADLE_WRAPPER = re.compile(r"(^|/)gradle-wrapper\.properties$")


def _listed(entries, path, line):
    return any(paths.search(path) and (lines is None or lines.search(line)) for paths, lines, _ in entries)


def pending(offence, files):
    """The first PENDING entry that covers a `path:line: text`, or None."""
    path, number, text = offence.split(":", 2)
    line = files[path].splitlines()[int(number) - 1]
    return next((entry for entry in PENDING if entry[0].search(path) and entry[1].search(text.strip())
                 and (entry[2] is None or entry[2].search(line))), None)


def allowed(path, line):
    return _listed(ALLOWED, path, line)


def skipped(path):
    return any(part in SKIPPED_DIRS for part in path.split("/")[:-1])


def _commands(text):
    """(line number, command) for each line, a line that ends in a backslash joined to the next,
    then split at the shell's separators."""
    start, joined = None, ""
    for number, line in enumerate(text.splitlines(), 1):
        if start is None and _COMMENT.match(line):
            continue
        start = number if start is None else start
        line = _TRAILING_COMMENT.sub("", line)
        if line.rstrip().endswith("\\"):
            joined += line.rstrip()[:-1] + " "
            continue
        for command in re.split(r"&&|\|\||;", joined + line):
            yield start, command
        start, joined = None, ""


def _named(path, text):
    prose = bool(_PROSE.search(path))
    for number, line in enumerate(text.splitlines(), 1):
        rest = _LEFT_OUT.sub("", line)
        if not NAME.search(rest) or allowed(path, line):
            continue
        if _FETCH.search(rest) if prose else not _COMMENT.match(line):
            yield (f"{path}:{number}: names {NAME.search(rest).group(0)}, which an index would answer for: "
                   "install the folder (../encoding-library[<extras>])")


def _installs(path, text):
    if allowed(path, ""):
        return
    if _REQUIREMENTS.search(path):
        for number, line in enumerate(text.splitlines(), 1):
            if not _COMMENT.match(line) and _BARE.match(line.strip()):
                yield f"{path}:{number}: a bare encoding-library is a name for an index: write its path"
        return
    for number, command in _commands(text):
        if not _PIP_INSTALL.search(command):
            continue
        if _BARE.search(command):
            yield f"{path}:{number}: pip reads a bare encoding-library as a name for an index: write its path"
        elif _FOLDER.search(command) and _BUILDS.search(path):
            missing = [flag for flag in _OFFLINE if flag not in command]
            if missing:
                yield f"{path}:{number}: installs encoding-library without {' '.join(missing)}, so pip may ask an index"


def _argument_list(text, start):
    """The text from start to the bracket that closes the list it is in: a program's `['pip', 'install', ...]`."""
    depth = 0
    for at in range(start, len(text)):
        if text[at] in "([{":
            depth += 1
        elif text[at] in ")]}":
            depth -= 1
            if depth < 0:
                return text[start:at]
    return text[start:]


def _pip_fetches(path, text):
    """(line number, the pip command that may ask an index) in a build file."""
    if _SHELL.search(path):
        for number, command in _commands(text):
            if _PIP_FETCH.search(command):
                yield number, command
        return
    for match in _PIP_FETCH.finditer(text):
        line_start = text.rfind("\n", 0, match.start()) + 1
        line_end = text.find("\n", match.end())
        line = text[line_start:line_end if line_end >= 0 else len(text)]
        if not _COMMENT.match(line):
            yield text.count("\n", 0, match.start()) + 1, _argument_list(text, match.start()) if "," in match.group(0) else line


def _unhashed_pip(path, text):
    for number, command in _pip_fetches(path, text):
        if _NO_INDEX.search(command) or _listed(UNHASHED, path, command) or _FOLDER.search(command):
            continue
        if not _REQUIRE_HASHES.search(command):
            yield f"{path}:{number}: pip installs without --require-hashes: install a lock compiled with --generate-hashes"
        elif not _ONLY_WHEELS.search(command):
            yield (f"{path}:{number}: pip installs without --only-binary=:all:, so a source distribution's build "
                   "would fetch its backend unchecked")


def _unhashed_tools(path, text):
    commands = list(_commands(text))
    for at, (number, command) in enumerate(commands):
        if _listed(UNHASHED, path, command.strip()):
            continue
        tool = _UNCHECKED_TOOL.search(command)
        if tool:
            yield (f"{path}:{number}: `{' '.join(tool.group(0).split()[:2])}` installs what no lock of ours covers: "
                   "npm ci from a lock, then node_modules/.bin/<tool> (tools/ci/npm)")
        if _INTO_A_SHELL.search(command):
            yield f"{path}:{number}: runs a download as it comes: fetch a release and test its sha256 first"
        elif _RELEASED_FILE.search(command):
            if not any(_CHECKSUM.search(later) for _, later in commands[at + 1:at + 1 + _CHECKSUM_WITHIN]):
                yield f"{path}:{number}: fetches a released file and tests no sha256 in the next {_CHECKSUM_WITHIN} commands"


def _unhashed_images(path, text):
    stages = {"scratch"}
    for number, command in _commands(text):
        line = command.strip()
        image = _FROM.match(line)
        if image:
            if image.group(1).lower() not in stages and not _DIGEST.search(image.group(1)) and not _listed(UNHASHED, path, line):
                yield f"{path}:{number}: {image.group(1)} has no digest: name it as <image>:<tag>@sha256:<digest>"
            stages.add((image.group(2) or "").lower())
        elif _ADD_URL.match(line):
            yield f"{path}:{number}: ADD fetches a URL without --checksum"


def _tool_actions(path, text):
    lines = text.splitlines()
    for number, line in enumerate(lines, 1):
        uses = _USES.match(line)
        if not uses or uses.group(2) not in _TOOL_ACTIONS:
            continue
        version = _TOOL_ACTIONS[uses.group(2)]
        if version is None:
            yield f"{path}:{number}: {uses.group(2)} downloads its tool unchecked: use ./.github/actions/flyctl"
            continue
        step = []
        for later in lines[number:]:
            if re.match(r"\s*-\s", later):
                break
            step.append(later)
        if not any(re.match(rf"\s+{version}:\s*v?\d+\.\d+\.\d+\s*$", later) for later in step):
            yield f"{path}:{number}: {uses.group(2)} takes the newest tool without an exact `{version}:`"


def _python_lock(path, text):
    pin, hashed = None, True
    for number, line in enumerate(text.splitlines() + ["end==0"], 1):
        if _PIN.match(line):
            if not hashed:
                yield f"{path}:{pin[0]}: {pin[1]} has no --hash: compile the lock with --generate-hashes"
            pin, hashed = (number, line.split()[0]), False
        hashed = hashed or bool(re.search(r"--hash=sha256:[0-9a-f]{64}\b", line))


def _npm_lock(path, text):
    try:
        packages = json.loads(text).get("packages") or {}
    except ValueError:
        yield f"{path}:1: not JSON"
        return
    for name, package in packages.items():
        if package.get("resolved") and not package.get("link") and not package.get("integrity"):
            yield f"{path}:{text.count(chr(10), 0, text.find(json.dumps(name))) + 1}: {name} has no integrity"


def _unhashed(path, text):
    if _BUILDS.search(path):
        yield from _unhashed_pip(path, text)
    if _SHELL.search(path):
        yield from _unhashed_tools(path, text)
    if _DOCKERFILE.search(path):
        yield from _unhashed_images(path, text)
    if path.startswith(".github/"):
        yield from _tool_actions(path, text)
    if _PYTHON_LOCK.search(path):
        yield from _python_lock(path, text)
    if _NPM_LOCK.search(path):
        yield from _npm_lock(path, text)
    if _GRADLE_WRAPPER.search(path) and not re.search(r"^distributionSha256Sum=[0-9a-f]{64}\s*$", text, re.MULTILINE):
        yield f"{path}:1: no distributionSha256Sum, so the wrapper runs whatever Gradle it is served"


def problems(files):
    """One `path:line: ...` per offender that PENDING doesn't cover. files: {repo-relative path: text}."""
    return [offence for offence in offences(files) if not pending(offence, files)]


def offences(files):
    """One `path:line: ...` per offender. files: {repo-relative path: text}."""
    found = []
    for path in sorted(files):
        if skipped(path):
            continue
        if "encoding" in files[path].lower():
            found += _named(path, files[path])
            found += _installs(path, files[path])
        found += _unhashed(path, files[path])
    return found


def tracked(root):
    """The tracked paths under root, or None when root is not a git checkout."""
    try:
        listed = subprocess.run(["git", "-c", "core.fsmonitor=false", "ls-files", "-z"], cwd=root,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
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
    """{path: text} of the text files under root."""
    listed = tracked(root)
    files = {}
    for path in listed if listed is not None else walked(root):
        if skipped(path):
            continue
        try:
            with open(os.path.join(root, path), "rb") as handle:
                data = handle.read()
        except (FileNotFoundError, IsADirectoryError):
            continue
        if b"\0" not in data[:8192]:
            files[path] = data.decode("utf-8", errors="replace")
    return files


def main(argv):
    found = problems(read_tree(argv[0] if argv else "."))
    for line in found:
        print(line)
    if found:
        print(f"\n{len(found)} place(s) install something this repository doesn't pin by content "
              "(.github/AGENTS.md).")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
