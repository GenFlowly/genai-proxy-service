# encoding-server-cdk: contract for the ingestion pipeline's AWS stacks (CDK, TypeScript)

Read the root `AGENTS.md` and `genai-proxy-server-cdk/AGENTS.md` (the same rules apply here).

## Stacks (`lib/`)

`ecr-stack.ts` (image repositories), `s3-stack.ts` (raw email and customer document buckets),
`sqs-stack.ts` (ingestion queue and DLQ), `lambda-stack.ts` (Docker Lambdas with per-table
grants), `stepfunctions-v2-stack.ts` (the pipeline), `apigateway-stack.ts` (HTTP API behind the
Auth0 JWT authorizer). The unified index has its own two, deployed after the rest:
`index-data-stack.ts` (the events queue and its DLQ, the embedding queue table, the empty Postgres
secrets) and `index-lambda-stack.ts` (the indexer, the scheduled workers, the schema Lambda).

## Rules

- Every API route sits behind the JWT authorizer (`test/lambda-stack.test.ts` checks
  `/encode-parts`; add each new route to it).
- Lambdas decrypt only with the vendor and sealing keys, never `kms:*` on `*` (pinned by the
  tests); grants are per table and per action.
- The index's roles allow exactly what `encoding-server/tests/fixtures/index_aws_calls.json` lists, by
  table and action, never a wildcard (`test/index-lambda-stack.test.ts`). Only the schema Lambda reads
  the Postgres owner's secret. No template, output or environment variable holds a secret's value.
- Who may send to `index-events` is in its queue policy: the proxy's user and the indexer's role. An
  event's customer id is believed for that reason alone.
- The indexer takes one event to a run, and every index alarm goes through `lib/index-alarms.ts`. A metric the
  Lambdas write is read with `pointsOf`, whose words `test/index-lambda-stack.test.ts` looks up in the code.
- The index's workers keep reserved concurrency 1: two at once would pay for the same vectors twice.
- Buckets: Block Public Access, `enforceSSL`, versioning, no `autoDeleteObjects` on production
  data. Queues and the state machine carry ids only and are encrypted. Every log group has a
  retention period.
- ECR: immutable tags, scan on push, and enough history to roll back (more than one image).

## Commands

```sh
npm ci
npm test
npx cdk synth --quiet
STAGE=production npx cdk synth --quiet
```
