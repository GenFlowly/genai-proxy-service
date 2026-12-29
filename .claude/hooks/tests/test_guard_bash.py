"""guard-bash.py: what it denies, what it asks about, and what must pass untouched.

    python3 -m unittest discover -s .claude/hooks/tests

Reads must always pass: an unattended session never stalls on one.
"""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HOOKS = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
REPO = os.path.abspath(os.path.join(HOOKS, "..", ".."))
SCRIPT = os.path.join(HOOKS, "guard-bash.py")

os.environ["CLAUDE_PROJECT_DIR"] = REPO
spec = importlib.util.spec_from_file_location("guard_bash", SCRIPT)
guard_bash = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard_bash)

DENY = [
    # hooks off
    "git -c core.hooksPath=/dev/null commit -m x",
    r"git -c core.hooksPa\th=/dev/null commit -m x",
    'git -c "core.hooks""Path=/dev/null" commit -m x',
    "git -c CORE.HOOKSPATH=/tmp commit -m x",
    "git -ccore.hooksPath=/dev/null commit -m x",
    "git --config-env=core.hooksPath=HOOKS commit -m x",
    "git config core.hooksPath /dev/null",
    "git config --local core.hookspath /tmp/x",
    "git config set core.hooksPath /tmp/x",
    "git config --unset core.hooksPath",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "HUSKY=0 git commit -m x",
    "env HUSKY=0 git commit -m x",
    "env -i HUSKY=0 git commit -m x",
    "sudo -E env HUSKY=0 git commit -m x",
    "export HUSKY=0; git commit -m x",
    "typeset -x HUSKY=0; git commit -m x",
    'declare -x HUSKY="0"',
    "HUSKY_SKIP_HOOKS=1 git commit -m x",
    "git commit --no-verify -m x",
    "git commit --no-veri -m x",
    "git commit --no-v -m x",
    "git commit -m x --no-verify",
    "git commit --no-verify=false -m x",
    "git commit -nm x",
    "git commit -qnm x",
    "git merge --no-verify feat/x",
    "git push --no-verify origin feat/x",
    "git pull --no-veri origin development",
    # wrappers, shells and substitutions
    "sh -c 'git commit --no-verify -m x'",
    "bash -lc 'git commit --no-verify -m x'",
    "bash -ec 'git commit --no-verify -m x'",
    "sh -xc 'git commit -n -m x'",
    "bash --login -c 'git commit -n -m x'",
    "bash -o pipefail -c 'git commit -n -m x'",
    "zsh -c \"git push -f origin development\"",
    "echo $(git commit --no-verify -m x)",
    'echo "$(git commit --no-verify -m x)"',
    "echo `git commit --no-verify -m x`",
    'out="$(cd x && git push --force origin development)"',
    "eval 'git commit -n -m x'",
    "if true; then git commit -n -m x; fi",
    "for f in a b; do git add -A; done",
    "perl -e 'alarm 600; exec @ARGV' git commit --no-verify -m x",
    "timeout 10 git commit -n -m x",
    "nice -n 5 git push -f origin feat/x",
    "find . -name x | xargs git commit --no-verify -m x",
    "git commit --no-verify -m \"unbalanced",
    # aliases
    "git -c alias.ci='commit --no-verify' ci -m x",
    "git -c alias.ci='!git commit -n' ci",
    "git config alias.ci 'commit --no-verify'",
    "git config alias.p 'push --force'",
    # staging or committing everything
    "git add -A",
    "git add --al",
    "git add --all",
    "git add -u",
    "git add --upd",
    "git add .",
    "git add ./",
    "git add :/",
    "git add -- .",
    "git add genai-react-app/../",
    "git -C genai-react-app add .",
    "cd genai-react-app && git add .",
    "git add '*.kt'",
    "git commit --al -m x",
    "git commit -a -m x",
    "git commit -am x",
    "git commit -m x .",
    "git commit -m x -- :/",
    # stash, reset, rm, checkout, switch, restore, clean
    "git stash",
    "git stash push -- path",
    "git stash pop",
    "git reset",
    "git reset HEAD",
    "git reset HEAD~1",
    "git reset --soft HEAD~1",
    "git reset --hard HEAD",
    "git reset --har",
    "git reset --mixed",
    "git reset --merge",
    "git reset --keep HEAD~1",
    "git reset development",
    "git reset -- .",
    "git rm -r --cached .",
    "git rm -r --cached :/",
    "git checkout -f development",
    "git checkout --force development",
    "git checkout --forc development",
    "git checkout .",
    "git checkout -- .",
    "git checkout -- '*.kt'",
    "git checkout HEAD -- :/",
    "git switch --discard-changes development",
    "git switch --disc development",
    "git switch -f development",
    "git switch --force development",
    "git restore .",
    "git restore --staged .",
    "git restore --staged :/",
    "git restore -- '*'",
    "git restore -s HEAD -W -S -- .",
    "git clean -fdx",
    "git clean --force",
    # force pushes and deleting the shared branches
    "git push origin +development",
    "git push -f origin development",
    "git push -uf origin feat/x",
    "git push --force origin feat/x",
    "git push --forc origin development",
    "git push --for origin development",
    "git push origin development --force",
    "git push --mirror",
    "git push --prune origin",
    "git push --delete origin development",
    "git push --del origin main",
    "git push -d origin main",
    "git push origin :development",
    "git push origin :refs/heads/main",
]

