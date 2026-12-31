# Application website - https://genflowly.com


## Section 1: Structure 
### 1. genai-proxy-server
Kotlin app that acts as the core API backend. Hosted on **Fly.io** (`genai-proxy-server-<stage>`).
### 2. genai-proxy-server-cdk
AWS CDK code that manages the persistent data and security infrastructure in AWS (DynamoDB tables, KMS encryption keys, and programmatic IAM access users for GitHub Actions and Fly.io).
### 3. genai-react-app
React Front end that lets you interact with the application. Hosted on **Cloudflare Pages** (`genflowly-react-app` project).
### 4. retrieval-server (Sidecar)
Python AI/ML service running Uvicorn that handles vector embeddings and retrieval. Hosted as a private internal service on **Fly.io** (`genai-retrieval-server-<stage>`).
### 5. encoding-server
Python AWS Lambdas that keep the cloud's search index: the words in Postgres, the vectors in each customer's vector database.
### 6. encoding-server-cdk
CDK code that creates infrastructure for `encoding-server` in AWS for `development` and `production` stages.
### 7. encoding-library
Common abstractions related to embeddings in Python.
### 8. admin-panel
Vite/React admin panel. Hosted on **Cloudflare Pages** (`genflowly-admin-panel` project).
### 9. cloudflare/router-worker
The Cloudflare Worker attached to each public domain. Routes `/api/*` to the backend and everything else to the Cloudflare Pages site. One shared source serves all four routers (react app + admin panel, dev + prod) via per-environment vars.

### Python version
The repository's Python is the series in the root `.python-version` (3.12). The index Lambdas, the support Lambda and the engine's image and the workflows run it (`python-version-file: .python-version`); the Mac's engine still runs 3.11. `python3 tools/ci/check-python-version.py .` fails on a pin that names another version, and its `PENDING` lists the ones that have yet to move.

## Section 2: How to setup and deploy

### 1. AWS Setup (Database, KMS & IAM Layer)
1. Create an AWS account.
2. Go to IAM and create a temporary administrative User or set up your local AWS profile credentials (`aws configure --profile production`).
3. Go to `genai-proxy-server-cdk` and install dependencies: `npm install`.
4. **Bootstrap AWS CDK v2** (Required once per AWS account/region):
   ```bash
   AWS_PROFILE=production STAGE=development npx aws-cdk@latest bootstrap aws://<YOUR_AWS_ACCOUNT_ID>/us-east-1
   ```
5. Deploy the CDK stacks to provision DynamoDB, KMS, and IAM Users:
   ```bash
   AWS_PROFILE=production STAGE=development npx aws-cdk@latest deploy --all
   ```
6. After `BootstrapStack` deploys, note down the printed `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` outputs. These are the deployment user credentials required for your GitHub Actions secrets.
7. Similarly, repeat steps 4-5 for `encoding-server-cdk` if deploying lambda infrastructure.

### 2. Fly.io Setup (Compute & Apps)
1. Install Fly.io CLI and authenticate:
   ```bash
   brew install flyctl
   flyctl auth login
   ```
2. Create the application containers for your stage (e.g., `development`):
   ```bash
   flyctl apps create genai-proxy-server-development
   flyctl apps create genai-retrieval-server-development
   ```
3. Allocate dedicated public IP addresses for the proxy server:
   ```bash
   flyctl ips allocate-v4 -a genai-proxy-server-development
   flyctl ips allocate-v6 -a genai-proxy-server-development
   ```
4. Check your assigned IP addresses at any time:
   ```bash
   flyctl ips list -a genai-proxy-server-development
   ```
5. Register your subdomain for SSL/TLS certificate creation in Fly.io:
   ```bash
   flyctl certs add api-development.genflowly.com -a genai-proxy-server-development
   ```

### 3. Cloudflare Setup (DNS & WAF)
1. In your Cloudflare Dashboard, select your domain (`genflowly.com`).
2. **Remove legacy records**: If you have any old CNAME records for `api-development` pointing to AWS ECS or load balancers, delete them.
3. **Add Fly.io DNS Records**:
   - Create an **A Record**: Name = `api-development`, Target = `your-fly-ipv4-address`, **Proxied = ON** (Orange Cloud ☁️).
   - Create an **AAAA Record**: Name = `api-development`, Target = `your-fly-ipv6-address`, **Proxied = ON** (Orange Cloud ☁️).
