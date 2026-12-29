"""core.net.safe_client.DirectTransport: each control has a test that fails
when the control is removed. Nothing here leaves this machine: requests end in
an httpx.MockTransport, in a scripted connection, or at a server of the test's
own on the loopback address."""
import datetime
import gzip
import itertools
import json
import logging
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import tracemalloc
import unittest
import zlib
from unittest import mock

import httpcore
import httpx

from encoding_library.core import metrics
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.net import _wire, safe_client
from encoding_library.core.net.safe_client import DirectTransport, UnsafeRequest
from encoding_library.core.net.transport import HttpResponse

VOYAGE = "https://api.voyageai.com"
KEY = "vk-fake-1"
BODY_TEXT = "the patient's note text"
# Pieces a server sends that stands for one without end.
MANY = 2000


class Pieces(httpx.SyncByteStream):
    """A body that arrives in these pieces, as they are."""

    def __init__(self, pieces):
        self._pieces = pieces

    def __iter__(self):
        return iter(self._pieces)


class Server:
    """An httpx.MockTransport that records what reached it."""

    def __init__(self, answer=None):
        self.requests: list[httpx.Request] = []
        self._answer = answer or (lambda request: httpx.Response(200, json={"ok": True}))
        self.transport = httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        return self._answer(request)


def direct(server: Server, bases=None, **kwargs) -> DirectTransport:
    return DirectTransport(bases or {"voyage": VOYAGE}, _transport=server.transport, **kwargs)


