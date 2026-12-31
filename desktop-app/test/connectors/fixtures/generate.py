"""Golden fixtures for desktop-app/src/connectors, written by the cloud's own Python.

Every expected value in fixtures/golden/ comes from running genai-engine's code on the
inputs listed here, so what the Mac decides by is checked against the real thing rather than
against a reading of it: which addresses are public and which names internal (the connector
gateway's address checks), the tests' DNS, and how a key is taken out of an answer
(safe_client.redact, the gateway's echo masking).

Regenerate (from the repository root; it needs no network):
  docker build -t gps-conn-gateway-engine -f genai-engine/Dockerfile .
  docker run --rm --network none --user "$(id -u)" -v "$PWD":/repo -w /repo/genai-engine --entrypoint python \
    gps-conn-gateway-engine -I /repo/desktop-app/test/connectors/fixtures/generate.py
"""
import base64
import ipaddress
import json
import os
import sys

sys.path.insert(0, "/repo/genai-engine")

import hosts.cloud  # noqa: E402,F401 - puts the engine and the cloud host on sys.path

HERE = os.path.dirname(os.path.abspath(__file__))
GOLDEN = os.path.join(HERE, "golden")


def write(name, data):
    os.makedirs(GOLDEN, exist_ok=True)
    with open(os.path.join(GOLDEN, name), "w", encoding="utf-8") as f:
        f.write("[\n" + ",\n".join(json.dumps(case, ensure_ascii=True) for case in data) + "\n]\n")


# ── safe_client._is_public_address and is_internal_name ──────────────────────

# Beside the edges of every block the engine lists: ranges ipaddress alone refuses, the
# addresses it calls global inside a block, ordinary public addresses, and text that is
# no address or spells one in another way.
MORE_ADDRESSES = [
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "104.21.32.1", "185.199.108.153", "192.0.0.9", "192.0.0.10",
    "192.0.0.170", "100.100.100.200", "169.254.169.254",
    "2606:4700:4700::1111", "2606:50c0:8000::154", "2a00:1450:4001:81b::200e", "2000::", "3fff:1000::",
    "2001:1::1", "2001:1::2", "2001:3::1", "2001:4:112::1", "2001:20::1", "2001:30::1", "2001:200::1",
    "2620:4f:8000::1", "fd00:ec2::254", "fdaa::3", "fe00::1", "fe7f:ffff::1", "ff02::1",
    "100:0:0:1::1", "200::1", "400::1", "800::1", "1000::1", "1fff::1", "4000::1", "5eff::1", "5f01::1",
    "6000::1", "8000::1", "a000::1", "c000::1", "e000::1", "f000::1", "f800::1", "fbff::1",
    "2606:4700:4700::1111%eth0", "fe80::1%en0", "::1%lo0", "2606:4700:4700::1111%", "1.1.1.1%en0",
    "2606:4700:4700:0:0:0:0:1111", "2606:4700:4700::AbCd", "0:0:0:0:0:ffff:0a00:0001", "0:0:0:0:0:FFFF:10.0.0.1",
    "", " ", "1.1.1", "1.1.1.1.1", "01.1.1.1", "1.1.1.256", "1.1.1.1 ", "0x7f.0.0.1", "2130706433", "1.1.1.1/32",
    "[2606:4700:4700::1111]", ":::", "2606:4700", "2606::4700::1", "::ffff:1.1.1", "::ffff:1.1.1.256", "example.com",
]

