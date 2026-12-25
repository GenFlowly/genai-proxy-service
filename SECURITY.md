# Security policy

## Reporting a vulnerability

Email **privacy@genflowly.com** with "Security" in the subject. Please include:

- what is affected (the web app, the Mac or iOS app, the API, a workflow in this repository),
- the steps to reproduce it, and what you could reach,
- whether you have shared it with anyone else.

Do not open a public issue or pull request for a vulnerability, and do not include real
patient data, other people's data or live credentials in the report. If you come across
personal or health data while testing, stop, do not keep a copy, and tell us.

## What to expect

- We confirm receipt within **2 business days**.
- We send a first assessment (severity and next steps) within **5 business days**.
- We aim to fix critical issues within **7 days** and high-severity issues within **30 days**,
  and we keep you updated until the fix ships.
- We credit you in the release notes when it is fixed, unless you prefer not to be named.

We will not pursue legal action against good-faith research that follows this policy: it
avoids privacy violations and service disruption, uses only accounts you own, and gives us
reasonable time to fix the issue before anything is disclosed.

## Scope

In scope: this repository's code and workflows, the GenFlowly and Unbiase web, Mac and iOS
apps, and the GenFlowly API and its engine.

Out of scope: denial-of-service and load testing, social engineering, physical attacks,
findings that need a rooted or jailbroken device or a compromised computer, reports from
automated scanners without a demonstrated impact, and the third-party services we use
(report those to the vendor).

## Supported versions

Only the latest release of each app and the current production API receive security fixes.
