# genai-react-app, admin-panel and the component library: contract for the web clients

Read the root `AGENTS.md` first. This file covers the web app (`genai-react-app/`, CRA, also the
Mac app's UI through `build:mac:*`), the admin panel (`admin-panel/`, Vite) and
`@genflowly/component-library` (its own repository, installed from GitHub Packages; the
markdown renderers live there). Any script that runs on these origins can read what the page
can read, so tokens never sit in browser storage, PHI stays in memory or the tab's
sessionStorage, and model output never renders raw.

## Rules

- Auth0: no `cacheLocation="localstorage"` (semgrep `auth0-token-in-localstorage`); use
  `cacheLocation="memory"` with `useRefreshTokensFallback`, as the target for both
  `genai-react-app/src/App.tsx` and `admin-panel/src/main.tsx`.
- Storage that outlives the tab (localStorage, IndexedDB, Cache Storage, cookies) holds ids and
  UI preferences only. Memories, instructions, system prompts, the profile, conversation history
  and drafts live in memory or in the tab's sessionStorage through `contentStorage()`
  (`utils/contentStorage.ts`; `createCustomerCache` uses it). Semgrep `web-phi-in-localstorage`
  flags PHI-named keys (`customerKey(..., StorageSuffix.x)`, literal names) written anywhere
  else. Sign-out clears everything (`context/AuthContext.tsx`).
- Markdown: every surface renders through the component library's `TextContainer` /
  `ReaderFriendlyTextContainer`, whose `MARKDOWN_COMPONENTS` (`TextContainerCore.tsx`) never load
  images (`MarkdownImage` renders a link) and open links with `noopener noreferrer`
  (`MarkdownLink`). A bare `<ReactMarkdown>` without `components=` is blocked (semgrep
  `react-markdown-default-components`); never add `rehype-raw`; no new `dangerouslySetInnerHTML`.
- Response headers come from `public/_headers` (Cloudflare Pages): a strict CSP
  (`script-src 'self'`, `connect-src` allowlist, `frame-ancestors 'none'`), HSTS,
  `Referrer-Policy`, `Permissions-Policy`. CSP changes need a security review.
- No production source maps on the public origin.
- Config comes from `.env.*` / `VITE_*` / `REACT_APP_*` variables: public values only (client
  ids, API origins). Anything secret belongs to the server.
- Server errors are message codes: show them with `serverMessageText` (`src/utils/serverMessage.ts`)
  and add the text under `serverMessages` in `src/i18n/locales/en/translation.json`.
- Layout follows the library's 12-column `Grid`/`GridCol` and container queries.

## Commands

```sh
# genai-react-app
npm ci
npm test                         # react-scripts test --watchAll=false
CI=true npm run build            # also lints; the 8 MiB precache limit applies
npm run test:diff                # coverage of the changed lines (the commit hook runs it)
# admin-panel
npm ci && npm test && npm run build     # vitest; tsc --noEmit && vite build
```

A component-library fix lands in that repository (main auto-publishes; never bump its version by
hand), then `component-library-bump.yml` brings it here.
