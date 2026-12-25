"""tools/security/check-public-routes.py: @PublicRoute usages and the public-route table agree.

    python3 -m unittest discover -s tools/security/tests -t .
"""

import importlib.util
import os
import textwrap
import unittest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, "tools", "security", "check-public-routes.py")

spec = importlib.util.spec_from_file_location("check_public_routes", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

TABLE = textwrap.dedent("""\
    # proxy

    ## Public routes (no credential, or optional credential)

    | Route | Registered in | Why it is public | What an anonymous caller gets | Marked by |
    | -- | -- | -- | -- | -- |
    | `GET /health` | `Routing.kt` | probes | a string | rule allowlist |
    | `GET /feed` | `FeedActivity` | read before sign-in | links | @PublicRoute |
    | `GET /share` | `ShareActivity` | shares | redacted | pending (UA-688) |

    ## Data access
    """)

FEED = textwrap.dedent("""\
    package com.genflowly.activity

    @PublicRoute("The Mac app reads its update feed before anyone signs in.")
    fun Route.registerFeedRoutes(service: FeedService) {
        get("/feed") { call.respond(service.feed()) }
    }
    """)

SOURCES = "genai-proxy-server/src/main/kotlin/activity"


class PublicRouteTableTest(unittest.TestCase):
    def test_a_consistent_table_passes(self):
        self.assertEqual(check.problems({f"{SOURCES}/FeedActivity.kt": FEED}, TABLE), [])

    def test_an_annotation_without_a_row_fails(self):
        found = check.problems({f"{SOURCES}/FeedActivity.kt": FEED,
                                f"{SOURCES}/ExportActivity.kt": FEED.replace("Feed", "Export")}, TABLE)
        self.assertEqual(len(found), 1, found)
        self.assertIn("ExportActivity.kt: @PublicRoute on registerExportRoutes", found[0])

    def test_a_row_without_its_annotation_fails(self):
        found = check.problems({}, TABLE)
        self.assertEqual(len(found), 1, found)
        self.assertIn("FeedActivity carries @PublicRoute, but it does not", found[0])

    def test_an_annotated_pending_row_must_be_marked(self):
        found = check.problems({f"{SOURCES}/FeedActivity.kt": FEED,
                                f"{SOURCES}/ShareActivity.kt": FEED.replace("Feed", "Share")}, TABLE)
        self.assertTrue(any("mark the row for `GET /share` @PublicRoute" in p for p in found), found)

    def test_a_pending_row_names_its_issue(self):
        found = check.problems({f"{SOURCES}/FeedActivity.kt": FEED}, TABLE.replace("pending (UA-688)", "pending"))
        self.assertEqual(len(found), 1, found)

    def test_a_mention_in_a_comment_is_not_a_usage(self):
        commented = ' * Mark it with `@PublicRoute("why")`.\n// @PublicRoute("x")\nfun Route.x() {}\n'
        self.assertEqual(check.annotated_files({f"{SOURCES}/X.kt": commented}), {})

    def test_a_missing_table_is_reported(self):
        self.assertIsNone(check.problems({}, "# proxy\n"))

    def test_the_repository_agrees(self):
        sources, agents = check.read_tree(REPO)
        self.assertEqual(check.problems(sources, agents), [])


if __name__ == "__main__":
    unittest.main()