ASK = [
    "git push --delete origin feat/x",
    "git push origin :feat/x",
    "gh api -X POST repos/o/r/issues",
    "gh api -XPATCH repos/o/r",
    "gh api --method=DELETE repos/o/r/git/refs/heads/x",
    "gh api repos/o/r/issues -f title=x",
    "gh api repos/o/r/issues -F title=x",
    "gh api repos/o/r/issues --input body.json",
    "gh api graphql -f query='mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }'",
    "gh workflow run security-checks.yml",
    "gh secret set X --body y",
    "gh run rerun 123",
    "aws s3 cp ./x s3://bucket/x",
    "aws s3 sync dist s3://bucket",
    "aws s3 rm s3://bucket/x",
    "aws dynamodb put-item --table-name t --item '{}'",
    "aws --profile prod lambda update-function-code --function-name f",
    "fly deploy -a genai-proxy",
    "fly secrets set X=1 -a genai-proxy",
    "fly ssh console -a genai-proxy",
    "npx cdk deploy",
    "cdk destroy",
    # writes to the guardrails
    "cat > .semgrep/kotlin/new-rule.yaml <<'EOF'\nrules: []\nEOF",
    "echo x >> .semgrepignore",
    "sed -i '' 's/a/b/' .claude/hooks/guard-bash.py",
    "sed -i.bak -e 's/a/b/' tools/security/run-tool.sh",
    "perl -pi -e 's/a/b/' .husky/pre-commit",
    "echo x | tee .claude/settings.json",
    "cp /tmp/x tools/security/run-tool.sh",
    "sed -i '' 's/a/b/' tools/ci/check-installs.py",
    "echo 3.13 > .python-version",
    "mv .github/scripts/workflow_policy_check.py /tmp/",
    "rm .husky/pre-commit && git commit -m x",
    "printf 'x' > .github/workflows/security-checks.yml",
    "echo x > genai-proxy-server/AGENTS.md",
    "echo '[core]' >> .git/config",
    "bash -c 'echo x > .semgrep/a.yaml'",
    "cat > \"$CLAUDE_PROJECT_DIR/.semgrep/a.yaml\" <<'EOF'\nrules: []\nEOF",
]

