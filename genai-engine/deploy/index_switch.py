#!/usr/bin/env python3
"""The unified index of a stage, switched on by the deploy itself once its set-up is done
(encoding-server/postgres/README.md). The proxy workflows run it, with nothing but Python's own library:

    index_switch.py before    right before the proxy's deploy
    index_switch.py after     after it, also when it failed

At any time one path embeds what people save, and the engine answers from the index only while the live
proxy feeds it. So the proxy goes first when the index comes on, and the engine when it goes off.

`before`, on a stage that isn't switched on yet, looks for the first step of the set-up that is missing. The
last one gives the workflow the address the engine reads the index at. With it the index's own database is
asked whether this stage's workers and its indexer have signed in lately as `rag_writer`, whose secret only they
read. The indexer does so for an event that a worker sent over the queue. So a yes means that the roles, the
certificate, the tables, both of the Lambdas' secrets, the Lambdas and the queue are there and work together. A
database where another stage's Lambdas sign in too is refused. When something is missing nothing is changed, and
the run says what. Otherwise the proxy gets INDEX_SET_UP=done with its deploy. Nothing here takes it away again,
so a database that is away during a later deploy switches nothing back. When the new proxy will not feed the
index, or the live one no longer does (a release from before the index, put back by hand), the engine stops
answering from it here.

`after` asks the live proxy (GET /health, X-Index-Saves) and gives the engine RAG_INDEX_FED=on, or takes it
away. It restarts the engine only when that changes something, and gives it only after a deploy that succeeded.

What is saved while the proxy doesn't feed an index that was in use, the index never hears of. The engine then
gets RAG_INDEX_BEHIND, and while that is there it isn't switched to the index again. A person removes it once
what was saved in between is indexed (genai-proxy-server/development.md).

INDEX_SAVES = "off" in the proxy's configuration and RAG_SEARCH_USES = "" in the engine's win over all of this.

It reads STAGE, PROXY_CONFIG and ENGINE_CONFIG (the two fly files); before: RAG_POSTGRES_DSN and
RAG_POSTGRES_SSL_ROOT_CERT; after: FEEDS (the output of before) and PROXY_DEPLOYED (the outcome of the proxy's
deploy). Nothing it prints holds a part of the address: what psql says is read here and never shown.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

SET_UP, FED, BEHIND = "INDEX_SET_UP", "RAG_INDEX_FED", "RAG_INDEX_BEHIND"
STAGES = ("development", "production")
README = "encoding-server/postgres/README.md"
# A worker signs in every few minutes, and the indexer every half an hour. More than this and they don't run.
LATELY_SECONDS = 2 * 60 * 60
CONNECT_SECONDS, ANSWER_SECONDS = 10, 30
# A call of flyctl that takes longer hangs. `secrets deploy` waits for a rolling restart: two machines, each with the engine's
# kill_timeout and its start.
FLY_SECONDS, FLY_RESTART_SECONDS = 45, 8 * 60
# The workflows give the step 15 minutes. Whatever still runs a minute before that ends with an error that names it.
STEP_SECONDS = 14 * 60
STARTED = time.monotonic()
# One answer of /health is one machine's.
IN_A_ROW = 5
# What a release says that does not feed the index.
NOT_FED = ("", "off")

# Seconds since this stage's workers and its indexer signed in last (-1: never), and how many of another stage's have lately.
# The count of chunks is there for the right to read them.
SIGN_INS = """
SELECT concat_ws(' ', coalesce(extract(epoch FROM now() - max(at) FILTER (WHERE stage = '{stage}' AND who = 'worker'))::bigint, -1),
                      coalesce(extract(epoch FROM now() - max(at) FILTER (WHERE stage = '{stage}' AND who = 'indexer'))::bigint, -1),
                      count(*) FILTER (WHERE stage <> '{stage}' AND at > now() - make_interval(secs => {lately})))
