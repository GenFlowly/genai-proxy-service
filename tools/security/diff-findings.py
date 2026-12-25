#!/usr/bin/env python3
"""Fails on the security findings a change introduces, never on the ones already there.

    diff-findings.py <semgrep|bandit|zizmor|actionlint|suppressions> (--staged | --base <ref>) [options]

--staged checks what `git commit` would record (the index) against HEAD, and against
MERGE_HEAD too while a merge is being committed. --base checks HEAD against its merge
base with <ref> (CI); a <ref> that is not in the clone (a new branch, a force push, an
all-zero `before`) falls back to the merge base with --fallback-base. Every input is
read from git: the changed files, the semgrep rules and .semgrepignore. The working
tree and the index are never read through the filesystem or written, so edits other
sessions make while this runs change nothing.

Rules and exemptions: the scan runs the old revision's rules together with the new
revision's, and only the old revision's .semgrepignore skips paths (the new revision's
only when the old one has none, i.e. once, when the guardrails arrive). A change to a rule
or to .semgrepignore can add findings to its own commit or pull request, never hide one.

A finding is new when its rule, file and the first line of its match (whitespace-
insensitive) occur more often in the new version than in every old one. An edit inside
an existing finding, or a moved finding, is not new; another copy of it is.

`suppressions` lists the suppression comments the change adds (nosem, nosemgrep, nosec,
zizmor: ignore, gitleaks:allow). With --strict, each one that does not carry a reason
and a Linear id on the same line (`nosemgrep: <rule> -- <reason> (UA-123)`) blocks.

Exit status: 0 nothing new; 1 new findings; 2 the tool failed or is missing and
--required was given (without --required that only warns), or the base is unknown.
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
DOC_EXTENSIONS = {".md", ".mdx", ".txt", ".rst", ".adoc"}
SUPPRESSION = re.compile(
    r"(?:#|//|/\*|<!--)\s*(nosem(?:grep)?\b|nosec\b|zizmor:\s*ignore|gitleaks:allow)", re.IGNORECASE)
LINEAR_ID = re.compile(r"\b(?!(?:CWE|CVE|GHSA)-)[A-Z][A-Z0-9]{0,9}-\d+\b")
MAX_FILE_BYTES = 2_000_000
ZIZMOR_FINDING_EXITS = {0, 10, 11, 12, 13, 14}
RULE_SET_DIR = "rules-{}"
REGISTRY_CONFIG = re.compile(r"^(p|r|s)/|^https?://|^auto$")


class ToolMissing(Exception):
    pass


class ToolFailed(Exception):
    pass


class UnknownBase(Exception):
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
    if tool == "suppressions":
        return ext.lower() not in DOC_EXTENSIONS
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


def parse_added_lines(diff_text):
    """{path: [(line_number, text)]} for the lines a unified diff (-U0) adds."""
    added, path, line = collections.defaultdict(list), None, 0
    for raw in diff_text.splitlines():
        if raw.startswith("+++ "):
            path = raw[6:] if raw.startswith("+++ b/") else None
        elif raw.startswith("@@"):
            match = re.search(r"\+(\d+)", raw)
            line = int(match.group(1)) if match else 0
        elif raw.startswith("+") and path:
            added[path].append((line, raw[1:]))
            line += 1
    return added


def added_lines(diff_args, paths):
    if not paths:
        return {}
    out = git("diff", *diff_args, "-U0", "--no-color", "--no-ext-diff", "-M", "--", *paths).stdout
    return parse_added_lines(out.decode(errors="replace"))


def read_blobs(specs):
    """{spec: bytes or None} for '<rev>:<path>' specs or blob ids, through one `git cat-file --batch`."""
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


def tree_listing(rev, path):
    """{repo path: blob id} for the files under path at rev ('' is the index)."""
    if rev == "":
        out = git("ls-files", "-s", "-z", "--", path, check=False).stdout.decode(errors="replace")
        listing = {}
        for entry in filter(None, out.split("\0")):
            meta, _, name = entry.partition("\t")
            mode, blob, stage = meta.split()
            if stage == "0" and not mode.startswith("16"):
                listing[name] = blob
        return listing
    out = git("ls-tree", "-r", "-z", rev, "--", path, check=False).stdout.decode(errors="replace")
    listing = {}
    for entry in filter(None, out.split("\0")):
        meta, _, name = entry.partition("\t")
        _, kind, blob = meta.split()
        if kind == "blob":
            listing[name] = blob
    return listing


def scannable(blob):
    return blob is not None and len(blob) <= MAX_FILE_BYTES and b"\0" not in blob[:8000]


def export(root, files):
    for rel, content in files.items():
        target = os.path.join(root, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(content)


def export_listing(root, listing):
    blobs = read_blobs(listing.values())
    export(root, {path: blobs[blob] for path, blob in listing.items() if blobs.get(blob) is not None})


def context_files(tool, rev):
    """What a tool reads besides its targets: the composite actions that
    `uses: ./.github/actions/...` resolves to, and actionlint's config."""
    if tool not in ("zizmor", "actionlint"):
        return {}
    listing = tree_listing(rev, ".github/actions")
    if tool == "actionlint":
        listing.update(tree_listing(rev, ".github/actionlint.yaml"))
    blobs = read_blobs(listing.values())
    return {path: blobs[blob] for path, blob in listing.items() if blobs.get(blob) is not None}


