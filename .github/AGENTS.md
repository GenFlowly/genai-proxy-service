# .github: contract for workflows and composite actions

Read the root `AGENTS.md` first. Workflows hold deploy credentials for both AWS accounts, Fly,
Cloudflare, Apple and PyPI; a workflow bug is a production compromise. The CI hardening work is
tracked in UA-694, UA-697, UA-716, UA-717 and UA-722.

## Rules

- `permissions: {}` at the top of every workflow, and each job asks for exactly what it uses
  (usually `contents: read`), with a comment for anything beyond read.
- Every `uses:` is pinned to a full commit SHA with a version comment
  (`actions/checkout@<sha> # v4.4.0`). Resolve a tag read-only with
  `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` and dereference annotated tags
  (`gh api repos/<owner>/<repo>/git/tags/<sha> --jq .object.sha`). Dependabot keeps the pins
  current (`dependabot.yml`).
- `actions/checkout` sets `persist-credentials: false` (only `fast-forward-dev-to-main.yml`
  pushes).
- Secrets and untrusted values (`github.event.*`, `inputs.*`) never appear inside a `run:`
  script: pass them through the step's `env:` and quote them (`"$NAME"`). Semgrep
  `workflow-secret-in-run` and zizmor `template-injection` check this.
- Installs come from the lock: `npm ci`, never `npm install` (semgrep `npm-install-in-ci`); a
  global CLI at an exact version; Python with `--require-hashes` where the lock has hashes.
- Cloud access through OIDC (`aws-actions/configure-aws-credentials` with a role), not stored
  keys; `id-token: write` only on the job that consumes it.
- Production jobs run only from `main`: `if: github.ref == 'refs/heads/main'` plus the
  `production` environment. No `pull_request_target`, no `workflow_run` that checks out PR code.
- Never print a deploy's outputs or a describe call that returns secrets; mask anything sensitive
  with `::add-mask::` before it can reach the log.
- New security workflows that need code scanning (`codeql.yml`, `dependency-review.yml`, the
  Scorecard upload) stay behind `vars.CODE_SCANNING_ENABLED == 'true'`; `security-checks.yml`
  reports in the log and the step summary only.

## Checks

```sh
python3 .github/scripts/workflow_policy_check.py .   # pins, permissions, credentials, main guard, installs
tools/security/run-tool.sh zizmor --offline --min-severity medium .github
tools/security/run-tool.sh actionlint -shellcheck= -config-file .github/actionlint.yaml
```

The commit hook runs zizmor and actionlint on the workflows a commit changes (new findings block);
`security-checks.yml` runs all three on the whole tree. A known violation is listed in `KNOWN` in
the policy script with the issue that removes it, and deleted when it is fixed.