FROM rag.rag_sign_ins WHERE (SELECT count(*) FROM (SELECT FROM rag.rag_chunks LIMIT 1) c) >= 0
"""


class Failed(Exception):
    """What ends the step. The message is shown."""


def say(text: str, level: str = "notice") -> None:
    print(f"::{level}::{text}", flush=True)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(f"{text}\n\n")


def stage() -> str:
    name = os.environ["STAGE"]
    if name not in STAGES:
        raise Failed("STAGE is not one of the stages")
    return name


def sign_ins() -> str:
    return SIGN_INS.format(stage=stage(), lately=LATELY_SECONDS)


def engine_app() -> str:
    return f"genai-retrieval-server-{stage()}"


def proxy_app() -> str:
    return f"genai-proxy-server-{stage()}"


def setting(config: str, name: str) -> str:
    """A setting of one of the two fly files."""
    return str(tomllib.loads(Path(os.environ[config]).read_text())["env"].get(name, "")).strip()


# --- Fly ------------------------------------------------------------------------
def flyctl(*arguments: str, given: str = "", tries_left: int = 3) -> str:
    """Tried again: whatever is asked of it here may be done twice. After a call that hung only a list is, and once."""
    seconds = FLY_RESTART_SECONDS if arguments[:2] == ("secrets", "deploy") else float(os.environ.get("FLY_SECONDS", FLY_SECONDS))
    may_hang = arguments[1] == "list"
    while True:
        left = float(os.environ.get("STEP_SECONDS", STEP_SECONDS)) - (time.monotonic() - STARTED)
        if left <= 0:
            raise Failed(f"The step's time was over before flyctl {arguments[0]} {arguments[1]}")
        try:
            done = subprocess.run(["flyctl", *arguments], input=given, stdout=subprocess.PIPE, text=True, timeout=min(seconds, left))
        except subprocess.TimeoutExpired:
            if may_hang:
                may_hang = False
                continue
            raise Failed(f"flyctl {arguments[0]} {arguments[1]} did not end in time") from None
        if not done.returncode:
            return done.stdout
        tries_left -= 1
        if not tries_left:
            raise Failed(f"flyctl {arguments[0]} {arguments[1]} failed")
        pause()


def _listed(*arguments: str) -> list[dict]:
    try:
        found = json.loads(flyctl(*arguments, "--json"))
    except ValueError:
        found = ""
    if found is None:
        return []
    if not isinstance(found, list) or not all(isinstance(entry, dict) for entry in found):
        raise Failed(f"flyctl {arguments[0]} {arguments[1]} answered in a form this script does not know")
    return found


def has_secret(app: str, name: str) -> bool:
    names = [secret.get("name") for secret in _listed("secrets", "list", "--app", app)]
    # Taken for "not there", an entry of another form would keep the engine on an index that is no longer fed.
    if not all(isinstance(known, str) and known for known in names):
        raise Failed("flyctl secrets list answered in a form this script does not know")
    return name in names


def machines(app: str) -> list[dict]:
    return _listed("machines", "list", "--app", app)


def set_staged(app: str, name: str, value: str) -> None:
    flyctl("secrets", "import", "--app", app, "--stage", given=f"{name}={value}\n")


def feed_engine(on: bool) -> None:
    """One rolling restart, and the engine's health checks after it."""
    if on:
        set_staged(engine_app(), FED, "on")
    else:
        flyctl("secrets", "unset", "--app", engine_app(), "--stage", FED)
    flyctl("secrets", "deploy", "--app", engine_app())
    for machine in machines(engine_app()):
        if machine.get("state") == "stopped":
            flyctl("machine", "start", machine["id"], "--app", engine_app())
    for attempt in range(tries()):
        if attempt:
            pause()
        if {check.get("status") for machine in machines(engine_app()) for check in machine.get("checks") or []} == {"passing"}:
            return
    raise Failed(f"{engine_app()} did not reach passing health checks after {FED} was {'set' if on else 'removed'}")


def tries() -> int:
    return int(os.environ.get("WAIT_ATTEMPTS", "24"))


def pause(at_most: float = 60) -> None:
    time.sleep(min(at_most, float(os.environ.get("WAIT_SECONDS", "5"))))