4. **⚠️ Critical SSL Setting**: Navigate to **SSL/TLS > Overview** in Cloudflare and set the encryption mode to **Full (Strict)** or **Full**. *(If left on "Flexible", Cloudflare and Fly.io will enter an infinite redirect loop).*
5. Check certificate validation progress in Fly.io:
   ```bash
   flyctl certs check api-development.genflowly.com -a genai-proxy-server-development
   ```

### 4. Cloudflare Pages Setup (Frontend)
1. Create an API token at dash.cloudflare.com → My Profile → API Tokens with two permissions: **Account → Cloudflare Pages → Edit** and **Account → Workers Scripts → Edit** (`CLOUDFLARE_API_TOKEN`). Copy your **Account ID** from the dashboard sidebar (`CLOUDFLARE_ACCOUNT_ID`).
2. Create the Pages projects. Pin wrangler to v3 — in v4 the `pages` commands deploy to Workers instead of classic Pages:
   ```bash
   npm ci --prefix tools/ci/npm/pages
   tools/ci/npm/pages/node_modules/.bin/wrangler pages project create genflowly-react-app --production-branch=main
   tools/ci/npm/pages/node_modules/.bin/wrangler pages project create genflowly-admin-panel --production-branch=main
   ```
3. CI builds the apps in GitHub Actions (env vars baked in at build time) and uploads with the same `wrangler pages deploy`. `--branch=main` becomes the production deployment (`<project>.pages.dev`); `--branch=development` gets the stable dev alias (`development.<project>.pages.dev`).
4. The public domains are served by the router workers in `cloudflare/router-worker/`, deployed by `dev-workers-deploy.yml` / `prod-workers-deploy.yml`. The workers' domain/route attachments are managed in the Cloudflare dashboard and are not touched by deploys.

### 5. Auth0 Setup (Authentication)
1. Create an Auth0 account and set up a Single Page Application (SPA).
2. Set Allowed Callback, Logout, Web Origins, and CORS URLs to your stage frontend URLs (e.g., `https://development.genflowly.com`).
3. Create an API identifier matching your backend endpoint (e.g., `https://api-development.genflowly.com`).
4. **Authorize Client Access**: In your Auth0 Dashboard > **Applications > APIs** > select your API > click **Machine to Machine Applications** (or **Application Access** tab) > find your SPA Application and toggle it **Authorized (ON)**.
5. **Enable Refresh Tokens**: In your API Settings tab, scroll down to **Access Settings** and check **Allow Offline Access** (required for `offline_access` scope). Without this, no refresh token is issued and users are logged out as soon as the access token expires.
6. **Configure Session Persistence** (users stay logged in for 30 days when idle, indefinitely while active). In **Applications** > your SPA Application > **Settings**:
   1. **Refresh Token Rotation**: enable rotation and set **Rotation Overlap Period** to `30` seconds. The overlap prevents a network retry or multi-tab race (which reuses a just-rotated token) from being flagged as token theft, which would revoke the whole session.
   2. **Refresh Token Expiration** — order matters, since the Idle lifetime must be less than the Maximum:
      1. First, disable **Maximum Refresh Token Lifetime** (allowed once rotation is enabled — Auth0 requires SPAs to have rotation or expiration, but not both). If your plan does not allow disabling it, set it to `31557600` (1 year).
      2. Then set **Idle Refresh Token Lifetime** to `2592000` (30 days).
   3. With rotation enabled, every silent token refresh issues a new refresh token and resets the idle clock — so active users are never logged out, and idle users keep their session for 30 days.
   4. Repeat for both the development and production SPA Applications (and **Allow Offline Access** on both APIs).

   Note: Access Token lifetime (API > **Token Expiration**) and **ID Token Expiration** (Application Settings) only control how often the SDK performs a silent refresh; they do not affect how long users stay logged in.
7. Note down the API Audience, Client ID, and Domain for GitHub Actions secrets.


