#!/usr/bin/env python3
"""The passwords of the text index's roles, and the files that carry them
(README.md, step 3). No password is printed.

  passwords.sql    sets each password. It holds their SCRAM verifiers, which is
                   what psql's \\password sends too: nobody gets a password back
                   from one, so the SQL editor's history may keep it.
  <role>.json      the value of the role's secret in AWS
  <role>.txt       the role's address, for a secret of the GitHub environment

They are in a new folder that only you can read. Its path is what is printed.
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import tempfile
from pathlib import Path

ROLES = ("rag_owner", "rag_writer", "rag_reader")
ITERATIONS = 4096
# The transaction pooler. A Lambda has no way to the project's own host, which has an IPv6 address only.
PORT = 6543


def verifier(password: str, salt: bytes) -> str:
    """What Postgres keeps of the password (RFC 5803)."""
    salted = hashlib.pbkdf2_hmac("sha256", password.encode("ascii"), salt, ITERATIONS)
    stored = hashlib.sha256(hmac.digest(salted, b"Client Key", "sha256")).digest()
    server = hmac.digest(salted, b"Server Key", "sha256")
    salt64, stored64, server64 = (base64.b64encode(part).decode("ascii") for part in (salt, stored, server))
    return f"SCRAM-SHA-256${ITERATIONS}:{salt64}${stored64}:{server64}"


def address(role: str, password: str, project: str, pooler: str) -> str:
    return f"postgresql://{role}.{project}:{password}@{pooler}:{PORT}/postgres?sslmode=verify-full"


def write(folder: Path, name: str, text: str) -> None:
    with open(os.open(folder / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
        file.write(text)


def make(project: str, pooler: str, certificate: str, roles) -> Path:
    folder, statements = Path(tempfile.mkdtemp(prefix="rag-credentials-")), []
    for role in roles:
        password = secrets.token_hex(24)
        statements.append(f"ALTER ROLE {role} PASSWORD '{verifier(password, secrets.token_bytes(16))}';\n")
        dsn = address(role, password, project, pooler)
        write(folder, f"{role}.json", json.dumps({"dsn": dsn, "sslRootCert": certificate}))
        write(folder, f"{role}.txt", dsn)
    write(folder, "passwords.sql", "".join(statements))
    return folder


def main(arguments=None) -> int:
    parser = argparse.ArgumentParser(description="Makes new passwords for the text index's roles.")
    parser.add_argument("--project", required=True, help="the project ref: the 20 letters in the dashboard's address")
    parser.add_argument("--pooler", required=True, help="the pooler's host, as aws-0-us-east-1.pooler.supabase.com")
    parser.add_argument("--ca", required=True, type=Path, help="the project's certificate, as downloaded")
    parser.add_argument("roles", nargs="*", metavar="role", help=f"only these, of {', '.join(ROLES)}")
    given = parser.parse_args(arguments)
    if not re.fullmatch(r"[a-z0-9]{20}", given.project):
        parser.error("--project is the 20 letters and digits of the project ref")
    if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", given.pooler):
        parser.error("--pooler is a host name alone, without a scheme, a port or a path")
    if set(given.roles) - set(ROLES):
        parser.error(f"a role is one of {', '.join(ROLES)}")
    try:
        certificate = given.ca.read_text(encoding="ascii")
    except (OSError, UnicodeDecodeError):
        parser.error(f"{given.ca} cannot be read as a certificate")
    if "-----BEGIN CERTIFICATE-----" not in certificate or "PRIVATE KEY" in certificate:
        parser.error(f"{given.ca} is not a certificate in PEM form")
    print(make(given.project, given.pooler, certificate, given.roles or ROLES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
