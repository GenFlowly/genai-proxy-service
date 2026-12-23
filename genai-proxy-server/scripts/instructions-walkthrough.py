#!/usr/bin/env python3
"""
The Instructions Page server walkthrough: parts, the instructions that place
them, versions, drafts, sharing and the refusals, run against a proxy and
checked answer by answer.

With one account it creates a part and three instructions (two follow the
part, one is pinned to v1), commits the part twice, reads every version and
History, starts a part and an instruction as drafts before their v1, checks
the rebase and the stale draft and the refusals INSTRUCTION_HAS_PARTS,
PART_IN_USE and INSTRUCTION_NEW_PART_EMPTY, and publishes the part and takes
it out of the Library again. With a second account it also shares the part
with it, searches it from there and checks what that account may not do.
--budgets adds the budget run: a part with 20 followers committed, and 50
part searches, both timed from here (so the network is in the numbers).

Everything it makes carries the run's tag in its name, and its last step
deletes exactly that: only ids this run created are candidates, and one
whose name lacks the tag is refused, not deleted.

It prints a pass/fail table and never a credential or a response body. Exit
status: 0 when every check passed, 1 on any mismatch, 2 when it couldn't
start (a missing setting, an unreadable file, a refused credential).

Usage:
    API_BASE=https://api-development.genflowly.com TOKEN_FILE=path/to/first \\
        [SECOND_TOKEN_FILE=path/to/second] [SECOND_CUSTOMER_ID=CU-...] \\
        python3 genai-proxy-server/scripts/instructions-walkthrough.py [--budgets] [--budget-commits N] [--dry-run]

    API_BASE            the proxy, e.g. http://localhost:8095
    TOKEN_FILE          a file holding the first account's bearer token or gfy_ developer key
    SECOND_TOKEN_FILE   the same for a second account; without it the two-account steps are skipped
    SECOND_CUSTOMER_ID  the second account's customer id, to share with it; read from GET /profile
                        when the second credential is a signed-in token, needed for a developer key
    --dry-run           print the plan and send nothing (no settings needed)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import secrets
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable

API_PREFIX = "/api/v1"
TAG_PREFIX = "wt-"
PUBLIC = "PUBLIC"
BUDGET_FOLLOWERS = 20
BUDGET_SEARCHES = 50
COMMIT_BUDGET_MS = 3000
SEARCH_P95_BUDGET_MS = 400
TIMEOUT_SECONDS = 60
EXIT_MISMATCH = 1
EXIT_SETUP = 2


class SetupError(Exception):
    """The run can't start, or can't reach the proxy any more."""


class Stop(Exception):
    """A step can't go on: something it needed didn't come back (already a failed check)."""


@dataclass
class Answer:
    method: str
    path: str
    status: int
    body: Any
    ms: float

    @property
    def code(self) -> str | None:
        return self.body.get("code") if isinstance(self.body, dict) else None

    @property
    def params(self) -> dict:
        value = self.body.get("params") if isinstance(self.body, dict) else None
        return value if isinstance(value, dict) else {}

    def get(self, *keys: str | int, default: Any = None) -> Any:
        value = self.body
        for key in keys:
            if isinstance(value, dict) and isinstance(key, str):
                value = value.get(key)
            elif isinstance(value, list) and isinstance(key, int) and -len(value) <= key < len(value):
                value = value[key]
            else:
                return default
        return default if value is None else value

    def brief(self) -> str:
        reason = self.body.get("reason") if isinstance(self.body, dict) else None
        return " ".join(str(part) for part in (self.status, self.code, reason) if part)


class Api:
    """One account's calls; the credential never leaves this object."""

    def __init__(self, base: str, credential: str, timeout: float = TIMEOUT_SECONDS):
        self._base = base.rstrip("/")
        self._credential = credential
        self._timeout = timeout

    def __repr__(self) -> str:
        return f"Api({self._base})"

    def call(self, method: str, path: str, body: Any = None, query: dict | None = None) -> Answer:
        url = self._base + API_PREFIX + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Authorization", "Bearer " + self._credential)
        request.add_header("Accept", "application/json")
        request.add_header("User-Agent", "instructions-walkthrough")
        if data is not None:
            request.add_header("Content-Type", "application/json")
        started = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=self._timeout) as response:
                status, raw = response.status, response.read()
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
        except (urllib.error.URLError, OSError) as e:
            raise SetupError(f"{method} {path} didn't reach {self._base} ({type(e).__name__})") from None
        ms = (time.perf_counter() - started) * 1000
        try:
            parsed = json.loads(raw) if raw else None
        except ValueError:
            parsed = None
        return Answer(method, path, status, parsed, ms)

    def get(self, path: str, **query: Any) -> Answer:
        return self.call("GET", path, query=query or None)

    def post(self, path: str, body: Any) -> Answer:
        return self.call("POST", path, body)

    def put(self, path: str, body: Any) -> Answer:
        return self.call("PUT", path, body)

    def delete(self, path: str, **query: Any) -> Answer:
        return self.call("DELETE", path, query=query or None)


@dataclass
class Check:
    step: str
    what: str
    result: str
    got: str


