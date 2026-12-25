# Admin Panel

Internal admin tool for genai-proxy-server. Among other pages it manages the
**platform keys** PAYGO customers run on (System API keys › LLM and ›
Embeddings: any number of keys per vendor, each with a tier, an optional model
lock, rotation and retirement, stored KMS-encrypted in the `SystemApiKeys`
DynamoDB table and shown only by their last four characters) and the **system
instructions** (Instructions page).

## Auth architecture

The admin panel shares the Auth0 **tenant** (`auth.genflowly.com`) with
genai-react-app but has its **own Auth0 application** (its own clientId). This
gives single sign-on with separated accounts:

- **One identity, one session.** Logging in to either app creates a session at
  `auth.genflowly.com`. Opening the other app silently completes login for the
  same email — no second credential prompt.
- **Separate accounts per app.** Customer profiles are keyed by
  `(sub, client)` in DynamoDB, where `client` is `ADMIN_PANEL` here and
  `REACT_APP` for the web app. The same person therefore has two independent
  customer accounts (different customerIds, API keys, conversations).
- **The token decides which account you are.** Every access token carries an
  `azp` claim — the clientId of the Auth0 application it was issued to. The
  backend maps `azp` to `REACT_APP` / `ADMIN_PANEL` (via the
  `AUTH0_REACT_APP_CLIENT_IDS` / `AUTH0_ADMIN_PANEL_CLIENT_IDS` env vars) and
  resolves the customer account by the exact `(sub, client)` key. An
  admin-panel token can never act on the web-app account or vice versa. If the
  `azp` is not in either list, the backend falls back to sub-only resolution,
  preferring the `REACT_APP` profile.
- **Onboarding.** On first login the panel calls `POST /onboard-customer` with
  `client: 'ADMIN_PANEL'` (see `src/services/onboardService.ts`). The server
  binds `sub` to the JWT and takes the app from the token's `azp` alone (the
  body's `client` and `email` are ignored), and creates the admin-panel account.
- **Domain restriction.** Enforced at two layers. At **login**, an Auth0
  post-login Action (`auth0/post-login-action.js`) denies admin-panel logins
  unless the email is on the allowed domain **and verified** — verification is
  what stops a database-connection signup from claiming a fake on-domain
  address. On the **backend**, admin-panel onboarding is rejected (403) unless
  the email is on the domain configured by `ADMIN_EMAIL_DOMAIN` (default
  `genflowly.com`), and the same domain check runs on every `/api/v1/admin/*`
  request by the admin guard.
- **Admin allowlist.** Domain membership alone does not grant admin rights.
  The server additionally requires the profile email (or customerId) to be on
  an env-var allowlist — either list grants access. The profile email is the
  one Auth0's `/userinfo` returns for the signed-in token, kept only when Auth0
  marks it verified; the email the panel sends at onboarding is ignored:

  ```
  ADMIN_EMAILS=alice@genflowly.com,bob@genflowly.com
  ADMIN_CUSTOMER_IDS=CUXXXXXXXXXXXX
  ```

Request flow:

```
Auth0 SPA login (admin-panel clientId)
        │  post-login Action: deny unless verified @genflowly.com
        │  access token: sub = user identity, azp = admin-panel clientId
        ▼
genai-proxy-server auth ("auth0" JWT verify: issuer + audience)
        │  azp → ADMIN_PANEL  (AUTH0_ADMIN_PANEL_CLIENT_IDS)
        ▼
CustomerProfile lookup by (sub, "ADMIN_PANEL") → admin customerId
        │
        ▼
/api/v1/admin/* : AdminGuard, before the request body is read
  = Origin in ADMIN_PANEL_ORIGINS, azp in AUTH0_ADMIN_PANEL_CLIENT_IDS,
    profile email on ADMIN_EMAIL_DOMAIN + on ADMIN_EMAILS allowlist,
    at most 60 requests a minute per admin (burst 10, then 429 + Retry-After)
```

Every refusal is a JSON body with a message `code` (`NOT_SIGNED_IN`,
`ADMIN_ORIGIN_NOT_ALLOWED`, `ADMIN_CLIENT_NOT_ALLOWED`, `CUSTOMER_PROFILE_NOT_FOUND`,
`ADMIN_ACCESS_REQUIRED`, `ADMIN_RATE_LIMITED`), and every response carries an
`X-Request-Id` header the panel can show next to an error.

## Setup

### 1. Create the Auth0 application

In the Auth0 dashboard (same tenant as the react app), create a new
**Single Page Application** for the admin panel:

- Allowed Callback URLs / Logout URLs / Web Origins: wherever the panel is
  served (e.g. `http://localhost:4000`, the dev server's fixed port).
- No client secret is used anywhere — SPAs are public clients.
- Do **not** reuse the react-app clientId: the whole account separation hinges
  on the two apps having distinct clientIds (distinct `azp` values).

### 2. Install the post-login Action (domain restriction)

In the Auth0 dashboard: **Actions → Library → Create Action** — name it
"Restrict admin panel to genflowly.com", trigger **Login / Post Login**, and
paste [`auth0/post-login-action.js`](auth0/post-login-action.js). In the
editor's **Secrets** panel (🔑) add:

| Key | Value |
|---|---|
| `ADMIN_CLIENT_IDS` | comma-separated admin-panel clientIds, e.g. `<dev-id>,<prod-id>` |
| `ADMIN_EMAIL_DOMAIN` | `genflowly.com` |

**Deploy**, then drag the action into the Login flow (**Actions → Flows →
Login**). Re-deploying an action already in the flow updates it in place.

Caveats: only the applications in `ADMIN_CLIENT_IDS` are affected (react-app
logins are untouched, SSO preserved); if that secret is unset the action
no-ops for every application (fails open), so verify it saved. The backend
re-enforces the same domain plus the `ADMIN_EMAILS` allowlist, so the Action
is the front door, not the only lock.

### 3. Configure this frontend

```bash
cp .env.example .env.local
```

```
VITE_AUTH0_DOMAIN=auth.genflowly.com
VITE_AUTH0_CLIENT_ID=<admin-panel Auth0 clientId>   # NOT the react-app one
VITE_AUTH0_AUDIENCE=https://api-development.genflowly.com
VITE_BACKEND_URL=http://127.0.0.1:8080
VITE_ENV_LABEL=Local   # optional: the stage shown in the navbar pill
```

The deploy workflows set `VITE_ENV_LABEL` per stage (`Development`, `Production`).

### 4. Configure the backend

Set both mapping vars **together** (in `genai-proxy-server/.env` for local
docker-compose; as GitHub secrets `AUTH0_REACT_APP_CLIENT_IDS` /
`AUTH0_ADMIN_PANEL_CLIENT_IDS` for deploys — the pipelines forward them):

```
AUTH0_REACT_APP_CLIENT_IDS=<react-app Auth0 clientId(s), comma-separated>
AUTH0_ADMIN_PANEL_CLIENT_IDS=<admin-panel Auth0 clientId(s), comma-separated>
ADMIN_EMAIL_DOMAIN=genflowly.com   # optional, this is the default
ADMIN_EMAILS=...                   # allowlist, see above
ADMIN_PANEL_ORIGINS=http://localhost:4000   # origins whose pages may call /api/v1/admin
```

`ADMIN_PANEL_ORIGINS` is not a secret: the deployed values live in
`genai-proxy-server/fly.toml` (`https://admin-development.genflowly.com`) and
`fly.production.toml` (`https://admin.genflowly.com`). The backend refuses a
browser call to `/api/v1/admin/*` from any other origin, and refuses every one
when the variable is empty, so a local panel on http://localhost:4000 needs it
set on the local proxy.

Restart the server with recreated containers so the env is re-read:

```bash
docker compose up -d --force-recreate app
```

While the vars are unset (or while both apps still share a clientId), all
tokens fall back to sub-only resolution and resolve to the `REACT_APP`
profile — the panel will then operate on the web-app account, so complete this
step before relying on account separation.

### 5. First login

Log out and back in after switching clientIds so a token issued to the new
application (with the new `azp`) replaces any cached one. On first login the
panel onboards the `ADMIN_PANEL` account automatically; the account must then
be on the admin allowlist for `/api/v1/admin/*` to respond.

## Backend endpoints used

All JWT-only (Auth0) and restricted to admins:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/admin/system-api-keys?kind=LLM\|EMBEDDING` | A kind's keys by vendor, with 30-day and month-to-date usage (never key material) |
| `POST` | `/api/v1/admin/system-api-keys` | Validate a key with its vendor, then store it encrypted |
| `PATCH` | `/api/v1/admin/system-api-keys/{keyId}` | Label, tier, lock, or ACTIVE / STANDBY |
| `POST` | `/api/v1/admin/system-api-keys/{keyId}/validate\|rotate\|retire` | Check again, replace with a grace period, retire |
| `GET` | `/api/v1/admin/system-api-keys/{keyId}/usage?days=` | A key's usage per day and per model |
| `GET` | `/api/v1/providers` | The provider catalog an LLM key's model lock is picked from |
| `GET` | `/api/v1/admin/customers/lookup?q=` | Customers by exact email, username or customer id, with class, tier and FREE usage |
| `PATCH` | `/api/v1/admin/customers?customerId=` | A customer's class (BYOK / PAYGO) and tier (FREE / PAID) |
| `GET` `PUT` | `/api/v1/admin/paygo-limits` | The FREE caps |
| `GET` | `/api/v1/admin/customers/usage?customerId=&from=&to=` | A customer's usage between two UTC dates (at most 90 days) |
| `GET` | `/api/v1/admin/customers/usage.csv?customerId=&from=&to=` | The same window as CSV, downloaded through the Bearer header |

## Run

```bash
npm install
cp .env.example .env.local   # fill in Auth0 + backend URL
npm start                    # http://localhost:4000 (strictPort: fails instead of moving)
```

`npm run build` type-checks and produces a production bundle in `dist/`.

## Tests

```bash
npm test             # Vitest + Testing Library on jsdom, once
npm run test:watch   # re-runs on change
```

`src/test/setup.ts` mocks `@auth0/auth0-react` (signed in as `admin@genflowly.com`
by default; `src/test/auth0Mock.ts` changes that) and stubs what jsdom lacks.
Tests stub `fetch` with `src/test/fetchMock.ts`. The deploy workflows run
`npm test` before every build. Node 22 or later.

## End-to-end test on the local stack

A live run against the dev data, signed in for real, with nothing deployed.
The admin Auth0 application only accepts the deployed callbacks, so the run
borrows the web app's sign-in: the panel is served on the web app's origin
(`http://localhost:3000`) with the web app's client id, and a private proxy
treats that client id as the admin panel. Never set these values on a
deployed proxy or panel.

| Piece | Port | Setup |
|---|---|---|
| Admin proxy | 8090 | `./gradlew installDist`, then `build/install/genai-proxy-server/bin/genai-proxy-server -port=8090` with the dev env plus `AUTH0_ADMIN_PANEL_CLIENT_IDS=<web app client id>`, `ADMIN_PANEL_ORIGINS=http://localhost:3000`, `ADMIN_EMAILS=<the test account's email>` |
| Customer proxy | 8091 | The same build with the normal client-id mapping, for chat turns as a customer |
| Retrieval server | 5090 | The `retrieval-server` image, `127.0.0.1:5090→5001`, `~/.aws` mounted read-only |
| Admin panel | 3000 | `.env.e2e.local` (ignored by git): the web app's `VITE_AUTH0_CLIENT_ID`, `VITE_AUTH0_SCOPE=openid profile email offline_access`, `VITE_AUTH0_REFRESH_TOKENS=true`, `VITE_BACKEND_URL=http://localhost:8090`, `VITE_ENV_LABEL=Local E2E`; run `npx vite --mode e2e --port 3000` |

Sign in to the web app on `localhost:3000` once; the panel then finds the
same Auth0 session in that origin's storage. Chat turns as the customer go to
`:8091/api/v1/generate-text-stream` with `testRun: true` and an `agentId`.

Rules for a run:

* Use data the run creates and deletes (a test agent, a test instruction).
  Never save shared settings from a test: the vendor allowlist, default
  actions, System agents and rate cards serve every customer.
* Restore anything of the test account's you change, in the same run: its
  class and tier, and the FREE caps.
* Only fake API keys go into key forms. Checks that need a working platform
  key are run by a person who adds one.

What a run covers, page by page:

| Page | Checks |
|---|---|
| Guard | No token → 401; another origin → 403; a burst past 10 → 429 with `Retry-After`; an audit row per change; a repeated list → 304 |
| LLM and Embeddings keys | Keys by vendor with usage; Validate again; a fake key refused with the request id and no row |
| Customers | Lookup by id, email and username; class change with the typed confirm; FREE caps saved and restored |
| FREE cap | Caps at 1 request a day, two chat turns as a PAYGO FREE customer: 200, then 429 `LIMIT_REACHED` with `resetsAt` and `Retry-After`; the page shows "At the cap" |
| No platform key | A keyless turn with no pool key → 503 `NO_PLATFORM_KEY`, nothing saved |
| Customer usage | Tiles, by day, by vendor and model; the CSV's totals match the JSON |
| Agents, Instructions, Default actions, Overview, Reports, Maintenance | Create, rename and delete a test agent; an instruction v1 → v2 and delete; every page in light, dark and phone width |
| Agent editor | On a test agent of the admin account (never a System agent): an edit saves to the draft, Commit with a message, History shows it, Restore and Discard, Try it runs the draft and the run is kept; helper picker, For each's list and Route values listed |
