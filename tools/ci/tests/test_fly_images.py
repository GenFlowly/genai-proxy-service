"""The proxy workflows build both Fly images before anything is deployed, and release those images
(UA-912): a build that fails leaves the stacks and both apps as they are, and only a build is
tried again. flyctl, sleep and timeout are fakes.

    python3 -m unittest discover -s tools/ci/tests -t .
"""

import os
import re
import shutil
import subprocess
import tempfile
import unittest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, ".github", "scripts", "build_fly_image.sh")

# Fails its first $FAILS calls, as a builder that drops the connection does.
FAKE_FLYCTL = """#!/usr/bin/env bash
echo "$PWD: $*" >> "$FAKE/calls"
echo "a line of the build"
[ "$(wc -l < "$FAKE/calls")" -gt "$FAILS" ]
"""


class BuildTest(unittest.TestCase):
    @staticmethod
    def lines(folder, name):
        path = os.path.join(folder, name)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as handle:
            return handle.read().splitlines()

    def build(self, fails, *options, minutes=None):
        """(exit code, stdout, the arguments of each flyctl call) of a build whose first tries fail."""
        folder = tempfile.mkdtemp(prefix="fly-image-")
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        for name, body in (("flyctl", FAKE_FLYCTL), ("sleep", '#!/bin/sh\necho "$1" >> "$FAKE/pauses"\n'),
                           ("timeout", '#!/bin/sh\necho "$1 $2" >> "$FAKE/limits"\nshift 2\nexec "$@"\n')):
            path = os.path.join(folder, name)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(body)
            os.chmod(path, 0o755)
        env = {"PATH": f"{folder}:{os.environ['PATH']}", "FAKE": folder, "FAILS": str(fails),
               "GITHUB_SHA": "abc", "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "2"}
        if minutes:
            env["BUILD_MINUTES"] = minutes
        ran = subprocess.run(["bash", SCRIPT, "an-app", "fly.toml", *options], cwd=folder, env=env, capture_output=True, text=True)
        self.limits, self.pauses = (self.lines(folder, name) for name in ("limits", "pauses"))
        with open(os.path.join(folder, "calls"), encoding="utf-8") as handle:
            return ran.returncode, ran.stdout, [line.split(": ", 1)[1].split() for line in handle]

    def test_a_dropped_build_is_tried_again_and_only_the_reference_is_printed(self):
        for fails in (0, 1, 2):
            with self.subTest(fails=fails):
                status, out, calls = self.build(fails)
                self.assertEqual((status, out, len(calls)), (0, "registry.fly.io/an-app:abc-7-2\n", fails + 1))

    def test_a_build_that_keeps_failing_gives_no_reference(self):
        status, out, calls = self.build(9)
        self.assertEqual((status, out, len(calls)), (1, "", 3))

    def test_a_frozen_build_is_ended_and_the_next_try_waits_a_random_time(self):
        self.build(9)
        self.assertEqual(self.limits, ["--kill-after=30s 10m"] * 3)
        seen = set()
        for _ in range(8):
            self.build(2)
            first, second = map(int, self.pauses)
            self.assertTrue(30 <= first <= 120 and 60 <= second <= 240, self.pauses)
            seen.add((first, second))
        self.assertGreater(len(seen), 1)
        self.build(0, minutes="20")
        self.assertEqual((self.limits, self.pauses), (["--kill-after=30s 20m"], []))

    def test_no_call_releases(self):
        for call in self.build(2, "--no-cache")[2]:
            self.assertEqual(call[:3], ["deploy", "--build-only", "--push"])
            self.assertEqual(call[-3:], ["--image-label", "abc-7-2", "--no-cache"])


class WorkflowTest(unittest.TestCase):
    def test_both_images_are_built_before_anything_deploys_and_only_they_are_released(self):
        for stage in ("dev", "prod"):
            with self.subTest(stage=stage):
                with open(os.path.join(REPO, ".github", "workflows", f"{stage}-proxy-server.yml"), encoding="utf-8") as handle:
                    text = "".join(line for line in handle if not line.lstrip().startswith("#"))
                builds = [match.start() for match in re.finditer(r"build_fly_image\.sh", text)]
                self.assertEqual(len(builds), 2)
                self.assertLess(max(builds), text.index("aws-actions/configure-aws-credentials"))
                self.assertLess(max(builds), text.index("cdk deploy"))
                releases = re.findall(r"flyctl deploy .*", text)
                self.assertEqual([re.search(r'--image "\$(\w+)"', release).group(1) for release in releases], ["ENGINE_IMAGE", "PROXY_IMAGE"])
                for name, output in (("ENGINE_IMAGE", "engine"), ("PROXY_IMAGE", "proxy")):
                    self.assertIn(f"{name}: ${{{{ steps.images.outputs.{output} }}}}", text)


if __name__ == "__main__":
    unittest.main()