### 6. Github Actions CI/CD Setup
Go to your GitHub Repository > **Settings** > **Secrets and variables** > **Actions** and add the following repository secrets:
1. `FLY_API_TOKEN`: Generated via `flyctl tokens create deploy -x 999999h`
2. `AWS_ACCESS_KEY_ID`: From `BootstrapStack` output (for CDK CI/CD deployments)
3. `AWS_SECRET_ACCESS_KEY`: From `BootstrapStack` output
4. `AWS_REGION`: e.g., `us-east-1`
5. `AUTH0_API_AUDIENCE`
6. `AUTH0_SPA_CLIENT_ID`
7. `AUTH0_SPA_DOMAIN`
8. `CLOUDFLARE_API_TOKEN`
9. `CLOUDFLARE_ACCOUNT_ID`
10. `ZILLIZ_ENDPOINT`
11. `ZILLIZ_TOKEN`

When you push to the `development` branch, GitHub Actions will automatically (each workflow is path-filtered, so only the services that changed deploy):
- Deploy any DynamoDB/KMS schema updates via AWS CDK.
- Fetch runtime AWS credentials from `FlyioIamStack` and inject them securely as Fly.io secrets into both `genai-proxy-server-<stage>` and `genai-retrieval-server-<stage>`.
- Build and deploy both backend applications to Fly.io!
- Build and deploy the react app and admin panel to Cloudflare Pages, and redeploy the router workers when `cloudflare/router-worker/` changes.

### 7. Milvus Setup
1. Create a Zilliz Cloud account and get your endpoint and API token (`ZILLIZ_ENDPOINT`, `ZILLIZ_TOKEN`).


### 8. API Gateway & Custom Domain Setup (AWS to Cloudflare)
*Note: You will be creating two separate CNAME records in Cloudflare during this process. The first is a validation record to prove domain ownership to AWS (must be DNS Only / Gray Cloud). The second is the permanent routing record for live traffic (should be Proxied / Orange Cloud).*

To connect your AWS API Gateway URLs to your custom domain DNS in Cloudflare, follow these steps:

1. **Request an SSL Certificate in AWS (ACM):**
   - Go to AWS Certificate Manager (ACM) in your deployment region.
   - Click "Request a certificate", select "Public certificate", and enter your subdomain (e.g., `api-encode.genflowly.com`).
   - Select "DNS validation" and confirm.
   - Copy the CNAME name and CNAME value provided by ACM.

2. **Record 1: Validate Certificate in Cloudflare (Ownership Proof):**
   - Go to Cloudflare DNS settings for your domain.
   - Add a new **CNAME record** using the details copied from ACM:
     - **Name:** The CNAME Name provided by ACM (e.g., `_xxxxxxxxxxxxxxxxxxxx.api-encode`).
     - **Target:** The CNAME Value provided by ACM (e.g., `_xxxxxxxxxxxxxxxxxxxx.xxxxxxxxxx.acm-validations.aws.`).
   - **Crucial Setting - DNS Only (Gray Cloud):** You MUST set the Proxy status to **DNS only** (Gray Cloud). If Proxied, Cloudflare will hide the validation string and AWS will fail to verify ownership.
   - Wait a few minutes until the certificate status in ACM changes to "Issued".

3. **Create Custom Domain in API Gateway (TLS & Security Policies):**
   - Go to the API Gateway console in AWS.
   - Navigate to **Custom domain names** and click **Create**.
   - Enter your domain name (e.g., `api-encode.genflowly.com`).
   - Select **Regional** for the endpoint type (HTTP APIs only support Regional endpoints).
   - **Certificate:** Choose the ACM certificate you just validated.
   - **Security Policy:** Select **TLS_1_2** (this is the recommended minimum for modern security and supports both TLS 1.2 and TLS 1.3). HTTP APIs strictly require this minimum policy.
   - **Mutual TLS (mTLS) Authentication (Optional):** If your architecture demands that the client strictly authenticates itself via a certificate (e.g., service-to-service communication), you can enable mTLS here. You will need to provide an S3 URI pointing to your Truststore `.pem` file containing your trusted root Certificate Authorities. *Note: If enabling mTLS, Cloudflare proxying may interfere unless properly configured to pass client certificates, so you may need to set Cloudflare to DNS Only (Gray Cloud).*
   - Click Create.

4. **Configure API Mappings:**
   - In the Custom domain details, go to the **API mappings** tab.
   - Click **Configure API mappings** -> **Add new mapping**.
   - Select your deployed HTTP API (e.g., `encoding-service-development-apigw`) and the corresponding Stage.
   - Click Save.