class BaseUrlTest(unittest.TestCase):
    def refused(self, base: str) -> UnsafeRequest:
        with self.assertRaises(UnsafeRequest) as raised:
            DirectTransport({"voyage": base})
        return raised.exception

    def test_a_base_that_is_not_https_is_refused(self):
        self.assertEqual(self.refused("http://api.voyageai.com").reason, "base_not_https")
        self.assertEqual(self.refused("ftp://api.voyageai.com").reason, "base_not_https")
        self.assertEqual(self.refused("api.voyageai.com").reason, "base_not_https")

    def test_a_base_with_userinfo_is_refused(self):
        self.assertEqual(self.refused("https://user:pw@api.voyageai.com").reason, "base_has_userinfo")
        self.assertEqual(self.refused("https://user@api.voyageai.com").reason, "base_has_userinfo")
        self.assertEqual(self.refused("https://@api.voyageai.com").reason, "base_has_userinfo")

    def test_a_base_with_a_query_is_refused(self):
        self.assertEqual(self.refused("https://api.voyageai.com?a=1").reason, "base_has_query")
        self.assertEqual(self.refused("https://api.voyageai.com/?a=1").reason, "base_has_query")
        self.assertEqual(self.refused("https://api.voyageai.com?").reason, "base_has_query")

    def test_a_base_with_a_fragment_is_refused(self):
        self.assertEqual(self.refused("https://api.voyageai.com#x").reason, "base_has_fragment")
        self.assertEqual(self.refused("https://api.voyageai.com#").reason, "base_has_fragment")

    def test_a_base_with_a_path_is_refused(self):
        self.assertEqual(self.refused("https://api.voyageai.com/v1").reason, "base_has_path")

    def test_a_base_whose_host_is_not_a_plain_name_is_refused(self):
        for base in ("https://", "https:///v1", "https://api.voyageai.com.", "https://-x.example", "https://[::1]",
                     "https://ex\u00e4mple.com", "https://a_b.example"):
            with self.subTest(base=base):
                self.assertIn(self.refused(base).reason, ("base_host", "base_malformed", "base_has_path"))

    def test_a_malformed_base_is_refused(self):
        for base in (" https://api.voyageai.com", "https://api.voyageai.com\n", "https://api.voyage\tai.com",
                     "https://api.voyageai.com:99999", "https://api.voyageai.com:x", "https://api.voyageai.com:0",
                     "https://api.voyageai.com\\@evil.example", None, 7):
            with self.subTest(base=base):
                self.assertEqual(self.refused(base).reason, "base_malformed")

    def test_a_refusal_never_quotes_the_base(self):
        error = self.refused("https://user:hunter2secret@api.voyageai.com")
        self.assertNotIn("hunter2secret", str(error))
        self.assertNotIn("api.voyageai.com", str(error))
        self.assertEqual(error.code, "unsafe_request")
        self.assertIsInstance(error, ValueError)
        self.assertIsInstance(error, EmbeddingError)

    def test_a_plain_https_base_is_accepted(self):
        for base, sent in ((VOYAGE, "https://api.voyageai.com/v1/embeddings"),
                           (VOYAGE + "/", "https://api.voyageai.com/v1/embeddings"),
                           ("https://API.VoyageAI.com", "https://api.voyageai.com/v1/embeddings"),
                           ("https://api.voyageai.com:443", "https://api.voyageai.com/v1/embeddings"),
                           ("https://gateway.example:8443", "https://gateway.example:8443/v1/embeddings")):
            with self.subTest(base=base):
                server = Server()
                direct(server, {"voyage": base}).request("voyage", "POST", "/v1/embeddings", json={})
                self.assertEqual(str(server.requests[0].url), sent)

    def test_the_caps_must_be_positive(self):
        for kwargs in ({"max_response_bytes": 0}, {"max_timeout": 0}, {"max_timeout": float("nan")}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                DirectTransport({"voyage": VOYAGE}, **kwargs)


class DestinationTest(unittest.TestCase):
    def setUp(self):
        self.server = Server()
        self.transport = direct(self.server, {"voyage": VOYAGE, "openai": "https://api.openai.com"})

    def refused(self, vendor, path, method="GET") -> UnsafeRequest:
        with self.assertRaises(UnsafeRequest) as raised:
            self.transport.request(vendor, method, path)
        self.assertEqual(self.server.requests, [])
        return raised.exception

    def test_a_vendor_outside_the_bases_is_refused(self):
        for vendor in ("cohere", "Voyage", "", None, "https://evil.example"):
            with self.subTest(vendor=vendor):
                self.assertEqual(self.refused(vendor, "/v1/embeddings").reason, "unknown_vendor")

    def test_each_vendor_goes_to_its_own_base(self):
        self.transport.request("voyage", "GET", "/v1/batches/batch-1")
        self.transport.request("openai", "GET", "/v1/batches/batch_1")
        self.assertEqual([str(r.url) for r in self.server.requests],
                         ["https://api.voyageai.com/v1/batches/batch-1", "https://api.openai.com/v1/batches/batch_1"])

    def test_a_path_that_is_not_plain_segments_is_refused(self):
        bad = {
            "no leading slash": "v1/embeddings",
            "empty": "",
            "only a slash": "/",
            "trailing slash": "/v1/embeddings/",
            "double slash at the start": "//evil.example/v1",
            "double slash inside": "/v1//embeddings",
            "a scheme": "/https://evil.example/v1",
            "an absolute url": "https://evil.example/v1",
            "userinfo": "/v1/files@evil.example",
            "userinfo first": "@evil.example/v1",
            "backslash": "/v1\\files",
            "backslash host": "/\\evil.example",
            "space": "/v1/a b",
            "tab": "/v1/a\tb",
            "newline": "/v1/files\n",
            "carriage return": "/v1/files\r\nHost: evil.example",
            "nul": "/v1/files\x00",
            "delete": "/v1/files\x7f",
            "parent segment": "/v1/../admin",
            "parent segment last": "/v1/files/..",
            "current segment": "/v1/./files",
            "query": "/v1/files?purpose=batch",
            "fragment": "/v1/files#x",
            "percent encoding": "/v1/%2e%2e/admin",
            "encoded slash": "/v1/files%2Fx",
            "semicolon": "/v1/files;x",
            "non ascii": "/v1/fil\u00e9s",
            "fullwidth slash": "/v1\uff0ffiles",
            "not a string": None,
            "bytes": b"/v1/files",
        }
        for name, path in bad.items():
            with self.subTest(name):
                self.assertEqual(self.refused("voyage", path).reason, "path")

    def test_a_refused_path_is_not_in_the_message(self):
        error = self.refused("voyage", "/v1/files/file-SECRETID/../x")
        self.assertNotIn("SECRETID", str(error))

    def test_plain_paths_are_sent_as_given(self):
        for path in ("/v1/embeddings", "/v1/files/file-abc_123/content", "/v1/batches/batch_abc-123/cancel",
                     "/v1beta/models/embedding-001:batchEmbedContents", "/v1/files/a.b~c"):
            with self.subTest(path=path):
                self.transport.request("voyage", "GET", path)
                self.assertEqual(str(self.server.requests[-1].url), VOYAGE + path)

    def test_the_built_url_must_still_be_the_bases_host_and_port(self):
        # The second check stands on its own: with the path rule out of the way, a path that would move the
        # request to another host, port or scheme never leaves.
        with mock.patch.object(safe_client, "checked_path", lambda path: path):
            for path in ("@evil.example/v1/embeddings", ".evil.example/v1/embeddings", ":8443/v1/embeddings",
                         ":pw@api.voyageai.com/v1/embeddings", "/v1/embeddings?x=1", "/v1/embeddings#x"):
                with self.subTest(path=path):
                    self.assertEqual(self.refused("voyage", path).reason, "destination")

    def test_a_method_outside_the_allowlist_is_refused(self):
        for method in ("PUT", "PATCH", "TRACE", "CONNECT", "", None):
            with self.subTest(method=method):
                self.assertEqual(self.refused("voyage", "/v1/embeddings", method=method).reason, "method")


class ClientSettingsTest(unittest.TestCase):
    def test_the_client_follows_nothing_reads_no_environment_and_verifies_tls(self):
        built = {}
        real = httpx.Client

        def client(**kwargs):
            built.update(kwargs)
            return real(**{**kwargs, "transport": Server().transport})

        with mock.patch.object(httpx, "Client", client):
            DirectTransport({"voyage": VOYAGE}).request("voyage", "GET", "/v1/batches/b1")
        self.assertIs(built["follow_redirects"], False)
        self.assertIs(built["trust_env"], False)
        self.assertIsInstance(built["transport"], _wire.Wire)
        self.assertEqual(set(built) & {"proxy", "mounts", "cert", "auth", "base_url", "http2", "verify"}, set())

    def test_the_tls_context_verifies_the_name_and_the_chain(self):
        with mock.patch.object(ssl, "create_default_context", side_effect=AssertionError("it reads SSLKEYLOGFILE")):
            context = _wire.tls_context()
        self.assertEqual((context.verify_mode, context.check_hostname), (ssl.CERT_REQUIRED, True))
        self.assertGreaterEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
        self.assertGreater(context.cert_store_stats()["x509_ca"], 50)

    def test_a_proxy_named_in_the_environment_is_not_used(self):
        with mock.patch.dict("os.environ", {"HTTPS_PROXY": "http://127.0.0.1:9", "ALL_PROXY": "http://127.0.0.1:9"}):
            transport = DirectTransport({"voyage": VOYAGE})
            client = transport._client()
            self.addCleanup(transport.close)
        self.assertIs(client.trust_env, False)
        self.assertEqual(getattr(client, "_mounts"), {})

    def test_tls_verification_cannot_be_turned_off(self):
        for kwargs in ({"verify": False}, {"trust_env": True}, {"follow_redirects": True}, {"proxy": "http://p"}):
            with self.subTest(kwargs=kwargs), self.assertRaises(TypeError):
                DirectTransport({"voyage": VOYAGE}, **kwargs)

    def test_a_redirect_is_the_response_and_is_not_followed(self):
        for status in (301, 302, 303, 307, 308):
            with self.subTest(status=status):
                server = Server(lambda request: httpx.Response(status, headers={"Location": "https://evil.example/x"}))
                response = direct(server).request("voyage", "POST", "/v1/embeddings", json={"input": ["a"]},
                                                  headers={"Authorization": f"Bearer {KEY}"})
                self.assertEqual(response.status, status)
                self.assertEqual(response.headers["location"], "https://evil.example/x")
                self.assertEqual([str(r.url) for r in server.requests], ["https://api.voyageai.com/v1/embeddings"])

    def test_cookies_are_neither_kept_nor_sent(self):
        server = Server(lambda request: httpx.Response(200, headers={"Set-Cookie": "session=abc; Path=/; Secure"}))
        transport = direct(server)
        transport.request("voyage", "GET", "/v1/batches/b1")
        transport.request("voyage", "GET", "/v1/batches/b2")
        self.assertEqual(len(server.requests), 2)
        self.assertNotIn("cookie", server.requests[1].headers)
        self.assertEqual(len(transport._client().cookies.jar), 0)

    def test_the_transport_adds_no_key(self):
        server = Server()
        transport = direct(server)
        transport.request("voyage", "POST", "/v1/embeddings", json={})
        self.assertIs(transport.injects_key, False)
        self.assertNotIn("authorization", server.requests[0].headers)


class TimeoutTest(unittest.TestCase):
    def sent_timeout(self, transport_kwargs, **request_kwargs) -> dict:
        server = Server()
        direct(server, **transport_kwargs).request("voyage", "GET", "/v1/batches/b1", **request_kwargs)
        return server.requests[0].extensions["timeout"]

    def test_the_timeout_is_capped(self):
        self.assertEqual(set(self.sent_timeout({"max_timeout": 30.0}, timeout=600.0).values()), {30.0})
        self.assertEqual(set(self.sent_timeout({"max_timeout": 30.0}, timeout=5.0).values()), {5.0})
        self.assertEqual(set(self.sent_timeout({}, timeout=10_000.0).values()), {safe_client.DEFAULT_MAX_TIMEOUT})

    def test_no_timeout_means_the_cap_not_forever(self):
        for timeout in (None, 0, -1, float("inf"), float("nan"), "soon"):
            with self.subTest(timeout=timeout):
                self.assertEqual(set(self.sent_timeout({"max_timeout": 30.0}, timeout=timeout).values()), {30.0})

    def test_a_response_that_trickles_past_the_timeout_is_abandoned(self):
        now = [0.0]
        served = []

        def trickle():
            for _ in range(100):
                now[0] += 1.0
                served.append(1)
                yield b"x"

        server = Server(lambda request: httpx.Response(200, content=trickle()))
        transport = direct(server, _clock=lambda: now[0])
        with self.assertRaises(EmbeddingError) as raised:
            transport.request("voyage", "GET", "/v1/files/f1/content", timeout=10.0)
        self.assertEqual(raised.exception.code, "unavailable")
        self.assertTrue(raised.exception.retriable)
        self.assertLess(len(served), 100)

    def test_a_gzip_body_that_unpacks_to_nothing_is_held_to_the_time_too(self):
        now = [0.0]
        served = []

        def empty_blocks():
            packer = zlib.compressobj(9, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
            yield packer.compress(b"") + packer.flush(zlib.Z_FULL_FLUSH)
            for _ in range(100):
                now[0] += 1.0
                served.append(1)
                yield b"\0\0\0\xff\xff"

        server = Server(lambda request: httpx.Response(200, stream=Pieces(empty_blocks()),
                                                       headers={"Content-Encoding": "gzip"}))
        with self.assertRaises(EmbeddingError) as raised:
            direct(server, _clock=lambda: now[0]).request("voyage", "GET", "/v1/files/f1/content", timeout=10.0)
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("unavailable", True))
        self.assertLessEqual(len(served), 11)


class ResponseSizeTest(unittest.TestCase):
    def test_a_response_over_the_cap_is_abandoned_with_a_code(self):
        served = []

        def body():
            for _ in range(1000):
                served.append(1)
                yield b"x" * 1024

        server = Server(lambda request: httpx.Response(200, content=body()))
        with self.assertRaises(EmbeddingError) as raised:
            direct(server, max_response_bytes=10 * 1024).request("voyage", "GET", "/v1/files/f1/content")
        self.assertEqual(raised.exception.code, "response_too_large")
        self.assertFalse(raised.exception.retriable)
        self.assertLess(len(served), 20)

    def test_a_response_at_the_cap_is_returned(self):
        server = Server(lambda request: httpx.Response(200, content=b"x" * 4096))
        response = direct(server, max_response_bytes=4096).request("voyage", "GET", "/v1/files/f1/content")
        self.assertEqual(len(response.content), 4096)

    def test_the_cap_counts_the_decompressed_body(self):
        packed = gzip.compress(b"0" * 1_000_000)
        self.assertLess(len(packed), 4096)
        server = Server(lambda request: httpx.Response(200, content=packed, headers={"Content-Encoding": "gzip"}))
        with self.assertRaises(EmbeddingError) as raised:
            direct(server, max_response_bytes=4096).request("voyage", "GET", "/v1/files/f1/content")
        self.assertEqual(raised.exception.code, "response_too_large")

    def test_what_follows_the_end_of_the_gzip_counts(self):
        served = []

        def tail():
            yield gzip.compress(b"abc")
            for _ in range(1000):
                served.append(1)
                yield b"\0" * 1024

        server = Server(lambda request: httpx.Response(200, stream=Pieces(tail()), headers={"Content-Encoding": "gzip"}))
        with self.assertRaises(EmbeddingError) as raised:
            direct(server, max_response_bytes=10 * 1024).request("voyage", "GET", "/v1/files/f1/content")
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("response_too_large", False))
        self.assertLess(len(served), 20)

    def test_a_little_after_the_end_of_the_gzip_is_ignored(self):
        content = gzip.compress(b"abc") + b"\0" * 512
        server = Server(lambda request: httpx.Response(200, stream=Pieces([content[:7], content[7:30], content[30:]]),
                                                       headers={"Content-Encoding": "gzip"}))
        self.assertEqual(direct(server).request("voyage", "GET", "/v1/files/f1/content").content, b"abc")

    def test_a_gzip_body_is_unpacked_whole_up_to_the_cap(self):
        content = os.urandom(200_000) + b"0" * 800_000
        packed = gzip.compress(content)
        pieces = [packed[at:at + 999] for at in range(0, len(packed), 999)]
        for cap, fits in ((len(content), True), (len(content) - 1, False)):
            with self.subTest(cap=cap):
                server = Server(lambda request: httpx.Response(200, stream=Pieces(pieces),
                                                               headers={"Content-Encoding": "gzip"}))
                transport = direct(server, max_response_bytes=cap)
                if fits:
                    self.assertEqual(transport.request("voyage", "GET", "/v1/files/f1/content").content, content)
                else:
                    with self.assertRaises(EmbeddingError) as raised:
                        transport.request("voyage", "GET", "/v1/files/f1/content")
                    self.assertEqual(raised.exception.code, "response_too_large")

    def test_a_body_that_is_no_gzip_after_all_is_unavailable(self):
        server = Server(lambda request: httpx.Response(200, stream=Pieces([b"plain"]), headers={"Content-Encoding": "gzip"}))
        with self.assertRaises(EmbeddingError) as raised:
            direct(server).request("voyage", "GET", "/v1/files/f1/content")
        self.assertEqual((raised.exception.code, str(raised.exception)), ("unavailable", "voyage: DecodingError"))

    def test_only_one_layer_of_gzip_is_asked_for_and_read(self):
        read = []

        def body():
            read.append(1)
            yield b"x"

        for encoding in ("zstd", "br", "deflate", "gzip, gzip", "gzip,zstd", "GZIP, identity", "compress"):
            with self.subTest(encoding=encoding):
                server = Server(lambda request: httpx.Response(200, content=body(),
                                                               headers={"Content-Encoding": encoding}))
                with self.assertRaises(EmbeddingError) as raised:
                    direct(server).request("voyage", "GET", "/v1/files/f1/content")
                self.assertEqual((raised.exception.code, raised.exception.retriable), ("bad_response", False))
                self.assertEqual(str(raised.exception), "voyage: an encoding that was not asked for")
                self.assertEqual(server.requests[0].headers["accept-encoding"], "gzip")
        self.assertEqual(read, [])

    def test_a_small_body_that_unpacks_to_far_more_than_the_cap_takes_no_memory(self):
        size = 64 * 1024 * 1024
        bomb = gzip.compress(gzip.compress(b"0" * size))
        self.assertLess(len(bomb), 4096)
        server = Server(lambda request: httpx.Response(200, stream=httpx.ByteStream(bomb),
                                                       headers={"Content-Encoding": "gzip, gzip"}))
        transport = direct(server, max_response_bytes=4096)
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        with self.assertRaises(EmbeddingError):
            transport.request("voyage", "GET", "/v1/files/f1/content")
        self.assertLess(tracemalloc.get_traced_memory()[1], size // 8)

    def test_a_gzip_or_plain_body_is_read(self):
        for headers, content in (({"Content-Encoding": "gzip"}, gzip.compress(b"abc")),
                                 ({"Content-Encoding": "GZIP"}, gzip.compress(b"abc")),
                                 ({"Content-Encoding": "identity"}, b"abc"), ({}, b"abc")):
            with self.subTest(headers=headers):
                server = Server(lambda request: httpx.Response(200, content=content, headers=headers))
                self.assertEqual(direct(server).request("voyage", "GET", "/v1/files/f1/content").content, b"abc")


class Script(httpcore.NetworkBackend):
    """A connection that gives the pieces of `script` one read at a time, each
    after `seconds`."""

    def __init__(self, script, seconds: float = 0.0):
        self.now = 0.0
        self.waits: list[float] = []
        self.sent = b""
        self.connections = self.reads = 0
        self._script, self._seconds = iter(script), seconds

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        self.connections += 1
        return ScriptStream(self)

    def next(self, timeout) -> bytes:
        self.waits.append(timeout)
        if self._seconds > timeout:
            self.now += timeout
            raise httpcore.ReadTimeout()
        self.now += self._seconds
        self.reads += 1
        return next(self._script, b"")


class ScriptStream(httpcore.NetworkStream):
    def __init__(self, script: Script):
        self._script = script

    def read(self, max_bytes, timeout=None):
        return self._script.next(timeout)

    def write(self, buffer, timeout=None):
        self._script.sent += buffer

    def close(self):
        pass

    def start_tls(self, ssl_context, server_hostname=None, timeout=None):
        return self


class WireTest(unittest.TestCase):
    """What the server sends beside the body is held to the same limits."""
    HEAD = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"

    def ask(self, backend, **kwargs):
        transport = DirectTransport({"voyage": VOYAGE}, _backend=backend, _clock=lambda: backend.now, **kwargs)
        self.addCleanup(transport.close)
        return transport

    def refused(self, backend, **kwargs) -> str:
        with self.assertRaises(EmbeddingError) as raised:
            self.ask(backend, **kwargs).request("voyage", "GET", "/v1/batches/b1", timeout=10.0)
        return raised.exception.code

    def test_an_ordinary_answer_is_read_and_its_connection_is_used_again(self):
        backend = Script([self.HEAD + b"Content-Length: 2\r\n\r\n{", b"}"] * 2)
        transport = self.ask(backend)
        for _ in range(2):
            response = transport.request("voyage", "POST", "/v1/embeddings", json={"a": 1})
            self.assertEqual((response.status, response.json()), (200, {}))
            self.assertEqual(response.headers["content-type"], "application/json")
        self.assertEqual(backend.connections, 1)
        self.assertEqual(backend.sent.count(b"POST /v1/embeddings HTTP/1.1\r\n"), 2)

    def test_the_second_request_on_a_connection_has_its_own_limits(self):
        body = b"x" * 60_000
        backend = Script([self.HEAD + b"Content-Length: 60000\r\n\r\n", body] * 60, seconds=3.0)
        transport = self.ask(backend, max_response_bytes=60_000)
        for _ in range(60):
            self.assertEqual(transport.request("voyage", "GET", "/v1/batches/b1", timeout=10.0).content, body)
        self.assertEqual(backend.connections, 1)

    def test_headers_that_trickle_are_held_to_the_time(self):
        backend = Script(itertools.chain([self.HEAD], [b"x"] * MANY), seconds=1.0)
        self.assertEqual(self.refused(backend), "unavailable")
        self.assertEqual(backend.now, 10.0)

    def test_a_server_that_takes_the_request_slowly_is_held_to_the_time(self):
        class Slow(Script):
            def connect_tcp(self, *args, **kwargs):
                return SlowReader(self)

        class SlowReader(ScriptStream):
            def write(self, buffer, timeout=None):
                self._script.waits.append(timeout)
                self._script.now += 1.0
                super().write(buffer, timeout)

        backend = Slow([self.HEAD + b"Content-Length: 2\r\n\r\n{}"])
        with self.assertRaises(EmbeddingError) as raised:
            self.ask(backend).request("voyage", "POST", "/v1/embeddings", json={"a": "x" * 5_000_000}, timeout=10.0)
        self.assertEqual((raised.exception.code, backend.now, backend.reads), ("unavailable", 10.0, 0))
        self.assertEqual(backend.waits, [10.0 - n for n in range(10)])

    def test_each_wait_is_for_what_is_left_of_the_time(self):
        backend = Script(itertools.chain([self.HEAD], [b"x"] * MANY), seconds=4.0)
        self.assertEqual(self.refused(backend), "unavailable")
        self.assertEqual(backend.waits, [10.0, 6.0, 2.0])
        self.assertEqual(backend.now, 10.0)

    def test_interim_responses_without_end_are_held_to_both(self):
        interim = b"HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n"
        slow = Script([interim] * MANY, seconds=1.0)
        self.assertEqual(self.refused(slow), "unavailable")
        self.assertEqual(slow.now, 10.0)
        fast = Script([interim * 1000] * MANY)
        self.assertEqual(self.refused(fast, max_response_bytes=1024), "response_too_large")
        self.assertLess(fast.reads, 40)

    def test_the_framing_of_a_chunked_body_and_its_trailers_are_held_to_both(self):
        head = self.HEAD + b"Transfer-Encoding: chunked\r\n\r\n"
        for name, parts in (("chunk extension", (b"1;", b"a" * 100)), ("trailers", (b"1\r\nx\r\n0\r\n", b"X-A: b\r\n"))):
            with self.subTest(name):
                slow = Script(itertools.chain([head, parts[0]], [parts[1]] * MANY), seconds=1.0)
                self.assertEqual(self.refused(slow), "unavailable")
                self.assertLessEqual(slow.now, 10.0)
        tiny = Script(itertools.chain([head], [b"1;" + b"a" * 4000 + b"\r\nx\r\n"] * MANY))
        self.assertEqual(self.refused(tiny, max_response_bytes=100_000), "response_too_large")
        self.assertLess(tiny.reads, 400)

    def test_a_chunked_answer_in_small_pieces_is_read(self):
        head = self.HEAD + b"Transfer-Encoding: chunked\r\n\r\n"
        backend = Script(itertools.chain([head], [b"1\r\nx\r\n"] * 5000, [b"0\r\n\r\n"]))
        self.assertEqual(self.ask(backend).request("voyage", "GET", "/v1/batches/b1").content, b"x" * 5000)

    def test_a_connection_that_fails_is_unavailable(self):
        class Refuses(Script):
            def connect_tcp(self, *args, **kwargs):
                raise httpcore.ConnectError("api.voyageai.com refused")

        for backend, name in ((Refuses([]), "ConnectError"), (Script([]), "RemoteProtocolError"),
                              (Script([self.HEAD + b"Content-Length: 9\r\n\r\nx"]), "RemoteProtocolError")):
            with self.subTest(name), self.assertRaises(EmbeddingError) as raised:
                self.ask(backend).request("voyage", "GET", "/v1/batches/b1")
            self.assertEqual((raised.exception.code, raised.exception.retriable, str(raised.exception)),
                             ("unavailable", True, f"voyage: {name}"))

    def test_a_thread_that_makes_no_request_has_nothing_to_spend(self):
        budget = safe_client.Budget(time.monotonic)
        budget.start(60.0, 1000)
        refused = []

        def elsewhere():
            for spend in (budget.wait, lambda: budget.received(1)):
                try:
                    spend()
                except (safe_client._TooSlow, safe_client._TooLarge) as e:
                    refused.append(type(e).__name__)

        thread = threading.Thread(target=elsewhere)
        thread.start()
        thread.join()
        self.assertEqual(refused, ["_TooSlow", "_TooLarge"])
        self.assertGreater(budget.wait(), 0)


class TlsServer:
    """A TLS server on the loopback address, with a certificate of its own."""

    def __init__(self, folder: str):
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec

        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
                .not_valid_after(now + datetime.timedelta(days=1))
                .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), False)
                .add_extension(x509.BasicConstraints(ca=True, path_length=None), True).sign(key, hashes.SHA256()))
        self.authority = os.path.join(folder, "ca.pem")
        with open(self.authority, "wb") as file:
            file.write(cert.public_bytes(serialization.Encoding.PEM))
        both = os.path.join(folder, "server.pem")
        with open(both, "wb") as file:
            file.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                         serialization.NoEncryption()) + cert.public_bytes(serialization.Encoding.PEM))
        self._context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self._context.load_cert_chain(both)
        self._listener = socket.create_server(("127.0.0.1", 0))
        self.port = self._listener.getsockname()[1]
        self.requests: list[bytes] = []
        threading.Thread(target=self._serve, daemon=True).start()

    def close(self) -> None:
        self._listener.close()

    def _serve(self) -> None:
        while True:
            try:
                raw, _ = self._listener.accept()
            except OSError:
                return
            try:
                with self._context.wrap_socket(raw, server_side=True) as connection:
                    while request := connection.recv(65536):
                        self.requests.append(request)
                        if b"/slow" in request:
                            connection.sendall(b"HTTP/1.1 200 OK\r\nX-A: ")
                            for _ in range(100):
                                connection.sendall(b"a")
                                time.sleep(0.05)
                            break
                        connection.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            except OSError:
                raw.close()


class RealConnectionTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.server = TlsServer(self.folder)
        self.addCleanup(self.server.close)

    def transport(self, host: str = "localhost") -> DirectTransport:
        transport = DirectTransport({"voyage": f"https://{host}:{self.server.port}"})
        self.addCleanup(transport.close)
        return transport

    def trusted(self):
        return mock.patch("certifi.where", return_value=self.server.authority)

    def test_a_server_whose_certificate_nobody_vouches_for_gets_no_request(self):
        with self.assertRaises(EmbeddingError) as raised:
            self.transport().request("voyage", "GET", "/v1/ok", headers={"Authorization": f"Bearer {KEY}"})
        self.assertEqual(str(raised.exception), "voyage: ConnectError")
        self.assertEqual(self.server.requests, [])

    def test_a_certificate_of_another_name_is_refused(self):
        with self.trusted(), self.assertRaises(EmbeddingError) as raised:
            self.transport("127.0.0.1").request("voyage", "GET", "/v1/ok")
        self.assertEqual(str(raised.exception), "voyage: ConnectError")
        self.assertEqual(self.server.requests, [])

    def test_no_tls_secret_is_written_where_the_environment_says(self):
        log = os.path.join(self.folder, "secrets.log")
        with mock.patch.dict(os.environ, {"SSLKEYLOGFILE": log}), self.trusted():
            transport = self.transport()
            self.assertEqual(transport.request("voyage", "GET", "/v1/ok").content, b"ok")
            self.assertEqual(transport.request("voyage", "GET", "/v1/ok").content, b"ok")
        self.assertEqual(len(self.server.requests), 2)
        self.assertFalse(os.path.exists(log))

    def test_a_server_that_trickles_its_headers_is_left_in_time(self):
        with self.trusted():
            start = time.monotonic()
            with self.assertRaises(EmbeddingError) as raised:
                self.transport().request("voyage", "GET", "/v1/slow", timeout=0.5)
        self.assertEqual(raised.exception.code, "unavailable")
        self.assertLess(time.monotonic() - start, 2.0)


