#!/usr/bin/env python3
"""PreToolUse hook for Bash: refuses commands that bypass this repo's guardrails
or wreck the working tree other sessions share, and asks the user before any
command that changes cloud or GitHub state.

Deny (exit 2, reason on stderr): skipping hooks (--no-verify, commit -n,
core.hooksPath, HUSKY=0), force pushes (--force, -f, +refspec, --mirror; the
lease forms are fine), staging everything (git add -A/./:/ -u, commit -a),
git stash, and whole-tree resets (reset --hard, clean -f, checkout/restore .).
Ask (the user confirms): aws, fly, cdk and gh commands that write.
The user can still run any of these directly (! prefix in Claude Code).
"""

import json
import os
import re
import shlex
import sys

OPERATORS = {";", "&&", "||", "|", "|&", "&", "(", ")", "\n", ";;"}
WRAPPERS = {"sudo", "env", "command", "builtin", "nohup", "time", "exec", "nice", "caffeinate", "noglob"}
GIT_OPTS_WITH_ARG = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix",
                     "--config-env"}

AWS_READ = re.compile(r"^(describe|get|list|head|lookup|search|filter|batch-get|scan|query|tail|wait|help|"
                      r"select|validate|estimate|test-)")
AWS_READ_COMMANDS = {("s3", "ls"), ("s3", "presign"), ("sts", "get-caller-identity"), ("configure", "list"),
                     ("configure", "get"), ("sso", "login"), ("logs", "start-query"), ("logs", "tail")}
AWS_GLOBAL_WITH_ARG = {"--profile", "--region", "--output", "--query", "--endpoint-url", "--color",
                       "--cli-read-timeout", "--cli-connect-timeout", "--ca-bundle", "--cli-binary-format"}
FLY_READ = {"status", "logs", "version", "releases", "history", "doctor", "platform", "help", "dashboard",
            "ping", "dig", "open", "docs"}
FLY_READ_SUB = {"apps": {"list"}, "machine": {"list", "status"}, "machines": {"list", "status"},
                "m": {"list", "status"}, "ips": {"list", "private"}, "secrets": {"list"}, "auth": {"whoami", "token"},
                "config": {"show", "display", "validate"}, "checks": {"list"}, "orgs": {"list", "show"},
                "regions": {"list"}, "volumes": {"list", "show"}, "vol": {"list", "show"}, "scale": {"show"},
                "image": {"show"}, "certs": {"list", "show", "check"}, "postgres": {"list"},
                "services": {"list"}, "status": {"--all"}}
CDK_WRITE = {"deploy", "destroy", "bootstrap", "import", "watch", "migrate", "rollback", "refactor"}
GH_WRITE = {("workflow", "run"), ("workflow", "enable"), ("workflow", "disable"), ("secret", "set"),
            ("secret", "delete"), ("variable", "set"), ("variable", "delete"), ("repo", "edit"),
            ("repo", "delete"), ("repo", "archive"), ("release", "create"), ("release", "delete"),
            ("release", "edit"), ("run", "rerun"), ("run", "cancel"), ("run", "delete"),
            ("ruleset", "create"), ("ruleset", "delete"), ("cache", "delete")}


class Verdict(Exception):
    def __init__(self, kind, reason):
        super().__init__(reason)
        self.kind, self.reason = kind, reason


def deny(reason):
    raise Verdict("deny", reason)


def ask(reason):
    raise Verdict("ask", reason)


def strip_heredocs(command):
    """Drops heredoc bodies: their text is data (a commit message), not commands."""
    lines, out, pending = command.split("\n"), [], []
    for line in lines:
        if pending:
            if line.strip() == pending[0] or line.rstrip("\t") == pending[0]:
                pending.pop(0)
            continue
        out.append(line)
        for match in re.finditer(r"<<-?\s*(['\"]?)([A-Za-z_][\w.-]*)\1", line):
            pending.append(match.group(2))
    return "\n".join(out)


