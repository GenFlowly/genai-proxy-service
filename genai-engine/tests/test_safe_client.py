"""
Unit tests for graph_tools.providers.safe_client.

Run with `python -m unittest tests.test_safe_client`.

No network is touched: DNS resolution is patched so the address checks can be
exercised against the ranges that matter. The cases below are the destinations
a tool must never reach from inside our network — cloud instance metadata above
all, since reaching it would hand out the process's AWS identity.
"""
import base64
import json
import logging
import pathlib
import socket
import unittest
from unittest.mock import patch

from graph_tools.providers import safe_client
from graph_tools.providers.safe_client import (
    UnsafeRequestError,
    _is_public_address,
    redact,
    redact_all,
    resolve_public_addresses,
    sanitize_headers,
    without_routing_headers,
    validate_url,
)


def _resolves_to(*ips):
    """Patch getaddrinfo to return exactly these addresses."""
    infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]
    return patch.object(socket, "getaddrinfo", return_value=infos)


class AddressClassificationTests(unittest.TestCase):
    def test_public_addresses_are_allowed(self):
        for ip in ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]:
            self.assertTrue(_is_public_address(ip), ip)

    def test_cloud_instance_metadata_is_refused(self):
        # The single most valuable SSRF target from inside a cloud network.
        self.assertFalse(_is_public_address("169.254.169.254"))

    def test_private_ranges_are_refused(self):
        for ip in ["10.0.0.1", "172.16.0.1", "192.168.1.1"]:
            self.assertFalse(_is_public_address(ip), ip)

    def test_loopback_is_refused(self):
        self.assertFalse(_is_public_address("127.0.0.1"))
        self.assertFalse(_is_public_address("::1"))

    def test_link_local_and_unspecified_are_refused(self):
        self.assertFalse(_is_public_address("169.254.1.1"))
        self.assertFalse(_is_public_address("0.0.0.0"))

    def test_ipv6_private_and_multicast_are_refused(self):
        self.assertFalse(_is_public_address("fc00::1"))
        self.assertFalse(_is_public_address("fe80::1"))
        self.assertFalse(_is_public_address("ff02::1"))

    def test_ipv4_mapped_ipv6_is_judged_on_the_address_it_reaches(self):
        # ::ffff:169.254.169.254 would otherwise pass a naive v6 check.
        self.assertFalse(_is_public_address("::ffff:169.254.169.254"))
        self.assertFalse(_is_public_address("::ffff:127.0.0.1"))
        # No DNS answer needs a mapped address; its only use here is to dodge the v4 checks.
        self.assertFalse(_is_public_address("::ffff:1.1.1.1"))

    def test_garbage_is_not_public(self):
        self.assertFalse(_is_public_address("not-an-ip"))

    def test_special_purpose_ranges_python_3_11_misses_are_refused(self):
        for ip in [
            "100.64.0.1", "100.100.100.200",      # CGNAT (Alibaba metadata, Fly/Tailscale-style)
            "192.0.0.192", "192.0.0.8",           # IETF protocol assignments (Oracle metadata)
            "198.18.0.1", "198.19.255.254",       # benchmarking
            "240.0.0.1", "255.255.255.255",       # reserved, broadcast
            "0.1.2.3",                            # "this network"
            "224.0.0.1", "239.255.255.250",       # multicast
            "192.88.99.1", "192.0.2.1", "198.51.100.1", "203.0.113.1",
            "64:ff9b::a9fe:a9fe", "64:ff9b:1::1",  # NAT64 to 169.254.169.254, local NAT64
            "2002:a9fe:a9fe::1", "2001::1", "2001:db8::1", "100::1",
            "fd00:ec2::254", "fdaa::3",           # AWS IMDS v6, Fly 6PN
            "fe80::1", "fec0::1", "ff02::1", "::", "::1", "::a9fe:a9fe",
        ]:
            self.assertFalse(_is_public_address(ip), ip)

    def test_a_scoped_ipv6_address_is_refused(self):
        self.assertFalse(_is_public_address("2606:4700:4700::1111%eth0"))