@dataclass
class Step:
    name: str
    plan: str
    run: Callable[["Walkthrough"], None]
    second: bool = False
    budget: bool = False


STEPS: list[Step] = []


def step(name: str, plan: str, second: bool = False, budget: bool = False):
    def register(fn: Callable[["Walkthrough"], None]):
        STEPS.append(Step(name, plan, fn, second, budget))
        return fn
    return register


def text_block(text: str) -> dict:
    return {"type": "text", "text": text}


def part_block(part_id: str, version: int | None = None) -> dict:
    return {"type": "part", "partId": part_id, "version": version}


def new_part_block(name: str, text: str) -> dict:
    return {"type": "newpart", "name": name, "text": text}


def history_of(answer: Answer) -> list[tuple[int, str]]:
    return [(v.get("version"), v.get("reason")) for v in answer.get("versions", default=[]) if isinstance(v, dict)]


def ids_in(answer: Answer, key: str) -> list[str]:
    return [item.get("id") for item in answer.get(key, default=[]) if isinstance(item, dict)]


def entry_in(answer: Answer, key: str, item_id: str) -> dict | None:
    return next((item for item in answer.get(key, default=[]) if isinstance(item, dict) and item.get("id") == item_id), None)


def percentile(values: list[float], fraction: float) -> float:
    ordered = sorted(values)
    return ordered[max(0, math.ceil(fraction * len(ordered)) - 1)]


def is_tagged(name: Any, tag: str) -> bool:
    return isinstance(name, str) and (name == tag or name.startswith(tag + " "))


FOLLOWER_KEYS = ("follow-1", "follow-2")


