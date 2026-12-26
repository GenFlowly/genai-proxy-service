#!/usr/bin/env bash
# The engine's ENGINE_SERVICE_AUTH across a deploy of the proxy and the engine (UA-679).
#
#   engine_auth_mode.sh choose    before any secret is set: the mode the engine runs this deploy in
#   engine_auth_mode.sh grace     whether the engine also verifies with the key the stored one replaced
#   engine_auth_mode.sh restore   after the proxy deploy: the configured mode back on the engine, and
#                                 the replaced key off it
#
# The workflows deploy the engine before the proxy, and an engine that enforces the signature
# refuses every call of a proxy that doesn't sign, or signs with another key. The live proxy says on
# GET /health (X-Engine-Calls-Signed: v1) whether it signs; until it does, the engine runs in report
# mode until a deadline ROLLOUT_WINDOW_SEC (2 hours) away, after which it enforces by itself. A key
# replaced in Secrets Manager within KEY_GRACE_DAYS (7) keeps the replaced one valid on the engine,
# for verifying only, for as long, since the live proxy signs with it until its own deploy.
# `restore` sets the configured mode once the new proxy is live and signs, removes the replaced key
# once the proxy deploy succeeded, then waits for the engine's health checks. When the proxy deploy
# did not succeed it moves the engine's deadlines to HOLD_WINDOW_SEC (6 days) away, so the old proxy's
# calls are not refused two hours after a failed deploy, and fails the job.
#
# choose reads CONFIGURED (enforce, the default, or report), REPORT_UNTIL (with report: a date,
# YYYY-MM-DD, after today and at most 7 days ahead) and PROXY_HEALTH_URL, and writes configured,
# mode, report_until and proxy_signs to $GITHUB_OUTPUT. grace reads KEY_SINCE (the stored key's
# CreatedDate as the AWS CLI prints it) and prints the replaced key's deadline, or nothing. restore
# reads CONFIGURED, MODE, PREVIOUS_KEY ("set" when the engine got the replaced key), PROXY_DEPLOYED
# (the proxy deploy step's outcome), ENGINE_APP, PROXY_HEALTH_URL and FLY_API_TOKEN (for flyctl).
# CHECK_ATTEMPTS, WAIT_ATTEMPTS and SLEEP_SEC bound the polling.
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

