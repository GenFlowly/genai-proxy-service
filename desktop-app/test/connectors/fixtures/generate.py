"""Golden fixtures for desktop-app/src/connectors, written by the cloud's own Python.

Every expected value in fixtures/golden/ comes from running genai-engine's code on the
inputs listed here (and the specs in fixtures/specs/), so the Mac's TypeScript port is
checked against the real thing rather than against a reading of it.

Regenerate (from the repository root; it needs no network):
  docker build -t gps-conn-openapi-retrieval:test genai-engine
  docker run --rm --network none --user "$(id -u)" -v "$PWD":/repo -w /repo/genai-engine --entrypoint python \
    gps-conn-openapi-retrieval:test -I /repo/desktop-app/test/connectors/fixtures/generate.py
"""
import asyncio
import base64
import datetime
import ipaddress
import json
import os
import socket
import sys

sys.path.insert(0, "/repo/genai-engine")

import httpx  # noqa: E402
import yaml  # noqa: E402

import hosts.cloud  # noqa: E402,F401 - puts the engine and the cloud host on sys.path

HERE = os.path.dirname(os.path.abspath(__file__))
SPECS = os.path.join(HERE, "specs")
GOLDEN = os.path.join(HERE, "golden")


def tagged(value):
    """A Python value as JSON that keeps what JSON alone would lose: int vs float, key types,
    dates and bytes."""
    if value is None or isinstance(value, bool) or isinstance(value, str):
        return value
    if isinstance(value, int):
        return {"int": str(value)}
    if isinstance(value, float):
        return {"float": repr(value)}
    if isinstance(value, list):
        return [tagged(v) for v in value]
    if isinstance(value, dict):
        return {"dict": [[tagged(k), tagged(v)] for k, v in value.items()]}
    if isinstance(value, (datetime.date, datetime.datetime)):
        return {"date": str(value)}
    if isinstance(value, bytes):
        return {"bytes": base64.b64encode(value).decode()}
    raise TypeError(type(value).__name__)


def write(name, data):
    os.makedirs(GOLDEN, exist_ok=True)
    with open(os.path.join(GOLDEN, name), "w", encoding="utf-8") as f:
        f.write("[\n" + ",\n".join(json.dumps(case, ensure_ascii=True) for case in data) + "\n]\n")


# ── yaml.safe_load ────────────────────────────────────────────────────────────

BOM = chr(0xFEFF)
LS = chr(0x2028)

