## What changes

<!-- One or two sentences on the behaviour after this change. Link the Linear issue (UA-xxx). -->

## Security impact

<!-- Required for any change that touches auth, sharing, keys, deletion, IAM, workflows, the Mac
job runner, model or tool output, or customer data (AGENTS.md section 0, rule 7). Otherwise write
"None: <why>". Never paste secrets, customer ids or PHI here. -->

- **Trust boundary crossed:** <!-- client → proxy, proxy → engine, cloud → Mac, model → tool, CI → cloud, none -->
- **Data touched:** <!-- PHI (messages, memories, documents)? vendor keys or tool credentials? tokens? which tables, buckets, logs -->
- **What could go wrong, and why it cannot:** <!-- the attack or mistake you considered and the control that stops it -->
- **Test that fails if the control is removed:** <!-- test class and name -->
- **Suppressions added:** <!-- none, or each nosemgrep / nosec with its reason and who accepted it -->

## Checks run

- [ ] The component's full test suite: <!-- command and result -->
- [ ] The commit hook passed (gitleaks, semgrep repo rules, zizmor/actionlint, bandit as applicable), no `--no-verify`
- [ ] Negative tests for every new route, repository method, share path or job field
- [ ] Live-tested on the local stack or dev: <!-- what you did, what you saw -->