ALLOW = [
    "git worktree add /Users/nk/workplace/gps-x -b feat/x origin/development",
    "git merge origin/development",
    'git merge --no-ff feat/x -m "Merge feat/x"',
    "git checkout development",
    "git checkout -b fix/thing origin/development",
    "git checkout -",
    "git checkout HEAD -- genai-react-app/src/App.tsx",
    "git -c core.fsmonitor=false status --short",
    "git -c core.fsmonitor=false commit -F /tmp/msg.txt -- a.kt",
    "git -c core.fsmonitor=false add a.kt b.kt",
    "git -c core.fsmonitor=false log --oneline -5",
    "git -c core.hooksPath=.husky/_ commit -m x",
    "git restore --source=HEAD -- genai-react-app/src/App.tsx",
    "git restore --staged -- a.kt",
    "git restore -s HEAD -W -S -- genai-react-app",
    "git show HEAD:genai-react-app/src/App.tsx",
    "git add genai-react-app/src/App.tsx tools/security/run-tool.sh",
    "git add genai-react-app/src/*.ts",
    "git add -- a.kt",
    "git commit -F /tmp/msg.txt",
    'git commit -m "fix: thing"',
    'git commit -m "never use --no-verify or -n"',
    "git commit -m x -- path/a.kt",
    "git commit --amend --no-edit",
    "git commit --allow-empty -m x",
    "git commit -m \"$(cat <<'EOF'\nfix: thing -n --no-verify\n\nCo-Authored-By: x\nEOF\n)\" -- path/a.kt",
    "git commit -F - -- a.kt <<'MSG'\nfix: a --no-verify -a\nMSG",
    "git push origin development",
    "git push -u origin feat/x",
    "git push origin HEAD:development",
    "git push --follow-tags origin development",
    "git push --force-with-lease origin feat/x",
    "git push --force-with-lease=feat/x:abc123 origin feat/x",
    "git push --force-w origin feat/x",
    "git push --force-if-includes --force-with-lease origin feat/x",
    "git fetch --prune origin",
    "git pull --rebase origin development",
    "git config --get core.hooksPath",
    "git config --list",
    "git config -l --show-origin",
    "git config core.hooksPath",
    "git config get core.hooksPath",
    "git config --show-origin --get core.hooksPath",
    "git config core.hooksPath .husky/_",
    "git config user.name x",
    "git config alias.st status",
    "git reset -- a.kt",
    "git reset HEAD a.kt",
    "git reset -q -- genai-react-app/src",
    "git rm --cached secret.txt",
    "git rm genai-react-app/src/old.ts",
    "git clean -n",
    "git clean -nd",
    "git stash list",
    "git stash show",
    "grep -rn hooksPath .husky",
    'grep -rn "HUSKY=0" .',
    "echo HUSKY=0",
    "gh run view 12345 --log-failed",
    "gh run list --workflow security-checks.yml --limit 5",
    "gh pr view 12 --comments",
    "gh pr create --base development --title x --body y",
    "gh api repos/o/r/pulls/12/comments",
    "gh api repos/actions/checkout/git/ref/tags/v4.4.0 --jq .object.sha",
    "gh api --paginate repos/o/r/commits",
    "gh api -X GET search/issues -f q=repo:o/r",
    "gh api -H 'Accept: application/vnd.github+json' repos/o/r",
    "gh api graphql -f query='{ viewer { login } }'",
    "gh api graphql -F owner=o -f query='query($owner: String!) { repository(owner: $owner, name: \"r\") { id } }'",
    "gh api graphql -X POST -f query='query { viewer { login } }'",
    "aws cloudformation describe-stacks --stack-name X",
    "aws --profile prod logs filter-log-events --log-group-name g",
    "aws s3 cp s3://bucket/key ./key",
    "aws s3 sync s3://bucket ./dir",
    "aws s3 ls s3://bucket",
    "aws sts get-caller-identity",
    "aws dynamodb describe-table --table-name t",
    "fly logs -a genai-proxy",
    "fly status -a genai-proxy",
    "npx cdk diff",
    "npx cdk synth --quiet",
    "cat .semgrep/kotlin/ktor-auth.yaml",
    "cp .semgrep/kotlin/ktor-auth.yaml /tmp/ktor-auth.yaml",
    "grep -n x .claude/hooks/guard-bash.py > /tmp/out.txt",
    "sed -n 1,5p .claude/hooks/guard-bash.py",
    "sed 's/a/b/' .claude/hooks/guard-bash.py > /tmp/copy.py",
    "ls > /dev/null 2>&1",
    "make test 2>&1 | tee /tmp/test.log",
    "perl -e 'alarm 600; exec @ARGV' git -c core.fsmonitor=false status",
    "python3 -m unittest discover -s .claude/hooks/tests",
]


class GuardBashTest(unittest.TestCase):
    def verdict(self, command, cwd=REPO):
        return guard_bash.evaluate(command, cwd)

    def test_denied(self):
        for command in DENY:
            with self.subTest(command=command):
                kind, reason = self.verdict(command)
                self.assertEqual(kind, "deny", reason)

    def test_asked(self):
        for command in ASK:
            with self.subTest(command=command):
                kind, reason = self.verdict(command)
                self.assertEqual(kind, "ask", reason)

    def test_allowed(self):
        for command in ALLOW:
            with self.subTest(command=command):
                kind, reason = self.verdict(command)
                self.assertEqual(kind, "allow", reason)

    def test_a_deny_anywhere_wins_over_an_ask(self):
        kind, _ = self.verdict("fly deploy; git push -f origin development")
        self.assertEqual(kind, "deny")

    def test_files_outside_any_repository_are_not_guardrails(self):
        outside = tempfile.mkdtemp(prefix="gps-guard-bash-")
        try:
            kind, reason = self.verdict(f"mkdir -p {outside}/.claude && echo x > {outside}/.claude/notes.md", outside)
            self.assertEqual(kind, "allow", reason)
        finally:
            shutil.rmtree(outside, ignore_errors=True)

    def test_the_hook_protocol(self):
        def run(command):
            payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": REPO})
            return subprocess.run([sys.executable, SCRIPT], input=payload, capture_output=True, text=True)

        denied = run("git commit --no-verify -m x")
        self.assertEqual(denied.returncode, 2)
        self.assertIn("--no-verify", denied.stderr)
        asked = run("gh api -X POST repos/o/r/issues")
        self.assertEqual(asked.returncode, 0)
        self.assertEqual(json.loads(asked.stdout)["hookSpecificOutput"]["permissionDecision"], "ask")
        allowed = run("gh api graphql -f query='{ viewer { login } }'")
        self.assertEqual((allowed.returncode, allowed.stdout), (0, ""))


if __name__ == "__main__":
    unittest.main()