5. **Record 2: Route Cloudflare DNS to API Gateway (Live Traffic):**
   - On the Custom Domain details page in AWS, copy the **API Gateway domain name** (looks like `d-xxxxxxxxxx.execute-api.<region>.amazonaws.com`).
   - Go back to Cloudflare DNS settings.
   - Add a new **CNAME record** for your actual API traffic:
     - **Name:** `api-encode` (or your chosen subdomain)
     - **Target:** The copied API Gateway domain name.
   - **Crucial Setting - Proxied (Orange Cloud ☁️):** Set the Proxy status to **Proxied**. This routes live traffic through Cloudflare first, granting you DDoS protection and WAF capabilities before hitting AWS. 
   - *(Note: Ensure your overall SSL/TLS encryption mode in Cloudflare is set to **Full (Strict)** so the connection between Cloudflare and AWS is encrypted!)*


### 9. Observability Setup (Grafana Cloud)

All backends emit metrics and structured JSON logs (conventions: `genai-proxy-server/development.md` → "Observability"; per-service guides in `genai-engine/development.md` and `encoding-server/development.md`). Two datasources in Grafana Cloud cover everything:

- **Fly Prometheus** — proxy + retrieval-server. Fly's org Prometheus scrapes each app's private `/metrics` endpoint (the `[metrics]` block in their `fly.toml`s); nothing is exposed publicly.
- **CloudWatch** — the index Lambdas. What they count are plain JSON log lines, which the dashboards add up with Logs Insights; AWS's own metrics (`AWS/Lambda`, `AWS/SQS`) cost nothing to write. There are no custom metrics and no CloudWatch alarms, because AWS bills both.

**1. Create the Grafana Cloud stack** (free tier) at grafana.com — you get `https://<name>.grafana.net`. Dashboards, datasources and alert rules all live there.

*Zero-setup sanity check:* log into **fly-metrics.net** with your Fly account — Fly's hosted Grafana already shows the app metrics before any of the steps below.

**2. Fly Prometheus datasource** (proxy + retrieval-server metrics):
```bash
fly orgs list                              # note your org slug
fly tokens create readonly --org <slug>    # read-only token for the datasource
```
In Grafana: **Connections → Data sources → Add → Prometheus**
- URL: `https://api.fly.io/prometheus/<org-slug>/`
- HTTP header `Authorization`: `FlyV1 <token>` for `fm...` tokens (the readonly kind), or `Bearer <token>` for a personal `fly auth token`
- Save & test, then in Explore query `llm_cost_usd_total` or `vector_retrieval_total` — series from `service="genai-proxy-server"` and `service="retrieval-server"` should appear.

**3. CloudWatch datasource** (lambda metrics + Logs Insights):

Use **Grafana Assume Role** auth — an ExternalId-gated cross-account role, no static keys. (Never create an IAM user with access keys for this: a long-lived key can read CloudWatch *Logs*, which contain customer data, and never expires if leaked.)

