# desktop-app: contract for the Mac app (Electron) and its coding-job runner

Read the root `AGENTS.md` first. The Mac app runs coding agents and local MCP servers on the
user's machine on behalf of jobs that arrive from the cloud. A cloud account, a leaked key or a
compromised proxy must never be able to run a program the user did not approve. The UI is the
web app's Mac build (`genai-react-app` `build:mac:*`) served at `unbiase-app://app/`; change UI
there, not here.

## Layout (`src/`)

- `main/`: Electron main process. `main.ts` wires it; `bridge.ts` (IPC to the page),
  `preload.ts` (`exposeBridge`), `security.ts` (`isAllowedUrl`, `guardNavigation`,
  `permissionHandler`, `guardAppScheme`), `appScheme.ts` (CSP), `jobDialogs.ts` (approval and
  secret dialogs), `hidden.ts`.
- `runner/`: the job runner. `job.ts` (the `Job` the server hands out), `jobLoop.ts` (`JobLoop`,
  `levelFor`), `mcp-bridge/host.ts` (`McpHost`), `mcp-bridge/localServer.ts`, `git.ts`,
  `secrets.ts`, `mcpServers.ts`.
- `adapters/` (claude-code, codex, opencode CLIs; `cliProcess.ts` `startCli`), `engine/` (the
  Python sidecar `supervisor.ts` and its Seatbelt `sandbox.ts`), `store/buildStore.ts` (SQLite,
  files mode 0600), `connectors/safeClient.ts`, `sync/`, `facade/`.
- `agentConnections/`: the connections each coding agent already holds (P-UA-57), plain Node, one
  reader per agent; status from the agent's own command with a time limit. Names, addresses,
  command lines and variable names only: never a value, a token or a credential store (semgrep
  `agent-credential-store-read`). The page names a connection by id; `AgentConnections.resolve`
  checks it against what the readers found.

## Rules (F-04 and the cloud-to-Mac boundary)

- Anything from the cloud that names a program, arguments, a path, a permission level or a folder
  is a reference: resolve it against local, user-approved state and refuse on any difference.
  - A `kind: 'local'` MCP server runs only if this Mac holds an approved definition with the same
    command and args (approved once, in a dialog that shows the full command line).
  - A synced preference never raises a permission level; a level is honoured only when this
    runner set it, and is always capped by `allowedLevels(job.settings.maxLevel, adapter.levels)`.
  - Folders resolve through the workspaces the user mapped on this Mac.
- Semgrep `electron-spawn-from-payload` blocks `spawn`, `execFile`, `exec` and
  `StdioClientTransport` with a command or args read from `job.`, `server.`, `preferences.` or a
  reply. Resolve first, then pass the local value.
- Processes start with `cliEnv()`/`baseEnv()` (PATH, system basics, the named secrets), never the
  app's whole environment; agents and local servers run under the Seatbelt profiles
  (`adapters/opencode/sandbox.ts`, `engine/sandbox.ts`).
- Approval dialogs (`jobDialogs.ts`) show the exact action, escape everything
  (`escapeText`/`escapeAttribute`) and keep their meta CSP; `parseApproval` accepts only what the
  request offered.
- Bridge handlers check the sender (main webContents, top frame, `isAllowedUrl`) and the route;
  never expose a new IPC channel without the `fromSettingsPage` check.
- Secrets stay in the vault/Keychain (`runner/secrets.ts`); they never sync up in clear, never
  reach logs, and never appear in a dialog.
- After account deletion or sign-out, delete that account's partition and caches.

## Commands

```sh
npm ci
npm run lint && npm run typecheck
npm test                         # jest; coverage floors 80% for runner/adapters/agent-data
npm run e2e                      # playwright, one worker; check `pgrep -fl "playwright test"` first
```

Tests and live runs stay hidden (`GENFLOWLY_HIDDEN=1`, set by the harness unless
`GENFLOWLY_VISIBLE=1`) and close the app when done. A runner fix comes with a test that fails
without it: e.g. a job whose server definition differs from the approved one is refused and
nothing is spawned.