class Walkthrough:
    def __init__(self, first: Api, second: Api | None = None, second_id: str | None = None,
                 budgets: bool = False, budget_commits: int = 3, run_id: str | None = None):
        self.a = first
        self.b = second
        self.b_id = second_id
        self.budgets = budgets
        self.budget_commits = budget_commits
        self.run_id = run_id or secrets.token_hex(4)
        self.tag = TAG_PREFIX + self.run_id
        self.word = "zq" + self.run_id
        self.checks: list[Check] = []
        self.made: list[tuple[str, str]] = []
        self.step = "setup"
        self.part: str | None = None
        self.instructions: dict[str, str] = {}
        self.expected: dict[str, dict[int, str]] = {}
        self.reasons: dict[str, list[str]] = {}
        self.rebase_rev: int | None = None
        self.shared = False
        self.numbers: list[str] = []

    def name(self, label: str) -> str:
        return f"{self.tag} {label}"

    def part_text(self, version: int) -> str:
        return f"Cite every source you use, {self.word} revision {version}."

    @property
    def drafted_text(self) -> str:
        return f"Use the metric system, {self.word} drafted."

    def check(self, what: str, ok: bool, got: Any = "") -> bool:
        self.checks.append(Check(self.step, what, "PASS" if ok else "FAIL", str(got)))
        return ok

    def skip(self, what: str, why: str) -> None:
        self.checks.append(Check(self.step, what, "SKIP", why))

    def expect(self, answer: Answer, status: int, what: str, code: str | None = None) -> bool:
        ok = answer.status == status and (code is None or answer.code == code)
        return self.check(what, ok, answer.brief())

    def need(self, answer: Answer, status: int, what: str) -> Answer:
        if not self.expect(answer, status, what):
            raise Stop(what)
        return answer

    def value(self, answer: Answer, what: str, *keys: str | int) -> Any:
        found = answer.get(*keys)
        if found is None:
            self.check(what, False, f"no {'.'.join(str(k) for k in keys)} in the answer")
            raise Stop(what)
        return found

    def made_one(self, kind: str, answer: Answer) -> str | None:
        item_id = answer.get("id")
        if isinstance(item_id, str) and item_id:
            self.made.append((kind, item_id))
            return item_id
        return None

    def require_part(self) -> str:
        if not self.part:
            self.check("needs the part from part.create", False, "not made")
            raise Stop("no part")
        return self.part

    def require_instruction(self, key: str) -> str:
        if key not in self.instructions:
            self.check(f"needs {key} from instructions.create", False, "not made")
            raise Stop(f"no {key}")
        return self.instructions[key]

    def history(self, api: Api, kind: str, item_id: str, what: str) -> Answer:
        return self.need(api.get(f"/versioning/{kind}/{item_id}/versions"), 200, what)

    def commit_part(self, part_id: str, version: int, text: str, name: str) -> Answer:
        draft = self.need(
            self.a.put(f"/versioning/parts/{part_id}/draft", {"baseVersion": version - 1, "snapshot": {"name": name, "text": text}}),
            200, f"save a draft on v{version - 1}",
        )
        rev = self.value(draft, "the draft has a rev", "draft", "rev")
        commit = self.need(
            self.a.post(f"/versioning/parts/{part_id}/commit", {"rev": rev, "message": f"{self.tag} v{version}"}),
            200, f"commit v{version}",
        )
        self.check(f"it is v{version}", commit.get("version") == version, f"v{commit.get('version')}")
        return commit

    def check_cascade(self, part_version: int) -> None:
        for key in FOLLOWER_KEYS:
            iid = self.require_instruction(key)
            expected_version = len(self.reasons[key]) + 1
            history = self.history(self.a, "instructions", iid, f"read {key}'s history")
            latest = history.get("versions", 0, "reason")
            ok = history.get("publishedVersion") == expected_version and latest == "PART_UPDATED"
            self.check(f"{key} was re-rendered as v{expected_version}", ok, f"v{history.get('publishedVersion')} {latest}")
            if not ok:
                continue
            self.reasons[key].append("PART_UPDATED")
            self.expected[key][expected_version] = self.render(key, self.part_text(part_version))
            read = self.need(self.a.get("/instruction/version", instructionId=iid, version=expected_version), 200, f"read {key} v{expected_version}")
            self.check(
                f"{key} v{expected_version} reads part v{part_version}",
                read.get("instruction") == self.expected[key][expected_version] and read.get("parts", 0, "renderedVersion") == part_version,
                f"rendered v{read.get('parts', 0, 'renderedVersion')}",
            )
        pinned = self.history(self.a, "instructions", self.require_instruction("pinned"), "read pinned's history")
        self.check("pinned is untouched", pinned.get("publishedVersion") == len(self.reasons["pinned"]), f"v{pinned.get('publishedVersion')}")

    def render(self, key: str, part_text: str) -> str:
        return {
            "follow-1": lambda t: "Be brief.\n\n" + t,
            "follow-2": lambda t: t + "\n\nEnd with a summary.",
            "pinned": lambda t: "Answer in English.\n\n" + t,
        }[key](part_text)

    def search_finds(self, api: Api, scope: str, present: bool, what: str) -> None:
        answer = api.get("/parts/search", q=self.word, scope=scope)
        if not self.expect(answer, 200, f"search {scope}"):
            return
        hits = ids_in(answer, "parts")
        self.check(what, (self.part in hits) == present, f"{len(hits)} hit(s)")

    @step("part.create", "POST /part: v1 of a new part, private, owned by its creator")
    def create_part(self) -> None:
        answer = self.need(self.a.post("/part", {"name": self.name("citations"), "text": self.part_text(1)}), 200, "create the part")
        self.part = self.made_one("part", answer)
        self.check("it is v1", answer.get("version") == 1, f"v{answer.get('version')}")
        self.check("it is private and its creator's", answer.get("visibility") == "private" and answer.get("role") == "OWNER",
                   f"{answer.get('visibility')} {answer.get('role')}")

    @step("instructions.create", "POST /instruction x3 with blocks: two follow the part, one is pinned to v1; each renders it")
    def create_instructions(self) -> None:
        part = self.require_part()
        blocks = {
            "follow-1": [text_block("Be brief."), part_block(part)],
            "follow-2": [part_block(part), text_block("End with a summary.")],
            "pinned": [text_block("Answer in English."), part_block(part, 1)],
        }
        for key, content in blocks.items():
            answer = self.need(self.a.post("/instruction", {"instructionName": self.name(key), "blocks": content}), 200, f"create {key}")
            iid = self.made_one("instruction", answer)
            if not iid:
                self.check(f"{key} has an id", False, "none")
                raise Stop(key)
            self.instructions[key] = iid
            self.expected[key] = {1: self.render(key, self.part_text(1))}
            self.reasons[key] = ["CREATED"]
            self.check(f"{key} is v1 and reads part v1", answer.get("version") == 1 and answer.get("instruction") == self.expected[key][1],
                       f"v{answer.get('version')}")
            box = answer.get("parts", 0, default={})
            self.check(f"{key} shows the part's box", box.get("partId") == part and box.get("renderedVersion") == 1
                       and box.get("version") == (1 if key == "pinned" else None), f"rendered v{box.get('renderedVersion')}")

    @step("part.followers", "GET /parts/{id}/followers: the two that follow it and the pinned one")
    def followers(self) -> None:
        part = self.require_part()
        answer = self.need(self.a.get(f"/parts/{part}/followers"), 200, "read the followers")
        got = {e.get("instructionId"): (e.get("mode"), e.get("pinnedVersion")) for e in answer.get("followers", default=[])}
        want = {self.require_instruction(k): ("latest", None) for k in FOLLOWER_KEYS}
        want[self.require_instruction("pinned")] = ("pinned", 1)
        self.check("two follow the latest, one is pinned to v1", got == want, f"{len(got)} follower(s)")
        self.check("none hidden, none failed", answer.get("hidden") == 0 and answer.get("failed") == [],
                   f"hidden {answer.get('hidden')} failed {len(answer.get('failed', default=[]))}")

    @step("part.commit.v2", "PUT the part's draft on v1, commit v2: the followers re-render, the pinned one doesn't")
    def commit_v2(self) -> None:
        self.commit_part(self.require_part(), 2, self.part_text(2), self.name("citations"))
        self.check_cascade(2)

    @step("rebase.open", "PUT a draft of follow-1 on its v2, before the part's next commit")
    def open_rebase(self) -> None:
        iid = self.require_instruction("follow-1")
        snapshot = {"name": self.name("follow-1"), "blocks": [text_block("Be brief and exact."), part_block(self.require_part())]}
        draft = self.need(self.a.put(f"/versioning/instructions/{iid}/draft", {"baseVersion": 2, "snapshot": snapshot}), 200, "save a draft on v2")
        self.rebase_rev = self.value(draft, "the draft has a rev", "draft", "rev")
        self.check("the draft is on v2", draft.get("draft", "baseVersion") == 2, f"base v{draft.get('draft', 'baseVersion')}")

    @step("part.commit.v3", "commit the part's v3: the followers re-render again")
    def commit_v3(self) -> None:
        self.commit_part(self.require_part(), 3, self.part_text(3), self.name("citations"))
        self.check_cascade(3)

    @step("rebase", "follow-1's draft from v2 is rebaseable over the re-render and commits as v4 with part v3")
    def rebase(self) -> None:
        iid = self.require_instruction("follow-1")
        if self.rebase_rev is None:
            self.check("needs the draft from rebase.open", False, "not saved")
            raise Stop("no draft")
        draft = self.need(self.a.get(f"/versioning/instructions/{iid}/draft"), 200, "read the draft")
        self.check("the draft is on v2 of v3, rebaseable",
                   draft.get("publishedVersion") == 3 and draft.get("draft", "baseVersion") == 2 and draft.get("rebaseable") is True,
                   f"v{draft.get('publishedVersion')} base v{draft.get('draft', 'baseVersion')} rebaseable {draft.get('rebaseable')}")
        commit = self.need(self.a.post(f"/versioning/instructions/{iid}/commit", {"rev": self.rebase_rev, "message": self.tag}), 200, "commit the draft")
        self.check("it is v4", commit.get("version") == 4, f"v{commit.get('version')}")
        self.reasons["follow-1"].append("COMMITTED")
        self.expected["follow-1"][4] = "Be brief and exact.\n\n" + self.part_text(3)
        read = self.need(self.a.get("/instruction/version", instructionId=iid, version=4), 200, "read v4")
        self.check("v4 keeps the draft's text and part v3", read.get("instruction") == self.expected["follow-1"][4],
                   f"rendered v{read.get('parts', 0, 'renderedVersion')}")

    @step("part.history", "GET the part's History and every version, by the versioning API and by /parts/{id}/version")
    def part_history(self) -> None:
        part = self.require_part()
        history = self.history(self.a, "parts", part, "read the History")
        self.check("v3 v2 v1: committed, committed, created",
                   history_of(history) == [(3, "COMMITTED"), (2, "COMMITTED"), (1, "CREATED")] and history.get("publishedVersion") == 3,
                   " ".join(f"v{v}:{r}" for v, r in history_of(history)))
        for version in (1, 2, 3):
            detail = self.need(self.a.get(f"/versioning/parts/{part}/versions/{version}"), 200, f"read v{version} from History")
            self.check(f"v{version}'s snapshot has its text", detail.get("snapshot", "text") == self.part_text(version), f"v{detail.get('summary', 'version')}")
            row = self.need(self.a.get(f"/parts/{part}/version", version=version), 200, f"read v{version} as a part")
            self.check(f"v{version} as a part has its text", row.get("version") == version and row.get("text") == self.part_text(version), f"v{row.get('version')}")
        latest = self.need(self.a.get(f"/parts/{part}"), 200, "read the part")
        self.check("the part reads as v3", latest.get("version") == 3, f"v{latest.get('version')}")

    @step("instructions.history", "GET each instruction's History and read every version's text")
    def instructions_history(self) -> None:
        for key in ("follow-1", "follow-2", "pinned"):
            iid = self.require_instruction(key)
            history = self.history(self.a, "instructions", iid, f"read {key}'s History")
            want = [(n, reason) for n, reason in reversed(list(enumerate(self.reasons[key], start=1)))]
            self.check(f"{key}: {' '.join(f'v{n}:{r}' for n, r in want)}", history_of(history) == want,
                       " ".join(f"v{v}:{r}" for v, r in history_of(history)))
            for version, text in sorted(self.expected[key].items()):
                read = self.need(self.a.get("/instruction/version", instructionId=iid, version=version), 200, f"read {key} v{version}")
                self.check(f"{key} v{version} has its text", read.get("instruction") == text, f"rendered v{read.get('parts', 0, 'renderedVersion')}")
        pinned = self.a.get("/instruction/version", instructionId=self.instructions["pinned"], version=1)
        self.check("pinned's box knows the part is at v3", pinned.get("parts", 0, "latestVersion") == 3,
                   f"latest v{pinned.get('parts', 0, 'latestVersion')}")

    @step("draft-before-v1", "POST /part/draft and /instruction/draft: version 0, the author's alone, until the first commit makes v1")
    def drafts_first(self) -> None:
        started = self.need(self.a.post("/part/draft", {"name": self.name("drafted part"), "text": self.drafted_text}), 200, "start a part as a draft")
        drafted = self.made_one("part", started)
        if not drafted:
            self.check("the drafted part has an id", False, "none")
            raise Stop("no id")
        draft = self.need(self.a.get(f"/versioning/parts/{drafted}/draft"), 200, "read its draft")
        self.check("it is version 0, a draft on 0", draft.get("publishedVersion") == 0 and draft.get("draft", "baseVersion") == 0,
                   f"v{draft.get('publishedVersion')} base v{draft.get('draft', 'baseVersion')}")
        mine = self.need(self.a.get("/parts", scope="mine", limit=200), 200, "list my parts")
        entry = entry_in(mine, "parts", drafted)
        self.check("my list shows it as v0 with a draft", entry is not None and entry.get("version") == 0 and entry.get("draft") is not None,
                   "listed" if entry else "not listed")
        if self.b:
            self.expect(self.b.get(f"/parts/{drafted}"), 404, "the second account can't see it", code="PART_NOT_FOUND")
        else:
            self.skip("the second account can't see it", "no SECOND_TOKEN_FILE")
        rev = self.value(draft, "the draft has a rev", "draft", "rev")
        commit = self.need(self.a.post(f"/versioning/parts/{drafted}/commit", {"rev": rev}), 200, "commit it")
        self.check("the first commit makes v1, CREATED",
                   commit.get("version") == 1 and history_of(self.history(self.a, "parts", drafted, "read its History")) == [(1, "CREATED")],
                   f"v{commit.get('version')}")

        blocks = [text_block("Units:"), part_block(drafted)]
        started = self.need(self.a.post("/instruction/draft", {"name": self.name("drafted"), "blocks": blocks}), 200, "start an instruction as a draft")
        iid = self.made_one("instruction", started)
        if not iid:
            self.check("the drafted instruction has an id", False, "none")
            raise Stop("no id")
        listed = self.need(self.a.get("/instructions"), 200, "list my instructions")
        entry = entry_in(listed, "instructions", iid)
        self.check("my list shows it as v0 with a draft", entry is not None and entry.get("version") == 0 and entry.get("draft") is not None,
                   "listed" if entry else "not listed")
        draft = self.need(self.a.get(f"/versioning/instructions/{iid}/draft"), 200, "read its draft")
        self.check("it is version 0", draft.get("publishedVersion") == 0, f"v{draft.get('publishedVersion')}")
        rev = self.value(draft, "the draft has a rev", "draft", "rev")
        commit = self.need(self.a.post(f"/versioning/instructions/{iid}/commit", {"rev": rev}), 200, "commit it")
        self.check("the first commit makes v1", commit.get("version") == 1, f"v{commit.get('version')}")
        read = self.need(self.a.get("/instruction/version", instructionId=iid, version=1), 200, "read v1")
        self.check("v1 renders the drafted part", read.get("instruction") == "Units:\n\n" + self.drafted_text, f"rendered v{read.get('parts', 0, 'renderedVersion')}")

    @step("refuse.has-parts", "POST /instruction with text only onto follow-2, which places a part: 409 INSTRUCTION_HAS_PARTS, no version")
    def refuse_has_parts(self) -> None:
        iid = self.require_instruction("follow-2")
        answer = self.a.post("/instruction", {"existingInstructionId": iid, "instructionName": self.name("follow-2"), "instruction": "Plain text only."})
        self.expect(answer, 409, "a text-only save is refused", code="INSTRUCTION_HAS_PARTS")
        history = self.history(self.a, "instructions", iid, "read follow-2's History")
        self.check("follow-2 kept its version", history.get("publishedVersion") == len(self.reasons["follow-2"]), f"v{history.get('publishedVersion')}")

    @step("refuse.part-in-use", "DELETE /parts/{id} while three instructions place it: 409 PART_IN_USE, the part stays")
    def refuse_part_in_use(self) -> None:
        part = self.require_part()
        answer = self.a.delete(f"/parts/{part}")
        self.expect(answer, 409, "the delete is refused", code="PART_IN_USE")
        self.check("it counts three placements, none blocking", answer.params.get("count") == "3" and answer.params.get("blocking") == "0",
                   f"count {answer.params.get('count')} blocking {answer.params.get('blocking')}")
        self.expect(self.a.get(f"/parts/{part}"), 200, "the part is still there")

    @step("refuse.new-part-empty", "POST /instruction with an empty new part box: 400 INSTRUCTION_NEW_PART_EMPTY, nothing made")
    def refuse_new_part_empty(self) -> None:
        answer = self.a.post("/instruction", {"instructionName": self.name("empty box"), "blocks": [text_block("Glossary:"), new_part_block("", "")]})
        if answer.status == 200:
            self.made_one("instruction", answer)
        self.expect(answer, 400, "the empty box is refused", code="INSTRUCTION_NEW_PART_EMPTY")

    @step("stale", "pinned: a draft on v1, then a save without it makes v2; the draft's commit is 409 VERSION_CHANGED_SINCE_DRAFT, another rev's 409 VERSION_DRAFT_CHANGED")
    def stale(self) -> None:
        iid = self.require_instruction("pinned")
        part = self.require_part()
        snapshot = {"name": self.name("pinned"), "blocks": [text_block("Answer in English, briefly."), part_block(part, 1)]}
        draft = self.need(self.a.put(f"/versioning/instructions/{iid}/draft", {"baseVersion": 1, "snapshot": snapshot}), 200, "save a draft on v1")
        rev = self.value(draft, "the draft has a rev", "draft", "rev")
        saved = self.need(
            self.a.post("/instruction", {"existingInstructionId": iid, "instructionName": self.name("pinned"),
                                         "blocks": [text_block("Answer in plain English."), part_block(part, 1)]}),
            200, "save v2 without the draft",
        )
        self.check("that save is v2", saved.get("version") == 2, f"v{saved.get('version')}")
        self.reasons["pinned"].append("COMMITTED")
        self.expected["pinned"][2] = "Answer in plain English.\n\n" + self.part_text(1)
        other = self.a.post(f"/versioning/instructions/{iid}/commit", {"rev": rev + 1})
        self.expect(other, 409, "a commit with another rev is refused", code="VERSION_DRAFT_CHANGED")
        answer = self.a.post(f"/versioning/instructions/{iid}/commit", {"rev": rev})
        self.expect(answer, 409, "the stale draft's commit is refused", code="VERSION_CHANGED_SINCE_DRAFT")
        self.check("it names base v1 and current v2", answer.params.get("base") == "1" and answer.params.get("current") == "2",
                   f"base {answer.params.get('base')} current {answer.params.get('current')}")
        now = self.need(self.a.get(f"/versioning/instructions/{iid}/draft"), 200, "read the draft")
        self.check("the draft is not rebaseable", now.get("rebaseable") is False and now.get("draft", "baseVersion") == 1,
                   f"base v{now.get('draft', 'baseVersion')} rebaseable {now.get('rebaseable')}")
        self.expect(self.a.delete(f"/versioning/instructions/{iid}/draft", rev=rev), 200, "discard the stale draft")
        read = self.need(self.a.get("/instruction/version", instructionId=iid, version=2), 200, "read pinned v2")
        self.check("v2 still reads the pinned part v1", read.get("instruction") == self.expected["pinned"][2], f"rendered v{read.get('parts', 0, 'renderedVersion')}")

    @step("share", "POST /parts/share with the second account to view: it reads and finds the part, may not change or delete it", second=True)
    def share(self) -> None:
        part = self.require_part()
        if not self.b_id:
            self.skip("share with the second account", "its customer id: set SECOND_CUSTOMER_ID")
            return
        self.need(self.a.post("/parts/share", {"partId": part, "targetCustomerId": self.b_id, "role": "VIEW"}), 200, "share it to view")
        self.shared = True
        seen = self.need(self.b.get(f"/parts/{part}"), 200, "the second account reads it")
        self.check("as VIEW, shared", seen.get("role") == "VIEW" and seen.get("visibility") == "shared", f"{seen.get('role')} {seen.get('visibility')}")
        self.search_finds(self.b, "shared", True, "the second account's search of what is shared with it finds it")
        self.expect(
            self.b.put(f"/versioning/parts/{part}/draft", {"baseVersion": 3, "snapshot": {"name": self.name("not mine"), "text": "x"}}),
            403, "it may not draft a change", code="VERSION_NOT_EDITABLE",
        )
        self.expect(self.b.delete(f"/parts/{part}"), 403, "it may not delete it", code="PART_DELETE_FORBIDDEN")

    @step("publish", "POST /parts/share with PUBLIC: the part is in the Library")
    def publish(self) -> None:
        part = self.require_part()
        self.need(self.a.post("/parts/share", {"partId": part, "targetCustomerId": PUBLIC, "role": "VIEW"}), 200, "publish it")
        seen = self.need(self.a.get(f"/parts/{part}"), 200, "read it")
        self.check("it is public", seen.get("visibility") == "public", seen.get("visibility"))

    @step("search", "GET /parts/search and /parts in the Library from the second account (the first when there is none): the part is there")
    def search(self) -> None:
        part = self.require_part()
        api, who = (self.b, "the second account") if self.b else (self.a, "the first account (no second)")
        self.search_finds(api, "library", True, f"{who}'s Library search finds it")
        listed = self.need(api.get("/parts", scope="library", limit=200), 200, f"{who} lists the Library")
        self.check(f"{who}'s Library lists it", part in ids_in(listed, "parts"), f"{len(ids_in(listed, 'parts'))} listed")

    @step("unpublish", "DELETE /parts/share for PUBLIC: out of the Library, still shared; then the share is taken back")
    def unpublish(self) -> None:
        part = self.require_part()
        self.need(self.a.delete("/parts/share", partId=part, targetCustomerId=PUBLIC), 200, "unpublish it")
        seen = self.need(self.a.get(f"/parts/{part}"), 200, "read it")
        want = "shared" if self.shared else "private"
        self.check(f"it is {want}", seen.get("visibility") == want, seen.get("visibility"))
        api, who = (self.b, "the second account") if self.b else (self.a, "the first account (no second)")
        self.search_finds(api, "library", False, f"{who}'s Library search no longer finds it")
        if not self.shared:
            self.skip("the share is taken back", "not shared")
            return
        self.search_finds(self.b, "shared", True, "the second account still finds it shared with it")
        self.need(self.a.delete("/parts/share", partId=part, targetCustomerId=self.b_id), 200, "take the share back")
        self.shared = False
        self.expect(self.b.get(f"/parts/{part}"), 404, "the second account can't read it now", code="PART_NOT_FOUND")

    @step("budget.cascade", f"a part with {BUDGET_FOLLOWERS} followers: each commit re-renders all of them and answers under {COMMIT_BUDGET_MS} ms",
          budget=True)
    def budget_cascade(self) -> None:
        created = self.need(self.a.post("/part", {"name": self.name("budget"), "text": f"{self.word} budget 1"}), 200, "create the budget part")
        part = self.made_one("part", created)
        if not part:
            self.check("the budget part has an id", False, "none")
            raise Stop("no id")
        followers = []
        for n in range(1, BUDGET_FOLLOWERS + 1):
            answer = self.a.post("/instruction", {"instructionName": self.name(f"budget {n}"), "blocks": [text_block(f"Follower {n}."), part_block(part)]})
            iid = self.made_one("instruction", answer) if answer.status == 200 else None
            if iid:
                followers.append(iid)
        self.check(f"{BUDGET_FOLLOWERS} followers made", len(followers) == BUDGET_FOLLOWERS, f"{len(followers)}")
        if len(followers) != BUDGET_FOLLOWERS:
            raise Stop("followers")
        times = []
        for version in range(2, 2 + self.budget_commits):
            times.append(self.commit_part(part, version, f"{self.word} budget {version}", self.name("budget")).ms)
        last = 1 + self.budget_commits
        current = sum(1 for iid in followers if self.a.get(f"/versioning/instructions/{iid}/versions").get("publishedVersion") == last)
        self.check(f"every follower re-rendered to v{last}", current == BUDGET_FOLLOWERS, f"{current}/{BUDGET_FOLLOWERS}")
        summary = f"p50 {statistics.median(times):.0f} ms, max {max(times):.0f} ms over {len(times)}"
        self.check(f"each commit under {COMMIT_BUDGET_MS} ms", max(times) < COMMIT_BUDGET_MS, summary)
        self.numbers.append(f"commit with {BUDGET_FOLLOWERS} followers: {summary} (budget {COMMIT_BUDGET_MS} ms)")

    @step("budget.search", f"{BUDGET_SEARCHES} part searches (scope all): p95 under {SEARCH_P95_BUDGET_MS} ms", budget=True)
    def budget_search(self) -> None:
        times, refused = [], []
        for _ in range(BUDGET_SEARCHES):
            answer = self.a.get("/parts/search", q=self.word, scope="all")
            if answer.status == 200:
                times.append(answer.ms)
            else:
                refused.append(answer.brief())
        self.check(f"all {BUDGET_SEARCHES} searches answer 200", not refused, refused[0] if refused else f"{len(times)}/{BUDGET_SEARCHES}")
        if not times:
            return
        summary = f"p50 {statistics.median(times):.0f} ms, p95 {percentile(times, 0.95):.0f} ms over {len(times)}"
        self.check(f"p95 under {SEARCH_P95_BUDGET_MS} ms", percentile(times, 0.95) < SEARCH_P95_BUDGET_MS, summary)
        self.numbers.append(f"part search: {summary} (budget p95 {SEARCH_P95_BUDGET_MS} ms)")

    def run(self) -> int:
        try:
            for s in STEPS:
                if s.budget and not self.budgets:
                    continue
                self.step = s.name
                if s.second and self.b is None:
                    self.skip(s.plan, "no SECOND_TOKEN_FILE")
                    continue
                try:
                    s.run(self)
                except Stop:
                    pass
        except SetupError as e:
            self.check("reach the proxy", False, str(e))
        finally:
            self.step = "cleanup"
            self.cleanup()
        return 0 if all(c.result != "FAIL" for c in self.checks) else EXIT_MISMATCH

    def cleanup(self) -> None:
        order = [m for m in reversed(self.made) if m[0] == "instruction"] + [m for m in reversed(self.made) if m[0] == "part"]
        deleted = 0
        for kind, item_id in order:
            try:
                deleted += self.remove(kind, item_id)
            except SetupError as e:
                self.check(f"delete {kind} {item_id}", False, str(e))
        self.check(f"deleted what this run made ({deleted} of {len(order)})", deleted == len(order), f"{deleted}/{len(order)}")

    def remove(self, kind: str, item_id: str) -> int:
        """Deletes [item_id] when it still carries this run's tag; 1 when it's gone afterwards."""
        path = "parts" if kind == "part" else "instructions"
        draft = self.a.get(f"/versioning/{path}/{item_id}/draft")
        if draft.status == 404:
            return 1
        if draft.status != 200:
            self.check(f"read {kind} {item_id} before deleting it", False, draft.brief())
            return 0
        version = draft.get("publishedVersion")
        if version == 0:
            name = draft.get("snapshot", "name")
        elif kind == "part":
            name = self.a.get(f"/parts/{item_id}").get("name")
        else:
            name = self.a.get("/instruction/version", instructionId=item_id, version=version).get("name")
        if not is_tagged(name, self.tag):
            self.check(f"refuse to delete {kind} {item_id}", False, f"its name lacks {self.tag}")
            return 0
        if version == 0:
            answer, status = self.a.delete(f"/versioning/{path}/{item_id}/draft"), 200
        elif kind == "part":
            answer, status = self.a.delete(f"/parts/{item_id}"), 204
        else:
            answer, status = self.a.delete(f"/instruction/{item_id}"), 200
        gone = answer.status == status and self.a.get(f"/versioning/{path}/{item_id}/draft").status == 404
        return 1 if self.check(f"delete {kind} {item_id}", gone, f"{answer.brief()}, {'gone' if gone else 'still there'}") else 0

    def report(self) -> str:
        rows = [("STEP", "CHECK", "RESULT", "GOT")] + [(c.step, c.what, c.result, c.got) for c in self.checks]
        caps = (22, 72, 6, 44)
        widths = [min(max(len(row[i]) for row in rows), caps[i]) for i in range(4)]

        def fit(text: str, width: int) -> str:
            return text if len(text) <= width else text[: width - 1] + "…"

        lines = ["  ".join(fit(row[i], widths[i]).ljust(widths[i]) for i in range(4)).rstrip() for row in rows]
        counts = {result: sum(1 for c in self.checks if c.result == result) for result in ("PASS", "FAIL", "SKIP")}
        lines.append("")
        lines.append(f"run {self.tag}: {counts['PASS']} passed, {counts['FAIL']} failed, {counts['SKIP']} skipped")
        lines.extend(self.numbers)
        return "\n".join(lines)