class InternalNameTests(unittest.TestCase):
    def test_internal_suffixes_are_refused_before_resolving(self):
        with patch.object(socket, "getaddrinfo", side_effect=AssertionError("should not resolve")):
            for host in ["metadata.google.internal", "_api.internal", "printer.local", "x.localhost",
                         "retrieval-server.flycast", "genai-retrieval-server-production.flycast",
                         "router.home.arpa", "box.localdomain", "METADATA.GOOGLE.INTERNAL.",
                         "localhost", "metadata", "retrieval-server"]:
                with self.assertRaises(UnsafeRequestError, msg=host) as ctx:
                    resolve_public_addresses(host, 443)
                self.assertEqual(ctx.exception.code, "UNSAFE_REQUEST_HOST_NOT_PUBLIC")

    def test_a_url_on_an_internal_name_is_refused(self):
        with patch.object(socket, "getaddrinfo", side_effect=AssertionError("should not resolve")):
            with self.assertRaises(UnsafeRequestError):
                validate_url("https://genai-retrieval-server-production.flycast/runs/x/cancel")

    def test_a_public_name_on_fly_dev_is_judged_by_its_addresses(self):
        with _resolves_to("66.241.124.10"):
            self.assertEqual(resolve_public_addresses("customer-mcp.fly.dev", 443), ["66.241.124.10"])
        with _resolves_to("fdaa::3"):
            with self.assertRaises(UnsafeRequestError):
                resolve_public_addresses("customer-mcp.fly.dev", 443)

    def test_more_suffixes_can_be_added_but_none_removed(self):
        with patch.dict("os.environ", {"SAFE_CLIENT_DENIED_HOST_SUFFIXES": "corp, .lan"}):
            self.assertTrue(safe_client.is_internal_name("wiki.corp"))
            self.assertTrue(safe_client.is_internal_name("nas.lan"))
            self.assertTrue(safe_client.is_internal_name("x.internal"))
        self.assertFalse(safe_client.is_internal_name("example.com"))
        self.assertFalse(safe_client.is_internal_name("93.184.216.34"))


class _RecordingBackend:
    """Stands in for httpcore's network backend: records where a connection
    would go and refuses it, so no test touches the network."""

    def __init__(self):
        self.connected = []

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        self.connected.append((host, port))
        raise ConnectionRefusedError("test backend")

    async def sleep(self, seconds):
        return None


class PinnedConnectionTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_connection_goes_to_the_address_the_check_approved(self):
        # Rebinding: the check sees a public address; a second lookup would say 10.0.0.5.
        answers = iter([["93.184.216.34"], ["10.0.0.5"]])

        def getaddrinfo(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in next(answers)]

        recorder = _RecordingBackend()
        real = safe_client.pinned_transport

        def recording_transport(module, destination):
            transport = real(module, destination)
            transport._pool._network_backend._inner = recorder
            return transport

        with patch.object(socket, "getaddrinfo", side_effect=getaddrinfo), \
                patch.object(safe_client, "pinned_transport", side_effect=recording_transport):
            with self.assertRaises(OSError):
                await safe_client.request("GET", "https://rebind.example.com/x", customer_id="cust-1")
        self.assertEqual(recorder.connected, [("93.184.216.34", 443)])

    async def test_a_connection_to_another_host_is_refused(self):
        import httpx

        destination = safe_client.Destination("api.example.com", 443, ("93.184.216.34",))
        transport = safe_client.pinned_transport(httpx, destination)
        recorder = _RecordingBackend()
        transport._pool._network_backend._inner = recorder
        async with httpx.AsyncClient(transport=transport, trust_env=False) as client:
            with self.assertRaises(UnsafeRequestError):
                await client.get("https://169.254.169.254/latest/meta-data/")
            with self.assertRaises(UnsafeRequestError):
                await client.get("https://api.example.com:8443/x")
        self.assertEqual(recorder.connected, [])

    async def test_a_disallowed_address_is_never_connected_even_if_approved_by_mistake(self):
        import httpx

        destination = safe_client.Destination("api.example.com", 443, ("10.0.0.5",))
        transport = safe_client.pinned_transport(httpx, destination)
        recorder = _RecordingBackend()
        transport._pool._network_backend._inner = recorder
        async with httpx.AsyncClient(transport=transport, trust_env=False) as client:
            with self.assertRaises(UnsafeRequestError):
                await client.get("https://api.example.com/x")
        self.assertEqual(recorder.connected, [])

    async def test_an_internationalized_name_connects_to_its_approved_address(self):
        import httpx

        destination = safe_client.Destination("bücher.example", 443, ("93.184.216.34",))
        transport = safe_client.pinned_transport(httpx, destination)
        recorder = _RecordingBackend()
        transport._pool._network_backend._inner = recorder
        async with httpx.AsyncClient(transport=transport, trust_env=False) as client:
            with self.assertRaises(OSError):
                await client.get("https://bücher.example/x")
            with self.assertRaises(UnsafeRequestError):
                await client.get("https://bucher.example/x")
        self.assertEqual(recorder.connected, [("93.184.216.34", 443)])

    def test_ascii_host_normalizes_both_spellings(self):
        self.assertEqual(safe_client.ascii_host("Bücher.Example."), "xn--bcher-kva.example")
        self.assertEqual(safe_client.ascii_host("xn--bcher-kva.example"), "xn--bcher-kva.example")
        self.assertEqual(safe_client.ascii_host("[2606:4700::1111]"), "2606:4700::1111")

    async def test_the_mcp_sdk_client_is_pinned_too(self):
        import httpx2

        destination = safe_client.Destination("mcp.example.com", 443, ("93.184.216.34",))
        transport = safe_client.pinned_transport(httpx2, destination)
        recorder = _RecordingBackend()
        transport._pool._network_backend._inner = recorder
        async with httpx2.AsyncClient(transport=transport, trust_env=False) as client:
            with self.assertRaises(OSError):
                await client.get("https://mcp.example.com/mcp")
            with self.assertRaises(UnsafeRequestError):
                await client.get("https://genai-retrieval-server-production.flycast/runs/x/cancel")
        self.assertEqual(recorder.connected, [("93.184.216.34", 443)])


class ResolutionTests(unittest.TestCase):
    def test_public_hostname_resolves(self):
        with _resolves_to("93.184.216.34"):
            self.assertEqual(resolve_public_addresses("example.com", 443), ["93.184.216.34"])

    def test_hostname_pointing_at_a_private_address_is_refused(self):
        with _resolves_to("10.0.0.5"):
            with self.assertRaises(UnsafeRequestError):
                resolve_public_addresses("internal.example.com", 443)

    def test_split_horizon_is_refused_all_or_nothing(self):
        # One public and one private record would otherwise be a coin flip at
        # connection time.
        with _resolves_to("93.184.216.34", "10.0.0.5"):
            with self.assertRaises(UnsafeRequestError):
                resolve_public_addresses("mixed.example.com", 443)

    def test_bare_private_ip_literal_is_refused_without_resolving(self):
        with patch.object(socket, "getaddrinfo", side_effect=AssertionError("should not resolve")):
            with self.assertRaises(UnsafeRequestError):
                resolve_public_addresses("127.0.0.1", 443)

    def test_unresolvable_host_is_refused(self):
        with patch.object(socket, "getaddrinfo", side_effect=socket.gaierror("nope")):
            with self.assertRaises(UnsafeRequestError):
                resolve_public_addresses("nx.example.com", 443)

    def test_empty_host_is_refused(self):
        with self.assertRaises(UnsafeRequestError):
            resolve_public_addresses("", 443)


