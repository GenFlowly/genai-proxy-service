# Unbiase Code

The Mac app: our web app in a window, plus a runner that runs coding agent steps (Claude Code, Codex, OpenCode) on this Mac. The design is on the Linear initiative [Electron App Meta Harness](https://linear.app/unbiaseai/initiative/electron-app-meta-harness-fc1065be803c/overview).

The window shows the web app. The page gets no access to the Mac: no Node, context isolation and the sandbox on, and a preload that gives only our own page the bridge. Everything Mac-specific lives in the main process.

## The app scheme

A packaged app with a web build (see Scripts, `--web`) shows it from its own scheme, `unbiase-app://app/`, served by the main process (`src/main/appScheme.ts`), so Build opens with no network at all. Without a web build the window shows the target's live site, as `npm start` does.

- **Files:** `index.html` and its assets come from `Contents/Resources/web` (or `GENFLOWLY_WEB_BUILD_DIR` in an unpackaged app). Any path without an extension gets `index.html`, for the router; a path that would leave the folder is a 404. `index.html` is never cached, the build's hashed assets are cached for good. The build (UA-444, `npm run build:mac:<target>` in `genai-react-app`, `PUBLIC_URL=/`) references its assets by absolute path, `/static/...`, because the scheme is standard and serves the folder from its root, `unbiase-app://app/`: an absolute path works on every route, where a relative `./static/` one resolved under the route and broke on a deep page such as `/settings/mac-app/search` (the header logo). `scripts/check-mac-build.js` fails a build with a relative path.
- **The policy:** every HTML response carries a Content-Security-Policy: scripts from the scheme only, API calls same-origin only, images from the scheme, data URLs and https, fonts from the scheme and data URLs, no frames.
- **The API:** the page calls `/api/...` by relative path, so every call lands on the same handler's `/api` branch, the facade (below). Nothing crosses origins, so no CORS.
- **Only our page:** Electron hands the scheme's handler no Origin or Referer and lets a page on any origin read what it answers, so the requests are checked where their window is known, the session's `webRequest`, before the handler (`guardAppScheme` in `src/main/security.ts`, UA-465): the main window's top frame on our origin, and its navigations, are answered; another window, a frame, or a request with no window behind it is refused and logged as `app scheme request refused`. A link planted in the web build that points outside it serves nothing either.

## The facade

`src/facade/` answers the page's API calls (UA-449). `types.ts` is the contract: the identity, the partition (the Build store's: `local` as This Mac, else the account's id), the request a handler sees, the route table's line, the facade's own codes.

- **The route table** (`routes.ts`): one line per route the web app calls (`genai-react-app/src/config/endpoints.ts`; a test fails on any route missing), in order, the first fit winning. Three classes: `local`, answered on this Mac by a named handler; `forward`, our API with the account's token; `public`, our API with no token (the release feed). A line's `when` narrows it: `space=build` against `space=chat`, a body saying `space: build`, or whether the Build store knows the item by id (`KnownIds`, which the store's handlers provide; without them nothing is known).
- **By identity:** as This Mac and with a cached account, the Build routes, onboarding and the profile, the page's preference saves (`/v1/save-ai-config`, answered ok: the page keeps the pick itself) and the turn's side calls (learned facts, usage, models, providers, request agents, helpers) are local, the last with empty or zero answers (`empties.ts`), so a turn as This Mac never shows a refusal; a `forward` route answers `401 LOGIN_REQUIRED` as This Mac and `503 OFFLINE` with a cached account, each naming the `feature`. Signed in, the Build store's items stay local and everything else goes to the server. Attachments need the account.
- **Handlers** register in the `HandlerRegistry` (`registry.ts`) under the names the table uses, such as `conversations.list`, `projects.create`, `generate.stream`, `preferences.get`, `mcp.list`, `agents.list`, `search.unified`, `runs.resume`, `jobs.record`; a name with no handler yet answers `501 NOT_IMPLEMENTED_LOCALLY`.
- **Forwarding** (`forward.ts`): the same method, path, query and body, the page's headers but the connection's own, the page's Authorization (the marker `host-identity`) replaced by the real token, the answer streamed back as it came. One body is made again: a signed-in page's `POST /v1/onboard` carries the account's ID-token claims (`sub`, `name`, `email`, `picture`) and `client`, as the app's own onboard sends them, with the page's other fields kept (`onboardBody`, from the `onboardClaims` dependency main.ts fills from the identity service), because the page's `sub` is its host user's id, the customer id, which the server refuses as a subject mismatch.
- **Answers** (`respond.ts`): JSON in the proxy's envelope (`error`, `code`, `params`), `X-Conversation-Id`, and an NDJSON stream for a generation.
- **The log:** one line per call in `runner.log`: method, path (no query), class, identity, status and duration. Never a header, never a body.

## Menus

- **Go:** Chat ⌘1, Build ⌘2, Memory ⌘3, Agents ⌘4 and Instructions ⌘5 open the web app's pages (`src/main/menu.ts`), and the menu bar's Open Build does the same for Build. When the window shows the web app, the main process runs `history.pushState` and a `popstate` event in the page, so its router changes page without a reload and what's open there stays open. Chat and Build go back to the conversation last open there, which the web app keeps per tab in `sessionStorage` (`unbiase:lastConversationPath:chat` and `:build`); the script reads and checks it inside the page, and a bare /chat or /build, a new chat, is the fallback. On any other page, such as sign-in or the "Can't reach" page, the window loads the page instead (`src/main/navigation.ts`). Nothing comes back from the page.
- **Settings…** (⌘,) in the app menu opens Preferences.
- **Check for Updates…**, after About, reads the update feed now (see Updates).
- **Help** opens support in the default browser.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Builds and opens the app on http://localhost:3500. Start the web app for it first with `npm run start:mac` in `genai-react-app/`; ports 3000–4999 are left for other work. |
| `npm run start:prod` | The same unpackaged app against production: the window shows https://genflowly.com, the runner and sign-in use production's API and Auth0, and it runs as **Unbiase Code Prod** with a profile of its own, next to the installed app. For trying this Mac's code against production without a release. |
| `npm test` | Unit tests (Jest). `npm run test:coverage` adds coverage, with the thresholds in `jest.config.js`. |
| `npm run lint` | ESLint. |
| `npm run typecheck` | TypeScript, including the tests. |
| `npm run e2e` | End-to-end tests in CI mode (Playwright for Electron). |
| `npm run e2e:live` | End-to-end tests in live mode. |
| `npm run e2e:profile` | Opens the app with the live-mode profile, to sign in once. |
| `npm run package` | An unsigned app in `out/local/` against the local stack. Without `-- --web <dir>` it shows http://localhost:3500, like `npm start`; with a web build (`genai-react-app`'s Mac build) it shows that from the app scheme. |
| `npm run package:dev` | The same for development (https://api-development.genflowly.com), in `out/development/`. It uses the development Fly apps, which stop when idle, so quit it when you're done: its runner's heartbeat keeps them running. |
| `npm run package:prod` | An unsigned app in `out/prod-local/` against production, as **Unbiase Code Prod**: the same as `start:prod`, packaged (fuses set, so it behaves as a release does). Without `-- --web <dir>` it shows the live site; with `genai-react-app`'s `npm run build:mac:production` output it serves that. It reads production's update feed, and an update of an unsigned app fails: ignore the offer and rebuild instead. |
| `npm run package:release` | The same for production, in `out/production/`. A production build must be given a web build: `-- --web <dir>`, or `GENFLOWLY_WEB_BUILD_DIR`. |
| `npm run release` | The release: an Apple silicon (arm64) app, signed, notarized and stapled, in `out/release/Unbiase Code-<version>.dmg` and `Unbiase Code-<version>.zip`. See Releasing. `-- --arch universal` would make one for Intel too, once the Intel native binaries are in place. |
| `npm run release:check` | The same build unsigned, with the checks that don't need a signature (CI runs it, as `npm run release:check -- --arch arm64`). |

### One Mac, several builds

Each build target runs under its own name: **Unbiase Code** for production, **Unbiase Code Dev** for development, **Unbiase Code Local** for a local build or `npm start`, and **Unbiase Code Prod** for a prod-local build or `npm run start:prod` (this Mac's code against production; its icon is the app icon in grayscale, made at build time by `scripts/targetIcon.js`, so the Dock tells it from the installed app) (`targetAppName` in `src/main/buildTarget.ts`, `appName` in `scripts/package.js`). The bundle is named after it, so a development build installs next to the production one, and so are its profile (`~/Library/Application Support/<name>`), its logs (`~/Library/Logs/<name>`) and the Keychain item that locks its secrets (`<name> Safe Storage`). Builds share none of them, and switching between them asks for no Keychain access. A profile given with `--user-data-dir` keeps its logs in its own `logs` folder.

Don't rename a target that has been released. An update to a bundle of another name installs under the new name, but Squirrel then reopens the app through the old path, which is gone, so the app stays closed until it's opened by hand. This happened once, when development's 0.2.0 ("Unbiase Code") updated to 0.2.1 ("Unbiase Code Dev").

## The runner

The runner takes coding jobs for this Mac. It lives in the main process (`src/runner/`).

- **Sign-in:** the app's (see Who the app is): it connects with the account's token and leaves at sign-out. Our API's 401 asks the identity service for a fresh token.
- **Connection:** it registers once signed in, then sends a heartbeat every 15 s. When the server can't be reached it retries after 1, 2, 4… up to 60 s, with no restart (`Runner`).
- **Menu bar:** the logo shows whether it's signed out, connected, offline, running a job, or needs an update to run jobs (see Updates). Its menu has Show Unbiase Code, Open Build, Preferences…, Open Logs Folder and Quit Unbiase Code. Closing the window leaves the app running here, runner and all; Quit, from this menu or the app menu, ends it.
- **Log:** `~/Library/Logs/Unbiase Code/runner.log` (or the Dev or Local build's own folder) records what it did. It never contains a token, a prompt or a file's contents; every line is scrubbed of tokens anyway.

## Updates

Unbiase Code finds new versions on its own and installs one only after the person says yes (`src/main/updater.ts`).

- **Finding one:** it reads our feed, `GET <API origin>/api/v1/desktop/releases` (Squirrel.Mac's JSON format, no sign-in), 30 s after launch, every 6 hours, and on Check for Updates…. The feed lists `currentRelease`, the newest, and for each kind of Mac it doesn't run on the newest earlier release that does (the last universal release, for Intel Macs). The newest listed release that runs on this Mac and is later than the app's version (compared as numbers, part by part) is available, so the app goes straight to it however many releases it missed: the app menu and the menu bar's menu offer **Update to 0.2.0…**, and the menu bar's menu and tooltip say an update is there. A feed that can't be read, or has no release yet (404), changes nothing.
- **Consent first:** once Squirrel.Mac, Electron's updater, has downloaded an update, it installs it at the next quit and can't be told not to. So the app reads the feed itself, and hands it to Squirrel only when the person chooses Update. Until then nothing is downloaded.
- **Ready:** **Restart to Update** installs it now, closing the window even if its page asks to stay. With a coding job or an agent data import running it waits for both to end, takes no new job meanwhile, and the toast and the menus say what it waits for. Left alone, the update installs at the next quit. A later release out while one waits (seen by the next check, or by the feed read Restart starts with) is downloaded in its place, and the person's choice stands: Restart restarts once it is in, a restart waiting for a job still waits, When I quit still installs at the quit. Should that download fail, the one waiting is still ready. So an update never installs a release that was already out of date.
- **Failed:** the menus offer **Retry the update to 0.2.0…**; why it failed is in `runner.log`. An unpackaged app (`npm start`) isn't signed, so its downloads always fail.
- **Unsupported:** the feed says which Macs the release runs on (`arch`: `arm64`, or `universal` for a release from before the key). When no listed release later than the app's version runs on this Mac, the newest, an Apple silicon release read on an Intel Mac, is **unsupported**: nothing is downloaded whatever is chosen, the web app's toast says "This update needs a Mac with Apple silicon. This Mac stays on <version>." once per launch (Check for Updates… says it again), and the menus offer nothing. When the server also requires that release (426 or the feed's `minimumVersion`), the Update required dialog and the toast say the same instead of offering Update and Restart; the 426 makes the app read the feed at once, so it knows the release's arch before anyone can choose. Judged against `process.arch`.
- **Required:** our server answers the runner's calls with `426 Upgrade Required` (`DESKTOP_UPDATE_REQUIRED`) when the app is below the release's `minimumVersion`, and the feed says the same. Either way the app is in **Update required**: the menu bar shows it with the dimmed icon, the runner takes no jobs and sends no heartbeats but stays signed in, and tries again once an hour in case the minimum was lowered. The app's own dialog says which version is needed, with **Update and Restart** and **Not now** (`src/main/updateDialog.ts`). Update and Restart is the consent: it downloads, shows the download and a failure with Try again, ends a running coding job and reports it stopped (the server refuses its events anyway), cancels a running import, which is recorded as cancelled, then restarts into the new version. Not now closes the dialog until the next launch; the menus keep **Update and Restart…**, which opens it again, and the web app keeps working.
- **The web app's toast:** the page hears the updater and answers through the bridge, `window.unbiaseCode` (`src/main/preload.ts`): `updateState()`, `onUpdate(handler)`, which returns the unsubscribe, and `updateAction(action)`, one of `update`, `update-and-restart`, `later` (Not now), `restart`, `install-on-quit` (When I quit), `retry` and `check`. A check always answers: `up-to-date` once when nothing is new, else the state again. Like the bridge's other calls, they answer only the main window's top frame on our site, and the events go only to that page. The state never holds an error, a URL or a path. With the window closed, the menu bar's menu carries the same choices.
- **Log:** every change is a line in `runner.log`, never with a URL.

## Coding jobs

The runner takes one job at a time (`src/runner/jobLoop.ts`).

- **The folder:** the first time a workspace name comes up, it asks which folder on this Mac it is, then remembers. Folders are kept in `workspaces.json` in the app's user data folder, and **Preferences…** (in the menu bar's menu, or Settings… in the app menu) changes or forgets them.
- **The level:** the job carries the permission level our app resolved for the chat, project or agent, capped at the step's most. With none, the run dialog asks, and an answer remembered "for this chat" or "for this project" is saved in our app, not on the Mac. Cancel fails the step with "run not approved".
- **The run:** the coding agent runs in the folder with only PATH, the system basics and its own variables, never the app's. Its events go to the server in numbered batches that survive a dropped connection.
- **The result:** the final answer, files changed, exit status, usage, the git details from before and after, and `git diff` against where the run started, capped at 2 MB.
- **Ending a job early:**
  - Stop reaches the runner on its heartbeat, which comes every second while a job runs. The CLI then ends within about 2 s.
  - Quitting ends the CLI and reports the job as stopped.
  - A job a crash cut off is reported as disconnected on the next launch (`current-job.json`).
- **Dialogs:** they're local pages with no Node and no preload, and their answers come back as navigations the main process catches. For end-to-end tests, `GENFLOWLY_TEST_FOLDER` answers the native folder picker in an unpackaged app.

## Adapters

An adapter runs one coding CLI headless and turns what it prints into our events (`src/adapters/types.ts`):
* the interface: `check`, `start` and `stop`;
* the events: messages, commands with their exit codes, files read and edited, other tools, errors, usage and the final answer.

Nothing in it is any one CLI's.

- **Claude Code** (`src/adapters/claude-code/`):
  - The adapter passes every setting as a flag, so the person's own Claude Code settings and MCP servers can't widen what our app allows.
  - Each permission level sets `--tools`, which decides which tools exist at all, and states the level in words. It never uses bypassPermissions.
  - Output it doesn't know fails the run as an unsupported version; it never guesses.
- **Finding the CLI:** the adapter reads the login shell's PATH once, because an app opened from the Dock doesn't get it.
- **MCP servers:** each server a job may use (a connector through our server, a local server with its secrets, and the app's own `unbiase` server with the ask tools) listens on a Unix socket in the run's folder (`src/runner/mcp-bridge/host.ts`). The CLI reaches a socket through `/usr/bin/nc -U`, which every Mac has; the packaged app can't relay as Node itself, because its RunAsNode fuse is off (`scripts/package.js`).
- **Stop:** the CLI runs in a process group of its own, so stopping it ends everything it started within 2 s. When a run ends, anything it left running goes too.
- **Tests:**
  - Every adapter passes `test/adapters/conformance.ts`, which runs against its CLI's recorded fixtures in `test/fake-cli/fixtures/<agent>/`.
  - Real runs are opt-in and never in CI: `RUN_REAL_CLI=1 npx jest src/adapters/claude-code/real.test.ts`. Each is one small task on Haiku, capped at 4 turns and $0.05.

## Agent data

The agent data folder, `agent-data/` in the app's user data folder, is the canonical copy of what the coding tools on this Mac keep: memory notes, instruction files, skills, MCP servers and every conversation, imported from Claude Code, Codex and OpenCode (Cursor is coming). It lives in `src/agent-data/`.

- **Import:** Settings › Mac app › Agent data (in the web app, through the bridge) lists the sources found and imports each in a utility process of its own (`importWorker.ts`), reporting progress; a second import adds only what changed. Nothing in a vendor's folder is written. Sign-ins, settings and caches are never opened: `neverRead.ts` is the one list, and every importer reads through `guardedFs`.
- **The folder:** `store.json` (version, sources, imports), `index.sqlite` (conversations, turns, events in the runner's event shape, full-text search, and which vendor files are already in; Node's own `node:sqlite`), `global/` (memory, instructions, skills, MCP proposals), `workspaces/<id>/` per real folder (`folder.json`, `memory/` with `learned/`, `instructions/`, `skills/`, `history/<vendor>/` raw copies).
- **Notes** are markdown with a frontmatter naming their `source` and `importedAt`; a vendor's own frontmatter is kept.
- **Remove imported** deletes a vendor's imports from the folder; **Remove the originals** moves a vendor's imported files out of its own folder, to the Trash, only when their copy still matches, and never a sign-in, a setting or a database (`removeOriginals.ts`).
- **Tests:** unit tests next to each module against a fake home (`test/agent-data/fakeHomes.ts`); recorded, scrubbed fixtures under `test/fixtures/agent-data/<vendor>/<version>/` (see its README for the recorder); `test/e2e/agentData.spec.ts` imports a fixture home through the bridge in a real utility process. An unpackaged app reads the sources under `GENFLOWLY_AGENT_SOURCES_HOME` instead of the home folder.

## Portable context

What a coding run gets from the agent data folder, whichever CLI runs it (`src/agent-data/contextPack.ts`, `learnedNotes.ts`, `handoff.ts`, `terminalSwitch.ts`, `watcher.ts`):

- **The context pack:** the folder's instructions and memory, then the global ones, in a fixed order within the CLI's budget, written to the run's own folder and handed over the way the level note is: Claude Code as one appended system prompt file, Codex in `developer_instructions`, OpenCode as a second instructions file. The run's record starts with a line saying what it was given. The folder's own CLAUDE.md or AGENTS.md is read too: Claude Code through `--add-dir` with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`, Codex natively, OpenCode by name in its instructions.
- **Skills** from the folder are copied into the run folder in a plugin layout: Claude Code gets `--plugin-dir` and the Skill tool only then; Codex gets the skills' text in its developer instructions, since it can't read a skill without a command; OpenCode gets the folder and one allow rule per skill.
- **Learned notes:** at Edit files and above, the pack tells the agent it may keep durable learnings in the workspace record's `memory/learned/`, and that folder is the only one outside the working folder the adapters allow (Claude Code `--add-dir` and the sandbox's `allowWrite`, Codex a `write` entry in the permission profile; OpenCode none yet). Claude Code's own auto memory is pointed there, or switched off at Read only, so no run writes under `~/.claude`. After the run, new notes are checked (markdown, under 4 KB, with text and nothing key-shaped); the rest goes to `learned/quarantine/`. Every run is also kept as the Mac's own record under `history/unbiase/`.
- **Review each run for learnings** (off by default, Settings › Mac app › Coding agents; `src/runner/reviewRun.ts`): when on, a finished run is followed by a short second run of the same CLI, told what was asked, done and answered, which keeps at most three notes in `memory/learned/` and may write nowhere else (Claude Code: the edit tools under `dontAsk` with `Edit`/`Write` rules for that folder alone; Codex: a `:read-only` profile with one `write` entry; OpenCode: skipped). It runs with the CLI's own sign-in, on the person's subscription or key, and the server hears nothing of it. Its record is kept next to the run's, titled "Review: …", so it is listed under Settings › Mac app › Conversations with the run.
- **Search past work while running** (on by default, Settings › Mac app › Coding agents, per folder with a default; `src/runner/mcp-bridge/recall.ts`): the runner's own MCP server, `unbiase`, offers every run two more tools next to the question tools, at every level: `search_memory` finds past work in the job's folder (conversations imported from any coding tool and runs by Unbiase Code, and the folder's memory, learned and instruction notes, plus the global notes), each hit with its source, a snippet of at most 600 characters and a ref; `read_memory` gives up to 4,000 characters of that turn or note per call. Never another folder's record, never a secret, never a file outside the agent data folder. The tools say they are context only. While they are on, the context pack's header says so too. Every call is an MCP call event in the run's record, as a local server's calls are. The host takes a `Searcher` (`keywordSearcher.ts` is the keyword-only one over the chunk index); the search service's hybrid search stands in when a model is ready.
- **Continue in Build:** an imported conversation becomes a capped handoff (the goal, what was done, the latest turns, the final answer), opened in Build through a one-time token and placed in the composer, never sent.
- **The Terminal switch** (opt-in, Settings › Mac app › Agent data): copies `~/.claude` and `~/.codex` into `agent-data/vendors/` once and gives the two `export` lines (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), adding them to `~/.zshrc` only on request; while on, the copies are the import sources and a watcher indexes new Terminal sessions as they are saved. Claude Code asks to sign in once more under the new folder; Codex's sign-in is copied with its folder.

## Embedding models

Search runs on an embedding model on this Mac (`src/search/embedding/`). The registry (`registry.ts`) lists the bundled model in the app's resources, the downloaded ones in `models/` in the app's user data folder, one folder per model id with its `manifest.json`, and the built-in fake for tests. Pooling is the manifest's: `cls`, `mean` or `last` (Qwen3).

- **Downloading one** (`src/search/download/modelDownloader.ts`, UA-475): the release feed's `models` entries (below) name each package; the app downloads it to `models/<id>.partial/package.zip`, resuming a cut-off download with a Range request, then unpacks the files the feed lists, and only those, with a plain zip reader (`zip.ts`), and checks every file's size and sha256, and the zip's, against the feed before the folder is renamed into place. A package that doesn't match is deleted and never loaded. Cancel keeps the partial zip for the next try. A download needs twice the package free. Remove deletes the folder and any partial, and is refused for the model in use. Progress goes to the page as events; the log has the model and the sizes, never a link.
- **The bridge:** `models()` (installed, available with `partialBytes`, downloads), `downloadModel(id)`, `cancelModelDownload(id)`, `removeModel(id)` and `onModelDownload(handler)`, within version 3 and feature-detected (`modelsBridge()` in the web app's `macBridge.ts`). The page never sees a folder or a link; a failure is a code (`MODEL_PACKAGE_CORRUPT`, `MODEL_DISK_FULL`, `MODEL_IN_USE`…).
- **The catalog** (`scripts/models/fetch.mjs`): the bundled `granite-embedding-small-english-r2` and the downloadable `qwen3-embedding-0.6b` (Qwen3-Embedding-0.6B: 1,024 dimensions, 32k tokens, multilingual, Apache-2.0, last-token pooling, `Instruct: …\nQuery:` before a query, about 625 MB as int8), each pinned to one revision of its onnx-community ONNX export, with every file's size and sha256 in `resources/models/<id>/manifest.json`. Only the manifests are committed. `node scripts/models/fetch.mjs --model <id>` downloads a model's files and checks them; `--write-manifest` records a new pin; `--package out.zip --entry out.json` zips the package (`zip.mjs`, stored) and writes its feed entry.

## Releasing

Unbiase Code ships outside the Mac App Store, as a DMG signed with our Developer ID and notarized by Apple. The App Store's sandbox would stop the coding CLIs it runs from reaching their own files and tools.

**Apple silicon only.** Since 2026-12-23 every release is built for arm64 alone (`release.js --arch arm64`, the default), because the local search's embedding runtime, `onnxruntime-node` 1.30.0, has no Intel macOS binary. Intel Macs keep the last universal release, 0.2.x, and it keeps working: `releases.json` records `arch: "arm64"` on every release since (entries without `arch` are universal), the proxy passes it through the feed, and an Intel Mac's app declines an arm64 release instead of downloading it (see Updates, Unsupported). The feed also lists the last universal release, so an Intel Mac on an earlier 0.2.x still updates to it. Two rules keep Intel users whole: never offer them an arm64 update, which the app enforces by itself, and never lock them out with the version gate, which only the manifest's `minimumVersion` does, so it must stay at a version Intel can run (0.2.x) until Intel support is ended on purpose. To end it: raise `minimumVersion` (a run's `minimum_version` input, or `release-notes.json`) to an arm64 release; Intel apps then show Update required with "This update needs a Mac with Apple silicon" and stop running coding agents, while the web app keeps working. To ship a universal release again, pass `--arch universal` to `release.js` and `manifest.js add`, and bring back an embedding runtime with an Intel binary.

1. **Push to development:** every push that touches `desktop-app/` makes the "Desktop app release" workflow release to development. The version counts itself: one patch above development's newest release, or `package.json`'s `version` when development has none or is below it. The build is stamped with it, so it is the app's `CFBundleShortVersionString` and the `GenflowlyDesktop/<version>` in its user agent.
2. **Merge to main:** the same workflow releases to production when the development → main PR merges, counting production's own patches the same way. A run by hand from the Actions tab picks its stage and releases again after a failure.
3. **What's new:** the update toast shows the release's notes after "Unbiase Code <version> is available." They are, first to last:
   - a run by hand's `notes` input (its `minimum_version` likewise wins over everything);
   - the coming version's entry in `release-notes.json`, with `notes` and `minimumVersion` (apps below it must update; left out, the minimum stays as it was). An entry is for a minor or major release: raise `package.json`'s version to it in the same commit. Counting only raises the patch, so an entry for a higher minor or major than the coming version stops the run at its first job (`manifest.js` `unreachedNotes`), and a test checks it against `package.json`;
   - the `Release-note:` lines of the commits to `desktop-app/` since the stage's previous release, at most three, newest first, without issue ids (`manifest.js` `notesFromCommits`; the manifest records each release's commit). Commit subjects are never used: they are written for whoever reads the code;
   - none: the toast then says only "Unbiase Code <version> is available."

   A commit whose change the person updating would notice ends its message with a `Release-note:` line, in the trailers next to `Co-Authored-By`. It is one sentence of plain words about what changed for them: what they can now do, or what works now that didn't. No code names, file names, internal terms or issue ids; under about 120 characters. Tests, CI, refactors and internal fixes get none. For example, `Release-note: The thinking panel names the coding agent instead of an internal folder id.`
4. **A bigger step:** raise `minor` or `major` in `package.json`; the next release takes that version on each stage.

A minimum above the version, or a manifest in the bucket that doesn't parse, stops the run at its first job, on Linux, before a Mac is taken. Otherwise it builds, signs, notarizes and checks the app, keeps the DMG and the ZIP as the run's artifact, and publishes to that stage's desktop releases bucket (`DesktopReleasesBucketName`, an output of the S3 stack):

- `<version>/Unbiase Code-<version>.dmg`, the download (`Unbiase Code Dev-<version>.dmg` on development);
- `<version>/Unbiase Code-<version>.zip`, what the app's updater installs (`Unbiase Code Dev-<version>.zip`);
- `releases.json` at the root, last, with the release first in its list and its `arch` (`scripts/manifest.js`). A failed upload therefore never offers a release.

The proxy reads `releases.json`, and apps below the new version show a toast with the notes; an arm64 release's notes end with "Requires a Mac with Apple silicon.", added once by `manifest.js`. Nothing installs until the person taps Update, and an Intel Mac's app never offers it.

**Model packages** (UA-476): a run of the same workflow from the Actions tab with `model` set publishes an embedding model instead of releasing the app (the `models-publish` job, on Linux). It runs `scripts/models/fetch.mjs --model <id> --package --entry`, which downloads the pinned revision and refuses a file whose size or sha256 differs from the committed manifest, uploads the zip to the stage's bucket under `models/<id>/<version>/package.zip`, and then puts the entry into `releases.json`'s `models` with `scripts/manifest.js add-model` (one entry per model id; publishing again replaces it; the releases are untouched). The package's `version` is the catalog's, raised by hand when the revision or the files change. The proxy's feed passes each entry on with `packageUrl`, a link to its package through the download route, and the Mac app downloads from there.

- **Manifest:** `scripts/package.js` (`packagerOptions`). It sets the bundle ID `com.unbiase.code`, the category Developer Tools, macOS 13 or later, the copyright, and `ITSAppUsesNonExemptEncryption` false (HTTPS only).
- **Entitlements:** `distribution/entitlements.mac.plist`. It has JIT only, under the hardened runtime, and no sandbox.
- **Locally:** `npm run release` (arm64; `-- --arch universal` for the old shape). It signs with the keychain's "Developer ID Application" identity for team FQ229A9NBM, and notarizes with an App Store Connect API key from `APPLE_API_KEY` (the .p8 path), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. It makes the ZIP from the stapled app, then checks the build as Gatekeeper will: the signature, the hardened runtime, `spctl`, the stapled tickets on the app and the DMG, and the app the ZIP unpacks to. It publishes nothing.
- **CI:** the "Desktop app release" workflow above. It signs and notarizes from organization secrets, and writes to the bucket with the target environment's AWS keys.
- **Icon:** `python3 scripts/make_icon.py` remakes `assets/icon.icns` and `assets/icon.png` from the iOS app's icon.

### The native addons and the model

Search (UA-469) brought the app its first native code: the ONNX Runtime addon and sharp, which `@huggingface/transformers` loads in the embed worker. `scripts/package.js` places them:

- **Outside the asar.** Node opens a native addon only from a real file, so `*.node`, `*.dylib` and the folders that hold them (`node_modules/onnxruntime-node/bin`, `node_modules/@img`) are unpacked into `app.asar.unpacked` (`ASAR`). The worker's JavaScript, `dist/search/embedWorker.js`, stays in `app.asar`, so `OnlyLoadAppFromAsar` and the embedded asar integrity still hold; the unpacked files are signed one by one with the hardened runtime, like the rest of the bundle, and `release.js` checks each.
- **Only this platform's.** The runtime's Linux and Windows binaries and its browser build (`onnxruntime-web`, 140 MB, never loaded in Node) are left out (`ignore`). With them, the app would be twice the size.
- **The model as a resource.** `resources/models/granite-embedding-small-english-r2` (fetched by `node scripts/models/fetch.mjs --model granite-embedding-small-english-r2`; only the manifest is committed) goes into `Resources/models`, where `src/main/main.ts` reads it (`BUNDLED_MODELS`). A production build refuses to go without it; a local or development one notes the gap and searches without a model.
- **Each architecture needs its own set.** An architecture's addons in `node_modules` are `onnxruntime-node/bin/napi-v6/darwin/<arch>` and `@img/sharp-darwin-<arch>` with `@img/sharp-libvips-darwin-<arch>`. onnxruntime-node's package carries `darwin/arm64` on any Mac; sharp's platform packages are optional dependencies, and `npm ci` installs this Mac's only. The release runners are Intel, so the workflows add the Apple silicon pair right after `npm ci` (`Install the Apple silicon native addons`): `npm install --no-save --ignore-scripts --force --os=darwin --cpu=arm64 @img/sharp-darwin-arm64@<version> @img/sharp-libvips-darwin-arm64@<version>`, the versions read from `package-lock.json`, which stays untouched like `package.json`; npm refuses a named package for another CPU even under `--os`/`--cpu`, hence `--force`. `checkNativeBinaries` stops an arm64 build before packaging when any of the three is missing, naming them and that command (`addonsInstall('arm64')`). A universal build needs the Intel set beside them: sharp's with the same command for `x64`, and the ONNX Runtime x64 addon from an ONNX Runtime macOS x64 release of the same version, put under `node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/`, since onnxruntime-node 1.30's npm package has no `darwin/x64` folder at all.

## Who the app is

The Mac app decides who the page is and tells it through the bridge (`src/main/identity.ts`, UA-446). Three states:

- **This Mac** (`local`): the first launch, and after a sign-out. Build works on the Mac alone; the web app shows a sign-in for what needs the account.
- **Signed in** (`signedIn`): an account with a working token. The runner connects with it, and the facade forwards the account's calls with it.
- **Offline** (`cached`): the account is remembered but its token couldn't be refreshed because Auth0 or the network is away. Build keeps working; the account's calls answer `OFFLINE`. The next good refresh signs it in again. A refresh Auth0 refuses (`invalid_grant`) signs out instead.

The app keeps the access token in memory with its expiry, the refresh token locked with safeStorage in the `app` namespace of `secrets.json` (`src/runner/secrets.ts` SecretVault, through `src/main/appSecrets.ts`; mode 0600, one file for every secret the app keeps, UA-463), and only the display fields (id, name, email, picture) in `identity.json`, never a token. An account the server no longer knows (404 or 410 with a good token) is marked `detached`; its data on this Mac stays until removed. The menu bar's menu and the app menu show the state (This Mac, the account, the account offline) with Sign In… or Sign Out.

**The bridge, version 3:** `identity()`, `onIdentityChange(handler)` (returns the unsubscribe), `signIn()` and `signOut()`, next to the Settings and update calls, and `chooseFolder()`: the Mac's folder picker for a Code agent's step, answering `{ name, folder }` (the folder kept under a name unique on this Mac, so the runner never asks for it) or null on cancel. The page holds no token: its token getter yields the marker `host-identity`, which the facade replaces with the real token.

**The runner** takes its token from the identity service and connects while there is one; a 401 from our API makes the identity service refresh once. In an unpackaged app under test (CI mode, no Auth0) the stub page's bearer token signs the app in instead, as before, and a navigation to the sign-in origin's `/v2/logout` signs it out.

## Signing in

Sign-in goes through the default browser, because macOS gives passkeys, Touch ID and Face ID only to real browsers; inside the window a passkey prompt would hang. The Mac app owns the flow (`src/main/auth0.ts`): the bundled page has no Auth0 client, and a page on the app scheme has no origin Auth0 would answer.

1. The Mac app makes a PKCE verifier and a state, kept in the main process, and opens Auth0's `/authorize` in the default browser, asking it to return to `http://127.0.0.1:47103/callback` (`SIGN_IN_REDIRECT_URI` in `config.ts`). That address must be in the Auth0 application's Allowed Callback URLs. Each build target signs in with its web app's Auth0 application (`AUTH0_TARGETS`; the local target takes `GENFLOWLY_AUTH0_DOMAIN`, `_CLIENT_ID` and `_AUDIENCE`, else development's), so the account is the same as on the website.
2. The window shows "Finish signing in in your browser" (`src/main/browserSignIn.ts`).
3. After the sign-in, Auth0 sends the browser to the return page, which the Mac app serves on 127.0.0.1 while a sign-in is waiting. It takes only the `state` it opened.
4. The main process exchanges the code at `/oauth/token` with the verifier, tells our API who signed in (`POST /api/v1/onboard`, as the web app does), keeps the tokens and is signed in. Refreshes are `/oauth/token` with the refresh token, which rotates; sign-out revokes it at `/oauth/revoke`.

On the live site (`npm start`, `npm run start:prod`, a build without a web build) the page keeps its own sign-in: the bridge answers `identity()` with `{ mode: 'none' }` and `onIdentityChange` never fires, so the page's AuthContext uses its own Auth0 rather than the host's marker token (which the real API would refuse on every `/onboard`), the app's PKCE sign-in and the remembered account stay out of it, and the menus show the runner's state alone. The web app starts the sign-in itself with the return page as `redirect_uri` (`REACT_APP_DESKTOP_SIGNIN_CALLBACK`, see `genai-react-app/src/utils/desktopApp.ts`); the Mac app opens it in the browser and the window finishes it with the code, as before. The runner connects with the bearer the page sends our API, read from its requests (`TokenCapture`), and lets go of it when the page's session ends; `AppConfig.liveSite` and `captureToken` (`config.ts`) say which mode a build is in.

## Offline-first

Build works on this Mac without an account (the Mac app v4 project, UA-443 to UA-477): the page, the store, the coding runs and the search all live here, and the account is for what the server does. Who the app is (see Who the app is) decides which is which.

- **This Mac** (`local`): the first launch and after a sign-out. Build, its history, projects, the bundled Code agents and the ones made here, coding runs with their records, questions and diffs, local search and the recall tools all work with no network at all. So do instructions and their parts (the Instructions page, UA-544 to UA-550): drafts, commits, history and restore, a part's new version re-rendered into the instructions that follow it, the Usage card, and a Build turn with an instruction picked, whose CLI is handed the rendered text ahead of the context pack. The text is rendered as the proxy renders it, byte for byte (`src/facade/instructionRenderer.ts`, held to the proxy's fixtures by `scripts/refreshRenderFixtures.js`). Sharing, the Library and part search need the account. The page's side calls answer empty, so a turn shows no refusal.
- **Signed in** (`signedIn`): the same, plus the account: the Build store syncs to it (`src/sync/`), and Chat, Memory, connectors, attachments and sharing go to the server. On the Instructions page the lists, new drafts, sharing and the Library are the server's; a call naming an instruction or a part this Mac holds is answered from the store, which syncs it. A Build turn with an instruction the store lacks fetches that version from the server and keeps it.
- **Offline, remembered** (`cached`): the account's token couldn't be refreshed. Build keeps working on the account's partition; what needs the server answers `503 OFFLINE`, naming the feature; the sync waits and probes every 30 s.

**Where the data lives**, in the app's user data folder (`~/Library/Application Support/<name>`, or `--user-data-dir`):

| Path | What |
| --- | --- |
| `agent-data/index.sqlite` | The Build store next to the agent data index: conversations and messages, projects, coding jobs with their events, diffs and questions, coding preferences, local MCP servers, Code agents with drafts and versions, instructions and parts with their drafts, versions, the followers of each part and each instruction's use in chats, and the sync cursors (`src/store/`). Every row is partitioned: `local` is This Mac's, an account's rows carry its id. Mode 0600. |
| `secrets.json` | The vault (safeStorage): the account's refresh token and the local MCP servers' secrets. Mode 0600, never a plain value. |
| `identity.json` | The remembered account's display fields (id, name, email, picture); never a token. |
| `models/` | Downloaded embedding models, one folder per model id; the bundled one is in the app's resources. |
| `workspaces.json`, `runner.json`, `current-job.json`, `mcp-reported.json` | The folders by name, the runner's id, the job a crash may have cut off, the local servers whose tools were reported. |
| `logs/runner.log` (a `--user-data-dir` profile) or `~/Library/Logs/<name>/runner.log` | One line per facade call and runner event; never a token, a prompt or a body. |

**What needs sign-in:** any step of an agent that isn't a Coding agent step (an LLM, memory, tools, human-check or flow step) runs on the server, so such an agent is refused here, from the editor and from the composer, with `LOGIN_REQUIRED` and the page's "Sign in to use agents with LLM steps."; a connector through our server (`connectors`); attachments; and every page that is the server's. The route table (`src/facade/routes.ts`) is the one list.

**What syncs:** projects, conversations and their messages, pins, local Code agents, coding job records with their events and diffs, parts and instructions, and the tombstones of what was deleted. Parts go first, then instructions, then Code agents, each kind alone while any of it is pending, so the ids the server gives (`PRT-`, `INS-`) are in place before anything naming them is pushed. A Library part pulled for an instruction is read-only (role VIEW) and never pushed; an instruction that names a part the server doesn't have waits (`SYNC_UNKNOWN_PART`) and goes after the next pull; a delete the server refuses (someone else's item, or a part someone else's instruction places) brings the item back here. After a sync the server's version numbers are the truth: commits made offline go up as one version, and the history kept here above it is dropped.

**Connectors, Mac-run servers and coding preferences** (UA-573) sync too, after the rest of each push: remote connectors (an MCP server's address, headers and approved tools, or an OpenAPI spec's operations), Mac-run servers (how to start one and its secrets' names), coding preferences, and `macKeys`, which Mac-run servers this Mac holds every secret of. The server may name a connector otherwise (another tool has its name, or a spec's id is its url's slug): the reply's `connectorIds` renames it here, the preferences with it. A pull carries them as one snapshot whenever its hash isn't the one this Mac sent (`settingsHash`): last writer wins, and a row missing from it was removed, unless it is pending here, the server refused it (it stays on this Mac), or it is a bundled agent's preference (this Mac's alone). After a push, each key of a pushed connector the cloud lacks is sealed here with the cloud's sealing key and sent to `/api/v1/tool-credentials`; this Mac keeps its copy, and never sends a key in a push. Only the synced account's partition sends keys, so nothing kept apart with Not now leaves. A connector removed elsewhere takes this Mac's copy of its key with it (never a built-in tool's, nor one another connector here uses), a removed Mac-run server its secrets. The run dialog, Test and a secret's dialog read the Mac-run servers from the Build store in every mode.

**Attaching and resetting the local partition** (Settings › Mac app › Account): the first sign-in on a Mac with Build data of its own offers to attach it, with the counts (conversations, agents, instructions, parts, runs and connectors); Keep apart leaves it This Mac's, and the Account page's On this Mac card offers Attach later. Attached rows move to the account's partition and sync; This Mac's own partition is then empty. An account's data on this Mac is removed from the Accounts card (Remove…), which signs that account out first when it is the current one; the agent data folder's imports and notes stay. There is no button for This Mac's own rows: to start over without an account, quit the app and delete `agent-data/index.sqlite` from the profile (the agent data index goes with it and is rebuilt by the next import), or use a fresh `--user-data-dir`.

**Tests:** `test/e2e/offline.spec.ts` runs the real Mac web build with Chromium offline and the API origin a closed port (Build as This Mac, a fake-CLI turn within the stream contract, the thinking panel, a relaunch, a job a kill cut off, the LLM-step refusal, a question answered from the dock and one withdrawn by Stop, an instruction with a part picked with Use in a new chat whose rendered text the CLI is handed, found again after a relaunch with the chat on its Usage card, and back online only the update feed goes out); `test/e2e/signedInSync.spec.ts` signs in against the fake server with the fake sync server mounted (attach, push, pull, a title conflict, offline and back, and a connector and a Mac-run server made as This Mac going up with Sync, the key sealed, the Connectors page then showing Synced with cloud and Connected on this Mac, and a connector removed on the website going with its key); `test/e2e/instructionsSync.spec.ts` does the same for instructions and parts with two profiles (attach with the counts shown, push, edits on both sides converging, a delete each way, a website edit pulled, the `SYNC_UNKNOWN_PART` wait); `test/e2e/instructions.spec.ts` checks each CLI is handed the instruction ahead of the context pack. `test/security/instructions.test.ts` is the Instructions page's delta on the security review (probe 10): no instruction text in the facade's log, no token in a sync body, a renderer that evaluates nothing, and the page's policy, the scheme guard and the public routes unchanged. Both need a Mac web build (`E2E_WEB_BUILD`, else `../genai-react-app/build-mac`; `CI=true npm run build:mac:development` makes one) and skip without it, saying so. They run hidden, like every test (see Running the tests hidden).

### Live checks

The release's live pass, hidden, on an unpackaged app with the real CLIs (Codex and Claude Code signed in on this Mac, their use approved) and our API unreachable. The Mac keeps its network, because the CLIs need their vendors; only our origin is away, which `GENFLOWLY_API_ORIGIN` does in an unpackaged app (a packaged app ignores it; for one, block the target's API host instead):

```
E2E_OFFLINE_LIVE=1 npx playwright test test/e2e/offlineLive.spec.ts
```

The spec (`test/e2e/offlineLive.spec.ts`) launches the app as `npm start` would, with `GENFLOWLY_HIDDEN=1 GENFLOWLY_WEB_BUILD_DIR=<build-mac> GENFLOWLY_API_ORIGIN=http://127.0.0.1:1 GENFLOWLY_USER_DATA_DIR=<fresh>`, and in a scratch git folder: a real Codex run from Build (one short prompt), the thinking panel live and the diff in the record; the same with Claude Code; a local Code agent made on the Agents page (Codex, Read only, a review prompt, the workspace from Choose folder, which `GENFLOWLY_TEST_FOLDER` answers) and run; Settings › Mac app › Search showing the model loaded and the chunks indexed after the runs; and a run at Read only told to use `search_memory`, with the call in the panel. It prints the timings against the budgets (the page interactive under 1.5 s, the facade's p95 under 20 ms from `runner.log`, the first stream frame under 500 ms) and keeps its pictures in `/Users/nk/workplace/offline-screenshots/40-*.png`.

The Instructions page has a live pass of its own, the same way (`E2E_INSTRUCTIONS_LIVE=1 npx playwright test test/e2e/instructionsLive.spec.ts`, pictures to `E2E_INSTRUCTIONS_SHOTS`): as This Mac, an instruction with a part that says to begin the reply with `MARKER-UA-547`, picked with Use in a new chat, then one read-only run with Codex (`gpt-5.6-sol low`) and one with Claude Code (`haiku`), each reply checked for the marker, and the Usage card listing both chats. The signed-in half (sign in to the dev account, attach, see the rows on the dev API and the website, sign out) needs the system browser, so it is done by hand, visibly, and never on a Mac someone is working at.

## Tests

**Unit tests** (`src/**/*.test.ts`, `test/**/*.test.ts`) never start Electron. Code takes the Electron pieces it needs as parameters, so tests pass fakes.

**End-to-end tests** (`test/e2e/`) start the real app with Playwright, in one of two modes:

- **CI mode** (default, and what CI runs). The window shows the fake server's stub page (`test/fake-server/`), and coding CLIs are replaced by the fake CLI (`test/fake-cli/`). No sign-in and no network. The offline and sync suites (see Offline-first) show the real Mac web build from the app scheme instead, with the facade answering it.
- **Live mode** (`npm run e2e:live`). The window shows http://localhost:3500 against the local stack, signed in. Run it before merging.

To make the live-mode profile, run `npm run e2e:profile`, sign in with the dev test account, and quit. The profile is kept in `~/Library/Application Support/Unbiase Code E2E`.

### Running the tests hidden

Every test run of the app on this Mac is hidden (UA-466): nothing of it is seen on the screen. `GENFLOWLY_HIDDEN=1` in the environment, or `--hidden` on the command line (either works in a packaged app too), puts the app in hidden mode (`src/main/hidden.ts`, `Presence`):

- every window, the main one and the run, secret and Update required dialogs alike, is made with `show: false` and `skipTaskbar`, and is never shown, focused, raised or kept on top; the sign-in's waiting and failed pages load in that hidden window;
- the Dock icon is hidden at launch and the menu bar item is never made; `activate` opens no window;
- the native folder picker and the one error box never open (the picker answers null, the box is a log line), and the page is refused the `notifications` permission;
- the windows keep painting (`paintWhenInitiallyHidden`, `backgroundThrottling: false`), so `webContents.capturePage` still has a picture. The e2e probe (`__unbiaseRunner`) has `hidden`, `windowVisible()` and `screenshot(path)`, which saves the main window's page as a PNG; `screenshot(app, file)` in `test/e2e/app.ts` calls it.

The harness sets the switch by default: `launchApp` (`test/e2e/app.ts`), `playwright.config.ts` and `scripts/devApp.js` (so `npm start` too). A person who wants to watch sets `GENFLOWLY_VISIBLE=1`, which the three honour; `test/e2e/hidden.spec.ts` asserts the window is hidden and that a screenshot lands, and is skipped in a visible run. A packaged app for a smoke test is opened with `open -g -j <app> --args --hidden ...`, so it starts in the background with no window either.

### Test doubles

- **Fake server** (`test/fake-server/fakeServer.ts`): every request is recorded for assertions. It serves the stub page and the update feed (`publishRelease`), can refuse the runner's calls as too old (`requireUpdate`), and can fail the nth call with a status, drop a connection, or delay.
- **Fake CLI** (`test/fake-cli/fake-cli.js`): replays a fixture of JSON Lines steps (print, write a file, start a child, sleep, exit). Fixtures live in `test/fake-cli/fixtures/<agent>/<scenario>.jsonl`, recorded from the real CLIs.
- **Outside links**: `recordExternalOpens` in `test/e2e/app.ts` replaces `shell.openExternal` in the app's main process, so tests see links instead of opening a browser.

Switches that work only in an unpackaged app:

- `GENFLOWLY_API_ORIGIN` tells the runner where the web app calls our API, when the local web app runs with `REACT_APP_BACKEND_URL` pointing at the backend directly (for example `http://localhost:8083`) instead of through `:3500`.
- `GENFLOWLY_WEB_BUILD_DIR` serves a web build from the app scheme instead of showing `:3500`, so the packaged app's behaviour is tried without packaging: `GENFLOWLY_WEB_BUILD_DIR=../genai-react-app/build npm start` (with `GENFLOWLY_API_ORIGIN` when the local stack isn't behind `:3500`).

- `GENFLOWLY_TEST_START_URL` points the window at a test page, and allows only its origin.
- `GENFLOWLY_USER_DATA_DIR` gives the run its own profile.
- `GENFLOWLY_TEST_UPDATER=fake` replaces Squirrel with a fake (`src/main/fakeAutoUpdater.ts`) that "downloads" after short waits and records `quitAndInstall` instead of quitting; `fake-fail` makes its download fail.
- `GENFLOWLY_TEST_UPDATE_DELAY_MS` reads the update feed this long after launch instead of 30 s.
- `GENFLOWLY_TEST_UPDATE_RECHECK_MS` is how long the runner waits, while the server refuses this version, before it tries again, instead of an hour.

## Layout

```
src/main/      the main process: window, the app scheme, security, identity, user agent, runner id, menus
src/facade/    the API facade: the route table, forwarding, local answers
test/e2e/      Playwright tests and helpers (webBuild.ts: the runs on the real Mac web build)
test/fake-server/, test/fake-cli/   the test doubles
scripts/       packaging
assets/        the app icon (made from the web app's logo)
```