YAML_CASES = [
    "a: 1", "a: b\tc", "a:\tb", "a: b c", "key with spaces: v", "'k': v",
    "a: yes", "a: No", "a: on", "a: OFF", "a: y", "a: n", "a: True", "a: tRUE",
    "a: 1.0e3", "a: 1.0e+3", "a: 1e3", "a: 0777", "a: 08", "a: 0x1F", "a: 0b101", "a: 1_000",
    "a: 1:30", "a: 1:30.5", "a: -1", "a: +1", "a: -.5", "a: .5", "a: 1.", "a: .inf", "a: -.Inf",
    "a: .NaN", "a: 00", "a: -0", "a: 0.1", "a: 123456789012345678901234567890", "a: 1e+400",
    "a: 2020-01-01", "a: 2020-1-1 10:00:00", "a: 2001-12-14t21:59:43.10-05:00",
    "a: 2001-12-14 21:59:43.10 Z", "a: 2020-02-30", "a: 2020-01-01x",
    "a: =", "=: a", "a: ~", "a: null", "a: Null", "a:", "a: ''", 'a: ""',
    "~: x", "1: x\n2: y", "yes: x", "null: x", "1.5: x", "2020-01-01: x",
    "a: [1, 2, {b: c}]", "a: {b: [c, d], 'e': \"f\"}", "[a, b]: c", "{a: 1,}", "[a, b,]",
    "[a: b, c]", "{a, b: c}", "{? a : b}", "[? a : b]", "a: [x:y]", "a: {x:y}", "a: {x: y:z}",
    "a: 'it''s'", 'a: "x\\ty\\u00e9\\x41\\U0001F600\\N\\_\\L\\P\\0\\e\\/"', 'a: "\\q"',
    "a: one\n  two\n\n  three\nb: x", "a: one\n two", "a: one\n\n\n  two",
    "a: >\n  folded\n  text\n\n  para\n    indented\n  back\n",
    "a: |\n  literal\n   more\n\n  # not a comment\n", "a: |-\n  strip\n\n",
    "a: |+\n  keep\n\n\nb: 1", "a: >2\n   indented\n  x\n", "a: |1\n  x\n", "a: |\n\n\n  late\n",
    "a: >-\n  one\n  two\n", "a: |\n  x\n b: 1", "a: | # comment\n  x\n", "a: |0\n  x",
    "- |\n  in a list\n- x", "a: >\n\n  lead\n",
    "a: &x 1\nb: *x", "a: &x [1, 2]\nb: *x\nc: *y", "base: &b {x: 1, y: 2}\nd:\n  <<: *b\n  y: 3",
    "m:\n  <<: [{a: 1}, {a: 2, b: 2}]\n  c: 3", "m:\n  <<: 5", "a: &a\nb: *a", "a: &x 1\nb: &x 2",
    "r: &r [*r]",
    "a: !!str 123", "a: !!int '12'", "a: !!float '1'", "a: !!bool yes", "a: !!null x",
    "a: !foo bar", "a: ! 12", "a: !<tag:yaml.org,2002:str> 12", "a: !!int x", "a: !!bool maybe",
    "%TAG !e! tag:yaml.org,2002:\n---\na: !e!int '7'", "a: !!binary aGVsbG8=", "a: !!map {b: 1}",
    "a: !!seq [1]", "a: !!str [1]", "a: !!set {x}", "a: !e!x 1",
    "---\na: 1\n...\n", "---\na: 1\n---\nb: 2", "", "# only a comment\n", "---", "--- 5",
    "- a\n- b", "plain", "'quoted'", "%YAML 1.1\n---\na: 1", "%YAML 2.0\n---\na: 1",
    "a: 1\n...\n---\nb: 2", "...\n",
    "a:\n- 1\n- 2\nb: 3", "a:\n  - b: 1\n    c: 2\n  - d", "- - a\n  - b\n- c", "- a: 1\n  b: 2\n- c",
    "a: b: c", "a: 'x\n  y'", 'a: "x\\\n  y"', "a: [\n  1,\n  2\n]", "a: 'unterminated",
    "a: 1\n b: 2", "a:\n  b: 1\n c: 2", "a: x # comment\nb: y#notcomment", "? complex\n: value",
    "? [a]\n: b", ": no key", BOM + "a: 1", "a: \x07", "a: caf\xe9", "a: x" + LS + "y", "a: x\x85y",
    "a: -\n", "a: - b", "a: [a, *b]", "a: 1\na: 2", "a: x\r\nb: y\r\n", "a: |\r\n  x\r\n  y\r\n",
    "a: 'x' y", "a: @x", "a: `x`", "a: %x", "a: -x", "a: ?x", "a: :x", "a: x:y", "a: x :y",
    '{"a":1,"b":[true,false,null],"c":"\\u00e9"}', "a: 1 # c\n# c2\nb: 2", "a: [1, [2, [3]]]",
    "a:\n  b:\n    c:\n      d: deep", "a: 'one\n\n  two'", "a: \"one\n\n  two\"",
    "a: x\n\n# trailing\n", "\n\n\na: 1\n\n", "a: |\n  x\n\n\n", "a: >+\n  x\n\n",
    "- ? a\n  : b", "a: {b: c, d: [e, {f: g}]}", "a: [b, c]: d", "*a", "&a [1]",
    "a: !!timestamp 2020-01-01", "a: !!float .inf", "a: !!int 0x10", "a: !!str", "a: !!str\nb: 1",
]


def yaml_cases():
    out = []
    for text in YAML_CASES:
        try:
            out.append({"input": text, "value": tagged(yaml.safe_load(text))})
        except Exception as e:  # noqa: BLE001 - every PyYAML failure is the same refusal
            out.append({"input": text, "error": type(e).__name__})
    files = [os.path.join("specs", n) for n in sorted(os.listdir(SPECS))]
    files += [os.path.join("edge", n) for n in sorted(os.listdir(os.path.join(HERE, "edge")))]
    for name in files:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            text = f.read()
        try:
            out.append({"file": name, "value": tagged(yaml.safe_load(text))})
        except Exception as e:  # noqa: BLE001
            out.append({"file": name, "error": type(e).__name__})
    return out


