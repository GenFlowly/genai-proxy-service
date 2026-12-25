#!/usr/bin/env python3
"""PreToolUse hook for Bash: refuses commands that bypass this repo's guardrails
or wreck the working tree other sessions share, and asks the user before any
command that changes cloud or GitHub state or writes to a guardrail file.

Deny (exit 2, reason on stderr): skipping hooks (--no-verify and any abbreviation
of it, commit -n, HUSKY=0 in any assignment, core.hooksPath set or unset in any
form, an alias that hides one of these); force pushes (--force and abbreviations,
-f, +refspec, --mirror, --prune; the lease forms are fine); deleting main or
development on the remote; staging or committing everything (add -A/-u/./:/,
commit -a/.); git stash; whole-tree index and worktree commands (reset without a
pathspec or with --hard/--mixed/--merge/--keep, rm/checkout/restore of the whole
tree or a glob, checkout -f, switch -f/--discard-changes, clean -f).
Ask (the user confirms): aws, fly, cdk and gh commands that write (reads pass,
gh api GETs and graphql queries included); deleting any other remote branch; a
redirect, tee, sed -i/perl -i, cp/mv/rm/... onto a guardrail file (the list in
guard-edit.py, plus .git/config and .git/hooks/).

The checks follow $(...), backticks, sh/bash/zsh -c (any option cluster with c),
eval, xargs and the usual wrappers (env, sudo, nice, timeout, perl -e 'exec
@ARGV'). They guard against a careless command, not a determined one: a write
from inside a script, an interpreter's own file API or a path reached through
`cd` in the same command is not seen. The user can still run any of these
directly (! prefix in Claude Code).
"""

import importlib.util
import json
import os
import re
import shlex
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OPERATORS = {";", "&&", "||", "|", "|&", "&", "(", ")", "\n", ";;"}
REDIRECTS = {">", ">>", ">|", "&>", "&>>", ">&", "1>", "2>"}
SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish"}
WRAPPERS = {"sudo": {"-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"},
            "env": {"-u", "-S", "-C", "--unset", "--chdir", "--split-string"},
            "command": set(), "builtin": set(), "nohup": set(), "time": set(), "exec": {"-a"},
            "nice": {"-n"}, "caffeinate": {"-t", "-w"}, "noglob": set(), "timeout": {"-s", "-k", "--signal"},
            "gtimeout": {"-s", "-k", "--signal"}, "stdbuf": {"-i", "-o", "-e"}, "unbuffer": set()}
DURATION_WRAPPERS = {"timeout", "gtimeout"}
DECLARE = {"export", "typeset", "declare", "local", "readonly"}
PROTECTED_BRANCHES = {"main", "development"}
HUSKY_PATH = ".husky/_"

GIT_OPTS_WITH_ARG = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix",
                     "--config-env", "--list-cmds", "--attr-source"}
COMMIT_OPTS_WITH_ARG = {"-m", "-F", "-C", "-c", "-t", "--message", "--file", "--template", "--author", "--date",
                        "--fixup", "--squash", "--reuse-message", "--reedit-message", "--trailer", "--cleanup",
                        "--pathspec-from-file", "-S", "--gpg-sign", "--untracked-files"}
PUSH_OPTS_WITH_ARG = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}
WHOLE_TREE = {".", "./", ":/", ":", "*", ":/*", ":(top)", ":(glob)*"}
KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done"}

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
GH_API_OPTS_WITH_ARG = {"-X", "--method", "-H", "--header", "-f", "-F", "--field", "--raw-field", "--input",
                        "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"}


