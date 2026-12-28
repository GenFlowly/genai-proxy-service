#!/usr/bin/env python3
"""Workflow policy invariants (UA-694, UA-697, UA-716, UA-717, UA-722): no AWS access key in any workflow, among others.

    python3 .github/scripts/workflow_policy_check.py [repo root]

Covers .github/workflows/*.yml and *.yaml and the composite actions
(.github/actions/**/action.yml and action.yaml). Every action is pinned to a full
commit SHA with a version comment; every job has a permissions block; id-token: write
only beside an OIDC consumer; production jobs run only from main; checkouts drop their
credentials (except the one job that pushes); no secrets, event fields or inputs are
expanded inside run: scripts, directly or through an env var defined from one
(`env: TOKEN: ${{ secrets.X }}` then `${{ env.TOKEN }}` in run:); npm installs come from
the lock; CLIs are pinned; web deploys ship no source maps.

KNOWN lists violations accepted for now, each with the issue that removes it; a
KNOWN entry that no longer occurs is reported so it gets deleted. Exit 1 on any
other violation.
"""
import glob
import os
import re
import shlex
import sys

import yaml

PUSHERS = {("fast-forward-dev-to-main.yml", "sync-branches")}
SHA = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
KNOWN: set[str] = set()

UNTRUSTED = re.compile(r"\$\{\{[^}]*\b(secrets\.|github\.event\.|inputs\.)")
ENV_REF = re.compile(r"\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")
NPM_INSTALL = re.compile(r"\bnpm\s+(?:install|i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|add)\b"
                         r"([^\n;&|)]*)")
EXACT_PACKAGE = re.compile(r"^(?:@[a-z0-9][\w.-]*/)?[a-z0-9][\w.-]*@\d+\.\d+\.\d+(?:[-+][\w.]+)?$")
VARIABLE_PACKAGE = re.compile(r"^\$\{?([A-Za-z_]\w*)\}?@\$\{?[A-Za-z_]\w*\}?$")
BUMPABLE_SCOPE = "@genflowly/"


def env_maps(document):
    """Every env: mapping in a workflow or composite action (workflow, job and step level)."""
    maps = [document.get("env") or {}]
    for job in (document.get("jobs") or {}).values():
        if isinstance(job, dict):
            maps.append(job.get("env") or {})
            maps += [step.get("env") or {} for step in job.get("steps") or [] if isinstance(step, dict)]
    runs = document.get("runs") or {}
    if isinstance(runs, dict):
        maps += [step.get("env") or {} for step in runs.get("steps") or [] if isinstance(step, dict)]
    return [m for m in maps if isinstance(m, dict)]


def tainted_env(document):
    """Names of env vars defined (anywhere in the file) from secrets, event fields or inputs,
    directly or through another such env var."""
    values = {}
    for mapping in env_maps(document):
        for name, value in mapping.items():
            values.setdefault(str(name), []).append(str(value))
    tainted = {name for name, vals in values.items() if any(UNTRUSTED.search(v) for v in vals)}
    while True:
        grown = {name for name, vals in values.items()
                 if any(ref in tainted for v in vals for ref in ENV_REF.findall(v))} - tainted
        if not grown:
            return tainted
        tainted |= grown


def workflow_env_values(document):
    values = {}
    for mapping in env_maps(document):
        for name, value in mapping.items():
            values.setdefault(str(name), set()).add(str(value))
    return values


def npm_problems(run, env_values):
    """The npm installs in a run: script that do not install exactly what a lock or a pin says."""
    problems = []
    for match in NPM_INSTALL.finditer(run):
        command = match.group(0).strip()
        try:
            args = shlex.split(match.group(1))
        except ValueError:
            args = match.group(1).split()
        flags = [a for a in args if a.startswith("-")]
        packages = [a for a in args if not a.startswith("-")]
        if "-g" in flags or "--global" in flags or "--location=global" in flags:
            if not packages or not all(EXACT_PACKAGE.match(p) for p in packages):
                problems.append(f"runs `{command}` (a global CLI at an exact x.y.z version)")
            continue
        variable = VARIABLE_PACKAGE.match(packages[0]) if len(packages) == 1 else None
        if variable and "--ignore-scripts" in flags and any(
                v.startswith(BUMPABLE_SCOPE) for v in env_values.get(variable.group(1), ())):
            continue
        problems.append(f"runs `{command}` (npm ci from the lock; a bump only as "
                        f"npm install \"$PACKAGE@$VERSION\" --ignore-scripts with PACKAGE an {BUMPABLE_SCOPE} name)")
    return problems