def read_credential(path_setting: str, environ: dict) -> str:
    path = environ.get(path_setting, "").strip()
    if not path:
        raise SetupError(f"{path_setting} is not set")
    try:
        with open(os.path.expanduser(path), encoding="utf-8") as handle:
            credential = handle.read().strip()
    except OSError as e:
        raise SetupError(f"{path_setting} can't be read ({type(e).__name__})") from None
    if not credential or any(ch.isspace() for ch in credential):
        raise SetupError(f"{path_setting} must hold one bearer token or gfy_ key and nothing else")
    return credential


def preflight(api: Api, setting: str) -> None:
    answer = api.get("/parts", limit=1)
    if answer.status in (401, 403):
        raise SetupError(f"the credential in {setting} was refused ({answer.brief()})")
    if answer.status != 200:
        raise SetupError(f"GET /parts with the credential in {setting} answered {answer.brief()}")


def second_customer_id(api: Api, environ: dict) -> str | None:
    configured = environ.get("SECOND_CUSTOMER_ID", "").strip()
    if configured:
        return configured
    profile = api.get("/profile")
    return profile.get("customerId") if profile.status == 200 else None


def plan(budgets: bool) -> str:
    lines = ["The walkthrough, in order (nothing is sent in a dry run):", ""]
    for s in STEPS:
        if s.budget and not budgets:
            continue
        marks = ", ".join(m for m, on in (("second account", s.second), ("--budgets", s.budget)) if on)
        lines.append(f"  {s.name:<22} {s.plan}" + (f"  [{marks}]" if marks else ""))
    lines.append(f"  {'cleanup':<22} delete every instruction, then every part, this run made, each only when its name carries the run tag")
    if not budgets:
        lines.append("")
        lines.append("  --budgets adds budget.cascade and budget.search.")
    return "\n".join(lines)