# ── json.loads / json.dumps ───────────────────────────────────────────────────

JSON_CASES = [
    '{"a": 1.0, "b": 10, "c": 1e16, "d": -0.0, "e": NaN, "f": [Infinity, -Infinity], '
    '"g": 12345678901234567890, "h": "x\\u00e9\\ud83d\\ude00\\ud800 \\u2028", "i": 1E-7, '
    '"j": 0.0001, "k": 123456789.123, "l": 5e-324, "m": 1.7976931348623157e308, "n": "\\"\\\\\\/\\b\\f\\n\\r\\t"}',
    '{"a":1,"a":2,"b":{}, "c":[]}', '[1,]', '01', '"\t"', ' {} ', '[] x', '1.', '-', '{"a" 1}',
    BOM + '{}', '{"a": [1, {"b": null}], "z": true}', '"just a string"', '-12', '1.5e3', '[1e5, 1E+5, 1.0e-5]',
    '{"x": 0.1, "y": 100.0, "z": 1234567890123456789.0}', '{"emoji": "\\ud83d\\ude00"}',
    '[NaN]', '{"a":"\\x"}', '{"1": "one", "0": "zero", "b": "bee"}', '',
]


def json_cases():
    out = []
    for text in JSON_CASES:
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            out.append({"input": text, "error": "JSONDecodeError"})
            continue
        case = {"input": text, "value": tagged(value), "indented": json.dumps(value, indent=2, default=str)}
        try:
            case["compact"] = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except ValueError:
            case["compact"] = None
        out.append(case)
    return out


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


# ── a fake network: DNS and one canned response per case ─────────────────────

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

HTTPX_DEFAULTS = {
    "accept": "*/*", "accept-encoding": "gzip, deflate, zstd", "connection": "keep-alive",
    "user-agent": "python-httpx/0.28.1",
}

STATE = {"response": None, "requests": []}


def body_bytes(response):
    if "file" in response:
        with open(os.path.join(HERE, response["file"]), "rb") as f:
            return f.read()
    if "repeat" in response:
        return response["repeat"].encode() * response["count"]
    if "base64" in response:
        return base64.b64decode(response["base64"])
    return response.get("text", "").encode(response.get("encoding", "utf-8")) + b" " * response.get("pad", 0)


def handle(request):
    STATE["requests"].append(request)
    response = STATE["response"]
    if response.get("fail"):
        raise httpx.ConnectError("connection refused", request=request)
    return httpx.Response(response["status"], headers=response.get("headers", {}), content=body_bytes(response))


def captured():
    if not STATE["requests"]:
        return None
    request = STATE["requests"][-1]
    headers = {}
    for k, v in request.headers.raw:
        name, value = k.decode().lower(), v.decode()
        if name in ("host", "content-length") or HTTPX_DEFAULTS.get(name) == value:
            continue
        headers[name] = value
    return {
        "method": request.method,
        "url": str(request.url),
        "headers": headers,
        "body": base64.b64encode(request.content).decode(),
    }


def install_fakes():
    from graph_tools.providers import safe_client
    import types

    def getaddrinfo(host, port, *args, **kwargs):
        if host not in FAKE_DNS:
            raise socket.gaierror(-2, "Name or service not known")
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in FAKE_DNS[host]]

    safe_client.socket = types.SimpleNamespace(getaddrinfo=getaddrinfo, gaierror=socket.gaierror, IPPROTO_TCP=socket.IPPROTO_TCP)
    real = httpx.AsyncClient

    class Mocked(real):
        def __init__(self, *args, **kwargs):
            kwargs["transport"] = httpx.MockTransport(handle)
            super().__init__(*args, **kwargs)

    httpx.AsyncClient = Mocked


# ── POST /connectors/openapi/preview, as the proxy relays it ─────────────────

def ok_spec(path, **extra):
    return {"status": 200, "headers": {"content-type": "application/json"}, "file": path, **extra}


def inline(text, status=200, content_type="application/json", **extra):
    return {"status": status, "headers": {"content-type": content_type}, "text": text, **extra}


TINY = '{"openapi": "3.0.0", "servers": [{"url": "https://api.example.com"}], "paths": {"/a": {"get": {"operationId": "getA"}}}}'

