#!/usr/bin/env python3
"""Every @PublicRoute in the proxy has a row in the public-route table, and every row
marked @PublicRoute has its annotation (AGENTS.md section 0, rule 2).

    check-public-routes.py [--staged] [repo root]

--staged reads the index (the commit hook); otherwise the files under the root.

The table is the one under "## Public routes" in genai-proxy-server/AGENTS.md. Its
"Registered in" column names the Kotlin files (`DesktopReleaseActivity`, `Routing.kt`)
and its "Marked by" column says how semgrep accepts the route:
  @PublicRoute          the file carries @PublicRoute("<reason>") on the registration
  rule allowlist        an infrastructure endpoint the rule itself allows (/health, ...)
  pending (<Linear id>) not annotated yet; the issue adds the annotation
A file with @PublicRoute must appear in a row marked @PublicRoute, and such a row's
files must each carry one. Exit 1 with the mismatches, 2 when the table is missing.
"""

import os
import re
import subprocess
import sys

AGENTS = "genai-proxy-server/AGENTS.md"
SOURCES = "genai-proxy-server/src/main"
ANNOTATION = re.compile(r"^\s*@PublicRoute\s*\(", re.MULTILINE)
LINEAR_ID = re.compile(r"\b[A-Z][A-Z0-9]{0,9}-\d+\b")


def git(*args):
    return subprocess.run(["git", "-c", "core.fsmonitor=false", *args], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True).stdout.decode(errors="replace")


def stem(name):
    return os.path.splitext(os.path.basename(name.strip("` ")))[0]


def annotated_files(sources):
    """{file stem: [function names]} for every @PublicRoute usage. sources: {path: text}."""
    found = {}
    for path, text in sources.items():
        for match in ANNOTATION.finditer(text):
            after = text[match.end():]
            function = re.search(r"\bfun\s+(?:[\w<>?, ]+\.)?(\w+)", after)
            found.setdefault(stem(path), []).append(function.group(1) if function else "?")
    return found


def table_rows(agents_text):
    """[(route, [file stems], marked-by text)] from the public-route table, or None without one."""
    section = re.search(r"^## Public routes.*?(?=^## |\Z)", agents_text, re.MULTILINE | re.DOTALL)
    if not section:
        return None
    lines = [line for line in section.group(0).splitlines() if line.strip().startswith("|")]
    if len(lines) < 2:
        return None
    header = [cell.strip().lower() for cell in lines[0].strip().strip("|").split("|")]
    try:
        registered, marked = header.index("registered in"), header.index("marked by")
    except ValueError:
        return None
    rows = []
    for line in lines[2:]:
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) <= max(registered, marked):
            continue
        files = [stem(name) for name in re.findall(r"`([^`]+)`", cells[registered])]
        rows.append((cells[0], files, cells[marked]))
    return rows


def problems(sources, agents_text):
    rows = table_rows(agents_text)
    if rows is None:
        return None
    usages = annotated_files(sources)
    found = []
    listed = {}
    for route, files, marked in rows:
        kind = marked.lower()
        for name in files:
            listed.setdefault(name, []).append(kind)
        if "@publicroute" in kind:
            found += [f"{AGENTS}: the row for {route} says {name} carries @PublicRoute, but it does not"
                      for name in files if name not in usages]
        elif kind.startswith("pending"):
            if not LINEAR_ID.search(marked):
                found.append(f"{AGENTS}: the pending row for {route} names no Linear issue")
            found += [f"{AGENTS}: {name} now carries @PublicRoute; mark the row for {route} @PublicRoute"
                      for name in files if name in usages]
        elif kind == "rule allowlist":
            found += [f"{AGENTS}: {name} carries @PublicRoute; mark the row for {route} @PublicRoute"
                      for name in files if name in usages]
        else:
            found.append(f"{AGENTS}: the row for {route} has an unknown 'Marked by' value {marked!r}")
    for name, functions in sorted(usages.items()):
        if not any("@publicroute" in kind for kind in listed.get(name, [])):
            found.append(f"{name}.kt: @PublicRoute on {', '.join(functions)} has no row marked @PublicRoute in "
                         f"the public-route table of {AGENTS}")
    return found


def read_staged():
    found = subprocess.run(["git", "-c", "core.fsmonitor=false", "grep", "--cached", "-l", "-z", "-e", "@PublicRoute",
                            "--", f"{SOURCES}/*.kt"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    hits = found.stdout.decode(errors="replace").split("\0") if found.returncode == 0 else []
    sources = {p: git("show", f":{p}") for p in hits if p}
    return sources, git("show", f":{AGENTS}")


def read_tree(root):
    sources = {}
    for directory, _, names in os.walk(os.path.join(root, SOURCES)):
        for name in names:
            if name.endswith(".kt"):
                path = os.path.join(directory, name)
                with open(path, encoding="utf-8", errors="replace") as handle:
                    text = handle.read()
                if "@PublicRoute" in text:
                    sources[os.path.relpath(path, root)] = text
    with open(os.path.join(root, AGENTS), encoding="utf-8") as handle:
        return sources, handle.read()


def main(argv):
    staged = "--staged" in argv
    args = [a for a in argv if a != "--staged"]
    if staged:
        os.chdir(git("rev-parse", "--show-toplevel").strip())
        sources, agents_text = read_staged()
    else:
        sources, agents_text = read_tree(args[0] if args else ".")
    found = problems(sources, agents_text)
    if found is None:
        print(f"{AGENTS}: no public-route table with 'Registered in' and 'Marked by' columns under "
              "'## Public routes'.")
        return 2
    for problem in found:
        print(problem)
    if found:
        print("Every route that answers without a credential is annotated and listed (AGENTS.md section 0, "
              "rule 2).")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