class UrlValidationTests(unittest.TestCase):
    def test_https_public_host_passes(self):
        with _resolves_to("93.184.216.34"):
            self.assertEqual(validate_url("https://example.com/v1/x"), ("example.com", 443))

    def test_plain_http_is_refused(self):
        # Would put the customer's own API key on the wire in clear text.
        with self.assertRaises(UnsafeRequestError) as ctx:
            validate_url("http://example.com/x")
        self.assertEqual(str(ctx.exception), "Only https URLs are allowed (got 'http')")
        self.assertEqual(ctx.exception.code, "UNSAFE_REQUEST_NOT_HTTPS")
        self.assertEqual(ctx.exception.params, {"scheme": "http"})

    def test_a_url_without_a_scheme_has_its_own_code(self):
        with self.assertRaises(UnsafeRequestError) as ctx:
            validate_url("example.com/x")
        self.assertEqual(str(ctx.exception), "Only https URLs are allowed (got 'no scheme')")
        self.assertEqual(ctx.exception.code, "UNSAFE_REQUEST_NO_SCHEME")
        self.assertEqual(ctx.exception.params, {})

    def test_other_schemes_are_refused(self):
        for url in ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com"]:
            with self.assertRaises(UnsafeRequestError):
                validate_url(url)

    def test_url_without_a_host_is_refused(self):
        with self.assertRaises(UnsafeRequestError):
            validate_url("https:///nohost")

    def test_metadata_by_ip_literal_is_refused(self):
        with self.assertRaises(UnsafeRequestError) as ctx:
            validate_url("https://169.254.169.254/latest/meta-data/")
        self.assertEqual(
            str(ctx.exception), "Host '169.254.169.254' resolves to a non-public address and cannot be called"
        )
        self.assertEqual(ctx.exception.code, "UNSAFE_REQUEST_HOST_NOT_PUBLIC")
        self.assertEqual(ctx.exception.params, {"host": "169.254.169.254"})

    def test_nonstandard_port_is_carried_through(self):
        with _resolves_to("93.184.216.34"):
            self.assertEqual(validate_url("https://example.com:8443/x")[1], 8443)


class HeaderTests(unittest.TestCase):
    def test_ordinary_headers_survive(self):
        self.assertEqual(
            sanitize_headers({"Authorization": "Bearer x", "Accept": "application/json"}),
            {"Authorization": "Bearer x", "Accept": "application/json"},
        )

    def test_transport_headers_are_dropped(self):
        out = sanitize_headers({"Host": "evil.example.com", "Content-Length": "0", "X-Ok": "1"})
        self.assertEqual(out, {"X-Ok": "1"})

    def test_hop_by_hop_headers_are_dropped(self):
        out = sanitize_headers({"Connection": "close", "Upgrade": "h2c", "X-Ok": "1"})
        self.assertEqual(out, {"X-Ok": "1"})

    def test_reads_the_shared_cases(self):
        # The proxy refuses both `reserved` and `routing` on save.
        cases = json.loads((pathlib.Path(__file__).parent / "fixtures" / "tool_headers.json").read_text())
        for kind, always, with_a_key in (("reserved", False, True), ("routing", True, False), ("allowed", True, True)):
            for name in cases[kind]:
                with self.subTest(kind=kind, name=name):
                    self.assertEqual({name: "x"} if always else {}, sanitize_headers({name: "x"}))
                    if kind != "reserved":
                        self.assertEqual({name: "x"} if with_a_key else {}, without_routing_headers({name: "x"}))

    def test_dropping_is_case_insensitive(self):
        self.assertEqual(sanitize_headers({"hOsT": "evil"}), {})

    def test_newline_in_a_value_is_refused(self):
        # CRLF in a header value is request splitting.
        with self.assertRaises(UnsafeRequestError):
            sanitize_headers({"X-Thing": "a\r\nX-Injected: 1"})

    def test_newline_in_a_name_is_refused(self):
        with self.assertRaises(UnsafeRequestError):
            sanitize_headers({"X-Thing\r\nX-Injected": "1"})

    def test_none_value_becomes_empty_string(self):
        self.assertEqual(sanitize_headers({"X": None}), {"X": ""})