PREVIEW_CASES = [
    ("petstore3: OpenAPI 3 JSON (relative server)", "https://petstore3.swagger.io/api/v3/openapi.json", ok_spec("specs/petstore3.json")),
    ("petstore-expanded: YAML", "https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml",
     {**ok_spec("specs/petstore-expanded.yaml"), "headers": {"content-type": "text/plain; charset=utf-8"}}),
    ("uspto: YAML, templated server, form body", "https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/uspto.yaml",
     ok_spec("specs/uspto.yaml")),
    ("petstore v2: Swagger, formData and deprecated", "https://petstore.swagger.io/v2/swagger.json", ok_spec("specs/petstore-v2.json")),
    ("api-with-examples: YAML", "https://api.example.com/a.yaml", ok_spec("specs/api-with-examples.yaml")),
    ("link-example: YAML", "https://api.example.com/l.yaml", ok_spec("specs/link-example.yaml")),
    ("callback-example: YAML", "https://api.example.com/c.yaml", ok_spec("specs/callback-example.yaml")),
    ("edge: refs, skips, warnings, names", "https://api.example.com/edge.json", ok_spec("edge/edge.json")),
    ("swagger with http and ws schemes", "https://api.example.com/old.json", ok_spec("edge/swagger-http.json")),
    ("YAML 1.1 booleans, merges and anchors", "https://api.example.com/flags.yaml", ok_spec("edge/yaml11.yaml")),
    ("an operationId YAML reads as a date", "https://api.example.com/dated.yaml", ok_spec("edge/date-operation-id.yaml")),
    ("not an OpenAPI document", "https://api.example.com/x.json", inline('{"foo": 1}')),
    ("a JSON list", "https://api.example.com/x.json", inline("[1, 2]")),
    ("a YAML list", "https://api.example.com/x.yaml", inline("- a\n- b\n", content_type="application/yaml")),
    ("neither JSON nor YAML", "https://api.example.com/x.yaml", inline("a: [1, 2\nb: c: d\n")),
    ("no paths", "https://api.example.com/x.json", inline('{"openapi": "3.0.0", "servers": [{"url": "https://a.example.com"}], "paths": {}}')),
    ("no server", "https://api.example.com/x.json", inline('{"openapi": "3.0.0", "paths": {"/a": {"get": {}}}}')),
    ("every operation skipped", "https://api.example.com/x.json",
     inline('{"swagger": "2.0", "host": "a.example.com", "paths": {"/a/{id}": {"get": {"operationId": "g"}, "post": {"deprecated": true}}}}')),
    ("info is a string", "https://api.example.com/x.json", inline('{"openapi": "3", "info": "x", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {}}}')),
    ("title is a number", "https://api.example.com/x.json", inline('{"openapi": "3", "info": {"title": 5}, "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {}}}')),
    ("server url is a number", "https://api.example.com/x.json", inline('{"openapi": "3", "servers": [{"url": 5}], "paths": {"/a": {}}}')),
    ("an operationId that is a number", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": 7, "deprecated": true}}}}')),
    ("a NaN enum", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g", "parameters": [{"name": "n", "in": "query", "schema": {"type": "number", "enum": [NaN, 1]}}]}}}}')),
    ("a lone surrogate in a summary", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g", "summary": "bad \\ud800 text"}}}}')),
    ("a BOM before JSON", "https://api.example.com/x.json", inline(BOM + TINY)),
    ("nesting deeper than Python recurses", "https://api.example.com/x.json", inline("[" * 5000 + "]" * 5000)),
    ("a $ref that is a number", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"parameters": [{"$ref": 5}]}}}}')),
    ("parameters is a string", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g", "parameters": "ab"}}}}')),
    ("parameters is a number", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g", "parameters": 5}}}}')),
    ("required is a string", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"post": {"operationId": "p", "requestBody": {"content": {"application/json": {"schema": {"required": "name", "properties": {"name": {"type": "object"}, "n": {"type": "string"}}}}}}}}}}')),
    ("a type that is an object", "https://api.example.com/x.json",
     inline('{"openapi": "3", "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g", "parameters": [{"name": "q", "in": "query", "schema": {"type": {"x": 1}}}]}}}}')),
    ("latin-1 text", "https://api.example.com/x.json",
     inline('{"openapi": "3", "info": {"title": "Café"}, "servers": [{"url": "https://a.example.com"}], "paths": {"/a": {"get": {"operationId": "g"}}}}',
            content_type="application/json; charset=iso-8859-1", encoding="latin-1")),
    ("not found", "https://api.example.com/missing.json", inline("nope", status=404, content_type="text/plain")),
    ("a redirect is not followed", "https://api.example.com/moved.json",
     {"status": 302, "headers": {"location": "https://elsewhere.example.com/spec.json"}, "text": ""}),
    ("too large", "https://api.example.com/huge.json", {"status": 200, "headers": {}, "repeat": " ", "count": 4 * 1024 * 1024 + 1}),
    ("exactly at the cap", "https://api.example.com/cap.json", {"status": 200, "headers": {}, "text": TINY, "pad": 4 * 1024 * 1024 - len(TINY)}),
    ("plain http", "http://api.example.com/spec.json", inline(TINY)),
    ("ftp", "ftp://api.example.com/spec.json", inline(TINY)),
    ("no scheme", "api.example.com/spec.json", inline(TINY)),
    ("no host", "https:///spec.json", inline(TINY)),
    ("a private host", "https://internal.example.com/spec.json", inline(TINY)),
    ("a host with one private address", "https://mixed.example.com/spec.json", inline(TINY)),
    ("cloud metadata", "https://meta.example.com/spec.json", inline(TINY)),
    ("an IPv4-mapped private address", "https://mapped.example.com/spec.json", inline(TINY)),
    ("shared address space", "https://cgnat.example.com/spec.json", inline(TINY)),
    ("6to4", "https://sixtofour.example.com/spec.json", inline(TINY)),
    ("an IPv4-mapped public address", "https://mapped-public.example.com/spec.json", inline(TINY)),
    ("a shared address space literal", "https://100.64.0.1/spec.json", inline(TINY)),
    ("a .local name", "https://Printer.local/spec.json", inline(TINY)),
    ("an .internal name with a trailing dot", "https://metadata.google.internal./spec.json", inline(TINY)),
    ("a single-label name", "https://intranet:8443/spec.json", inline(TINY)),
    ("an unknown host", "https://nowhere.example.com/spec.json", inline(TINY)),
    ("loopback literal", "https://127.0.0.1/spec.json", inline(TINY)),
    ("IPv6 loopback literal", "https://[::1]/spec.json", inline(TINY)),
    ("a public IP literal", "https://93.184.216.34/spec.json", inline(TINY)),
    ("a bad port", "https://api.example.com:abc/spec.json", inline(TINY)),
    ("an unclosed IPv6 bracket", "https://[::1/spec.json", inline(TINY)),
    ("surrounding spaces", "  https://api.example.com/spec.json \n", inline(TINY)),
    ("a blank url", "   ", inline(TINY)),
    ("the connection fails", "https://api.example.com/spec.json", {"fail": True}),
]


