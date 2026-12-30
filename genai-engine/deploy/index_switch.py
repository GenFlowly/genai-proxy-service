#!/usr/bin/env python3
"""The unified index of a stage, switched on by the deploy itself once its set-up is done
(encoding-server/postgres/README.md). The proxy workflows run it, with nothing but Python's own library:

    index_switch.py before    right before the proxy's deploy
    index_switch.py after     after it, also when it failed

At any time one path embeds what people save, and the engine answers from the index only while the live
proxy feeds it. So the proxy goes first when the index comes on, and the engine when it goes off.

`before`, on a stage that isn't switched on yet, looks for the first step of the set-up that is missing. The
last one gives the workflow the address the engine reads the index at. With it the index's own database is
asked whether `rag_writer`, whose secret only the index's Lambdas read, has signed in lately: that is true only
once the roles, the certificate, the tables, both of the Lambdas' secrets and the Lambdas are there. When
something is missing nothing is changed, and the run says what. Otherwise the proxy gets INDEX_SET_UP=done with
its deploy. Nothing takes it away again, so a database that is away during a later deploy switches nothing back.
When the new proxy will not feed the index, the engine stops answering from it here.

`after` asks the live proxy (GET /health, X-Index-Saves) and gives the engine RAG_INDEX_FED=on, or takes it
away. It restarts the engine only when that changes something.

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

SET_UP, FED = "INDEX_SET_UP", "RAG_INDEX_FED"
README = "encoding-server/postgres/README.md"
# The Lambdas sign in every few minutes. More than this and they don't run.
LATELY_SECONDS = 2 * 60 * 60
CONNECT_SECONDS, ANSWER_SECONDS = 10, 30

LAST_SIGN_IN = """
SELECT coalesce(extract(epoch FROM now() - max(s.at))::bigint, -1) FROM rag.rag_sign_ins s
WHERE s.role = 'rag_writer' AND (SELECT count(*) FROM (SELECT FROM rag.rag_chunks LIMIT 1) c) >= 0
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
    return os.environ["STAGE"]


def engine_app() -> str:
    return f"genai-retrieval-server-{stage()}"


def proxy_app() -> str:
    return f"genai-proxy-server-{stage()}"


def setting(config: str, name: str) -> str:
    """A setting of one of the two fly files."""
    return str(tomllib.loads(Path(os.environ[config]).read_text())["env"].get(name, "")).strip()


# --- Fly ------------------------------------------------------------------------
def flyctl(*arguments: str, given: str = "") -> str:
    done = subprocess.run(["flyctl", *arguments], input=given, stdout=subprocess.PIPE, text=True)
    if done.returncode:
        raise Failed(f"flyctl {arguments[0]} {arguments[1]} failed")
    return done.stdout


def has_secret(app: str, name: str) -> bool:
    return name in {secret.get("name") for secret in json.loads(flyctl("secrets", "list", "--app", app, "--json") or "[]")}


def machines() -> list[dict]:
    return json.loads(flyctl("machines", "list", "--app", engine_app(), "--json"))


def feed_engine(on: bool) -> None:
    """One rolling restart, and the engine's health checks after it."""
    if on:
        flyctl("secrets", "import", "--app", engine_app(), "--stage", given=f"{FED}=on\n")
    else:
        flyctl("secrets", "unset", "--app", engine_app(), "--stage", FED)
    flyctl("secrets", "deploy", "--app", engine_app())
    for machine in machines():
        if machine.get("state") == "stopped":
            flyctl("machine", "start", machine["id"], "--app", engine_app())
    for attempt in range(tries()):
        if attempt:
            pause()
        if {check.get("status") for machine in machines() for check in machine.get("checks") or []} == {"passing"}:
            return
    raise Failed(f"{engine_app()} did not reach passing health checks after {FED} was {'set' if on else 'removed'}")


def tries() -> int:
    return int(os.environ.get("WAIT_ATTEMPTS", "24"))


def pause() -> None:
    time.sleep(float(os.environ.get("WAIT_SECONDS", "5")))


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
                 f"--command={LAST_SIGN_IN}"],
                env=environment, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=ANSWER_SECONDS)
        except subprocess.TimeoutExpired:
            return "step 8: the database of RAG_POSTGRES_DSN did not answer in time"
        except FileNotFoundError:
            return "psql, which this runner lacks, so nothing could be asked"
    if done.returncode:
        return _failure(done.stderr)
    try:
        seconds = int(done.stdout.strip())
    except ValueError:
        return "step 6: the database's answer could not be read"
    if seconds < 0:
        return ("step 6: no Lambda of the index has signed in as rag_writer yet. They try every five minutes once the "
                "writer's secret has its value")
    if seconds > LATELY_SECONDS:
        return "step 6: the index's Lambdas have not signed in as rag_writer for more than two hours. Look at their alarms"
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
def before() -> None:
    saves, uses = setting("PROXY_CONFIG", "INDEX_SAVES") == "on", setting("ENGINE_CONFIG", "RAG_SEARCH_USES")
    set_up = has_secret(proxy_app(), SET_UP)
    if not set_up:
        reason = ('INDEX_SAVES is not "on" in the proxy\'s configuration' if not saves
                  else "RAG_SEARCH_USES is empty in the engine's configuration" if not uses else missing())
        if reason:
            say(f"The unified index of {stage()} stays off, and everything is as before it. Missing: {reason}. ({README})")
        else:
            flyctl("secrets", "import", "--app", proxy_app(), "--stage", given=f"{SET_UP}=done\n")
            say(f"The set-up of the unified index of {stage()} is done: this deploy switches it on.")
            set_up = True
    feeds = ("on" if saves else "off") if set_up else ""
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        f.write(f"feeds={feeds}\n")
    if feeds != "on" and has_secret(engine_app(), FED):
        feed_engine(False)
        say("The proxy is about to stop feeding the unified index: the engine answers as before it from now on.")


def proxy_says() -> str | None:
    """on, off, nothing when the live proxy has no index, or None when it doesn't answer."""
    done = subprocess.run(["curl", "--silent", "--max-time", "10", "--dump-header", "-", "--output", os.devnull,
                           f"https://{proxy_app()}.fly.dev/health"], capture_output=True, text=True)
    lines = done.stdout.splitlines()
    if done.returncode or not lines or lines[0].split()[1:2] != ["200"]:
        return None
    for line in lines[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "x-index-saves":
            return value.strip().lower()
    return ""


def after() -> None:
    expected, deployed = os.environ.get("FEEDS", ""), os.environ.get("PROXY_DEPLOYED") == "success"
    fed = has_secret(engine_app(), FED)
    if not expected and not fed:
        return
    said = None
    for attempt in range(tries()):
        if attempt:
            pause()
        said = proxy_says()
        if said == expected or (said is not None and not deployed):
            break
    if said is None:
        raise Failed(f"The live proxy does not answer /health: whether the engine answers from the unified index stays as it was, {'on' if fed else 'off'}.")
    if (said == "on") != fed:
        feed_engine(said == "on")
    if said == "on":
        uses = setting("ENGINE_CONFIG", "RAG_SEARCH_USES")
        say(f"The unified index of {stage()} is on: the proxy feeds it, and the engine answers "
            + (f"from it ({uses})." if uses else "as before it, because RAG_SEARCH_USES is empty."))
    elif expected == "on":
        say(f"The live proxy does not feed the unified index of {stage()}: the engine answers as before it. "
            "Look at the proxy's deploy and its /health.", "warning")
    else:
        say(f"The unified index of {stage()} is off: the proxy embeds and the engine answers as before it.")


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
