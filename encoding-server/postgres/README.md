# Set up the search database

**The steps are in the main README:** [RAG Setup](../../README.MD#10-rag-setup-the-search-database), with one list for
development and one for production. This page says what they set up, and what to look at when the search is off.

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
  that they talk to Supabase. The engine has it from the GitHub secret `SUPABASE_CA_CERT`, as for its durable runs. The script checks that it is still the right one.
- **"Enforce SSL"** refuses connections without encryption, from everything that uses the project, and cuts the open ones once.
- **The parameter** is encrypted with the stage's own KMS key, and only the index's Lambdas may read it. A standard parameter
  costs nothing. CloudFormation can't make an encrypted one, which is why that step is yours.
- **The Data API.** Never add `rag` to the project's exposed schemas: no app reads these tables directly.

## Until it is set up

Everything deploys, and people go on saving and chatting:

- A search answers at once that it isn't available, the tools say so too, and chats go on without recalled memories.
- The runs of both workflows have the warning "No search on <stage>".
- What is saved waits and is tried again once the database answers (`development.md`, "Failed events come back"): the first
  time after six hours. So what was saved shortly before the set-up is found some hours after it, and what is saved from
  then on within seconds. What was saved more than 14 days before is not in the index until it is saved again.
- Between the steps 7 and 9 of the main README the scheduled Lambdas find no tables yet, and their runs fail. That ends with step 9.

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
