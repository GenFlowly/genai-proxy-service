#!/usr/bin/env bash
# PostToolUse hook for Edit, Write and MultiEdit: runs the semgrep repo rules for the
# edited file's language and gitleaks on that file, and hands the findings back to
# Claude as context. It runs in the background (async in .claude/settings.json), never
# blocks (the commit hook does that, for new findings only) and stays silent when the
# file is clean or not scanned.
#
# The rules come from the index (.semgrep/<language>/*.yaml), so another session's
# half-written rule never breaks it. Files over SCAN_EDIT_MAX_BYTES are skipped, and
# semgrep gets SCAN_EDIT_TIMEOUT seconds.
set -uo pipefail

max_bytes=${SCAN_EDIT_MAX_BYTES:-524288}
limit=${SCAN_EDIT_TIMEOUT:-10}

payload=$(cat)
file=$(printf '%s' "$payload" | python3 -c '
import json, sys
data = json.load(sys.stdin)
print((data.get("tool_input") or {}).get("file_path") or "")
' 2>/dev/null)
[ -n "$file" ] && [ -f "$file" ] || exit 0
[ "$(wc -c <"$file")" -le "$max_bytes" ] || exit 0

root=$(git -C "$(dirname "$file")" rev-parse --show-toplevel 2>/dev/null) || exit 0
rel=$(python3 -c 'import os, sys; print(os.path.relpath(os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])))' "$file" "$root")
case "$rel" in ..*) exit 0 ;; esac

language=""
case "$rel" in
  .github/workflows/*.yml|.github/workflows/*.yaml|.github/actions/*/action.yml|.github/actions/*/action.yaml) language=workflows ;;
  *.kt|*.kts) language=kotlin ;;
  *.py) language=python ;;
  *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs) language=typescript ;;
  *.swift) language=swift ;;
  *Dockerfile*|*.dockerfile) language=docker ;;
esac

report=""
tmp=$(mktemp -d "${TMPDIR:-/tmp}/gps-scan-edit.XXXXXX") || exit 0
trap 'rm -rf "$tmp"' EXIT

if [ -n "$language" ]; then
  rules=0
  while IFS= read -r -d '' entry; do
    path=${entry#*$'\t'}
    case "$path" in *.yaml|*.yml) ;; *) continue ;; esac
    case "$path" in *.test.yaml|*.test.yml) continue ;; esac
    blob=$(echo "${entry%%$'\t'*}" | cut -d' ' -f2)
    git -C "$root" -c core.fsmonitor=false cat-file blob "$blob" >"$tmp/$(basename "$path")" && rules=$((rules + 1))
  done < <(git -C "$root" -c core.fsmonitor=false ls-files -s -z -- ".semgrep/$language" 2>/dev/null)
  if [ "$rules" -gt 0 ]; then
    semgrep_json=$(cd "$root" && perl -e 'alarm shift; exec @ARGV' "$limit" \
      tools/security/run-tool.sh semgrep scan --metrics=off --disable-version-check --quiet --json \
      --timeout "$limit" --config "$tmp" "$rel" 2>/dev/null)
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
  fi
fi

if command -v gitleaks >/dev/null 2>&1; then
  leaks=$(cd "$root" && perl -e 'alarm shift; exec @ARGV' "$limit" gitleaks dir "$rel" --no-banner --redact \
    --log-level error --exit-code 0 --report-format json --report-path - 2>/dev/null | python3 -c '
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