def rule_sets(configs, revs):
    """([[--config path relative to the work dir]], [registry configs]): one entry per distinct
    version of the repo's rule paths across revs, so a rule changed in this change runs in both
    its old and its new form."""
    local = [c for c in configs if not REGISTRY_CONFIG.search(c)]
    registry = [c for c in configs if REGISTRY_CONFIG.search(c)]
    versions = []
    for rev in revs:
        if rev is None:
            continue
        listing = {}
        for config in local:
            listing.update(tree_listing(rev, os.path.normpath(config)))
        if listing and listing not in versions:
            versions.append(listing)
    missing = [c for c in local if not any(path == os.path.normpath(c) or path.startswith(os.path.normpath(c) + "/")
                                           for version in versions for path in version)]
    if missing:
        raise ToolFailed(f"semgrep config {', '.join(missing)} is not in git at {' or '.join(r or 'the index' for r in revs if r is not None)}")
    return versions, local, registry


def rule_key(check_id):
    return re.sub(r"^rules-\d+\.", "", check_id)


def semgrep_errors(out):
    try:
        errors = json.loads(out).get("errors", [])
    except ValueError:
        return ""
    return "\n".join(" ".join(str(e.get("message") or e.get("type") or e).split())[:600] for e in errors[:5])


def run_tool(tool, argv, cwd):
    proc = subprocess.run([RUN_TOOL, tool, *argv], cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = proc.stdout.decode(errors="replace"), proc.stderr.decode(errors="replace")
    if proc.returncode == 127:
        raise ToolMissing(err)
    return proc.returncode, out, err


def scan(tool, workdir, roots, options, rules):
    """{root: [(rule, path, start_line, end_line, message)]} with paths relative to each root."""
    results = {root: [] for root in roots}

    def split(path):
        root, _, rel = os.path.normpath(path).lstrip("./").partition(os.sep)
        return root, rel

    if tool == "semgrep":
        versions, local, registry = rules
        argv = ["scan", "--metrics=off", "--disable-version-check", "--quiet", "--json",
                "--no-git-ignore", "--timeout", "30"]
        for index, _ in enumerate(versions):
            for config in local:
                argv += ["--config", os.path.join(RULE_SET_DIR.format(index), os.path.normpath(config))]
        for config in registry:
            argv += ["--config", config]
        for severity in options.severity:
            argv += ["--severity", severity]
        code, out, err = run_tool("semgrep", argv + sorted(roots), workdir)
        if code not in (0, 1) or not out.strip():
            raise ToolFailed((semgrep_errors(out) or err.strip())[-2000:])
        report = json.loads(out)
        for error in report.get("errors", []):
            if error.get("type") in ("Timeout", "OutOfMemory") or error.get("level") == "error":
                print(f"warning: semgrep {error.get('type')} {error.get('path') or ''} "
                      f"{error.get('rule_id') or ''}".rstrip(), file=sys.stderr)
        seen = set()
        for r in report.get("results", []):
            root, rel = split(r["path"])
            finding = (rule_key(r["check_id"]), rel, r["start"]["line"], r["end"]["line"],
                       r["extra"].get("message", ""))
            if (root,) + finding[:4] not in seen:
                seen.add((root,) + finding[:4])
                results[root].append(finding)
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
            if os.path.exists(os.path.join(cwd, ".github", "actionlint.yaml")):
                argv += ["-config-file", os.path.join(".github", "actionlint.yaml")]
            code, out, err = run_tool("actionlint", argv + targets, cwd)
            if code not in (0, 1):
                raise ToolFailed(err.strip()[-2000:])
            for e in json.loads(out or "[]"):
                results[root].append((e["kind"], os.path.normpath(e["filepath"]), e["line"], e["line"], e["message"]))
    return results


def fingerprint(finding, lines):
    """(rule, path, first line of the match): stable under edits inside a multi-line match."""
    rule, path, start, _, _ = finding
    first = lines[start - 1] if 0 < start <= len(lines) else ""
    return rule, path, " ".join(first.split())


def introduced(new, olds, read_lines):
    """The findings of `new` that no old version accounts for. `olds` is a list of finding lists,
    one per old version; read_lines(version, path) returns that version's lines of path
    (version None is the new one). Each key may occur as often as in the old version that has
    it most often."""
    cache = {}

    def key(version, finding):
        if (version, finding[1]) not in cache:
            cache[(version, finding[1])] = read_lines(version, finding[1])
        return fingerprint(finding, cache[(version, finding[1])])

    baseline = collections.Counter()
    for version, findings in enumerate(olds):
        counts = collections.Counter(key(version, f) for f in findings)
        for k, count in counts.items():
            baseline[k] = max(baseline[k], count)
    seen, fresh = collections.Counter(), []
    for finding in sorted(new, key=lambda f: (f[1], f[2], f[0])):
        k = key(None, finding)
        seen[k] += 1
        if seen[k] > baseline[k]:
            fresh.append(finding)
    return fresh


def justified(text):
    """A suppression carries ` -- <reason>` and a Linear id after its marker."""
    match = SUPPRESSION.search(text)
    rest = text[match.end():] if match else text
    reason = rest.partition(" -- ")[2] if " -- " in rest else ""
    return bool(LINEAR_ID.search(reason)) and bool(LINEAR_ID.sub("", reason).strip(" ()[]-:.,"))


def report_suppressions(diff_args, entries, strict, label):
    paths = sorted(new for new, _ in entries if wanted("suppressions", new))
    unjustified = 0
    in_ci = os.environ.get("GITHUB_ACTIONS") == "true"
    for path, lines in sorted(added_lines(diff_args, paths).items()):
        for line, text in lines:
            if not SUPPRESSION.search(text):
                continue
            shown = text.strip()[:200]
            if justified(text):
                print(f"note: {path}:{line} adds a suppression: {shown}")
                if in_ci:
                    print(f"::notice file={path},line={line},title=suppression added::{shown}")
                continue
            unjustified += 1
            print(f"{'error' if strict else 'warning'}: {path}:{line} adds a suppression without a reason "
                  f"and a Linear id: {shown}")
            if in_ci:
                print(f"::{'error' if strict else 'warning'} file={path},line={line},"
                      f"title=suppression without a reason::{shown}")
    if not unjustified:
        return 0
    print(f"{label}: {unjustified} suppression(s) without `-- <reason> (<Linear id>)` on the same line. "
          "Fix the finding instead; only a person accepts an exception, and says why on that line "
          "(AGENTS.md section 5).")
    return 1 if strict else 0


def resolve_base(base, fallback, label):
    def commit(ref):
        return bool(ref) and not re.fullmatch(r"0+", ref) and \
            git("rev-parse", "-q", "--verify", f"{ref}^{{commit}}", check=False).returncode == 0

    if commit(base):
        merge_base = git("merge-base", base, "HEAD", check=False).stdout.decode().strip()
        if merge_base:
            return merge_base
    if commit(fallback):
        merge_base = git("merge-base", fallback, "HEAD", check=False).stdout.decode().strip()
        if merge_base:
            print(f"{label}: base {base or '(none)'} is not in this clone (a new branch or a force push); "
                  f"comparing with the merge base with {fallback} instead.", file=sys.stderr)
            return merge_base
    raise UnknownBase(f"{label}: neither the base {base or '(none)'} nor {fallback} is in this clone; "
                      f"fetch {fallback} (git fetch origin development) and run again.")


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
    parser.add_argument("tool", choices=["semgrep", "bandit", "zizmor", "actionlint", "suppressions"])
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--staged", action="store_true")
    mode.add_argument("--base")
    parser.add_argument("--fallback-base", default="origin/development",
                        help="compared with when --base is not in the clone (default origin/development)")
    parser.add_argument("--config", action="append", default=[], help="semgrep config (repeatable)")
    parser.add_argument("--severity", action="append", default=[], help="semgrep severity to keep (repeatable)")
    parser.add_argument("--bandit-severity", default="medium")
    parser.add_argument("--bandit-confidence", default="medium")
    parser.add_argument("--zizmor-arg", dest="zizmor_args", action="append", default=[])
    parser.add_argument("--required", action="store_true", help="fail when the tool cannot run")
    parser.add_argument("--strict", action="store_true", help="suppressions: block on unjustified ones")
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
        exempt_rev = "HEAD" if has_head else None
        merge_head = git("rev-parse", "--git-path", "MERGE_HEAD").stdout.decode().strip()
        if os.path.exists(merge_head):
            with open(merge_head) as handle:
                old_revs += [line.strip() for line in handle if line.strip()]
    else:
        try:
            base = resolve_base(options.base, options.fallback_base, label)
        except UnknownBase as failure:
            print(failure, file=sys.stderr)
            return 2
        diff_args, new_rev, old_revs, exempt_rev = [base, "HEAD"], "HEAD", [base], base

    entries = [(new, old) for new, old in changed_files(diff_args) if wanted(options.tool, new)]
    if not entries:
        return 0
    if options.tool == "suppressions":
        return report_suppressions(diff_args, entries, options.strict, label)

    revs = {"new": new_rev, **{f"old{i}": rev for i, rev in enumerate(old_revs)}}
    specs = [f"{new_rev}:{new}" for new, _ in entries]
    specs += [f"{rev}:{path}" for rev in old_revs for pair in entries for path in pair]
    if exempt_rev is not None:
        specs += [f"{exempt_rev}:.semgrepignore", f"{new_rev}:.semgrepignore"]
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
        rules = None
        try:
            if options.tool == "semgrep":
                rules = rule_sets(options.config, [new_rev, exempt_rev])
                for index, listing in enumerate(rules[0]):
                    export_listing(os.path.join(workdir, RULE_SET_DIR.format(index)), listing)
            for name, tree in trees.items():
                export(os.path.join(workdir, name), tree)
                export(os.path.join(workdir, name), context_files(options.tool, revs[name]))
            ignore = blobs.get(f"{exempt_rev}:.semgrepignore") if exempt_rev is not None else None
            if ignore is None and exempt_rev is not None:
                # A base from before the ignore file existed (the change that brings the guardrails
                # in, rule fixtures included): the new revision's file applies, that one time.
                ignore = blobs.get(f"{new_rev}:.semgrepignore")
            if ignore is not None and options.tool == "semgrep":
                for root in [workdir] + [os.path.join(workdir, name) for name in trees]:
                    export(root, {".semgrepignore": ignore})
            results = scan(options.tool, workdir, {name: sorted(tree) for name, tree in trees.items()}, options, rules)
        except (ToolMissing, ToolFailed) as failure:
            return give_up(label, failure, options.required)

        olds = [name for name in trees if name != "new"]

        def read_lines(version, path):
            content = trees["new" if version is None else olds[version]].get(path, b"")
            return content.decode(errors="replace").splitlines()

        fresh = introduced(results["new"], [results[name] for name in olds], read_lines)
        if not fresh:
            return 0
        print(f"\n{label}: {len(fresh)} new finding(s) in this change:")
        for rule, path, line, _, message in fresh:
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