def check_steps(name, where, steps, tainted, env_values):
    problems = []
    for step in steps:
        if not isinstance(step, dict):
            continue
        run = step.get("run") or ""
        label = f"{name}:{where} step {step.get('name')!r}"
        if "${{ secrets." in run or "${{ github.event." in run or "${{ inputs." in run:
            problems.append(f"{label} interpolates secrets/event/inputs in run:")
        for ref in sorted(set(ENV_REF.findall(run)) & tainted):
            problems.append(f"{label} expands ${{{{ env.{ref} }}}} in run:, and {ref} holds a secret, event field "
                            f"or input (use \"${ref}\" instead)")
        problems += [f"{label} {p}" for p in npm_problems(run, env_values)]
        if re.search(r"npm install -g [^\n]*\baws-cdk(?!@\d)", run) or re.search(r"npx (--yes )?wrangler@\d+(?!\.\d)", run):
            problems.append(f"{label} installs an unpinned CLI")
        if str(step.get("uses", "")).startswith("aws-actions/configure-aws-credentials"):
            given = step.get("with") or {}
            if "aws-access-key-id" in given or "aws-secret-access-key" in given or not given.get("role-to-assume"):
                problems.append(f"{label} logs in to AWS with an access key; use the stage's OIDC role (role-to-assume)")
    return problems


def pin_problems(name, text):
    problems = []
    for number, line in enumerate(text.splitlines(), 1):
        match = re.match(r"\s*-?\s*uses:\s+(\S+)(.*)$", line)
        if match and not match.group(1).startswith("./"):
            if not SHA.match(match.group(1)) or not re.match(r"\s+#\s*\S+", match.group(2)):
                problems.append(f"{name}:{number} unpinned or uncommented action ref {match.group(1)}")
    return problems


def check(root):
    problems = []
    workflows = sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))
                       + glob.glob(os.path.join(root, ".github/workflows/*.yaml")))
    actions = sorted(glob.glob(os.path.join(root, ".github/actions/**/action.yml"), recursive=True)
                     + glob.glob(os.path.join(root, ".github/actions/**/action.yaml"), recursive=True))
    for path in workflows:
        name = os.path.basename(path)
        with open(path) as handle:
            text = handle.read()
        workflow = yaml.safe_load(text) or {}
        problems += pin_problems(name, text)
        tainted, env_values = tainted_env(workflow), workflow_env_values(workflow)
        has_workflow_permissions = "permissions" in workflow
        for job_id, job in (workflow.get("jobs") or {}).items():
            if not has_workflow_permissions and "permissions" not in job:
                problems.append(f"{name}:{job_id} no permissions block")
            permissions = job.get("permissions", workflow.get("permissions")) or {}
            steps = job.get("steps") or []
            uses = [step.get("uses", "") for step in steps]
            if isinstance(permissions, dict) and permissions.get("id-token") == "write":
                consumers = ("aws-actions/configure-aws-credentials", "pypa/gh-action-pypi-publish",
                             "ossf/scorecard-action")
                if not any(u.startswith(consumers) for u in uses):
                    problems.append(f"{name}:{job_id} id-token: write without an OIDC consumer")
            if "production" in str(job.get("environment", "")):
                if "github.ref == 'refs/heads/main'" not in str(job.get("if", "")):
                    problems.append(f"{name}:{job_id} production job without the main-branch guard")
            for step in steps:
                if step.get("uses", "").startswith("actions/checkout"):
                    keeps = str((step.get("with") or {}).get("persist-credentials")).lower() != "false"
                    if keeps and (name, job_id) not in PUSHERS:
                        problems.append(f"{name}:{job_id} checkout keeps credentials")
                run = step.get("run") or ""
                if re.search(r"pages deploy build", run) and name.endswith("react-app-deploy.yml"):
                    earlier = steps[:steps.index(step)]
                    if not any("-name '*.map' -delete" in (p.get("run") or "") for p in earlier):
                        problems.append(f"{name}:{job_id} Pages deploy without removing source maps first")
            problems += check_steps(name, job_id, steps, tainted, env_values)
    for path in actions:
        name = os.path.relpath(path, os.path.join(root, ".github"))
        with open(path) as handle:
            text = handle.read()
        action = yaml.safe_load(text) or {}
        problems += pin_problems(name, text)
        runs = action.get("runs") or {}
        steps = runs.get("steps") or [] if isinstance(runs, dict) else []
        problems += check_steps(name, "runs", steps, tainted_env(action), workflow_env_values(action))
    return problems


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else "."
    problems = check(root)
    new = [p for p in problems if p not in KNOWN]
    for problem in problems:
        print(("known: " if problem in KNOWN else "") + problem)
    for stale in sorted(KNOWN - set(problems)):
        print(f"fixed, delete it from KNOWN: {stale}")
    print(f"{len(new)} problem(s), {len(problems) - len(new)} known")
    return 1 if new else 0


if __name__ == "__main__":
    sys.exit(main())