def main(argv: list[str] | None = None, environ: dict | None = None) -> int:
    parser = argparse.ArgumentParser(description="The Instructions Page server walkthrough; settings come from the environment (see the module docstring).")
    parser.add_argument("--dry-run", action="store_true", help="print the plan and send nothing")
    parser.add_argument("--budgets", action="store_true", help=f"also time a commit with {BUDGET_FOLLOWERS} followers and {BUDGET_SEARCHES} part searches")
    parser.add_argument("--budget-commits", type=int, default=3, help="how many budget-part commits to time (default 3)")
    args = parser.parse_args(argv)
    environ = os.environ if environ is None else environ
    if args.dry_run:
        print(plan(args.budgets))
        return 0
    try:
        base = environ.get("API_BASE", "").strip()
        if not base.startswith(("http://", "https://")):
            raise SetupError("API_BASE must be the proxy's http(s) address")
        first = Api(base, read_credential("TOKEN_FILE", environ))
        preflight(first, "TOKEN_FILE")
        second, second_id = None, None
        if environ.get("SECOND_TOKEN_FILE", "").strip():
            second = Api(base, read_credential("SECOND_TOKEN_FILE", environ))
            preflight(second, "SECOND_TOKEN_FILE")
            second_id = second_customer_id(second, environ)
    except SetupError as e:
        print(f"instructions-walkthrough: {e}", file=sys.stderr)
        return EXIT_SETUP
    walkthrough = Walkthrough(first, second, second_id, budgets=args.budgets, budget_commits=max(1, args.budget_commits))
    print(f"run {walkthrough.tag} against {base}" + ("" if second else " (one account: the two-account steps are skipped)"))
    status = walkthrough.run()
    print(walkthrough.report())
    return status


if __name__ == "__main__":
    sys.exit(main())
