# encoding-server-cdk: contract for the ingestion pipeline's AWS stacks (CDK, TypeScript)

Read the root `AGENTS.md` and `genai-proxy-server-cdk/AGENTS.md` (the same rules apply here).

## Stacks (`lib/`)

`ecr-stack.ts` (image repositories), `s3-stack.ts` (raw email and customer document buckets),
`sqs-stack.ts` (ingestion queue and DLQ), `lambda-stack.ts` (Docker Lambdas with per-table
grants), `stepfunctions-v2-stack.ts` (the pipeline), `apigateway-stack.ts` (HTTP API behind the
Auth0 JWT authorizer).

## Rules

- Every API route sits behind the JWT authorizer (`test/lambda-stack.test.ts` checks
  `/encode-parts`; add each new route to it).
- Lambdas decrypt only with the vendor and sealing keys, never `kms:*` on `*` (pinned by the
  tests); grants are per table and per action.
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
