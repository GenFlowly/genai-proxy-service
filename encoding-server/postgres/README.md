# The text index's Postgres

The words of the unified index are in the schema `rag` of the stage's Supabase project. The Lambdas
make the tables themselves; the roles, the schema and the secrets are the owner's to make, once per
stage. Until step 1 is done nothing of the index is deployed; until the rest is, no event can be indexed (below).

| Role | Who signs in as it | May |
| -- | -- | -- |
| `rag_owner` | `handlers/index_schema_lambda.py`, on every deploy | owns the tables |
| `rag_writer` | the indexer, the sweeper, the poller | read, insert and delete chunks |
| `rag_reader` | the engine's search | read chunks |

## Once per stage, by hand

1. **The switch, which is also the operator.** In the stage's GitHub environment (`development`, `production`) set
   the variable `INDEX_EVENTS_OPERATOR_ARN` to the ARN of the IAM user or role of the person who moves events back
   from the dead letter queue, and run the deploy workflow. Until it is set no stack of the index is deployed. Taking
   it away stops further deploys and leaves what is there. Before you set it, look at the account's limit of
   concurrent Lambda runs (Service Quotas): the index reserves 5, and AWS refuses the deploy when fewer than 100
   would be left for the rest.
2. **The roles, the schema, the extension.** Run `setup.sql` in the stage's Supabase project as
   `postgres` (the SQL editor, or psql). It may be run again.
3. **The passwords.** With psql, signed in as `postgres`: `\password rag_owner`, `\password rag_writer`
   and `\password rag_reader`, a long random one each. `\password` sends a hash, so no log holds the
   password; a statement `ALTER ROLE ... PASSWORD` would. Use letters and digits only: they go into an
   address.
4. **The CA.** Download the project's certificate (Database settings, SSL configuration). Also turn on
   "Enforce SSL on incoming connections" there. That cuts the connections open at that moment and refuses
   clients without TLS from then on, so check first that everything else that uses this project connects
   with TLS, and choose a quiet time.
5. **The secrets.** The deploy of step 1 made two secrets without a
   value. Each gets one from a file that you delete afterwards, never on a command line. Fill the
   owner's now and the writer's in step 6: the scheduled Lambdas start with the writer's, and fail with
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
6. **The tables.** Call the Lambda once. The answer must say `ready`. A deploy does the same only when it brings a
   new image, so deploying the same commit again does not:

   ```sh
   aws lambda invoke --function-name encoding-service-<stage>-index-schema-lambda /dev/stdout
   ```

   Once it says `ready`, fill the writer's secret as in step 5.
7. **The Data API.** Check in the API settings that `rag` is not an exposed schema. The Mac app and the
   browser never read these tables.
8. **The engine's address.** Two secrets of the stage's GitHub environment (`development`, `production`; Settings,
   Environments), not of the repository, so that no stage gets the other one's:

   | Secret | Value |
   | -- | -- |
   | `RAG_POSTGRES_DSN` | an address as in step 5, with the role `rag_reader`: the transaction pooler, port 6543, `sslmode=verify-full` |
   | `RAG_POSTGRES_SSL_ROOT_CERT` | the certificate of step 4, as PEM text with its line breaks |

   Then run the stage's proxy workflow (Actions, "Development Proxy Server" or "Production Proxy Server", Run workflow).
   Saving a secret starts no deploy. Without that, the next change that is deployed does the same.

That deploy switches the stage over, and there is nothing more to do. Its step "Switch the unified index on, if it is set
up" asks the database, with the address of step 8, whether a Lambda has signed in as `rag_writer` in the last two hours.
That is so only when steps 1 to 6 are done. Then the proxy sends the index what people save, and once the new proxy is
live the engine answers from the index. Step 7 is the one thing the deploy cannot see.

## Is it on?

