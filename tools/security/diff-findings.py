#!/usr/bin/env python3
"""Fails on the security findings a change introduces, never on the ones already there.

    diff-findings.py <semgrep|bandit|zizmor|actionlint> (--staged | --base <ref>) [options]

--staged checks what `git commit` would record (the index) against HEAD, and against
MERGE_HEAD too while a merge is being committed. --base checks HEAD against its merge
base with <ref> (CI). Every version is exported from git into a temporary directory:
the working tree and the index are never touched, so sessions sharing this checkout
are safe (no stash, no checkout).

A finding is new when its rule, file and matched source text (whitespace-insensitive)
occur more often in the new version than in every old one, so a finding on a line the
change only moved is not new. Suppression comments the change adds (nosemgrep, nosec,
zizmor: ignore) are listed so a reviewer sees them.

Exit status: 0 nothing new; 1 new findings; 2 the tool failed or is missing and
--required was given (without --required that only warns).
"""

import argparse
import collections
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
RUN_TOOL = os.path.join(HERE, "run-tool.sh")

SOURCE_EXTENSIONS = {
    ".kt", ".kts", ".java", ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".swift", ".yml", ".yaml", ".json", ".sh", ".go", ".rb", ".tf", ".html",
}
SUPPRESSION = re.compile(r"(#|//|/\*|<!--)\s*(nosemgrep\b|nosec\b|zizmor:\s*ignore|gitleaks:allow)", re.IGNORECASE)
MAX_FILE_BYTES = 2_000_000
ZIZMOR_FINDING_EXITS = {0, 10, 11, 12, 13, 14}


class ToolMissing(Exception):
    pass


class ToolFailed(Exception):
    pass


