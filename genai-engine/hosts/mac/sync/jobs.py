"""Coding jobs in the sync: the audit record the cloud keeps of each Mac-run job,
its events as the runner streamed them, and the diff of a finished one, from
the sidecar's coding job tables (hosts/mac/coding.py). Each job goes with its
pending events in order; the server's DESKTOP_EVENTS_GAP re-marks the events
from the sequence number it expects, so the next push closes the gap.
"""
import json
import logging
from typing import Callable, Optional

from hosts.mac.sync.state import JOB_TABLES

logger = logging.getLogger(__name__)

RECORDS, EVENTS, DIFFS = JOB_TABLES
WIRE = "jobs"
GAP = "DESKTOP_EVENTS_GAP"


def pending_job_ids(state, account: str) -> list[str]:
    """Every job with its record, an event or a diff chunk pending, oldest mark first."""
    ids: list[str] = []
    for table in JOB_TABLES:
        for pk in state.pending(account, table):
            job_id = pk.split("#", 1)[0]
            if job_id not in ids:
                ids.append(job_id)
    return ids


# What the record here has for the runner alone: the instruction itself goes up as an instruction, and the job names it.
_ONLY_HERE = frozenset({"lastSeq", "instructions"})


def record_of(db, account: str, job_id: str) -> Optional[dict]:
    row = db.conn().execute("SELECT record, status FROM coding_jobs WHERE job_id = ? AND account_id = ?", (job_id, account)).fetchone()
    if row is None:
        return None
    record = {k: v for k, v in json.loads(row["record"]).items() if v is not None and k not in _ONLY_HERE}
    return {**record, "jobId": job_id, "status": row["status"]}


def add_jobs(storage, state, account: str, requeued: set, fits: Callable[[object, int], bool], body: dict,
             pushed: list, max_events: int, marks: dict) -> None:
    """The pending jobs into `body["jobs"]`, each with its pending events (at most `max_events`, in
    order) and, once it ended and every event is in, its pending diff chunks. A job whose events
    don't all fit ends the batch: the rest follow in the next push."""
    from hosts.mac import coding

    db = storage.db
    rows = 0
    stale: list[tuple[str, str]] = []
    for job_id in pending_job_ids(state, account):
        if f"{RECORDS}:{job_id}" in requeued:
            continue
        record = record_of(db, account, job_id)
        if record is None:
            for table in JOB_TABLES:
                stale += [(table, pk) for pk in state.pending_prefix(account, table, job_id)]
            continue
        if not fits(record, rows):
            break
        entry: dict = {"record": record, "events": []}
        keys: list[tuple[str, str]] = [(RECORDS, job_id)]
        marked = {int(pk.split("#", 1)[1]) for pk in state.pending_prefix(account, EVENTS, f"{job_id}#") if pk.split("#", 1)[1].isdigit()}
        all_events = True
        for event in coding.events_of(db, job_id):
            if event["seq"] not in marked:
                continue
            if len(entry["events"]) >= max_events:
                all_events = False
                break
            row = {"seq": event["seq"], **(event["event"] if isinstance(event["event"], dict) else {"event": event["event"]})}
            if not fits(row, 1):
                all_events = False
                break
            entry["events"].append(row)
            keys.append((EVENTS, f"{job_id}#{event['seq']}"))
        if all_events and record.get("endedAt"):
            marked_chunks = {int(pk.split("#", 1)[1]) for pk in state.pending_prefix(account, DIFFS, f"{job_id}#") if pk.split("#", 1)[1].isdigit()}
            chunks = [c for c in coding.diff_chunks_of(db, job_id) if c["chunk"] in marked_chunks]
            if chunks and fits([c["text"] for c in chunks], 1):
                entry["diffChunks"] = [c["text"] for c in chunks]
                keys += [(DIFFS, f"{job_id}#{c['chunk']}") for c in chunks]
        body.setdefault(WIRE, []).append(entry)
        pushed.extend(keys)
        rows += 1
        if not all_events:
            break
    if stale:
        state.unmark(account, stale, marks)


def of_job(key: tuple[str, str], job_id: str) -> bool:
    table, pk = key
    return table in JOB_TABLES and pk.split("#", 1)[0] == job_id


def events_gap(storage, state, account: str, job_id: str, expected_seq: int) -> None:
    """The server wants the job's events again from `expected_seq`."""
    from hosts.mac import coding

    for event in coding.events_of(storage.db, job_id, expected_seq):
        state.mark(account, EVENTS, f"{job_id}#{event['seq']}")