class RedactionTests(unittest.TestCase):
    """Upstream services quote credentials back in error messages more often
    than you would hope, and those messages reach logs."""

    def test_a_secret_in_a_message_is_replaced(self):
        out = redact("401 invalid token sk-abc123def", ["sk-abc123def"])
        self.assertNotIn("sk-abc123def", out)
        self.assertIn("[redacted]", out)

    def test_every_supplied_secret_is_replaced(self):
        out = redact("user alice-secret pass bob-secret", ["alice-secret", "bob-secret"])
        self.assertNotIn("secret", out.replace("[redacted]", ""))

    def test_a_non_string_message_is_handled(self):
        self.assertIn("boom", redact(RuntimeError("boom"), ["x" * 10]))

    def test_a_value_that_is_no_valid_text_is_redacted_too(self):
        secret = "sk-\ud800-abcdef"
        for shown in (secret, json.dumps(secret)[1:-1]):
            self.assertEqual(safe_client.redact(f"key {shown}.", [secret]), "key [redacted].")

    def test_very_short_values_are_not_redacted(self):
        # Scrubbing a 2-character value would mangle unrelated text.
        self.assertEqual(redact("abc def", ["ab"]), "abc def")

    def test_base64_hides_a_value_wherever_it_starts_and_ends_in_it(self):
        value = "sk/abc+123"
        for before in ("", "a", "ab", "abc", "Bearer "):
            for after in ("", "z", "zz", "zzz"):
                for encode in (base64.b64encode, base64.urlsafe_b64encode):
                    text = encode((before + value + after).encode()).decode()
                    shown = redact(text, [value])
                    self.assertIn("[redacted]", shown, (before, after))
                    # What is left can't be read back to more than a character of the value at each end.
                    self.assertLessEqual(len(shown.replace("[redacted]", "").rstrip("=")), len(encode((before + "x" + after).encode())) + 4)

    def test_a_value_of_two_words_is_hidden_word_by_word_too(self):
        self.assertEqual("bad token [redacted], Bearer expected", redact("bad token sk-0123456789abcdef, Bearer expected", ["Bearer sk-0123456789abcdef"]))

    def test_a_text_that_was_cut_loses_the_start_of_a_value_at_its_end(self):
        self.assertEqual("token: ", redact("token: sk-abc12", ["sk-abc123def"], cut_off=True))
        self.assertEqual("token: sk-abc12", redact("token: sk-abc12", ["sk-abc123def"]))
        self.assertEqual("all of it", redact("all of it", ["sk-abc123def"], cut_off=True))

    def test_every_string_of_a_structure_is_searched(self):
        value = {"a": ["sk-abc123def", {"sk-abc123def": 1}], "b": None, "c": 2.5, "d": ("sk-abc123def",)}
        self.assertEqual({"a": ["[redacted]", {"[redacted]": 1}], "b": None, "c": 2.5, "d": ["[redacted]"]}, redact_all(value, ["sk-abc123def"]))

    def test_a_number_that_shows_a_secret_is_replaced_whole(self):
        value = {"id": 8800555123, "n": [18800555123, 5, True, 1.5], "s": "8800555123"}
        self.assertEqual({"id": "[redacted]", "n": ["[redacted]", 5, True, 1.5], "s": "[redacted]"}, redact_all(value, ["8800555123", "sk-abc123def"]))
        self.assertEqual({"n": [1, 2.5, True]}, redact_all({"n": [1, 2.5, True]}, ["sk-abc123def"]))

    def test_a_secret_is_gone_as_each_page_and_json_writer_spells_it(self):
        secret = "a+b/c=d'e\"f<g>h&i`j"
        for text in (
            r"a\u002Bb/c=d\u0027e\u0022f\u003Cg\u003Eh\u0026i`j", r"a+b/c\u003dd\u0027e\"f\u003cg\u003eh\u0026i`j", r"a+b\/c=d'e\"f\u003cg\u003eh\u0026i`j",
            "a&#43;b/c=d&#39;e&#34;f&lt;g&gt;h&amp;i`j", "a&#x2B;b/c=d&#x27;e&quot;f&lt;g&gt;h&amp;i`j", "a+b/c=d&#039;e&quot;f&lt;g&gt;h&amp;i`j",
            "a+b/c&#x3D;d&#x27;e&quot;f&lt;g&gt;h&amp;i&#x60;j", "a+b&#x2F;c&#x3D;d&#x27;e&quot;f&lt;g&gt;h&amp;i&#x60;j",
        ):
            with self.subTest(text=text):
                self.assertEqual("you sent [redacted].", redact(f"you sent {text}.", [secret]))

    def test_no_secrets_is_a_no_op(self):
        self.assertEqual(redact("plain message", []), "plain message")
        self.assertEqual(redact("plain message", None), "plain message")


