# Agent data fixtures

Scrubbed samples of what coding tools keep on a Mac, laid out as home folders, so the importers in
`src/agent-data/importers` run against real files in tests (UA-379). Each fixture lives at
`<vendor>/<version>/` with a `manifest.json` saying where it came from, what was left out, and what
the importer must count (`expected`). `test/agent-data/fixtures.test.ts` checks every fixture holds
no real home path, e-mail or key, and runs the importers against them.

```
claude-code/2.1.309/      recorded from this Mac with record.js (manifest.json inside)
codex/<version>/          made by its own recorder; see its manifest.json
opencode/<version>/       made by its own recorder; see its manifest.json
record.js                 the Claude Code recorder
scrub.js                  the scrubber, shared by the recorder and the tests
quirks.js                 makes the awkward cases at test time (nothing committed)
```

## Claude Code

Claude Code keeps everything under `~/.claude` (or `$CLAUDE_CONFIG_DIR`) plus one file,
`~/.claude.json`. What the importer reads, and how a fixture lays it out as a home:

```
<fixture>/
  .claude.json                              only mcpServers and projects.<path>.mcpServers are kept
  .claude/
    CLAUDE.md                               the global instructions (none on this Mac)
    history.jsonl                           one line per prompt: display, pastedContents, timestamp, project, sessionId
    projects/<slug>/                        one folder per working folder; the slug is the path with / and . as -
      <uuid>.jsonl                          one transcript per session, JSON Lines
      <uuid>/                               the session's spill-over files (below)
      memory/MEMORY.md, memory/*.md         the auto-memory notes for that folder
    skills/<name>/SKILL.md                  the person's own skills
    skills/synced/<org>_<user>/<name>/      skills synced from claude.ai, with a manifest.json; not imported
```

### Transcript records

Only two record types carry the conversation: `user` and `assistant`. Each has `uuid`,
`parentUuid`, `timestamp`, `cwd`, `sessionId`, `version`, `gitBranch`, `isSidechain` and a
`message` in the API's shape (`content` is a string or blocks: `text`, `thinking`, `tool_use`,
`tool_result`); a `user` record holding a tool result also has `toolUseResult`. `isSidechain: true`
marks a sub-agent's records, and `isMeta: true` a message Claude Code injected.

The rest is bookkeeping, seen in the transcripts on this Mac:

- `attachment`: the context Claude Code adds to a turn, one record per piece, with the piece in
  `attachment.type`: `environment` (folder, platform, shell, OS), `model`, `date`,
  `instructions` (the CLAUDE.md and MEMORY.md files loaded, with their content), `nested_memory`,
  `skill_listing`, `invoked_skills`, `agent_listing_delta`, `deferred_tools_delta`,
  `deferred_tools_record` (whole tool schemas, the bulk of a small transcript),
  `mcp_instructions_delta`, `prompt_snapshot` (the system prompt), `session_context`
  (the account's e-mail), `credential_org` (the organization id), `auto_mode`,
  `command_permissions`, `hook_success`, `hook_system_message`, `hook_additional_context`,
  `hook_permission_decision`, `remote_session_change`, `queued_command`, `file`,
  `edited_text_file`, `compact_file_reference`, `total_tokens_reminder`, `silent_turn_reminder`,
  `batching_reminder_sent`, `bash_output_audience_note`, `thinking_drop`.
- `system`: `subtype` is `informational`, `turn_duration` or a compaction note with `compactMetadata`.
- `ai-title`: the title Claude Code gave the session.
- `mode`, `permission-mode`, `atis-latch`, `last-prompt`, `queue-operation`, `cost-state`
  (`totalCostUSD`, `modelUsage` per model), `file-history-snapshot` (what the file-history
  backups hold for a message).
- `api-request`, `api-request-blob`, `api-request-shape`: whole request bodies. The recorder drops
  these and the manifest counts them; everything else is kept as it was.

### The `<uuid>/` folder next to a transcript

Where a session spills what would make the transcript too big. On this Mac they hold:

- `subagents/agent-<id>.jsonl`: a sub-agent's transcript, same record shape as the main one, with
  `agent-<id>.meta.json` beside it (`agentType`, `description`, `toolUseId`, `spawnDepth`,
  `requestShape`, `finished`).
- `tool-results/`: large tool results. `toolu_<id>.json` for a built-in tool's result,
  `mcp-<server>-<tool>-<hash>.txt` for an MCP tool's text, `mcp-<server>-blob-<hash>-<rand>.png`
  for an image an MCP tool gave back, and `<id>.txt` for command output persisted to disk and
  referenced by a `compact_file_reference` attachment.

The importer copies the whole folder beside its transcript. None of the transcripts small enough
for the fixture had one.

### Never read

From `src/agent-data/neverRead.ts`, and never copied by the recorder: `.credentials.json`,
`settings.json`, `settings.local.json`, `stats-cache.json`, `paste-cache/`, `file-history/`,
`shell-snapshots/`, `session-env/`, `plugins/cache/`, `plugins/marketplaces/`, `cache/`, `debug/`,
`backups/`, `sessions/`, `state/`, `daemon/`, `bridge-spawn/`, `ssh/`, `chrome/`. Also seen on this
Mac and not read: `.cc-writes/`, `.last-cleanup`, `dev-mods/`, `feedback/`, `jobs/`, `seed-admin/`.
In `~/.claude.json` everything but the MCP servers is bookkeeping and account state (`userID`,
`machineID`, `oauthAccount`, caches, counters) and is not read.

### Recording

```
node test/fixtures/agent-data/record.js claude-code test/fixtures/agent-data/claude-code/<version> [--transcripts <n>] [--project <slug>] [--max-kb <kb>]
```

The version is `claude --version`. The recorder takes up to N transcripts (3) from one project:
the ones that used tools first, then the smallest, each under the cap (150 KB) once the
api-request records are out, with their `<uuid>/` folders (text scrubbed, images under 100 KB as
they are); that project's memory notes; `CLAUDE.md`; up to two skills (not `synced`); the first 20
lines of `history.jsonl` with every `pastedContents` emptied; and the MCP servers from
`~/.claude.json`. Without `--project` it takes the smallest project that has a memory folder and a
transcript under the cap. Keep a fixture under 1 MB, then run `gitleaks dir test/fixtures/agent-data`
before committing: zero findings. If it flags something, improve `scrub.js` and record again;
never hand-edit a fixture.

On this Mac no transcript under 150 KB used a tool: sessions with tool use start around 230 KB
once the request records are out, because of the tool schemas in the attachments. `--max-kb 300`
takes one in.

### Scrubbing (scrub.js)

- The home path becomes `/Users/fixture`, in text, in JSON keys and values, and in slug form
  (`-Users-<name>-` becomes `-Users-fixture-`); the project folder is renamed to match.
- Every e-mail becomes `person@example.com`.
- Anything key-like becomes `[redacted]`: JWTs, `sk-`, `gh*_`, `github_pat_`, `glsa_`/`glc_`/`glpat-`,
  `xox*-`, `AKIA` ids, bearer tokens (the word stays), hex runs of 32 or more (except exactly 40,
  a git commit), and mixed-case base64-like runs of 40 or more with no separators. Hyphenated ids
  and `msg_`-style prefixed ids are left alone.
- The fields `userID`, `userId`, `organizationUuid`, `machineID`, `accountUuid` are blanked at any
  depth. `gitBranch` and `version` are kept.

## Codex

Recorded separately into `codex/<version>/`, laid out as a home with `.codex/` inside. See that
folder's `manifest.json` for where it came from and what was left out.

## OpenCode

Recorded separately into `opencode/<version>/`, laid out as a home with `.local/share/opencode/`
and `.config/opencode/` inside. See that folder's `manifest.json`.

## Cursor

Skipped for now.

## Quirks (quirks.js)

`makeQuirks(dir)` lays in a folder, used as a home, what breaks naive importers: a transcript cut
mid-line with no final newline (the last line is dropped, no error), a project folder that is a
symbolic link to another project folder (one workspace record, one conversation), a transcript
whose `cwd` no longer exists (it keeps a record under the path it had), a transcript of about
50 MB made of one user record repeated (streamed, never held in memory), and a SQLite database in
WAL mode whose rows sit only in the `-wal` file. The tests make these in a temporary folder;
`node test/fixtures/agent-data/quirks.js` writes them to `quirks/generated/`, which git ignores.

## Why there is no recorded Claude Code fixture

A recording of this Mac's `~/.claude` was made and then dropped before committing: its memory notes and
transcripts are the developer's own working notes about production, and the repository is public. Paths,
e-mails and keys are scrubbed, but the scrubber can't judge what is business-sensitive, so a recorded
Claude Code fixture is only committed after someone has read every file in it. The Claude Code importer's
tests run on the synthetic home in `test/agent-data/fakeHomes.ts` and on the quirks instead. To record one
locally: `node test/fixtures/agent-data/record.js claude-code test/fixtures/agent-data/claude-code/<version> --project <slug>`,
then read it.
