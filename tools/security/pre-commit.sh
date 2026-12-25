#!/usr/bin/env bash
# The repo's security checks for .husky/pre-commit, run on what this commit records.
#
# Every check reads the staged files, and the rules and ignore file it applies, from
# git (tools/security/diff-findings.py), so an edit another session makes to the
# shared working tree while the hook runs changes nothing. The pre-commit framework
# is not used here: it compares the working tree before and after each hook and
# fails the commit when anything in it changed. .pre-commit-config.yaml runs the
# same checks by hand.
#
# The checks run in parallel; each prints its report under its name. The semgrep
# repo rules and their fixtures fail closed. zizmor, actionlint and bandit only
# warn when the tool cannot run here; CI runs them blocking (security-checks.yml).
set -uo pipefail

cd "$(git rev-parse --show-toplevel)" || exit 1

changed=$(git -c core.fsmonitor=false diff --cached --name-only --diff-filter=ACMRD)
[ -n "$changed" ] || exit 0

tools=tools/security
tmp=$(mktemp -d "${TMPDIR:-/tmp}/gps-pre-commit.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT
names=()

has() {
  printf '%s\n' "$changed" | grep -Eq "$1"
}

start() {
  local name=$1
  shift
  names+=("$name")
  ( "$@" >"$tmp/$name.log" 2>&1; echo $? >"$tmp/$name.status" ) &
}

# export_staged <dest> <path>...: the index's version of each file under the paths.
export_staged() {
  local dest=$1 entry meta path
  shift
  git -c core.fsmonitor=false ls-files -s -z -- "$@" | while IFS= read -r -d '' entry; do
    meta=${entry%%$'\t'*}
    path=${entry#*$'\t'}
    mkdir -p "$dest/$(dirname "$path")" || return 2
    git -c core.fsmonitor=false cat-file blob "$(echo "$meta" | cut -d' ' -f2)" >"$dest/$path" || return 2
  done
}

rule_fixtures() {
  export_staged "$tmp/rules" .semgrep || return 2
  "$tools/run-tool.sh" semgrep --metrics=off --disable-version-check --quiet --test "$tmp/rules/.semgrep"
}

if has '\.(kt|kts|py|ts|tsx|js|jsx|mjs|cjs|swift|ya?ml)$|(^|/)Dockerfile[^/]*$|\.dockerfile$'; then
  start "semgrep repo rules" python3 "$tools/diff-findings.py" semgrep --staged --required \
    --config .semgrep --label "semgrep repo rules"
fi
if has '^\.semgrep/'; then
  start "semgrep rule fixtures" rule_fixtures
fi
if has '^\.github/(workflows|actions)/'; then
  start "zizmor" python3 "$tools/diff-findings.py" zizmor --staged --zizmor-arg=--min-severity=medium
fi
if has '^\.github/workflows/'; then
  start "actionlint" python3 "$tools/diff-findings.py" actionlint --staged
fi
if has '^(genai-engine|encoding-server|encoding-library)/.*\.py$'; then
  start "bandit" python3 "$tools/diff-findings.py" bandit --staged
fi

wait

failed=0
for name in ${names[@]+"${names[@]}"}; do
  status=$(cat "$tmp/$name.status" 2>/dev/null || echo 2)
  if [ "$status" = 0 ]; then
    echo "security check: $name passed"
  else
    echo "security check: $name FAILED"
    failed=1
  fi
  if [ -s "$tmp/$name.log" ]; then
    sed 's/^/  /' "$tmp/$name.log"
  fi
done

if [ "$failed" != 0 ] && ! command -v uvx >/dev/null 2>&1; then
  cat >&2 <<'EOF'
Tools resolve through tools/security/run-tool.sh with uv; install it once:
  brew install uv        # or: curl -LsSf https://astral.sh/uv/install.sh | sh
EOF
fi
exit "$failed"
