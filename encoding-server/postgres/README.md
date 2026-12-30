# The text index's Postgres

The words of the unified index are in the schema `rag` of the stage's Supabase project. The Lambdas
make the tables themselves; the roles, the schema and the secrets are the owner's to make, once per
stage. Until they are, the stage has no search and embeds nothing ([below](#until-it-is-set-up)).

| Role | Who signs in as it | May |
| -- | -- | -- |
| `rag_owner` | `handlers/index_schema_lambda.py`, on every deploy | owns the tables |
| `rag_writer` | the indexer, the sweeper, the poller | read, insert and delete chunks |
| `rag_reader` | the engine's search | read chunks |

## Once per stage, by hand

It needs the AWS CLI (`brew install awscli`) and `python3`. Do the development stage first. Its AWS account is not
production's: set `AWS_PROFILE` to the stage's profile, and look at `aws sts get-caller-identity` before step 4.
Stay in one terminal window, in this folder (`encoding-server/postgres`): the steps share the variables of step 3.

1. **The roles, the schema, the extension.** Open the stage's Supabase project, SQL editor, paste `setup.sql`
   (`pbcopy < setup.sql`) and run it. It may be run again.
2. **The CA.** Download the project's certificate (Database settings, SSL configuration) into this folder as `ca.crt`; it
   is no secret, but don't commit it. Also turn on
   "Enforce SSL on incoming connections" there. That cuts the connections open at that moment and refuses
   clients without TLS from then on, so check first that everything else that uses this project connects
   with TLS, and choose a quiet time.
3. **The passwords.** Fill in the first three lines. The stage is `development` or `production`. The project ref is the 20 letters in the dashboard's address, and the
   pooler's host is under "Connect" at the top of the project's page (`aws-….pooler.supabase.com`, without the port):

   ```sh
   STAGE=development
   PROJECT=the-project-ref
   POOLER=the-poolers-host
   umask 077
   DIR=$(python3 make_credentials.py --project "$PROJECT" --pooler "$POOLER" --ca ca.crt) && ls "$DIR"
   pbcopy < "$DIR/passwords.sql"
   ```

   Paste that into the SQL editor and run it. It sets the three passwords by their hashes, so the editor's history
   holds no password, and none is on the screen. They are in the files of `$DIR`, a new folder that only you can read
   and that step 8 deletes. Each run makes new passwords for all three: after another one, do steps 4, 5 and 7 again.

   Nothing here asks for the database password of the project itself. **Don't reset that one for this**: the engine's
   durable runs sign in with it (the GitHub secret `SUPABASE_URL`), and would stop until that secret has the new
   password and the stage's proxy workflow has run.
4. **The owner's secret.** The deploy made two secrets without a value. The owner's goes in now, and the writer's only in
   step 5: the scheduled Lambdas start with the writer's, and fail with an alarm while there are no tables.

   ```sh
   aws secretsmanager put-secret-value --secret-id "encoding-service-$STAGE-index-postgres-owner" \
     --secret-string "file://$DIR/rag_owner.json"
   ```

5. **The tables, and the writer's secret.** Call the Lambda once. The answer must say `ready`. A deploy does the same
   only when it brings a new image, so deploying the same commit again does not:

   ```sh
   aws lambda invoke --function-name "encoding-service-$STAGE-index-schema-lambda" /dev/stdout
   ```

   Once it says `ready`:

   ```sh
   aws secretsmanager put-secret-value --secret-id "encoding-service-$STAGE-index-postgres-writer" \
     --secret-string "file://$DIR/rag_writer.json"
   ```

6. **The Data API.** Check in the API settings that `rag` is not an exposed schema. The Mac app and the
   browser never read these tables.
7. **The engine's address.** Two secrets of the stage's GitHub environment (`development`, `production`; Settings,
   Environments), not of the repository, so that no stage gets the other one's:

   | Secret | Value |
   | -- | -- |
   | `RAG_POSTGRES_DSN` | `pbcopy < "$DIR/rag_reader.txt"`, and paste |
   | `RAG_POSTGRES_SSL_ROOT_CERT` | `pbcopy < ca.crt`, and paste |

   Saving a secret starts no deploy. Run the stage's proxy workflow (Actions, Run workflow) **from the stage's branch**:

   | Stage | Workflow | "Use workflow from" |
   | -- | -- | -- |
   | development | Development Proxy Server | `development` |
   | production | Production Proxy Server | `main` |

   GitHub offers `main` first. Without that run, the next change that is deployed does the same.
8. **The end.** Delete the files with the passwords, and the last one you copied:

   ```sh
   rm -r "$DIR"; rm ca.crt; pbcopy < /dev/null
   ls -d "$TMPDIR"rag-credentials-*
   ```

   The last line finds the folder of an earlier run, or of a terminal that was closed. Delete those too. "No matches
   found" means that nothing is left.

Search is there once that deploy is through and a scheduled Lambda has run with the writer's secret, which takes ten
minutes at most. The engine searches only a database that this stage's own Lambdas have signed in to: each stage has its own
Supabase project.

## Until it is set up

Everything deploys, and people go on saving and chatting:

- A search answers at once that it isn't available, the tools say so too, and chats go on without recalled memories.
- The runs of both workflows have a warning, "No search on <stage>". The encoding server's asks the schema Lambda as of its last
  image, so it may still say so when step 5 was done since.
- `index_schema_total{result="not_configured"}` is counted. The scheduled Lambdas log `index_worker_skipped` and end, and the
  alarms `index-<worker>-not-through` are on until each has run once.
- Events fail, wait in the dead letter queue with an alarm, and are sent again once the database answers
  (`development.md`, "Failed events come back"): the first time six hours after they came there. So what was saved shortly
  before the set-up is found some hours after it, and what is saved from then on within seconds. What was saved more
  than 14 days before that is not indexed until it is saved again or its customer is reindexed.

## Is it on?

The engine's log (`flyctl logs --app genai-retrieval-server-<stage>`) has `rag_ready` when it searches the index, and
`rag_not_ready` with a code when something is in the way: `index_of_another_stage` until a scheduled Lambda has signed in, or for
the address of the wrong stage. When the database is away, searches fail until it is back.

Two alarms tell when events are no longer taken: `encoding-service-<stage>-index-events-too-old` (one has waited for more
than ten minutes) and `encoding-service-<stage>-index-events-dlq-not-empty` (one failed five times).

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

## A new password

Do steps 2 and 3 with the role's name at the end of the `make_credentials.py` command (`... --ca ca.crt rag_writer`), so
that only its password changes, then put the new value into its secret as in step 4, 5 or 7, and end with step 8. The Lambdas
read the secret again after
the first call that fails; the events in between are tried again. The engine has `rag_reader`'s until the next
deploy of the proxy workflow: change the GitHub secret of step 7 and deploy at once. Searches fail until then.
