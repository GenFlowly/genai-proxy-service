#!/usr/bin/env bash
# Lists every run of the two proxy-server workflows (their "Deploy FlyioIamStack" step printed the
# Fly users' secret keys before UA-678). With --delete, deletes each run's logs.
# Run it only after the rotation deploy has finished in both stages.
#   tools/security/oneoff/purge-proxy-run-logs.sh            # list run ids, dates and status
#   tools/security/oneoff/purge-proxy-run-logs.sh --delete   # delete the logs of every listed run
set -euo pipefail
REPO=${REPO:-GenFlowly/genai-proxy-service}
WORKFLOWS=(dev-proxy-server.yml prod-proxy-server.yml)

runs() {
  local wf
  for wf in "${WORKFLOWS[@]}"; do
    gh api --paginate "repos/$REPO/actions/workflows/$wf/runs?per_page=100" \
      --jq ".workflow_runs[] | [.id, \"$wf\", .created_at, .status, .conclusion // \"-\"] | @tsv"
  done
}

if [ "${1:-}" != "--delete" ]; then
  runs
  echo "($(runs | wc -l | tr -d ' ') runs; rerun with --delete to delete their logs)" >&2
  exit 0
fi

runs | while IFS=$'\t' read -r id wf created status _; do
  if [ "$status" != "completed" ]; then
    echo "skip $id ($wf, $created): $status" >&2
    continue
  fi
  if gh api -X DELETE "repos/$REPO/actions/runs/$id/logs" --silent; then
    echo "deleted logs of $id ($wf, $created)"
  else
    echo "could not delete logs of $id ($wf, $created)" >&2
  fi
done