class HeaderTest(unittest.TestCase):
    def setUp(self):
        self.server = Server()
        self.transport = direct(self.server)

    def test_transport_headers_cannot_be_set_by_the_caller(self):
        for name in ("Host", "host", "Content-Length", "Transfer-Encoding", "Connection", "Keep-Alive",
                     "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Upgrade", "Expect",
                     "Accept-Encoding"):
            with self.subTest(name=name), self.assertRaises(UnsafeRequest) as raised:
                self.transport.request("voyage", "POST", "/v1/embeddings", json={}, headers={name: "evil.example"})
            self.assertEqual(raised.exception.reason, "header")
        self.assertEqual(self.server.requests, [])

    def test_a_header_that_is_not_printable_ascii_or_has_a_bad_name_is_refused(self):
        for headers in ({"Authorization": "Bearer k\r\nHost: evil.example"}, {"Authorization": "Bearer k\n"},
                        {"X-A": "a\x00b"}, {"Authorization": "Bearer k\u00e9y"}, {"X-A": "a\u2028b"},
                        {"X-A\r\nHost": "evil.example"}, {"X A": "b"}, {"": "b"}, {"X-A:": "b"},
                        {"X-A": None}, {"X-A": 5}, {b"X-A": "b"}):
            with self.subTest(headers=headers), self.assertRaises(UnsafeRequest) as raised:
                self.transport.request("voyage", "POST", "/v1/embeddings", json={}, headers=headers)
            self.assertEqual(raised.exception.reason, "header")
            self.assertNotIn("evil.example", str(raised.exception))
        self.assertEqual(self.server.requests, [])

    def test_the_callers_other_headers_are_sent(self):
        self.transport.request("voyage", "POST", "/v1/embeddings", json={"a": 1},
                               headers={"Authorization": f"Bearer {KEY}", "X-Request-Id": "r1"})
        sent = self.server.requests[0].headers
        self.assertEqual(sent["authorization"], f"Bearer {KEY}")
        self.assertEqual(sent["x-request-id"], "r1")
        self.assertEqual(sent["host"], "api.voyageai.com")