def relay(status, body):
    """What the proxy (ConnectorsService.previewOpenApi) sends on: a non-2xx becomes
    CONNECTOR_SERVICE_FAILED, a null title or server_url its default, every field present."""
    if status != 200:
        text = {500: "500 Internal Server Error"}[status]
        return {"ok": False, "title": "", "server_url": "", "operations": [], "skipped": [],
                "error": f"The connector service could not read that url ({text}).", "code": "CONNECTOR_SERVICE_FAILED",
                "params": {"status": text}, "detail": None}
    out = {
        "ok": body["ok"], "title": body.get("title") or "", "server_url": body.get("server_url") or "",
        "operations": body.get("operations") or [], "skipped": body.get("skipped") or [],
    }
    for key in ("error", "code", "params", "detail"):
        out[key] = body.get(key)
    return out


def preview_cases():
    from routes import connectors
    from tests.service_auth_support import guarded_app, signed_client

    client = signed_client(guarded_app(connectors.router), raise_server_exceptions=False)
    out = []
    for name, url, response in PREVIEW_CASES:
        trimmed = url.strip()
        case = {"name": name, "url": url, "response": response}
        if not trimmed:
            case["proxyError"] = {"error": "Paste the API's OpenAPI document url to see what it offers.",
                                  "code": "CONNECTOR_SPEC_URL_MISSING", "params": None}
            case["request"] = None
            out.append(case)
            continue
        STATE["response"], STATE["requests"] = response, []
        reply = client.post("/connectors/openapi/preview", json={"customer_id": "c", "spec_url": trimmed, "credential_ref": ""})
        case["expected"] = relay(reply.status_code, reply.json() if reply.status_code == 200 else None)
        case["request"] = captured()
        if response.get("fail"):
            case["detailVaries"] = True
        out.append(case)
    return out