# --- whether the set-up is done ----------------------------------------------------
def signed_in_lately(address: dict[str, str], certificate: str) -> str:
    """What is missing, or nothing."""
    with tempfile.TemporaryDirectory(prefix="index-ca-") as folder:
        ca = Path(folder) / "root.crt"
        ca.write_text(certificate.strip() + "\n")
        environment = {
            "PATH": os.environ.get("PATH", ""), "HOME": folder, "LC_ALL": "C", **address,
            "PGSSLMODE": "verify-full", "PGSSLROOTCERT": str(ca), "PGCONNECT_TIMEOUT": str(CONNECT_SECONDS)}
        try:
            done = subprocess.run(
                ["psql", "--no-psqlrc", "--no-password", "--tuples-only", "--no-align", "--set=VERBOSITY=sqlstate",
                 f"--command={sign_ins()}"],
                env=environment, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=ANSWER_SECONDS)
        except subprocess.TimeoutExpired:
            return "step 8: the database of RAG_POSTGRES_DSN did not answer in time"
        except FileNotFoundError:
            return "psql, which this runner lacks, so nothing could be asked"
    if done.returncode:
        return _failure(done.stderr)
    try:
        worker, indexer, others = (int(number) for number in done.stdout.split())
    except ValueError:
        return "step 6: the database's answer could not be read"
    if others:
        return (f"step 5 or 8: the Lambdas of another stage use this database too, or did in the last two hours. {stage()} needs "
                "the addresses of its own Supabase project")
    if worker < 0:
        return ("step 6: no worker of the index has signed in as rag_writer yet. They try every five minutes once the "
                "writer's secret has its value")
    if indexer < 0:
        return ("step 6: the workers have signed in, and the Lambda that takes the events from the queue has not yet. It follows "
                "within five minutes; else look at the alarms of index-events")
    if worker > LATELY_SECONDS:
        return "step 6: the index's workers have not signed in as rag_writer for more than two hours. Look at their alarms"
    if indexer > LATELY_SECONDS:
        return "step 6: the Lambda that takes the events has not signed in for more than two hours. Look at the alarms of index-events"
    return ""


def _failure(said: str) -> str:
    said = said.lower()
    if any(code in said for code in ("42p01", "3f000", "42501")):
        return "step 6: the tables are not there, or rag_reader may not read them. Call the index-schema Lambda"
    if "certificate" in said or "ssl" in said:
        return "step 4 or 8: the database's certificate could not be verified with RAG_POSTGRES_SSL_ROOT_CERT"
    if any(words in said for words in ("authentication failed", "tenant or user not found", "does not exist", "no password")):
        return "step 3 or 8: the database refused the role or the password of RAG_POSTGRES_DSN"
    return "step 8: the database of RAG_POSTGRES_DSN could not be asked"


def missing() -> str:
    """The first step of the set-up that isn't done, or nothing."""
    dsn, certificate = (os.environ.get(name, "").strip() for name in ("RAG_POSTGRES_DSN", "RAG_POSTGRES_SSL_ROOT_CERT"))
    lacking = [name for name, value in (("RAG_POSTGRES_DSN", dsn), ("RAG_POSTGRES_SSL_ROOT_CERT", certificate)) if not value]
    if lacking:
        return f"step 8: the {stage()} environment has no {' and no '.join(lacking)}"
    if "-----BEGIN CERTIFICATE-----" not in certificate:
        return "step 8: RAG_POSTGRES_SSL_ROOT_CERT is not a certificate as PEM text"
    try:
        parts = urlsplit(dsn)
        host, port, user, password = parts.hostname, parts.port or 5432, unquote(parts.username or ""), unquote(parts.password or "")
        mode = parse_qs(parts.query).get("sslmode")
    except ValueError:
        return "step 8: RAG_POSTGRES_DSN is not an address"
    if parts.scheme not in ("postgresql", "postgres") or not host or not password:
        return "step 8: RAG_POSTGRES_DSN is not an address with a host, a role and a password"
    if user.split(".")[0] != "rag_reader":
        return "step 8: RAG_POSTGRES_DSN does not sign in as rag_reader"
    if mode != ["verify-full"]:
        return "step 8: RAG_POSTGRES_DSN lacks sslmode=verify-full"
    if host.rstrip(".").endswith((".supabase.com", ".supabase.co")) and port != 6543:
        return "step 8: RAG_POSTGRES_DSN is not the transaction pooler's address, port 6543"
    return signed_in_lately(
        {"PGHOST": host, "PGPORT": str(port), "PGUSER": user, "PGPASSWORD": password,
         "PGDATABASE": unquote(parts.path.strip("/")) or "postgres"}, certificate)


