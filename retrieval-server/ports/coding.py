"""Coding: the `coding_jobs` binding module, how a Coding agent step reaches a
runner. Cloud: Postgres job rows the Mac app's runner polls through the proxy
(hosts/cloud/coding_jobs.py). Mac: Electron's runner over the host socket
(hosts/mac/coding.py): POST /coding/jobs, GET /coding/jobs/{id}/events (SSE),
POST /coding/jobs/{id}/answer, POST /coding/jobs/{id}/stop, GET /coding/jobs/{id}.
"""
MODULE = "coding_jobs"

NAMES = (
    "QUEUED", "RUNNING", "FINISHED", "FAILED", "STOPPED", "ENDED",
    "TurnTaken", "JobNotFound", "JobNotRunning",
    "get_job", "is_online", "capped_preference", "create_job", "stop_job", "stop_run_jobs",
    "answer_question",
)
