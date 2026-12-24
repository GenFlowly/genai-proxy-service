"""Text that spells a key out, by the proxy's rules (CredentialHeaders.kt and
the log half of SecretRedaction.kt; desktop-app/src/connectors/credentialHeaders.ts
is the same port): a connector header or a Mac-run server's argument that
holds a key is refused, since a key is kept once under a name and only named
(`{{credential.<name>}}`, a secret name)."""
import re

CREDENTIAL_HEADER_NAMES = ("authorization", "proxy-authorization", "cookie", "x-api-key", "api-key", "apikey",
                           "x-auth-token", "x-access-token")
PLACEHOLDER_PREFIX = "{{credential."
PLACEHOLDER_EXAMPLE = PLACEHOLDER_PREFIX + "some_key}}"

_KEY = r"A-Za-z0-9_\-"
_PLACEHOLDER = re.compile(r"\{\{[^}]*}}")
_LABELLED = re.compile(r"\b(authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password)"
                       r"([\"']?\s*[:=]\s*[\"']?)(?:bearer\s+)?[^\s\"',;&}\]]+", re.IGNORECASE)
_QUERY_PARAM = re.compile(r"([?&][a-z_-]*(?:key|token|secret|signature|sig)=)[^&\s\"'#]+", re.IGNORECASE)
_BEARER = re.compile(r"\bbearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
_JWT = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}")
_VENDOR_PREFIXED = re.compile(r"(?<![A-Za-z0-9])(?:sk-|sk_|xai-|gsk_|pa-|AIza|hf_|tvly-|ek_|gfy_|fm2_|ghp_|github_pat_|"
                              rf"xoxb-|xoxp-)(?:[{_KEY}*…]|\.{{2,}})+")
_MASKED_WITH_TAIL = re.compile(rf"(?<![{_KEY}])[{_KEY}]*(?:\*{{3,}}|…|\.{{3,}})[{_KEY}]+")
_MASKED_WITH_HEAD = re.compile(rf"(?<![{_KEY}])[{_KEY}]{{2,}}\*{{3,}}")
_SECRET_RUN = re.compile(rf"(?<![{_KEY}+/])[{_KEY}+/]{{32,}}=*")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_HEX = re.compile(r"^[0-9a-f_-]+$", re.IGNORECASE)
_FILE_PATH = re.compile(r"^(?:~|\.{1,2})?/\S*$")
_MARKER = "[redacted]"


def _looks_like_secret(run: str) -> bool:
    if _UUID.match(run) or _HEX.match(run):
        return False
    return bool(re.search("[a-z]", run) and re.search("[A-Z]", run) and re.search("[0-9]", run))


def redacted(text: str) -> bool:
    """Whether SecretRedaction.redactLog would mask anything in `text`."""
    if not text:
        return False
    out = _LABELLED.sub(lambda m: f"{m.group(1)}{m.group(2)}{_MARKER}", text)
    out = _QUERY_PARAM.sub(lambda m: f"{m.group(1)}{_MARKER}", out)
    out = _BEARER.sub(f"Bearer {_MARKER}", out)
    out = _JWT.sub(_MARKER, out)
    out = _VENDOR_PREFIXED.sub(_MARKER, out)
    out = _MASKED_WITH_TAIL.sub(_MARKER, out)
    out = _MASKED_WITH_HEAD.sub(_MARKER, out)
    out = _SECRET_RUN.sub(lambda m: _MARKER if _looks_like_secret(m.group(0)) else m.group(0), out)
    return out != text


def holds_plain_secret(name: str, value: str) -> bool:
    """CredentialHeaders.holdsPlainSecret: a credential header that names no
    placeholder does; so does any text holding a key-shaped token, placeholders
    aside. A file path is judged one segment at a time (UA-649)."""
    if name.strip().lower() in CREDENTIAL_HEADER_NAMES and PLACEHOLDER_PREFIX not in value:
        return True
    pieces = value.split("/") if _FILE_PATH.match(value) else [value]
    return any(redacted(_PLACEHOLDER.sub("", piece)) for piece in pieces)
