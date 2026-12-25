#!/usr/bin/env python3
"""Workflow policy invariants (UA-694, UA-697, UA-716, UA-717, UA-722).

    python3 .github/scripts/workflow_policy_check.py [repo root]

Every action is pinned to a full commit SHA with a version comment; every job has
a permissions block; id-token: write only beside an OIDC consumer; production jobs
run only from main; checkouts drop their credentials (except the one job that
pushes); no secrets, event fields or inputs are expanded inside run: scripts; npm
installs come from the lock; CLIs are pinned; web deploys ship no source maps.

KNOWN lists violations accepted for now, each with the issue that removes it; a
KNOWN entry that no longer occurs is reported so it gets deleted. Exit 1 on any
other violation.
"""
import glob
import os
import re
import sys

import yaml

PUSHERS = {("fast-forward-dev-to-main.yml", "sync-branches")}
SHA = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
KNOWN = {
    # UA-716 (F-45): the Fly deploy steps still expand secrets inside run:.
    "dev-proxy-server.yml:deploy step 'Deploy Retrieval Server to Fly.io' interpolates secrets/event/inputs in run:",
    "dev-proxy-server.yml:deploy step 'Deploy Proxy Server to Fly.io' interpolates secrets/event/inputs in run:",
    "prod-proxy-server.yml:deploy step 'Deploy Retrieval Server to Fly.io' interpolates secrets/event/inputs in run:",
    "prod-proxy-server.yml:deploy step 'Deploy Proxy Server to Fly.io' interpolates secrets/event/inputs in run:",
}


def check(root):
    problems = []
    for path in sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))):
        name = os.path.basename(path)
        with open(path) as handle:
            text = handle.read()
        workflow = yaml.safe_load(text) or {}
        for number, line in enumerate(text.splitlines(), 1):
            match = re.match(r"\s*-?\s*uses:\s+(\S+)(.*)$", line)
            if match and not match.group(1).startswith("./"):
                if not SHA.match(match.group(1)) or not re.match(r"\s+#\s*\S+", match.group(2)):
                    problems.append(f"{name}:{number} unpinned or uncommented action ref {match.group(1)}")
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
                if "${{ secrets." in run or "${{ github.event." in run or "${{ inputs." in run:
                    problems.append(f"{name}:{job_id} step {step.get('name')!r} interpolates secrets/event/inputs in run:")
                for command in re.findall(r"npm install(?! -g)[^\n]*", run):
                    if "--ignore-scripts" not in command:
                        problems.append(f"{name}:{job_id} step {step.get('name')!r} runs `{command.strip()}` "
                                        "(npm ci, or --ignore-scripts)")
                if re.search(r"npm install -g [^\n]*\baws-cdk(?!@\d)", run) or re.search(r"npx (--yes )?wrangler@\d+(?!\.\d)", run):
                    problems.append(f"{name}:{job_id} step {step.get('name')!r} installs an unpinned CLI")
                if re.search(r"pages deploy build", run) and name.endswith("react-app-deploy.yml"):
                    earlier = steps[:steps.index(step)]
                    if not any("-name '*.map' -delete" in (p.get("run") or "") for p in earlier):
                        problems.append(f"{name}:{job_id} Pages deploy without removing source maps first")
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
