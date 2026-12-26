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
# repo rules and their fixtures, the workflow policy and the public-route table
# fail closed. zizmor, actionlint and bandit only warn when the tool cannot run
# here; CI runs them blocking (security-checks.yml). A suppression comment the
# commit adds is a warning here and blocks in CI without a reason and a Linear id.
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

with_yaml() {
  if python3 -c 'import yaml' 2>/dev/null; then
    python3 "$@"
  elif command -v uv >/dev/null 2>&1; then
    uv run --quiet --no-project --with 'pyyaml==6.0.5' python3 "$@"
  else
    echo "workflow policy: skipped here (needs PyYAML or uv); CI runs it on the pull request."
  fi
}

# HEAD's policy script and the staged one, on the staged workflows and actions: a change to
# the script can add checks to its own commit, never drop one.
workflow_policy() {
  local tree="$tmp/policy" status=0 script
  export_staged "$tree" .github/workflows .github/actions || return 2
  for rev in HEAD ""; do
    script="$tmp/policy-${rev:-index}.py"
    git -c core.fsmonitor=false show "$rev:.github/scripts/workflow_policy_check.py" >"$script" 2>/dev/null || continue
    if [ -z "$rev" ] && cmp -s "$script" "$tmp/policy-HEAD.py"; then
      continue
    fi
    echo "${rev:-staged} .github/scripts/workflow_policy_check.py:"
    with_yaml "$script" "$tree" || status=1
  done
  return "$status"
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
if has '^\.github/(workflows|actions|scripts)/'; then
  start "workflow policy" workflow_policy
fi
if has '^genai-proxy-server/(src/main/.*\.kt|AGENTS\.md)$'; then
  start "public-route table" python3 "$tools/check-public-routes.py" --staged
fi
start "suppressions" python3 "$tools/diff-findings.py" suppressions --staged

wait

failed=0
for name in ${names[@]+"${names[@]}"}; do
  status=$(cat "$tmp/$name.status" 2>/dev/null || echo 2)
  if [ "$status" = 0 ] && grep -q '^warning:' "$tmp/$name.log" 2>/dev/null; then
    echo "security check: $name passed, with warnings"
  elif [ "$status" = 0 ]; then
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