# --- the two steps -------------------------------------------------------------------
def is_set_up() -> bool | None:
    """None when neither Fly nor the live proxy says."""
    try:
        return has_secret(proxy_app(), SET_UP)
    except Failed as e:
        print(e, flush=True)
    said = proxy_says()
    return None if said is None else said != ""


def take_engine_back(fed: bool = True) -> None:
    """It answers as before the index, and the index misses what is saved from now on."""
    if not has_secret(engine_app(), BEHIND):
        set_staged(engine_app(), BEHIND, "on")
    if fed:
        feed_engine(False)


def hold_engine_back() -> None:
    """For an engine that is fed: not when the index is known to have missed something, or when the live proxy says that it does
    not feed it. A proxy that doesn't answer says nothing."""
    if not has_secret(engine_app(), FED):
        return
    cause, answers = f"{BEHIND} was already there", []
    if not has_secret(engine_app(), BEHIND):
        for question in range(IN_A_ROW):
            if question:
                pause(at_most=2)
            answers.append(proxy_says())
            if answers[-1] in NOT_FED:
                break
        else:
            if set(answers) == {None}:
                say(f"The live proxy of {stage()} did not answer /health, so whether it has fed the unified index until now is not known. "
                    "The engine goes on answering from it. After a rollback by hand, see genai-proxy-server/development.md, \"By hand\".", "warning")
            return
        cause = seen(answers)
    take_engine_back()
    say(f"The unified index of {stage()} has missed what was saved while the live proxy did not feed it: the engine answers as "
        f"before it. Cause: {cause}. genai-proxy-server/development.md says what comes before {BEHIND} is removed.", "warning")


def before() -> None:
    saves, uses = setting("PROXY_CONFIG", "INDEX_SAVES") == "on", setting("ENGINE_CONFIG", "RAG_SEARCH_USES")
    set_up = was_set_up = is_set_up()
    if set_up is None:
        if not saves:
            raise Failed("Neither Fly nor the live proxy says whether the engine answers from the index, and the new proxy stops feeding it")
        say(f"Whether the unified index of {stage()} is set up could not be asked: this deploy leaves it as it is.", "warning")
    elif not set_up:
        reason = ('INDEX_SAVES is not "on" in the proxy\'s configuration' if not saves
                  else "RAG_SEARCH_USES is empty in the engine's configuration" if not uses else missing())
        if reason:
            say(f"The unified index of {stage()} stays off, and everything is as before it. Missing: {reason}. ({README})")
        else:
            try:
                set_staged(proxy_app(), SET_UP, "done")
                set_up = True
                say(f"The set-up of the unified index of {stage()} is done: this deploy switches it on.")
            except Failed as e:
                say(f"The unified index of {stage()} is set up, but could not be switched on: {e}. The next deploy tries again.", "warning")
    feeds = ("on" if saves else "off") if set_up else ""
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        f.write(f"feeds={feeds}\n")
    if set_up is None:
        return
    if feeds == "on":
        try:
            hold_engine_back()
        except Failed as e:
            if was_set_up:
                raise
            say(f"Whether the engine of {stage()} already answers from the index could not be asked: {e}.", "warning")
        return
    try:
        fed = has_secret(engine_app(), FED)
        if fed or set_up:
            take_engine_back(fed)
        if fed:
            say("The proxy is about to stop feeding the unified index: the engine answers as before it from now on.")
    except Failed:
        if set_up:
            raise
        say(f"Fly did not say whether the engine of {stage()} answers from an index. None is set up there.", "warning")