def load_guardrails():
    spec = importlib.util.spec_from_file_location("guard_edit", os.path.join(HERE, "guard-edit.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.GUARDRAILS


GUARDRAILS = load_guardrails()
GIT_INTERNALS = re.compile(r"^\.git/(config$|hooks/)")


class Verdict(Exception):
    def __init__(self, kind, reason):
        super().__init__(reason)
        self.kind, self.reason = kind, reason


class Context:
    def __init__(self, cwd):
        self.cwd = cwd or os.getcwd()
        self.asks = []


def deny(reason):
    raise Verdict("deny", reason)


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


def substitutions(command):
    """The bodies of $(...) and `...` that the shell would run (not those inside single quotes)."""
    bodies, i, quote = [], 0, None
    while i < len(command):
        char = command[i]
        if quote == "'":
            quote = None if char == "'" else quote
            i += 1
            continue
        if char == "\\":
            i += 2
            continue
        if char == "'" and quote is None:
            quote = "'"
        elif char == '"':
            quote = None if quote == '"' else '"'
        elif command.startswith("$(", i) and not command.startswith("$((", i):
            depth, j = 1, i + 2
            while j < len(command) and depth:
                depth += {"(": 1, ")": -1}.get(command[j], 0)
                j += 1
            bodies.append(command[i + 2:j - 1])
            i = j
            continue
        elif char == "`":
            end = command.find("`", i + 1)
            if end == -1:
                break
            bodies.append(command[i + 1:end])
            i = end + 1
            continue
        i += 1
    return bodies


def tokenize(command):
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|()<>\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = "#"
    return list(lexer)


def segments(tokens):
    current = []
    for token in tokens:
        if token in OPERATORS or (token and set(token) <= set(";&|()\n")):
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


def abbreviates(token, *names):
    """The long option among names that token spells or abbreviates (git takes any prefix)."""
    if not token.startswith("--") or token == "--":
        return None
    name = token.split("=", 1)[0]
    for full in names:
        if len(name) >= 3 and full.startswith(name):
            return full
    return None


def is_assignment(token):
    return bool(re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", token))


def check_assignment(token):
    name, _, value = token.partition("=")
    if (name == "HUSKY" and value == "0") or name == "HUSKY_SKIP_HOOKS":
        deny("HUSKY=0 turns the repo's hooks off. Fix what the hook reports instead.")
    if re.match(r"^GIT_CONFIG_(KEY_\d+|PARAMETERS)$", name) and "hookspath" in value.lower():
        deny("core.hooksPath must stay on .husky/_ (the repo's hooks). Do not point it elsewhere.")


def options_and_positionals(args, takes_arg):
    """(options, positionals, the arguments after --), option values skipped."""
    options, positionals, after, i = [], [], [], 0
    while i < len(args):
        token = args[i]
        if token == "--":
            after = args[i + 1:]
            break
        if token.startswith("-") and token != "-":
            options.append(token)
            if token in takes_arg:
                i += 1
        else:
            positionals.append(token)
        i += 1
    return options, positionals, after


def whole_tree(path):
    """A pathspec that covers the whole tree: ., :/, their spellings, or a glob with no directory."""
    clean = path.strip()
    if clean in WHOLE_TREE or (clean.startswith(":/") and clean[2:] in ("", "*", ".")):
        return True
    glob = re.search(r"[*?\[]", clean)
    if glob and "/" not in clean[:glob.start()]:
        return True
    return os.path.normpath(clean) == "."


def resolve_path(context, token):
    path = os.path.expanduser(os.path.expandvars(token))
    if not os.path.isabs(path):
        path = os.path.join(context.cwd, path)
    return os.path.normpath(path)


def repo_root(path):
    directory = path
    for _ in range(64):
        if os.path.exists(os.path.join(directory, ".git")) and directory != path:
            return directory
        parent = os.path.dirname(directory)
        if parent == directory:
            return None
        directory = parent
    return None


def guarded(context, token):
    """The repo-relative guardrail path a token names, or None."""
    if not token or token.startswith("-") or token in ("/dev/null", "/dev/stdout", "/dev/stderr"):
        return None
    path = resolve_path(context, token)
    root = repo_root(path)
    if not root:
        return None
    rel = os.path.relpath(path, root)
    if rel.startswith(".."):
        return None
    if GUARDRAILS.match(rel) or GIT_INTERNALS.match(rel):
        return rel
    return None


def guard_writes(context, program, args, redirect_targets):
    targets = list(redirect_targets)
    positionals = [a for a in args if not a.startswith("-")]
    if program == "tee":
        targets += positionals
    elif program in ("sed", "gsed", "perl") and any(
            a == "--in-place" or a.startswith("--in-place=") or (a.startswith("-") and not a.startswith("--")
                                                                and "i" in a[1:]) for a in args):
        targets += [a for a in positionals if os.path.exists(resolve_path(context, a))]
    elif program in ("cp", "install", "rsync", "ln", "ditto"):
        if "-t" in args and args.index("-t") + 1 < len(args):
            targets.append(args[args.index("-t") + 1])
        elif positionals:
            targets.append(positionals[-1])
    elif program in ("mv", "rm", "unlink", "rmdir", "truncate", "chmod", "chown", "touch", "shred"):
        targets += positionals
    elif program == "dd":
        targets += [a[3:] for a in args if a.startswith("of=")]
    for target in targets:
        rel = guarded(context, target)
        if rel:
            context.asks.append(f"the command writes to {rel}, part of the repo's security guardrails "
                                "(AGENTS.md section 4); only a person changes the checks")
            return


def check_config_value(context, key, value):
    key = key.lower()
    if key == "core.hookspath" and value.strip().rstrip("/") != HUSKY_PATH:
        deny("core.hooksPath must stay on .husky/_ (the repo's hooks). Do not point it elsewhere.")
    if key.startswith("alias."):
        try:
            if value.lstrip().startswith("!"):
                check_command(context, value.lstrip()[1:], 1)
            else:
                check_git(context, shlex.split(value))
        except Verdict as verdict:
            if verdict.kind == "deny":
                deny(f"git alias {key[6:]} = {value!r}: {verdict.reason}")
            raise


def check_git_config(context, rest):
    reads = {"--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--list",
             "-l", "--show-origin", "--show-scope", "--name-only", "--edit", "-e"}
    with_arg = {"--file", "-f", "--blob", "--type", "--default", "--comment", "--value", "--url"}
    options, positionals, i = [], [], 0
    while i < len(rest):
        token = rest[i]
        if token.startswith("-"):
            options.append(token.split("=", 1)[0])
            if token in with_arg:
                i += 1
        else:
            positionals.append(token)
        i += 1
    if positionals and positionals[0] in ("get", "list"):
        return
    unset = any(o in ("--unset", "--unset-all") for o in options) or (positionals[:1] == ["unset"])
    if positionals and positionals[0] in ("set", "unset"):
        positionals = positionals[1:]
    if not unset and (reads & set(options) or len(positionals) < 2):
        return
    if not positionals:
        return
    key = positionals[0]
    if unset:
        if key.lower() == "core.hookspath":
            deny("Unsetting core.hooksPath turns the repo's hooks (.husky/_) off.")
        return
    check_config_value(context, key, positionals[1])


def push_refs(context, rest):
    """(deleted branches, refspecs) of a git push."""
    deleting, refs, i, positionals = False, [], 0, []
    while i < len(rest):
        token = rest[i]
        if token == "--":
            positionals += rest[i + 1:]
            break
        if token.startswith("-") and token != "-":
            if token in PUSH_OPTS_WITH_ARG:
                i += 1
            elif abbreviates(token, "--delete") or "d" in short_flags(token, "o"):
                deleting = True
        else:
            positionals.append(token)
        i += 1
    refs = positionals[1:]
    deleted = []
    for ref in refs:
        if deleting:
            deleted.append(ref)
        elif ref.startswith(":") and len(ref) > 1:
            deleted.append(ref[1:])
    return [re.sub(r"^refs/heads/", "", d) for d in deleted], refs


def reset_pathspecs(context, rest, base_dir):
    """The pathspecs of a git reset: after --, or the positionals that name files."""
    if "--" in rest:
        return rest[rest.index("--") + 1:]
    positionals = [t for t in rest if not t.startswith("-")]
    paths = []
    for index, token in enumerate(positionals):
        exists = os.path.exists(os.path.join(base_dir, os.path.expanduser(token)))
        looks_like_rev = re.match(r"^(HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|@)([~^]\d*|@\{.*\})*$|^[0-9a-f]{7,40}$",
                                  token)
        if exists or whole_tree(token) or (index > 0 and not looks_like_rev):
            paths.append(token)
    return paths


def check_git(context, args):
    i, base_dir = 0, context.cwd
    while i < len(args) and args[i].startswith("-"):
        option = args[i]
        value = None
        if option in GIT_OPTS_WITH_ARG and i + 1 < len(args):
            value = args[i + 1]
            i += 2
        elif option.startswith(("--config-env=", "--git-dir=", "--work-tree=")):
            option, value = option.split("=", 1)
            i += 1
        elif option.startswith("-c") and len(option) > 2:
            option, value = "-c", option[2:]
            i += 1
        else:
            i += 1
        if option == "-c" and value is not None:
            key, _, config_value = value.partition("=")
            check_config_value(context, key, config_value)
        elif option == "--config-env" and value is not None and value.lower().startswith("core.hookspath"):
            deny("core.hooksPath must stay on .husky/_ (the repo's hooks). Do not point it elsewhere.")
        elif option == "-C" and value is not None:
            base_dir = os.path.join(base_dir, os.path.expanduser(value))
    sub, rest = (args[i], args[i + 1:]) if i < len(args) else ("", [])

    if sub in {"commit", "push", "merge", "am", "rebase", "cherry-pick", "revert", "pull"}:
        skip_next = False
        for token in rest:
            if skip_next:
                skip_next = False
                continue
            if token == "--":
                break
            if sub == "commit" and token in COMMIT_OPTS_WITH_ARG:
                skip_next = True
                continue
            if abbreviates(token, "--no-verify"):
                deny(f"{token} is --no-verify: it skips the repo's hooks (gitleaks, semgrep repo rules). "
                     "Fix what the hook reports.")

    if sub == "commit":
        options, positionals, after = [], [], []
        skip_next = False
        for index, token in enumerate(rest):
            if skip_next:
                skip_next = False
                continue
            if token == "--":
                after = rest[index + 1:]
                break
            if token in COMMIT_OPTS_WITH_ARG:
                skip_next = True
                continue
            if token.startswith("-") and token != "-":
                options.append(token)
            else:
                positionals.append(token)
        for token in options:
            if abbreviates(token, "--all", "--interactive", "--patch"):
                deny("git commit --all stages every tracked change, including other sessions' work in this "
                     "shared checkout. Stage explicit paths with git add <path> and commit those.")
            flags = short_flags(token, "mFCctS")
            if "n" in flags:
                deny("git commit -n is --no-verify: it skips the repo's hooks. Fix what the hook reports.")
            if "a" in flags:
                deny("git commit -a stages every tracked change, including other sessions' work in this shared "
                     "checkout. Stage explicit paths with git add <path> and commit those.")
        if any(whole_tree(p) for p in positionals + after):
            deny("git commit . records every changed file, including other sessions' work in this shared "
                 "checkout. Stage explicit paths with git add <path> and commit those.")

    if sub == "push":
        for token in rest:
            if token == "--":
                break
            if abbreviates(token, "--force", "--mirror", "--prune"):
                deny(f"git push {token} can overwrite or delete what others pushed. Use --force-with-lease "
                     "on your own branch if a rewrite is truly needed, and never on development or main.")
            if "f" in short_flags(token, "o"):
                deny("git push -f overwrites the remote branch. Use --force-with-lease on your own branch "
                     "if a rewrite is truly needed, and never on development or main.")
            if token.startswith("+") and len(token) > 1:
                deny("A +refspec force-pushes. Use --force-with-lease on your own branch if needed.")
        deleted, _ = push_refs(context, rest)
        protected = [d for d in deleted if d.rsplit(":", 1)[-1] in PROTECTED_BRANCHES]
        if protected:
            deny(f"git push would delete {', '.join(protected)} on the remote.")
        if deleted:
            context.asks.append(f"git push deletes the remote branch {', '.join(deleted)}. Confirm it is intended.")

    if sub == "add":
        for token in rest:
            if abbreviates(token, "--all", "--update", "--no-ignore-removal") or (
                    {"A", "u"} & set(short_flags(token, ""))) or (not token.startswith("-") and whole_tree(token)):
                deny("Sessions share one index in this checkout: stage explicit paths "
                     "(git add <file> ...), never -A, -u, ., :/ or a glob.")

    if sub == "stash":
        if not rest or rest[0] not in ("list", "show"):
            deny("git stash moves other sessions' uncommitted work out of the shared working tree. "
                 "Commit by pathspec instead; read a baseline with git show HEAD:<path>.")

    if sub == "reset":
        mode = next((abbreviates(t, "--hard", "--mixed", "--merge", "--keep") for t in rest
                     if abbreviates(t, "--hard", "--mixed", "--merge", "--keep")), None)
        if mode:
            deny(f"git reset {mode} rewrites the whole shared index or working tree. "
                 "Restore single files with git restore --source=HEAD -- <path>.")
        paths = reset_pathspecs(context, rest, base_dir)
        if not paths or any(whole_tree(p) for p in paths):
            deny("git reset without a pathspec moves the shared branch or unstages every session's work. "
                 "Unstage your own files with git restore --staged -- <path>.")

    if sub == "rm":
        targets = rest[rest.index("--") + 1:] if "--" in rest else [t for t in rest if not t.startswith("-")]
        if any(whole_tree(t) for t in targets):
            deny("git rm of the whole tree removes every session's files from the shared index. Name the files.")

    if sub == "clean" and any("f" in short_flags(t, "e") or abbreviates(t, "--force") for t in rest):
        deny("git clean -f deletes untracked files other sessions may own. Remove your own files by path.")

    if sub == "checkout":
        if any(abbreviates(t, "--force") or "f" in short_flags(t, "bB") for t in rest if t != "--"):
            deny("git checkout -f throws away every uncommitted change in the shared working tree.")
    if sub == "switch":
        if any(abbreviates(t, "--discard-changes", "--force") or "f" in short_flags(t, "cC") for t in rest):
            deny("git switch --discard-changes throws away every uncommitted change in the shared working tree.")
    if sub in ("checkout", "restore"):
        with_arg = {"-s", "--source", "-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"}
        _, positionals, after = options_and_positionals(rest, with_arg)
        if any(whole_tree(p) for p in positionals + after):
            deny(f"git {sub} of the whole tree or a glob overwrites every matching uncommitted change in the "
                 "shared working tree. Name the files you mean.")

    if sub == "config":
        check_git_config(context, rest)


def check_aws(context, args):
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
    if service == "s3" and operation in ("cp", "sync"):
        positionals = [a for a in args[args.index(operation) + 1:] if not a.startswith("-")]
        if positionals and not positionals[-1].startswith("s3://"):
            return
    context.asks.append(f"aws {service} {operation} changes AWS state. Confirm it is intended (dev account by "
                        "default; never production from an agent).")


def check_fly(context, args):
    words = [t for t in args if not t.startswith("-")]
    if not words or "--help" in args or "-h" in args:
        return
    head = words[0]
    if head in FLY_READ:
        return
    if head in FLY_READ_SUB and len(words) > 1 and words[1] in FLY_READ_SUB[head]:
        return
    context.asks.append(f"fly {' '.join(words[:2])} changes a Fly app or machine. Deploys go through CI; "
                        "confirm this is intended.")


def check_cdk(context, args):
    words = [t for t in args if not t.startswith("-")]
    if words and words[0] in CDK_WRITE:
        context.asks.append(f"cdk {words[0]} changes AWS stacks. Deploys go through CI; confirm this is intended.")


def field_text(context, value):
    """A gh api field's value; @file reads the file (best effort)."""
    name, _, text = value.partition("=")
    if text.startswith("@") and text != "@-":
        try:
            with open(resolve_path(context, text[1:]), encoding="utf-8", errors="replace") as handle:
                return handle.read(200_000)
        except OSError:
            return ""
    return text


def check_gh(context, args):
    words = [t for t in args if not t.startswith("-")]
    if len(words) >= 2 and (words[0], words[1]) in GH_WRITE:
        context.asks.append(f"gh {words[0]} {words[1]} changes GitHub state. Confirm it is intended.")
        return
    if not words or words[0] != "api":
        return
    rest = args[args.index("api") + 1:]
    method, endpoint, fields, body, i = None, None, [], "", 0
    while i < len(rest):
        token = rest[i]
        option, _, attached = token.partition("=") if token.startswith("--") else (token, "", "")
        value = attached or (rest[i + 1] if i + 1 < len(rest) else "")
        if option in GH_API_OPTS_WITH_ARG or (token.startswith("-X") and len(token) > 2):
            if token.startswith("-X") and len(token) > 2:
                method, value = token[2:].upper(), None
            elif option in ("-X", "--method"):
                method = value.upper()
            elif option in ("-f", "-F", "--field", "--raw-field"):
                fields.append(value)
            elif option == "--input":
                fields.append("input=@" + value)
            i += 1 if (attached or value is None) else 2
            continue
        if not token.startswith("-") and endpoint is None:
            endpoint = token
        i += 1
    if endpoint == "graphql":
        body = "\n".join(field_text(context, f) for f in fields)
        if re.search(r"\bmutation\b", body, re.IGNORECASE):
            context.asks.append("gh api graphql runs a mutation, which changes GitHub state. Confirm it is intended.")
        return
    if method and method not in ("GET", "HEAD"):
        context.asks.append(f"gh api {method} changes GitHub state. Confirm it is intended.")
    elif method is None and fields:
        context.asks.append("gh api with -f/-F/--input sends a POST, which changes GitHub state. "
                            "Add -X GET for a read, or confirm the write is intended.")


def unwrap(words):
    """The command left after env assignments and wrappers, each assignment checked on the way."""
    while words:
        while words and words[0] in KEYWORDS:
            words = words[1:]
        while words and is_assignment(words[0]):
            check_assignment(words[0])
            words = words[1:]
        if not words:
            return words
        program = os.path.basename(words[0])
        if program in DECLARE:
            for token in words[1:]:
                if is_assignment(token):
                    check_assignment(token)
            return []
        if program == "perl" and any(a in ("-e", "-E") for a in words[1:3]) and len(words) > 2 and \
                "@ARGV" in words[2] and "exec" in words[2]:
            words = words[3:]
            continue
        if program not in WRAPPERS:
            return words
        takes_arg = WRAPPERS[program]
        words = words[1:]
        while words and words[0].startswith("-") and words[0] != "-":
            if words[0] == "--":
                words = words[1:]
                break
            option = words[0]
            words = words[1:]
            if option in takes_arg and words:
                words = words[1:]
        if program in DURATION_WRAPPERS and words:
            words = words[1:]
    return words


def strip_redirects(words):
    """(words without redirections, the files they write)."""
    kept, targets, i = [], [], 0
    while i < len(words):
        token = words[i]
        if token in REDIRECTS or re.fullmatch(r"\d?>>?\|?|&>>?|>&", token):
            target = words[i + 1] if i + 1 < len(words) else ""
            if not (token.endswith("&") and re.fullmatch(r"\d+|-", target)):
                targets.append(target)
            i += 2
            continue
        if re.fullmatch(r"\d", token) and i + 1 < len(words) and words[i + 1].startswith(">"):
            i += 1
            continue
        if token in ("<", "<<", "<<<", "<<-", "<>"):
            i += 2
            continue
        kept.append(token)
        i += 1
    return kept, targets


def shell_script(args):
    """The -c script of a shell invocation (any option cluster containing c), or None."""
    has_c, i = False, 0
    while i < len(args):
        token = args[i]
        if token in ("-o", "+o", "-O", "+O", "--rcfile", "--init-file"):
            i += 2
            continue
        if token.startswith("-") and not token.startswith("--") and "c" in token[1:]:
            has_c = True
            i += 1
            continue
        if token.startswith(("-", "+")):
            i += 1
            continue
        return token if has_c else None
    return None


def check_segment(context, words, depth):
    words, redirect_targets = strip_redirects(words)
    words = unwrap(words)
    if not words:
        guard_writes(context, "", [], redirect_targets)
        return
    program = os.path.basename(words[0])
    args = words[1:]
    guard_writes(context, program, args, redirect_targets)

    if program in SHELLS and depth < 4:
        script = shell_script(args)
        if script is not None:
            check_command(context, script, depth + 1)
        return
    if program == "eval" and depth < 4:
        check_command(context, " ".join(args), depth + 1)
        return
    if program == "xargs":
        with_arg = {"-n", "-I", "-L", "-P", "-s", "-d", "-E", "-a", "-J", "-R", "-S"}
        i = 0
        while i < len(args) and args[i].startswith("-"):
            i += 2 if args[i] in with_arg else 1
        if i < len(args):
            check_segment(context, args[i:], depth + 1)
        return

    if program == "git":
        check_git(context, args)
    elif program == "aws":
        check_aws(context, args)
    elif program in ("fly", "flyctl"):
        check_fly(context, args)
    elif program in ("cdk", "aws-cdk"):
        check_cdk(context, args)
    elif program in ("npx", "pnpm", "yarn") and args:
        rest = [a for a in args if not a.startswith("-")]
        if rest and rest[0] in ("cdk", "aws-cdk", "exec"):
            check_cdk(context, rest[1:] if rest[0] != "exec" else rest[2:])
    elif program == "gh":
        check_gh(context, args)


def check_command(context, command, depth=0):
    command = strip_heredocs(command)
    if depth < 4:
        for body in substitutions(command):
            check_command(context, body, depth + 1)
    try:
        tokens = tokenize(command)
    except ValueError:
        flat = re.sub(r"[\"'\\]", "", command)
        if re.search(r"--no-veri|\bHUSKY=0\b|core\.hookspath|\bgit\s+add\s+(-A|--all|\.(\s|$))|"
                     r"\bpush\b.*\s(--force(\s|$)|-f\b)", flat, re.IGNORECASE):
            deny("This command skips the repo's hooks or stages or pushes everything.")
        return
    for words in segments(tokens):
        check_segment(context, words, depth)


def evaluate(command, cwd=None):
    """('allow' | 'ask' | 'deny', reason)."""
    context = Context(cwd)
    try:
        check_command(context, command)
    except Verdict as verdict:
        return verdict.kind, verdict.reason
    if context.asks:
        return "ask", " ".join(dict.fromkeys(context.asks))
    return "allow", ""


def main():
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return 0
    if payload.get("tool_name") != "Bash":
        return 0
    command = (payload.get("tool_input") or {}).get("command") or ""
    kind, reason = evaluate(command, payload.get("cwd"))
    if kind == "deny":
        print(f"Blocked by .claude/hooks/guard-bash.py: {reason}", file=sys.stderr)
        return 2
    if kind == "ask":
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "ask",
            "permissionDecisionReason": reason,
        }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
