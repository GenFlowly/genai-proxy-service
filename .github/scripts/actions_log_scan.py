#!/usr/bin/env python3
"""Scans this repository's own Actions run logs for leaked credentials (actions-log-scan.yml).

    GH_TOKEN=... GITHUB_REPOSITORY=owner/repo [GITHUB_RUN_ID=...] [WINDOW_HOURS=26] \\
        [DELETE_LOGS=false] python3 .github/scripts/actions_log_scan.py

Takes the completed runs whose updated_at falls in the last WINDOW_HOURS, except the run in
GITHUB_RUN_ID, downloads each one's logs and runs gitleaks over them with
.github/log-scan.gitleaks.toml. The repo is public: a finding is reported by run, workflow,
log file and rule only, never by its Secret, Match or Line, redacted or not. The logs of every
run with a finding are deleted unless DELETE_LOGS=false.

Exit 0 when nothing was found, 1 when something was, 2 when a run could not be scanned.
Needs gh and gitleaks on PATH; stdlib only.
"""

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "log-scan.gitleaks.toml")
# GitHub re-runs a run up to 30 days after it was created, and a re-run replaces its logs, so
# the listing reaches that far back; the updated_at window then picks the runs to scan.
LIST_DAYS = 31
LOGS_GONE = {"404", "410"}
RUN_FIELDS = ".workflow_runs[] | {id, status, updated_at, path}"


def command_text(value):
    """Text that stays inside one workflow command, whatever a job or step name holds."""
    return str(value).replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def http_status(stderr):
    match = re.search(rb"HTTP (\d{3})", stderr or b"")
    return match.group(1).decode() if match else None


def gh(*args, stdout=subprocess.PIPE):
    return subprocess.run(["gh", *args], stdout=stdout, stderr=subprocess.PIPE)


def json_values(text):
    """Every JSON value in a stream of them (gh --paginate --jq prints one per result)."""
    decoder, index, values = json.JSONDecoder(), 0, []
    while True:
        while index < len(text) and text[index].isspace():
            index += 1
        if index == len(text):
            return values
        value, index = decoder.raw_decode(text, index)
        values.append(value)


def parse_time(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))


def runs_to_scan(repo, own_run, window, now):
    since = (now - datetime.timedelta(days=LIST_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    result = gh("api", "--paginate", f"repos/{repo}/actions/runs?per_page=100&created=%3E%3D{since}",
                "--jq", RUN_FIELDS)
    if result.returncode != 0:
        return None
    runs = {}
    for run in json_values(result.stdout.decode()):
        run_id = str(run.get("id", ""))
        if not run_id.isdigit() or run_id == own_run or run.get("status") != "completed":
            continue
        if now - parse_time(run["updated_at"]) <= window:
            runs[run_id] = run.get("path") or "?"
    return runs


def download(repo, run_id, workflow, work, logs):
    """True when the run's logs are unpacked in logs/<run id>, False when they are gone; raises
    RuntimeError when they could not be fetched."""
    archive = os.path.join(work, f"{run_id}.zip")
    try:
        with open(archive, "wb") as out:
            result = gh("api", f"repos/{repo}/actions/runs/{run_id}/logs", stdout=out)
        if result.returncode != 0:
            status = http_status(result.stderr)
            if status in LOGS_GONE:
                print(f"::notice::run {run_id} ({command_text(workflow)}): logs are gone "
                      f"(HTTP {status}), skipped")
                return False
            raise RuntimeError(f"HTTP {status or 'error'}")
        try:
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(os.path.join(logs, run_id))
        except zipfile.BadZipFile:
            raise RuntimeError("not a zip archive") from None
        return True
    finally:
        if os.path.exists(archive):
            os.remove(archive)


def gitleaks(logs, report):
    return subprocess.run(
        ["gitleaks", "dir", logs, "--redact", "--no-banner", "--ignore-gitleaks-allow",
         "--config", os.path.abspath(CONFIG), "--report-format", "json", "--report-path", report,
         "--exit-code", "0"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def main():
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    own_run = os.environ.get("GITHUB_RUN_ID", "")
    delete = os.environ.get("DELETE_LOGS", "true").strip().lower() != "false"
    try:
        hours = float(os.environ.get("WINDOW_HOURS") or "26")
    except ValueError:
        hours = 0
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or not 0 < hours <= 24 * LIST_DAYS:
        print(f"::error::GITHUB_REPOSITORY must be owner/repo and WINDOW_HOURS a number of hours "
              f"above 0 and at most {24 * LIST_DAYS}")
        return 2

    now = datetime.datetime.now(datetime.timezone.utc)
    runs = runs_to_scan(repo, own_run, datetime.timedelta(hours=hours), now)
    if runs is None:
        print("::error::listing the workflow runs failed")
        return 2

    work = os.path.realpath(tempfile.mkdtemp(prefix="log-scan-", dir=os.environ.get("RUNNER_TEMP") or None))
    logs = os.path.join(work, "logs")
    os.mkdir(logs)
    scanned, gone, failed, leaked = {}, 0, 0, {}
    try:
        for run_id in sorted(runs, key=int):
            try:
                if download(repo, run_id, runs[run_id], work, logs):
                    scanned[run_id] = runs[run_id]
                else:
                    gone += 1
            except RuntimeError as error:
                print(f"::error::run {run_id} ({command_text(runs[run_id])}): its logs could not be "
                      f"downloaded ({error}), so it was not scanned")
                failed += 1

        if scanned:
            report = os.path.join(work, "report.json")
            result = gitleaks(logs, report)
            if result.returncode != 0:
                print(f"::error::gitleaks exited {result.returncode}")
                sys.stdout.write(result.stderr.decode(errors="replace"))
                return 2
            with open(report) as handle:
                findings = json.load(handle) or []
            lines = set()
            for finding in findings:
                run_id, _, log_file = os.path.relpath(finding["File"], logs).partition(os.sep)
                lines.add((int(run_id), log_file, finding["RuleID"]))
                leaked.setdefault(run_id, scanned.get(run_id, "?"))
            for run_id, log_file, rule in sorted(lines):
                print(f"::error::run {run_id} ({command_text(leaked[str(run_id)])}), "
                      f"{command_text(log_file)}: {command_text(rule)}")

        for run_id in sorted(leaked, key=int):
            if not delete:
                print(f"run {run_id}: logs kept (DELETE_LOGS=false)")
                continue
            result = gh("api", "-X", "DELETE", f"repos/{repo}/actions/runs/{run_id}/logs")
            if result.returncode == 0:
                print(f"run {run_id}: logs deleted")
            else:
                print(f"::error::run {run_id}: deleting its logs failed "
                      f"(HTTP {http_status(result.stderr) or 'error'})")
                failed += 1
    finally:
        shutil.rmtree(work, ignore_errors=True)

    print(f"{len(scanned)} run(s) scanned, {len(leaked)} with findings, {gone} with logs gone, "
          f"{failed} error(s), window {hours:g}h")
    if leaked:
        return 1
    return 2 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
