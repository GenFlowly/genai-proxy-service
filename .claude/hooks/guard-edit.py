#!/usr/bin/env python3
"""PreToolUse hook for Edit, Write and MultiEdit: the user confirms (permission
"ask") any edit that changes a security guardrail or adds a suppression
comment. An agent that hits a check fixes the cause; only a person accepts an
exception or changes the checks themselves.
"""

import json
import os
import re
import subprocess
import sys

GUARDRAILS = re.compile(
    r"^(\.semgrep/|\.semgrepignore$|\.pre-commit-config\.yaml$|\.husky/|\.claude/|"
    r"tools/security/|tools/ci/|\.python-version$|\.gitleaks\.toml$|\.gitleaksignore$|\.github/CODEOWNERS$|\.github/scripts/|"
    r"\.github/actionlint\.yaml$|\.github/dependabot\.yml$|"
    r"\.github/workflows/(security-checks|codeql|dependency-review|scorecard|gitleaks)\.yml$|"
    r"AGENTS\.md$|.*/AGENTS\.md$|CLAUDE\.md$|.*/CLAUDE\.md$|SECURITY\.md$|genai-proxy-server/src/main/kotlin/config/PublicRoute\.kt$)"
)
SUPPRESSION = re.compile(r"(#|//|/\*|<!--)\s*(nosem(?:grep)?\b|nosec\b|zizmor:\s*ignore|gitleaks:allow)", re.I)


def relative_to_repo(path):
    directory = os.path.dirname(os.path.abspath(path)) or "."
    while directory and not os.path.isdir(directory):
        directory = os.path.dirname(directory)
    top = subprocess.run(["git", "-C", directory, "rev-parse", "--show-toplevel"],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode().strip()
    if not top:
        return None
    return os.path.relpath(os.path.realpath(os.path.abspath(path)), os.path.realpath(top))


def count(text):
    return len(SUPPRESSION.findall(text or ""))


def added_suppressions(tool, tool_input, path):
    if tool == "Edit":
        return count(tool_input.get("new_string")) > count(tool_input.get("old_string"))
    if tool == "MultiEdit":
        edits = tool_input.get("edits") or []
        return sum(count(e.get("new_string")) for e in edits) > sum(count(e.get("old_string")) for e in edits)
    if tool == "Write":
        try:
            with open(path, encoding="utf-8", errors="replace") as handle:
                before = handle.read()
        except OSError:
            before = ""
        return count(tool_input.get("content")) > count(before)
    return False


def main():
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return 0
    tool = payload.get("tool_name")
    tool_input = payload.get("tool_input") or {}
    path = tool_input.get("file_path") or tool_input.get("notebook_path")
    if tool not in ("Edit", "Write", "MultiEdit", "NotebookEdit") or not path:
        return 0
    rel = relative_to_repo(path)
    if rel is None or rel.startswith(".."):
        return 0

    reasons = []
    if GUARDRAILS.match(rel):
        reasons.append(f"{rel} is part of the repo's security guardrails (AGENTS.md section 3)")
    if added_suppressions(tool, tool_input, path):
        reasons.append("the edit adds a suppression comment (nosem / nosemgrep / nosec / zizmor: ignore / gitleaks:allow);"
                       " only a person accepts an exception, with the reason next to it")
    if not reasons:
        return 0
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "ask",
        "permissionDecisionReason": "Confirm: " + "; ".join(reasons) + ".",
    }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