# IPv4 addresses, each also written in every IPv6 form that carries one.
EMBEDDED = ["10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "192.88.99.1", "93.184.216.34"]


def embedded_forms(text):
    v4 = int(ipaddress.IPv4Address(text))
    high, low = f"{v4 >> 16:x}", f"{v4 & 0xffff:x}"
    inverted = v4 ^ 0xffffffff
    return [
        f"::ffff:{text}", f"::ffff:{high}:{low}",                         # IPv4-mapped
        f"::{text}", f"::{high}:{low}",                                   # IPv4-compatible
        f"64:ff9b::{text}", f"64:ff9b::{high}:{low}",                     # NAT64
        f"64:ff9b:1::{high}:{low}",                                       # local-use NAT64
        f"2002:{high}:{low}::1",                                          # 6to4
        f"2001:0:{high}:{low}::1",                                        # Teredo, as the server
        f"2001:0:5db8:d822:0:0:{inverted >> 16:x}:{inverted & 0xffff:x}",  # Teredo, as the client
        f"::ffff:0:{high}:{low}",                                         # IPv4-translated
        f"fe80::5efe:{high}:{low}", f"2606:4700::5efe:{high}:{low}",      # ISATAP
    ]


def address_cases():
    from graph_tools.providers import safe_client

    texts = []
    for network in safe_client._DENIED_NETWORKS:
        kind = type(network.network_address)
        first, last = int(network.network_address), int(network.broadcast_address)
        for number in (first - 1, first, (first + last) // 2, last, last + 1):
            if 0 <= number < 2 ** network.max_prefixlen:
                texts.append(str(kind(number)))
    texts += MORE_ADDRESSES
    for text in EMBEDDED:
        texts += [text, *embedded_forms(text)]
    return [{"address": text, "public": safe_client._is_public_address(text)} for text in dict.fromkeys(texts)]


NAMES = [
    "metadata.google.internal", "_api.internal", "printer.local", "x.localhost", "retrieval-server.flycast",
    "router.home.arpa", "box.localdomain", "METADATA.GOOGLE.INTERNAL.", "printer.local...", " printer.local ",
    "internal", "local", "localhost", "metadata", "localhost.", "home.arpa", "2130706433", "", " ", ".", "a.", ".a",
    "example.com", "example.com.", "customer-mcp.fly.dev", "internal.example.com", "local.example.com", "notlocal.example",
    "mylocal", "printer.locale", "x.notinternal", "arpa.home", "x.arpa", "b\xfccher.example", "printer\u3002local",
    "93.184.216.34", "10.0.0.1", "127.0.0.1.", "::1", "[::1]", "[2606:4700:4700::1111]", "fe80::1%en0", "0x7f.1",
]


def name_cases():
    from graph_tools.providers import safe_client

    return [{"name": name, "internal": safe_client.is_internal_name(name)} for name in NAMES]


# ── the tests' DNS ────────────────────────────────────────────────────────────

FAKE_DNS = {
    "api.example.com": ["93.184.216.34"],
    "petstore3.swagger.io": ["104.21.32.1"],
    "petstore.swagger.io": ["104.21.32.2"],
    "raw.githubusercontent.com": ["185.199.108.133", "2606:50c0:8000::154"],
    "internal.example.com": ["10.0.0.5"],
    "mixed.example.com": ["93.184.216.34", "127.0.0.1"],
    "meta.example.com": ["169.254.169.254"],
    "mapped.example.com": ["::ffff:10.0.0.1"],
    "cgnat.example.com": ["100.64.0.1"],
    "sixtofour.example.com": ["2002:c000:0204::1"],
    "mapped-public.example.com": ["::ffff:93.184.216.34"],
    # A public address behind each name below: the name alone refuses it.
    "printer.local": ["93.184.216.34"],
    "metadata.google.internal.": ["93.184.216.34"],
    "intranet": ["93.184.216.34"],
}

# ── safe_client.redact ────────────────────────────────────────────────────────

REDACTION_SECRETS = [
    ["sk-live-abcdef0123456789"],
    ["Bearer sk-live-abcdef0123456789xyz"],
    ["a/b+c=d&e<f>g\"h'i`j"],
    ["café-日本-😀-key"],
    ["tab\tand\nnewline-key"],
    ["  padded-secret==  "],
    ["short", "12345"],
    ["123456789"],
    ["user:pa ss/word?#[]@!$&'()*+,;="],
    ["one-secret-value", "another-secret-value-that-is-longer"],
    ["\x1cspaced\x1fby-python-whitespace-only\x85"],
]


def redaction_cases():
    from graph_tools.providers.safe_client import _base64_cores, _spellings, redact

    out = []
    for secrets in REDACTION_SECRETS:
        forms = set()
        for secret in secrets:
            for part in (secret.strip().rstrip("="), *_base64_cores(secret.strip().rstrip("="))):
                forms |= _spellings(part)
        prefix = base64.b64encode(("user:" + secrets[0]).encode("utf-8", "replace")).decode()
        texts = [
            " | ".join(sorted(forms)),
            f"invalid token {secrets[0]} for this request",
            f'{{"echo": {json.dumps(secrets[0])}, "auth": "Basic {prefix}"}}',
            f"cut here {secrets[0][:max(4, len(secrets[0]) - 2)]}",
            "nothing to take out",
        ]
        for text in texts:
            out.append({"secrets": secrets, "text": text, "cutOff": False, "redacted": redact(text, secrets)})
            out.append({"secrets": secrets, "text": text, "cutOff": True, "redacted": redact(text, secrets, cut_off=True)})
    return out


def main(only=None):
    if only == ["redaction"]:
        write("redaction.json", redaction_cases())
        return
    write("addresses.json", address_cases())
    write("names.json", name_cases())
    write("dns.json", [FAKE_DNS])
    write("redaction.json", redaction_cases())


if __name__ == "__main__":
    main(sys.argv[1:] or None)