class LogTests(unittest.TestCase):
    def test_the_http_libraries_write_no_url(self):
        # They write each request's whole URL at INFO, the level development logs at.
        root = logging.getLogger()
        self.addCleanup(root.setLevel, root.level)
        root.setLevel(logging.DEBUG)
        for name in ("httpx", "httpx2"):
            self.assertFalse(logging.getLogger(name).isEnabledFor(logging.INFO), name)


class MethodTests(unittest.IsolatedAsyncioTestCase):
    async def test_disallowed_method_is_refused_before_any_network_call(self):
        for method in ["TRACE", "CONNECT", "OPTIONS", "HEAD", ""]:
            with self.assertRaises(UnsafeRequestError):
                await safe_client.request(method, "https://example.com/x", customer_id="cust-1")

    async def test_unsafe_destination_is_refused_before_any_network_call(self):
        with self.assertRaises(UnsafeRequestError):
            await safe_client.request("GET", "https://169.254.169.254/latest/", customer_id="cust-1")


class QueryTests(unittest.IsolatedAsyncioTestCase):
    """A tool's URL may have a query of its own (`?api_key={{credential.token}}`) beside its query
    templates. httpx's `params=` replaces the URL's query, so both have to reach the server."""

    async def test_the_urls_own_query_and_the_params_both_reach_the_server(self):
        import httpx

        seen = []

        def answer(request):
            seen.append(str(request.url))
            return httpx.Response(200, text="ok")

        with _resolves_to("93.184.216.34"), \
                patch.object(safe_client, "pinned_transport", return_value=httpx.MockTransport(answer)):
            response = await safe_client.request("GET", "https://api.example.com/v1/items?api_key=k-1&mode=a",
                                                 customer_id="cust-1", params={"q": "a b"})
        self.assertEqual(response.text, "ok")
        self.assertEqual(seen, ["https://api.example.com/v1/items?api_key=k-1&mode=a&q=a+b"])

    def test_a_url_without_params_is_left_as_it_is(self):
        url = "https://api.example.com/v1/x%2Fy?q=%7E"
        self.assertEqual(safe_client.with_params(url, None), url)
        self.assertEqual(safe_client.with_params(url, {}), url)


class ConfigurationTests(unittest.TestCase):
    def test_allowed_methods_are_the_expected_set(self):
        self.assertEqual(
            safe_client.ALLOWED_METHODS,
            {"GET", "POST", "PUT", "PATCH", "DELETE"},
        )

    def test_defaults_are_bounded(self):
        self.assertLessEqual(safe_client.DEFAULT_TIMEOUT_SECONDS, 30)
        self.assertLessEqual(safe_client.DEFAULT_MAX_RESPONSE_BYTES, 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
