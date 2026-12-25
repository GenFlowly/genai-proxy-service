#!/usr/bin/env bash
# The repo's security checks for .husky/pre-commit: .pre-commit-config.yaml run on
# the files this commit changes. Each check reads the staged version of a file
# from git and blocks only on findings the change introduces.
#
# `pre-commit run` without --files stashes unstaged work while it runs, which would
# yank edits out from under other sessions sharing this checkout; with --files it
# never stashes, and the checks never read the working tree.
#
# Without pre-commit (or uvx to fetch it), only the semgrep repo rules run, and they
# fail closed: on a direct push to development they are the last check before the
# deploy, while zizmor, actionlint and bandit also run blocking in CI
# (security-checks.yml).
set -uo pipefail

cd "$(git rev-parse --show-toplevel)" || exit 1

files=()
while IFS= read -r -d '' path; do
  files+=("$path")
done < <(git -c core.fsmonitor=false diff --cached --name-only --diff-filter=ACMR -z)
[ ${#files[@]} -eq 0 ] && exit 0

PRE_COMMIT_VERSION=4.7.0

# .husky/pre-commit has already run gitleaks on the staged changes. SKIP is
# set here, not inherited, so a SKIP=... in the caller's environment can't turn
# a check off.
export SKIP=gitleaks

if command -v pre-commit >/dev/null 2>&1; then
  pre-commit run --hook-stage pre-commit --files "${files[@]}"
  exit $?
fi
if command -v uvx >/dev/null 2>&1; then
  uvx --quiet "pre-commit==$PRE_COMMIT_VERSION" run --hook-stage pre-commit --files "${files[@]}"
  exit $?
fi

cat >&2 <<'EOF'
Neither pre-commit nor uv is installed, so only the semgrep repo rules run here
(zizmor, actionlint and bandit run in CI). Install uv to get every check:
  brew install uv        # or: curl -LsSf https://astral.sh/uv/install.sh | sh
EOF
exec python3 tools/security/diff-findings.py semgrep --staged --required --config .semgrep \
  --label "semgrep repo rules"