| Where | What it says |
| -- | -- |
| the summary of the workflow's run | "The unified index of <stage> is on: the proxy feeds it, and the engine answers from it", or "stays off" and the first step that is missing |
| `curl -sI -X GET https://genai-proxy-server-<stage>.fly.dev/health` | `X-Index-Saves: on`. Without an index the header is not there |
| the engine's log (`flyctl logs --app genai-retrieval-server-<stage>`) | `rag_ready` when it answers from the index, `rag_not_fed` while the proxy does not feed it, `rag_not_ready` and a code when something is in the way |

A set-up that is half done changes nothing, and the deploy goes through. After step 6 the first sign-in can take five
minutes; a deploy before that says so, and the next one switches over.

The deploy proves that the Lambdas run and reach the database. It cannot prove that events are taken from the queue,
because none comes before the switch. These alarms tell when they are not:
`encoding-service-<stage>-index-events-too-old` (an event has waited for more than ten minutes) and
`encoding-service-<stage>-index-events-dlq-not-empty` (one failed five times). After the first switch, save a memory and
search for it.

## Off again

A database that is away switches nothing off: searches fail until it is back. Two settings in the repository win over the
deploy's own switch, each with a deploy:

- `RAG_SEARCH_USES = ""` in the engine's fly file: searches are answered as before the index, and it goes on being fed.
- `INDEX_SAVES = "off"` in the proxy's: what people save is embedded as before too. The deploy takes the engine back first.
  Read "Switching a stage over, and back" in genai-proxy-server/development.md before it goes on again.

**For good, for example before the Supabase project is deleted.** No deploy ever makes a stage "not set up" again, so:

1. Set `INDEX_SAVES = "off"` and deploy. When the project is gone already, do this at once: searches fail until then.
2. Delete `RAG_POSTGRES_DSN` and `RAG_POSTGRES_SSL_ROOT_CERT` from the stage's GitHub environment.
3. `flyctl secrets unset INDEX_SET_UP --app genai-proxy-server-<stage>`. The proxy restarts and sends nothing more, no
   deletions either.
4. Give both secrets of step 5 a single space as their value. The Lambdas then have nothing to do, instead of failing with
   an alarm every five minutes.

The vectors stay: they are in the collections that search uses without the index as well, and deletions reach them there.
To set the stage up again, go through the steps above and then set `INDEX_SAVES = "on"`. The new tables start empty and get
what is saved from then on.

## Without the secrets

The stacks deploy, and `index_schema_total{result="not_configured"}` is counted. The scheduled Lambdas
log `index_postgres_not_configured` and end. An event fails, is tried five times over about 80 minutes
and then waits in `encoding-service-<stage>-index-events-dlq` for 14 days, with an alarm. So the proxy
sends none until a deploy has seen that step 6 is done.

The alarms `index-sweep-not-through`, `index-poll-not-through` and `index-embed-not-through` mail once after the first
deploy, and are on until the first run that gets through.

## When the first deploy of `IndexDataStack` fails

CloudFormation takes back what it made, except the table: that is kept on purpose, with deletion protection. The
next deploy then says that `encoding-service-<stage>-embedding-queue` already exists. After a first deploy the
table is empty; look, and only then delete it, wait a minute (a queue's name is taken that long too), and deploy again:

```sh
aws dynamodb scan --table-name encoding-service-<stage>-embedding-queue --select COUNT --max-items 1
aws dynamodb update-table --table-name encoding-service-<stage>-embedding-queue --no-deletion-protection-enabled
aws dynamodb delete-table --table-name encoding-service-<stage>-embedding-queue
```

Never do this once the proxy sends events: the table then holds what waits for its vectors and how far each
account's deletion has come.

## A new password

Set it with `\password`, then put the new value into the secret. The Lambdas read the secret again after
the first call that fails; the events in between are tried again. The engine has `rag_reader`'s until the next
deploy of the proxy workflow: change the GitHub secret of step 8 and deploy at once. On a stage that is switched on, its
searches fail until then.