def proxy_says() -> str | None:
    """on, off, nothing when the live proxy has no index, or None when it doesn't answer. A 200 with anything but the proxy's
    healthy status is another's answer."""
    done = subprocess.run(["curl", "--silent", "--max-time", "10", "--dump-header", "-", "--output", "-",
                           f"https://{proxy_app()}.fly.dev/health"], capture_output=True, text=True, errors="replace")
    head, _, body = done.stdout.partition("\n\n")
    lines = head.splitlines()
    if done.returncode or not lines or lines[0].split()[1:2] != ["200"]:
        return None
    try:
        status = json.loads(body)
    except ValueError:
        return None
    if not isinstance(status, dict) or status.get("status") != "healthy":
        return None
    for line in lines[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "x-index-saves":
            return value.strip().lower()
    return ""


def seen(answers: list) -> str:
    """What the last answer of the live proxy says against the index."""
    last = next((said for said in reversed(answers) if said is not None), None)
    if last == "off":
        return "the live proxy answered X-Index-Saves: off"
    if last == "":
        return "the live proxy answered without X-Index-Saves, as a release from before the index does"
    return "not every machine of the proxy is known to have the new release"


def one_release() -> bool:
    """Whether every machine of the proxy has the same image, the stopped ones too: they may be started again."""
    images = [(machine.get("image_ref") or {}).get("digest") for machine in machines(proxy_app())]
    if not images or not all(images):
        raise Failed("flyctl machines list names no image_ref.digest for a machine of the proxy, so nothing tells whether they all "
                     "have the new release")
    return len(set(images)) == 1


def ask_proxy(expected: str, fed: bool) -> tuple[bool, list]:
    """Whether every machine of the live proxy says so, as far as answers in a row can tell, and all that was said (None: no
    answer). For an engine that is fed, one answer that the index is not is enough."""
    in_a_row, answers = 0, []
    for attempt in range(tries()):
        if attempt and not in_a_row:
            pause()
        said = proxy_says()
        answers.append(said)
        if fed and said in NOT_FED:
            break
        in_a_row = in_a_row + 1 if said == expected else 0
        if in_a_row >= IN_A_ROW:
            if one_release():
                return True, answers
            in_a_row = 0
    return False, answers


def after() -> None:
    expected, deployed = os.environ.get("FEEDS", ""), os.environ.get("PROXY_DEPLOYED") == "success"
    if not expected:
        return
    fed = has_secret(engine_app(), FED)
    if not deployed:
        # The release before is live, in part or as a whole. It may take the engine back, and never brings it on.
        said = proxy_says() if fed else None
        if said in NOT_FED:
            take_engine_back()
            say(f"The proxy's deploy did not succeed, and the engine of {stage()} answers as before the unified index. Cause: {seen([said])}.", "warning")
            return
        say(f"The proxy's deploy did not succeed: the engine of {stage()} is not switched to the unified index by this run.", "warning")
        return
    settled, answers = ask_proxy(expected, fed)
    if set(answers) == {None}:
        raise Failed(f"The live proxy does not answer /health: whether the engine answers from the unified index stays as it was, {'on' if fed else 'off'}.")
    if fed and expected == "on" and not settled and not set(answers) & set(NOT_FED):
        say(f"Not every machine of the proxy of {stage()} is known to feed the unified index, and none said that it does not: the engine "
            "goes on answering from it. Look at the proxy's machines (flyctl machines list) and its /health.", "warning")
    elif not settled and expected == "on":
        if fed:
            take_engine_back()
        say(f"The live proxy does not feed the unified index of {stage()}, or not every machine of it: the engine answers as before it. "
            f"Cause: {seen(answers)}. Look at the proxy's deploy and its /health.", "warning")
    elif expected == "off":
        if fed:
            take_engine_back()
        say(f"The unified index of {stage()} is off: the proxy embeds and the engine answers as before it.")
    elif not fed and has_secret(engine_app(), BEHIND):
        say(f"The proxy feeds the unified index of {stage()} again, and the engine still answers as before it: the index has not heard of "
            f"what was saved while it was off. genai-proxy-server/development.md says what comes before {BEHIND} is removed.", "warning")
    else:
        if not fed:
            feed_engine(True)
        uses = setting("ENGINE_CONFIG", "RAG_SEARCH_USES")
        say(f"The unified index of {stage()} is on: the proxy feeds it, and the engine answers "
            + (f"from it ({uses})." if uses else "as before it, because RAG_SEARCH_USES is empty."))


def main(arguments: list[str]) -> int:
    steps = {"before": before, "after": after}
    if len(arguments) != 1 or arguments[0] not in steps:
        print("usage: index_switch.py before|after", file=sys.stderr)
        return 2
    try:
        steps[arguments[0]]()
    except Failed as e:
        print(f"::error::{e}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
