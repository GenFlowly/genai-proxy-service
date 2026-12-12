# Unbiase AI for Mac

The Mac app: our web app in a window, plus a runner that runs coding agent steps (Claude Code, Codex, OpenCode) on this Mac. The design is on the Linear initiative [Electron App Meta Harness](https://linear.app/unbiaseai/initiative/electron-app-meta-harness-fc1065be803c/overview).

The window shows the live web app, unchanged. The page gets no access to the Mac: no Node, no preload, context isolation and the sandbox on. Everything Mac-specific lives in the main process.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Builds and opens the app on http://localhost:3000. |
| `npm test` | Unit tests (Jest). `npm run test:coverage` adds coverage, with the thresholds in `jest.config.js`. |
| `npm run lint` | ESLint. |
| `npm run typecheck` | TypeScript, including the tests. |
| `npm run e2e` | End-to-end tests in CI mode (Playwright for Electron). |
| `npm run e2e:live` | End-to-end tests in live mode. |
| `npm run e2e:profile` | Opens the app with the live-mode profile, to sign in once. |
| `npm run package` | An unsigned app in `out/development/` that shows https://development.genflowly.com. |
| `npm run package:release` | The same for https://genflowly.com, in `out/production/`. |

## Tests

**Unit tests** (`src/**/*.test.ts`, `test/**/*.test.ts`) never start Electron. Code takes the Electron pieces it needs as parameters, so tests pass fakes.

**End-to-end tests** (`test/e2e/`) start the real app with Playwright, in one of two modes:

- **CI mode** (default, and what CI runs). The window shows the fake server's stub page (`test/fake-server/`), and coding CLIs are replaced by the fake CLI (`test/fake-cli/`). No sign-in and no network.
- **Live mode** (`npm run e2e:live`). The window shows http://localhost:3000 against the local stack, signed in. Run it before merging.

To make the live-mode profile, run `npm run e2e:profile`, sign in with the dev test account, and quit. The profile is kept in `~/Library/Application Support/Unbiase AI E2E`.

### Test doubles

- **Fake server** (`test/fake-server/fakeServer.ts`): every request is recorded for assertions. It serves the stub page, and can fail the nth call with a status, drop a connection, or delay.
- **Fake CLI** (`test/fake-cli/fake-cli.js`): replays a fixture of JSON Lines steps (print, write a file, start a child, sleep, exit). Fixtures live in `test/fake-cli/fixtures/<agent>/<scenario>.jsonl`, recorded from the real CLIs.
- **Outside links**: `recordExternalOpens` in `test/e2e/app.ts` replaces `shell.openExternal` in the app's main process, so tests see links instead of opening a browser.

Test-only switches work only in an unpackaged app:

- `GENFLOWLY_TEST_START_URL` points the window at a test page, and allows only its origin.
- `GENFLOWLY_USER_DATA_DIR` gives the run its own profile.

## Layout

```
src/main/      the main process: window, security, user agent, runner id, menus
test/e2e/      Playwright tests and helpers
test/fake-server/, test/fake-cli/   the test doubles
scripts/       packaging
assets/        the app icon (made from the web app's logo)
```