class BodyTest(unittest.TestCase):
    def test_json_is_sent_as_json(self):
        server = Server()
        direct(server).request("voyage", "POST", "/v1/embeddings", json={"input": ["a", "b"], "model": "voyage-4"})
        request = server.requests[0]
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.headers["content-type"], "application/json")
        self.assertEqual(json.loads(request.content), {"input": ["a", "b"], "model": "voyage-4"})

    def test_a_file_and_its_fields_are_sent_as_multipart(self):
        server = Server()
        lines = b'{"custom_id":"a"}\n{"custom_id":"b"}'
        direct(server).request("voyage", "POST", "/v1/files", data={"purpose": "batch"},
                               files={"file": ("batch_input.jsonl", lines, "application/jsonl")})
        request = server.requests[0]
        self.assertTrue(request.headers["content-type"].startswith("multipart/form-data; boundary="))
        self.assertIn(b'name="purpose"\r\n\r\nbatch', request.content)
        self.assertIn(b'name="file"; filename="batch_input.jsonl"', request.content)
        self.assertIn(b"Content-Type: application/jsonl", request.content)
        self.assertIn(lines, request.content)

    def test_json_with_a_form_is_refused(self):
        server = Server()
        for kwargs in ({"data": {"a": "b"}}, {"files": {"file": ("f", b"x", "text/plain")}}):
            with self.subTest(kwargs=kwargs), self.assertRaises(UnsafeRequest) as raised:
                direct(server).request("voyage", "POST", "/v1/files", json={}, **kwargs)
            self.assertEqual(raised.exception.reason, "body")
        self.assertEqual(server.requests, [])