In Grafana, **Add data source → CloudWatch** → Authentication Provider: **Grafana Assume Role** — it displays your stack's **ExternalId**. Then create the role (per AWS account — repeat in dev and prod):
```bash
cat > /tmp/grafana-trust.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"AWS": "arn:aws:iam::008923505280:root"},
    "Action": "sts:AssumeRole",
    "Condition": {"StringEquals": {"sts:ExternalId": "<YOUR_GRAFANA_EXTERNAL_ID>"}}
  }]
}
EOF
aws iam create-role --role-name GrafanaCloudWatchReadOnly \
  --assume-role-policy-document file:///tmp/grafana-trust.json
aws iam attach-role-policy --role-name GrafanaCloudWatchReadOnly \
  --policy-arn arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess
```
(`008923505280` is Grafana Labs' AWS account — confirm it matches the ARN shown in the datasource UI. The ExternalId condition stops any other Grafana customer from assuming your role.)

Back in the datasource config:
- **Assume Role ARN**: `arn:aws:iam::<account-id>:role/GrafanaCloudWatchReadOnly`
- Default region: `us-east-1`
- **Namespaces of Custom Metrics**: leave empty, we write none.
- **Query Result Timeout**: `5m` — applies to CloudWatch Logs Insights queries only (Grafana polls until the async query completes). Our log groups are small, so queries finish in seconds; a short cap makes stuck queries fail fast. Raise it if a legitimate query ever hits the limit.
- **Application Signals trace link**: leave blank/disabled — we don't run X-Ray/Application Signals; cross-service correlation is done via the `request_id` log field instead.
- Test in Explore: `AWS/Lambda` Errors or Duration, or `AWS/SQS` queue depth. For what the lambdas count: Logs Insights over an index lambda's log group, `filter metric = "index_worker_runs_total"`.

Add one CloudWatch datasource per AWS account (dev `571600870493`, prod `189979486945`), each pointing at that account's role ARN. Revoke access at any time by deleting the role.

**4. Alerting**: the alert rules are deployed from the repository, but they reach nobody until you add a contact point in Grafana: `observability/grafana/README.md` → "Alerts" has the steps.

Both datasources are read-only: the Fly token can't deploy, and the AWS side uses short-lived STS credentials via the assume-role trust (no static secret exists). Request-id correlation: every log line in every service carries a `request_id` field propagated from the proxy's `X-Request-Id` — search it in Logs Insights (lambdas) or Fly logs to trace one user request end-to-end.

**5. Dashboards as code**: the JSONs in `observability/grafana/` are the source of truth — never edit a dashboard only in the Grafana UI (export any UI change back into the repo). CI deploys them automatically: `dev-grafana-dashboards.yml` upserts the `*-development.json` dashboards on pushes to `development`, `prod-grafana-dashboards.yml` upserts `*-production.json` on merges to `main` (each into a `GenFlowly (<stage>)` folder, matched by the dashboard `uid` — every JSON must have one, by convention its filename). Setup: create a Grafana **service account** (role Editor) with a token, and add `GRAFANA_URL` (`https://<name>.grafana.net`) and `GRAFANA_SA_TOKEN` to both the `development` and `production` GitHub environments.

### 10. RAG Setup (the search database)
The search and the recalled memories read an index in the stage's own Supabase project. Until these steps are done, everything
else works and the search says that it isn't available. What the steps set up: `encoding-server/postgres/README.md`.

There are two lists: one for [development](#rag-setup-development) and one for [production](#rag-setup-production). Do each once, from its
first step to its last. It takes about 15 minutes. You may stop halfway and go on later at the same step. Only do steps
7 to 9 in one go.

You need: the stage's Supabase project, its AWS account, and GitHub. If something looks different from what is written
here, look under [If a step fails](#if-a-step-fails).

#### RAG setup: development

Every command and name in this list is for development.

**1. Open a terminal in the repository, get its newest version, and go to the script's folder.**

```sh
git pull
cd encoding-server/postgres
```

**2. Copy the address of the development database.** In Supabase, open the **development** project. Click **Connect** at the
top, choose **Transaction pooler**, and copy the address.

✅ It starts with `postgresql://postgres.` and has `.pooler.supabase.com` in it. Leave `[YOUR-PASSWORD]` as it is.

**3. Run the script.** Paste the address when it asks, and press Return.

```sh
python3 make_setup.py development
```

✅ It says `Done`, and the ID of the Supabase project the files are for.

**4. Copy the SQL.**

```sh
pbcopy < "$TMPDIR/rag-setup-development/supabase.sql"
```

✅ It prints nothing.

**5. Run the SQL in the development project.** Look at the address in the browser: it must have the project ID that step 3
showed. Open **SQL Editor**, paste, and click **Run**. If Supabase warns about the query, confirm it.

✅ The result is one row: `done`.

**6. Turn on "Enforce SSL".** In the same project, open **Database**, then **Settings**, and find **SSL Configuration**.
Turn on **Enforce SSL on incoming connections**.

✅ The switch stays on.

**7. Store the password in AWS**, signed in to the **development** account. Not sure which account that is? Do it
[in the browser](#step-7-in-the-browser-development) instead.

```sh
aws ssm put-parameter --region us-east-1 --name /encoding-service/development/index-postgres --type SecureString --tier Standard --key-id alias/gen-ai-proxy-service-development-vendor-api-key-encryption-key --overwrite --value "file://$TMPDIR/rag-setup-development/aws.json"
```

✅ It prints `"Tier": "Standard"` and a `"Version"`. If it says `AccessDenied`, do it
[in the browser](#step-7-in-the-browser-development).

**8. Add the GitHub secret.** Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-development/github-dsn.txt"
```

In GitHub, open the repository's **Settings**, then **Environments**, then **development**. Under **Environment secrets**,
click **Add environment secret**. The name is `RAG_POSTGRES_DSN`. Paste the value and save.

✅ `RAG_POSTGRES_DSN` is in the list.

**9. Run the first workflow.** In GitHub, open **Actions** and choose **Development Encoding Server** on the left. Click
**Run workflow**, choose the branch `development`, and click the green button.

✅ The run is green, and its page has no warning "No search on …".

**10. Run the second workflow** in the same way: **Development Proxy Server**, on the branch `development`.

✅ The run is green, and its page has no warning "No search on …".

**11. Delete the files.**

```sh
rm -r "$TMPDIR/rag-setup-development"; pbcopy < /dev/null
```

✅ It prints nothing.

**12. Try it.** Wait ten minutes. Save something new in the development app, and search for a word of it.

✅ The search finds it.

##### Step 7 in the browser: development

1. Copy the value:

   ```sh
   pbcopy < "$TMPDIR/rag-setup-development/aws.json"
   ```
2. In the AWS console of the **development** account, choose the region **N. Virginia (us-east-1)**, open **Systems Manager**,
   then **Parameter Store**, and click **Create parameter**. If the parameter exists already, click it and then **Edit**.
3. Name: `/encoding-service/development/index-postgres`
4. Tier: **Standard**. Type: **SecureString**.
5. KMS key source: **My current account**. KMS key ID: `alias/gen-ai-proxy-service-development-vendor-api-key-encryption-key`
6. Paste the value and save.

✅ The parameter is in the list, with the type `SecureString`.

#### RAG setup: production

Every command and name in this list is for production.

**1. Open a terminal in the repository, get its newest version, and go to the script's folder.**

```sh
git pull
cd encoding-server/postgres
```

**2. Copy the address of the production database.** In Supabase, open the **production** project. Click **Connect** at the
top, choose **Transaction pooler**, and copy the address.

✅ It starts with `postgresql://postgres.` and has `.pooler.supabase.com` in it. Leave `[YOUR-PASSWORD]` as it is.

**3. Run the script.** Paste the address when it asks, and press Return.

```sh
python3 make_setup.py production
```

✅ It says `Done`, and the ID of the Supabase project the files are for.

**4. Copy the SQL.**

```sh
pbcopy < "$TMPDIR/rag-setup-production/supabase.sql"
```

✅ It prints nothing.

**5. Run the SQL in the production project.** Look at the address in the browser: it must have the project ID that step 3
showed. Open **SQL Editor**, paste, and click **Run**. If Supabase warns about the query, confirm it.

✅ The result is one row: `done`.

**6. Turn on "Enforce SSL".** In the same project, open **Database**, then **Settings**, and find **SSL Configuration**.
Turn on **Enforce SSL on incoming connections**.

✅ The switch stays on.

**7. Store the password in AWS**, signed in to the **production** account. Not sure which account that is? Do it
[in the browser](#step-7-in-the-browser-production) instead.

```sh
aws ssm put-parameter --region us-east-1 --name /encoding-service/production/index-postgres --type SecureString --tier Standard --key-id alias/gen-ai-proxy-service-production-vendor-api-key-encryption-key --overwrite --value "file://$TMPDIR/rag-setup-production/aws.json"
```

✅ It prints `"Tier": "Standard"` and a `"Version"`. If it says `AccessDenied`, do it
[in the browser](#step-7-in-the-browser-production).

**8. Add the GitHub secret.** Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-production/github-dsn.txt"
```

In GitHub, open the repository's **Settings**, then **Environments**, then **production**. Under **Environment secrets**,
click **Add environment secret**. The name is `RAG_POSTGRES_DSN`. Paste the value and save.

✅ `RAG_POSTGRES_DSN` is in the list.

**9. Run the first workflow.** In GitHub, open **Actions** and choose **Production Encoding Server** on the left. Click
**Run workflow**, choose the branch `main`, and click the green button.

✅ The run is green, and its page has no warning "No search on …".

**10. Run the second workflow** in the same way: **Production Proxy Server**, on the branch `main`.

✅ The run is green, and its page has no warning "No search on …".

**11. Delete the files.**

```sh
rm -r "$TMPDIR/rag-setup-production"; pbcopy < /dev/null
```

✅ It prints nothing.

**12. Try it.** Wait ten minutes. Save something new in the production app, and search for a word of it.

✅ The search finds it.

##### Step 7 in the browser: production

1. Copy the value:

   ```sh
   pbcopy < "$TMPDIR/rag-setup-production/aws.json"
   ```
2. In the AWS console of the **production** account, choose the region **N. Virginia (us-east-1)**, open **Systems Manager**,
   then **Parameter Store**, and click **Create parameter**. If the parameter exists already, click it and then **Edit**.
3. Name: `/encoding-service/production/index-postgres`
4. Tier: **Standard**. Type: **SecureString**.
5. KMS key source: **My current account**. KMS key ID: `alias/gen-ai-proxy-service-production-vendor-api-key-encryption-key`
6. Paste the value and save.

✅ The parameter is in the list, with the type `SecureString`.

#### If a step fails

You can do every step again. Nothing is lost by it.

| Step | What you see | What to do |
| -- | -- | -- |
| 3 | "That is not the address of the transaction pooler" | Copy it again as in step 2. If you only see one with `db.` in it, switch to the shared pooler there (the switch may be called **Use IPv4 connection**). |
| 3 | "does not vouch for" | Supabase has a new certificate. Do what the message says. |
| 3 | "The files of an earlier start are still there" | If you did step 5 with them, go on after it. If not, delete them with the line it shows, and start again. |
| 5 | You ran it in the other stage's project | Run the right stage's SQL there (its list, steps 4 and 5). It replaces the passwords, and there is nothing else to undo. Then do step 5 in the right project. |
| 5 | An error in red | Nothing was stored in AWS or GitHub yet. Do steps 4 and 5 again. If the error stays, stop and pass it on. |
| 7 | `AccessDenied` | Do it in the browser: [development](#step-7-in-the-browser-development), [production](#step-7-in-the-browser-production). |
| 7 | `NotFoundException` or `InvalidKeyId` | You are signed in to the other stage's AWS account. |
| 7 | `Unable to load paramfile` | The files are gone. Start again at step 3, and do every step again. |
| 9 | Red, with `postgres_failed_…` or `postgres_unavailable` | The password in AWS and the one in Supabase differ, or the SQL did not run. Do steps 4, 5, 7 and 9 again. |
| 9 | The warning "No search on …" | AWS has no parameter with that name. Do steps 7 and 9 again. |
| 10 | The warning "No search on …" | The GitHub secret `RAG_POSTGRES_DSN` or `SUPABASE_CA_CERT` is not in the stage's environment. Do steps 8 and 10 again. `SUPABASE_CA_CERT` is the text of `encoding-server/postgres/supabase-ca.crt`. |
| 12 | The search isn't available | Wait ten more minutes. Then see [Is it on?](encoding-server/postgres/README.md#is-it-on) |

#### A new password

Do steps 1 to 5 and 7 to 11 again. The passwords of both users change. Until steps 9 and 10 are through, searches fail,
and what is saved meanwhile is found later.

## Section 3: Deploying to Production

When you are ready to launch to Production, you must bootstrap and pre-provision the environment just like you did for Development, but using production parameters.

### 1. Bootstrap & Pre-provision AWS CDK for Production
If you are running this from AWS CloudShell (where you are already authenticated), you can dynamically fetch your account details to bootstrap the environment:
1. Fetch your Account ID and Region in CloudShell:
   ```bash
   export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
   export AWS_REGION=$AWS_REGION
   ```
2. Run the AWS CDK Bootstrap command for the production environment:
   ```bash
   STAGE=production npx aws-cdk@latest bootstrap aws://$AWS_ACCOUNT_ID/$AWS_REGION
   ```

### 2. Pre-provision Fly.io Apps
Create the empty shells for your production compute instances:
```bash
flyctl apps create genai-proxy-server-production
flyctl apps create genai-retrieval-server-production

flyctl ips allocate-v4 -a genai-proxy-server-production
flyctl ips allocate-v6 -a genai-proxy-server-production

flyctl certs add api.genflowly.com -a genai-proxy-server-production
```

### 3. Update Cloudflare DNS & Auth0
1. **Cloudflare**: Add your Fly.io IPv4 and IPv6 addresses as **Proxied** A and AAAA records for `api` (`api.genflowly.com`). Ensure SSL is set to **Full (Strict)**.
2. **Auth0**: Ensure your Auth0 Application allows `https://genflowly.com` and `https://www.genflowly.com` as Allowed Callback, Logout, and Web Origins URLs. The Production API Audience must be `https://api.genflowly.com`.

### 4. Set GitHub Production Environment Secrets
Go to your GitHub Repository > **Settings** > **Environments** > **production** (or global repository secrets) and ensure all secrets are updated for production:
- `AUTH0_SPA_CLIENT_ID` (Production Client ID)
- `AUTH0_API_AUDIENCE` (`https://api.genflowly.com`)
- `AWS_ACCESS_KEY_ID` & `AWS_SECRET_ACCESS_KEY` (Production AWS User)

(`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` are repository-level secrets shared by both environments — the same Cloudflare account hosts dev and prod.)

### 5. Set up the search database
Do the list [RAG setup: production](#rag-setup-production). Its steps 9 and 10 are done by the merge of the next step.

### 6. Trigger CI/CD
Open a Pull Request against the `main` branch. When it merges, the per-service production workflows automatically deploy whichever services changed: `prod-proxy-server.yml` / `prod-encoding-server.yml` sync AWS CDK infrastructure and push the backend containers to Fly.io, and `prod-react-app-deploy.yml` / `prod-admin-panel-deploy.yml` build and upload the frontends to Cloudflare Pages. The router workers deploy via `prod-workers-deploy.yml` (manual dispatch).


## Gotchas 
1. Deleting DDB Cloudformation stack doesn't delete the tables created.



## Cloudflare Router Workers

The workers that front the public domains live in `cloudflare/router-worker/` — one shared source (`src/worker.js`) plus per-app configs (`react-app.toml`, `admin-panel.toml`) whose `[env.development]` / `[env.production]` sections set the backend and Pages hostnames and pin the live worker names (`development`, `production`, `admin-panel-development`, `admin-panel-production`). Deployed by `dev-workers-deploy.yml` (on push) and `prod-workers-deploy.yml` (manual dispatch) — never edit worker code in the Cloudflare dashboard.



## Scheduled / cron jobs

Recurring background work runs in two places. There are no GitHub Actions crons, no Fly/Cloudflare scheduled triggers, and no Python schedulers.

### In-proxy coroutine loops — `genai-proxy-server` (Ktor on Fly), started in `Application.kt`

The proxy has no EventBridge scheduling (it runs on Fly, not Lambda), so its recurring jobs are supervised coroutine loops on `AppScope` — each runs once at startup, then on a fixed interval (`launch { while (true) { refresh(); delay(interval) } }`).

| Service | Cadence | Purpose |
| --- | --- | --- |
| `ModelCatalogService.startDailyRefresh` | startup + every 24 h | Refresh the `AIModelCatalog` table (per-model token limits + pricing) from the vendors' model APIs. |
| `EmbeddingModelCatalogService.startWeeklyRefresh` | startup + every 7 d | Re-probe every customer's embedding key so the model picker stays accurate and a vendor deprecating an in-use model is caught. Lease-guarded (`CustomerEmbeddingModels` sentinel row) so only one instance sweeps and no more than ~weekly. |

Both loops swallow per-cycle errors (log and retry next interval) and cancel together on shutdown via the `ApplicationStopping` hook. Because they live in-process, multi-instance jobs need a guard (e.g. the sweep's DDB lease); a job that must run exactly once is a reason to add a lease, not to assume a single machine.

### AWS EventBridge rules — `encoding-server-cdk/lib/index-lambda-stack.ts`

They run the search index's Lambdas (`encoding-server/README.md`).

| Lambda | Cadence | Purpose |
| --- | --- | --- |
| `index-sweep` | every 30 min | Send batch jobs to the vendors; send failed events again. |
| `index-poll` | every 10 min | Store the results of the batch jobs. |
| `index-embed` | every 5 min | Make the vectors that a save could not make at once. |
| `index-heartbeat` | daily | Read one row of each customer's vector database, so that Zilliz does not suspend it. |

> Not schedules: `MemoryExtractionService`'s `delay(...)` is a per-conversation debounce (event-driven flush), not a recurring job.

## License

This repository is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). If you run a modified version as a network service, you must offer its source code to the users of that service.
