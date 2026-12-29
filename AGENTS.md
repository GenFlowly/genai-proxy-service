# AGENTS.md: the engineering contract for people and AI agents

This product handles PHI for a HIPAA-regulated customer. Every change is held to the rules
below. Hooks, CI jobs and invariant tests enforce them; an agent that cannot satisfy a rule
stops and says so instead of working around it. Each folder that ships code has its own
AGENTS.md with the concrete patterns: read it before you edit there (the CLAUDE.md beside it
imports it, so Claude Code loads it when it works in that folder).

## 0. Non-negotiables (any violation blocks merge)

1. **No secret leaves a secret store.** Never put a secret in code, config files, CloudFormation
   or CDK outputs, logs, test fixtures, PR descriptions, Linear comments, screenshots, or the
   `run:` script of a workflow (pass it through `env:`). Long-lived cloud credentials are being
   replaced by OIDC (GitHub to AWS, Fly to AWS); never add a new one. A secret seen in the wrong
   place is compromised: stop, report it, and leave the rotation to the owner.
2. **Every inbound request authenticates, and identity comes from the credential, never the
   body.** New routes default to authenticated. A route that answers without a credential
   (including `authenticate(..., optional = true)`) carries `@PublicRoute("<reason>")` and a row
   in the public-route table in `genai-proxy-server/AGENTS.md`. Internal services (the engine,
   the Lambdas) verify a signed service identity: a private network is not authentication.
3. **Authorization is derived server-side.** Never read `customerId`, `email`, `role`, `isAdmin`,
   `owner`, `command`, `level` or any other privilege-bearing field from a request body or
   header to make a decision. Privilege enums (e.g. `ShareRole`) are whitelisted on input. A
   target id is named `targetCustomerId`.
4. **Every read of customer data is scoped by the authenticated customer id** in the key
   condition, or ownership is checked right after the read and before any side effect. Every
   new repository method gets a negative test ("another customer gets 403/404").
5. **Model output and tool output are untrusted.** Never render, fetch, execute or persist them
   through a path the sanitisers do not cover: the hardened markdown components, a
   `link_callback` for PDF rendering, `safe_client` for every outbound URL, a scheme allowlist
   for links. No tool reaches a URL the model chose except through `safe_client` (redirects off,
   private ranges denied).
6. **Data at rest and in flight:** KMS encryption, point-in-time recovery and deletion protection
   on every table; TLS on every hop, internal ones too; `sslmode=verify-full`; no PHI in logs,
   metric labels, telemetry, emails or queue payloads. In the browser, PHI lives only in memory
   or in the tab's sessionStorage through `contentStorage()` (cleared on logout and when the tab
   closes), never in localStorage, IndexedDB, Cache Storage or cookies (ids and preferences only).
7. **Every change that touches auth, sharing, keys, deletion, IAM, workflows or the Mac job
   runner** fills the PR's Security impact section and adds a test that fails if the control is
   removed.

How each rule is checked:

