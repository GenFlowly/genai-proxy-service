"""The Macs' usage goes up as deltas (UA-639): after the other kinds, a push
carries what the signed-in account's `CustomerAIUsage` rollup rows gained since
the cloud last took them, as `usage[{seq, usageDate, counters}]`. Each delta is
numbered from the account's `usage_seq` (sync_state) before it goes and kept
in `usage_sync` with the totals it was taken to (`inflight`); the reply's
`usageSeq` settles every number at or below it (`sent` becomes those totals),
and a lost reply re-sends the same numbers with the same deltas, which the
server ignores once applied. A row the server refuses is settled as sent, so
it never goes again, and its day keeps a refused mark. This Mac's own rows never go: the push is the
signed-in account's alone.
"""
import json
import logging
import re
from typing import Callable

logger = logging.getLogger(__name__)

TABLE = "CustomerAIUsage"
WIRE = "usage"
# The rollup row's own attributes, which the server names itself; everything else numeric is a counter.
_ROW_FIELDS = frozenset(("usageDate", "category", "vendor", "dim3", "customerId"))
_COUNTER_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_.]{0,63}$")
MAX_COUNTERS = 50


def counters_of(row: dict) -> dict:
    """The row's numbers as the wire takes them: named as the server allows, booleans and text left out."""
    found = {k: v for k, v in row.items() if k not in _ROW_FIELDS and isinstance(v, (int, float))
             and not isinstance(v, bool) and _COUNTER_NAME.match(k)}
    return dict(sorted(found.items())[:MAX_COUNTERS])


def _delta(current: dict, sent: dict) -> dict:
    """What each counter gained; a float's gain rounded past the noise of the subtraction."""
    out = {}
    for name, value in current.items():
        gained = value - (sent.get(name) or 0)
        if isinstance(gained, float):
            gained = round(gained, 12)
        if gained > 0:
            out[name] = gained
    return out


def add_usage(storage, state, account: str, fits: Callable[[object, int], bool], body: dict, max_rows: int) -> list[int]:
    """The deltas in flight (a lost reply) and the new ones into `body`; returns the numbers that went."""
    conn = state.db.conn()
    sent: list[int] = []
    rows = 0
    inflight = {r["usage_date"]: r for r in conn.execute(
        "SELECT usage_date, sent, seq, inflight FROM usage_sync WHERE account_id = ? AND seq IS NOT NULL ORDER BY seq", (account,))}
    for usage_date, mark in inflight.items():
        if rows >= max_rows:
            return sent
        wire = {"seq": mark["seq"], "usageDate": usage_date, "counters": _delta(json.loads(mark["inflight"]), json.loads(mark["sent"]))}
        if not fits(wire, rows):
            return sent
        body.setdefault(WIRE, []).append(wire)
        sent.append(mark["seq"])
        rows += 1
    for row in storage.query(account, TABLE):
        usage_date = row.get("usageDate")
        if not isinstance(usage_date, str) or usage_date in inflight:
            continue
        current = counters_of(row)
        mark = conn.execute("SELECT sent FROM usage_sync WHERE account_id = ? AND usage_date = ?", (account, usage_date)).fetchone()
        delta = _delta(current, json.loads(mark["sent"]) if mark else {})
        if not delta or rows >= max_rows:
            continue
        wire = {"seq": None, "usageDate": usage_date, "counters": delta}
        if not fits(wire, rows):
            break
        # Numbered and kept before it goes: a reply that never comes re-sends this very delta under this number.
        seq = state.next_usage_seq(account)
        conn.execute(
            "INSERT INTO usage_sync (account_id, usage_date, sent, seq, inflight) VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (account_id, usage_date) DO UPDATE SET seq = excluded.seq, inflight = excluded.inflight",
            (account, usage_date, mark["sent"] if mark else "{}", seq, json.dumps(current, sort_keys=True)))
        wire["seq"] = seq
        body.setdefault(WIRE, []).append(wire)
        sent.append(seq)
        rows += 1
    return sent


def waiting(storage, account: str) -> list[str]:
    """The days whose row holds usage the cloud hasn't taken."""
    marks = {r["usage_date"]: r for r in storage.db.conn().execute(
        "SELECT usage_date, sent, seq FROM usage_sync WHERE account_id = ?", (account,))}
    out = []
    for row in storage.query(account, TABLE):
        mark = marks.get(row.get("usageDate"))
        if (mark is not None and mark["seq"] is not None) or _delta(counters_of(row), json.loads(mark["sent"]) if mark else {}):
            out.append(row["usageDate"])
    return out


def accept(state, account: str, sent: list[int], reply: dict) -> None:
    """The server's answer: every number at or below `usageSeq` is in the cloud, and a refused row is dropped."""
    if not sent:
        return
    conn = state.db.conn()
    refused = {int(r["id"]): str(r.get("code")) for r in reply.get("rejected") or []
               if isinstance(r, dict) and r.get("table") == WIRE and str(r.get("id")).isdigit()}
    for seq, code in refused.items():
        logger.info("sync usage row refused seq=%s code=%s", seq, code)
        day = conn.execute("SELECT usage_date FROM usage_sync WHERE account_id = ? AND seq = ?", (account, seq)).fetchone()
        if day is not None:
            state.refuse(account, [(TABLE, day[0])], code)
    settled = set(refused)
    usage_seq = reply.get("usageSeq")
    if isinstance(usage_seq, int) and not isinstance(usage_seq, bool):
        settled |= {seq for seq in sent if seq <= usage_seq}
    if settled:
        conn.executemany("UPDATE usage_sync SET sent = inflight, seq = NULL, inflight = NULL WHERE account_id = ? AND seq = ?",
                         [(account, seq) for seq in settled])