# ── HttpTool.run ──────────────────────────────────────────────────────────────

def record(name="get_item", url="https://api.example.com/items/{{args.id}}", method="GET", props=None, required=None,
           headers=None, query=None, body=None, body_type="json", transform=None, credential="", strings=True, **extra):
    parameters = {"type": "object", "properties": props if props is not None else {"id": {"type": "string"}}, "required": required or []}
    request = {"method": method, "url": url, "headers": headers or {}, "query": query or {}, "body": body, "bodyType": body_type}
    transform = transform if transform is not None else {"mode": "json", "maxChars": 8000}
    out = {"name": name, "description": "Fetch one item by its id.", "credentialRef": credential}
    if strings:
        out.update(parameters=json.dumps(parameters), request=json.dumps(request), responseTransform=json.dumps(transform))
    else:
        out.update(parameters=parameters, request=request, responseTransform=transform)
    out.update(extra)
    return out


def ok(text, status=200, content_type="application/json", **extra):
    return {"status": status, "headers": {"content-type": content_type}, "text": text, **extra}


SEARCH_PROPS = {"id": {"type": "string"}, "q": {"type": "string"}, "limit": {"type": "integer"}, "on": {"type": "boolean"}}
BODY_PROPS = {"title": {"type": "string"}, "count": {"type": "integer"}, "ratio": {"type": "number"}, "tags": {"type": "string"}, "flag": {"type": "boolean"}}
TOKEN = "test-token-" + "k" * 20

