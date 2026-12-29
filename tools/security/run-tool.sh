#!/usr/bin/env bash
# Runs a security tool at the version this repo pins, without a global install:
#   tools/security/run-tool.sh <semgrep|zizmor|actionlint|bandit> [args...]
# Resolution order:
#   1. GPS_<TOOL>_BIN (e.g. GPS_SEMGREP_BIN=/path/to/semgrep), when set;
#   2. uvx at the pinned version;
#   3. the tool on PATH (whatever version it is).
# Exit 127 with an install hint when none is available.
# The pins match tools/security/requirements.in (CI installs that lock with hashes,
# and actionlint from its release at the same version).
set -euo pipefail

SEMGREP_VERSION=1.190.0
ZIZMOR_VERSION=1.33.1
ACTIONLINT_PY_VERSION=1.7.12.25
BANDIT_VERSION=1.9.4

tool=${1:?usage: run-tool.sh <semgrep|zizmor|actionlint|bandit> [args...]}
shift

case "$tool" in
  semgrep) package="semgrep==$SEMGREP_VERSION"; exe=semgrep ;;
  zizmor) package="zizmor==$ZIZMOR_VERSION"; exe=zizmor ;;
  actionlint) package="actionlint-py==$ACTIONLINT_PY_VERSION"; exe=actionlint ;;
  bandit) package="bandit==$BANDIT_VERSION"; exe=bandit ;;
  *) echo "run-tool.sh: unknown tool $tool" >&2; exit 2 ;;
esac

override_var="GPS_$(echo "$tool" | tr '[:lower:]' '[:upper:]')_BIN"
override=${!override_var:-}
if [ -n "$override" ]; then
  exec "$override" "$@"
fi

# Semgrep ships no Intel macOS build, and an Intel uv (or a Rosetta shell) picks
# an Intel interpreter: on Apple silicon semgrep needs an arm64 one.
python_flag=()
if [ "$tool" = semgrep ] && [ "$(uname -s)" = Darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
  arm64_python=""
  for candidate in /opt/homebrew/bin/python3 /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 /usr/bin/python3; do
    if [ -x "$candidate" ] && arch -arm64 "$candidate" -c 'import platform, sys; sys.exit(platform.machine() != "arm64")' >/dev/null 2>&1; then
      arm64_python=$candidate
      break
    fi
  done
  python_flag=(--python "${arm64_python:-cpython-3.12-macos-aarch64-none}")
fi

if command -v uvx >/dev/null 2>&1; then
  exec uvx --quiet ${python_flag[@]+"${python_flag[@]}"} --from "$package" "$exe" "$@"
fi

if command -v "$exe" >/dev/null 2>&1; then
  exec "$exe" "$@"
fi

cat >&2 <<EOF
$tool is not available. Install uv once (it fetches every pinned tool on demand):
  brew install uv        # or: curl -LsSf https://astral.sh/uv/install.sh | sh
or put $exe on PATH (pipx install $package).
EOF
exit 127
