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

1. **The roles, the schema, the extension.** Run `setup.sql` in the stage's Supabase project as
   `postgres` (the SQL editor, or psql). It may be run again.
2. **The passwords.** With psql, signed in as `postgres`: `\password rag_owner`, `\password rag_writer`
   and `\password rag_reader`, a long random one each. `\password` sends a hash, so no log holds the
   password; a statement `ALTER ROLE ... PASSWORD` would. Use letters and digits only: they go into an
   address.
3. **The CA.** Download the project's certificate (Database settings, SSL configuration). Also turn on
   "Enforce SSL on incoming connections" there. That cuts the connections open at that moment and refuses
   clients without TLS from then on, so check first that everything else that uses this project connects
   with TLS, and choose a quiet time.
4. **The secrets.** The deploy made two secrets without a
   value. Each gets one from a file that you delete afterwards, never on a command line. Fill the
   owner's now and the writer's in step 5: the scheduled Lambdas start with the writer's, and fail with
   an alarm while there are no tables.

   | Secret | Role |
   | -- | -- |
   | `encoding-service-<stage>-index-postgres-owner` | `rag_owner` |
   | `encoding-service-<stage>-index-postgres-writer` | `rag_writer` |

   ```json
   {
     "dsn": "postgresql://<role>.<project ref>:<password>@<pooler host>:6543/postgres?sslmode=verify-full",
     "sslRootCert": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
   }
   ```

   ```sh
   aws secretsmanager put-secret-value --secret-id encoding-service-<stage>-index-postgres-owner \
     --secret-string file://owner.json
   ```

   The address is the transaction pooler's: the project's own host has an IPv6 address only, which a
   Lambda cannot reach. An address without `sslmode=verify-full` is refused.
5. **The tables.** Call the Lambda once. The answer must say `ready`. A deploy does the same only when it brings a
   new image, so deploying the same commit again does not:

   ```sh
   aws lambda invoke --function-name encoding-service-<stage>-index-schema-lambda /dev/stdout
   ```

   Once it says `ready`, fill the writer's secret as in step 4.
6. **The Data API.** Check in the API settings that `rag` is not an exposed schema. The Mac app and the
   browser never read these tables.
7. **The engine's address.** Two secrets of the stage's GitHub environment (`development`, `production`; Settings,
   Environments), not of the repository, so that no stage gets the other one's:

   | Secret | Value |
   | -- | -- |
   | `RAG_POSTGRES_DSN` | an address as in step 4, with the role `rag_reader`: the transaction pooler, port 6543, `sslmode=verify-full` |
   | `RAG_POSTGRES_SSL_ROOT_CERT` | the certificate of step 3, as PEM text with its line breaks |

   Then run the stage's proxy workflow (Actions, "Development Proxy Server" or "Production Proxy Server", Run workflow).
   Saving a secret starts no deploy. Without that, the next change that is deployed does the same.

Search is there once that deploy is through and a scheduled Lambda has run with the writer's secret, which takes ten
minutes at most. The engine searches only a database that this stage's own Lambdas have signed in to: each stage has its own
Supabase project.

## Until it is set up

Everything deploys, and people go on saving and chatting:

- A search answers at once that it isn't available, the tools say so too, and chats go on without recalled memories.
- The runs of both workflows have a warning, "No search on <stage>". The encoding server's asks the schema Lambda as of its last
  image, so it may still say so when step 5 was done since.
- `index_schema_total{result="not_configured"}` is counted. The scheduled Lambdas log `index_worker_skipped` and end, and the
  alarms `index-<worker>-not-through` are on until the first run that gets through.
- Events fail, wait in the dead letter queue with an alarm, and are sent again once the database answers
  (`development.md`, "Failed events come back"). What was saved more than 14 days before that is not indexed until it is
  saved again or its customer is reindexed.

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

Set it with `\password`, then put the new value into the secret. The Lambdas read the secret again after
the first call that fails; the events in between are tried again. The engine has `rag_reader`'s until the next
deploy of the proxy workflow: change the GitHub secret of step 7 and deploy at once. Searches fail until then.