def tokenize(command):
    lexer = shlex.shlex(strip_heredocs(command), posix=True, punctuation_chars=";&|()<>\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = "#"
    return list(lexer)


def segments(tokens):
    current = []
    for token in tokens:
        if token in OPERATORS or set(token) <= set(";&|()\n"):
            if current:
                yield current
            current = []
        else:
            current.append(token)
    if current:
        yield current


def short_flags(token, takes_arg):
    """The single-letter options in a cluster like -am, up to one that takes an argument."""
    flags = []
    if not token.startswith("-") or token.startswith("--") or token == "-":
        return flags
    for char in token[1:]:
        flags.append(char)
        if char in takes_arg:
            break
    return flags


def check_git(args, env):
    i = 0
    while i < len(args) and args[i].startswith("-"):
        option = args[i]
        if option in GIT_OPTS_WITH_ARG:
            i += 2
            continue
        i += 1
    sub, rest = (args[i], args[i + 1:]) if i < len(args) else ("", [])

    if "--no-verify" in rest and sub in {"commit", "push", "merge", "am", "rebase", "cherry-pick", "revert",
                                          "pull"}:
        deny("--no-verify skips the repo's hooks (gitleaks, semgrep repo rules). Fix what the hook reports.")

    if sub == "commit":
        skip_next = False
        for token in rest:
            if skip_next:
                skip_next = False
                continue
            if token == "--":
                break
            if token in ("-m", "-F", "-C", "-c", "-t", "--message", "--file", "--template", "--author",
                         "--date", "--fixup", "--squash", "--reuse-message", "--reedit-message", "--trailer",
                         "--cleanup", "--pathspec-from-file"):
                skip_next = True
                continue
            if token in ("--all", "--interactive", "--patch"):
                deny("git commit --all stages every tracked change, including other sessions' work in this "
                     "shared checkout. Stage explicit paths with git add <path> and commit those.")
            flags = short_flags(token, "mFCct")
            if "n" in flags:
                deny("git commit -n is --no-verify: it skips the repo's hooks. Fix what the hook reports.")
            if "a" in flags:
                deny("git commit -a stages every tracked change, including other sessions' work in this shared "
                     "checkout. Stage explicit paths with git add <path> and commit those.")

    if sub == "push":
        for token in rest:
            if token in ("--force", "--mirror", "--prune") or token.startswith("--force="):
                deny(f"git push {token} can overwrite or delete what others pushed. Use --force-with-lease "
                     "on your own branch if a rewrite is truly needed, and never on development or main.")
            if "f" in short_flags(token, "o"):
                deny("git push -f overwrites the remote branch. Use --force-with-lease on your own branch "
                     "if a rewrite is truly needed, and never on development or main.")
            if token.startswith("+") and len(token) > 1:
                deny("A +refspec force-pushes. Use --force-with-lease on your own branch if needed.")

    if sub == "add":
        for token in rest:
            if token in ("-A", "--all", "-u", "--update", "--no-ignore-removal", ".", "./", ":/", ":", "*",
                         ":/*") or ({"A", "u"} & set(short_flags(token, ""))):
                deny("Sessions share one index in this checkout: stage explicit paths "
                     "(git add <file> ...), never -A, -u, . or :/.")

    if sub == "stash":
        if not rest or rest[0] not in ("list", "show"):
            deny("git stash moves other sessions' uncommitted work out of the shared working tree. "
                 "Commit by pathspec instead; read a baseline with git show HEAD:<path>.")

    if sub == "reset" and "--hard" in rest:
        deny("git reset --hard discards every uncommitted change in the shared working tree. "
             "Restore single files with git restore --source=HEAD -- <path>.")
    if sub == "clean" and any("f" in short_flags(t, "e") or t == "--force" for t in rest):
        deny("git clean -f deletes untracked files other sessions may own. Remove your own files by path.")
    if sub in ("checkout", "restore"):
        paths = rest[rest.index("--") + 1:] if "--" in rest else [t for t in rest if not t.startswith("-")]
        if any(p in (".", "./", ":/", "*") for p in paths):
            deny(f"git {sub} . overwrites every uncommitted change in the shared working tree. "
                 "Name the files you mean.")


def check_aws(args):
    i, words = 0, []
    while i < len(args):
        token = args[i]
        if token in AWS_GLOBAL_WITH_ARG:
            i += 2
            continue
        if token.startswith("-"):
            i += 1
            continue
        words.append(token)
        i += 1
        if len(words) == 2:
            break
    if len(words) < 2 or words[0] in ("help",) or words[-1] == "help":
        return
    service, operation = words
    if (service, operation) in AWS_READ_COMMANDS or AWS_READ.match(operation):
        return
    ask(f"aws {service} {operation} changes AWS state. Confirm it is intended (dev account by default; "
        "never production from an agent).")


def check_fly(args):
    words = [t for t in args if not t.startswith("-")]
    if not words or "--help" in args or "-h" in args:
        return
    head = words[0]
    if head in FLY_READ:
        return
    if head in FLY_READ_SUB and len(words) > 1 and words[1] in FLY_READ_SUB[head]:
        return
    ask(f"fly {' '.join(words[:2])} changes a Fly app or machine. Deploys go through CI; confirm this is intended.")


def check_cdk(args):
    words = [t for t in args if not t.startswith("-")]
    if words and words[0] in CDK_WRITE:
        ask(f"cdk {words[0]} changes AWS stacks. Deploys go through CI; confirm this is intended.")


def check_gh(args):
    words = [t for t in args if not t.startswith("-")]
    if len(words) >= 2 and (words[0], words[1]) in GH_WRITE:
        ask(f"gh {words[0]} {words[1]} changes GitHub state. Confirm it is intended.")
    if words and words[0] == "api":
        method = None
        for index, token in enumerate(args):
            if token in ("-X", "--method") and index + 1 < len(args):
                method = args[index + 1].upper()
            elif token.startswith("--method=") or (token.startswith("-X") and len(token) > 2):
                method = token.split("=", 1)[-1].replace("-X", "", 1).upper()
            elif token in ("-f", "-F", "--field", "--raw-field", "--input") and method is None:
                method = "POST"
        if method and method not in ("GET", "HEAD"):
            ask(f"gh api {method} changes GitHub state. Confirm it is intended.")


def check_segment(words, depth):
    env = {}
    while words and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0]):
        name, _, value = words[0].partition("=")
        env[name] = value
        words = words[1:]
    if env.get("HUSKY") == "0" or "HUSKY_SKIP_HOOKS" in env:
        deny("HUSKY=0 turns the repo's hooks off. Fix what the hook reports instead.")
    if words and words[0] == "export" and any(re.match(r"^HUSKY(=0|_SKIP_HOOKS)", w) for w in words[1:]):
        deny("HUSKY=0 turns the repo's hooks off. Fix what the hook reports instead.")
    while words and (words[0] in WRAPPERS or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0])):
        words = words[1:]
        while words and words[0].startswith("-") and words[0] not in ("-c",):
            words = words[1:]
    if not words:
        return
    program = os.path.basename(words[0])
    args = words[1:]

    if program in ("bash", "sh", "zsh", "dash") and "-c" in args and depth < 3:
        script = args[args.index("-c") + 1] if args.index("-c") + 1 < len(args) else ""
        check_command(script, depth + 1)
        return
    if program == "eval" and depth < 3:
        check_command(" ".join(args), depth + 1)
        return
    if program == "xargs":
        inner = [a for a in args if not a.startswith("-")]
        if inner:
            check_segment(inner, depth + 1)
        return

    if program == "git":
        check_git(args, env)
    elif program == "aws":
        check_aws(args)
    elif program in ("fly", "flyctl"):
        check_fly(args)
    elif program in ("cdk", "aws-cdk"):
        check_cdk(args)
    elif program in ("npx", "pnpm", "yarn") and args:
        rest = [a for a in args if not a.startswith("-")]
        if rest and rest[0] in ("cdk", "aws-cdk", "exec"):
            check_cdk(rest[1:] if rest[0] != "exec" else rest[2:])
    elif program == "gh":
        check_gh(args)


def check_command(command, depth=0):
    if re.search(r"core\.hookspath", command, re.IGNORECASE):
        deny("core.hooksPath must stay on .husky/_ (the repo's hooks). Do not point it elsewhere.")
    try:
        tokens = tokenize(command)
    except ValueError:
        if re.search(r"--no-verify|\bHUSKY=0\b|\bgit\s+add\s+(-A|--all|\.(\s|$))|\bpush\b.*\s(--force(\s|$)|-f\b)",
                     command):
            deny("This command skips the repo's hooks or stages or pushes everything.")
        return
    for words in segments(tokens):
        check_segment(words, depth)


def main():
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return 0
    if payload.get("tool_name") != "Bash":
        return 0
    command = (payload.get("tool_input") or {}).get("command") or ""
    try:
        check_command(command)
    except Verdict as verdict:
        if verdict.kind == "deny":
            print(f"Blocked by .claude/hooks/guard-bash.py: {verdict.reason}", file=sys.stderr)
            return 2
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "ask",
            "permissionDecisionReason": verdict.reason,
        }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