HTTP_CASES = [
    ("path, query and a credential header", record(
        props=SEARCH_PROPS, query={"q": "{{args.q}}", "limit": "{{args.limit}}", "on": "{{ args.on }}"},
        headers={"Authorization": "Bearer {{credential.token}}", "X-Plain": "fixed"}, credential="acme"),
     '{"id": "a/b c?d#e%f..", "q": "café & 日本 +1", "limit": 25, "on": true}', {"token": TOKEN},
     ok('{"price": 10.0, "big": 12345678901234567890, "tiny": 1e-07, "name": "café 😀", "list": [], "obj": {}, "n": null}')),
    ("a JSON body keeps argument types", record(
        name="create_item", method="POST", url="https://api.example.com/items", props=BODY_PROPS,
        body={"title": "{{args.title}}", "count": "{{args.count}}", "ratio": " {{args.ratio}} ", "label": "x-{{args.count}}", "nested": {"t": ["{{args.tags}}", 1, True, None]}, "flag": "{{args.flag}}"}),
     '{"title": "Té", "count": 3, "ratio": 1.5, "tags": "a,b", "flag": false}', None, ok('"created"')),
    ("a form body", record(
        name="submit", method="POST", url="https://api.example.com/form", props=BODY_PROPS, body_type="form",
        body={"title": "{{args.title}}", "count": "{{args.count}}", "flag": "{{args.flag}}", "many": ["a b", "{{args.tags}}"], "none": None}),
     '{"title": "a b&c=d", "count": 3, "flag": true, "tags": "x/y"}', None, ok("ok", content_type="text/plain")),
    ("an empty form body sends nothing", record(name="submit", method="POST", url="https://api.example.com/form", body_type="form", body={}),
     '{"id": "1"}', None, ok("{}")),
    ("json_path finds a value", record(transform={"mode": "json_path", "path": "data.items.-1.name"}),
     '{"id": "7"}', None, ok('{"data": {"items": [{"name": "first"}, {"name": "last"}]}}')),
    ("json_path misses", record(transform={"mode": "json_path", "path": "data.items.9"}),
     '{"id": "7"}', None, ok('{"data": {"items": []}}')),
    ("json_path finds a number", record(transform={"mode": "json_path", "path": "a..b"}),
     '{"id": "7"}', None, ok('{"a": {"b": 0}}')),
    ("text is cut at maxChars", record(transform={"mode": "text", "maxChars": 120}),
     '{"id": "7"}', None, ok("😀" * 130, content_type="text/plain")),
    ("maxChars below 100 is raised", record(transform={"mode": "text", "maxChars": 5}),
     '{"id": "7"}', None, ok("y" * 150, content_type="text/plain")),
    ("maxChars as text", record(transform={"mode": "json", "maxChars": "150"}),
     '{"id": "7"}', None, ok(json.dumps({"k": "v" * 400}))),
    ("not JSON in json mode", record(transform={"mode": "json", "maxChars": 100}),
     '{"id": "7"}', None, ok("<html>" + "z" * 300 + "</html>", content_type="text/html")),
    ("an empty body in json mode", record(), '{"id": "7"}', None, ok("")),
    ("a JSON string", record(), '{"id": "7"}', None, ok('"just text"')),
    ("NaN in a response", record(), '{"id": "7"}', None, ok('{"v": NaN, "w": -Infinity}')),
    ("an error status", record(), '{"id": "7"}', None, ok("e" * 1500, status=404, content_type="text/plain")),
    ("a redirect", record(), '{"id": "7"}', None, {"status": 301, "headers": {"location": "https://elsewhere.example.com/"}, "text": "moved"}),
    ("the response is cut at 256 KiB (json)", record(), '{"id": "7"}', None, {"status": 200, "headers": {}, "repeat": "[", "count": 300 * 1024}),
    ("the response is cut at 256 KiB (text)", record(transform={"mode": "text", "maxChars": 32000}), '{"id": "7"}', None,
     {"status": 200, "headers": {}, "repeat": "t", "count": 300 * 1024}),
    ("latin-1 response", record(transform={"mode": "text"}), '{"id": "7"}', None,
     {"status": 200, "headers": {"content-type": "text/plain; charset=latin-1"}, "text": "naïve", "encoding": "latin-1"}),
    ("no credentials stored", record(credential="acme", headers={"Authorization": "Bearer {{credential.token}}"}), '{"id": "7"}', None, ok("{}")),
    ("credentials ignored without a reference", record(headers={"X-Key": "{{credential.token}}"}), '{"id": "7"}', {"token": TOKEN}, ok("{}")),
    ("a missing argument", record(), "{}", None, ok("{}")),
    ("a missing credential key", record(credential="acme", headers={"X-Key": "{{credential.other}}"}), '{"id": "7"}', {"token": TOKEN}, ok("{}")),
    ("an argument that is null", record(), '{"id": null}', None, ok("{}")),
    ("an argument that smuggles a placeholder", record(props=SEARCH_PROPS, query={"q": "{{args.q}}"}), '{"id": "1", "q": "{{credential.token}}"}', {"token": TOKEN}, ok("{}")),
    ("a list argument in the query", record(props=SEARCH_PROPS, query={"q": "{{args.q}}"}), '{"id": "1", "q": ["a", 1, true, null, {"k": 1.5}]}', None, ok("{}")),
    ("reserved headers are dropped", record(headers={"Host": "evil.example.com", "Content-Length": "1", "X-Ok": "1"}), '{"id": "7"}', None, ok("{}")),
    ("a newline in a header value", record(props=SEARCH_PROPS, headers={"X-Q": "{{args.q}}"}), '{"id": "1", "q": "a\\r\\nX-Evil: 1"}', None, ok("{}")),
    ("a non-ASCII header value", record(props=SEARCH_PROPS, headers={"X-Q": "{{args.q}}"}), '{"id": "1", "q": "café"}', None, ok("{}")),
    ("a private destination", record(url="https://internal.example.com/items/{{args.id}}"), '{"id": "7"}', None, ok("{}")),
    ("a shared address space destination", record(url="https://cgnat.example.com/items/{{args.id}}"), '{"id": "7"}', None, ok("{}")),
    ("an internal name", record(url="https://printer.local/items/{{args.id}}"), '{"id": "7"}', None, ok("{}")),
    ("an unknown destination", record(url="https://nowhere.example.com/items/{{args.id}}"), '{"id": "7"}', None, ok("{}")),
    ("the query replaces the URL's own", record(url="https://api.example.com/items?fixed=1&x=2", props=SEARCH_PROPS, query={"q": "{{args.q}}"}),
     '{"id": "1", "q": "v w"}', None, ok("{}")),
    ("the URL's own query with no params", record(url="https://api.example.com/items?fixed=a%20b&y=c+d"), '{"id": "1"}', None, ok("{}")),
    ("dot segments in a path argument", record(url="https://api.example.com/a/b/{{args.id}}/c"), '{"id": ".."}', None, ok("{}")),
    ("a doubled slash in the path", record(url="https://api.example.com//items/{{args.id}}"), '{"id": "1"}', None, ok("{}")),
    ("an explicit port and a fragment", record(url="https://API.example.com:443/items/{{args.id}}#frag"), '{"id": "1"}', None, ok("{}")),
    ("a lone surrogate in a path argument", record(), '{"id": "\\ud800"}', None, ok("{}")),
    ("the connection fails", record(credential="acme", headers={"Authorization": "Bearer {{credential.token}}"}), '{"id": "7"}', {"token": TOKEN}, {"fail": True}),
    ("records as objects, not JSON text", record(strings=False, props=SEARCH_PROPS, query={"limit": "{{args.limit}}"}), '{"id": "x", "limit": 2.5}', None, ok("[1, 2.0]")),
    ("a DELETE with no body", record(method="delete"), '{"id": "7"}', None, ok("", status=204)),
    ("plain http is dropped", record(url="http://api.example.com/items/{{args.id}}"), '{"id": "7"}', None, ok("{}")),
    ("a templated host is dropped", record(url="https://{{args.id}}.example.com/items"), '{"id": "7"}', None, ok("{}")),
    ("an undeclared argument is dropped", record(query={"x": "{{args.missing}}"}), '{"id": "7"}', None, ok("{}")),
    ("a method outside the list is dropped", record(method="TRACE"), '{"id": "7"}', None, ok("{}")),
    ("a bodyType outside the list is dropped", record(body_type="xml"), '{"id": "7"}', None, ok("{}")),
    ("json_path without a path is dropped", record(transform={"mode": "json_path"}), '{"id": "7"}', None, ok("{}")),
    ("a mode outside the list is dropped", record(transform={"mode": "csv"}), '{"id": "7"}', None, ok("{}")),
    ("parameters that are not a schema are dropped", record(props=[]), '{"id": "7"}', None, ok("{}")),
    ("a request that is not JSON is dropped", {**record(), "request": "{not json"}, '{"id": "7"}', None, ok("{}")),
    ("a record without a description is dropped", {**record(), "description": "  "}, '{"id": "7"}', None, ok("{}")),
    ("headers as a list are dropped", record(headers=["x"]), '{"id": "7"}', None, ok("{}")),
    ("an infinite maxChars is dropped", {**record(), "responseTransform": '{"mode": "text", "maxChars": Infinity}'}, '{"id": "7"}', None, ok("{}")),
]


