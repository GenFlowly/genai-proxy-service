# Set up the search database

There are two lists: one for [development](#development) and one for [production](#production). Do each once, from its
first step to its last. It takes about 15 minutes. You may stop halfway and go on later at the same step. Only do steps
7 to 10 in one go.

You need: the stage's Supabase project, its AWS account, and GitHub. If something looks different from what is written
here, look under [If a step fails](#if-a-step-fails).

## Development

Every command and name in this list is for development.

**1. Open a terminal in the repository, get its newest version, and go to this folder.**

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

**8. Add the first GitHub secret.** Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-development/github-dsn.txt"
```

In GitHub, open the repository's **Settings**, then **Environments**, then **development**. Under **Environment secrets**,
click **Add environment secret**. The name is `RAG_POSTGRES_DSN`. Paste the value and save.

✅ `RAG_POSTGRES_DSN` is in the list.

**9. Add the second GitHub secret** in the same place. Its name is `RAG_POSTGRES_SSL_ROOT_CERT`. Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-development/github-ca.txt"
```

✅ `RAG_POSTGRES_SSL_ROOT_CERT` is in the list.

**10. Run the first workflow.** In GitHub, open **Actions** and choose **Development Encoding Server** on the left. Click
**Run workflow**, choose the branch `development`, and click the green button.

✅ The run is green, and its page has no warning "No search on …".

**11. Run the second workflow** in the same way: **Development Proxy Server**, on the branch `development`.

✅ The run is green, and its page has no warning "No search on …".

**12. Delete the files.**

```sh
rm -r "$TMPDIR/rag-setup-development"; pbcopy < /dev/null
```

✅ It prints nothing.

**13. Try it.** Wait ten minutes. Save something new in the development app, and search for a word of it.

✅ The search finds it.

### Step 7 in the browser: development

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

## Production

Every command and name in this list is for production.

**1. Open a terminal in the repository, get its newest version, and go to this folder.**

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

**8. Add the first GitHub secret.** Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-production/github-dsn.txt"
```

In GitHub, open the repository's **Settings**, then **Environments**, then **production**. Under **Environment secrets**,
click **Add environment secret**. The name is `RAG_POSTGRES_DSN`. Paste the value and save.

✅ `RAG_POSTGRES_DSN` is in the list.

**9. Add the second GitHub secret** in the same place. Its name is `RAG_POSTGRES_SSL_ROOT_CERT`. Copy its value:

```sh
pbcopy < "$TMPDIR/rag-setup-production/github-ca.txt"
```

✅ `RAG_POSTGRES_SSL_ROOT_CERT` is in the list.

**10. Run the first workflow.** In GitHub, open **Actions** and choose **Production Encoding Server** on the left. Click
**Run workflow**, choose the branch `main`, and click the green button.

✅ The run is green, and its page has no warning "No search on …".

**11. Run the second workflow** in the same way: **Production Proxy Server**, on the branch `main`.

✅ The run is green, and its page has no warning "No search on …".

**12. Delete the files.**

```sh
rm -r "$TMPDIR/rag-setup-production"; pbcopy < /dev/null
```

✅ It prints nothing.

**13. Try it.** Wait ten minutes. Save something new in the production app, and search for a word of it.

✅ The search finds it.

### Step 7 in the browser: production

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

## If a step fails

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
| 10 | Red, with `postgres_failed_…` or `postgres_unavailable` | The password in AWS and the one in Supabase differ, or the SQL did not run. Do steps 4, 5, 7 and 10 again. |
| 10 | The warning "No search on …" | AWS has no parameter with that name. Do steps 7 and 10 again. |
| 11 | The warning "No search on …" | A GitHub secret is missing, or it is not in the stage's environment. Do steps 8, 9 and 11 again. |
| 13 | The search isn't available | Wait ten more minutes. Then see [Is it on?](#is-it-on) |

## A new password

Do steps 1 to 5 and 7 to 12 again. The passwords of both users change. Until steps 10 and 11 are through, searches fail,
and what is saved meanwhile is found later.

## What this is

- **The database.** The words of what people save are in the schema `rag` of the stage's own Supabase project. Every deploy
  makes the tables that are missing. Each stage has its own project, never the other's.
- **The two users.** If the search's password leaks, nobody can change or delete anything with it.

  | User | Who signs in as it | May |
  | -- | -- | -- |
  | `rag_writer` | the Lambdas | everything in `rag`: it owns the tables |
  | `rag_reader` | the engine's search | read |

- **The SQL** makes the two users, the schema and the extension `pg_trgm`. It holds the passwords only as SCRAM hashes, so
  Supabase's SQL history has no password.
- **The project's own database password** is not needed. Don't reset it for this: the engine's durable runs sign in with
  it, and would stop.
- **The certificate.** `supabase-ca.crt` is Supabase's public one, and no secret. With it the Lambdas and the engine check
  that they talk to Supabase. The script checks that it is still the right one.
- **"Enforce SSL"** refuses connections without encryption, from everything that uses the project, and cuts the open ones once.
- **The parameter** is encrypted with the stage's own KMS key, and only the index's Lambdas may read it. A standard parameter
  costs nothing. CloudFormation can't make an encrypted one, which is why step 7 is yours.
- **The Data API.** Never add `rag` to the project's exposed schemas: no app reads these tables directly.

## Until it is set up

Everything deploys, and people go on saving and chatting:

- A search answers at once that it isn't available, the tools say so too, and chats go on without recalled memories.
- The runs of both workflows have the warning "No search on <stage>".
- What is saved waits and is tried again once the database answers (`development.md`, "Failed events come back"): the first
  time after six hours. So what was saved shortly before the set-up is found some hours after it, and what is saved from
  then on within seconds. What was saved more than 14 days before is not in the index until it is saved again.
- Between steps 7 and 10 the scheduled Lambdas find no tables yet, and their runs fail. That ends with step 10.

## Is it on?

The engine's log (`flyctl logs --app genai-retrieval-server-<stage>`) has `rag_ready` when it searches the index, and
`rag_not_ready` with a code when something is in the way: `index_of_another_stage` until a scheduled Lambda has signed in,
or for the address of the wrong stage. When the database is away, searches fail until it is back.

## When the first deploy of `IndexDataStack` fails

CloudFormation takes back what it made, except the table: that is kept on purpose, with deletion protection. The
next deploy then says that `encoding-service-<stage>-embedding-queue` already exists. After a first deploy the
table is empty; look, and only then delete it, wait a minute (a queue's name is taken that long too), and deploy again:

```sh
aws dynamodb scan --table-name encoding-service-<stage>-embedding-queue --select COUNT --max-items 1
aws dynamodb update-table --table-name encoding-service-<stage>-embedding-queue --no-deletion-protection-enabled
aws dynamodb delete-table --table-name encoding-service-<stage>-embedding-queue
```

Never do this later: the table then holds what waits for its vectors and how far each
account's deletion has come.