class ResponseTest(unittest.TestCase):
    def test_a_status_that_is_not_2xx_is_returned_not_raised(self):
        for status in (400, 401, 403, 404, 429, 500, 503):
            with self.subTest(status=status):
                server = Server(lambda request: httpx.Response(status, json={"detail": "no"},
                                                               headers={"Retry-After": "3"}))
                response = direct(server).request("voyage", "POST", "/v1/embeddings", json={})
                self.assertIsInstance(response, HttpResponse)
                self.assertEqual(response.status, status)
                self.assertFalse(response.ok)
                self.assertEqual(response.json(), {"detail": "no"})
                self.assertEqual(response.headers["retry-after"], "3")

    def test_a_network_failure_is_unavailable_and_says_nothing_of_the_request(self):
        failures = (httpx.ConnectError("connect to https://api.voyageai.com/v1/files/file-SECRETID failed"),
                    httpx.ReadTimeout("read timed out"), httpx.RemoteProtocolError("peer closed"),
                    ConnectionResetError("reset"), httpx.DecodingError("bad gzip"))
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                def fail(request, failure=failure):
                    raise failure

                with self.assertRaises(EmbeddingError) as raised:
                    direct(Server(fail)).request("voyage", "GET", "/v1/files/file-SECRETID/content",
                                                 headers={"Authorization": f"Bearer {KEY}"})
                error = raised.exception
                self.assertEqual(error.code, "unavailable")
                self.assertTrue(error.retriable)
                self.assertEqual(str(error), f"voyage: {type(failure).__name__}")
                self.assertIsNone(error.__cause__)
                self.assertTrue(error.__suppress_context__)

    def test_a_request_after_close_opens_a_new_client(self):
        server = Server()
        transport = direct(server)
        transport.request("voyage", "GET", "/v1/batches/b1")
        first = transport._client()
        transport.close()
        self.assertTrue(first.is_closed)
        transport.close()
        self.assertEqual(transport.request("voyage", "GET", "/v1/batches/b1").status, 200)


