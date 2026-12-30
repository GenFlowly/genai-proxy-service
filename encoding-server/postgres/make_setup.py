#!/usr/bin/env python3
"""Makes the files that set up a stage's search database (README.md):

  python3 make_setup.py development

It asks for the address of the stage's Supabase project, looks whether that is
Supabase, and writes four files into a new folder that only you can read:

  supabase.sql     for the SQL editor: setup.sql, and the two roles' passwords
                   as SCRAM verifiers, as psql's \\password sends them. Nobody
                   gets a password back from one, so the editor may keep it.
  aws.json         the value of the parameter in AWS
  github-dsn.txt   the value of the GitHub secret RAG_POSTGRES_DSN
  github-ca.txt    the value of the GitHub secret RAG_POSTGRES_SSL_ROOT_CERT

No password is printed, and none is asked for.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import ssl
import struct
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CERTIFICATE = HERE / "supabase-ca.crt"
STAGES = ("development", "production")
WRITER, READER = "rag_writer", "rag_reader"
ITERATIONS = 4096
# The transaction pooler. A Lambda has no way to the project's own host, which has an IPv6 address only.
PORT = 6543
# What a standard parameter holds, and only that is free.
PARAMETER_SIZE = 4096
ADDRESS = re.compile(r"postgres(?:ql)?://postgres\.([a-z0-9]{20}):.*@([a-z0-9-]+\.pooler\.supabase\.com):\d+/postgres(?:\?.*)?")


class Refused(Exception):
    pass


def project_of(address: str) -> tuple:
    """(project, pooler host) of the address that Supabase shows."""
    found = ADDRESS.fullmatch(address.strip().strip("\"'"))
    if not found:
        raise Refused("That is not the address of the transaction pooler. It starts with postgresql://postgres. and has"
                      " .pooler.supabase.com in it (README.md, step 2).")
    return found.groups()


def look_at(host: str, certificate: str) -> None:
    """Connects to the pooler as the Lambdas will, to see that `certificate` vouches for it. Nobody signs in."""
    try:
        with socket.create_connection((host, PORT), timeout=10) as plain:
            plain.sendall(struct.pack("!ii", 8, 80877103))
            if plain.recv(1) != b"S":
                raise Refused(f"{host} takes no connection with TLS.")
            with ssl.create_default_context(cadata=certificate).wrap_socket(plain, server_hostname=host):
                pass
    except ssl.SSLCertVerificationError:
        raise Refused(f"{CERTIFICATE.name} does not vouch for {host}. Download the project's own certificate"
                      f" (Database, Settings, SSL Configuration), put it in the place of {CERTIFICATE}, and start again.") from None
    except OSError as e:
        raise Refused(f"{host} does not answer ({type(e).__name__}). Is the address right, and are you online?") from None


def verifier(password: str, salt: bytes) -> str:
    """What Postgres keeps of the password (RFC 5803)."""
    salted = hashlib.pbkdf2_hmac("sha256", password.encode("ascii"), salt, ITERATIONS)
    stored = hashlib.sha256(hmac.digest(salted, b"Client Key", "sha256")).digest()
    server = hmac.digest(salted, b"Server Key", "sha256")
    salt64, stored64, server64 = (base64.b64encode(part).decode("ascii") for part in (salt, stored, server))
    return f"SCRAM-SHA-256${ITERATIONS}:{salt64}${stored64}:{server64}"


def folder_of(stage: str) -> Path:
    return Path(tempfile.gettempdir()) / f"rag-setup-{stage}"


def files(project: str, pooler: str, certificate: str) -> dict:
    passwords = {role: secrets.token_hex(24) for role in (WRITER, READER)}
    addresses = {role: f"postgresql://{role}.{project}:{password}@{pooler}:{PORT}/postgres?sslmode=verify-full"
                 for role, password in passwords.items()}
    statements = "".join(f"ALTER ROLE {role} PASSWORD '{verifier(password, secrets.token_bytes(16))}';\n"
                         for role, password in passwords.items())
    parameter = json.dumps({"dsn": addresses[WRITER], "sslRootCert": certificate})
    if len(parameter) > PARAMETER_SIZE:
        raise Refused(f"The parameter would be {len(parameter)} characters long, and AWS takes {PARAMETER_SIZE}:"
                      f" {CERTIFICATE.name} may hold one certificate only.")
    return {"supabase.sql": f"{(HERE / 'setup.sql').read_text(encoding='utf-8')}\n{statements}\nSELECT 'done' AS setup;\n",
            "aws.json": parameter, "github-dsn.txt": addresses[READER], "github-ca.txt": certificate}


def write(folder: Path, content: dict) -> None:
    try:
        folder.mkdir(mode=0o700)
    except FileExistsError:
        raise Refused(f"The files of an earlier start are still there. Go on with those, or delete them first:\n"
                      f"rm -r {folder}") from None
    for name, text in content.items():
        with open(os.open(folder / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
            file.write(text)


def main(arguments) -> int:
    if len(arguments) != 1 or arguments[0] not in STAGES:
        print(f"Say which stage: python3 {Path(__file__).name} {' or '.join(STAGES)}", file=sys.stderr)
        return 2
    try:
        project, pooler = project_of(input("Paste the address from Supabase, then press Return:\n"))
        certificate = CERTIFICATE.read_text(encoding="ascii")
        look_at(pooler, certificate)
        write(folder_of(arguments[0]), files(project, pooler, certificate))
    except Refused as e:
        print(f"\nStopped, nothing was made. {e}", file=sys.stderr)
        return 1
    print(f"\nDone: the files for {arguments[0]} are made."
          f"\nRun the SQL only in the Supabase project with this ID: {project}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
