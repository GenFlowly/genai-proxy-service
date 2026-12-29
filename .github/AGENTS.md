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
  script: pass them through the step's `env:` and quote them (`"$NAME"`). `${{ env.NAME }}` of
  such a value is the value itself: use `"$NAME"`. Semgrep `workflow-secret-in-run`, zizmor
  `template-injection` and the workflow policy check (which follows env vars) check this.
- Everything an index, a registry or a release serves is checked against a hash this repository
  holds, before the step that has a credential (`tools/ci/check-installs.py`):
  - npm: `npm ci` from a committed lock, then `node_modules/.bin/<tool>`. No `npx` (it downloads
    what isn't installed), no `npm install` (semgrep `npm-install-in-ci`). A CLI a job needs is a
    dependency of the folder it deploys (`aws-cdk` in the CDK apps, `wrangler` in
    `cloudflare/router-worker`) or has a folder in `tools/ci/npm/`. A deliberate bump only as
    `npm install "$PACKAGE@$VERSION" --ignore-scripts` with `PACKAGE` set to an `@genflowly/` name
    in the workflow.
  - Python: `pip install --require-hashes --no-deps --only-binary=:all: -r <lock>` with the pip the
    interpreter came with (without the last flag a source distribution's build fetches its backend
    unchecked). The lint's lock is `tools/ci/requirements-lint.lock.txt`.
  - A release's file: its version and sha256 in the step's `env:`, `sha256sum -c` right after the
    `curl` (`.github/actions/flyctl`), with nothing behind it that hides a failure. Never a download
    into a shell. Nobody proposes an update of these: flyctl's version, actionlint's
    (`security-checks.yml`) and gitleaks' (`gitleaks.yml`) are moved by hand, version and sha256
    together.
  - An action that downloads a tool gets its exact `version:`; an image is named by digest.
  - What doesn't meet this yet is in the check's `PENDING`, line by line, with what ends it. Nothing
    is added there: an entry goes with the change that ends it, and the tests fail on one left behind.
  - An exemption has to be on `development` before the change that needs it, because the base's version
    of the check runs too.
  - The check reads text and doesn't run it. It misses, so a review has to see: an address held in a
    variable, `docker run <image>` or `docker pull` without a digest, `uses: docker://`, `corepack`,
    a tool that downloads another when it runs, `continue-on-error: true` on the step that tests a
    checksum, and a command put together from pieces.
- A Fly app's image is built before the job's first deploy (`.github/scripts/build_fly_image.sh`) and
  released by its reference. Only the build is tried again, never a release: a second try could hide
  a health check that failed.
- A job that sets up Python names `python-version-file: .python-version`
  (`tools/ci/check-python-version.py`; its own `PENDING` lists what still runs 3.11).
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
python3 .github/scripts/workflow_policy_check.py .   # workflows (*.yml, *.yaml) and composite actions
tools/security/run-tool.sh zizmor --offline --min-severity medium .github
tools/security/run-tool.sh actionlint -shellcheck= -config-file .github/actionlint.yaml
```

The commit hook runs zizmor and actionlint on the workflows a commit changes (new findings block)
and the workflow policy on the staged `.github` tree, with HEAD's script and the staged one;
`security-checks.yml` runs all three on the whole tree, the policy and the `tools/ci` checks with
the base's script beside the head's. A known violation is listed in `KNOWN` in
the policy script with the issue that removes it, and deleted when it is fixed.
