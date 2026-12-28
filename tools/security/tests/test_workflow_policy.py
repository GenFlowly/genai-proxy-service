""".github/scripts/workflow_policy_check.py: secrets through env vars, npm installs, and the files it covers.

    python3 -m unittest discover -s tools/security/tests -t .
"""

import importlib.util
import os
import shutil
import tempfile
import textwrap
import unittest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, ".github", "scripts", "workflow_policy_check.py")

try:
    import yaml  # noqa: F401
except ImportError:
    yaml = None

if yaml is not None:
    spec = importlib.util.spec_from_file_location("workflow_policy_check", SCRIPT)
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)

HEADER = textwrap.dedent("""\
    name: t
    on: workflow_dispatch
    permissions: {}
    """)


@unittest.skipIf(yaml is None, "PyYAML is not installed")
class WorkflowPolicyTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="gps-policy-test-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def write(self, path, text):
        target = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w") as handle:
            handle.write(text)

    def job(self, steps, env=""):
        return HEADER + env + textwrap.dedent("""\
            jobs:
              j:
                runs-on: ubuntu-latest
                permissions:
                  contents: read
                steps:
            """) + textwrap.indent(textwrap.dedent(steps), "      ")

    def problems(self):
        return policy.check(self.root)

    def test_a_secret_through_an_env_var_in_run_is_a_problem(self):
        self.write(".github/workflows/a.yml", self.job("""\
            - env:
                TOKEN: ${{ secrets.FLY_API_TOKEN }}
              run: echo "${{ env.TOKEN }}" | flyctl auth login --stdin
            - env:
                TOKEN: ${{ secrets.FLY_API_TOKEN }}
              run: echo "$TOKEN" | flyctl auth login --stdin
            """))
        found = self.problems()
        self.assertEqual(len(found), 1, found)
        self.assertIn("env.TOKEN", found[0])

    def test_job_and_workflow_env_and_chains_count(self):
        self.write(".github/workflows/a.yml", self.job("""\
            - run: deploy --token "${{ env.DEPLOY }}" --stage "${{ env.STAGE }}"
            """, env="env:\n  RAW: ${{ secrets.X }}\n  DEPLOY: ${{ env.RAW }}\n  STAGE: development\n"))
        found = self.problems()
        self.assertEqual(len(found), 1, found)
        self.assertIn("env.DEPLOY", found[0])

    def test_an_aws_login_takes_the_oidc_role_never_an_access_key(self):
        login = "aws-actions/configure-aws-credentials@" + "0" * 40 + " # v4"
        self.write(".github/workflows/a.yml", self.job(f"""\
            - uses: {login}
              with:
                aws-access-key-id: ${{{{ secrets.AWS_ACCESS_KEY_ID }}}}
                aws-secret-access-key: ${{{{ secrets.AWS_SECRET_ACCESS_KEY }}}}
                aws-region: us-east-1
            - uses: {login}
              with:
                aws-region: us-east-1
            - uses: {login}
              with:
                role-to-assume: ${{{{ vars.AWS_DEPLOY_ROLE_ARN_DEVELOPMENT }}}}
                aws-region: us-east-1
            """))
        found = self.problems()
        self.assertEqual(len(found), 2, found)
        self.assertTrue(all("logs in to AWS with an access key" in p for p in found), found)

    def test_yaml_files_and_composite_actions_are_covered(self):
        self.write(".github/workflows/b.yaml", self.job("""\
            - run: echo "${{ secrets.X }}"
            """))
        self.write(".github/actions/x/action.yaml", textwrap.dedent("""\
            name: x
            runs:
              using: composite
              steps:
                - uses: actions/setup-node@v4
                - shell: bash
                  env:
                    TOKEN: ${{ inputs.token }}
                  run: echo "${{ env.TOKEN }}"
            """))
        found = "\n".join(self.problems())
        self.assertIn("b.yaml:j", found)
        self.assertIn("actions/x/action.yaml:5 unpinned", found)
        self.assertIn("actions/x/action.yaml:runs", found)

    def test_npm_installs(self):
        bad = ["npm install -g aws-cdk@2", "npm install -g @openai/codex@0.177.4 left-pad",
               "npm install evil@latest --ignore-scripts", "npm install @types/node --ignore-scripts",
               "npm install --ignore-scripts", 'npm install "$OTHER@$latest" --ignore-scripts',
               'npm install "$PACKAGE@$latest"', "npm i lodash"]
        good = ["npm ci", "npm install -g aws-cdk@2.1152.0",
                "npm install -g --no-fund --no-audit @openai/codex@0.177.4 @anthropic-ai/sandbox-runtime@0.0.84",
                '(cd "$app" && npm install "$PACKAGE@$latest" --ignore-scripts --no-audit --no-fund)']
        env = "env:\n  PACKAGE: '@genflowly/component-library'\n  OTHER: left-pad\n"
        for command in bad:
            with self.subTest(command=command):
                self.write(".github/workflows/a.yml", self.job(f"- run: {command}\n", env=env))
                self.assertEqual(len(self.problems()), 1, command)
        for command in good:
            with self.subTest(command=command):
                self.write(".github/workflows/a.yml", self.job(f"- run: {command}\n", env=env))
                self.assertEqual(self.problems(), [], command)

    def test_the_repository_is_clean(self):
        self.assertEqual(policy.check(REPO), [])


if __name__ == "__main__":
    unittest.main()