def git(*args, check=True):
    result = subprocess.run(
        ["git", "-c", "core.fsmonitor=false", *args],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if check and result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {result.stderr.decode(errors='replace').strip()}")
    return result


def wanted(tool, path):
    name = os.path.basename(path)
    ext = os.path.splitext(name)[1]
    if tool == "bandit":
        return ext == ".py"
    if tool == "actionlint":
        return bool(re.match(r"^\.github/workflows/[^/]+\.ya?ml$", path))
    if tool == "zizmor":
        return bool(re.match(r"^\.github/(workflows/[^/]+|actions/.+/action)\.ya?ml$", path))
    return ext in SOURCE_EXTENSIONS or name.startswith("Dockerfile") or name.endswith(".dockerfile")


def changed_files(diff_args):
    """[(new_path, old_path)] for added, copied, modified and renamed files."""
    fields = git("diff", *diff_args, "--name-status", "-z", "-M", "--diff-filter=ACMR").stdout.decode().split("\0")
    entries, i = [], 0
    while i < len(fields) and fields[i]:
        status = fields[i]
        if status[0] in "RC":
            entries.append((fields[i + 2], fields[i + 1] if status[0] == "R" else fields[i + 2]))
            i += 3
        else:
            entries.append((fields[i + 1], fields[i + 1]))
            i += 2
    return entries


def added_lines(diff_args, paths):
    """{path: [(line_number, text)]} for the lines the change adds."""
    if not paths:
        return {}
    out = git("diff", *diff_args, "-U0", "--no-color", "-M", "--", *paths).stdout.decode(errors="replace")
    added, path, line = collections.defaultdict(list), None, 0
    for raw in out.splitlines():
        if raw.startswith("+++ "):
            path = raw[6:] if raw.startswith("+++ b/") else None
        elif raw.startswith("@@"):
            match = re.search(r"\+(\d+)", raw)
            line = int(match.group(1)) if match else 0
        elif raw.startswith("+") and path:
            added[path].append((line, raw[1:]))
            line += 1
    return added


def read_blobs(specs):
    """{'<rev>:<path>': bytes or None} through one `git cat-file --batch`."""
    specs = list(dict.fromkeys(specs))
    if not specs:
        return {}
    data = subprocess.run(
        ["git", "-c", "core.fsmonitor=false", "cat-file", "--batch"],
        input=("\n".join(specs) + "\n").encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ).stdout
    pos, blobs = 0, {}
    for spec in specs:
        end = data.index(b"\n", pos)
        header = data[pos:end].decode(errors="replace")
        pos = end + 1
        if header.endswith((" missing", " ambiguous")):
            blobs[spec] = None
            continue
        _, kind, size = header.rsplit(" ", 2)
        blobs[spec] = data[pos:pos + int(size)] if kind == "blob" else None
        pos += int(size) + 1
    return blobs


def scannable(blob):
    return blob is not None and len(blob) <= MAX_FILE_BYTES and b"\0" not in blob[:8000]


def export(root, files):
    for rel, content in files.items():
        target = os.path.join(root, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(content)


def context_files(tool, rev):
    """What a tool reads besides its targets: the composite actions that
    `uses: ./.github/actions/...` resolves to."""
    if tool not in ("zizmor", "actionlint"):
        return {}
    listing = git("ls-tree", "-r", "-z", "--name-only", rev or "HEAD", "--", ".github/actions", check=False)
    paths = [p for p in listing.stdout.decode().split("\0") if p]
    blobs = read_blobs([f"{rev}:{p}" for p in paths])
    return {p: blobs[f"{rev}:{p}"] for p in paths if blobs.get(f"{rev}:{p}") is not None}


def run_tool(tool, argv, cwd):
    proc = subprocess.run([RUN_TOOL, tool, *argv], cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = proc.stdout.decode(errors="replace"), proc.stderr.decode(errors="replace")
    if proc.returncode == 127:
        raise ToolMissing(err)
    return proc.returncode, out, err


def scan(tool, workdir, roots, options, repo):
    """{root: [(rule, path, start_line, end_line, message)]} with paths relative to each root."""
    results = {root: [] for root in roots}

    def split(path):
        root, _, rel = os.path.normpath(path).lstrip("./").partition(os.sep)
        return root, rel

    if tool == "semgrep":
        argv = ["scan", "--metrics=off", "--disable-version-check", "--quiet", "--json",
                "--no-git-ignore", "--timeout", "30"]
        for config in options.config:
            local = os.path.join(repo, config)
            argv += ["--config", local if os.path.exists(local) else config]
        for severity in options.severity:
            argv += ["--severity", severity]
        code, out, err = run_tool("semgrep", argv + sorted(roots), workdir)
        if code not in (0, 1) or not out.strip():
            raise ToolFailed(err.strip()[-2000:])
        report = json.loads(out)
        for error in report.get("errors", []):
            if error.get("type") in ("Timeout", "OutOfMemory") or error.get("level") == "error":
                print(f"warning: semgrep {error.get('type')} {error.get('path') or ''} "
                      f"{error.get('rule_id') or ''}".rstrip(), file=sys.stderr)
        for r in report.get("results", []):
            root, rel = split(r["path"])
            results[root].append((r["check_id"], rel, r["start"]["line"], r["end"]["line"],
                                  r["extra"].get("message", "")))
        return results

    if tool == "bandit":
        argv = ["-q", "-r", *sorted(roots), "-f", "json", "-c", os.path.join(HERE, "bandit.yaml"),
                "--severity-level", options.bandit_severity, "--confidence-level", options.bandit_confidence]
        code, out, err = run_tool("bandit", argv, workdir)
        if code not in (0, 1) or not out.strip():
            raise ToolFailed(err.strip()[-2000:])
        for r in json.loads(out).get("results", []):
            root, rel = split(r["filename"])
            results[root].append((r["test_id"], rel, r["line_range"][0], r["line_range"][-1],
                                  f"{r['issue_text']} ({r['issue_severity']}/{r['issue_confidence']})"))
        return results

    for root, targets in roots.items():
        cwd = os.path.join(workdir, root)
        if tool == "zizmor":
            argv = ["--offline", "--format", "json", "--no-progress", *options.zizmor_args, *targets]
            code, out, err = run_tool("zizmor", argv, cwd)
            if code not in ZIZMOR_FINDING_EXITS or not out.strip():
                raise ToolFailed(err.strip()[-2000:])
            for finding in json.loads(out):
                if finding.get("ignored"):
                    continue
                locations = finding["locations"]
                primary = next((l for l in locations if l["symbolic"].get("kind") == "Primary"), locations[0])
                path = primary["symbolic"]["key"].get("Local", {}).get("verbatim_path", "")
                span = primary["concrete"]["location"]
                results[root].append((finding["ident"], os.path.normpath(path), span["start_point"]["row"] + 1,
                                      span["end_point"]["row"] + 1,
                                      f"{finding['desc']} ({finding['determinations']['severity']}); {finding['url']}"))
        else:
            argv = ["-format", "{{json .}}", "-shellcheck=", "-pyflakes="]
            config = os.path.join(repo, ".github", "actionlint.yaml")
            if os.path.exists(config):
                argv += ["-config-file", config]
            code, out, err = run_tool("actionlint", argv + targets, cwd)
            if code not in (0, 1):
                raise ToolFailed(err.strip()[-2000:])
            for e in json.loads(out or "[]"):
                results[root].append((e["kind"], os.path.normpath(e["filepath"]), e["line"], e["line"], e["message"]))
    return results


def fingerprint(finding, root):
    rule, path, start, end, _ = finding
    try:
        with open(os.path.join(root, path), "rb") as handle:
            lines = handle.read().decode(errors="replace").splitlines()
    except OSError:
        lines = []
    window = lines[max(start - 1, 0):min(end, start + 20)]
    return rule, path, "\n".join(" ".join(line.split()) for line in window if line.strip())


def give_up(label, failure, required):
    reason = str(failure).strip() or type(failure).__name__
    if isinstance(failure, ToolMissing):
        print(f"{reason}\n{label}: the tool is not available.", file=sys.stderr)
    else:
        print(f"{label}: the tool failed:\n{reason}", file=sys.stderr)
    if required:
        print(f"{label}: blocking, this check is required.", file=sys.stderr)
        return 2
    print(f"{label}: skipped here; CI runs it on the pull request.", file=sys.stderr)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("tool", choices=["semgrep", "bandit", "zizmor", "actionlint"])
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--staged", action="store_true")
    mode.add_argument("--base")
    parser.add_argument("--config", action="append", default=[], help="semgrep config (repeatable)")
    parser.add_argument("--severity", action="append", default=[], help="semgrep severity to keep (repeatable)")
    parser.add_argument("--bandit-severity", default="medium")
    parser.add_argument("--bandit-confidence", default="medium")
    parser.add_argument("--zizmor-arg", dest="zizmor_args", action="append", default=[])
    parser.add_argument("--required", action="store_true", help="fail when the tool cannot run")
    parser.add_argument("--label")
    options = parser.parse_args()
    if options.tool == "semgrep" and not options.config:
        parser.error("semgrep needs --config")
    label = options.label or options.tool

    repo = git("rev-parse", "--show-toplevel").stdout.decode().strip()
    os.chdir(repo)
    has_head = git("rev-parse", "-q", "--verify", "HEAD", check=False).returncode == 0

    if options.staged:
        diff_args = ["--cached"] + (["HEAD"] if has_head else [])
        new_rev, old_revs = "", (["HEAD"] if has_head else [])
        merge_head = git("rev-parse", "--git-path", "MERGE_HEAD").stdout.decode().strip()
        if os.path.exists(merge_head):
            with open(merge_head) as handle:
                old_revs += [line.strip() for line in handle if line.strip()]
    else:
        base = options.base
        if git("rev-parse", "-q", "--verify", f"{base}^{{commit}}", check=False).returncode != 0:
            print(f"{label}: base {base} is not in this clone (a new branch or a force push); "
                  "comparing with HEAD's first parent instead.", file=sys.stderr)
            base = "HEAD~1"
        base = git("merge-base", base, "HEAD", check=False).stdout.decode().strip() or base
        diff_args, new_rev, old_revs = [base, "HEAD"], "HEAD", [base]

    entries = [(new, old) for new, old in changed_files(diff_args) if wanted(options.tool, new)]
    if not entries:
        return 0

    revs = {"new": new_rev, **{f"old{i}": rev for i, rev in enumerate(old_revs)}}
    specs = [f"{new_rev}:{new}" for new, _ in entries]
    specs += [f"{rev}:{path}" for rev in old_revs for pair in entries for path in pair]
    specs.append(f"{new_rev}:.semgrepignore")
    blobs = read_blobs(specs)

    trees = {"new": {new: blobs[f"{new_rev}:{new}"] for new, _ in entries if scannable(blobs[f"{new_rev}:{new}"])}}
    if not trees["new"]:
        return 0
    for name, rev in revs.items():
        if name == "new":
            continue
        tree = {}
        for new, old in entries:
            if new not in trees["new"]:
                continue
            blob = blobs.get(f"{rev}:{old}")
            if blob is None:
                blob = blobs.get(f"{rev}:{new}")
            if scannable(blob):
                tree[new] = blob
        if tree:
            trees[name] = tree

    workdir = tempfile.mkdtemp(prefix="gps-diff-findings-")
    try:
        for name, tree in trees.items():
            export(os.path.join(workdir, name), tree)
            export(os.path.join(workdir, name), context_files(options.tool, revs[name]))
        ignore = blobs.get(f"{new_rev}:.semgrepignore")
        if ignore is not None and options.tool == "semgrep":
            for root in [workdir] + [os.path.join(workdir, name) for name in trees]:
                export(root, {".semgrepignore": ignore})
        try:
            results = scan(options.tool, workdir, {name: sorted(tree) for name, tree in trees.items()}, options, repo)
        except (ToolMissing, ToolFailed) as failure:
            return give_up(label, failure, options.required)

        baseline = collections.Counter()
        for name in trees:
            if name == "new":
                continue
            counts = collections.Counter(fingerprint(f, os.path.join(workdir, name)) for f in results[name])
            for key, count in counts.items():
                baseline[key] = max(baseline[key], count)
        seen, introduced = collections.Counter(), []
        for finding in sorted(results["new"], key=lambda f: (f[1], f[2], f[0])):
            key = fingerprint(finding, os.path.join(workdir, "new"))
            seen[key] += 1
            if seen[key] > baseline[key]:
                introduced.append(finding)

        if options.tool != "actionlint":
            for path, lines in added_lines(diff_args, sorted(trees["new"])).items():
                for line, text in lines:
                    if SUPPRESSION.search(text):
                        print(f"note: {path}:{line} adds a suppression: {text.strip()[:160]}")
                        if os.environ.get("GITHUB_ACTIONS") == "true":
                            print(f"::warning file={path},line={line},title=suppression added::{text.strip()[:160]}")

        if not introduced:
            return 0
        print(f"\n{label}: {len(introduced)} new finding(s) in this change:")
        for rule, path, line, _, message in introduced:
            rule_id = rule.rsplit(".", 1)[-1]
            text = " ".join(message.split())[:700]
            print(f"  {path}:{line}  [{rule_id}]  {text}")
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(f"::error file={path},line={line},title={rule_id}::{text}")
        print("Fix the cause (AGENTS.md, and the AGENTS.md of the folder). Findings that were already "
              "there are not counted. Never bypass the hook.")
        return 1
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
