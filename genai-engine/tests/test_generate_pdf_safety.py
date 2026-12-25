"""
generate_pdf renders model-written markdown, so the document must reach
nothing outside itself (F-08, UA-686): no URL is fetched, no local file is
read, raw HTML turns into text, and the tool is opt-in.

Run with `python -m unittest tests.test_generate_pdf_safety`.
"""
import base64
import builtins
import http.client
import io
import os
import pathlib
import socket
import tempfile
import unittest
import urllib.request
from unittest.mock import patch

import graph.tools_runtime as tools_runtime
from graph_tools.tools import generate_pdf
from graph_tools.tools.generate_pdf import render_markdown_pdf

# A 1x1 PNG.
_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

_METADATA = "http://169.254.169.254/latest/meta-data/iam/security-credentials/"


class _NoOutbound:
    """Every way the renderer could reach the network or a planted file, made to
    fail the test if it is taken."""

    def __init__(self, forbidden_paths=()):
        self.forbidden_paths = tuple(forbidden_paths)
        self.network = []
        self.opened = []
        self._real_open = builtins.open
        self._patches = []

    def _refuse_network(self, *args, **kwargs):
        self.network.append(args[:2])
        raise AssertionError(f"the render reached the network: {args[:2]!r}")

    def _check(self, file):
        if any(p in str(file) for p in self.forbidden_paths):
            self.opened.append(str(file))
            raise AssertionError(f"the render opened {file!r}")

    def _open(self, file, *args, **kwargs):
        self._check(file)
        return self._real_open(file, *args, **kwargs)

    def __enter__(self):
        real_read_bytes = pathlib.Path.read_bytes
        guard = self

        def read_bytes(path):
            guard._check(path)
            return real_read_bytes(path)

        self._patches = [
            patch.object(http.client.HTTPConnection, "connect", self._refuse_network),
            patch.object(http.client.HTTPSConnection, "connect", self._refuse_network),
            patch.object(urllib.request, "urlopen", self._refuse_network),
            patch.object(socket, "getaddrinfo", self._refuse_network),
            patch.object(socket, "create_connection", self._refuse_network),
            patch.object(builtins, "open", self._open),
            patch.object(io, "open", self._open),
            patch.object(pathlib.Path, "read_bytes", read_bytes),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()
        return False


class RenderReachesNothingTests(unittest.TestCase):
    def _render(self, markdown, forbidden_paths=()):
        with _NoOutbound(forbidden_paths) as guard:
            pdf = render_markdown_pdf(markdown, title="Report")
        self.assertEqual(guard.network, [])
        self.assertEqual(guard.opened, [])
        self.assertTrue(pdf.startswith(b"%PDF"))
        return pdf

    def test_a_raw_img_tag_to_the_metadata_service_is_never_fetched(self):
        self._render(f'# Summary\n\n<img src="{_METADATA}">\n\nText.')

    def test_a_markdown_image_to_the_metadata_service_is_never_fetched(self):
        self._render(f"![logo]({_METADATA}?d=patient-details)")

    def test_a_stylesheet_and_a_font_from_the_document_are_never_fetched(self):
        self._render(
            '<link rel="stylesheet" href="https://attacker.example/x.css">\n\n'
            "<style>@import url(https://attacker.example/y.css);"
            "@font-face { font-family: x; src: url(https://attacker.example/z.ttf); }"
            "body { background-image: url(https://attacker.example/b.png); }</style>\n\nHello"
        )

    def test_a_file_uri_and_scheme_less_paths_are_never_opened(self):
        planted = "planted-secret-image"
        previous = os.getcwd()
        with tempfile.TemporaryDirectory() as folder:
            target = os.path.join(folder, f"{planted}.png")
            with open(target, "wb") as f:
                f.write(base64.b64decode(_PNG))
            os.chdir(folder)
            try:
                self._render(
                    f"![a](file://{target})\n\n![b]({target})\n\n"
                    f"![c]({planted}.png)\n\n<img src=\"{planted}.png\">",
                    forbidden_paths=[planted],
                )
            finally:
                os.chdir(previous)

    def test_the_link_callback_refuses_everything_but_an_inline_image(self):
        for uri in (_METADATA, "https://example.com/a.png", "file:///etc/passwd", "/etc/passwd",
                    "fonts/x.ttf", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml,%3Csvg%3E"):
            self.assertEqual(generate_pdf._link_callback(uri, None), generate_pdf._REFUSED_URI, uri)
        inline = f"data:image/png;base64,{_PNG}"
        self.assertEqual(generate_pdf._link_callback(inline, None), inline)

    def test_an_inline_image_over_the_cap_is_refused(self):
        big = "data:image/png;base64," + "A" * ((generate_pdf._MAX_INLINE_IMAGE_BYTES * 4) // 3 + 8)
        self.assertEqual(generate_pdf._link_callback(big, None), generate_pdf._REFUSED_URI)

    def test_an_inline_png_still_renders(self):
        self._render(f"![dot](data:image/png;base64,{_PNG})")


class RawHtmlIsTextTests(unittest.TestCase):
    def _body(self, markdown):
        import markdown as md

        return md.markdown(markdown, extensions=["tables", "fenced_code", "sane_lists",
                                                 generate_pdf._sanitizing_extension()])

    def test_script_and_iframe_become_text(self):
        body = self._body('<script>alert(1)</script>\n\nHi <iframe src="https://x.example"></iframe>')
        self.assertNotIn("<script", body)
        self.assertNotIn("<iframe", body)
        self.assertIn("&lt;script&gt;", body)

    def test_an_image_that_is_not_inline_keeps_only_its_alt_text(self):
        body = self._body(f"![the logo]({_METADATA})")
        self.assertNotIn("<img", body)
        self.assertNotIn("169.254.169.254", body)
        self.assertIn("the logo", body)

    def test_a_link_keeps_its_href_only_for_web_and_mail_schemes(self):
        body = self._body("[a](javascript:alert(1)) [b](file:///etc/passwd) [c](https://example.com) "
                          "[d](mailto:x@example.com)")
        self.assertNotIn("javascript:", body)
        self.assertNotIn("file:", body)
        self.assertIn('href="https://example.com"', body)
        self.assertIn('href="mailto:x@example.com"', body)

    def test_markdown_formatting_still_renders(self):
        body = self._body("# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode <b>\n```\n\n**bold**")
        self.assertIn("<h1>Title</h1>", body)
        self.assertIn("<table>", body)
        self.assertIn("&lt;b&gt;", body)
        self.assertIn("<strong>bold</strong>", body)


class PdfToolIsOptInTests(unittest.TestCase):
    def setUp(self):
        tools_runtime._registry = None

    def tearDown(self):
        tools_runtime._registry = None

    def test_a_tools_step_that_names_nothing_does_not_get_it(self):
        self.assertNotIn("generate_pdf", tools_runtime.all_builtin_tool_names())

    def test_production_has_no_pdf_tool_unless_the_flag_is_set(self):
        with patch.dict(os.environ, {"APP_ENV": "production"}, clear=False):
            os.environ.pop("PDF_TOOL_ENABLED", None)
            self.assertFalse(tools_runtime.get_registry().has("generate_pdf"))
            self.assertEqual(tools_runtime.tools_for(["generate_pdf"]), [])

    def test_the_flag_turns_it_on_in_production_for_a_step_that_names_it(self):
        with patch.dict(os.environ, {"APP_ENV": "production", "PDF_TOOL_ENABLED": "true"}):
            self.assertEqual([t.name for t in tools_runtime.tools_for(["generate_pdf"])], ["generate_pdf"])

    def test_the_flag_turns_it_off_anywhere(self):
        with patch.dict(os.environ, {"APP_ENV": "development", "PDF_TOOL_ENABLED": "false"}):
            self.assertFalse(tools_runtime.get_registry().has("generate_pdf"))

    def test_development_keeps_it_for_a_step_that_names_it(self):
        with patch.dict(os.environ, {"APP_ENV": "development"}, clear=False):
            os.environ.pop("PDF_TOOL_ENABLED", None)
            self.assertEqual([t.name for t in tools_runtime.tools_for(["generate_pdf"])], ["generate_pdf"])


if __name__ == "__main__":
    unittest.main()
