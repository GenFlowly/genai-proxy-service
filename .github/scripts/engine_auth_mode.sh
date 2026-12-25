#!/usr/bin/env bash
# The engine's ENGINE_SERVICE_AUTH across a deploy of the proxy and the engine (UA-679).
#
#   engine_auth_mode.sh choose    before any secret is set: the mode the engine runs this deploy in
#   engine_auth_mode.sh restore   after the proxy deploy: the configured mode back on the engine
#
# The workflows deploy the engine before the proxy, and an engine that enforces the signature
# refuses every call of a proxy that doesn't sign. The live proxy says on GET /health
# (X-Engine-Calls-Signed: v1) whether it signs; until it does, the engine runs in report mode, and
# `restore` sets the configured mode once the new proxy is live and signs, then waits for the
# engine's health checks. A proxy that never comes to sign leaves report mode on and fails the job.
#
# choose reads CONFIGURED (enforce, the default, or report), REPORT_UNTIL (with report: a date,
# YYYY-MM-DD, after today and at most 7 days ahead) and PROXY_HEALTH_URL, and writes configured,
# mode and proxy_signs to $GITHUB_OUTPUT. restore reads CONFIGURED, MODE, ENGINE_APP,
# PROXY_HEALTH_URL and FLY_API_TOKEN (for flyctl). CHECK_ATTEMPTS, WAIT_ATTEMPTS and SLEEP_SEC
# bound the polling.
set -euo pipefail

fail() { echo "::error::$1" >&2; exit 1; }
pause() { sleep "${SLEEP_SEC:-10}"; }

# The live proxy's answer to GET /health: "signs", "unsigned" (it answered 200 without saying it
# signs) or "down".
proxy_state() {
  local headers status
  headers=$(curl -sS -o /dev/null -D - --max-time 20 "$PROXY_HEALTH_URL" 2>/dev/null | tr -d '\r') || {
    echo down
    return
  }
  status=$(printf '%s\n' "$headers" | awk 'NR == 1 { print $2 }')
  if [ "$status" != 200 ]; then
    echo down
  elif printf '%s\n' "$headers" | grep -Eqi '^x-engine-calls-signed: *v1 *$'; then
    echo signs
  else
    echo unsigned
  fi
}

check_report_until() {
  [ -n "${REPORT_UNTIL:-}" ] || fail "ENGINE_SERVICE_AUTH=report needs ENGINE_SERVICE_AUTH_REPORT_UNTIL (YYYY-MM-DD, at most 7 days ahead)"
  python3 - "$REPORT_UNTIL" <<'EOF' || fail "ENGINE_SERVICE_AUTH_REPORT_UNTIL must be a date (YYYY-MM-DD) after today and at most 7 days ahead"
import datetime
import re
import sys

value = sys.argv[1]
if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
    sys.exit(1)
until = datetime.date.fromisoformat(value)
today = datetime.datetime.now(datetime.timezone.utc).date()
sys.exit(0 if today < until <= today + datetime.timedelta(days=7) else 1)
EOF
}

choose() {
  local configured=${CONFIGURED:-enforce} state mode proxy_signs=false attempt
  case "$configured" in
    enforce | report) ;;
    *) fail "ENGINE_SERVICE_AUTH must be enforce or report" ;;
  esac
  if [ "$configured" = report ]; then
    check_report_until
  fi
  [ -n "${PROXY_HEALTH_URL:-}" ] || fail "PROXY_HEALTH_URL is missing"

  state=down
  for attempt in $(seq 1 "${CHECK_ATTEMPTS:-6}"); do
    state=$(proxy_state)
    [ "$state" != down ] && break
    echo "the live proxy did not answer /health (attempt $attempt)"
    pause
  done
  if [ "$state" = signs ]; then
    mode=$configured
    proxy_signs=true
  else
    mode=report
    echo "::warning::The live proxy ($state) does not sign its engine calls yet: the engine runs in report mode until the new proxy is live and signs."
  fi
  echo "configured=$configured mode=$mode proxy_signs=$proxy_signs"
  {
    echo "configured=$configured"
    echo "mode=$mode"
    echo "proxy_signs=$proxy_signs"
  } >>"${GITHUB_OUTPUT:?}"
}

gate_on_engine_health() {
  local status attempt
  flyctl machines list --app "$ENGINE_APP" --json \
    | jq -r '.[] | select(.state=="stopped") | .id' \
    | xargs -r -n1 flyctl machine start --app "$ENGINE_APP"
  for attempt in $(seq 1 "${WAIT_ATTEMPTS:-24}"); do
    status=$(flyctl machines list --app "$ENGINE_APP" --json | jq -r '[.[].checks[]?.status] | unique | join(",")')
    echo "engine machine checks: ${status:-<none reported yet>} (attempt $attempt)"
    [ "$status" = passing ] && return 0
    pause
  done
  return 1
}

restore() {
  local configured=${CONFIGURED:-enforce} state=down attempt
  case "$configured" in
    enforce | report) ;;
    *) fail "ENGINE_SERVICE_AUTH must be enforce or report" ;;
  esac
  if [ "${MODE:-}" = "$configured" ]; then
    echo "the engine already runs in $configured mode"
    return 0
  fi
  [ -n "${ENGINE_APP:-}" ] && [ -n "${PROXY_HEALTH_URL:-}" ] || fail "ENGINE_APP and PROXY_HEALTH_URL are required"

  for attempt in $(seq 1 "${WAIT_ATTEMPTS:-24}"); do
    state=$(proxy_state)
    [ "$state" = signs ] && break
    echo "the live proxy does not sign its engine calls yet ($state, attempt $attempt)"
    pause
  done
  if [ "$state" != signs ]; then
    fail "The live proxy does not sign its engine calls ($state): the engine is left in report mode, which accepts unsigned requests. Deploy the proxy, then rerun this workflow; until then service_auth_unsigned_total counts them."
  fi

  echo "the live proxy signs: setting ENGINE_SERVICE_AUTH=$configured on $ENGINE_APP"
  # Unstaged: the engine's machines restart with it now.
  printf 'ENGINE_SERVICE_AUTH=%s\n' "$configured" | flyctl secrets import --app "$ENGINE_APP"
  gate_on_engine_health || fail "$ENGINE_APP did not reach passing health checks after ENGINE_SERVICE_AUTH=$configured"
  echo "the engine enforces the proxy's signature"
}

case "${1:-}" in
  choose) choose ;;
  restore) restore ;;
  *) fail "usage: engine_auth_mode.sh choose|restore" ;;
esac
