#!/usr/bin/env bash
# A job receives its secrets when it starts, so a personal token regenerated
# while the job runs fails the job's later npm install (Production Proxy Server,
# 2026-12-16). The job's own GITHUB_TOKEN lasts as long as the job, so it's used
# whenever it can read every @genflowly package this directory installs.
set -euo pipefail

# npm expands ${NODE_AUTH_TOKEN} when it reads the file, so no token lands in the checkout.
# shellcheck disable=SC2016
printf '%s\n' '@genflowly:registry=https://npm.pkg.github.com/' \
  '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' > .npmrc

packages=$(node -p 'const p = require("./package.json");
  Object.keys({ ...p.dependencies, ...p.devDependencies }).filter(n => n.startsWith("@genflowly/")).join(" ")')

# Prints the first package the token can't read, with npm's error code; nothing when it reads them all.
unreadable() {
  local pkg out
  for pkg in $packages; do
    if ! out=$(NODE_AUTH_TOKEN="$1" npm view "$pkg" version --prefer-online 2>&1); then
      echo "$pkg ($(grep -m1 -oE 'E[0-9]{3}' <<<"$out" || echo "npm view failed"))"
      return
    fi
  done
}

job_gap=$(unreadable "$JOB_TOKEN")
if [ -z "$job_gap" ]; then
  echo "GitHub Packages: using the job's GITHUB_TOKEN for ${packages:-no @genflowly packages}"
  token=$JOB_TOKEN
else
  fallback_gap=$(unreadable "$FALLBACK_TOKEN")
  if [ -n "$fallback_gap" ]; then
    echo "::error::Neither GITHUB_TOKEN nor $FALLBACK_NAME can read $fallback_gap. A job gets its secrets when it starts: if $FALLBACK_NAME was replaced since, re-run the job."
    exit 1
  fi
  echo "::notice::GitHub Packages: using $FALLBACK_NAME, because GITHUB_TOKEN can't read $job_gap. Give this repository the Read role under that package's Manage Actions access to stop depending on $FALLBACK_NAME."
  token=$FALLBACK_TOKEN
fi
echo "NODE_AUTH_TOKEN=$token" >> "$GITHUB_ENV"