# The instant ROLLOUT_WINDOW_SEC from now (or $1 seconds), as the engine reads it (ISO 8601, UTC).
rollout_deadline() {
  python3 -c 'import datetime, sys
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
print((now + datetime.timedelta(seconds=int(sys.argv[1]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "${1:-${ROLLOUT_WINDOW_SEC:-7200}}"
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
  local configured=${CONFIGURED:-enforce} state mode proxy_signs=false attempt report_until=""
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
  fi
  if [ "$configured" = report ]; then
    report_until=$REPORT_UNTIL
  elif [ "$mode" = report ]; then
    report_until=$(rollout_deadline)
    echo "::warning::The live proxy ($state) does not sign its engine calls yet: the engine runs in report mode until the new proxy is live and signs, and at the latest until $report_until."
  fi
  echo "configured=$configured mode=$mode report_until=$report_until proxy_signs=$proxy_signs"
  {
    echo "configured=$configured"
    echo "mode=$mode"
    echo "report_until=$report_until"
    echo "proxy_signs=$proxy_signs"
  } >>"${GITHUB_OUTPUT:?}"
}

grace() {
  local recent
  recent=$(python3 - "${KEY_SINCE:-}" "${KEY_GRACE_DAYS:-7}" <<'EOF'
import datetime
import sys

raw, days = sys.argv[1].strip(), int(sys.argv[2])
try:
    since = datetime.datetime.fromtimestamp(float(raw), datetime.timezone.utc)
except ValueError:
    try:
        since = datetime.datetime.fromisoformat(raw)
    except ValueError:
        print("unknown")
        sys.exit(0)
if since.tzinfo is None:
    since = since.replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
print("yes" if now - datetime.timedelta(days=days) <= since <= now + datetime.timedelta(minutes=5) else "no")
EOF
)
  case "$recent" in
    yes) rollout_deadline ;;
    no) ;;
    *) echo "::warning::The engine service key's creation time is unknown: the engine does not get the key it replaced, so a rotation's deploy refuses the old proxy's calls until the new proxy is live." >&2 ;;
  esac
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
  local configured=${CONFIGURED:-enforce} state=down attempt staged=false left="" held
  case "$configured" in
    enforce | report) ;;
    *) fail "ENGINE_SERVICE_AUTH must be enforce or report" ;;
  esac
  local set_mode=false drop_key=false
  [ "${MODE:-}" != "$configured" ] && set_mode=true
  [ "${PREVIOUS_KEY:-}" = set ] && drop_key=true
  if ! $set_mode && ! $drop_key; then
    echo "the engine already runs in $configured mode with the stored key alone"
    return 0
  fi
  [ -n "${ENGINE_APP:-}" ] && [ -n "${PROXY_HEALTH_URL:-}" ] || fail "ENGINE_APP and PROXY_HEALTH_URL are required"

  if $set_mode; then
    for attempt in $(seq 1 "${WAIT_ATTEMPTS:-24}"); do
      state=$(proxy_state)
      [ "$state" = signs ] && break
      echo "the live proxy does not sign its engine calls yet ($state, attempt $attempt)"
      pause
    done
    if [ "$state" = signs ]; then
      echo "the live proxy signs: setting ENGINE_SERVICE_AUTH=$configured on $ENGINE_APP"
      printf 'ENGINE_SERVICE_AUTH=%s\n' "$configured" | flyctl secrets import --app "$ENGINE_APP" --stage
      staged=true
    elif [ "${PROXY_DEPLOYED:-}" = success ]; then
      left="The new proxy deployed but /health did not say it signs ($state): the engine stays in report mode until its ENGINE_SERVICE_AUTH_REPORT_UNTIL and enforces after it. Check the proxy's /health."
    else
      held=$(rollout_deadline "${HOLD_WINDOW_SEC:-518400}")
      echo "the proxy deploy did not succeed (${PROXY_DEPLOYED:-not run}): holding $ENGINE_APP in report mode until $held"
      printf 'ENGINE_SERVICE_AUTH_REPORT_UNTIL=%s\n' "$held" | flyctl secrets import --app "$ENGINE_APP" --stage
      staged=true
      left="The proxy deploy did not succeed (${PROXY_DEPLOYED:-not run}) and the live proxy does not sign its engine calls ($state): the engine stays in report mode, which accepts unsigned requests, until $held. Deploy the proxy; until then service_auth_unsigned_total counts them and production alerts on them."
    fi
  fi
  if $drop_key; then
    if [ "${PROXY_DEPLOYED:-}" = success ]; then
      echo "the new proxy is live: removing the replaced key from $ENGINE_APP"
      flyctl secrets unset --app "$ENGINE_APP" --stage ENGINE_SERVICE_KEY_PREVIOUS ENGINE_SERVICE_KEY_PREVIOUS_UNTIL
      staged=true
    else
      held=$(rollout_deadline "${HOLD_WINDOW_SEC:-518400}")
      echo "the proxy deploy did not succeed: $ENGINE_APP keeps the replaced key until $held"
      printf 'ENGINE_SERVICE_KEY_PREVIOUS_UNTIL=%s\n' "$held" | flyctl secrets import --app "$ENGINE_APP" --stage
      staged=true
      left="${left:+$left }The proxy deploy did not succeed (${PROXY_DEPLOYED:-not run}): the engine accepts the replaced key, which the old proxy signs with, until $held. Deploy the proxy."
    fi
  fi

  if $staged; then
    # One rolling restart applies everything staged above.
    flyctl secrets deploy --app "$ENGINE_APP"
    gate_on_engine_health || fail "$ENGINE_APP did not reach passing health checks after its auth settings changed"
    echo "the engine's auth settings are applied"
  fi
  [ -z "$left" ] || fail "$left"
}

case "${1:-}" in
  choose) choose ;;
  grace) grace ;;
  restore) restore ;;
  *) fail "usage: engine_auth_mode.sh choose|grace|restore" ;;
esac
