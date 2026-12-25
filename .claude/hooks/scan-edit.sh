#!/usr/bin/env bash
# PostToolUse hook for Edit, Write and MultiEdit: runs the semgrep repo rules and
# gitleaks on the edited file and hands the findings back to Claude as context.
# It never blocks (the commit hook does that, for new findings only) and stays
# silent when the file is clean or not scanned.
set -uo pipefail

payload=$(cat)
file=$(printf '%s' "$payload" | python3 -c '
import json, sys
data = json.load(sys.stdin)
print((data.get("tool_input") or {}).get("file_path") or "")
' 2>/dev/null)
[ -n "$file" ] && [ -f "$file" ] || exit 0

root=$(git -C "$(dirname "$file")" rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -d "$root/.semgrep" ] || exit 0
rel=$(python3 -c 'import os, sys; print(os.path.relpath(os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])))' "$file" "$root")
case "$rel" in ..*) exit 0 ;; esac

report=""

case "$rel" in
  *.kt|*.kts|*.py|*.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.swift|.github/workflows/*.yml|.github/workflows/*.yaml|.github/actions/*|*Dockerfile*|*.dockerfile)
    semgrep_json=$(cd "$root" && tools/security/run-tool.sh semgrep scan --metrics=off --disable-version-check \
      --quiet --json --timeout 20 --config .semgrep "$rel" 2>/dev/null)
    if [ -n "$semgrep_json" ]; then
      report+=$(printf '%s' "$semgrep_json" | python3 -c '
import json, sys
results = json.load(sys.stdin).get("results", [])
for r in results[:10]:
    message = " ".join(r["extra"].get("message", "").split())[:700]
    rule = r["check_id"].rsplit(".", 1)[-1]
    print("- %s:%s [%s] %s" % (r["path"], r["start"]["line"], rule, message))
if len(results) > 10:
    print("- ... and %d more" % (len(results) - 10))
' 2>/dev/null)
    fi
    ;;
esac

if command -v gitleaks >/dev/null 2>&1; then
  leaks=$(cd "$root" && gitleaks dir "$rel" --no-banner --redact --log-level error --exit-code 0 \
    --report-format json --report-path - 2>/dev/null | python3 -c '
import json, sys
try:
    findings = json.load(sys.stdin) or []
except ValueError:
    findings = []
for f in findings[:5]:
    print("- %s:%s [gitleaks %s] a secret-shaped value; never commit it" % (f.get("File"), f.get("StartLine"), f.get("RuleID")))
' 2>/dev/null)
  [ -n "$leaks" ] && report+=$'\n'"$leaks"
fi

report=$(printf '%s' "$report" | sed '/^$/d')
[ -n "$report" ] || exit 0

python3 -c '
import json, sys
text = ("Security scan of the edited file (semgrep repo rules, gitleaks). Findings that were already "
        "there are listed too; the commit hook blocks only new ones. Fix what this edit introduced:\n"
        + sys.argv[1])
print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": text}}))
' "$report"
exit 0