def http_cases():
    from graph_tools.base import ToolContext
    from graph_tools.providers.http_tool import HttpTool

    out = []
    for name, row, args, credentials, response in HTTP_CASES:
        case = {"name": name, "row": row, "args": args, "credentials": credentials, "response": response}
        try:
            tool = HttpTool(row)
        except Exception as e:  # noqa: BLE001 - build_tools drops the record whatever the reason
            case["dropped"] = type(e).__name__
            out.append(case)
            continue
        STATE["response"], STATE["requests"] = response, []
        context = ToolContext(customer_id="c", store=None, secrets=lambda ref, c=credentials: c or {})
        try:
            result = asyncio.run(tool.run(json.loads(args), context)).content
        except Exception as e:  # noqa: BLE001 - the tool executor's own wording for a raised call
            result = f"Error executing {row['name']}: {str(e) or type(e).__name__}"
            case["raised"] = True
        case["result"] = result
        case["request"] = captured()
        out.append(case)
    return out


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
    write("yaml.json", yaml_cases())
    write("json.json", json_cases())
    write("addresses.json", address_cases())
    write("names.json", name_cases())
    write("redaction.json", redaction_cases())
    install_fakes()
    write("preview.json", preview_cases())
    write("http.json", http_cases())
    write("dns.json", [FAKE_DNS])


if __name__ == "__main__":
    main(sys.argv[1:] or None)
