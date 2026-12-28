"""A customer's stored key, and the one way to its values: by naming the request they go into.

A connector's address, the name of the key it uses, and where in the request the key stands are all
the caller's to choose, so the name alone never gives a value. The host builds a StoredKey from what
the customer's own row says the key is for (graph/tool_credentials.py); whoever makes a request asks
it for the values with the URL the request goes to and the request's templates, and gets them only
for an address on the list, and only where a server reads a key and publishes none (misplaced_key).
"""
import re
from typing import Iterable, Optional
from urllib.parse import urlsplit

from graph_tools.messages import CodedMessage
from graph_tools.providers.safe_client import ascii_host
from graph_tools.providers.template import placeholders

# What stands in for every key on a host that keeps the real ones out of the engine (ports/credentials.py).
GATEWAY = "gateway"

_NAME = re.compile(r"[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+")

# The query parameters that carry a key: api_key, access_token, client_secret, appid, ...
_KEY_PARAMETER = re.compile(
    r"([a-z0-9_.-]*(key|token|secret|password|signature)|auth|authorization|app[_.-]?id|sig)", re.IGNORECASE | re.ASCII
)


class KeyRefusedError(CodedMessage, ValueError):
    """The key's values aren't given for this request."""


class KeyAddressError(KeyRefusedError):
    """The key isn't for the address it was asked for."""


class KeyPlaceError(KeyRefusedError):
    """The request puts the key where it could be published or read back."""


def key_address(url: str) -> Optional[str]:
    """The address a request to `url` goes to, as a key's list has it: `https://` + host, and the
    port unless it is 443. None for one no key goes to: not https, with a user name in it, without
    a full host name, or that doesn't read as one address."""
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
        host = ascii_host(parts.hostname)
    except ValueError:
        return None
    if parts.scheme != "https" or "@" in parts.netloc or "\\" in url or not _NAME.fullmatch(host):
        return None
    return f"https://{host}" if port in (None, 443) else f"https://{host}:{port}"


def secret_values(credentials: Optional[dict]) -> list[str]:
    """The values to keep out of an answer to a request they went into (safe_client.redact)."""
    return [value for value in (credentials or {}).values() if isinstance(value, str) and value != GATEWAY]


def _credential_in(value) -> Optional[str]:
    """The first credential placeholder anywhere in `value`, a dict's keys included."""
    if isinstance(value, str):
        names = sorted(key for namespace, key in placeholders(value) if namespace == "credential")
        return f"{{{{credential.{names[0]}}}}}" if names else None
    if isinstance(value, dict):
        value = [*value.keys(), *value.values()]
    if isinstance(value, (list, tuple)):
        return next((found for found in map(_credential_in, value) if found), None)
    return None


def misplaced_key(request: dict) -> Optional[str]:
    """The placeholder of a credential the request's templates (`url`, `headers`, `query`, `body`) put
    where no key goes; None when each stands in a header's value, or is the value of a query parameter
    named for a key. Anywhere else (the path, the body, a search text) the server may keep it as
    content, for whoever asks the key's own address for it. The proxy refuses the same on save
    (KeyPlaces.kt): tests/fixtures/key_places.json has the cases."""
    path, _, rest = str(request.get("url") or "").partition("?")
    found = _credential_in(path)
    for parameter in rest.split("&"):
        name, _, value = parameter.partition("=")
        # A ";" separates parameters for some servers, so what follows it could be another one's value.
        if not _KEY_PARAMETER.fullmatch(name) or ";" in value or "#" in value:
            found = found or _credential_in(parameter)
    query = request.get("query") or {}
    if isinstance(query, dict):
        query = [[name, None if _KEY_PARAMETER.fullmatch(str(name)) else value] for name, value in query.items()]
    headers = request.get("headers") or {}
    names = list(headers) if isinstance(headers, dict) else headers
    return found or _credential_in(query) or _credential_in(names) or _credential_in(request.get("body"))


class StoredKey:
    """What the customer stored under one name; falsy when they stored none.

    `addresses` is where the values may go: a list as key_address writes them, or None for a key
    whose destination is checked elsewhere (the Mac's gateway holds the key itself) or that has no
    list yet (graph/tool_credentials.py says until when). `any_place` is for the tools saved before
    misplaced_key was checked: until then too, a key goes wherever a request puts it.
    """

    __slots__ = ("_values", "_ref", "_addresses", "_any_place")

    def __init__(
        self, ref: str, values: Optional[dict] = None, addresses: Optional[Iterable[str]] = None, *, any_place: bool = False,
    ):
        self._ref = ref
        self._values = dict(values or {})
        self._addresses = None if addresses is None else frozenset(addresses)
        self._any_place = any_place

    def __bool__(self) -> bool:
        return bool(self._values)

    def __repr__(self) -> str:
        return f"StoredKey({self._ref!r}, {len(self._values)} values)"

    def values_for(self, url: str, request: dict) -> dict:
        """The values, for the one request to `url` that is rendered from the templates in `request`;
        {} when none are stored. Raises KeyRefusedError: KeyAddressError when the key isn't for that
        address, KeyPlaceError when the request puts it where no key goes."""
        if not self._values:
            return {}
        if self._addresses is not None:
            address = key_address(url)
            if address is None:
                raise KeyRefusedError("TOOL_KEY_NO_ADDRESS")
            if address not in self._addresses:
                raise KeyAddressError("TOOL_KEY_NOT_FOR_ADDRESS", address=address, credentialRef=self._ref)
        misplaced = None if self._any_place else misplaced_key(request)
        if misplaced:
            raise KeyPlaceError("TOOL_KEY_PLACE_NOT_ALLOWED", placeholder=misplaced)
        return dict(self._values)
