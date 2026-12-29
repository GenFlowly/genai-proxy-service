"""Whether a connection to a Postgres of ours verifies the server: its
certificate and its name (sslmode=verify-full), against a CA the host gives."""
import os
import stat
import tempfile
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

TLS_REFUSED_CODE = "DATABASE_TLS_UNVERIFIED"
_VERIFIED_SSLMODES = frozenset({"verify-full"})


class DatabaseTlsError(RuntimeError):
    code = TLS_REFUSED_CODE


def write_root_cert(pem: str) -> str:
    """The CA's PEM in a file only this process can read, for libpq's sslrootcert."""
    folder = tempfile.mkdtemp(prefix="pg-ca-")
    path = os.path.join(folder, "root.crt")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IRUSR | stat.S_IWUSR)
    with os.fdopen(fd, "w") as f:
        f.write(pem)
    return path


def tls_checked_url(url: str | None, *, required: bool, root_cert_pem: str | None = None, pgsslmode: str | None = None,
                    write_cert=write_root_cert, name: str = "DATABASE_URL",
                    cert_name: str = "DATABASE_SSL_ROOT_CERT") -> str | None:
    """`url` as it may be connected with. Unless `required` it is returned as
    it is. When required it must be a postgres URL with sslmode=verify-full
    (in the URL, or PGSSLMODE) and a CA to verify against: its own
    sslrootcert, or `root_cert_pem`, which is written to a private file and
    added as sslrootcert. Raises DatabaseTlsError otherwise, a sqlite URL (the
    tests' local durable runs) included. `name` and `cert_name` are the
    variables the error names; it never holds the URL."""
    if not url or not required:
        return url
    parts = urlsplit(url)
    if parts.scheme not in ("postgres", "postgresql", "postgresql+psycopg"):
        raise DatabaseTlsError(f"{TLS_REFUSED_CODE}: {name} is not a postgres URL")
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    sslmode = (query.get("sslmode") or pgsslmode or "").strip().lower()
    if sslmode not in _VERIFIED_SSLMODES:
        raise DatabaseTlsError(f"{TLS_REFUSED_CODE}: {name} must set sslmode=verify-full (has {sslmode or 'none'})")
    if not query.get("sslrootcert"):
        if not (root_cert_pem or "").strip():
            raise DatabaseTlsError(
                f"{TLS_REFUSED_CODE}: sslmode=verify-full needs the server's CA: set sslrootcert in {name} or {cert_name}")
        query["sslrootcert"] = write_cert(root_cert_pem)
    query["sslmode"] = sslmode
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query, quote_via=quote), parts.fragment))
