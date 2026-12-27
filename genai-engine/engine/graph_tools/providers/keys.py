"""A customer's stored key, and the one way to its values: by naming the address they go to.

A connector's address, and the name of the key it uses, are both the caller's to choose, so the
name alone never gives a value. The host builds a StoredKey from what the customer's own row says
the key is for (graph/tool_credentials.py); whoever makes a request asks it for the values with
the URL the request goes to, and gets them only for an address on the list.
"""
import re
from typing import Iterable, Optional
from urllib.parse import urlsplit

from graph_tools.messages import CodedMessage
from graph_tools.providers.safe_client import ascii_host

_NAME = re.compile(r"[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+")


class KeyAddressError(CodedMessage, ValueError):
    """The key isn't for the address it was asked for."""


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


class StoredKey:
    """What the customer stored under one name; falsy when they stored none.

    `addresses` is where the values may go: a list as key_address writes them, or None for a key
    whose destination is checked elsewhere (the Mac's gateway holds the key itself) or that has no
    list yet (graph/tool_credentials.py says until when).
    """

    __slots__ = ("_values", "_ref", "_addresses")

    def __init__(self, ref: str, values: Optional[dict] = None, addresses: Optional[Iterable[str]] = None):
        self._ref = ref
        self._values = dict(values or {})
        self._addresses = None if addresses is None else frozenset(addresses)

    def __bool__(self) -> bool:
        return bool(self._values)

    def __repr__(self) -> str:
        return f"StoredKey({self._ref!r}, {len(self._values)} values)"

    def values_for(self, url: str) -> dict:
        """The values, for a request to `url` and no other; {} when none are stored. Raises
        KeyAddressError when the key isn't for that address."""
        if not self._values:
            return {}
        if self._addresses is not None:
            address = key_address(url)
            if address is None or address not in self._addresses:
                raise KeyAddressError("TOOL_KEY_NOT_FOR_ADDRESS", address=address or "this address", credentialRef=self._ref)
        return dict(self._values)