class SilenceTest(unittest.TestCase):
    """Headers, bodies and the key reach no log record, whatever the outcome."""

    def run_and_capture(self, answer) -> str:
        records: list[logging.LogRecord] = []

        class Keep(logging.Handler):
            def emit(self, record):
                records.append(record)

        handler = Keep(level=logging.DEBUG)
        root = logging.getLogger()
        level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            try:
                direct(Server(answer), max_response_bytes=64 * 1024).request(
                    "voyage", "POST", "/v1/embeddings", json={"input": [BODY_TEXT]},
                    headers={"Authorization": f"Bearer {KEY}"})
            except EmbeddingError:
                pass
        finally:
            root.removeHandler(handler)
            root.setLevel(level)
        formatter = logging.Formatter("%(name)s %(message)s")
        return "\n".join(formatter.format(r) for r in records)

    def test_nothing_of_the_request_or_the_answer_is_logged(self):
        def refuse(request):
            raise httpx.ConnectError(f"failed with {KEY}")

        answers = {
            "ok": lambda request: httpx.Response(200, json={"echo": BODY_TEXT}),
            "rejected": lambda request: httpx.Response(401, json={"detail": f"invalid key {KEY}"}),
            "server error": lambda request: httpx.Response(500, text=f"trace: {BODY_TEXT}"),
            "too large": lambda request: httpx.Response(200, content=b"x" * 100_000),
            "network": refuse,
        }
        for name, answer in answers.items():
            with self.subTest(name):
                logged = self.run_and_capture(answer)
                self.assertNotIn(KEY, logged)
                self.assertNotIn(BODY_TEXT, logged)
                self.assertNotIn("Bearer", logged)
                self.assertNotIn("encoding_library.core.net", logged)


class MetricsTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def test_calls_and_failures_are_counted_by_vendor_and_code(self):
        direct(Server()).request("voyage", "GET", "/v1/batches/b1")
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="direct_transport", vendor="voyage"), 1)

        def fail(request):
            raise httpx.ConnectError("no")

        for answer, path, code in ((fail, "/v1/batches/b1", "unavailable"), (None, "/v1/../x", "unsafe_request")):
            with self.assertRaises(EmbeddingError):
                direct(Server(answer)).request("voyage", "GET", path)
            self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="direct_transport", code=code), 1)
        big = Server(lambda request: httpx.Response(200, content=b"x" * 100))
        with self.assertRaises(EmbeddingError):
            direct(big, max_response_bytes=10).request("voyage", "GET", "/v1/batches/b1")
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="direct_transport",
                                         code="response_too_large"), 1)


class ImportTest(unittest.TestCase):
    def test_the_module_imports_without_httpx(self):
        probe = ("import sys\n"
                 "class Block:\n"
                 "    def find_spec(self, name, path=None, target=None):\n"
                 "        if name.split('.')[0] == 'httpx':\n"
                 "            raise ImportError('blocked')\n"
                 "sys.meta_path.insert(0, Block())\n"
                 "from encoding_library.core.net.safe_client import DirectTransport\n"
                 "DirectTransport({'voyage': 'https://api.voyageai.com'})\n"
                 "print('httpx' in sys.modules)\n")
        done = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        self.assertEqual(done.stdout.strip(), "False")


if __name__ == "__main__":
    unittest.main()