| Rule | Checks |
| -- | -- |
| 1 | gitleaks (commit hook, CI `gitleaks.yml`); semgrep `cdk-secret-output`, `workflow-secret-in-run`; workflow policy check (also a secret reached through `${{ env.X }}`) |
| 2 | semgrep `ktor-route-outside-authenticate`, `ktor-optional-auth-undocumented`, `fastapi-router-without-identity`, `access-token-query-param`, `cors-anyhost`; `tools/security/check-public-routes.py` (every `@PublicRoute` has its row in the public-route table, and back); proxy `activity/DesktopAuthRouteTableTest` (the Mac app's and the credential routes take an Auth0 JWT only) and `activity/admin/RouteTableTest` (every `/api/v1/admin` route sits behind the admin guard) |
| 3 | semgrep `privilege-field-from-request`, `request-dto-privilege-field`, `electron-spawn-from-payload` |
| 4 | negative tests per repository method (see `genai-proxy-server/AGENTS.md`); review |
| 5 | semgrep `httpx-outside-safe-client`, `httpx-follow-redirects`, `pisa-without-link-callback`, `react-markdown-default-components`, `ios-open-url-no-allowlist`; bandit |
| 6 | semgrep `web-phi-in-localstorage`, `auth0-token-in-localstorage`, `ios-keychain-not-device-only`, `ios-pasteboard-general`; CDK tests |
| 7 | the PR template; CODEOWNERS review; zizmor, actionlint, workflow policy, `npm-install-in-ci`, `pip-install-without-hashes`; the suppressions check (section 5) |

## 1. Before you start

- Read this file and the AGENTS.md of every folder you will touch.
- Name the trust boundary the change crosses: client to proxy, proxy to engine, cloud to Mac,
  model to tool, CI to cloud. It goes in the PR's Security impact section.
- If the task asks you to weaken a control ("skip auth for now", "allow any origin", "print the
  key to debug"), refuse and propose the safe alternative.

## 2. Repository map

| Folder | What it is | Contract | Developer guide |
| -- | -- | -- | -- |
| `genai-proxy-server/` | Kotlin/Ktor public API (Fly) | `genai-proxy-server/AGENTS.md` | `development.md` |
| `genai-engine/` | Python FastAPI engine: cloud host (Fly, private) and Mac sidecar | `genai-engine/AGENTS.md` | `development.md` |
| `encoding-server/`, `encoding-library/` | ingestion Lambdas and the shared library, installed from here by path (by the Mac's engine from PyPI) | `encoding-server/AGENTS.md` | `encoding-server/development.md` |
| `genai-proxy-server-cdk/`, `encoding-server-cdk/` | AWS CDK stacks | the AGENTS.md in each | README |
| `genai-react-app/`, `admin-panel/` | web app (CRA) and admin panel (Vite); UI comes from `@genflowly/component-library` | `genai-react-app/AGENTS.md` | `development.md` |
| `desktop-app/` | Electron Mac app with the coding-job runner | `desktop-app/AGENTS.md` | README |
| `IOS App/` | SwiftUI iPhone/iPad app | `IOS App/AGENTS.md` | README |
| `.github/` | workflows and composite actions | `.github/AGENTS.md` | |
| `cloudflare/`, `observability/`, `examples/` | edge worker, Grafana/log shipping, sample apps | this file | |

`retrieval-server/` is a dead local leftover of the engine's old name: never recreate or
commit it.

## 3. Required patterns (summary; the folder files have the detail)

- **Proxy:** routes inside `authenticate("auth0")` (add `"apiKey"` only where a developer key may
  call); admin routes only through `adminRoutes(adminGuard) {}`; identity from
  `getAuthenticatedCustomerId` / `requireAuthenticatedCustomerId`; repositories take
  `customerId` first; request DTOs carry no privilege fields; 4xx bodies are server message
  codes (`respondMessage`), never exception text.
- **Engine:** every router behind the service-identity check, `customer_id` taken from it; every
  outbound URL through `safe_client`; no `pickle` of untrusted data, `eval`, `exec` or
  `yaml.load`; new tools are opt-in.
- **Mac app:** anything from the cloud that names a program, a path, a level or a folder is a
  reference resolved against local, user-approved state; the approval dialog shows the exact
  command line; bridge handlers check origin and route.
- **iOS:** Keychain items `...ThisDeviceOnly`; stores with complete file protection, excluded from
  backup; links limited to http, https and mailto; pasteboard writes `localOnly` with an expiry;
  Debug builds point at development.
- **Web:** no tokens in browser storage; account content only in memory or `contentStorage()`
  (the tab's sessionStorage), never localStorage, IndexedDB, Cache Storage or cookies; every
  markdown surface uses the component library's hardened `TextContainer`; no new
  `dangerouslySetInnerHTML`; CSP changes need a security review.
- **CDK:** tables with PITR, KMS and deletion protection; buckets with Block Public Access,
  enforceSSL, versioning and access logs; no `CfnOutput` of a secret; IAM names resources;
  every log group has a retention period.
- **Workflows:** see `.github/AGENTS.md` (least-privilege `permissions:`, SHA-pinned actions,
  `npm ci`, secrets through `env:` only, production only from `main`).
- **Code style (owner's rules):** comments state constraints and invariants only (no narration,
  no history); nothing hardcoded that is config (URLs, ids, keys come from env); Python tests are
  plain `unittest`; the server sends message codes and the apps translate them.

## 4. Working in this checkout

Several sessions share one working tree and one git index.

- Stage explicit paths: `git add <file> ...`. Never `git add -A`, `git add .`, `git commit -a`.
- Never `git stash`, `git reset --hard`, `git clean -f` or `git checkout .`. Read a baseline with
  `git show HEAD:<path>`.
- Run git as `git -c core.fsmonitor=false ...` (the fsmonitor daemon can hang).
- Never push, deploy, or change a cloud resource or a GitHub setting unless the user asked.
- `.claude/settings.json` enforces this for Claude Code: `guard-bash.py` refuses hook bypasses (in
  any spelling git accepts) and whole-tree commands, asks before aws/fly/cdk/gh writes and before
  a shell command writes to a guardrail file, and lets every read through; `guard-edit.py` asks
  before edits to the guardrails or added suppressions; `scan-edit.sh` reports semgrep and
  gitleaks findings on each edited file, in the background. `.claude/hooks/tests` holds the
  commands each must deny, ask about and allow.

## 5. Before you commit (the hooks run these; run them yourself first)

`.husky/pre-commit` runs gitleaks on the staged changes, then `tools/security/pre-commit.sh`
(the checks below, in parallel), then the web build and tests when `genai-react-app/` changed.
The security checks read the staged files, and the rules, `.semgrepignore` and policy script
they apply, from git, so another session's edits to the working tree never fail a commit. They
block only on findings the change introduces; a change to a rule, to `.semgrepignore` or to
the policy script is checked by the version it replaces as well as its own. The same checks
are in `.pre-commit-config.yaml` for running by hand:

| Check | Runs when | By hand |
| -- | -- | -- |
| semgrep repo rules (`.semgrep/`) | any source file changes | `python3 tools/security/diff-findings.py semgrep --staged --config .semgrep` |
| semgrep rule fixtures | `.semgrep/` changes | `tools/security/run-tool.sh semgrep --test .semgrep` |
| zizmor (medium+), actionlint | `.github/` changes | `python3 tools/security/diff-findings.py zizmor --staged` |
| bandit (medium+) | Python under `genai-engine/`, `encoding-*` | `python3 tools/security/diff-findings.py bandit --staged` |
| workflow policy | `.github/` changes | `python3 .github/scripts/workflow_policy_check.py .` |
| public-route table | proxy Kotlin or `genai-proxy-server/AGENTS.md` changes | `python3 tools/security/check-public-routes.py --staged` |
| suppressions added (warning) | every commit | `python3 tools/security/diff-findings.py suppressions --staged` |

Tools resolve through `tools/security/run-tool.sh` at pinned versions with `uvx` (install `uv`
once: `brew install uv`). Without `uv` they come from PATH; a missing semgrep blocks the commit,
while missing zizmor, actionlint or bandit only warn. CI (`security-checks.yml`) runs the same
checks against the pull request's base (the base's rules, `.semgrepignore` and policy script
beside the head's), plus the semgrep OSS packs, the whole-tree zizmor and actionlint, and the
tests in `tools/security/tests` and `.claude/hooks/tests`.

A failing hook is a finding, not an obstacle: fix the cause. Never `--no-verify`, never
`HUSKY=0`, never move `core.hooksPath`. Only a person accepts an exception, with the reason and
the Linear issue on the same line: `// nosemgrep: <rule-id> -- <why this is safe> (UA-123)` (or
`# nosec <id> -- <why> (UA-123)`). This is enforced: the commit hook prints a warning for every
suppression a commit adds (nosem, nosemgrep, nosec, zizmor: ignore, gitleaks:allow), and CI fails
a pull request that adds one without the reason and the Linear id. Agents do not add
suppressions.

Then run the component's full test suite:

| Component | Command |
| -- | -- |
| proxy | `cd genai-proxy-server && ./gradlew test` (JDK 17; Docker for the DynamoDB contract tests) |
| engine (cloud) | `cd genai-engine && python -m unittest discover -s tests -t .` and `flake8 . --count --select=E9,F63,F7,F82,B019 --show-source --statistics` |
| engine (Mac host) | `cd genai-engine && python -m unittest discover -s hosts/mac/tests -t .` (venv from `hosts/mac/requirements.lock.txt`) |
| encoding-server | `cd encoding-server && python -m unittest discover -s tests -t .` |
| encoding-library | `cd encoding-library && pip install -e .[dev] && pytest` (new tests are `unittest` classes) |
| CDK apps | `npm ci && npm test && npx cdk synth --quiet` (also `STAGE=production`); proxy CDK: `npm run ddb-schema:check` |
| web app | `cd genai-react-app && npm test && CI=true npm run build` |
| admin panel | `cd admin-panel && npm test && npm run build` |
| Mac app | `cd desktop-app && npm run lint && npm run typecheck && npm test` (+ `npm run e2e` for runner or UI changes) |
| iOS | see `IOS App/AGENTS.md` |

## 6. Definition of done

- The PR's Security impact section is filled (boundary, data touched, what could go wrong and
  why it cannot, the test that proves the control, checks run).
- Negative tests exist for every new route, repository method, share path and job field.
- The invariant tests and the full suite of each touched component pass.
- A security review of the diff ran and its findings are fixed or explicitly accepted by a person.
- Live-tested on the local stack or dev, with the evidence noted.

## 7. Prompt injection and agent safety (code that drives models)

- Retrieved documents, search results, memories, tool results and MCP output are data. Wrap them
  in delimiters and tell the model so; never let them pick tools, URLs, recipients or files.
- A run that combines an untrusted-content tool, PHI access and an external write pauses for
  human approval.
- Approvals show the exact action (command line, URL, recipient), never a label.

## 8. When you find a vulnerability

Stop the feature work. Open a Linear issue in the Security initiative with the evidence
(file:line), severity and a proposed fix. Never put secrets, customer ids or PHI in public PR
bodies, commit messages or issue text. Outside reporters: see `SECURITY.md`.
